/**
 * Purpose: Unit tests for sticky AGY account persistence and idempotent migration on partner_thread_sessions.
 * Context: Verifies agy_account_id column migration, read/write helpers, and conflict preservation/rebind/clear rules.
 * Exports/Usage: Executed via `node --test packages/daemon-server/tests/t37-sticky-sqlite.test.ts`.
 * Prerequisites: Node >= 22.18.0 with built-in node:sqlite and node:test.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, it } from 'node:test';
import { DaemonSqliteStore } from '../src/db/sqlite-store.ts';
import { initializeDatabase } from '../src/db/schema.ts';

const tempDirs: string[] = [];

function createTempDbPath(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mbot-sticky-agy-test-'));
  tempDirs.push(dir);
  return path.join(dir, 'daemon.sqlite');
}

function seedConversation(store: DaemonSqliteStore, conversationId = 'conv_sticky'): void {
  store.upsertPartner({
    partnerId: 'alpha',
    name: 'alpha',
    description: 'Sticky AGY test partner',
    defaultHarness: 'agy',
    modelTier: 'flash',
    allowedTools: [],
    skills: [],
    mcpServers: [],
    runtimeEpochSha256: 'sha_alpha',
    updatedAt: '2026-12-08T00:00:00.000Z',
  });
  store.createConversation({
    id: conversationId,
    kind: 'dm',
    title: 'Sticky AGY DM',
    replyMode: 'all',
    cwd: '/tmp/ws',
    keepAlive: true,
    members: [
      { conversationId, partnerId: 'alpha', harness: 'agy', role: 'lead', position: 0, lastSeenSeq: 0 },
    ],
    createdAt: '2026-12-08T00:00:00.000Z',
    updatedAt: '2026-12-08T00:00:00.000Z',
  });
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('partner_thread_sessions agy_account_id persistence', () => {
  it('stores and reads agyAccountId across all session lookup methods and restarts', () => {
    const dbPath = createTempDbPath();
    const store1 = new DaemonSqliteStore(dbPath);
    try {
      seedConversation(store1, 'conv_1');
      store1.upsertPartnerScopeSession({
        conversationId: 'conv_1',
        threadId: null,
        partnerId: 'alpha',
        harness: 'agy',
        daemonSessionId: 'ds_sticky_1',
        externalSessionId: 'ext_1',
        agyAccountId: 'agy-ultra-1',
        runtimeEpochSha256: 'sha_1',
        updatedAt: '2026-12-08T01:00:00.000Z',
      });

      assert.equal(store1.getPartnerScopeSession('conv_1', null, 'alpha')?.agyAccountId, 'agy-ultra-1');
      assert.equal(store1.getPartnerScopeSessionByDaemonId('ds_sticky_1')?.agyAccountId, 'agy-ultra-1');
      assert.equal(store1.listPartnerScopeSessions('conv_1')[0]?.agyAccountId, 'agy-ultra-1');
    } finally {
      store1.close();
    }

    const store2 = new DaemonSqliteStore(dbPath);
    try {
      assert.equal(store2.getPartnerScopeSession('conv_1', null, 'alpha')?.agyAccountId, 'agy-ultra-1');
      assert.equal(store2.getPartnerScopeSessionByDaemonId('ds_sticky_1')?.agyAccountId, 'agy-ultra-1');
      assert.equal(store2.listPartnerScopeSessions()[0]?.agyAccountId, 'agy-ultra-1');
    } finally {
      store2.close();
    }
  });

  it('idempotently migrates legacy partner_thread_sessions without agy_account_id', () => {
    const dbPath = createTempDbPath();
    const legacyDb = new DatabaseSync(dbPath);
    try {
      legacyDb.exec(`
        CREATE TABLE conversations (
          id TEXT PRIMARY KEY, kind TEXT NOT NULL, title TEXT NOT NULL, reply_mode TEXT NOT NULL,
          cwd TEXT NOT NULL, keep_alive INTEGER NOT NULL DEFAULT 1,
          created_at TEXT NOT NULL, updated_at TEXT NOT NULL
        );
        CREATE TABLE threads (
          id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
          thread_root_id TEXT NOT NULL, title TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
        );
        CREATE TABLE partner_thread_sessions (
          scope_key TEXT PRIMARY KEY,
          conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
          thread_id TEXT REFERENCES threads(id) ON DELETE CASCADE,
          partner_id TEXT NOT NULL,
          harness TEXT NOT NULL,
          daemon_session_id TEXT NOT NULL UNIQUE,
          external_session_id TEXT,
          runtime_epoch_sha256 TEXT NOT NULL,
          launch_command_json TEXT,
          updated_at TEXT NOT NULL
        );
        INSERT INTO conversations (id, kind, title, reply_mode, cwd, keep_alive, created_at, updated_at)
        VALUES ('conv_legacy', 'dm', 'Legacy', 'all', '/tmp/ws', 1, '2026-12-08T00:00:00.000Z', '2026-12-08T00:00:00.000Z');
        INSERT INTO partner_thread_sessions (
          scope_key, conversation_id, thread_id, partner_id, harness,
          daemon_session_id, external_session_id, runtime_epoch_sha256, launch_command_json, updated_at
        ) VALUES (
          'conv_legacy::main::alpha', 'conv_legacy', NULL, 'alpha', 'agy',
          'ds_legacy_1', 'ext_legacy_1', 'sha_legacy', NULL, '2026-12-08T00:01:00.000Z'
        );
      `);
      initializeDatabase(legacyDb);
      initializeDatabase(legacyDb);

      const cols = legacyDb.prepare('PRAGMA table_info(partner_thread_sessions)').all() as Array<{ name?: string }>;
      assert.equal(cols.some((c) => c.name === 'agy_account_id'), true);
    } finally {
      legacyDb.close();
    }

    const store = new DaemonSqliteStore(dbPath);
    try {
      const migrated = store.getPartnerScopeSession('conv_legacy', null, 'alpha');
      assert.equal(migrated?.daemonSessionId, 'ds_legacy_1');
      assert.equal(migrated?.externalSessionId, 'ext_legacy_1');
      assert.equal(migrated?.agyAccountId, null);
    } finally {
      store.close();
    }
  });

  it('preserves agyAccountId on omitted agy sync, overwrites on failover rebind, and clears on non-agy switch', () => {
    const store = new DaemonSqliteStore(':memory:');
    try {
      seedConversation(store, 'conv_conflict');

      store.upsertPartnerScopeSession({
        conversationId: 'conv_conflict',
        threadId: null,
        partnerId: 'alpha',
        harness: 'agy',
        daemonSessionId: 'ds_1',
        externalSessionId: 'ext_1',
        agyAccountId: 'agy-ultra-1',
        runtimeEpochSha256: 'sha_1',
        updatedAt: '2026-12-08T01:00:00.000Z',
      });

      // Simulate syncExternalSessionId omitting agyAccountId while staying on agy
      store.upsertPartnerScopeSession({
        conversationId: 'conv_conflict',
        threadId: null,
        partnerId: 'alpha',
        harness: 'agy',
        daemonSessionId: 'ds_1',
        externalSessionId: 'ext_2',
        runtimeEpochSha256: 'sha_1',
        updatedAt: '2026-12-08T01:01:00.000Z',
      });
      const preserved = store.getPartnerScopeSession('conv_conflict', null, 'alpha');
      assert.equal(preserved?.externalSessionId, 'ext_2');
      assert.equal(preserved?.agyAccountId, 'agy-ultra-1');

      // Simulate failover rebind to a new AGY account
      store.upsertPartnerScopeSession({
        conversationId: 'conv_conflict',
        threadId: null,
        partnerId: 'alpha',
        harness: 'agy',
        daemonSessionId: 'ds_1',
        externalSessionId: 'ext_2',
        agyAccountId: 'agy-ultra-2',
        runtimeEpochSha256: 'sha_1',
        updatedAt: '2026-12-08T01:02:00.000Z',
      });
      assert.equal(store.getPartnerScopeSession('conv_conflict', null, 'alpha')?.agyAccountId, 'agy-ultra-2');

      // Cross-harness switch clears AGY binding
      store.upsertPartnerScopeSession({
        conversationId: 'conv_conflict',
        threadId: null,
        partnerId: 'alpha',
        harness: 'claude-code',
        daemonSessionId: 'ds_2',
        externalSessionId: 'cc_ext_1',
        agyAccountId: 'agy-ultra-2',
        runtimeEpochSha256: 'sha_2',
        updatedAt: '2026-12-08T01:03:00.000Z',
      });
      const switched = store.getPartnerScopeSession('conv_conflict', null, 'alpha');
      assert.equal(switched?.harness, 'claude-code');
      assert.equal(switched?.agyAccountId, null);
    } finally {
      store.close();
    }
  });
});
