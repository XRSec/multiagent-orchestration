/**
 * Purpose: Offline reproduction tests for MBot embedded Claude Code steer vs AGY across harness, broker, and queue boundaries.
 * Context: Separates stdin transport write, CLI acknowledgment, active-turn injection, next-turn queue, settlement hang, and scope isolation.
 * Exports/Usage: Executed via `node --test --test-timeout=60000 packages/agent-bridge/tests/claude-code-steer-delivery.test.ts`.
 * Prerequisites: Node >= 22.18.0 (node:test, node:assert/strict) and ../src/index.ts.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import {
  AgyHarnessAdapter,
  ClaudeCodeHarnessAdapter,
  DefaultMcpLifecycleManager,
  McpToolResultBucket,
  PartnerOrchestrationHub,
  SessionRunnerBrokerClient,
  SessionRunnerBrokerServer,
  createDefaultBuiltInArtifact,
  type AcpTransport,
  type AcpTransportFactory,
  type ClaudeSpawnSpec,
  type ClaudeStreamTransport,
  type ClaudeStreamTransportFactory,
  type ClaudeTransportCloseInfo,
  type NormalizedTurnEvent,
  type PartnerDeliveryTarget,
} from '../src/index.ts';

const cleanupQueue: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanupQueue.length > 0) {
    const task = cleanupQueue.pop();
    if (task) {
      try { await task(); } catch { /* ignore cleanup error */ }
    }
  }
});

function createTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanupQueue.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function createFakeClaudeTransportFactory() {
  const spawnSpecs: ClaudeSpawnSpec[] = [];
  const sentFrames: Array<Record<string, unknown>> = [];
  const frameListeners = new Set<(frame: Record<string, unknown>) => void>();
  const closeListeners = new Set<(info: ClaudeTransportCloseInfo) => void>();

  const factory: ClaudeStreamTransportFactory = async (spec) => {
    spawnSpecs.push(spec);
    const transport: ClaudeStreamTransport = {
      pid: 42001,
      async send(frame) {
        sentFrames.push(frame);
      },
      onFrame(handler) {
        frameListeners.add(handler);
        return () => frameListeners.delete(handler);
      },
      onClose(handler) {
        closeListeners.add(handler);
        return () => closeListeners.delete(handler);
      },
      async close() {},
    };
    return transport;
  };

  return {
    spawnSpecs,
    sentFrames,
    factory,
    emitFrame: (frame: Record<string, unknown>) => {
      for (const listener of [...frameListeners]) listener(frame);
    },
  };
}

function createFakeAgyTransportFactory(options: { rejectConcurrentPrompt?: boolean } = {}) {
  const requests: Array<{ method: string; params: unknown }> = [];
  const resolvers: Array<(res: { stopReason: string }) => void> = [];
  const listeners = new Set<(method: string, params: unknown) => void>();
  let promptCalls = 0;

  const factory: AcpTransportFactory = async () => {
    const transport: AcpTransport = {
      request<T>(method: string, params?: unknown): Promise<T> {
        requests.push({ method, params });
        if (method === 'initialize') return Promise.resolve({ protocolVersion: 1 } as T);
        if (method === 'session/new') return Promise.resolve({ sessionId: 'agy-ext-steer-1' } as T);
        if (method === 'session/prompt') {
          promptCalls += 1;
          if (promptCalls > 1 && options.rejectConcurrentPrompt) {
            return Promise.reject(new Error('Concurrent session/prompt unsupported while turn is active'));
          }
          return new Promise((resolve) => {
            resolvers.push(resolve as (res: { stopReason: string }) => void);
          }) as Promise<T>;
        }
        return Promise.resolve({} as T);
      },
      async notify() {},
      onNotification(handler) {
        listeners.add(handler);
        return () => listeners.delete(handler);
      },
      onServerRequest() {},
      async close() {},
    };
    return transport;
  };

  return {
    requests,
    resolvers,
    factory,
    emitTextDelta: (text: string) => {
      for (const listener of [...listeners]) {
        listener('session/update', {
          sessionId: 'agy-ext-steer-1',
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } },
        });
      }
    },
  };
}

function createNoopMcpManager() {
  const bucket = new McpToolResultBucket();
  return new DefaultMcpLifecycleManager({
    onMcpToolResult: (entry) => bucket.record(entry),
  });
}

