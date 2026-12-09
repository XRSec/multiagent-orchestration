/**
 * Purpose: Integration tests for conversation Archive/Delete cascade and universal session-level model/harness overrides.
 * Context: Verifies zero-loss archived_at migration, live session teardown + session_imports reset on DELETE, and PATCH .../runtime overrides.
 * Exports/Usage: Executed via `node --test tests/phase6-archive-delete-and-override.test.ts` or `npm --prefix packages/daemon-server run verify`.
 * Prerequisites: Node >= 22.18.0, @multiagent/agent-bridge/contracts, and ../src/index.ts.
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
  SessionRuntimeConfigPatch,
} from '@multiagent/agent-bridge/contracts';
import {
  createMbotDaemon,
  type ChatMessageRecord,
  type ConversationRecord,
  type ExecuteImportResult,
  type ImportCandidateSummary,
} from '../src/index.ts';

const tempDirs: string[] = [];

function createSandbox() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mbot-polish-test-'));
  tempDirs.push(root);
  const stateDir = path.join(root, '.mbot');
  const partnersRootDir = path.join(root, 'partners');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(partnersRootDir, { recursive: true });
  return { root, stateDir, partnersRootDir, dbPath: path.join(stateDir, 'daemon.sqlite') };
}

function createTrackingRig(harness: 'agy' | 'claude-code') {
  const openRequests: OpenPartnerSessionRequest[] = [];
  const configPatches: SessionRuntimeConfigPatch[] = [];
  const closedSessionIds: string[] = [];
  let seqSeed = 0;
  const adapter: HarnessAdapter = {
    id: harness,
    async openSession(request: OpenPartnerSessionRequest): Promise<HarnessSessionHandle> {
      openRequests.push(request);
      const sessionId = `pol_${harness}_${++seqSeed}`;
      const partnerId = request.artifact.partnerId;
      const listeners = new Set<(ev: NormalizedTurnEvent) => void>();
      let seq = 0;
      let turnSeq = 0;
      let state: 'idle' | 'running' | 'closed' = 'idle';
      const emit = (ev: Omit<NormalizedTurnEvent, 'seq'>) => {
        const stamped = { ...ev, seq: ++seq } as NormalizedTurnEvent;
        for (const fn of [...listeners]) fn(stamped);
      };
      return {
        sessionId,
        externalSessionId: `ext_${sessionId}`,
        partnerId,
        harness,
        snapshot: request.artifact.snapshot,
        getState: () => ({
          sessionId, partnerId, harness, cwd: request.cwd, state, latestSeq: seq,
          runtimeEpochSha256: request.artifact.snapshot.runtimeEpochSha256,
          driftDetected: false, updatedAt: new Date().toISOString(),
        }),
        async sendPrompt({ turnId, text }) {
          const tid = turnId ?? `turn_${++turnSeq}`;
          state = 'running';
          queueMicrotask(() => {
            if (state === 'closed') return;
            const ts = new Date().toISOString();
            emit({ kind: 'turn_started', sessionId, turnId: tid, partnerId, timestamp: ts, promptText: text } as NormalizedTurnEvent);
            emit({ kind: 'text_delta', sessionId, turnId: tid, partnerId, timestamp: ts, delta: `${harness}:ok` } as NormalizedTurnEvent);
            state = 'idle';
            emit({ kind: 'turn_completed', sessionId, turnId: tid, partnerId, timestamp: ts, stopReason: 'end_turn' } as NormalizedTurnEvent);
          });
          return { turnId: tid };
        },
        async steer() { return { outcome: 'fallback_queued', reason: 'INPUT_BOUNDARY_BUSY' }; },
        async respondPermission() {},
        async updateSessionConfig(patch) { configPatches.push(patch); },
        async abort() { state = 'idle'; },
        async close() { state = 'closed'; closedSessionIds.push(sessionId); listeners.clear(); },
        subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
      };
    },
  };
  return { adapter, openRequests, configPatches, closedSessionIds };
}

function seedLegacyDbWithoutArchivedAt(dbPath: string, cwd: string): void {
  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE partners (
      partner_id TEXT PRIMARY KEY, name TEXT NOT NULL, description TEXT NOT NULL,
      default_harness TEXT NOT NULL, model_tier TEXT NOT NULL, allowed_tools_json TEXT NOT NULL,
      skills_json TEXT NOT NULL, mcp_servers_json TEXT NOT NULL, runtime_epoch_sha256 TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE TABLE conversations (
      id TEXT PRIMARY KEY, kind TEXT NOT NULL, title TEXT NOT NULL, reply_mode TEXT NOT NULL,
      cwd TEXT NOT NULL, keep_alive INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE TABLE conversation_members (
      conversation_id TEXT NOT NULL, partner_id TEXT NOT NULL, harness TEXT NOT NULL,
      role TEXT NOT NULL, position INTEGER NOT NULL, last_seen_seq INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (conversation_id, partner_id)
    );
  `);
  db.prepare(
    `INSERT INTO partners VALUES ('default-agy', 'Default AGY', 'Built-in', 'agy', 'inherit', '[]', '[]', '[]', 'sha1', '2026-01-01T00:00:00Z')`,
  ).run();
  db.prepare(
    `INSERT INTO conversations VALUES ('conv_legacy', 'dm', 'Legacy Chat', 'all', ?, 1, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`,
  ).run(cwd);
  db.prepare(`INSERT INTO conversation_members VALUES ('conv_legacy', 'default-agy', 'agy', 'lead', 0, 0)`).run();
  db.close();
}

afterEach(() => {
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe('Phase 6 Polish: Archive, Cascade Delete & Universal Model/Harness Overrides', () => {
  it('migrates legacy DBs without archived_at losslessly and supports PATCH archive/unarchive/rename', async () => {
    const sb = createSandbox();
    seedLegacyDbWithoutArchivedAt(sb.dbPath, sb.root);
    const rig = createTrackingRig('agy');
    const daemon = createMbotDaemon({
      host: '127.0.0.1', port: 0, dbPath: sb.dbPath, stateDir: sb.stateDir,
      workspaceRoot: sb.root, partnersRootDir: sb.partnersRootDir,
      seedOptionalBundled: false,
      adapters: { agy: rig.adapter, 'claude-code': rig.adapter },
      brokerMode: 'in-process',
      autoStartScheduler: false, sseKeepaliveMs: 0,
    });

    try {
      const addr = await daemon.start();
      const listBefore = ((await (await fetch(`${addr.baseUrl}/api/conversations`)).json()) as { data: ConversationRecord[] }).data;
      assert.equal(listBefore[0]?.id, 'conv_legacy');
      assert.equal(listBefore[0]?.archivedAt, null);
      assert.equal(listBefore[0]?.trashedAt, null);

      const archRes = await fetch(`${addr.baseUrl}/api/conversations/conv_legacy`, {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'Renamed Legacy', archived: true }),
      });
      assert.equal(archRes.status, 200);
      const archived = ((await archRes.json()) as { data: ConversationRecord }).data;
      assert.equal(archived.title, 'Renamed Legacy');
      assert.ok(typeof archived.archivedAt === 'string' && archived.archivedAt.length > 0);
      assert.equal(archived.trashedAt, null);

      const unarchRes = await fetch(`${addr.baseUrl}/api/conversations/conv_legacy`, {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ archived: false }),
      });
      assert.equal(unarchRes.status, 200);
      const unarchived = ((await unarchRes.json()) as { data: ConversationRecord }).data;
      assert.equal(unarchived.archivedAt, null);
      assert.equal(unarchived.title, 'Renamed Legacy');

      const missingRes = await fetch(`${addr.baseUrl}/api/conversations/conv_missing`, {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ archived: true }),
      });
      assert.equal(missingRes.status, 404);
    } finally {
      await daemon.stop({ shutdownSessions: true });
    }
  });

  it('closes live main + thread sessions and cascades DELETE including session_imports reset', async () => {
    const sb = createSandbox();
    const claudeProjectsDir = path.join(sb.root, 'claude-projects', '-proj');
    fs.mkdirSync(claudeProjectsDir, { recursive: true });
    fs.writeFileSync(
      path.join(claudeProjectsDir, 'imp-sess-1.jsonl'),
      [
        JSON.stringify({ type: 'user', cwd: sb.root, timestamp: '2026-12-01T10:00:00Z', message: { role: 'user', content: 'Import me' } }),
        JSON.stringify({ type: 'assistant', timestamp: '2026-12-01T10:00:01Z', message: { role: 'assistant', model: 'claude-sonnet-4-6', content: [{ type: 'text', text: 'Imported reply' }] } }),
      ].join('\n') + '\n',
    );

    const rigAgy = createTrackingRig('agy');
    const rigClaude = createTrackingRig('claude-code');
    const daemon = createMbotDaemon({
      host: '127.0.0.1', port: 0, dbPath: sb.dbPath, stateDir: sb.stateDir,
      workspaceRoot: sb.root, partnersRootDir: sb.partnersRootDir,
      adapters: { agy: rigAgy.adapter, 'claude-code': rigClaude.adapter },
      brokerMode: 'in-process',
      importSourceRoots: {
        antigravityDesktopDir: path.join(sb.root, 'none-agy'),
        antigravityCliDir: path.join(sb.root, 'none-cli'),
        claudeProjectsDir: path.join(sb.root, 'claude-projects'),
        geminiAgentsDir: path.join(sb.root, 'none-agents'),
      },
      autoStartScheduler: false, sseKeepaliveMs: 0,
    });

    try {
      const addr = await daemon.start();
      const imp = ((await (await fetch(`${addr.baseUrl}/api/imports/execute`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ source: 'claude', externalId: 'imp-sess-1' }),
      })).json()) as { data: ExecuteImportResult }).data;
      const convId = imp.conversation.id;

      // Wake main scope + create & wake a topic thread scope
      await fetch(`${addr.baseUrl}/api/conversations/${convId}/messages`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: 'Main scope msg' }),
      });
      await new Promise((r) => setTimeout(r, 30));
      const msgs = ((await (await fetch(`${addr.baseUrl}/api/conversations/${convId}/messages`)).json()) as { data: ChatMessageRecord[] }).data;
      const thrRes = await fetch(`${addr.baseUrl}/api/conversations/${convId}/threads`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ threadRootId: msgs[0].id, title: 'Branch' }),
      });
      const thr = ((await thrRes.json()) as { data: { id: string } }).data;
      await fetch(`${addr.baseUrl}/api/conversations/${convId}/messages`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ threadId: thr.id, content: 'Thread scope msg' }),
      });
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(rigClaude.openRequests.length, 2);

      const scanImported = ((await (await fetch(`${addr.baseUrl}/api/imports/scan`)).json()) as { data: ImportCandidateSummary[] }).data;
      assert.equal(scanImported[0]?.alreadyImported, true);

      // Stage 1: Soft-delete to Trash closes live handles but preserves messages and import record
      const trashRes = await fetch(`${addr.baseUrl}/api/conversations/${convId}`, { method: 'DELETE' });
      assert.equal(trashRes.status, 200);
      const trashedData = ((await trashRes.json()) as {
        data: { deletedId: string; mode: string; conversation?: ConversationRecord };
      }).data;
      assert.equal(trashedData.deletedId, convId);
      assert.equal(trashedData.mode, 'trashed');
      assert.ok(trashedData.conversation?.trashedAt);
      assert.equal(rigClaude.closedSessionIds.length, 2);
      assert.ok(daemon.service.store.listMessages({ conversationId: convId }).length > 0);

      // Restore from Trash via PATCH { trashed: false }
      const restoreRes = await fetch(`${addr.baseUrl}/api/conversations/${convId}`, {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ trashed: false }),
      });
      assert.equal(restoreRes.status, 200);
      assert.equal(((await restoreRes.json()) as { data: ConversationRecord }).data.trashedAt, null);

      // Move back to Trash then Stage 2 permanent delete (second DELETE without ?permanent=true also permanently deletes)
      await fetch(`${addr.baseUrl}/api/conversations/${convId}`, { method: 'DELETE' });
      const permDelRes = await fetch(`${addr.baseUrl}/api/conversations/${convId}`, { method: 'DELETE' });
      assert.equal(permDelRes.status, 200);
      assert.deepEqual(((await permDelRes.json()) as { data: { deletedId: string; mode: string } }).data, {
        deletedId: convId,
        mode: 'permanent',
      });

      assert.equal((await fetch(`${addr.baseUrl}/api/conversations/${convId}`)).status, 404);
      assert.equal(daemon.service.store.listMessages({ conversationId: convId }).length, 0);
      assert.equal(daemon.service.store.listPartnerScopeSessions(convId).length, 0);

      // Imported session is cleanly re-importable after permanent DELETE
      const scanAfterDel = ((await (await fetch(`${addr.baseUrl}/api/imports/scan`)).json()) as { data: ImportCandidateSummary[] }).data;
      assert.equal(scanAfterDel[0]?.alreadyImported, false);

      // Empty Trash endpoint: DELETE /api/conversations/trash purges only trashed conversations
      for (const cid of ['c_keep', 'c_t1', 'c_t2']) {
        const cRes = await fetch(`${addr.baseUrl}/api/conversations`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ id: cid, kind: 'dm', title: cid, cwd: sb.root, agentMode: 'main-agent', defaultHarness: 'claude-code' }),
        });
        assert.equal(cRes.status, 201);
      }
      await fetch(`${addr.baseUrl}/api/conversations/c_t1`, {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ trashed: true }),
      });
      await fetch(`${addr.baseUrl}/api/conversations/c_t2`, { method: 'DELETE' });
      const emptyRes = await fetch(`${addr.baseUrl}/api/conversations/trash`, { method: 'DELETE' });
      assert.equal(emptyRes.status, 200);
      const emptied = ((await emptyRes.json()) as { data: { purgedIds: string[]; purgedCount: number } }).data;
      assert.equal(emptied.purgedCount, 2);
      assert.deepEqual(emptied.purgedIds.sort(), ['c_t1', 'c_t2']);
      assert.equal((await fetch(`${addr.baseUrl}/api/conversations/c_keep`)).status, 200);
      assert.equal((await fetch(`${addr.baseUrl}/api/conversations/c_t1`)).status, 404);
      assert.equal((await fetch(`${addr.baseUrl}/api/conversations/c_t2`)).status, 404);
    } finally {
      await daemon.stop({ shutdownSessions: true });
    }
  });

  it('allows null/empty modelOverride and universal model+harness overrides across Custom Partner & Main Agent', async () => {
    const sb = createSandbox();
    const auditorDir = path.join(sb.partnersRootDir, 'research-auditor');
    fs.mkdirSync(auditorDir, { recursive: true });
    fs.writeFileSync(
      path.join(auditorDir, 'manifest.json'),
      JSON.stringify({
        id: 'research-auditor', name: 'Research Auditor', description: 'Audits',
        defaultHarness: 'agy', modelTier: 'pro', defaultModel: 'gemini-4-carbon',
        harnessModels: { agy: 'gemini-4-carbon', 'claude-code': 'claude-sonnet-4-6' },
        defaultEffort: 'medium', nativeTools: ['read_file'], skills: [], mcpServers: [],
      }),
    );
    fs.writeFileSync(path.join(auditorDir, 'SOUL.md'), '# Auditor\nVerify claims.\n');

    const rigAgy = createTrackingRig('agy');
    const rigClaude = createTrackingRig('claude-code');
    const daemon = createMbotDaemon({
      host: '127.0.0.1', port: 0, dbPath: sb.dbPath, stateDir: sb.stateDir,
      workspaceRoot: sb.root, partnersRootDir: sb.partnersRootDir,
      adapters: { agy: rigAgy.adapter, 'claude-code': rigClaude.adapter },
      brokerMode: 'in-process',
      autoStartScheduler: false, sseKeepaliveMs: 0,
    });

    try {
      const addr = await daemon.start();

      // Custom partner conversation launched with explicit modelOverride overriding manifest.defaultModel
      const convRes = await fetch(`${addr.baseUrl}/api/conversations`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 'conv_custom_ovr', kind: 'dm', title: 'Custom Override', cwd: sb.root,
          agentMode: 'custom-partner', members: [{ partnerId: 'research-auditor', role: 'lead' }],
          modelOverride: 'gemini-4-neon', effortLevel: 'xhigh',
        }),
      });
      assert.equal(convRes.status, 201);

      await fetch(`${addr.baseUrl}/api/conversations/conv_custom_ovr/messages`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: 'Turn 1 on neon' }),
      });
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(rigAgy.openRequests[0]?.sessionMode, 'custom-partner');
      assert.equal(rigAgy.openRequests[0]?.modelOverride, 'gemini-4-neon');
      assert.equal(rigAgy.openRequests[0]?.effortLevel, 'xhigh');

      // Live PATCH /api/conversations/:id/runtime updates model, then clearing to null reverts to partner default
      const patchRes = await fetch(`${addr.baseUrl}/api/conversations/conv_custom_ovr/runtime`, {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ modelOverride: 'gemini-4-hydrogen', effortLevel: 'high', ultracode: true }),
      });
      assert.equal(patchRes.status, 200);
      assert.deepEqual(rigAgy.configPatches[0], { model: 'gemini-4-hydrogen', effortLevel: 'high', ultracode: true });

      const clearRes = await fetch(`${addr.baseUrl}/api/conversations/conv_custom_ovr/runtime`, {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ modelOverride: null, effortLevel: null }),
      });
      assert.equal(clearRes.status, 200);
      const cleared = ((await clearRes.json()) as { data: ConversationRecord }).data;
      assert.equal(cleared.runtimeConfig?.modelOverride, undefined);
      assert.equal(cleared.runtimeConfig?.effortLevel, undefined);
      assert.deepEqual(rigAgy.configPatches[1], { model: 'gemini-4-carbon', effortLevel: 'medium', ultracode: true });

      // PostConversationMessageInput carrying harness + modelOverride switches harness and closes old agy handle
      const msgSwitchRes = await fetch(`${addr.baseUrl}/api/conversations/conv_custom_ovr/messages`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          content: 'Switch to Claude Opus',
          harness: 'claude-code',
          modelOverride: 'claude-opus-4-6',
          ultracode: true,
        }),
      });
      assert.equal(msgSwitchRes.status, 200);
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(rigAgy.closedSessionIds.length, 1);
      assert.equal(rigClaude.openRequests[0]?.modelOverride, 'claude-opus-4-6');
      assert.equal(rigClaude.openRequests[0]?.ultracode, true);
    } finally {
      await daemon.stop({ shutdownSessions: true });
    }
  });
});
