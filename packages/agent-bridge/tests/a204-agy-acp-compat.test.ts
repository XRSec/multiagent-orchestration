/**
 * Purpose: Regression tests for A-204 Plan B AGY/ACP compatibility updates in @multiagent/agent-bridge.
 * Context: Verifies quota/429 error preservation, stdin-flush permission gating, settled tool-call locking, maxSelections bounds, and <SYSTEM_MESSAGE> filtering.
 * Exports/Usage: Executed via `node --test --test-timeout=60000 packages/agent-bridge/tests/a204-agy-acp-compat.test.ts`.
 * Prerequisites: Node >= 22.18.0 (node:test, node:assert/strict) and ../src/harness/*, ../src/gateway/*.
 */
import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import {
  AcpRpcError, AgyAuthError, AgyHarnessAdapter, AgyToolEventNormalizer,
  createDefaultBuiltInArtifact, extractAgyAuthDiagnostics, toAgyAuthError,
  type AcpTransport, type AcpTransportFactory, type NormalizedTurnEvent,
} from '../src/index.ts';
import { ACP_FORM_ELICITATION_METHOD, parseAcpFormElicitation } from '../src/harness/acp-elicitation.ts';
import { AcpPermissionGate, type PermissionTurnEventPayload } from '../src/harness/acp-permission-gate.ts';
import { createStdioAcpTransport } from '../src/harness/acp-stdio-transport.ts';
import { AGY_QUOTA_EXCEEDED_CODE, isAgyQuotaOrRateLimitError, isNonAuthAgyAcpError } from '../src/harness/agy-acp-errors.ts';
import { buildAgyTurnErrorPayload, normalizeAgyPromptError } from '../src/harness/agy-auth-errors.ts';
import { defaultNormalizeToolFrame, toReplayPayload } from '../src/harness/agy-session-helpers.ts';
import { AgySubagentTracker } from '../src/harness/agy-subagent-tracker.ts';
import { AgySystemMessageFilter, stripAgySystemMessages } from '../src/harness/agy-system-message-filter.ts';

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length > 0) {
    const task = cleanups.pop();
    if (task) await task();
  }
});

function createDeferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: Error) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function createScriptedTransport(
  handler: (method: string, params: unknown, emit: (m: string, p: unknown) => void) => Promise<unknown> | unknown,
  options?: { hasPendingServerReplies?: () => boolean; waitForPendingServerReplies?: () => Promise<void> },
) {
  const requests: Array<{ method: string; params: unknown }> = [];
  const listeners = new Set<(method: string, params: unknown) => void>();
  let serverReqHandler: ((method: string, params: unknown) => Promise<unknown>) | undefined;
  const emit = (method: string, params: unknown) => { for (const fn of [...listeners]) fn(method, params); };
  const transport: AcpTransport = {
    request: async <T>(method: string, params?: unknown): Promise<T> => {
      requests.push({ method, params });
      return (await handler(method, params, emit)) as T;
    },
    notify: async () => {},
    onNotification: (fn) => { listeners.add(fn); return () => listeners.delete(fn); },
    onServerRequest: (fn) => { serverReqHandler = fn; },
    ...(options?.hasPendingServerReplies ? { hasPendingServerReplies: options.hasPendingServerReplies } : {}),
    ...(options?.waitForPendingServerReplies ? { waitForPendingServerReplies: options.waitForPendingServerReplies } : {}),
    close: async () => {},
  };
  return {
    factory: (async () => transport) satisfies AcpTransportFactory,
    requests,
    emit,
    invokeServerRequest: (method: string, params: unknown) => serverReqHandler!(method, params),
  };
}

