/**
 * Purpose: Integration tests verifying conversation_upserted and conversation_deleted SSE lifecycle broadcasts.
 * Context: Covers create, rename/archive/unarchive/trash/restore, runtimeConfig update, import persistence, permanent delete, and emptyTrash.
 * Exports/Usage: Executed via `node --test tests/conversation-sse-sync.test.ts`.
 * Prerequisites: Node >= 22.18.0, @multiagent/agent-bridge/contracts, ../src/index.ts.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, it } from 'node:test';
import type {
  HarnessAdapter,
  HarnessSessionHandle,
  NormalizedTurnEvent,
  OpenPartnerSessionRequest,
} from '@multiagent/agent-bridge/contracts';
import { createMbotDaemon, type DaemonStreamEnvelope } from '../src/index.ts';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

function createSandbox() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mbot-conv-sse-sync-'));
  tempDirs.push(root);
  const stateDir = path.join(root, '.mbot');
  const partnersRootDir = path.join(root, 'partners');
  const desktopDir = path.join(root, 'agy-desktop');
  const claudeProjectsDir = path.join(root, 'claude-projects');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(partnersRootDir, { recursive: true });
  fs.mkdirSync(desktopDir, { recursive: true });
  fs.mkdirSync(claudeProjectsDir, { recursive: true });
  return { root, stateDir, partnersRootDir, desktopDir, claudeProjectsDir, dbPath: path.join(stateDir, 'daemon.sqlite') };
}

function createStubAdapter(harness: 'agy' | 'claude-code'): HarnessAdapter {
  let seqSeed = 0;
  return {
    id: harness,
    async openSession(request: OpenPartnerSessionRequest): Promise<HarnessSessionHandle> {
      const sessionId = `stub_${harness}_${++seqSeed}`;
      const partnerId = request.artifact.partnerId;
      const listeners = new Set<(ev: NormalizedTurnEvent) => void>();
      return {
        sessionId,
        externalSessionId: `ext_${sessionId}`,
        partnerId,
        harness,
        snapshot: request.artifact.snapshot,
        getState: () => ({
          sessionId,
          partnerId,
          harness,
          cwd: request.cwd,
          state: 'idle',
          latestSeq: 0,
          runtimeEpochSha256: request.artifact.snapshot.runtimeEpochSha256,
          driftDetected: false,
          updatedAt: new Date().toISOString(),
        }),
        async sendPrompt({ turnId }) { return { turnId: turnId ?? 'turn_1' }; },
        async steer() { return { outcome: 'fallback_queued', reason: 'INPUT_BOUNDARY_BUSY' }; },
        async respondPermission() {},
        async updateSessionConfig() {},
        async abort() {},
        async close() { listeners.clear(); },
        subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
      };
    },
  };
}

function seedAntigravityImportSource(desktopDir: string, cwd: string, externalId: string, title: string): void {
  const dbPath = path.join(desktopDir, 'conversation_summaries.db');
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec(`CREATE TABLE IF NOT EXISTS conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT, step_count INTEGER, last_modified_time TEXT, workspace_uris TEXT, agent_name TEXT, parent_conversation_id TEXT, nesting_depth INTEGER, app_data_dir TEXT);`);
  db.prepare(`INSERT INTO conversation_summaries VALUES (?, ?, 2, ?, ?, '', '', 0, 'antigravity')`)
    .run(externalId, title, '2026-12-05 10:00:00+00:00', JSON.stringify([`file://${cwd}`]));
  db.close();

  const logsDir = path.join(desktopDir, 'brain', externalId, '.system_generated', 'logs');
  fs.mkdirSync(logsDir, { recursive: true });
  const steps = [
    { step_index: 0, type: 'USER_INPUT', created_at: '2026-12-05T09:59:00Z', content: '<USER_REQUEST>\nAnalyze repo status\n</USER_REQUEST>' },
    { step_index: 1, type: 'PLANNER_RESPONSE', created_at: '2026-12-05T10:00:00Z', model: 'gemini-4-carbon-medium', content: 'Checked status and ready.' },
  ];
  fs.writeFileSync(path.join(logsDir, 'transcript_full.jsonl'), `${steps.map((s) => JSON.stringify(s)).join('\n')}\n`, 'utf8');
}

function assertUpserted(env: DaemonStreamEnvelope | undefined, convId: string) {
  assert.ok(env, 'Expected stream envelope');
  assert.equal(env.payload.type, 'conversation_upserted');
  assert.equal(env.conversationId, convId);
  if (env.payload.type !== 'conversation_upserted') throw new Error('Unexpected payload type');
  return env.payload.conversation;
}

describe('conversation_upserted & conversation_deleted SSE sync', () => {
  it('emits conversation_upserted and conversation_deleted across full conversation lifecycle', async () => {
    const sb = createSandbox();
    const daemon = createMbotDaemon({
      host: '127.0.0.1',
      port: 0,
      dbPath: sb.dbPath,
      stateDir: sb.stateDir,
      partnersRootDir: sb.partnersRootDir,
      workspaceRoot: sb.root,
      brokerMode: 'in-process',
      adapters: { agy: createStubAdapter('agy'), 'claude-code': createStubAdapter('claude-code') },
    });
    const envelopes: DaemonStreamEnvelope[] = [];
    const unsub = daemon.service.subscribeStream((env) => envelopes.push(env));

    try {
      const created = await daemon.service.createConversation({
        kind: 'dm',
        title: 'External Session',
        cwd: sb.root,
        members: [{ partnerId: 'default-agy', role: 'lead' }],
      });
      assert.equal(assertUpserted(envelopes.at(-1), created.id).title, 'External Session');

      await daemon.service.updateConversation(created.id, { title: 'Renamed Session' });
      assert.equal(assertUpserted(envelopes.at(-1), created.id).title, 'Renamed Session');

      const archived = await daemon.service.updateConversation(created.id, { archived: true });
      assert.ok(archived.archivedAt);
      assert.ok(assertUpserted(envelopes.at(-1), created.id).archivedAt);

      await daemon.service.updateConversation(created.id, { archived: false });
      assert.equal(assertUpserted(envelopes.at(-1), created.id).archivedAt, null);

      const runtimeUpdated = await daemon.service.updateConversationRuntimeConfig(created.id, {
        harness: 'claude-code',
        modelOverride: 'claude-sonnet-4-6',
      });
      assert.equal(runtimeUpdated.runtimeConfig?.harness, 'claude-code');
      assert.equal(assertUpserted(envelopes.at(-1), created.id).runtimeConfig?.modelOverride, 'claude-sonnet-4-6');

      const trashed = await daemon.service.deleteConversation(created.id);
      assert.equal(trashed.mode, 'trashed');
      assert.ok(assertUpserted(envelopes.at(-1), created.id).trashedAt);

      const restored = await daemon.service.updateConversation(created.id, { trashed: false });
      assert.equal(restored.trashedAt, null);
      assert.equal(assertUpserted(envelopes.at(-1), created.id).trashedAt, null);

      const permDeleted = await daemon.service.deleteConversation(created.id, { permanent: true });
      assert.equal(permDeleted.mode, 'permanent');
      assert.deepEqual(envelopes.at(-1)?.payload, { type: 'conversation_deleted', conversationId: created.id });

      const c2 = await daemon.service.createConversation({
        kind: 'dm',
        title: 'Trash Target 1',
        cwd: sb.root,
        members: [{ partnerId: 'default-agy', role: 'lead' }],
      });
      const c3 = await daemon.service.createConversation({
        kind: 'dm',
        title: 'Trash Target 2',
        cwd: sb.root,
        members: [{ partnerId: 'default-agy', role: 'lead' }],
      });
      await daemon.service.deleteConversation(c2.id);
      await daemon.service.deleteConversation(c3.id);
      const countBeforeEmpty = envelopes.length;
      const purged = await daemon.service.emptyConversationTrash();
      assert.equal(purged.purgedCount, 2);

      assert.deepEqual(
        envelopes.slice(countBeforeEmpty).map((e) => e.payload),
        [
          { type: 'conversation_deleted', conversationId: c2.id },
          { type: 'conversation_deleted', conversationId: c3.id },
        ],
      );

      const replayed: DaemonStreamEnvelope[] = [];
      const unsubReplay = daemon.service.subscribeStream((env) => replayed.push(env), { afterSeq: 0 });
      unsubReplay();
      assert.ok(replayed.some((e) => e.payload.type === 'conversation_upserted' && e.payload.conversation.id === created.id));
      assert.ok(replayed.some((e) => e.payload.type === 'conversation_deleted' && e.payload.conversationId === created.id));
    } finally {
      unsub();
      await daemon.stop();
    }
  });

  it('emits conversation_upserted on executeImport and conversation_deleted on forceReimport replacement', async () => {
    const sb = createSandbox();
    seedAntigravityImportSource(sb.desktopDir, sb.root, 'ext-import-1', 'Imported External Chat');

    const daemon = createMbotDaemon({
      host: '127.0.0.1',
      port: 0,
      dbPath: sb.dbPath,
      stateDir: sb.stateDir,
      partnersRootDir: sb.partnersRootDir,
      workspaceRoot: sb.root,
      importSourceRoots: { antigravityDesktopDir: sb.desktopDir, claudeProjectsDir: sb.claudeProjectsDir },
      brokerMode: 'in-process',
      adapters: { agy: createStubAdapter('agy') },
    });
    const envelopes: DaemonStreamEnvelope[] = [];
    const unsub = daemon.service.subscribeStream((env) => envelopes.push(env));

    try {
      const first = await daemon.service.executeImport({ source: 'antigravity', externalId: 'ext-import-1' });
      assert.equal(envelopes.length, 1);
      assert.equal(assertUpserted(envelopes[0], first.conversation.id).title, 'Imported External Chat');

      const reimported = await daemon.service.executeImport({
        source: 'antigravity',
        externalId: 'ext-import-1',
        forceReimport: true,
      });
      assert.notEqual(reimported.conversation.id, first.conversation.id);
      assert.deepEqual(envelopes[1]?.payload, { type: 'conversation_deleted', conversationId: first.conversation.id });
      assert.equal(assertUpserted(envelopes[2], reimported.conversation.id).id, reimported.conversation.id);
    } finally {
      unsub();
      await daemon.stop();
    }
  });
});
