/**
 * Purpose: Integration and unit tests for Track T16 conversation metadata/cwd PATCH persistence and zero-tool POST /api/conversations/:id/btw.
 * Context: Verifies idempotent meta_json migration, shallow-merge/null-clear semantics, SSE conversation_upserted, and read-only zero-tool /btw execution.
 * Exports/Usage: Executed via `node --test packages/daemon-server/tests/conv-meta-and-btw.test.ts` or `npm --prefix packages/daemon-server run verify`.
 * Prerequisites: Node >= 22.18.0 with built-in node:sqlite and node:test.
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
import { GroupBlackboardStore } from '../src/blackboard/group-blackboard-store.ts';
import type { SideQuestionPromptExecutionInput } from '../src/blackboard/side-question-service.ts';
import type { ConversationRecord, DaemonStreamEnvelope, SideQuestionResult } from '../src/contracts.ts';
import { ensureConversationMetaColumn } from '../src/db/conversation-meta-migration.ts';
import { DaemonSqliteStore } from '../src/db/sqlite-store.ts';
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

function seedLegacyDbWithoutMetaJson(dbPath: string, cwd: string): void {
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
      cwd TEXT NOT NULL, keep_alive INTEGER NOT NULL DEFAULT 1,
      archived_at TEXT DEFAULT NULL, trashed_at TEXT DEFAULT NULL,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE TABLE conversation_members (
      conversation_id TEXT NOT NULL, partner_id TEXT NOT NULL, harness TEXT NOT NULL,
      role TEXT NOT NULL, position INTEGER NOT NULL, last_seen_seq INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (conversation_id, partner_id)
    );
  `);
  db.prepare(
    `INSERT INTO conversations VALUES ('conv_legacy_meta', 'dm', 'Legacy Meta Chat', 'all', ?, 1, NULL, NULL, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`,
  ).run(cwd);
  db.close();
}

function createZeroToolTrackingAdapter(harness: 'agy' | 'claude-code') {
  const openRequests: OpenPartnerSessionRequest[] = [];
  const prompts: string[] = [];
  const closedSessionIds: string[] = [];
  let seqSeed = 0;

  const adapter: HarnessAdapter = {
    id: harness,
    async openSession(request: OpenPartnerSessionRequest): Promise<HarnessSessionHandle> {
      openRequests.push(request);
      const sessionId = `btw_mock_${harness}_${++seqSeed}`;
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
          sessionId,
          partnerId,
          harness,
          cwd: request.cwd,
          state,
          latestSeq: seq,
          runtimeEpochSha256: request.artifact.snapshot.runtimeEpochSha256,
          driftDetected: false,
          updatedAt: new Date().toISOString(),
        }),
        async sendPrompt({ turnId, text }) {
          prompts.push(text);
          const tid = turnId ?? `turn_${++turnSeq}`;
          state = 'running';
          queueMicrotask(() => {
            if (state === 'closed') return;
            const ts = new Date().toISOString();
            emit({ kind: 'turn_started', sessionId, turnId: tid, partnerId, timestamp: ts, promptText: text } as NormalizedTurnEvent);
            emit({ kind: 'text_delta', sessionId, turnId: tid, partnerId, timestamp: ts, delta: 'Zero-tool adapter answer' } as NormalizedTurnEvent);
            state = 'idle';
            emit({ kind: 'turn_completed', sessionId, turnId: tid, partnerId, timestamp: ts, stopReason: 'end_turn' } as NormalizedTurnEvent);
          });
          return { turnId: tid };
        },
        async steer() { return { outcome: 'fallback_queued', reason: 'INPUT_BOUNDARY_BUSY' }; },
        async respondPermission() {},
        async updateSessionConfig() {},
        async abort() { state = 'idle'; },
        async close() {
          state = 'closed';
          closedSessionIds.push(sessionId);
          listeners.clear();
        },
        subscribe(listener) {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
      };
    },
  };

  return { adapter, openRequests, prompts, closedSessionIds };
}

describe('Track T16: Conversation meta/cwd persistence & zero-tool /btw', () => {
  it('idempotently migrates meta_json and persists cwd + shallow-merged meta with SSE conversation_upserted', async () => {
    const root = makeTempDir('mbot-t16-meta-');
    const partnersRootDir = path.join(root, 'partners');
    const workspaceRoot = path.join(root, 'workspace');
    const stateDir = path.join(root, '.mbot');
    fs.mkdirSync(partnersRootDir, { recursive: true });
    fs.mkdirSync(workspaceRoot, { recursive: true });
    fs.mkdirSync(stateDir, { recursive: true });
    const dbPath = path.join(stateDir, 'daemon.db');

    seedLegacyDbWithoutMetaJson(dbPath, workspaceRoot);

    const service = new MbotDaemonService({
      dbPath,
      partnersRootDir,
      workspaceRoot,
      stateDir,
      brokerMode: 'in-process',
      registerAgentsJson: 'none',
    });
    await service.engineService.upsertClaudeProvider({ id: 'test-claude', name: 'Test Claude', providerKind: 'anthropic-official', activate: true });
    const server = createDaemonHttpServer(service, { port: 0, webUiDistDir: false });
    const addr = await server.start();
    const events: DaemonStreamEnvelope[] = [];
    const unsubscribe = service.subscribeStream((env) => events.push(env));

    try {
      // Idempotent second call must succeed cleanly
      ensureConversationMetaColumn(service.store.db);
      const cols = service.store.db.prepare('PRAGMA table_info(conversations)').all() as Array<{ name?: string }>;
      assert.ok(cols.some((c) => c.name === 'meta_json'));

      const initialGet = await fetch(`${addr.baseUrl}/api/conversations/conv_legacy_meta`);
      assert.equal(initialGet.status, 200);
      const initialConv = ((await initialGet.json()) as { data: ConversationRecord }).data;
      assert.equal(initialConv.meta, undefined);
      assert.equal(initialConv.cwd, workspaceRoot);

      // 1. PATCH with cwd ONLY
      const movedCwd = path.join(root, 'moved-project');
      const cwdRes = await fetch(`${addr.baseUrl}/api/conversations/conv_legacy_meta`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ cwd: `  ${movedCwd}  ` }),
      });
      assert.equal(cwdRes.status, 200);
      const afterCwd = ((await cwdRes.json()) as { data: ConversationRecord }).data;
      assert.equal(afterCwd.cwd, movedCwd);
      assert.equal(afterCwd.title, 'Legacy Meta Chat');

      // 2. PATCH with meta ONLY ({ muted: true, labelColor: 'blue' })
      const metaRes1 = await fetch(`${addr.baseUrl}/api/conversations/conv_legacy_meta`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ meta: { muted: true, labelColor: 'blue' } }),
      });
      assert.equal(metaRes1.status, 200);
      const afterMeta1 = ((await metaRes1.json()) as { data: ConversationRecord }).data;
      assert.deepEqual(afterMeta1.meta, { muted: true, labelColor: 'blue' });

      // 3. PATCH clearing labelColor via null while keeping muted
      const metaRes2 = await fetch(`${addr.baseUrl}/api/conversations/conv_legacy_meta`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ meta: { labelColor: null } }),
      });
      assert.equal(metaRes2.status, 200);
      const afterMeta2 = ((await metaRes2.json()) as { data: ConversationRecord }).data;
      assert.deepEqual(afterMeta2.meta, { muted: true });

      // 4. Verify SSE conversation_upserted events emitted with updated cwd & meta
      const upsertedEvents = events.filter((e) => e.payload.type === 'conversation_upserted');
      assert.equal(upsertedEvents.length, 3);
      assert.deepEqual(
        (upsertedEvents[2]?.payload as { type: 'conversation_upserted'; conversation: ConversationRecord }).conversation.meta,
        { muted: true },
      );

      // 5. Verify persistence across GET /:id, GET /api/conversations, and fresh store reopen
      const listRes = await fetch(`${addr.baseUrl}/api/conversations`);
      assert.equal(listRes.status, 200);
      const listData = ((await listRes.json()) as { data: ConversationRecord[] }).data;
      const found = listData.find((c) => c.id === 'conv_legacy_meta');
      assert.equal(found?.cwd, movedCwd);
      assert.deepEqual(found?.meta, { muted: true });

      const reopenedStore = new DaemonSqliteStore(dbPath);
      try {
        const persisted = reopenedStore.getConversation('conv_legacy_meta');
        assert.equal(persisted?.cwd, movedCwd);
        assert.deepEqual(persisted?.meta, { muted: true });
      } finally {
        reopenedStore.close();
      }

      // 6. Clearing last remaining meta key removes meta cleanly
      const metaClearRes = await fetch(`${addr.baseUrl}/api/conversations/conv_legacy_meta`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ meta: { muted: null } }),
      });
      assert.equal(metaClearRes.status, 200);
      assert.equal(((await metaClearRes.json()) as { data: ConversationRecord }).data.meta, undefined);

      // 7. Blank cwd rejected with 400
      const badCwdRes = await fetch(`${addr.baseUrl}/api/conversations/conv_legacy_meta`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ cwd: '   ' }),
      });
      assert.equal(badCwdRes.status, 400);
    } finally {
      unsubscribe();
      await server.stop();
      await service.close({ killSessions: true });
    }
  });

  it('POST /api/conversations/:id/btw assembles digests + last 16 trimmed root messages + history, enforces zero tools, and leaves main messages untouched', async () => {
    const root = makeTempDir('mbot-t16-btw-hook-');
    const partnersRootDir = path.join(root, 'partners');
    const workspaceRoot = path.join(root, 'workspace');
    const stateDir = path.join(root, '.mbot');
    fs.mkdirSync(partnersRootDir, { recursive: true });
    fs.mkdirSync(workspaceRoot, { recursive: true });
    fs.mkdirSync(stateDir, { recursive: true });

    const capturedExecutions: SideQuestionPromptExecutionInput[] = [];
    const service = new MbotDaemonService({
      dbPath: path.join(stateDir, 'daemon.db'),
      partnersRootDir,
      workspaceRoot,
      stateDir,
      brokerMode: 'in-process',
      registerAgentsJson: 'none',
      sideQuestionExecutor: async (input) => {
        capturedExecutions.push(input);
        return { answer: 'Side answer referencing **G-1** and msg-20.', model: input.model };
      },
    });
    service.updateSettings({ defaultAuxModel: 'claude-haiku-4-5' });
    await service.engineService.upsertClaudeProvider({ id: 'test-claude', name: 'Test Claude', providerKind: 'anthropic-official', activate: true });

    const server = createDaemonHttpServer(service, { port: 0, webUiDistDir: false });
    const addr = await server.start();
    const streamEvents: DaemonStreamEnvelope[] = [];
    const unsubscribe = service.subscribeStream((env) => streamEvents.push(env));

    try {
      const conv = await service.createConversation({
        id: 'conv_btw_ctx',
        kind: 'dm',
        agentMode: 'main-agent',
        title: 'Refactor Auth Flow',
        cwd: '/tmp/auth-workspace',
        members: [],
      });

      const bbStore = new GroupBlackboardStore(service.store.db);
      bbStore.applyDigestPatches(conv.id, [
        { op: 'ADD', scopeType: 'global', prefix: 'G', content: 'Always enforce erasableSyntaxOnly' },
        { op: 'ADD', scopeType: 'group', prefix: 'S', content: 'Auth module uses JWT cookies' },
        { op: 'ADD', scopeType: 'group', prefix: 'U', content: 'User prefers concise TypeScript diffs' },
        { op: 'ADD', scopeType: 'group', keyId: 'S-99', content: 'Revoked obsolete digest' },
        { op: 'REVOKE', scopeType: 'group', targetKeyId: 'S-99' },
      ]);

      // Seed 20 root messages (message #18 includes an oversized fenced code block for trimming check)
      const longCodeBlock = '```ts\n' + 'const x = 1;\n'.repeat(120) + '```';
      let rootAnchorId = '';
      for (let i = 1; i <= 20; i += 1) {
        const content = i === 18 ? `Root message 18 with code:\n${longCodeBlock}` : `Root message #${i}`;
        const { message } = service.store.appendMessage({
          streamSeq: i,
          conversationId: conv.id,
          senderKind: i % 2 === 1 ? 'user' : 'partner',
          senderId: i % 2 === 1 ? 'user' : 'default',
          content,
        });
        if (i === 1) rootAnchorId = message.id;
      }

      // Seed a topic thread message that must NOT leak into main root messages window
      const thread = service.store.createThread({
        conversationId: conv.id,
        threadRootId: rootAnchorId,
        title: 'Side Branch',
      });
      service.store.appendMessage({
        streamSeq: 21,
        conversationId: conv.id,
        threadId: thread.id,
        senderKind: 'user',
        senderId: 'user',
        content: 'Isolated thread message should be excluded',
      });

      const countMessages = () =>
        (service.store.db.prepare('SELECT COUNT(*) AS cnt FROM messages WHERE conversation_id = ?').get(conv.id) as { cnt: number }).cnt;
      const beforeCount = countMessages();
      assert.equal(beforeCount, 21);
      const eventsBeforeBtw = streamEvents.length;

      const btwRes = await fetch(`${addr.baseUrl}/api/conversations/${encodeURIComponent(conv.id)}/btw`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          question: '  Why does auth use JWT cookies?  ',
          history: [{ question: 'Earlier side Q', answer: 'Earlier side A' }],
        }),
      });
      assert.equal(btwRes.status, 200);
      const body = (await btwRes.json()) as { ok: boolean; data: SideQuestionResult };
      assert.equal(body.ok, true);
      assert.equal(body.data.conversationId, conv.id);
      assert.equal(body.data.question, 'Why does auth use JWT cookies?');
      assert.equal(body.data.answer, 'Side answer referencing **G-1** and msg-20.');
      assert.equal(body.data.model, 'claude-haiku-4-5');
      assert.equal(typeof body.data.id, 'string');
      assert.ok(body.data.id.startsWith('btw_'));
      assert.equal(typeof body.data.durationMs, 'number');
      assert.ok(body.data.durationMs >= 0);
      assert.ok(!Number.isNaN(Date.parse(body.data.createdAt)));

      // Verify zero-tool constraints & resolved model
      assert.equal(capturedExecutions.length, 1);
      const exec = capturedExecutions[0]!;
      assert.deepEqual(exec.nativeTools, []);
      assert.deepEqual(exec.mcpServers, {});
      assert.equal(exec.model, 'claude-haiku-4-5');
      assert.equal(exec.cwd, '/tmp/auth-workspace');

      // Verify prompt context assembly
      assert.ok(exec.prompt.includes('Title: Refactor Auth Flow'));
      assert.ok(exec.prompt.includes('Workspace CWD: /tmp/auth-workspace'));
      assert.ok(exec.prompt.includes('[G-1] Always enforce erasableSyntaxOnly'));
      assert.ok(exec.prompt.includes('[S-1] Auth module uses JWT cookies'));
      assert.ok(exec.prompt.includes('[U-1] User prefers concise TypeScript diffs'));
      assert.ok(!exec.prompt.includes('Revoked obsolete digest'));
      assert.ok(!exec.prompt.includes('Root message #4\n'));
      assert.ok(exec.prompt.includes('Root message #5'));
      assert.ok(exec.prompt.includes('Root message #20'));
      assert.ok(exec.prompt.includes('[code/log omitted:'));
      assert.ok(!exec.prompt.includes('Isolated thread message should be excluded'));
      assert.ok(exec.prompt.includes('Q1: Earlier side Q'));
      assert.ok(exec.prompt.includes('A1: Earlier side A'));
      assert.ok(exec.prompt.includes('Why does auth use JWT cookies?'));

      // HARD INVARIANT: main messages table and SSE stream unchanged
      assert.equal(countMessages(), beforeCount);
      assert.equal(streamEvents.length, eventsBeforeBtw);

      // 404 for unknown conversationId
      const missingRes = await fetch(`${addr.baseUrl}/api/conversations/conv_does_not_exist/btw`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ question: 'Hello?' }),
      });
      assert.equal(missingRes.status, 404);

      // 400 for empty / whitespace question
      const emptyRes = await fetch(`${addr.baseUrl}/api/conversations/${encodeURIComponent(conv.id)}/btw`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ question: '   ' }),
      });
      assert.equal(emptyRes.status, 400);
    } finally {
      unsubscribe();
      await server.stop();
      await service.close({ killSessions: true });
    }
  });

  it('executes ephemeral zero-tool HarnessSessionHandle turn and closes handle cleanly without touching main session', async () => {
    const root = makeTempDir('mbot-t16-btw-adapter-');
    const partnersRootDir = path.join(root, 'partners');
    const workspaceRoot = path.join(root, 'workspace');
    const stateDir = path.join(root, '.mbot');
    fs.mkdirSync(partnersRootDir, { recursive: true });
    fs.mkdirSync(workspaceRoot, { recursive: true });
    fs.mkdirSync(stateDir, { recursive: true });

    const rig = createZeroToolTrackingAdapter('claude-code');
    const service = new MbotDaemonService({
      dbPath: path.join(stateDir, 'daemon.db'),
      partnersRootDir,
      workspaceRoot,
      stateDir,
      brokerMode: 'in-process',
      adapters: { 'claude-code': rig.adapter },
      registerAgentsJson: 'none',
    });
    await service.engineService.upsertClaudeProvider({ id: 'test-claude', name: 'Test Claude', providerKind: 'anthropic-official', activate: true });
    const server = createDaemonHttpServer(service, { port: 0, webUiDistDir: false });
    const addr = await server.start();

    try {
      const conv = await service.createConversation({
        id: 'conv_btw_adapter',
        kind: 'dm',
        agentMode: 'main-agent',
        title: 'Adapter Test',
        cwd: workspaceRoot,
        members: [],
      });

      const res = await fetch(`${addr.baseUrl}/api/conversations/${encodeURIComponent(conv.id)}/btw`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ question: 'What is happening?' }),
      });
      assert.equal(res.status, 200);
      const data = ((await res.json()) as { data: SideQuestionResult }).data;
      assert.equal(data.answer, 'Zero-tool adapter answer');
      assert.equal(rig.openRequests.length, 1);

      const req = rig.openRequests[0]! as OpenPartnerSessionRequest & {
        nativeTools?: readonly string[];
        mcpServers?: Record<string, unknown>;
      };
      assert.equal(req.sessionRole, 'ephemeral');
      assert.equal(req.sessionMode, 'custom-partner');
      assert.equal(req.useDefaultAgent, false);
      assert.deepEqual(req.nativeTools, []);
      assert.deepEqual(req.mcpServers, {});
      assert.equal(req.artifact.subagentSpec.enableWriteTools, false);
      assert.equal(req.artifact.subagentSpec.enableMcpTools, false);
      assert.deepEqual(req.artifact.snapshot.allowedNativeTools, []);
      assert.deepEqual(req.artifact.snapshot.resolvedMcpServers, []);
      assert.equal(rig.closedSessionIds.length, 1);
      assert.equal(service.store.listMessages({ conversationId: conv.id }).length, 0);
    } finally {
      await server.stop();
      await service.close({ killSessions: true });
    }
  });
});