describe('A-204 Item 1: Quota/429 error preservation across ACP, auth, and session handle', () => {
  it('preserves quota/429 semantics across message, peerMessage, data, and status without auth masking', async () => {
    const cases: Array<{ err: unknown; expectedCode: string; matchText: RegExp }> = [
      { err: new AcpRpcError(-32000, 'Quota exceeded: 429'), expectedCode: 'HTTP_429', matchText: /Quota exceeded: 429/i },
      { err: new AcpRpcError(-32000, 'Internal error', { peerMessage: 'provider.quota HTTP 429' }), expectedCode: 'HTTP_429', matchText: /provider\.quota HTTP 429/i },
      { err: Object.assign(new Error('Upstream failed'), { status: 429 }), expectedCode: 'HTTP_429', matchText: /\b429\b/ },
      { err: new AcpRpcError(-32000, 'Authentication required', { peerMessage: 'Quota exceeded: 429' }), expectedCode: 'HTTP_429', matchText: /Quota exceeded: 429/i },
      { err: Object.assign(new Error('RPC failed'), { peerMessage: 'provider.quota' }), expectedCode: AGY_QUOTA_EXCEEDED_CODE, matchText: /provider\.quota/i },
    ];

    for (const { err, expectedCode, matchText } of cases) {
      assert.equal(isAgyQuotaOrRateLimitError(err), true);
      assert.equal(isNonAuthAgyAcpError(err), true);
      assert.equal(extractAgyAuthDiagnostics(err), undefined);
      const authMapped = toAgyAuthError(err) as Error & { code?: string; status?: number };
      assert.equal(authMapped instanceof AgyAuthError, false);
      assert.equal(authMapped.code, expectedCode);
      assert.equal(authMapped.status, 429);
      assert.match(authMapped.message, matchText);

      const normalized = normalizeAgyPromptError(err) as Error & { code?: string; status?: number };
      assert.equal(normalized.code, expectedCode);
      assert.match(normalized.message, matchText);

      const payload = buildAgyTurnErrorPayload('t-q', normalized);
      assert.equal(payload.code, expectedCode);
      assert.equal(payload.reauthRequired, undefined);
      assert.match(payload.message, matchText);
    }

    const mock = createScriptedTransport((method) => {
      if (method === 'initialize') return { protocolVersion: 1 };
      if (method === 'session/new') return { sessionId: 'ext-quota-1' };
      if (method === 'session/prompt') {
        throw new AcpRpcError(-32000, 'Authentication required', { peerMessage: 'Quota exceeded: 429' });
      }
      return {};
    });
    const handle = await new AgyHarnessAdapter({ transportFactory: mock.factory }).openSession({
      artifact: createDefaultBuiltInArtifact({ partnerId: 'default', harness: 'agy' }),
      cwd: process.cwd(),
    });
    cleanups.push(() => handle.close());
    const events: NormalizedTurnEvent[] = [];
    handle.subscribe((e) => events.push(e));
    await assert.rejects(
      () => handle.sendPrompt({ turnId: 't-quota', text: 'hello' }),
      (err: unknown) => err instanceof Error && (err as { code?: string }).code === 'HTTP_429' && /Quota exceeded: 429/.test(err.message),
    );
    const turnErr = events.find((e): e is Extract<NormalizedTurnEvent, { kind: 'turn_error' }> => e.kind === 'turn_error');
    assert.equal(turnErr?.code, 'HTTP_429');
    assert.equal(turnErr?.reauthRequired, undefined);
    assert.match(turnErr?.message ?? '', /Quota exceeded: 429/);
  });
});

