/**
 * Purpose: E2E and unit tests for Track T87 Part A native source-session materialization, blackboard mirroring, 60m TTL, stale-turn-reconciler, and managed harness continuation.
 * Context: Replaces T86 parallel direct-session tests while preserving regression coverage for 60m Gemini cache idle TTL, ghost turn reconciliation, and /managed-harnesses/:runId/continue.
 * Exports/Usage: Executed via `node --test packages/daemon-server/tests/t87-open-source-session.test.ts`.
 * Prerequisites: Node >= 22.18.0, @multiagent/agent-bridge, and ../src/index.ts.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import {
  SessionRunnerBrokerClient,
  SessionRunnerBrokerServer,
  readBrokerDiscoveryRecord,
} from '@multiagent/agent-bridge';
import type {
  HarnessAdapter,
  HarnessId,
  HarnessSessionHandle,
  NormalizedTurnEvent,
  OpenPartnerSessionRequest,
} from '@multiagent/agent-bridge/contracts';
import {
  MbotDaemonService,
  createDaemonHttpServer,
  type ChatMessageRecord,
  type ConversationRecord,
  type DaemonStreamEnvelope,
  type OpenSourceSessionResult,
} from '../src/index.ts';
import { runCleanups } from './helpers/broker-cleanup.ts';
import {
  GEMINI_CACHE_HOT_LEASE_IDLE_MS,
  evaluatePartnerSessionLease,
} from '../src/orchestrator/session-lease-helper.ts';
import {
  DEFAULT_STALE_TURN_AGE_MS,
  reconcileStaleStreamTurns,
} from '../src/orchestrator/stale-turn-reconciler.ts';

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

interface FakeSessionCtrl {
  readonly request: OpenPartnerSessionRequest;
  readonly sessionId: string;
  readonly externalSessionId: string;
  readonly prompts: string[];
  readonly steered: string[];
  closed: boolean;
  finishTurn(replyText: string): void;
}

const cleanups: Array<() => Promise<void> | void> = [];
const stateDirs: string[] = [];

afterEach(async () => {
  await runCleanups(cleanups, stateDirs);
  stateDirs.length = 0;
});

function mkTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writePartners(partnersRootDir: string): void {
  for (const id of ['partner-a', 'partner-b']) {
    const dir = path.join(partnersRootDir, id);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'manifest.json'),
      JSON.stringify({
        id,
        name: `Name-${id}`,
        description: `Test ${id}`,
        defaultHarness: 'claude-code',
        modelTier: 'pro',
        nativeTools: ['Read', 'Bash'],
        skills: [],
        mcpServers: [],
      }),
      'utf8',
    );
    fs.writeFileSync(path.join(dir, 'SOUL.md'), `You are ${id}.\n`, 'utf8');
  }
}

function writeClaudeTranscript(
  claudeProjectsDir: string,
  externalSessionId: string,
  turns: ReadonlyArray<{ userText: string; replyText: string; assistantUuid?: string }>,
): void {
  const projDir = path.join(claudeProjectsDir, 'test-project');
  fs.mkdirSync(projDir, { recursive: true });
  const lines: string[] = [];
  for (let i = 0; i < turns.length; i += 1) {
    const t = turns[i];
    lines.push(
      JSON.stringify({
        type: 'user',
        uuid: `u-${i}`,
        timestamp: `2026-12-10T10:0${i}:00.000Z`,
        message: { role: 'user', content: t.userText },
      }),
    );
    lines.push(
      JSON.stringify({
        type: 'assistant',
        uuid: t.assistantUuid ?? `a-${i}`,
        timestamp: `2026-12-10T10:0${i}:01.000Z`,
        message: { role: 'assistant', content: [{ type: 'text', text: t.replyText }] },
      }),
    );
  }
  fs.writeFileSync(path.join(projDir, `${externalSessionId}.jsonl`), `${lines.join('\n')}\n`, 'utf8');
}

function createFakeClaudeAdapter(
  controls: FakeSessionCtrl[],
  options?: { holdTurn?: boolean; fixedExternalId?: string },
): HarnessAdapter {
  let counter = 0;
  return {
    id: 'claude-code',
    async openSession(request: OpenPartnerSessionRequest): Promise<HarnessSessionHandle> {
      counter += 1;
      const sessionId = request.daemonSessionId ?? request.sessionId ?? `sess-${counter}`;
      const externalSessionId = request.resumeExternalSessionId ?? options?.fixedExternalId ?? `ext-claude-${counter}`;
      let seq = 0;
      let turnSeq = 0;
      let state: 'idle' | 'running' | 'closed' = 'idle';
      let activeTurnId: string | undefined;
      const listeners = new Set<(e: NormalizedTurnEvent) => void>();
      const emit = (partial: DistributiveOmit<NormalizedTurnEvent, 'seq' | 'sessionId' | 'partnerId' | 'timestamp'>) => {
        seq += 1;
        const ev = { ...partial, seq, sessionId, partnerId: request.artifact.partnerId, timestamp: new Date().toISOString() } as NormalizedTurnEvent;
        for (const fn of [...listeners]) fn(ev);
      };
      const ctrl: FakeSessionCtrl = {
        request,
        sessionId,
        externalSessionId,
        prompts: [],
        steered: [],
        closed: false,
        finishTurn(replyText: string) {
          const turnId = activeTurnId ?? `turn-${turnSeq}`;
          emit({ kind: 'text_delta', turnId, delta: replyText });
          state = 'idle';
          activeTurnId = undefined;
          emit({ kind: 'turn_completed', turnId, stopReason: 'end_turn', usage: { totalContextTokens: 320 } });
        },
      };
      controls.push(ctrl);
      return {
        sessionId,
        externalSessionId,
        partnerId: request.artifact.partnerId,
        harness: 'claude-code',
        snapshot: request.artifact.snapshot,
        getState: () => ({
          sessionId,
          partnerId: request.artifact.partnerId,
          harness: 'claude-code',
          cwd: request.cwd,
          state,
          ...(activeTurnId ? { activeTurnId } : {}),
          latestSeq: seq,
          runtimeEpochSha256: request.artifact.snapshot.runtimeEpochSha256,
          driftDetected: false,
          updatedAt: new Date().toISOString(),
        }),
        async sendPrompt(input) {
          turnSeq += 1;
          const turnId = input.turnId ?? `turn-${turnSeq}`;
          ctrl.prompts.push(input.text);
          state = 'running';
          activeTurnId = turnId;
          emit({ kind: 'turn_started', turnId, promptText: input.text });
          if (options?.holdTurn) return { turnId };
          ctrl.finishTurn(`Reply#${turnSeq}: ${input.text}`);
          return { turnId };
        },
        async steer(input) {
          ctrl.steered.push(input.text);
          return { outcome: 'injected' };
        },
        async respondPermission() {},
        async updateSessionConfig() {},
        async abort() {
          state = 'idle';
          activeTurnId = undefined;
        },
        async close() {
          ctrl.closed = true;
          state = 'closed';
          listeners.clear();
        },
        subscribe(listener) {
          listeners.add(listener);
          return () => { listeners.delete(listener); };
        },
      };
    },
  };
}

async function apiJson<T>(baseUrl: string, method: string, reqPath: string, body?: unknown): Promise<{ status: number; json: T }> {
  const res = await fetch(`${baseUrl}${reqPath}`, {
    method,
    headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const json = (await res.json()) as T;
  return { status: res.status, json };
}

function connectSse(port: number): {
  events: DaemonStreamEnvelope[];
  waitFor: (predicate: (events: DaemonStreamEnvelope[]) => boolean, timeoutMs?: number) => Promise<void>;
} {
  const events: DaemonStreamEnvelope[] = [];
  const waiters: Array<() => void> = [];
  let buf = '';
  const req = http.request({ host: '127.0.0.1', port, method: 'GET', path: '/api/events' }, (res) => {
    res.setEncoding('utf8');
    res.on('data', (chunk: string) => {
      buf += chunk;
      let idx: number;
      while ((idx = buf.indexOf('\n\n')) !== -1) {
        const frame = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        const dataLines = frame.split('\n').filter((l) => l.startsWith('data: ')).map((l) => l.slice(6));
        if (dataLines.length === 0) continue;
        const parsed = JSON.parse(dataLines.join('\n')) as DaemonStreamEnvelope | { payload?: undefined };
        if (parsed && 'payload' in parsed && parsed.payload) {
          events.push(parsed as DaemonStreamEnvelope);
        }
        while (waiters.length > 0) waiters.shift()!();
      }
    });
  });
  req.end();
  cleanups.push(() => { req.destroy(); });
  return {
    events,
    waitFor: async (predicate, timeoutMs = 4_000) => {
      const start = Date.now();
      while (!predicate(events)) {
        if (Date.now() - start > timeoutMs) throw new Error('Timed out waiting for SSE event');
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 30);
          waiters.push(() => { clearTimeout(timer); resolve(); });
        });
      }
    },
  };
}

describe('t87-open-source-session', () => {
  it('materializes real hidden 1:1 DM from group partner session, syncs turns idempotently, resumes exact externalSessionId, and mirrors to parent group blackboard', async () => {
    const root = mkTempDir('t87-open-');
    const partnersRootDir = path.join(root, 'partners');
    const stateDir = path.join(root, '.mbot');
    const claudeProjectsDir = path.join(root, 'claude-projects');
    const extraDir = path.join(root, 'extra-repo');
    fs.mkdirSync(extraDir, { recursive: true });
    writePartners(partnersRootDir);

    const controls: FakeSessionCtrl[] = [];
    const adapter = createFakeClaudeAdapter(controls, { fixedExternalId: 'ext-real-session-1' });
    writeClaudeTranscript(claudeProjectsDir, 'ext-real-session-1', [
      { userText: 'Initial group question', replyText: 'Initial group answer', assistantUuid: 'turn-1' },
    ]);

    const daemon = new MbotDaemonService({
      partnersRootDir,
      workspaceRoot: root,
      stateDir,
      brokerMode: 'in-process',
      adapters: { 'claude-code': adapter },
      importSourceRoots: { claudeProjectsDir, stateDir },
      enforceClaudeAvailability: false,
      keepDaemonAlive: false,
    });
    cleanups.push(() => daemon.close());

    const server = createDaemonHttpServer(daemon, {
      stateDir,
      importSourceRoots: { claudeProjectsDir, stateDir },
    });
    const addr = await server.start();
    cleanups.push(() => server.stop());
    const sse = connectSse(addr.port);

    // 0. 404 SOURCE_SESSION_NOT_FOUND when no externalSessionId exists anywhere
    const emptyGroupRes = await apiJson<{ ok: boolean; data: ConversationRecord }>(addr.baseUrl, 'POST', '/api/conversations', {
      kind: 'group',
      title: 'T87 Empty Group',
      cwd: root,
      harness: 'claude-code',
      extraDirs: [extraDir],
      modelOverride: 'sonnet',
      effortLevel: 'high',
      members: [
        { partnerId: 'partner-a', harness: 'claude-code', role: 'lead' },
        { partnerId: 'partner-b', harness: 'claude-code', role: 'specialist' },
      ],
    });
    assert.equal(emptyGroupRes.status, 201);
    const groupId = emptyGroupRes.json.data.id;

    const notFoundOpen = await apiJson<{ ok: boolean; error: { code: string; message: string } }>(
      addr.baseUrl,
      'POST',
      `/api/conversations/${groupId}/open-source-session`,
      { partnerId: 'partner-a' },
    );
    assert.equal(notFoundOpen.status, 404);
    assert.equal(notFoundOpen.json.error.code, 'SOURCE_SESSION_NOT_FOUND');
    assert.equal(notFoundOpen.json.error.message, '该消息尚未关联底层 CLI 会话，无法打开原始会话。');

    // 1. Run a normal group turn for partner-a
    const postGroup = await apiJson<{ ok: boolean; data: unknown }>(addr.baseUrl, 'POST', `/api/conversations/${groupId}/messages`, {
      content: '@partner-a Initial group question',
    });
    assert.equal(postGroup.status, 200, JSON.stringify(postGroup.json));
    await sse.waitFor((evs) => evs.some((e) => e.payload.type === 'message_created' && e.payload.message.senderId === 'partner-a'));

    const groupMsgs = daemon.listMessages({ conversationId: groupId });
    assert.equal(groupMsgs.length, 2);
    const partnerGroupMsg = groupMsgs.find((m) => m.senderId === 'partner-a')!;
    const groupScopeBefore = daemon.store.getPartnerScopeSession(groupId, null, 'partner-a')!;
    assert.equal(groupScopeBefore.externalSessionId, 'ext-real-session-1');
    const bbBeforeCount = daemon.getConversationBlackboard(groupId).entries.length;

    // 2. Open source session -> creates real kind:'dm' conversation with hiddenInSidebar & synced transcript, closes idle group handle
    const open1 = await apiJson<{ ok: boolean; data: OpenSourceSessionResult }>(
      addr.baseUrl,
      'POST',
      `/api/conversations/${groupId}/open-source-session`,
      { partnerId: 'partner-a', messageId: partnerGroupMsg.id },
    );
    assert.equal(open1.status, 200, JSON.stringify(open1.json));
    const { conversation: sessionConv, targetMessageId, syncedCount, externalSessionId, isHistorical } = open1.json.data;
    assert.equal(sessionConv.kind, 'dm');
    assert.equal(sessionConv.title, 'Name-partner-a');
    assert.equal(sessionConv.meta?.hiddenInSidebar, true);
    assert.equal(sessionConv.meta?.sourceGroupId, groupId);
    assert.equal(sessionConv.meta?.sourceGroupTitle, 'T87 Empty Group');
    assert.equal(sessionConv.meta?.sourcePartnerId, 'partner-a');
    assert.equal(sessionConv.meta?.sourceSessionExternalId, 'ext-real-session-1');
    assert.equal(sessionConv.meta?.sourceSessionHarness, 'claude-code');
    assert.deepEqual(sessionConv.meta?.extraDirs, emptyGroupRes.json.data.meta?.extraDirs);
    assert.equal(sessionConv.runtimeConfig?.modelOverride, 'sonnet');
    assert.equal(sessionConv.runtimeConfig?.effortLevel, 'high');
    assert.equal(externalSessionId, 'ext-real-session-1');
    assert.equal(isHistorical, false);
    assert.equal(syncedCount, 2);
    assert.ok(targetMessageId);
    assert.equal(controls[0].closed, true, 'Idle pooled session on parent group with same externalSessionId must be closed');

    const sessionMsgs1 = daemon.listMessages({ conversationId: sessionConv.id });
    assert.equal(sessionMsgs1.length, 2);
    assert.equal(sessionMsgs1[0].senderKind, 'user');
    assert.equal(sessionMsgs1[1].id, targetMessageId);

    // Verify partner_thread_sessions binding on sessionConv without touching parent group's pointer
    const boundScope = daemon.store.getPartnerScopeSession(sessionConv.id, null, 'partner-a');
    assert.equal(boundScope?.externalSessionId, 'ext-real-session-1');
    assert.equal(daemon.store.getPartnerScopeSession(groupId, null, 'partner-a')?.externalSessionId, 'ext-real-session-1');

    // Verify conversation_upserted emitted
    await sse.waitFor((evs) => evs.some((e) => e.payload.type === 'conversation_upserted' && e.payload.conversation.id === sessionConv.id));

    // 3. Idempotent re-open creates 0 duplicates
    const open2 = await apiJson<{ ok: boolean; data: OpenSourceSessionResult }>(
      addr.baseUrl,
      'POST',
      `/api/conversations/${groupId}/open-source-session`,
      { partnerId: 'partner-a', messageId: partnerGroupMsg.id },
    );
    assert.equal(open2.status, 200);
    assert.equal(open2.json.data.conversation.id, sessionConv.id);
    assert.equal(open2.json.data.syncedCount, 0);
    assert.equal(daemon.listMessages({ conversationId: sessionConv.id }).length, 2);

    // 4. Normal postMessage in sessionConv resumes ext-real-session-1, avoids parent group message spam, and mirrors into parent group blackboard
    const followUpRes = await apiJson<{ ok: boolean; data: { userMessage: ChatMessageRecord } }>(
      addr.baseUrl,
      'POST',
      `/api/conversations/${sessionConv.id}/messages`,
      { content: 'Follow-up inside native source session' },
    );
    assert.equal(followUpRes.status, 200);
    await sse.waitFor((evs) =>
      evs.some((e) => e.payload.type === 'message_created' && e.payload.message.conversationId === sessionConv.id && e.payload.message.senderKind === 'partner'),
    );

    assert.equal(controls.length, 2);
    assert.equal(controls[1].request.resumeExternalSessionId, 'ext-real-session-1');
    assert.ok(!controls[1].request.forkSession);

    // Session conversation now has 4 messages; parent group still has 2 messages!
    assert.equal(daemon.listMessages({ conversationId: sessionConv.id }).length, 4);
    assert.equal(daemon.listMessages({ conversationId: groupId }).length, 2);

    // Parent group's blackboard received a deterministic mirrored entry
    const bbAfter = daemon.getConversationBlackboard(groupId);
    assert.ok(bbAfter.entries.length > bbBeforeCount, 'Expected parent group blackboard E-seq to increment');
    const mirroredEntry = bbAfter.entries.at(-1)!;
    assert.match(mirroredEntry.summary, /Follow-up inside native source session/);

    // Re-opening after disk transcript includes the native follow-up must not duplicate user/partner messages
    const nativePartnerReply = daemon.listMessages({ conversationId: sessionConv.id }).at(-1)!.content;
    writeClaudeTranscript(claudeProjectsDir, 'ext-real-session-1', [
      { userText: 'Initial group question', replyText: 'Initial group answer', assistantUuid: 'turn-1' },
      { userText: 'Follow-up inside native source session', replyText: nativePartnerReply, assistantUuid: 'jsonl-uuid-2' },
    ]);
    const open3 = await apiJson<{ ok: boolean; data: OpenSourceSessionResult }>(
      addr.baseUrl,
      'POST',
      `/api/conversations/${groupId}/open-source-session`,
      { partnerId: 'partner-a', externalSessionId: 'ext-real-session-1' },
    );
    assert.equal(open3.status, 200);
    assert.equal(open3.json.data.syncedCount, 0);
    assert.equal(daemon.listMessages({ conversationId: sessionConv.id }).length, 4);
  });

  it('opens historical externalSessionId as isHistorical=true and resumes it without overwriting current group session pointer', async () => {
    const root = mkTempDir('t87-historical-');
    const partnersRootDir = path.join(root, 'partners');
    const stateDir = path.join(root, '.mbot');
    const claudeProjectsDir = path.join(root, 'claude-projects');
    stateDirs.push(stateDir);
    writePartners(partnersRootDir);

    const controls: FakeSessionCtrl[] = [];
    const adapter = createFakeClaudeAdapter(controls, { fixedExternalId: 'ext-hist-1' });
    writeClaudeTranscript(claudeProjectsDir, 'ext-hist-1', [
      { userText: 'Old epoch prompt', replyText: 'Old epoch reply', assistantUuid: 'hist-turn-1' },
    ]);

    const daemon = new MbotDaemonService({
      partnersRootDir,
      workspaceRoot: root,
      stateDir,
      brokerMode: 'in-process',
      adapters: { 'claude-code': adapter },
      enforceClaudeAvailability: false,
      keepDaemonAlive: false,
      importSourceRoots: { claudeProjectsDir, stateDir },
    });
    cleanups.push(() => daemon.close());

    const server = createDaemonHttpServer(daemon, { stateDir, importSourceRoots: { claudeProjectsDir, stateDir } });
    const addr = await server.start();
    cleanups.push(() => server.stop());
    const sse = connectSse(addr.port);

    const conv = await daemon.createConversation({
      kind: 'group',
      title: 'T87 Historical Group',
      cwd: root,
      members: [
        { partnerId: 'partner-a', harness: 'claude-code', role: 'lead' },
        { partnerId: 'partner-b', harness: 'claude-code', role: 'specialist' },
      ],
    });

    // Pretend partner-a has rotated to ext-current-2 in the main group
    daemon.store.upsertPartnerScopeSession({
      scopeKey: `${conv.id}::main::partner-a`,
      conversationId: conv.id,
      threadId: null,
      partnerId: 'partner-a',
      harness: 'claude-code',
      daemonSessionId: 'daemon-current-2',
      externalSessionId: 'ext-current-2',
      agyAccountId: null,
      runtimeEpochSha256: 'sha-current',
      updatedAt: new Date().toISOString(),
    });

    const openHist = await apiJson<{ ok: boolean; data: OpenSourceSessionResult }>(
      addr.baseUrl,
      'POST',
      `/api/conversations/${conv.id}/open-source-session`,
      { partnerId: 'partner-a', externalSessionId: 'ext-hist-1', harness: 'claude-code' },
    );
    assert.equal(openHist.status, 200);
    assert.equal(openHist.json.data.isHistorical, true);
    assert.equal(openHist.json.data.externalSessionId, 'ext-hist-1');
    assert.equal(openHist.json.data.syncedCount, 2);

    const histConvId = openHist.json.data.conversation.id;
    const sendHist = await apiJson<{ ok: boolean; data: unknown }>(
      addr.baseUrl,
      'POST',
      `/api/conversations/${histConvId}/messages`,
      { content: 'Continue historical session natively' },
    );
    assert.equal(sendHist.status, 200);
    await sse.waitFor((evs) =>
      evs.some((e) => e.payload.type === 'message_created' && e.payload.message.conversationId === histConvId && e.payload.message.senderKind === 'partner'),
    );

    assert.equal(controls.length, 1);
    assert.equal(controls[0].request.resumeExternalSessionId, 'ext-hist-1');
    // Main group session pointer must stay on ext-current-2 and messages at 0
    assert.equal(daemon.store.getPartnerScopeSession(conv.id, null, 'partner-a')?.externalSessionId, 'ext-current-2');
    assert.equal(daemon.listMessages({ conversationId: conv.id }).length, 0);
  });

  it('rotates multi-member group lease after 60m Gemini cache TTL while keeping 1:1 DM persistent', async () => {
    const root = mkTempDir('t87-gemini-idle-ttl-');
    const partnersRootDir = path.join(root, 'partners');
    const stateDir = path.join(root, '.mbot');
    stateDirs.push(stateDir);
    writePartners(partnersRootDir);

    const daemon = new MbotDaemonService({
      partnersRootDir,
      workspaceRoot: root,
      stateDir,
      brokerMode: 'in-process',
      enforceClaudeAvailability: false,
      keepDaemonAlive: false,
    });
    cleanups.push(() => daemon.close());

    const conv = await daemon.createConversation({
      kind: 'group',
      title: 'T87 Idle TTL Group',
      cwd: root,
      members: [
        { partnerId: 'partner-a', harness: 'claude-code', role: 'lead' },
        { partnerId: 'partner-b', harness: 'claude-code', role: 'specialist' },
      ],
    });
    const baseMs = 1_765_000_000_000;
    daemon.blackboardStore.upsertCursor({
      conversationId: conv.id,
      partnerId: 'partner-a',
      leaseEpoch: 0,
      lastTurnAtMs: baseMs,
      estimatedTokens: 40_000,
    });
    const cached = {
      harness: 'claude-code' as const,
      cwd: conv.cwd,
      state: 'idle',
      runtimeEpochSha256: 'sha-1',
    };

    const withinTtl = evaluatePartnerSessionLease({
      blackboardStore: daemon.blackboardStore,
      conversationId: conv.id,
      partnerId: 'partner-a',
      cached,
      currentRuntimeEpochSha256: 'sha-1',
      harness: 'claude-code',
      effectiveCwd: conv.cwd,
      isMultiMemberGroup: true,
      nowMs: baseMs + GEMINI_CACHE_HOT_LEASE_IDLE_MS - 1_000,
    });
    assert.equal(withinTtl.action, 'reuse_hot_lease');

    const expiredGroup = evaluatePartnerSessionLease({
      blackboardStore: daemon.blackboardStore,
      conversationId: conv.id,
      partnerId: 'partner-a',
      cached,
      currentRuntimeEpochSha256: 'sha-1',
      harness: 'claude-code',
      effectiveCwd: conv.cwd,
      isMultiMemberGroup: true,
      nowMs: baseMs + GEMINI_CACHE_HOT_LEASE_IDLE_MS + 1_000,
    });
    assert.equal(expiredGroup.action, 'rotate_lease');
    if (expiredGroup.action === 'rotate_lease') {
      assert.equal(expiredGroup.reason, 'idle_expired');
      assert.equal(expiredGroup.forceFresh, true);
    }

    const dmAfter24h = evaluatePartnerSessionLease({
      blackboardStore: daemon.blackboardStore,
      conversationId: conv.id,
      partnerId: 'partner-a',
      cached,
      currentRuntimeEpochSha256: 'sha-1',
      harness: 'claude-code',
      effectiveCwd: conv.cwd,
      isMultiMemberGroup: false,
      nowMs: baseMs + 86_400_000,
    });
    assert.equal(dmAfter24h.action, 'reuse_hot_lease');
  });

  it('reconciles ghost unclosed turns by clearing older turns when a newer turn_completed settles for the same partner scope', async () => {
    const root = mkTempDir('t87-stale-reconciler-');
    const partnersRootDir = path.join(root, 'partners');
    const stateDir = path.join(root, '.mbot');
    stateDirs.push(stateDir);
    writePartners(partnersRootDir);

    const daemon = new MbotDaemonService({
      partnersRootDir,
      workspaceRoot: root,
      stateDir,
      brokerMode: 'in-process',
      enforceClaudeAvailability: false,
      keepDaemonAlive: false,
    });
    cleanups.push(() => daemon.close());

    const conv = await daemon.createConversation({
      kind: 'group',
      title: 'T87 Reconciler Group',
      cwd: root,
      members: [
        { partnerId: 'partner-a', harness: 'claude-code', role: 'lead' },
        { partnerId: 'partner-b', harness: 'claude-code', role: 'specialist' },
      ],
    });

    const t0 = 1_765_000_000_000;
    const ghostStart = new Date(t0).toISOString();
    const newerStart = new Date(t0 + 10_000).toISOString();
    const newerDone = new Date(t0 + 20_000).toISOString();

    // Ghost turn started for partner-a without matching turn_completed
    daemon.store.appendStreamEvent({
      conversationId: conv.id,
      threadId: null,
      timestamp: ghostStart,
      payload: {
        type: 'turn_event',
        daemonSessionId: 'sess-old',
        event: { seq: 1, sessionId: 'sess-old', turnId: 'turn-ghost', partnerId: 'partner-a', timestamp: ghostStart, kind: 'turn_started', promptText: 'ghost' },
      },
    });
    // Newer turn for same (conv.id, null, 'partner-a') settles cleanly
    daemon.store.appendStreamEvent({
      conversationId: conv.id,
      threadId: null,
      timestamp: newerStart,
      payload: {
        type: 'turn_event',
        daemonSessionId: 'sess-new',
        event: { seq: 1, sessionId: 'sess-new', turnId: 'turn-new', partnerId: 'partner-a', timestamp: newerStart, kind: 'turn_started', promptText: 'new' },
      },
    });
    daemon.store.appendStreamEvent({
      conversationId: conv.id,
      threadId: null,
      timestamp: newerDone,
      payload: {
        type: 'turn_event',
        daemonSessionId: 'sess-new',
        event: { seq: 2, sessionId: 'sess-new', turnId: 'turn-new', partnerId: 'partner-a', timestamp: newerDone, kind: 'turn_completed', stopReason: 'end_turn' },
      },
    });
    // Separate truly orphaned turn for partner-b still gets settled
    daemon.store.appendStreamEvent({
      conversationId: conv.id,
      threadId: null,
      timestamp: ghostStart,
      payload: {
        type: 'turn_event',
        daemonSessionId: 'sess-b',
        event: { seq: 1, sessionId: 'sess-b', turnId: 'turn-orphan-b', partnerId: 'partner-b', timestamp: ghostStart, kind: 'turn_started', promptText: 'orphan' },
      },
    });

    const emitted: DaemonStreamEnvelope[] = [];
    const res = reconcileStaleStreamTurns({
      store: daemon.store,
      emitStreamEvent: (ev) => {
        const env = daemon.store.appendStreamEvent(ev);
        emitted.push(env);
        return env;
      },
      liveDaemonSessionIds: new Set(),
      nowMs: t0 + DEFAULT_STALE_TURN_AGE_MS + 60_000,
    });

    assert.equal(res.settledTurnIds.includes('turn-ghost'), false, 'Ghost turn must be cleared by newer turn_completed');
    assert.deepEqual(res.settledTurnIds, ['turn-orphan-b']);
    assert.equal(emitted.length, 1);
  });

  it('continues managed child harness while running (steer) and post-completion via resumeExternalSessionId', async () => {
    const root = mkTempDir('t87-managed-continue-');
    const partnersRootDir = path.join(root, 'partners');
    const stateDir = path.join(root, '.mbot');
    stateDirs.push(stateDir);
    writePartners(partnersRootDir);

    const controls: FakeSessionCtrl[] = [];
    const adapter = createFakeClaudeAdapter(controls, { holdTurn: true });
    const brokerServer = new SessionRunnerBrokerServer({ stateDir, adapters: { 'claude-code': adapter } });
    await brokerServer.start();
    cleanups.push(() => brokerServer.shutdown({ killSessions: true }));
    const discovery = readBrokerDiscoveryRecord(stateDir);
    assert.ok(discovery);
    const brokerClient = await SessionRunnerBrokerClient.connect(discovery);
    cleanups.push(() => brokerClient.closeClientOnly());

    const daemon = new MbotDaemonService({
      partnersRootDir,
      workspaceRoot: root,
      stateDir,
      brokerClient,
      enforceClaudeAvailability: false,
      keepDaemonAlive: false,
    });
    cleanups.push(() => daemon.close());

    const server = createDaemonHttpServer(daemon, { stateDir });
    const addr = await server.start();
    cleanups.push(() => server.stop());

    const conv = await daemon.createConversation({
      kind: 'group',
      title: 'T87 Managed Continue',
      cwd: root,
      members: [{ partnerId: 'partner-a', harness: 'claude-code', role: 'lead' }],
    });

    const spawnRes = await apiJson<{ ok: boolean; data: { run: { runId: string; status: string } } }>(
      addr.baseUrl,
      'POST',
      `/api/conversations/${conv.id}/managed-harnesses`,
      { partnerId: 'partner-a', harness: 'claude-code', role: 'worker', prompt: 'Initial child task' },
    );
    assert.equal(spawnRes.status, 201);
    const firstRunId = spawnRes.json.data.run.runId;
    assert.equal(controls.length, 1);

    // 1. Continue while running -> steers live handle
    const steerContinueRes = await apiJson<{ ok: boolean; data: { outcome: string; steerResult?: { outcome: string } } }>(
      addr.baseUrl,
      'POST',
      `/api/managed-harnesses/${firstRunId}/continue`,
      { text: 'Steer child while running' },
    );
    assert.equal(steerContinueRes.status, 200);
    assert.equal(steerContinueRes.json.data.outcome, 'steered');
    assert.equal(steerContinueRes.json.data.steerResult?.outcome, 'injected');
    assert.deepEqual(controls[0].steered, ['Steer child while running']);

    // 2a. Warm post-completion continue reuses idle Broker handle in-place (Tier 1 in_place_reuse)
    controls[0].finishTurn('Child initial done');
    const waited = await daemon.waitManagedHarnesses([firstRunId], 3_000);
    assert.equal(waited[0]?.status, 'completed');
    const firstExtId = waited[0]?.externalSessionId;
    assert.ok(firstExtId);

    const warmContRes = await apiJson<{
      ok: boolean;
      data: { outcome: string; continuationTier?: string; runId: string; run?: { runId: string; externalSessionId: string | null; harness: HarnessId; cwd: string; role: string } };
    }>(
      addr.baseUrl,
      'POST',
      `/api/managed-harnesses/${firstRunId}/continue`,
      { text: 'Warm follow up after completion' },
    );
    assert.equal(warmContRes.status, 200);
    assert.equal(warmContRes.json.data.outcome, 'continued');
    assert.equal(warmContRes.json.data.continuationTier, 'in_place_reuse');
    assert.equal(warmContRes.json.data.runId, firstRunId);
    assert.equal(controls.length, 1);

    controls[0].finishTurn('Child warm continuation done');
    const waitedWarm = await daemon.waitManagedHarnesses([firstRunId], 3_000);
    assert.equal(waitedWarm[0]?.status, 'completed');
    assert.equal(waitedWarm[0]?.finalOutput, 'Child warm continuation done');

    // 2b. Cold continue after evicting idle handle spawns resumed run with resumeExternalSessionId (Tier 3 cold_continue)
    await daemon.abortManagedHarness(firstRunId);
    const contRes = await apiJson<{
      ok: boolean;
      data: { outcome: string; continuationTier?: string; runId: string; run?: { runId: string; externalSessionId: string | null; harness: HarnessId; cwd: string; role: string } };
    }>(
      addr.baseUrl,
      'POST',
      `/api/managed-harnesses/${firstRunId}/continue`,
      { text: 'Follow up after completion' },
    );
    assert.equal(contRes.status, 200);
    assert.equal(contRes.json.data.outcome, 'continued');
    assert.equal(contRes.json.data.continuationTier, 'cold_continue');
    assert.notEqual(contRes.json.data.runId, firstRunId);
    assert.equal(controls.length, 2);
    assert.equal(controls[1].request.resumeExternalSessionId, firstExtId);
    assert.equal(contRes.json.data.run?.harness, 'claude-code');
    assert.equal(contRes.json.data.run?.cwd, conv.cwd);
    assert.equal(contRes.json.data.run?.role, 'worker');

    controls[1].finishTurn('Child continuation done');
    const waited2 = await daemon.waitManagedHarnesses([contRes.json.data.runId], 3_000);
    assert.equal(waited2[0]?.status, 'completed');
    assert.equal(waited2[0]?.finalOutput, 'Child continuation done');
  });

  it('strips injected blackboard blocks, synthetic tool placeholders, and false-positive read_file subagent tags', async () => {
    const { stripInjectedPromptBlocks, sanitizeSyncedPartnerContent } = await import('../src/orchestrator/source-session-opener.ts');
    const { parseAntigravityTranscript } = await import('../src/imports/antigravity-transcript.ts');

    const cleanedUser = stripInjectedPromptBlocks(
      '@lead-orchestrator 继续\n\n<group_blackboard mode="delta" lease_epoch="26" after_seq="94">\nE-95: note\n</group_blackboard>\n<companion_brief>\nfocus on T87\n</companion_brief>',
    );
    assert.equal(cleanedUser, '@lead-orchestrator 继续');

    const strippedPartner = sanitizeSyncedPartnerContent('[Executed 11 tool steps]', {
      content: '[Executed 11 tool steps]',
      createdAt: '2026-12-10T10:00:00Z',
      trajectory: { thinking: '', toolCalls: [{ toolCallId: 'c1', canonicalName: 'read_file', kind: 'native', toolName: 'read_file', arguments: {}, status: 'completed' }] },
    });
    assert.equal(strippedPartner, '');

    const root = mkTempDir('t87-agy-readfile-');
    const logsDir = path.join(root, 'brain', 'sess-rf-1', '.system_generated', 'logs');
    fs.mkdirSync(logsDir, { recursive: true });
    const transcriptPath = path.join(logsDir, 'transcript_full.jsonl');
    fs.writeFileSync(
      transcriptPath,
      [
        JSON.stringify({ type: 'USER_INPUT', content: 'Check file', created_at: '2026-12-10T10:00:00Z' }),
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          content: 'Done reading.',
          tool_calls: [{ id: 'tc-rf', name: 'read_file', args: { path: 'a.ts' } }],
          created_at: '2026-12-10T10:00:01Z',
        }),
        JSON.stringify({
          type: 'GENERIC',
          content: '{"conversationId":"conv_fake_inside_source_file"}',
          created_at: '2026-12-10T10:00:02Z',
        }),
      ].join('\n'),
      'utf8',
    );
    const parsed = parseAntigravityTranscript({
      transcriptPath,
      rootDir: root,
      source: 'antigravity',
      externalId: 'sess-rf-1',
      partnerId: 'lead-orchestrator',
      agentName: 'lead-orchestrator',
    });
    const partnerMsg = parsed.messages.find((m) => m.senderKind === 'partner');
    const calls = (partnerMsg?.meta?.trajectory as { toolCalls?: Array<{ toolName: string; subagent?: unknown }> } | undefined)?.toolCalls ?? [];
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.toolName, 'read_file');
    assert.equal(calls[0]?.subagent, undefined);
  });

  it('skips disk transcript sync while source conversation has an active running turn and matches live user prompts across multi-partner-turn offsets', async () => {
    const root = mkTempDir('t87-active-guard-');
    const partnersRootDir = path.join(root, 'partners');
    const stateDir = path.join(root, '.mbot');
    const claudeProjectsDir = path.join(root, 'claude-projects');
    writePartners(partnersRootDir);

    const controls: FakeSessionCtrl[] = [];
    const adapter = createFakeClaudeAdapter(controls, { holdTurn: true, fixedExternalId: 'ext-active-guard-1' });
    const daemon = new MbotDaemonService({
      partnersRootDir, workspaceRoot: root, stateDir, brokerMode: 'in-process',
      adapters: { 'claude-code': adapter }, importSourceRoots: { claudeProjectsDir, stateDir },
      enforceClaudeAvailability: false, keepDaemonAlive: false,
    });
    cleanups.push(() => daemon.close());

    const group = await daemon.createConversation({
      kind: 'group', title: 'Guard Group', cwd: root, harness: 'claude-code',
      members: [{ partnerId: 'partner-a', harness: 'claude-code', role: 'lead' }],
    });
    daemon.store.upsertPartnerScopeSession({
      scopeKey: `${group.id}::main::partner-a`, conversationId: group.id, threadId: null,
      partnerId: 'partner-a', harness: 'claude-code', daemonSessionId: 'ds_group_1',
      externalSessionId: 'ext-active-guard-1', runtimeEpochSha256: '', updatedAt: new Date().toISOString(),
    });

    // Initial sync: 1 user prompt shared across 2 partner turns (idx 0 and idx 1)
    const initialTurns = [
      { userText: 'Inspect KV quota', content: 'Checking KV metrics...', turnId: 'agy_turn_0', createdAt: '2026-12-15T01:33:41Z' },
      { userText: '', content: 'Option A: migrate to D1', turnId: 'agy_turn_1', createdAt: '2026-12-15T01:37:41Z' },
    ];
    const open1 = await daemon.openSourceSession(
      { groupId: group.id, partnerId: 'partner-a' },
      { readSessionTrajectory: () => ({ available: true, harness: 'claude-code', externalSessionId: 'ext-active-guard-1', turns: initialTurns }) },
    );
    const sessionConvId = open1.conversation.id;
    assert.equal(open1.syncedCount, 3);

    // Live user sends 'Option A' in sessionConv (user message #1 while transcript idx will be 2); turn stays running via holdTurn
    await daemon.postMessage({ conversationId: sessionConvId, content: 'Option A' });
    assert.equal(controls.length, 1);

    const extendedTurns = [
      ...initialTurns,
      { userText: 'Option A', content: 'Executing Option A migration', turnId: 'agy_turn_2', createdAt: '2026-12-15T01:39:38Z' },
    ];

    // While turn is running in sessionConv, openSourceSession MUST skip disk sync completely
    let readerCalls = 0;
    const openWhileActive = await daemon.openSourceSession(
      { groupId: group.id, partnerId: 'partner-a' },
      { readSessionTrajectory: () => { readerCalls += 1; return { available: true, harness: 'claude-code', externalSessionId: 'ext-active-guard-1', turns: extendedTurns }; } },
    );
    assert.equal(openWhileActive.syncedCount, 0, 'Must skip disk transcript sync while source conversation has an active turn');
    assert.equal(readerCalls, 0);
    assert.equal(daemon.listMessages({ conversationId: sessionConvId }).length, 4);

    // Settle the live turn and re-open: MUST NOT duplicate 'Option A' user message or partner reply despite idx=2 > userIdx=1
    controls[0].finishTurn('Executing Option A migration');
    await new Promise((r) => setTimeout(r, 40));
    const openAfterSettled = await daemon.openSourceSession(
      { groupId: group.id, partnerId: 'partner-a' },
      { readSessionTrajectory: () => ({ available: true, harness: 'claude-code', externalSessionId: 'ext-active-guard-1', turns: extendedTurns }) },
    );
    assert.equal(openAfterSettled.syncedCount, 0, 'Settled live turn must deduplicate cleanly without re-inserting Option A');
    const msgsAfter = daemon.listMessages({ conversationId: sessionConvId });
    assert.equal(msgsAfter.filter((m) => m.senderKind === 'user' && m.content === 'Option A').length, 1);
    assert.equal(msgsAfter.filter((m) => m.senderKind === 'partner' && m.content === 'Executing Option A migration').length, 1);
  });
});
