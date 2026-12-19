/**
 * Purpose: Direct unit and integration tests for pre-send steer input boundary guard across Claude Code and AGY.
 * Context: Verifies parked permissions/elicitations, ask/bypass AskUserQuestion preservation, async prep races, and scope isolation.
 * Exports/Usage: Executed via `node --test --test-timeout=60000 packages/agent-bridge/tests/steer-input-boundary.test.ts`.
 * Prerequisites: Node >= 22.18.0 (node:test, node:assert/strict) and @multiagent/agent-bridge harness modules.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import {
  DefaultMcpLifecycleManager,
  McpToolResultBucket,
  PartnerOrchestrationHub,
  SessionEventReplayLog,
  createDefaultBuiltInArtifact,
  type AcpTransport,
  type ClaudeStreamTransport,
  type NormalizedTurnEvent,
  type PartnerDeliveryTarget,
} from '../src/index.ts';
import { ACP_FORM_ELICITATION_METHOD } from '../src/harness/acp-elicitation.ts';
import { AgySessionHandle } from '../src/harness/agy-session-handle.ts';
import { dispatchConcurrentAcpSteer } from '../src/harness/agy-session-helpers.ts';
import { ClaudeSessionHandle } from '../src/harness/claude-session-handle.ts';
import {
  isSteerBoundaryOpen,
  runPreSendSteerGuard,
  type SteerBoundarySnapshot,
  type SteerPreSendPrepHook,
} from '../src/harness/steer-input-boundary.ts';

const cleanupQueue: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanupQueue.length > 0) {
    const task = cleanupQueue.pop();
    if (task) {
      try { await task(); } catch { /* ignore cleanup error */ }
    }
  }
});

function createDeferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanupQueue.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function createPreparedMcp(partnerId: string, harness: 'claude-code' | 'agy') {
  const bucket = new McpToolResultBucket();
  const mcp = new DefaultMcpLifecycleManager({ onMcpToolResult: (e) => bucket.record(e) });
  const artifact = createDefaultBuiltInArtifact({ partnerId, harness, useDefaultAgent: true });
  const preparedMcp = await mcp.preparePartnerSession(artifact.snapshot, {});
  return { artifact, preparedMcp, bucket };
}

function createMockClaudeHandle(options: {
  sessionId: string;
  cwd: string;
  permissionPolicy: 'ask' | 'auto-allow';
  prepareSteer?: SteerPreSendPrepHook;
  rejectSteerSend?: boolean;
  deferControlSend?: { promise: Promise<void> };
}) {
  const sentFrames: Array<Record<string, unknown>> = [];
  const frameListeners = new Set<(frame: Record<string, unknown>) => void>();
  const transport: ClaudeStreamTransport = {
    pid: 51001,
    async send(frame) {
      if (options.deferControlSend && frame.type === 'control_response') {
        await options.deferControlSend.promise;
      }
      if (options.rejectSteerSend && frame.type === 'user' && sentFrames.some((f) => f.type === 'user')) {
        throw new Error('stdin write rejected');
      }
      sentFrames.push(frame);
    },
    onFrame(handler) {
      frameListeners.add(handler);
      return () => frameListeners.delete(handler);
    },
    onClose() { return () => {}; },
    async close() {},
  };

  const artifact = createDefaultBuiltInArtifact({ partnerId: 'lead-cc', harness: 'claude-code', useDefaultAgent: true });
  const handle = new ClaudeSessionHandle({
    sessionId: options.sessionId,
    cwd: options.cwd,
    snapshot: artifact.snapshot,
    transport,
    preparedMcp: { partnerId: artifact.partnerId, activeBindings: [], blockedServers: [], dispose: async () => {} },
    replayLog: new SessionEventReplayLog(),
    allowedServerNames: [],
    permissionPolicy: options.permissionPolicy,
    ultracode: false,
    prepareSteer: options.prepareSteer,
  });
  cleanupQueue.push(() => handle.close());

  return {
    handle,
    sentFrames,
    emitFrame: (frame: Record<string, unknown>) => {
      for (const listener of [...frameListeners]) listener(frame);
    },
  };
}