describe('A-204 Item 2: ACP permission/elicitation stdin-flush gating', () => {
  it('holds permission/steer gate closed until transport reply write flushes and works with real stdio transport', async () => {
    let flushing = false;
    const flushGate = createDeferred<void>();
    const promptDeferred = createDeferred<Record<string, unknown>>();
    const mock = createScriptedTransport(
      (method) => {
        if (method === 'initialize') return { protocolVersion: 1 };
        if (method === 'session/new') return { sessionId: 'ext-flush-1' };
        if (method === 'session/prompt') return promptDeferred.promise;
        return {};
      },
      {
        hasPendingServerReplies: () => flushing,
        waitForPendingServerReplies: () => flushGate.promise,
      },
    );
    const handle = await new AgyHarnessAdapter({ transportFactory: mock.factory }).openSession({
      artifact: createDefaultBuiltInArtifact({ partnerId: 'default', harness: 'agy' }),
      cwd: process.cwd(),
      permissionPolicy: 'ask',
    });
    cleanups.push(() => handle.close());
    const events: NormalizedTurnEvent[] = [];
    handle.subscribe((e) => events.push(e));

    const turnP = handle.sendPrompt({ turnId: 't-flush', text: 'go' });
    const reqP = mock.invokeServerRequest('session/request_permission', {
      toolCall: { title: 'run_command' },
      options: [{ optionId: 'allow_once', name: 'Allow', kind: 'allow_once' }],
    });
    const permEv = events.find((e): e is Extract<NormalizedTurnEvent, { kind: 'permission_requested' }> => e.kind === 'permission_requested');
    assert.ok(permEv);

    flushing = true;
    const respondP = handle.respondPermission({ requestId: permEv.requestId, optionId: 'allow_once' });
    assert.deepEqual(await reqP, { outcome: { outcome: 'selected', optionId: 'allow_once' } });
    // Still flushing stdin reply -> steer must queue instead of racing ahead!
    assert.deepEqual(await handle.steer({ text: 'too early' }), { outcome: 'fallback_queued', reason: 'INPUT_BOUNDARY_BUSY' });

    flushing = false;
    flushGate.resolve();
    await respondP;
    assert.deepEqual(await handle.steer({ text: 'after flush' }), { outcome: 'injected' });
    mock.emit('session/update', { sessionId: 'ext-flush-1', update: { sessionUpdate: 'agent_message_chunk', text: 'Done' } });
    promptDeferred.resolve({ stopReason: 'end_turn' });
    await turnP;

    // Real stdio transport smoke test for server reply flush tracking
    const script = `
      const rl = require('node:readline').createInterface({ input: process.stdin });
      rl.on('line', (line) => {
        const msg = JSON.parse(line);
        if (msg.method === 'initialize') {
          process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } }) + '\\n');
          process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: 99, method: 'session/request_permission', params: { toolCall: { title: 'Read' }, options: [{ optionId: 'allow_once', name: 'Allow', kind: 'allow_once' }] } }) + '\\n');
        } else if (msg.id === 99) {
          process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'reply_ack', params: msg.result }) + '\\n');
        }
      });
    `;
    const stdio = await createStdioAcpTransport({ command: process.execPath, args: ['-e', script], cwd: process.cwd() });
    cleanups.push(() => stdio.close());
    const acked = createDeferred<unknown>();
    stdio.onNotification((m, p) => { if (m === 'reply_ack') acked.resolve(p); });
    const gate = new AcpPermissionGate({
      policy: 'ask',
      emitEvent: () => {},
      hasPendingTransportReplies: () => stdio.hasPendingServerReplies?.() ?? false,
      waitForTransportReplies: () => stdio.waitForPendingServerReplies?.() ?? Promise.resolve(),
    });
    let reqId = '';
    const gateEvents: PermissionTurnEventPayload[] = [];
    const gateWithEv = new AcpPermissionGate({
      policy: 'ask',
      emitEvent: (ev) => { gateEvents.push(ev); if (ev.kind === 'permission_requested') reqId = ev.requestId; },
      hasPendingTransportReplies: () => stdio.hasPendingServerReplies?.() ?? false,
      waitForTransportReplies: () => stdio.waitForPendingServerReplies?.() ?? Promise.resolve(),
    });
    void gate;
    stdio.onServerRequest((m, p) => gateWithEv.handleServerRequest(m, p));
    await stdio.request('initialize', { protocolVersion: 1 });
    while (!reqId) await new Promise((r) => setTimeout(r, 5));
    await gateWithEv.respondPermission({ requestId: reqId, optionId: 'allow_once' });
    assert.equal(stdio.hasPendingServerReplies?.(), false);
    assert.equal(gateWithEv.hasPending, false);
    assert.deepEqual(await acked.promise, { outcome: { outcome: 'selected', optionId: 'allow_once' } });
  });
});

