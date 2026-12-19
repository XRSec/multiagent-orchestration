/**
 * Purpose: Broker RPC integration tests for pre-send steer input boundary guard across Claude Code and AGY.
 * Context: Verifies direct + Broker wait/answer/resume, zero extra Claude user or ACP prompt frames while blocked, async prep races, and scope isolation.
 * Exports/Usage: Executed via `node --test --test-timeout=60000 packages/agent-bridge/tests/broker-steer-input-boundary.test.ts`.
 * Prerequisites: Node >= 22.18.0 (node:test, node:assert/strict) and @multiagent/agent-bridge broker/harness modules.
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
  SessionEventReplayLog,
  SessionRunnerBrokerClient,
  SessionRunnerBrokerServer,
  createDefaultBuiltInArtifact,
  type AcpTransport,
  type AcpTransportFactory,
  type ClaudeStreamTransport,
  type ClaudeStreamTransportFactory,
  type NormalizedTurnEvent,
} from '../src/index.ts';
import { ACP_FORM_ELICITATION_METHOD } from '../src/harness/acp-elicitation.ts';
import { ClaudeSessionHandle } from '../src/harness/claude-session-handle.ts';
import type { SteerPreSendPrepHook } from '../src/harness/steer-input-boundary.ts';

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

function createDeferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((res) => { resolve = res; });
  return { promise, resolve };
}

function createNoopMcp() {
  const bucket = new McpToolResultBucket();
  return new DefaultMcpLifecycleManager({ onMcpToolResult: (e) => bucket.record(e) });
}

function createFakeClaudeTransportFactory() {
  const sentFrames: Array<Record<string, unknown>> = [];
  const frameListeners = new Set<(frame: Record<string, unknown>) => void>();
  const factory: ClaudeStreamTransportFactory = async () => ({
    pid: 61001,
    async send(frame) { sentFrames.push(frame); },
    onFrame(handler) {
      frameListeners.add(handler);
      return () => frameListeners.delete(handler);
    },
    onClose() { return () => {}; },
    async close() {},
  } satisfies ClaudeStreamTransport);

  return {
    sentFrames,
    factory,
    emitFrame: (frame: Record<string, unknown>) => {
      for (const listener of [...frameListeners]) listener(frame);
    },
  };
}

function createFakeAgyTransportFactory() {
  const requests: Array<{ method: string; params: unknown }> = [];
  const promptResolvers: Array<(res: { stopReason: string }) => void> = [];
  const notifListeners = new Set<(method: string, params: unknown) => void>();
  let serverRequestHandler: ((method: string, params: unknown) => Promise<unknown>) | undefined;

  const factory: AcpTransportFactory = async () => ({
    pid: 62001,
    request<T>(method: string, params?: unknown): Promise<T> {
      requests.push({ method, params });
      if (method === 'initialize') return Promise.resolve({ protocolVersion: 1 } as T);
      if (method === 'session/new') return Promise.resolve({ sessionId: 'agy-broker-ext-1' } as T);
      if (method === 'session/prompt') {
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
    onServerRequest(handler) { serverRequestHandler = handler; },
    async close() {},
  } satisfies AcpTransport);

  return {
    requests,
    promptResolvers,
    factory,
    sendServerRequest: (method: string, params: unknown) => {
      if (!serverRequestHandler) throw new Error('No AGY serverRequestHandler registered');
      return serverRequestHandler(method, params);
    },
    emitTextDelta: (text: string) => {
      for (const listener of [...notifListeners]) {
        listener('session/update', {
          sessionId: 'agy-broker-ext-1',
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } },
        });
      }
    },
  };
}

async function waitForEvent<K extends NormalizedTurnEvent['kind']>(
  events: readonly NormalizedTurnEvent[],
  kind: K,
  predicate: (ev: Extract<NormalizedTurnEvent, { kind: K }>) => boolean = () => true,
): Promise<Extract<NormalizedTurnEvent, { kind: K }>> {
  for (let i = 0; i < 80; i += 1) {
    const match = events.find(
      (ev): ev is Extract<NormalizedTurnEvent, { kind: K }> => ev.kind === kind && predicate(ev as Extract<NormalizedTurnEvent, { kind: K }>),
    );
    if (match) return match;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`Timed out waiting for event kind="${kind}"`);
}

describe('SessionRunnerBroker pre-send steer input boundary (Claude & AGY)', () => {
  it('blocks Claude steer via Broker during parked AskUserQuestion under bypass, resumes after answer, and emits zero extra user frames', async () => {
    const stateDir = createTempDir('mbot-broker-cc-state-');
    const workspace = createTempDir('mbot-broker-cc-ws-');
    const mock = createFakeClaudeTransportFactory();
    const server = new SessionRunnerBrokerServer({
      stateDir,
      adapters: {
        'claude-code': new ClaudeCodeHarnessAdapter({ transportFactory: mock.factory, mcpLifecycleManager: createNoopMcp() }),
      },
    });
    const discovery = await server.start();
    cleanupQueue.push(() => server.shutdown({ killSessions: true }));

    const client = await SessionRunnerBrokerClient.connect(discovery);
    cleanupQueue.push(() => client.closeClientOnly());

    const artifact = createDefaultBuiltInArtifact({ partnerId: 'lead', harness: 'claude-code', useDefaultAgent: true });
    const handle = await client.openSession({
      sessionId: 'broker-cc-bypass-1',
      artifact,
      cwd: workspace,
      useDefaultAgent: true,
      permissionMode: 'bypass',
    });

    const events: NormalizedTurnEvent[] = [];
    const unsub = handle.subscribe((ev) => events.push(ev));
    cleanupQueue.push(unsub);

    const turnPromise = handle.sendPrompt({ turnId: 't-broker-cc', text: 'Configure project' });
    await waitForEvent(events, 'turn_started');

    // Regular Bash auto-allows -> steer succeeds
    mock.emitFrame({
      type: 'control_request',
      request_id: 'cli-bash-b1',
      request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'ls' }, tool_use_id: 'tu-b1' },
    });
    assert.deepEqual(await handle.steer({ text: 'Allowed during auto-allow' }), { outcome: 'injected' });
    assert.equal(mock.sentFrames.filter((f) => f.type === 'user').length, 2);

    // AskUserQuestion parks under bypass -> Broker steer MUST block
    mock.emitFrame({
      type: 'control_request',
      request_id: 'cli-ask-b1',
      request: {
        subtype: 'can_use_tool',
        tool_name: 'AskUserQuestion',
        input: { questions: [{ question: 'Pick runtime?', options: [{ label: 'Node' }, { label: 'Bun' }] }] },
        tool_use_id: 'tu-ask-b1',
      },
    });
    const askEv = await waitForEvent(events, 'permission_requested', (e) => e.toolName === 'AskUserQuestion');

    assert.deepEqual(
      await handle.steer({ text: 'Blocked during AskUserQuestion' }),
      { outcome: 'fallback_queued', reason: 'INPUT_BOUNDARY_BUSY' },
    );
    assert.equal(mock.sentFrames.filter((f) => f.type === 'user').length, 2);

    await handle.respondPermission({
      requestId: askEv.requestId,
      optionId: 'allow',
      answers: { 'Pick runtime?': 'Node' },
    });
    await waitForEvent(events, 'permission_resolved', (e) => e.requestId === askEv.requestId);

    assert.deepEqual(await handle.steer({ text: 'Resumed after AskUserQuestion' }), { outcome: 'injected' });
    assert.equal(mock.sentFrames.filter((f) => f.type === 'user').length, 3);

    for (let i = 0; i < 3; i += 1) {
      mock.emitFrame({ type: 'result', subtype: 'success', is_error: false, stop_reason: 'end_turn' });
    }
    await turnPromise;
    await waitForEvent(events, 'turn_completed');
  });

  it('blocks AGY steer via Broker during parked elicitation under bypass, resumes after submit, and emits zero extra session/prompt RPCs', async () => {
    const stateDir = createTempDir('mbot-broker-agy-state-');
    const workspace = createTempDir('mbot-broker-agy-ws-');
    const mock = createFakeAgyTransportFactory();
    const server = new SessionRunnerBrokerServer({
      stateDir,
      adapters: {
        agy: new AgyHarnessAdapter({ transportFactory: mock.factory, mcpLifecycleManager: createNoopMcp() }),
      },
    });
    const discovery = await server.start();
    cleanupQueue.push(() => server.shutdown({ killSessions: true }));

    const client = await SessionRunnerBrokerClient.connect(discovery);
    cleanupQueue.push(() => client.closeClientOnly());

    const artifact = createDefaultBuiltInArtifact({ partnerId: 'lead', harness: 'agy', useDefaultAgent: true });
    const handle = await client.openSession({
      sessionId: 'broker-agy-bypass-1',
      artifact,
      cwd: workspace,
      useDefaultAgent: true,
      permissionMode: 'bypass',
    });

    const events: NormalizedTurnEvent[] = [];
    const unsub = handle.subscribe((ev) => events.push(ev));
    cleanupQueue.push(unsub);

    const turnPromise = handle.sendPrompt({ turnId: 't-broker-agy', text: 'Analyze workspace' });
    await waitForEvent(events, 'turn_started');
    mock.emitTextDelta('Working');

    const elicitPromise = mock.sendServerRequest(ACP_FORM_ELICITATION_METHOD, {
      mode: 'form',
      message: 'Choose target',
      requestedSchema: {
        properties: { target: { type: 'string', title: 'Target', oneOf: [{ const: 'staging', title: 'Staging' }] } },
        required: ['target'],
      },
    });
    const elicitEv = await waitForEvent(events, 'permission_requested', (e) => e.toolName === 'ask_question');

    assert.deepEqual(
      await handle.steer({ text: 'Blocked during ACP elicitation' }),
      { outcome: 'fallback_queued', reason: 'INPUT_BOUNDARY_BUSY' },
    );
    assert.equal(mock.requests.filter((r) => r.method === 'session/prompt').length, 1);

    await handle.respondPermission({
      requestId: elicitEv.requestId,
      optionId: 'allow',
      answers: { Target: 'Staging' },
    });
    assert.deepEqual(await elicitPromise, { action: 'accept', content: { target: 'staging' } });

    assert.deepEqual(await handle.steer({ text: 'Resumed AGY steer' }), { outcome: 'injected' });
    assert.equal(mock.requests.filter((r) => r.method === 'session/prompt').length, 2);

    for (const r of mock.promptResolvers) r({ stopReason: 'end_turn' });
    await turnPromise;
    await waitForEvent(events, 'turn_completed');
  });

  it('prevents Broker async prep steer race in one scope while keeping sibling scope unblocked', async () => {
    const stateDir = createTempDir('mbot-broker-race-state-');
    const workspace = createTempDir('mbot-broker-race-ws-');
    const ccMock = createFakeClaudeTransportFactory();
    const agyMock = createFakeAgyTransportFactory();
    const prepStarted = createDeferred<void>();
    const prepGate = createDeferred<void>();
    const prepareSteer: SteerPreSendPrepHook = async () => {
      prepStarted.resolve();
      await prepGate.promise;
    };

    const server = new SessionRunnerBrokerServer({
      stateDir,
      adapters: {
        'claude-code': new ClaudeCodeHarnessAdapter({
          mcpLifecycleManager: createNoopMcp(),
          openTransportSession: async (req) => {
            const transport = await ccMock.factory({ command: 'claude', args: [], cwd: req.cwd });
            return new ClaudeSessionHandle({
              sessionId: req.daemonSessionId ?? req.sessionId ?? 'cc-race-broker',
              cwd: req.cwd,
              snapshot: req.artifact.snapshot,
              transport,
              preparedMcp: {
                partnerId: req.artifact.partnerId,
                activeBindings: [],
                blockedServers: [],
                dispose: async () => {},
              },
              replayLog: new SessionEventReplayLog(),
              allowedServerNames: [],
              permissionPolicy: 'ask',
              ultracode: false,
              prepareSteer,
            });
          },
        }),
        agy: new AgyHarnessAdapter({ transportFactory: agyMock.factory, mcpLifecycleManager: createNoopMcp() }),
      },
    });
    const discovery = await server.start();
    cleanupQueue.push(() => server.shutdown({ killSessions: true }));

    const client = await SessionRunnerBrokerClient.connect(discovery);
    cleanupQueue.push(() => client.closeClientOnly());

    const ccHandle = await client.openSession({
      sessionId: 'scope-cc-race',
      artifact: createDefaultBuiltInArtifact({ partnerId: 'cc-lead', harness: 'claude-code', useDefaultAgent: true }),
      cwd: workspace,
      useDefaultAgent: true,
    });
    const agyHandle = await client.openSession({
      sessionId: 'scope-agy-free',
      artifact: createDefaultBuiltInArtifact({ partnerId: 'agy-lead', harness: 'agy', useDefaultAgent: true }),
      cwd: workspace,
      useDefaultAgent: true,
    });

    const ccEvents: NormalizedTurnEvent[] = [];
    cleanupQueue.push(ccHandle.subscribe((ev) => ccEvents.push(ev)));

    const ccTurn = ccHandle.sendPrompt({ turnId: 't-cc-r', text: 'Start CC' });
    const agyTurn = agyHandle.sendPrompt({ turnId: 't-agy-r', text: 'Start AGY' });
    await waitForEvent(ccEvents, 'turn_started');
    agyMock.emitTextDelta('AGY running');

    // Start Claude steer which suspends in async prep
    const ccSteerPromise = ccHandle.steer({ text: 'Racing CC steer' });
    await prepStarted.promise;

    // Permission parks on Claude while async prep is pending
    ccMock.emitFrame({
      type: 'control_request',
      request_id: 'cli-bash-race',
      request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'pwd' }, tool_use_id: 'tu-race' },
    });
    const permEv = await waitForEvent(ccEvents, 'permission_requested');

    // Sibling AGY scope steers freely while Claude scope is suspended & parked
    assert.deepEqual(await agyHandle.steer({ text: 'Sibling steer' }), { outcome: 'injected' });
    assert.equal(agyMock.requests.filter((r) => r.method === 'session/prompt').length, 2);

    // Unblock Claude async prep -> post-prep recheck blocks with INPUT_BOUNDARY_BUSY and 0 extra user frames
    prepGate.resolve();
    assert.deepEqual(await ccSteerPromise, { outcome: 'fallback_queued', reason: 'INPUT_BOUNDARY_BUSY' });
    assert.equal(ccMock.sentFrames.filter((f) => f.type === 'user').length, 1);

    await ccHandle.respondPermission({ requestId: permEv.requestId, optionId: 'allow' });
    ccMock.emitFrame({ type: 'result', subtype: 'success', is_error: false, stop_reason: 'end_turn' });
    for (const r of agyMock.promptResolvers) r({ stopReason: 'end_turn' });
    await Promise.all([ccTurn, agyTurn]);
  });
});