function createMockAgyHandle(options: {
  sessionId: string;
  cwd: string;
  permissionPolicy: 'ask' | 'auto-allow';
  prepareSteer?: SteerPreSendPrepHook;
  rejectConcurrentPrompt?: boolean;
  notificationDrainMs?: number;
}) {
  const requests: Array<{ method: string; params: unknown }> = [];
  const promptResolvers: Array<(res: { stopReason: string }) => void> = [];
  const notifListeners = new Set<(method: string, params: unknown) => void>();
  let serverRequestHandler: ((method: string, params: unknown) => Promise<unknown>) | undefined;
  let promptCalls = 0;

  const transport: AcpTransport = {
    pid: 52001,
    request<T>(method: string, params?: unknown): Promise<T> {
      requests.push({ method, params });
      if (method === 'session/prompt') {
        promptCalls += 1;
        if (promptCalls > 1 && options.rejectConcurrentPrompt) {
          return Promise.reject(new Error('Concurrent session/prompt unsupported'));
        }
        return new Promise((resolve) => {
          promptResolvers.push(resolve as (res: { stopReason: string }) => void);
        }) as Promise<T>;
      }
      return Promise.resolve({} as T);
    },
    async notify() {},
    onNotification(handler) {
      notifListeners.add(handler);
      return () => notifListeners.delete(handler);
    },
    onServerRequest(handler) {
      serverRequestHandler = handler;
    },
    async close() {},
  };

  const artifact = createDefaultBuiltInArtifact({ partnerId: 'lead-agy', harness: 'agy', useDefaultAgent: true });
  const handle = new AgySessionHandle({
    sessionId: options.sessionId,
    externalSessionId: `ext-${options.sessionId}`,
    cwd: options.cwd,
    snapshot: artifact.snapshot,
    transport,
    preparedMcp: { partnerId: artifact.partnerId, activeBindings: [], blockedServers: [], dispose: async () => {} },
    replayLog: new SessionEventReplayLog(),
    allowedServerNames: [],
    mcpServers: [],
    normalizeToolFrame: () => undefined,
    permissionPolicy: options.permissionPolicy,
    forkCapabilities: { supportsNativeFork: false, supportsTurnLevelFork: false },
    notificationDrainMs: options.notificationDrainMs ?? 0,
    prepareSteer: options.prepareSteer,
  });
  cleanupQueue.push(() => handle.close());

  return {
    handle,
    requests,
    promptResolvers,
    sendServerRequest: (method: string, params: unknown) => {
      if (!serverRequestHandler) throw new Error('No server request handler registered');
      return serverRequestHandler(method, params);
    },
    emitTextDelta: (text: string) => {
      for (const listener of [...notifListeners]) {
        listener('session/update', {
          sessionId: `ext-${options.sessionId}`,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } },
        });
      }
    },
  };
}

describe('Pre-send steer input boundary unit guard', () => {
  it('rechecks turn identity and pending gate after async preparation before calling submitPrepared', async () => {
    let snapshot: SteerBoundarySnapshot = {
      closed: false, state: 'running', activeTurnId: 'turn-1', pendingPromptCount: 1, hasPendingGate: false,
    };
    assert.equal(isSteerBoundaryOpen(snapshot), true);
    assert.equal(isSteerBoundaryOpen(snapshot, 'turn-1'), true);
    assert.equal(isSteerBoundaryOpen(snapshot, 'turn-2'), false);

    let submitCount = 0;
    const fallbacks: string[] = [];
    const prepGate = createDeferred<void>();
    const pendingRes = runPreSendSteerGuard({
      sessionId: 'unit-1',
      readSnapshot: () => snapshot,
      prepare: () => prepGate.promise,
      submitPrepared: () => { submitCount += 1; return { outcome: 'injected' }; },
      emitBusyFallback: (turnId) => fallbacks.push(turnId),
    });

    snapshot = { ...snapshot, hasPendingGate: true };
    prepGate.resolve();
    assert.deepEqual(await pendingRes, { outcome: 'fallback_queued', reason: 'INPUT_BOUNDARY_BUSY' });
    assert.equal(submitCount, 0);
    assert.deepEqual(fallbacks, ['turn-1']);

    // Turn rollover during async prep is also rejected with INPUT_BOUNDARY_BUSY
    const rolloverGate = createDeferred<void>();
    snapshot = { closed: false, state: 'running', activeTurnId: 'turn-1', pendingPromptCount: 1, hasPendingGate: false };
    const rolloverRes = runPreSendSteerGuard({
      sessionId: 'unit-1',
      readSnapshot: () => snapshot,
      prepare: () => rolloverGate.promise,
      submitPrepared: () => { submitCount += 1; return { outcome: 'injected' }; },
      emitBusyFallback: (turnId) => fallbacks.push(turnId),
    });
    snapshot = { ...snapshot, activeTurnId: 'turn-2' };
    rolloverGate.resolve();
    assert.deepEqual(await rolloverRes, { outcome: 'fallback_queued', reason: 'INPUT_BOUNDARY_BUSY' });
    assert.equal(submitCount, 0);
    assert.deepEqual(fallbacks, ['turn-1', 'turn-1']);
  });
});

