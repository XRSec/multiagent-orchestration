/**
 * Purpose: Integration tests for GET /api/conversations/:id/companion and BlackboardCoordinator.getConversationCompanionSnapshot.
 * Context: Verifies empty conversation defaults (80K watermark, active=false) and populated companion_sessions + E-seq + active digests.
 * Exports/Usage: Executed via `node --test packages/daemon-server/tests/companion-snapshot-route.test.ts`.
 * Prerequisites: Node >= 22.18.0 with built-in node:sqlite and node:test.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import {
  COMPANION_TOKEN_WATERMARK,
  CompanionSessionStore,
  GroupBlackboardStore,
  recordPostTurnEntry,
} from '../src/blackboard/index.ts';
import { buildConversationCompanionSnapshot } from '../src/blackboard/companion-snapshot.ts';
import type { ConversationCompanionSnapshot } from '../src/contracts.ts';
import { createDaemonHttpServer } from '../src/http/index.ts';
import { MbotDaemonService } from '../src/orchestrator/index.ts';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

async function createTestDaemonAndServer() {
  const root = makeTempDir('mbot-companion-route-');
  const partnersRootDir = path.join(root, 'partners');
  const workspaceRoot = path.join(root, 'workspace');
  const stateDir = path.join(root, '.mbot');
  fs.mkdirSync(partnersRootDir, { recursive: true });
  fs.mkdirSync(workspaceRoot, { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });

  const service = new MbotDaemonService({
    dbPath: path.join(stateDir, 'daemon.db'),
    partnersRootDir,
    workspaceRoot,
    stateDir,
    brokerMode: 'in-process',
    registerAgentsJson: 'none',
  });
  const server = createDaemonHttpServer(service, { port: 0, webUiDistDir: false });
  const addr = await server.start();
  return {
    service,
    baseUrl: addr.baseUrl,
    async dispose() {
      await server.stop();
      await service.close({ killSessions: true });
    },
  };
}

describe('GET /api/conversations/:id/companion', () => {
  it('returns inactive empty companion snapshot with 80K token watermark for a fresh conversation and 404 for missing', async () => {
    const ctx = await createTestDaemonAndServer();
    try {
      const conv = await ctx.service.createConversation({
        id: 'conv-empty-companion',
        kind: 'dm',
        agentMode: 'main-agent',
        title: 'Fresh DM',
        cwd: '/tmp/workspace',
        members: [],
      });

      const res = await fetch(`${ctx.baseUrl}/api/conversations/${encodeURIComponent(conv.id)}/companion`);
      assert.equal(res.status, 200);
      const body = (await res.json()) as { ok: boolean; data: ConversationCompanionSnapshot };
      assert.equal(body.ok, true);
      assert.equal(body.data.conversationId, conv.id);
      assert.equal(body.data.active, false);
      assert.deepEqual(body.data.session, {
        daemonSessionId: null,
        externalSessionId: null,
        harness: null,
        model: null,
        cumulativeTokens: 0,
        tokenWatermark: COMPANION_TOKEN_WATERMARK,
        updatedAt: null,
      });
      assert.deepEqual(body.data.entries, []);
      assert.deepEqual(body.data.activeDigests, []);

      const missingRes = await fetch(`${ctx.baseUrl}/api/conversations/conv-missing-404/companion`);
      assert.equal(missingRes.status, 404);
    } finally {
      await ctx.dispose();
    }
  });

  it('returns populated companion session, distilled E-seq entries, and active S/U/G digests via HTTP GET', async () => {
    const ctx = await createTestDaemonAndServer();
    try {
      const conv = await ctx.service.createConversation({
        id: 'conv-populated-companion',
        kind: 'dm',
        agentMode: 'main-agent',
        title: 'Populated Companion',
        cwd: '/tmp/workspace',
        members: [],
      });

      const sessionStore = new CompanionSessionStore(ctx.service.store.db);
      sessionStore.upsert({
        conversationId: conv.id,
        daemonSessionId: 'ds_comp_1',
        externalSessionId: 'ext_comp_abc',
        harness: 'claude-code',
        model: 'claude-haiku-4-5',
        cumulativeTokens: 14_250,
        updatedAt: '2026-12-05T10:15:00.000Z',
      });

      const bbStore = new GroupBlackboardStore(ctx.service.store.db);
      recordPostTurnEntry(bbStore, {
        conversationId: conv.id,
        actorId: 'user',
        summary: 'User requested Track T11 companion inspection view',
        fact: 'User asked to expose 1:1 Companion Distiller as a viewable Subagent',
        inferredIntent: 'Inspect companion session tokens, digests, and distilled E-seq entries',
        rawBytes: 128,
        touchedFiles: [],
      });
      recordPostTurnEntry(bbStore, {
        conversationId: conv.id,
        actorId: 'partner:lo-worker',
        summary: 'Implemented GET /api/conversations/:id/companion',
        fact: 'Backend companion snapshot endpoint implemented',
        inferredIntent: 'Wire Web UI CompanionSubagentView next',
        rawBytes: 512,
        touchedFiles: ['packages/daemon-server/src/http/blackboard-routes.ts'],
      });

      bbStore.applyDigestPatches(conv.id, [
        { op: 'ADD', scopeType: 'group', prefix: 'S', content: 'Companion route exposes 80K token meter and E-seq entries' },
        { op: 'ADD', scopeType: 'group', prefix: 'U', content: 'User prefers chat-aligned 760px Subagent views' },
        { op: 'ADD', scopeType: 'global', prefix: 'G', content: 'All TS files stay <= 500 lines' },
        { op: 'ADD', scopeType: 'group', keyId: 'S-99', content: 'Temporary digest to revoke' },
        { op: 'REVOKE', scopeType: 'group', targetKeyId: 'S-99' },
      ]);

      const res = await fetch(`${ctx.baseUrl}/api/conversations/${encodeURIComponent(conv.id)}/companion`);
      assert.equal(res.status, 200);
      const body = (await res.json()) as { ok: boolean; data: ConversationCompanionSnapshot };
      assert.equal(body.ok, true);
      assert.equal(body.data.conversationId, conv.id);
      assert.equal(body.data.active, true);
      assert.deepEqual(body.data.session, {
        daemonSessionId: 'ds_comp_1',
        externalSessionId: 'ext_comp_abc',
        harness: 'claude-code',
        model: 'claude-haiku-4-5',
        cumulativeTokens: 14_250,
        tokenWatermark: 80_000,
        updatedAt: '2026-12-05T10:15:00.000Z',
      });

      assert.equal(body.data.entries.length, 2);
      assert.equal(body.data.entries[0]?.entrySeq, 1);
      assert.equal(body.data.entries[0]?.actorId, 'user');
      assert.equal(body.data.entries[0]?.fact, 'User asked to expose 1:1 Companion Distiller as a viewable Subagent');
      assert.equal(body.data.entries[0]?.inferredIntent, 'Inspect companion session tokens, digests, and distilled E-seq entries');
      assert.deepEqual(body.data.entries[0]?.touchedFiles, []);

      assert.equal(body.data.entries[1]?.entrySeq, 2);
      assert.equal(body.data.entries[1]?.actorId, 'partner:lo-worker');
      assert.deepEqual(body.data.entries[1]?.touchedFiles, ['packages/daemon-server/src/http/blackboard-routes.ts']);
      assert.equal(body.data.entries[1]?.rawBytes, 512);

      const digestKeys = body.data.activeDigests.map((d) => d.keyId).sort();
      assert.deepEqual(digestKeys, ['G-1', 'S-1', 'U-1']);
    } finally {
      await ctx.dispose();
    }
  });

  it('keeps active=false when distillMode=off and no sessionRow exists despite residual entries/digests, and active=true otherwise', async () => {
    const ctx = await createTestDaemonAndServer();
    try {
      const convOffNoSess = await ctx.service.createConversation({
        id: 'conv-off-residual',
        kind: 'dm',
        agentMode: 'main-agent',
        title: 'Routine Off Residual',
        cwd: '/tmp/workspace',
        members: [],
        distillMode: 'off',
      });
      const convAutoEntries = await ctx.service.createConversation({
        id: 'conv-auto-entries',
        kind: 'dm',
        agentMode: 'main-agent',
        title: 'Auto With Entries',
        cwd: '/tmp/workspace',
        members: [],
        distillMode: 'auto',
      });

      const bbStore = new GroupBlackboardStore(ctx.service.store.db);
      const sessionStore = new CompanionSessionStore(ctx.service.store.db);

      recordPostTurnEntry(bbStore, {
        conversationId: convOffNoSess.id,
        actorId: 'partner:worker',
        summary: 'Residual entry when distillMode=off',
        rawBytes: 64,
        touchedFiles: [],
      });
      bbStore.applyDigestPatches(convOffNoSess.id, [
        { op: 'ADD', scopeType: 'group', keyId: 'S-1', content: 'Residual digest' },
      ]);

      const snapOffNoSess = buildConversationCompanionSnapshot({
        conversationId: convOffNoSess.id,
        blackboard: bbStore,
        sessionStore,
      });
      assert.equal(snapOffNoSess.distillMode, 'off');
      assert.equal(snapOffNoSess.entries.length, 1);
      assert.equal(snapOffNoSess.activeDigests.length, 1);
      assert.equal(snapOffNoSess.active, false);

      const httpOffRes = await fetch(`${ctx.baseUrl}/api/conversations/${encodeURIComponent(convOffNoSess.id)}/companion`);
      assert.equal(httpOffRes.status, 200);
      const httpOffBody = (await httpOffRes.json()) as { ok: boolean; data: ConversationCompanionSnapshot };
      assert.equal(httpOffBody.data.active, false);

      recordPostTurnEntry(bbStore, {
        conversationId: convAutoEntries.id,
        actorId: 'user',
        summary: 'Auto mode entry without sessionRow',
        rawBytes: 32,
        touchedFiles: [],
      });
      const snapAuto = buildConversationCompanionSnapshot({
        conversationId: convAutoEntries.id,
        blackboard: bbStore,
        sessionStore,
      });
      assert.equal(snapAuto.distillMode, 'auto');
      assert.equal(snapAuto.active, true);

      sessionStore.upsert({
        conversationId: convOffNoSess.id,
        daemonSessionId: 'ds_off_with_sess',
        externalSessionId: 'ext_off_with_sess',
        harness: 'agy',
        model: 'gemini-4-hydrogen',
        cumulativeTokens: 1_200,
        updatedAt: '2026-12-22T00:00:00.000Z',
      });
      const snapOffWithSess = buildConversationCompanionSnapshot({
        conversationId: convOffNoSess.id,
        blackboard: bbStore,
        sessionStore,
      });
      assert.equal(snapOffWithSess.distillMode, 'off');
      assert.equal(snapOffWithSess.active, true);
    } finally {
      await ctx.dispose();
    }
  });
});