describe('A-204 Item 3: Permanently ignore late ACP updates for settled tool calls', () => {
  it('locks settled tool calls in AgyToolEventNormalizer and drops late/conflicting updates in AgySubagentTracker', () => {
    const normalizer = new AgyToolEventNormalizer({ allowedServerNames: [], maxCachedCalls: 2 });
    const c1 = normalizer.normalize({ toolCallId: 'tc-1', name: 'read_file', status: 'completed', rawOutput: 'ok' });
    assert.equal(c1.status, 'completed');
    assert.equal(normalizer.normalize({ toolCallId: 'tc-1', status: 'running' }).status, 'completed');
    assert.equal(normalizer.normalize({ toolCallId: 'tc-1', status: 'failed', rawOutput: 'late err' }).status, 'completed');
    assert.equal(normalizer.normalize({ toolCallId: 'tc-1' }).output, 'ok');
    // LRU keeps maxCachedCalls bounded
    normalizer.normalize({ toolCallId: 'tc-2', name: 'read_file', status: 'completed' });
    normalizer.normalize({ toolCallId: 'tc-3', name: 'read_file', status: 'completed' });
    // acp:plan remains updatable
    assert.equal(normalizer.normalize({ toolCallId: 'acp:plan', name: 'plan', status: 'completed' }).status, 'completed');
    assert.equal(normalizer.normalize({ toolCallId: 'acp:plan', status: 'running' }).status, 'running');

    const tracker = new AgySubagentTracker({ maxSettledCalls: 2 });
    const t0 = '2026-12-30T00:00:00.000Z';
    const rootDone = tracker.processNotification({
      raw: { sessionId: 'root-1' },
      update: { sessionUpdate: 'tool_call', toolCallId: 'root_tool_1', name: 'read_file', status: 'completed', rawOutput: 'v1' },
      externalSessionId: 'root-1', allowedServerNames: [], normalizeToolFrame: defaultNormalizeToolFrame, now: t0,
    });
    assert.equal(rootDone?.kind, 'tool_call');
    // Late running/failed update for settled root_tool_1 is permanently ignored
    assert.equal(tracker.processNotification({
      raw: { sessionId: 'root-1' },
      update: { sessionUpdate: 'tool_call_update', toolCallId: 'root_tool_1', status: 'running' },
      externalSessionId: 'root-1', allowedServerNames: [], normalizeToolFrame: defaultNormalizeToolFrame, now: t0,
    }), undefined);

    // Settled subagent + settled child call ignore late updates, while send_message reactivation still works
    tracker.processNotification({
      raw: { sessionId: 'root-1' },
      update: { sessionUpdate: 'tool_call', toolCallId: 'sub_1', name: 'invoke_subagent', status: 'running', rawInput: { Role: 'worker', Prompt: 'hi' } },
      externalSessionId: 'root-1', allowedServerNames: [], normalizeToolFrame: defaultNormalizeToolFrame, now: t0,
    });
    tracker.processNotification({
      raw: { sessionId: 'root-1' },
      update: { sessionUpdate: 'tool_call_update', toolCallId: 'sub_1', status: 'completed', rawOutput: { conversationId: 'child-1', status: 'dispatched' } },
      externalSessionId: 'root-1', allowedServerNames: [], normalizeToolFrame: defaultNormalizeToolFrame, now: t0,
    });
    tracker.processNotification({
      raw: { sessionId: 'child-1' },
      update: { sessionUpdate: 'tool_call', toolCallId: 'child_tc_1', name: 'Read', status: 'completed', rawOutput: 'done' },
      externalSessionId: 'root-1', allowedServerNames: [], normalizeToolFrame: defaultNormalizeToolFrame, now: t0,
    });
    assert.equal(tracker.processNotification({
      raw: { sessionId: 'child-1' },
      update: { sessionUpdate: 'tool_call_update', toolCallId: 'child_tc_1', status: 'running' },
      externalSessionId: 'root-1', allowedServerNames: [], normalizeToolFrame: defaultNormalizeToolFrame, now: t0,
    }), undefined);
    tracker.processNotification({
      raw: { sessionId: 'root-1' },
      update: { sessionUpdate: 'tool_call_update', toolCallId: 'sub_1', status: 'completed', rawOutput: 'Final report' },
      externalSessionId: 'root-1', allowedServerNames: [], normalizeToolFrame: defaultNormalizeToolFrame, now: t0,
    });
    assert.equal(tracker.processNotification({
      raw: { sessionId: 'root-1' },
      update: { sessionUpdate: 'tool_call_update', toolCallId: 'sub_1', status: 'running' },
      externalSessionId: 'root-1', allowedServerNames: [], normalizeToolFrame: defaultNormalizeToolFrame, now: t0,
    }), undefined);
    // send_message reactivates completed subagent
    tracker.processNotification({
      raw: { sessionId: 'root-1' },
      update: { sessionUpdate: 'tool_call', toolCallId: 'sm_re', name: 'send_message', status: 'completed', rawInput: { Recipient: 'child-1', Message: 'round 2' } },
      externalSessionId: 'root-1', allowedServerNames: [], normalizeToolFrame: defaultNormalizeToolFrame, now: t0,
    });
    const round2 = tracker.processNotification({
      raw: { sessionId: 'child-1' },
      update: { sessionUpdate: 'agent_message_chunk', text: 'Round 2 text' },
      externalSessionId: 'root-1', allowedServerNames: [], normalizeToolFrame: defaultNormalizeToolFrame, now: t0,
    });
    assert.equal(round2?.kind, 'tool_call_update');
    assert.equal(round2.call.status, 'running');
  });
});