describe('ClaudeSessionHandle pre-send steer guard', () => {
  it('blocks steering while permission is parked in ask mode, then allows after answer and preserves post-write receipt', async () => {
    const cwd = createTempDir('mbot-steer-cc-ask-');
    const mock = createMockClaudeHandle({ sessionId: 'cc-ask-1', cwd, permissionPolicy: 'ask' });
    const events: NormalizedTurnEvent[] = [];
    mock.handle.subscribe((e) => events.push(e));

    const turnPromise = mock.handle.sendPrompt({ turnId: 't-cc-ask', text: 'Run build' });
    assert.equal(mock.sentFrames.length, 1);

    mock.emitFrame({
      type: 'control_request',
      request_id: 'cli-bash-ask',
      request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'npm test' }, tool_use_id: 'tu-1' },
    });

    const blocked = await mock.handle.steer({ text: 'Steer during parked permission' });
    assert.deepEqual(blocked, { outcome: 'fallback_queued', reason: 'INPUT_BOUNDARY_BUSY' });
    assert.equal(mock.sentFrames.filter((f) => f.type === 'user').length, 1, 'must emit zero extra user frames while parked');

    const reqEv = events.find((e) => e.kind === 'permission_requested');
    assert.ok(reqEv && reqEv.kind === 'permission_requested');
    await mock.handle.respondPermission({ requestId: reqEv.requestId, optionId: 'allow' });

    const allowed = await mock.handle.steer({ text: 'Steer after answer' });
    assert.deepEqual(allowed, { outcome: 'injected' });
    assert.equal(mock.sentFrames.filter((f) => f.type === 'user').length, 2);

    mock.emitFrame({ type: 'result', subtype: 'success', is_error: false, stop_reason: 'end_turn' });
    mock.emitFrame({ type: 'result', subtype: 'success', is_error: false, stop_reason: 'end_turn' });
    await turnPromise;
    assert.equal(mock.handle.getState().state, 'idle');
  });

  it('allows regular tools in bypass while blocking steering during parked AskUserQuestion until answered', async () => {
    const cwd = createTempDir('mbot-steer-cc-bypass-');
    const mock = createMockClaudeHandle({ sessionId: 'cc-bypass-1', cwd, permissionPolicy: 'auto-allow' });
    const events: NormalizedTurnEvent[] = [];
    mock.handle.subscribe((e) => events.push(e));

    const turnPromise = mock.handle.sendPrompt({ turnId: 't-cc-bp', text: 'Configure DB' });

    // Regular Bash auto-allows -> steer remains unblocked
    mock.emitFrame({
      type: 'control_request',
      request_id: 'cli-bash-bp',
      request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'ls' }, tool_use_id: 'tu-bash' },
    });
    assert.deepEqual(await mock.handle.steer({ text: 'Regular tool auto-allowed' }), { outcome: 'injected' });
    assert.equal(mock.sentFrames.filter((f) => f.type === 'user').length, 2);

    // AskUserQuestion parks even under bypass -> steer MUST block
    mock.emitFrame({
      type: 'control_request',
      request_id: 'cli-ask-bp',
      request: {
        subtype: 'can_use_tool',
        tool_name: 'AskUserQuestion',
        input: { questions: [{ question: 'Pick DB?', options: [{ label: 'Postgres' }, { label: 'SQLite' }] }] },
        tool_use_id: 'tu-ask',
      },
    });
    assert.deepEqual(
      await mock.handle.steer({ text: 'Do not send during AskUserQuestion' }),
      { outcome: 'fallback_queued', reason: 'INPUT_BOUNDARY_BUSY' },
    );
    assert.equal(mock.sentFrames.filter((f) => f.type === 'user').length, 2);

    const askReq = events.find((e) => e.kind === 'permission_requested' && e.toolName === 'AskUserQuestion');
    assert.ok(askReq && askReq.kind === 'permission_requested');
    await mock.handle.respondPermission({ requestId: askReq.requestId, optionId: 'allow', answers: { 'Pick DB?': 'Postgres' } });

    assert.deepEqual(await mock.handle.steer({ text: 'Continue with Postgres' }), { outcome: 'injected' });
    assert.equal(mock.sentFrames.filter((f) => f.type === 'user').length, 3);

    for (let i = 0; i < 3; i += 1) {
      mock.emitFrame({ type: 'result', subtype: 'success', is_error: false, stop_reason: 'end_turn' });
    }
    await turnPromise;
  });

  it('catches async prep races when permission parks or turn settles mid-prep and leaves post-write errors as STEER_UNSUPPORTED', async () => {
    const cwd = createTempDir('mbot-steer-cc-race-');
    const prepGate = createDeferred<void>();
    const mock = createMockClaudeHandle({
      sessionId: 'cc-race-1',
      cwd,
      permissionPolicy: 'auto-allow',
      prepareSteer: () => prepGate.promise,
    });
    const events: NormalizedTurnEvent[] = [];
    mock.handle.subscribe((e) => events.push(e));

    const turnPromise = mock.handle.sendPrompt({ turnId: 't-cc-race', text: 'Start' });
    const steerPromise = mock.handle.steer({ text: 'Racing steer' });

    // Permission parks before async prep finishes
    mock.emitFrame({
      type: 'control_request',
      request_id: 'cli-ask-race',
      request: { subtype: 'can_use_tool', tool_name: 'AskUserQuestion', input: { questions: [{ question: 'Ready?' }] }, tool_use_id: 'tu-r' },
    });
    prepGate.resolve();

    assert.deepEqual(await steerPromise, { outcome: 'fallback_queued', reason: 'INPUT_BOUNDARY_BUSY' });
    assert.equal(mock.sentFrames.filter((f) => f.type === 'user').length, 1);

    const askReq = events.find((e) => e.kind === 'permission_requested');
    assert.ok(askReq && askReq.kind === 'permission_requested');
    await mock.handle.respondPermission({ requestId: askReq.requestId, cancelled: true });

    // Single result settles cleanly since #pendingPromptCount was never incremented
    mock.emitFrame({ type: 'result', subtype: 'success', is_error: false, stop_reason: 'end_turn' });
    await turnPromise;
    assert.equal(mock.handle.getState().state, 'idle');

    // Post-write transport failure still yields STEER_UNSUPPORTED (no redefine)
    const errMock = createMockClaudeHandle({ sessionId: 'cc-err-1', cwd, permissionPolicy: 'ask', rejectSteerSend: true });
    const errTurn = errMock.handle.sendPrompt({ turnId: 't-err', text: 'Start' });
    assert.deepEqual(await errMock.handle.steer({ text: 'Fails write' }), { outcome: 'fallback_queued', reason: 'STEER_UNSUPPORTED' });
    errMock.emitFrame({ type: 'result', subtype: 'success', is_error: false, stop_reason: 'end_turn' });
    await errTurn;

    // Turn rollover during async prep must reject steer instead of leaking into Turn 2
    const rollGate = createDeferred<void>();
    const rollMock = createMockClaudeHandle({
      sessionId: 'cc-roll-1', cwd, permissionPolicy: 'ask', prepareSteer: () => rollGate.promise,
    });
    const t1 = rollMock.handle.sendPrompt({ turnId: 'turn-1', text: 'Turn 1' });
    const rollSteer = rollMock.handle.steer({ text: 'Stale turn 1 steer' });
    rollMock.emitFrame({ type: 'result', subtype: 'success', is_error: false, stop_reason: 'end_turn' });
    await t1;
    const t2 = rollMock.handle.sendPrompt({ turnId: 'turn-2', text: 'Turn 2' });
    rollGate.resolve();
    assert.deepEqual(await rollSteer, { outcome: 'fallback_queued', reason: 'INPUT_BOUNDARY_BUSY' });
    assert.equal(rollMock.sentFrames.filter((f) => f.type === 'user').length, 2);
    rollMock.emitFrame({ type: 'result', subtype: 'success', is_error: false, stop_reason: 'end_turn' });
    await t2;

    // In-flight respondPermission send still blocks steer until control_response finishes
    const controlGate = createDeferred<void>();
    const infMock = createMockClaudeHandle({
      sessionId: 'cc-inf-1', cwd, permissionPolicy: 'ask', deferControlSend: controlGate,
    });
    const infEvents: NormalizedTurnEvent[] = [];
    infMock.handle.subscribe((e) => infEvents.push(e));
    const infTurn = infMock.handle.sendPrompt({ turnId: 't-inf', text: 'Start' });
    infMock.emitFrame({
      type: 'control_request',
      request_id: 'cli-inf-1',
      request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'ls' }, tool_use_id: 'tu-inf' },
    });
    const infReq = infEvents.find((e) => e.kind === 'permission_requested');
    assert.ok(infReq && infReq.kind === 'permission_requested');
    const respPromise = infMock.handle.respondPermission({ requestId: infReq.requestId, optionId: 'allow' });
    assert.deepEqual(
      await infMock.handle.steer({ text: 'Too fast while control_response in flight' }),
      { outcome: 'fallback_queued', reason: 'INPUT_BOUNDARY_BUSY' },
    );
    controlGate.resolve();
    await respPromise;
    assert.deepEqual(await infMock.handle.steer({ text: 'After control_response sent' }), { outcome: 'injected' });
    infMock.emitFrame({ type: 'result', subtype: 'success', is_error: false, stop_reason: 'end_turn' });
    infMock.emitFrame({ type: 'result', subtype: 'success', is_error: false, stop_reason: 'end_turn' });
    await infTurn;
  });
});

