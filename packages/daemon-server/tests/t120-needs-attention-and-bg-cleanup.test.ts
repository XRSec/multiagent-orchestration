/**
 * Purpose: Comprehensive backend unit & integration tests for Track T120 needs_attention notification mode and stale bg-task cleanup.
 * Context: Verifies T3Code #53147 (needs_attention skips routine completions, fires on permission/ask_question/error/attention_needed) and Cindy #15139.
 * Exports/Usage: Executed via `node --import tsx --test packages/daemon-server/tests/t120-needs-attention-and-bg-cleanup.test.ts`.
 * Prerequisites: Node >= 22.18.0 (node:test, node:assert/strict, node:http), @multiagent/agent-bridge, ../src/*.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { SessionRunnerBrokerClient, SessionRunnerBrokerServer } from '@multiagent/agent-bridge';
import type {
  HarnessAdapter,
  HarnessId,
  HarnessSessionHandle,
  NormalizedTurnEvent,
  OpenPartnerSessionRequest,
  SubagentChildToolCall,
} from '@multiagent/agent-bridge/contracts';
import {
  ConversationNotificationConfigSchema,
  isNeedsAttentionEvent,
  resolveConversationNotificationConfig,
  shouldDispatchNotificationForLevel,
  syncConversationNotificationMeta,
  type ConversationRecord,
} from '../src/contracts.ts';
import { createDaemonHttpServer } from '../src/http/index.ts';
import {
  createBgTaskTracker,
  hasActiveBlockingBgTasks,
  listSettledBgTasks,
  markTasksAbortedForSession,
  reconcileStaleRunningTasks,
  recordRunningBgTask,
} from '../src/imports/agy-bg-task-tracker.ts';
import { MbotDaemonService } from '../src/orchestrator/index.ts';
import { runCleanups } from './helpers/broker-cleanup.ts';

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

interface ScriptedSessionControl {
  readonly request: OpenPartnerSessionRequest;
  readonly sentTexts: string[];
  emit(ev: DistributiveOmit<NormalizedTurnEvent, 'seq' | 'sessionId' | 'partnerId' | 'timestamp'>): void;
  finishTurn(text: string): void;
  failTurn(message: string): void;
}

const cleanups: Array<() => Promise<void> | void> = [];
const stateDirs: string[] = [];

afterEach(async () => {
  await runCleanups(cleanups, stateDirs.splice(0, stateDirs.length));
});

function mkTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate: () => boolean, timeoutMs = 4000, label = 'condition'): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await sleep(15);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

function writePartner(partnersRootDir: string, id: string): void {
  const dir = path.join(partnersRootDir, id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({
    id, name: `Name-${id}`, description: `Partner ${id}`, defaultHarness: 'agy', modelTier: 'flash',
    nativeTools: ['read_file', 'write_file', 'ask_question'], skills: [], mcpServers: [],
  }));
  fs.writeFileSync(path.join(dir, 'SOUL.md'), `You are ${id}.\n`);
}

function createHoldableAdapter(harness: HarnessId, controls: ScriptedSessionControl[]): HarnessAdapter {
  let seq = 0;
  return {
    id: harness,
    async openSession(request: OpenPartnerSessionRequest): Promise<HarnessSessionHandle> {
      const sessionId = request.daemonSessionId ?? `sess_${harness}_${++seq}`;
      const listeners = new Set<(ev: NormalizedTurnEvent) => void>();
      let evSeq = 0;
      let turnSeq = 0;
      let state: 'idle' | 'running' | 'closed' = 'idle';
      let activeTurnId = '';
      const sentTexts: string[] = [];
      const emit = (ev: DistributiveOmit<NormalizedTurnEvent, 'seq' | 'sessionId' | 'partnerId' | 'timestamp'>) => {
        const stamped = {
          ...ev, seq: ++evSeq, sessionId, partnerId: request.artifact.partnerId, timestamp: new Date().toISOString(),
        } as NormalizedTurnEvent;
        for (const fn of [...listeners]) fn(stamped);
      };
      const ctrl: ScriptedSessionControl = {
        request,
        sentTexts,
        emit,
        finishTurn(text: string) {
          const tid = activeTurnId || `turn_${turnSeq}`;
          emit({ kind: 'text_delta', turnId: tid, delta: text });
          state = 'idle';
          emit({ kind: 'turn_completed', turnId: tid, stopReason: 'end_turn' });
        },
        failTurn(message: string) {
          const tid = activeTurnId || `turn_${turnSeq}`;
          state = 'idle';
          emit({ kind: 'turn_error', turnId: tid, code: 'TURN_FAILED', message });
        },
      };
      controls.push(ctrl);
      return {
        sessionId,
        externalSessionId: `ext_${sessionId}`,
        partnerId: request.artifact.partnerId,
        harness: request.artifact.harness,
        snapshot: request.artifact.snapshot,
        getState: () => ({
          sessionId, partnerId: request.artifact.partnerId, harness: request.artifact.harness,
          cwd: request.cwd, state, latestSeq: evSeq,
          runtimeEpochSha256: request.artifact.snapshot.runtimeEpochSha256,
          driftDetected: false, updatedAt: new Date().toISOString(),
        }),
        async sendPrompt({ turnId, text }) {
          const tid = turnId ?? `turn_${++turnSeq}`;
          activeTurnId = tid;
          sentTexts.push(text);
          state = 'running';
          emit({ kind: 'turn_started', turnId: tid, promptText: text });
          return { turnId: tid };
        },
        async steer() { return { outcome: 'fallback_queued', reason: 'INPUT_BOUNDARY_BUSY' }; },
        async respondPermission() {},
        async updateSessionConfig() {},
        async abort() { state = 'idle'; },
        async close() { state = 'closed'; listeners.clear(); },
        subscribe(listener) {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
      };
    },
  };
}

async function startMockFeishuServer() {
  const requests: Array<{ body: Record<string, unknown> }> = [];
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(typeof c === 'string' ? Buffer.from(c) : c);
    requests.push({ body: JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as Record<string, unknown> });
    res.statusCode = 200;
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ code: 0, msg: 'success' }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as { port: number }).port;
  cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
  return { url: `http://127.0.0.1:${port}/hook`, requests };
}

describe('Track T120: needs_attention notification mode & stale bg-task cleanup', () => {
  it('validates needs_attention policy contracts and attention-event predicates', () => {
    const parsed = ConversationNotificationConfigSchema.parse({ level: 'needs_attention', outboundChannelIds: ['feishu_1'] });
    assert.equal(parsed.level, 'needs_attention');
    assert.deepEqual(
      resolveConversationNotificationConfig({ notifications: { level: 'needs_attention', outboundChannelIds: [' feishu_1 ', 'feishu_1'] } }),
      { level: 'needs_attention', outboundChannelIds: ['feishu_1'] },
    );

    const synced = syncConversationNotificationMeta({}, { notifications: { level: 'needs_attention', outboundChannelIds: ['feishu_1'] } });
    assert.equal(synced.muted, undefined);
    assert.deepEqual(synced.notifications, { level: 'needs_attention', outboundChannelIds: ['feishu_1'] });

    assert.equal(isNeedsAttentionEvent({ eventKind: 'turn_completed' }), false);
    assert.equal(isNeedsAttentionEvent({ eventKind: 'routine', isRoutine: true }), false);
    assert.equal(isNeedsAttentionEvent({ eventKind: 'permission_request' }), true);
    assert.equal(isNeedsAttentionEvent({ eventKind: 'tool_call', toolName: 'ask_question' }), true);
    assert.equal(isNeedsAttentionEvent({ eventKind: 'tool_call', canonicalName: 'AskUserQuestion' }), true);
    assert.equal(isNeedsAttentionEvent({ eventKind: 'turn_error' }), true);
    assert.equal(isNeedsAttentionEvent({ eventKind: 'turn_completed', attentionNeeded: true }), true);
    assert.equal(isNeedsAttentionEvent({ eventKind: 'turn_completed', meta: { attention_needed: true } }), true);

    assert.equal(shouldDispatchNotificationForLevel('needs_attention', { eventKind: 'turn_completed' }), false);
    assert.equal(shouldDispatchNotificationForLevel('needs_attention', { eventKind: 'permission_request' }), true);
    assert.equal(shouldDispatchNotificationForLevel('needs_attention', { eventKind: 'tool_call', toolName: 'ask_question' }), true);
    assert.equal(shouldDispatchNotificationForLevel('all', { eventKind: 'turn_completed' }), true);
    assert.equal(shouldDispatchNotificationForLevel('muted', { eventKind: 'turn_error' }), false);
  });

  it('suppresses routine turn_completed under needs_attention while dispatching permission, ask_question, turn_error, and attention_needed', async () => {
    const feishuMock = await startMockFeishuServer();
    const workspaceRoot = mkTempDir('mbot-t120-');
    const partnersRootDir = path.join(workspaceRoot, 'partners');
    const stateDir = path.join(workspaceRoot, '.mbot');
    stateDirs.push(stateDir);
    writePartner(partnersRootDir, 'worker1');

    const controls: ScriptedSessionControl[] = [];
    const adapter = createHoldableAdapter('agy', controls);
    const brokerServer = new SessionRunnerBrokerServer({ stateDir, adapters: { agy: adapter, 'claude-code': adapter } });
    await brokerServer.start();
    cleanups.push(() => brokerServer.shutdown({ killSessions: true }));
    const brokerClient = await SessionRunnerBrokerClient.connect(brokerServer.discovery!);

    const service = new MbotDaemonService({
      partnersRootDir,
      workspaceRoot,
      stateDir,
      brokerClient,
      enforceClaudeAvailability: false,
      callbackRetryDelaysMs: [10, 20],
      callbackSettleDebounceMs: 20,
    });
    await service.reloadPartners();
    const httpServer = createDaemonHttpServer(service, { host: '127.0.0.1', port: 0, stateDir, webUiDistDir: false });
    const addr = await httpServer.start();
    cleanups.push(async () => {
      await httpServer.stop();
      await service.close({ killSessions: true });
    });

    await fetch(`${addr.baseUrl}/api/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        callbacks: {
          enabled: false,
          channels: [{ id: 'feishu_t120', name: 'T120 Feishu', kind: 'feishu_webhook', enabled: true, webhookUrl: feishuMock.url }],
        },
      }),
    });

    const grp = await service.createConversation({ kind: 'group', title: 'T120 Needs Attention', cwd: workspaceRoot, members: [{ partnerId: 'worker1', role: 'lead' }] });
    const patchRes = await fetch(`${addr.baseUrl}/api/conversations/${grp.id}/group-settings`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ notifications: { level: 'needs_attention', outboundChannelIds: ['feishu_t120'] } }),
    });
    assert.equal(patchRes.status, 200);
    const patchJson = (await patchRes.json()) as { data: ConversationRecord };
    assert.deepEqual(patchJson.data.meta?.notifications, { level: 'needs_attention', outboundChannelIds: ['feishu_t120'] });

    // 1) Routine turn_completed must be suppressed
    await service.postMessage({ conversationId: grp.id, content: 'Routine work', callerKind: 'human' });
    await waitFor(() => controls.length >= 1 && controls[0]!.sentTexts.length >= 1, 4000, 'turn 1');
    const ctrl = controls[0]!;
    ctrl.finishTurn('Routine completion summary.');
    await sleep(90);
    assert.equal(feishuMock.requests.length, 0, 'needs_attention must suppress routine turn_completed');

    // 2) Routine trigger must also be suppressed
    assert.equal(service.callbackService.shouldDispatchConversationNotification(grp.id, { eventKind: 'routine', isRoutine: true }), false);

    // 3) Turn 2: ask_question tool_call (deduplicated across tool_call + tool_call_update) + permission_requested + turn_error
    await service.postMessage({ conversationId: grp.id, content: 'Interactive & failure turn', callerKind: 'human' });
    await waitFor(() => ctrl.sentTexts.length >= 2, 4000, 'turn 2');
    ctrl.emit({
      kind: 'tool_call',
      turnId: 'turn_ask_1',
      call: {
        toolCallId: 'tc_ask_1',
        canonicalName: 'ask_question',
        kind: 'native',
        toolName: 'ask_question',
        arguments: { question: 'Which environment should I deploy to?' },
        status: 'pending',
      },
    });
    ctrl.emit({
      kind: 'tool_call_update',
      turnId: 'turn_ask_1',
      call: {
        toolCallId: 'tc_ask_1',
        canonicalName: 'ask_question',
        kind: 'native',
        toolName: 'ask_question',
        arguments: { question: 'Which environment should I deploy to?' },
        status: 'running',
      },
    });
    await waitFor(() => feishuMock.requests.length === 1, 4000, 'ask_question outbound card');
    const askCard = feishuMock.requests[0]!.body as { card: { header: { template: string }; elements: Array<{ content: string }> } };
    assert.equal(askCard.card.header.template, 'orange');
    assert.match(askCard.card.elements[0]!.content, /Which environment should I deploy to\?/);

    // 4) permission_requested fires orange card
    ctrl.emit({
      kind: 'permission_requested',
      turnId: 'turn_ask_1',
      requestId: 'req_t120_perm',
      toolName: 'run_command',
      summary: 'npm run deploy',
      options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
    });
    await waitFor(() => feishuMock.requests.length === 2, 4000, 'permission outbound card');
    assert.equal((feishuMock.requests[1]!.body as { card: { header: { template: string } } }).card.header.template, 'orange');

    // 5) turn_error fires red card
    ctrl.failTurn('Build failed with exit code 1');
    await waitFor(() => feishuMock.requests.length === 3, 4000, 'turn_error outbound card');
    assert.equal((feishuMock.requests[2]!.body as { card: { header: { template: string } } }).card.header.template, 'red');
  });

  it('deterministically settles stale running background tasks on abnormal exit, disconnect, or remote lease release', () => {
    const tracker = createBgTaskTracker();
    const toolA: SubagentChildToolCall = {
      toolCallId: 'tc-bg-a',
      canonicalName: 'run_command',
      kind: 'native',
      toolName: 'run_command',
      arguments: { CommandLine: 'npm test' },
      status: 'running',
      subagent: { status: 'running', toolCalls: [] },
    };
    const toolB: SubagentChildToolCall = {
      toolCallId: 'tc-bg-b',
      canonicalName: 'run_command',
      kind: 'native',
      toolName: 'run_command',
      arguments: { CommandLine: 'npm run dev', is_daemon: true },
      status: 'running',
    };
    const toolC: SubagentChildToolCall = {
      toolCallId: 'tc-bg-c',
      canonicalName: 'run_command',
      kind: 'native',
      toolName: 'run_command',
      arguments: { CommandLine: 'node build.mjs' },
      status: 'running',
    };

    recordRunningBgTask(tracker, { status: 'RUNNING', content: 'Tool is running as a background task with task id: task-a', created_at: '2026-12-12T10:00:00.000Z' }, toolA, 'running tests', 4000, {
      sessionId: 'sess-crash', scopeKey: 'conv1::main::p1', nowMs: 1_000,
    });
    recordRunningBgTask(tracker, { status: 'RUNNING', content: 'Tool is running as a background task with task id: task-b', created_at: '2026-12-12T10:00:00.000Z' }, toolB, 'dev server', 4000, {
      sessionId: 'sess-lease', scopeKey: 'conv2::main::p1', nowMs: 1_000,
    });
    recordRunningBgTask(tracker, { status: 'RUNNING', content: 'Tool is running as a background task with task id: task-c', created_at: '2026-12-12T10:05:00.000Z' }, toolC, 'healthy build', 4000, {
      sessionId: 'sess-live', scopeKey: 'conv3::main::p1', nowMs: 50_000,
    });

    assert.equal(hasActiveBlockingBgTasks(tracker), true);

    // 1) Abnormal exit for sess-crash
    const abortedA = markTasksAbortedForSession(tracker, {
      sessionId: 'sess-crash',
      reason: 'abnormal_exit',
      finishedAt: '2026-12-12T10:01:00.000Z',
    });
    assert.equal(abortedA.length, 1);
    assert.equal(abortedA[0]?.status, 'aborted');
    assert.equal(abortedA[0]?.reason, 'abnormal_exit');
    assert.equal(abortedA[0]?.finishedAt, '2026-12-12T10:01:00.000Z');
    assert.equal(toolA.status, 'failed');
    assert.equal(toolA.subagent?.status, 'failed');
    assert.equal(toolA.subagent?.completedAt, '2026-12-12T10:01:00.000Z');
    assert.match(toolA.output ?? '', /\[aborted:abnormal_exit\]/);

    // 2) Remote lease release by scopeKey for sess-lease
    const releasedB = markTasksAbortedForSession(tracker, {
      scopeKey: 'conv2::main::p1',
      status: 'interrupted',
      reason: 'remote_lease_released',
      finishedAt: '2026-12-12T10:02:00.000Z',
    });
    assert.equal(releasedB.length, 1);
    assert.equal(releasedB[0]?.status, 'interrupted');
    assert.equal(releasedB[0]?.reason, 'remote_lease_released');
    assert.equal(toolB.status, 'failed');

    // sess-live must still be active
    assert.equal(tracker.activeBgTasks.has('task-c'), true);
    assert.equal(hasActiveBlockingBgTasks(tracker), true);

    // 3) Reconcile stale running tasks when sess-live disconnects (missing from liveSessionIds)
    const reconciled = reconcileStaleRunningTasks(tracker, {
      liveSessionIds: new Set(['other-live-sess']),
      reason: 'disconnect',
      nowMs: 60_000,
      finishedAt: '2026-12-12T10:06:00.000Z',
    });
    assert.equal(reconciled.length, 1);
    assert.equal(reconciled[0]?.taskId, 'task-c');
    assert.equal(reconciled[0]?.status, 'interrupted');
    assert.equal(reconciled[0]?.reason, 'disconnect');
    assert.equal(toolC.status, 'failed');
    assert.equal(tracker.activeBgTasks.size, 0);
    assert.equal(hasActiveBlockingBgTasks(tracker), false);
    assert.equal(listSettledBgTasks(tracker).length, 3);
  });
});