describe('Claude Code steer delivery boundary vs AGY (E-373)', () => {
  it('reproduces premature injected outcome from stdin write without CLI ack and 1-result settlement hang', async () => {
    const workspace = createTempDir('mbot-cc-steer-');
    const mock = createFakeClaudeTransportFactory();
    const adapter = new ClaudeCodeHarnessAdapter({
      transportFactory: mock.factory,
      mcpLifecycleManager: createNoopMcpManager(),
    });
    const artifact = createDefaultBuiltInArtifact({ partnerId: 'lead', harness: 'claude-code', useDefaultAgent: true });
    const handle = await adapter.openSession({
      sessionId: 'cc-steer-sess-1',
      artifact,
      cwd: workspace,
      useDefaultAgent: true,
    });
    cleanupQueue.push(() => handle.close());

    // Verify spawn args lack --replay-user-messages (no stdin user ack from CLI)
    const spawnArgs = mock.spawnSpecs[0]?.args ?? [];
    assert.equal(spawnArgs.includes('--replay-user-messages'), false);
    assert.ok(spawnArgs.includes('--input-format'));
    assert.ok(spawnArgs.includes('stream-json'));

    const events: NormalizedTurnEvent[] = [];
    const unsub = handle.subscribe((ev) => events.push(ev));
    cleanupQueue.push(unsub);

    let turnSettled = false;
    const turnPromise = handle.sendPrompt({ turnId: 'turn-cc-1', text: 'Initial prompt' }).then(() => {
      turnSettled = true;
    });
    mock.emitFrame({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Working...' } } });

    // Calling steer() only writes a raw { type: 'user' } frame to stdin and infers 'injected' immediately without any CLI ack.
    const steerOutcome = await handle.steer({ text: 'Pivot to tests' });
    assert.deepEqual(steerOutcome, { outcome: 'injected' });
    assert.equal(mock.sentFrames.length, 2);
    assert.equal(mock.sentFrames[1]?.type, 'user');
    assert.equal(mock.sentFrames.some((f) => f.type === 'control_request'), false);
    assert.equal(events.some((e) => e.kind === 'steer_applied' && e.outcome === 'injected'), true);

    // T192 fix: Claude Code CLI merges mid-turn steer into the active turn and emits ONE result frame;
    // ClaudeSessionHandle settles cleanly on that single result frame without hanging on #pendingPromptCount.
    mock.emitFrame({ type: 'result', subtype: 'success', is_error: false, stop_reason: 'end_turn' });
    await turnPromise;
    assert.equal(turnSettled, true, 'Session settles cleanly on single CLI result after steer');
    assert.equal(handle.getState().state, 'idle');
    assert.equal(events.filter((e) => e.kind === 'turn_completed').length, 1);

    // Next turn proceeds immediately without active-turn deadlock.
    const nextTurn = handle.sendPrompt({ turnId: 'turn-cc-1b', text: 'Next turn unblocked' });
    mock.emitFrame({ type: 'result', subtype: 'success', is_error: false, stop_reason: 'end_turn' });
    await nextTurn;
    assert.equal(handle.getState().state, 'idle');
  });

  it('settles a deferred CLI reply in its own background turn after the first result', async () => {
    const workspace = createTempDir('mbot-cc-queue-');
    const mock = createFakeClaudeTransportFactory();
    const adapter = new ClaudeCodeHarnessAdapter({
      transportFactory: mock.factory,
      mcpLifecycleManager: createNoopMcpManager(),
    });
    const artifact = createDefaultBuiltInArtifact({ partnerId: 'lead', harness: 'claude-code', useDefaultAgent: true });
    const handle = await adapter.openSession({
      sessionId: 'cc-steer-sess-2',
      artifact,
      cwd: workspace,
      useDefaultAgent: true,
    });
    cleanupQueue.push(() => handle.close());

    const events: NormalizedTurnEvent[] = [];
    const unsub = handle.subscribe((ev) => events.push(ev));
    cleanupQueue.push(unsub);

    const turnPromise = handle.sendPrompt({ turnId: 'turn-cc-2', text: 'First task' });
    mock.emitFrame({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Turn1Reply' } } });
    const steerRes = await handle.steer({ text: 'Second task' });
    assert.equal(steerRes.outcome, 'injected');

    // The first result settles the prompt. A fresh root delta starts a separate turn.
    mock.emitFrame({ type: 'result', subtype: 'success', is_error: false, stop_reason: 'end_turn' });
    await turnPromise;
    assert.equal(events.filter((e) => e.kind === 'turn_completed').length, 1);

    mock.emitFrame({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Turn2Reply' } } });
    mock.emitFrame({ type: 'result', subtype: 'success', is_error: false, stop_reason: 'end_turn' });
    await Promise.resolve();

    const completed = events.filter(e => e.kind === 'turn_completed');
    assert.equal(completed.length, 2);
    assert.equal(completed[0].turnId, 'turn-cc-2');
    assert.match(completed[1].turnId, /^bg-/);
    assert.deepEqual(events.slice(-3).map(e => e.kind), ['turn_started', 'text_delta', 'turn_completed']);
    assert.ok(events.slice(-3).every(e => e.turnId === completed[1].turnId));
    assert.equal(handle.getState().state, 'idle');
  });

  it('compares AGY concurrent ACP steer fallback_queued when rejected vs clean dual settlement when accepted', async () => {
    const workspace = createTempDir('mbot-agy-steer-');
    const rejectingMock = createFakeAgyTransportFactory({ rejectConcurrentPrompt: true });
    const rejectAdapter = new AgyHarnessAdapter({
      transportFactory: rejectingMock.factory,
      mcpLifecycleManager: createNoopMcpManager(),
    });
    const artifact = createDefaultBuiltInArtifact({ partnerId: 'lead', harness: 'agy', useDefaultAgent: true });
    const rejectHandle = await rejectAdapter.openSession({
      sessionId: 'agy-reject-1',
      artifact,
      cwd: workspace,
      useDefaultAgent: true,
    });
    cleanupQueue.push(() => rejectHandle.close());

    const turnPromise = rejectHandle.sendPrompt({ turnId: 'turn-agy-1', text: 'Start AGY' });
    rejectingMock.emitTextDelta('AGY working');
    const steerFallback = await rejectHandle.steer({ text: 'Pivot AGY' });
    assert.deepEqual(steerFallback, { outcome: 'fallback_queued', reason: 'STEER_UNSUPPORTED' });

    // Restored #pendingPromptCount=1 settles cleanly when initial ACP prompt returns.
    rejectingMock.resolvers[0]!({ stopReason: 'end_turn' });
    await turnPromise;
    assert.equal(rejectHandle.getState().state, 'idle');

    // Accepting ACP peer: both session/prompt requests resolve independently and settle turn_completed cleanly.
    const acceptingMock = createFakeAgyTransportFactory({ rejectConcurrentPrompt: false });
    const acceptAdapter = new AgyHarnessAdapter({
      transportFactory: acceptingMock.factory,
      mcpLifecycleManager: createNoopMcpManager(),
    });
    const acceptHandle = await acceptAdapter.openSession({
      sessionId: 'agy-accept-1',
      artifact,
      cwd: workspace,
      useDefaultAgent: true,
    });
    cleanupQueue.push(() => acceptHandle.close());

    let done = false;
    const acceptTurn = acceptHandle.sendPrompt({ turnId: 'turn-agy-2', text: 'Start AGY 2' }).then(() => {
      done = true;
    });
    acceptingMock.emitTextDelta('Part 1');
    assert.deepEqual(await acceptHandle.steer({ text: 'Steer AGY 2' }), { outcome: 'injected' });
    assert.equal(acceptingMock.requests.filter((r) => r.method === 'session/prompt').length, 2);

    acceptingMock.resolvers[0]!({ stopReason: 'superseded' });
    await Promise.resolve();
    assert.equal(done, false);
    acceptingMock.resolvers[1]!({ stopReason: 'end_turn' });
    await acceptTurn;
    assert.equal(done, true);
    assert.equal(acceptHandle.getState().state, 'idle');
  });

  it('forwards Claude Code premature steer and 1-result hang faithfully across SessionRunnerBroker RPC', async () => {
    const stateDir = createTempDir('mbot-broker-steer-state-');
    const workspace = createTempDir('mbot-broker-steer-ws-');
    const mock = createFakeClaudeTransportFactory();
    const claudeAdapter = new ClaudeCodeHarnessAdapter({
      transportFactory: mock.factory,
      mcpLifecycleManager: createNoopMcpManager(),
    });
    const server = new SessionRunnerBrokerServer({ stateDir, adapters: { 'claude-code': claudeAdapter } });
    const discovery = await server.start();
    cleanupQueue.push(() => server.shutdown({ killSessions: true }));

    const client = await SessionRunnerBrokerClient.connect(discovery);
    cleanupQueue.push(() => client.closeClientOnly());

    const artifact = createDefaultBuiltInArtifact({ partnerId: 'lead', harness: 'claude-code', useDefaultAgent: true });
    const brokerHandle = await client.openSession({
      sessionId: 'broker-cc-1',
      artifact,
      cwd: workspace,
      useDefaultAgent: true,
    });

    let settled = false;
    const brokerTurn = brokerHandle.sendPrompt({ turnId: 'turn-b1', text: 'Run via broker' }).then(
      () => { settled = true; },
      () => {},
    );
    await new Promise((r) => setTimeout(r, 15));
    const steerRes = await brokerHandle.steer({ text: 'Steer via broker' });
    assert.deepEqual(steerRes, { outcome: 'injected' });

    mock.emitFrame({ type: 'result', subtype: 'success', is_error: false, stop_reason: 'end_turn' });
    await brokerTurn;
    assert.equal(settled, true);
    const sessions = await client.listSessions();
    assert.equal(sessions.find((s) => s.daemonSessionId === 'broker-cc-1')?.state, 'idle');
    await brokerHandle.close();
  });

  it('prevents stale-index duplicate drain after PartnerOrchestrationHub.promoteQueuedToSteer mocked injection and preserves scope isolation', async () => {
    const hub = new PartnerOrchestrationHub();
    const busyTarget: PartnerDeliveryTarget = {
      isBusy: () => true,
      resumeWithPrompt: async () => {},
      steerActiveTurn: async () => ({ outcome: 'injected' }),
      requestSafeStop: async () => 'requested',
    };

    const q1 = await hub.sendMessage({
      provenance: { callerId: 'user', callerKind: 'lead', attested: true },
      recipientId: 'conv-a::main::lead',
      text: 'msg-A',
      deliveryMode: 'queue',
      target: busyTarget,
    });
    const q2 = await hub.sendMessage({
      provenance: { callerId: 'user', callerKind: 'lead', attested: true },
      recipientId: 'conv-a::main::lead',
      text: 'msg-B',
      deliveryMode: 'queue',
      target: busyTarget,
    });
    const qOther = await hub.sendMessage({
      provenance: { callerId: 'user', callerKind: 'lead', attested: true },
      recipientId: 'conv-b::main::lead',
      text: 'msg-other-scope',
      deliveryMode: 'queue',
      target: busyTarget,
    });
    assert.ok(q1.queuedMessageId && q2.queuedMessageId && qOther.queuedMessageId);

    let resolveSteer!: (res: { outcome: 'injected' }) => void;
    const steeredTexts: string[] = [];
    const racingTarget: PartnerDeliveryTarget = {
      isBusy: () => true,
      resumeWithPrompt: async () => {},
      steerActiveTurn: (text) => {
        steeredTexts.push(text);
        return new Promise((resolve) => { resolveSteer = resolve; });
      },
      requestSafeStop: async () => 'requested',
    };

    const promotePromise = hub.promoteQueuedToSteer('conv-a::main::lead', q2.queuedMessageId, racingTarget);
    assert.deepEqual(steeredTexts, ['msg-B']);
    // While mocked steerActiveTurn is awaiting, turn settles and drains msg-A -> msg-B shifts from index 1 to index 0.
    const drainedFirst = hub.drainNextForRecipient('conv-a::main::lead');
    assert.equal(drainedFirst?.message.messageId, q1.queuedMessageId);

    resolveSteer({ outcome: 'injected' });
    const promoteRes = await promotePromise;
    assert.equal(promoteRes.outcome, 'injected');
    assert.deepEqual(steeredTexts, ['msg-B']);

    // Revalidating by messageId removes msg-B at index 0 so it cannot be drained again (mocked steer, not live delivery).
    const remainingIds = hub.getQueueStatus('conv-a::main::lead').items.map((i) => i.messageId);
    assert.deepEqual(remainingIds, []);
    assert.equal(hub.drainNextForRecipient('conv-a::main::lead'), undefined);
    // Scope isolation: conv-b queue remains completely untouched.
    assert.deepEqual(hub.getQueueStatus('conv-b::main::lead').items.map((i) => i.messageId), [qOther.queuedMessageId]);
  });
});