describe('AgySessionHandle pre-send steer guard', () => {
  it('blocks steering during parked permission in ask mode and during elicitation/interaction_* in bypass', async () => {
    const cwd = createTempDir('mbot-steer-agy-');
    const mock = createMockAgyHandle({ sessionId: 'agy-bp-1', cwd, permissionPolicy: 'auto-allow' });
    const events: NormalizedTurnEvent[] = [];
    mock.handle.subscribe((e) => events.push(e));

    const turnPromise = mock.handle.sendPrompt({ turnId: 't-agy-1', text: 'Start AGY' });
    mock.emitTextDelta('Working');

    // Regular Bash auto-allows -> steer succeeds
    const bashPerm = await mock.sendServerRequest('session/request_permission', {
      toolCall: { title: 'Bash' },
      options: [{ optionId: 'allow_once', name: 'Allow', kind: 'allow_once' }],
    });
    assert.deepEqual(bashPerm, { outcome: { outcome: 'selected', optionId: 'allow_once' } });
    assert.deepEqual(await mock.handle.steer({ text: 'Steer while unparked' }), { outcome: 'injected' });
    assert.equal(mock.requests.filter((r) => r.method === 'session/prompt').length, 2);

    // Elicitation parks even under bypass -> steer MUST block with zero extra session/prompt
    const elicitPromise = mock.sendServerRequest(ACP_FORM_ELICITATION_METHOD, {
      mode: 'form',
      message: 'Pick environment',
      requestedSchema: {
        properties: { env: { type: 'string', title: 'Environment', oneOf: [{ const: 'prod', title: 'Prod' }] } },
        required: ['env'],
      },
    });
    assert.deepEqual(
      await mock.handle.steer({ text: 'Blocked during elicitation' }),
      { outcome: 'fallback_queued', reason: 'INPUT_BOUNDARY_BUSY' },
    );
    assert.equal(mock.requests.filter((r) => r.method === 'session/prompt').length, 2);

    const elicitEv = events.find((e) => e.kind === 'permission_requested' && e.toolName === 'ask_question');
    assert.ok(elicitEv && elicitEv.kind === 'permission_requested');
    await mock.handle.respondPermission({
      requestId: elicitEv.requestId,
      optionId: 'allow',
      answers: { Environment: 'Prod' },
    });
    assert.deepEqual(await elicitPromise, { action: 'accept', content: { env: 'prod' } });

    // interaction_* also parks under bypass -> blocks steer until answered
    const interPromise = mock.sendServerRequest('session/request_permission', {
      toolCall: { toolCallId: 'interaction_1', title: 'Confirm deploy?' },
      options: [{ optionId: 'yes', name: 'Yes', kind: 'allow_once' }],
    });
    assert.deepEqual(
      await mock.handle.steer({ text: 'Blocked during interaction_*' }),
      { outcome: 'fallback_queued', reason: 'INPUT_BOUNDARY_BUSY' },
    );
    assert.equal(mock.requests.filter((r) => r.method === 'session/prompt').length, 2);

    const interEv = events.filter((e) => e.kind === 'permission_requested').at(-1);
    assert.ok(interEv && interEv.kind === 'permission_requested');
    await mock.handle.respondPermission({ requestId: interEv.requestId, optionId: 'allow', answers: { 'Confirm deploy?': 'Yes' } });
    assert.deepEqual(await interPromise, { outcome: { outcome: 'selected', optionId: 'yes' } });

    assert.deepEqual(await mock.handle.steer({ text: 'Resume AGY' }), { outcome: 'injected' });
    assert.equal(mock.requests.filter((r) => r.method === 'session/prompt').length, 3);

    for (const resolve of mock.promptResolvers) resolve({ stopReason: 'end_turn' });
    await turnPromise;
    assert.equal(mock.handle.getState().state, 'idle');
  });

  it('catches AGY async prep races when elicitation parks or turn enters drain and keeps dispatchConcurrentAcpSteer guard safe', async () => {
    const cwd = createTempDir('mbot-steer-agy-race-');
    const prepGate = createDeferred<void>();
    const mock = createMockAgyHandle({
      sessionId: 'agy-race-1',
      cwd,
      permissionPolicy: 'ask',
      prepareSteer: () => prepGate.promise,
    });
    const events: NormalizedTurnEvent[] = [];
    mock.handle.subscribe((e) => events.push(e));

    const turnPromise = mock.handle.sendPrompt({ turnId: 't-agy-race', text: 'Start' });
    mock.emitTextDelta('Working');
    const steerPromise = mock.handle.steer({ text: 'Racing AGY steer' });

    const permPromise = mock.sendServerRequest('session/request_permission', {
      toolCall: { title: 'Edit' },
      options: [{ optionId: 'allow_once', name: 'Allow', kind: 'allow_once' }],
    });
    prepGate.resolve();

    assert.deepEqual(await steerPromise, { outcome: 'fallback_queued', reason: 'INPUT_BOUNDARY_BUSY' });
    assert.equal(mock.requests.filter((r) => r.method === 'session/prompt').length, 1);

    // Answer parked ask-mode permission and verify steer resumes cleanly
    const permEv = events.find((e) => e.kind === 'permission_requested');
    assert.ok(permEv && permEv.kind === 'permission_requested');
    await mock.handle.respondPermission({ requestId: permEv.requestId, optionId: 'allow_once' });
    assert.deepEqual(await permPromise, { outcome: { outcome: 'selected', optionId: 'allow_once' } });
    assert.deepEqual(await mock.handle.steer({ text: 'Post-answer AGY steer' }), { outcome: 'injected' });
    assert.equal(mock.requests.filter((r) => r.method === 'session/prompt').length, 2);

    for (const r of mock.promptResolvers) r({ stopReason: 'end_turn' });
    await turnPromise;
    assert.equal(mock.handle.getState().state, 'idle');

    // AGY drain window (#pendingPromptCount === 0 while state === 'running') also blocks steer
    const drainGate = createDeferred<void>();
    const drainMock = createMockAgyHandle({
      sessionId: 'agy-drain-1',
      cwd,
      permissionPolicy: 'ask',
      notificationDrainMs: 60,
      prepareSteer: () => drainGate.promise,
    });
    const drainTurn = drainMock.handle.sendPrompt({ turnId: 't-agy-drain', text: 'Empty reply' });
    const drainSteer = drainMock.handle.steer({ text: 'Racing drain steer' });
    drainMock.promptResolvers[0]!({ stopReason: 'end_turn' });
    await Promise.resolve();
    drainGate.resolve();
    assert.deepEqual(await drainSteer, { outcome: 'fallback_queued', reason: 'INPUT_BOUNDARY_BUSY' });
    assert.equal(drainMock.requests.filter((r) => r.method === 'session/prompt').length, 1);
    drainMock.emitTextDelta('Done');
    await drainTurn;

    // Direct helper guard check
    let started = false;
    let requested = false;
    const directRes = await dispatchConcurrentAcpSteer({
      transport: {
        request: <T>() => { requested = true; return Promise.resolve({} as T); },
        notify: async () => {},
        onNotification: () => () => {},
        onServerRequest: () => {},
        close: async () => {},
      },
      externalSessionId: 'ext-1',
      turnId: 't-direct',
      text: 'Blocked helper',
      canSubmit: () => false,
      onStart: () => { started = true; },
      onSuccess: () => {},
      onImmediateFailure: () => {},
      onAsyncFailure: () => {},
      emitSteer: () => {},
    });
    assert.deepEqual(directRes, { outcome: 'fallback_queued', reason: 'INPUT_BOUNDARY_BUSY' });
    assert.equal(started, false);
    assert.equal(requested, false);
  });

  it('isolates parked Claude scope from concurrent AGY steer and avoids automatic replay', async () => {
    const cwd = createTempDir('mbot-steer-iso-');
    const { preparedMcp } = await createPreparedMcp('lead-iso', 'claude-code');
    cleanupQueue.push(() => preparedMcp.dispose());
    const ccMock = createMockClaudeHandle({ sessionId: 'cc-iso', cwd, permissionPolicy: 'auto-allow' });
    const agyMock = createMockAgyHandle({ sessionId: 'agy-iso', cwd, permissionPolicy: 'auto-allow' });
    const ccEvents: NormalizedTurnEvent[] = [];
    ccMock.handle.subscribe((e) => ccEvents.push(e));

    const ccTurn = ccMock.handle.sendPrompt({ turnId: 't-cc-iso', text: 'Run CC' });
    const agyTurn = agyMock.handle.sendPrompt({ turnId: 't-agy-iso', text: 'Run AGY' });
    agyMock.emitTextDelta('AGY active');

    ccMock.emitFrame({
      type: 'control_request',
      request_id: 'cli-ask-iso',
      request: { subtype: 'can_use_tool', tool_name: 'AskUserQuestion', input: { questions: [{ question: 'Proceed?' }] }, tool_use_id: 'tu-iso' },
    });

    const toTarget = (h: ClaudeSessionHandle | AgySessionHandle): PartnerDeliveryTarget => ({
      isBusy: () => h.getState().state === 'running',
      resumeWithPrompt: async (text, attachments) => { void h.sendPrompt({ text, attachments }); },
      steerActiveTurn: (text, attachments) => h.steer({ text, attachments }),
      requestSafeStop: async () => { await h.abort(); return 'requested'; },
    });

    const hub = new PartnerOrchestrationHub();
    const lead = { callerId: 'user', callerKind: 'lead' as const, attested: true };
    const ccTarget = toTarget(ccMock.handle);
    const agyTarget = toTarget(agyMock.handle);

    const ccReceipt = await hub.sendMessage({
      provenance: lead, recipientId: 'conv-a::main::cc', text: 'Steer A', deliveryMode: 'steer', target: ccTarget,
    });
    assert.equal(ccReceipt.wakeKind, 'queued');
    assert.equal(ccReceipt.steerFallbackReason, 'INPUT_BOUNDARY_BUSY');
    assert.equal(ccMock.sentFrames.filter((f) => f.type === 'user').length, 1);

    const agyReceipt = await hub.sendMessage({
      provenance: lead, recipientId: 'conv-b::main::agy', text: 'Steer B', deliveryMode: 'steer', target: agyTarget,
    });
    assert.equal(agyReceipt.wakeKind, 'steered');
    assert.equal(agyMock.requests.filter((r) => r.method === 'session/prompt').length, 2);

    // Answering Claude AskUserQuestion does NOT auto-replay queued message until explicit promoteQueuedToSteer
    const askReq = ccEvents.find((e) => e.kind === 'permission_requested');
    assert.ok(askReq && askReq.kind === 'permission_requested');
    await ccMock.handle.respondPermission({ requestId: askReq.requestId, optionId: 'allow', answers: { 'Proceed?': 'Yes' } });
    assert.equal(ccMock.sentFrames.filter((f) => f.type === 'user').length, 1);
    assert.equal(hub.getQueueStatus('conv-a::main::cc').items.length, 1);

    const promoted = await hub.promoteQueuedToSteer('conv-a::main::cc', ccReceipt.queuedMessageId!, ccTarget);
    assert.deepEqual(promoted, { outcome: 'injected' });
    assert.equal(ccMock.sentFrames.filter((f) => f.type === 'user').length, 2);

    ccMock.emitFrame({ type: 'result', subtype: 'success', is_error: false, stop_reason: 'end_turn' });
    ccMock.emitFrame({ type: 'result', subtype: 'success', is_error: false, stop_reason: 'end_turn' });
    for (const r of agyMock.promptResolvers) r({ stopReason: 'end_turn' });
    await Promise.all([ccTurn, agyTurn]);
  });
});