describe('A-204 Item 4: ACP elicitation maxItems -> maxSelections & bounds validation', () => {
  it('propagates maxItems to maxSelections and declines selections outside bounds', async () => {
    assert.throws(
      () => parseAcpFormElicitation({
        mode: 'form', message: 'Pick',
        requestedSchema: { properties: { q1: { type: 'array', maxItems: 0, items: { enum: ['a', 'b'] } } } },
      }),
      (err: unknown) => err instanceof AcpRpcError && err.code === -32602,
    );
    assert.throws(
      () => parseAcpFormElicitation({
        mode: 'form', message: 'Pick',
        requestedSchema: { properties: { q1: { type: 'array', minItems: 3, maxItems: 2, items: { enum: ['a', 'b', 'c'] } } } },
      }),
      (err: unknown) => err instanceof AcpRpcError && err.code === -32602,
    );

    const parsed = parseAcpFormElicitation({
      mode: 'form', message: 'Choose tags',
      requestedSchema: {
        properties: {
          tags: {
            type: 'array', title: 'Select 1-2 tags', minItems: 1, maxItems: 2,
            items: { anyOf: [{ const: 'ts', title: 'TypeScript' }, { const: 'py', title: 'Python' }, { const: 'go', title: 'Go' }] },
          },
        },
        required: ['tags'],
      },
    });
    assert.equal(parsed.questions[0]?.multiSelect, true);
    assert.equal(parsed.questions[0]?.maxSelections, 2);
    assert.deepEqual(parsed.encodeReply({ requestId: 'r1', optionId: 'allow', answers: { tags: 'TypeScript, Go' } }), {
      action: 'accept', content: { tags: ['ts', 'go'] },
    });
    assert.deepEqual(parsed.encodeReply({ requestId: 'r2', optionId: 'allow', answers: { tags: 'TypeScript, Python, Go' } }), {
      action: 'decline',
    });

    const events: PermissionTurnEventPayload[] = [];
    const gate = new AcpPermissionGate({ policy: 'ask', emitEvent: (ev) => events.push(ev) });
    const p = gate.handleServerRequest(ACP_FORM_ELICITATION_METHOD, {
      mode: 'form', message: 'Choose',
      requestedSchema: { properties: { q1: { type: 'array', title: 'Pick max 1', maxItems: 1, items: { enum: ['A', 'B'] } } } },
    });
    const reqEv = events[0];
    assert.ok(reqEv && reqEv.kind === 'permission_requested');
    assert.equal(reqEv.questions?.[0]?.maxSelections, 1);
    gate.respondPermission({ requestId: reqEv.requestId, optionId: 'allow', answers: { q1: 'A, B' } });
    assert.deepEqual(await p, { action: 'decline' });
  });
});

describe('A-204 Item 5: Filter leaked <SYSTEM_MESSAGE> blocks across chunk boundaries', () => {
  it('strips <SYSTEM_MESSAGE> across split chunks while preserving normal prose and trailing <', () => {
    assert.equal(stripAgySystemMessages('<SYSTEM_MESSAGE>\n[Message] done\n</SYSTEM_MESSAGE>\n\nHello'), 'Hello');
    assert.equal(stripAgySystemMessages('Check 1 < 2 and <SYSTEM_INFO>ok</SYSTEM_INFO> and <div>hi</div>'), 'Check 1 < 2 and <SYSTEM_INFO>ok</SYSTEM_INFO> and <div>hi</div>');
    assert.equal(toReplayPayload({ sessionUpdate: 'agent_message_chunk', text: '<SYSTEM_MESSAGE>leak</SYSTEM_MESSAGE>' }, [], defaultNormalizeToolFrame), undefined);
    assert.deepEqual(toReplayPayload({ sessionUpdate: 'agent_thought_chunk', text: '<SYSTEM_MESSAGE>kept in thought</SYSTEM_MESSAGE>' }, [], defaultNormalizeToolFrame), {
      kind: 'thinking_delta', delta: '<SYSTEM_MESSAGE>kept in thought</SYSTEM_MESSAGE>',
    });

    const filter = new AgySystemMessageFilter();
    const out = [
      filter.push('Start\n'),
      filter.push('<SYS'),
      filter.push('TEM_MESSAGE>\nbg task done\n</SYS'),
      filter.push('TEM_MESSAGE>\n\nFinish <'),
      filter.push(' 10 and x <'),
      filter.flush(),
    ].join('');
    assert.equal(out, 'Start\nFinish < 10 and x <');
  });

  it('prevents leaked <SYSTEM_MESSAGE> in AgySessionHandle from polluting text_delta or satisfying silent-stop guard', async () => {
    let promptNum = 0;
    const mock = createScriptedTransport((method, _params, emit) => {
      if (method === 'initialize') return { protocolVersion: 1 };
      if (method === 'session/new') return { sessionId: 'ext-sysmsg-1' };
      if (method === 'session/prompt') {
        promptNum += 1;
        if (promptNum === 1) {
          emit('session/update', { sessionId: 'ext-sysmsg-1', update: { sessionUpdate: 'agent_message_chunk', text: '<SYSTEM_' } });
          emit('session/update', { sessionId: 'ext-sysmsg-1', update: { sessionUpdate: 'agent_message_chunk', text: 'MESSAGE>internal wakeup</SYSTEM_MESSAGE>\n' } });
          return { stopReason: 'end_turn' };
        }
        emit('session/update', { sessionId: 'ext-sysmsg-1', update: { sessionUpdate: 'agent_message_chunk', text: 'Real final answer.' } });
        return { stopReason: 'end_turn' };
      }
      return {};
    });
    const handle = await new AgyHarnessAdapter({ transportFactory: mock.factory }).openSession({
      artifact: createDefaultBuiltInArtifact({ partnerId: 'default', harness: 'agy' }),
      cwd: process.cwd(),
    });
    cleanups.push(() => handle.close());
    const events: NormalizedTurnEvent[] = [];
    handle.subscribe((e) => events.push(e));
    await handle.sendPrompt({ turnId: 't-sysmsg', text: 'hi' });
    const text = events.filter((e): e is Extract<NormalizedTurnEvent, { kind: 'text_delta' }> => e.kind === 'text_delta').map((e) => e.delta).join('');
    assert.equal(promptNum, 2);
    assert.equal(text, 'Real final answer.');
  });
});
