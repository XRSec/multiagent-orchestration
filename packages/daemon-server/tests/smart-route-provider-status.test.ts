/**
 * Purpose: Regression tests for Smart Route error precedence, anchored vs incidental status codes, AGY 404 vs transient, and route selection.
 * Context: Verifies explicit 400/request rejections do not trigger failover on loose tokens while preserving model-unavailable and transient failover.
 * Exports/Usage: Executed via `node --test --test-timeout=60000 packages/daemon-server/tests/smart-route-provider-status.test.ts`.
 * Prerequisites: Node >= 22.18.0 (node:test, node:assert/strict), @multiagent/agent-bridge, ../src/engines/*, and ../src/contracts-settings.ts.
 */
import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import {
  AcpRpcError,
  AgyHarnessAdapter,
  ClaudeCodeHarnessAdapter,
  buildAgyTurnErrorPayload,
  createDefaultBuiltInArtifact,
  type AcpTransport,
  type ClaudeStreamTransport,
  type NormalizedTurnEvent,
} from '@multiagent/agent-bridge';
import type { SmartRouteRecord } from '../src/contracts-settings.ts';
import { findNextRouteFailoverTarget } from '../src/engines/model-harness-router.ts';
import {
  buildSmartRouteSourceKey,
  isRecoverableRoutingError,
  resolveSmartRouteTarget,
} from '../src/engines/smart-route-resolver.ts';

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
});

function makeTestRoutes(): SmartRouteRecord[] {
  return [
    {
      id: 'dual-route',
      name: 'Dual Route',
      strategy: 'ordered',
      updatedAt: '2026-12-19T00:00:00.000Z',
      sources: [
        { engine: 'claude-code', providerId: 'relay-a', providerName: 'Relay A', modelId: 'claude-sonnet-4-6' },
        { engine: 'agy', modelId: 'gemini-2.5-pro', tier: 'primary' },
        { engine: 'claude-code', providerId: 'relay-b', providerName: 'Relay B', modelId: 'claude-opus-4-6' },
      ],
    },
    {
      id: 'auto-route',
      name: 'Auto Route',
      strategy: 'auto',
      priorityPreset: 'balanced',
      updatedAt: '2026-12-19T00:00:00.000Z',
      sources: [
        { engine: 'agy', modelId: 'gemini-2.5-pro', tier: 'primary', weight: 80 },
        { engine: 'claude-code', providerId: 'relay-a', modelId: 'claude-sonnet-4-6', tier: 'secondary', weight: 60 },
      ],
    },
  ];
}

async function emitClaudeTurnError(frame: Record<string, unknown>): Promise<{ code: string; message: string }> {
  const handlers = new Set<(f: Record<string, unknown>) => void>();
  const transport: ClaudeStreamTransport = {
    async send() {},
    onFrame(h) {
      handlers.add(h);
      return () => handlers.delete(h);
    },
    onClose() {
      return () => {};
    },
    async close() {},
  };
  const adapter = new ClaudeCodeHarnessAdapter({ transportFactory: async () => transport });
  const artifact = createDefaultBuiltInArtifact({ partnerId: 'sr-claude', harness: 'claude-code' });
  const handle = await adapter.openSession({
    sessionId: 'sr-cc-1',
    artifact,
    cwd: process.cwd(),
    permissionPolicy: 'auto-allow',
  });
  cleanups.push(() => handle.close());
  const events: NormalizedTurnEvent[] = [];
  handle.subscribe((ev) => events.push(ev));
  const pending = handle.sendPrompt({ turnId: 'turn-cc', text: 'test' });
  for (const h of [...handlers]) h(frame);
  await assert.rejects(() => pending);
  const errEv = events.find((e): e is Extract<NormalizedTurnEvent, { kind: 'turn_error' }> => e.kind === 'turn_error');
  assert.ok(errEv);
  return { code: errEv.code, message: errEv.message };
}

async function runAgyTurnWithPromptError(errFactory: () => unknown): Promise<{
  promptCalls: number;
  turnError: Extract<NormalizedTurnEvent, { kind: 'turn_error' }>;
}> {
  let promptCalls = 0;
  const transport: AcpTransport = {
    async request<T>(method: string): Promise<T> {
      if (method === 'initialize') return { agentCapabilities: {} } as T;
      if (method === 'session/new') return { sessionId: 'ext-agy-1' } as T;
      if (method === 'session/prompt') {
        promptCalls += 1;
        throw errFactory();
      }
      return {} as T;
    },
    async notify() {},
    onNotification() {
      return () => {};
    },
    onServerRequest() {},
    async close() {},
  };
  const adapter = new AgyHarnessAdapter({
    transportFactory: async () => transport,
  });
  const artifact = createDefaultBuiltInArtifact({ partnerId: 'sr-agy', harness: 'agy' });
  const handle = await adapter.openSession({
    sessionId: 'sr-agy-1',
    artifact,
    cwd: process.cwd(),
    permissionPolicy: 'auto-allow',
  });
  cleanups.push(() => handle.close());
  const events: NormalizedTurnEvent[] = [];
  handle.subscribe((ev) => events.push(ev));
  await assert.rejects(() => handle.sendPrompt({ turnId: 'turn-agy', text: 'test' }));
  const turnError = events.find((e): e is Extract<NormalizedTurnEvent, { kind: 'turn_error' }> => e.kind === 'turn_error');
  assert.ok(turnError);
  return { promptCalls, turnError };
}

describe('Smart Route provider status precedence & route selection', () => {
  it('blocks route failover on explicit API Error 400 containing loose timeout/capacity/unavailable tokens', () => {
    const routes = makeTestRoutes();
    const initial = resolveSmartRouteTarget('route:dual-route', routes);
    assert.ok(initial);
    assert.equal(initial.sourceKey, buildSmartRouteSourceKey(routes[0].sources[0]));

    const nonRecoverableCases: ReadonlyArray<readonly [string | null, string]> = [
      [
        'error_during_execution',
        'API Error: 400 {"type":"error","error":{"type":"invalid_request_error","message":"timeout must be <= 60s"}}',
      ],
      [
        'error_during_execution',
        'API Error: 400 {"type":"error","error":{"type":"invalid_request_error","message":"capacity must be >= 1"}}',
      ],
      ['error_during_execution', 'API Error: 400 Bad Request: tool unavailable for this request'],
      ['HTTP_400', 'Request failed due to timeout and capacity limit in input schema'],
      ['error_during_execution', 'HTTP 422 Unprocessable Entity: quota parameter must be positive'],
      ['invalid_request_error', 'Billing metadata field malformed in request'],
    ];

    for (const [code, message] of nonRecoverableCases) {
      assert.equal(isRecoverableRoutingError(code, message), false, `Expected non-recoverable for ${code}: ${message}`);
      const next = findNextRouteFailoverTarget(
        { routeModelId: 'route:dual-route', visitedKeys: new Set(), currentSourceKey: initial.sourceKey },
        routes,
        { code: code ?? 'TURN_ERROR', message },
      );
      assert.equal(next, null, `Expected NO route failover for ${code}: ${message}`);
    }
  });

  it('blocks failover when Claude structured status 400 is paired with loose tokens in result/error', async () => {
    const routes = makeTestRoutes();
    const extracted = await emitClaudeTurnError({
      type: 'result',
      subtype: 'error_during_execution',
      is_error: true,
      status: 400,
      error: {
        type: 'invalid_request_error',
        message: 'timeout and capacity settings rejected; Authorization: Bearer sk-ant-secret123',
      },
    });
    assert.equal(extracted.message.includes('sk-ant-secret123'), false);
    assert.equal(isRecoverableRoutingError(extracted.code, extracted.message), false);

    const k0 = buildSmartRouteSourceKey(routes[0].sources[0]);
    const failover = findNextRouteFailoverTarget(
      { routeModelId: 'route:dual-route', visitedKeys: new Set(), currentSourceKey: k0 },
      routes,
      extracted,
    );
    assert.equal(failover, null);
  });

  it('preserves established model-unavailable failover even when reported under 400/404', () => {
    const routes = makeTestRoutes();
    const k0 = buildSmartRouteSourceKey(routes[0].sources[0]);

    const modelUnavailableCases: ReadonlyArray<readonly [string | null, string]> = [
      [
        'error_during_execution',
        'API Error: 400 {"type":"error","error":{"type":"invalid_request_error","message":"model_not_found: claude-sonnet-4-6"}}',
      ],
      ['404', 'API Error: 404 {"error":{"type":"not_found_error","message":"model: claude-opus-4-6 not found"}}'],
      ['HTTP_400', 'Unknown model key: gemini-2.5-pro'],
      ['error_during_execution', 'HTTP 400: unsupported model claude-sonnet-4-6 on relay-a'],
      [null, 'model claude-sonnet-4-6 is unavailable on this provider'],
    ];

    for (const [code, message] of modelUnavailableCases) {
      assert.equal(isRecoverableRoutingError(code, message), true, `Expected recoverable model-unavailable for ${code}: ${message}`);
      const next = findNextRouteFailoverTarget(
        { routeModelId: 'route:dual-route', visitedKeys: new Set(), currentSourceKey: k0 },
        routes,
        { code: code ?? 'TURN_ERROR', message },
      );
      assert.ok(next, `Expected failover for ${message}`);
      assert.equal(next.nextTarget.engine, 'agy');
      assert.equal(next.nextTarget.modelId, 'gemini-2.5-pro');
    }

    assert.equal(
      isRecoverableRoutingError(
        'error_during_execution',
        'API Error: 400 {"type":"error","error":{"type":"invalid_request_error","message":"The model claude-sonnet-4-6 does not support thinking"}}',
      ),
      false,
    );
  });

  it('distinguishes anchored HTTP status numbers from incidental numbers', () => {
    assert.equal(isRecoverableRoutingError('TURN_ERROR', 'Processed 503 items on line 429'), false);
    assert.equal(isRecoverableRoutingError('TURN_ERROR', 'Port 500 refused connection'), false);
    assert.equal(isRecoverableRoutingError('TURN_ERROR', '500 items failed schema check'), false);
    assert.equal(
      isRecoverableRoutingError('error_during_execution', 'API Error: 400 {"error":{"message":"messages.429: invalid block"}}'),
      false,
    );
    assert.equal(
      isRecoverableRoutingError('error_during_execution', 'API Error: 400 request id 503 exceeded limit'),
      false,
    );

    assert.equal(isRecoverableRoutingError('error_during_execution', 'HTTP 429 Too Many Requests'), true);
    assert.equal(isRecoverableRoutingError('error_during_execution', 'API Error: 503 Service Unavailable'), true);
    assert.equal(isRecoverableRoutingError(null, 'Bad Gateway 502'), true);
    assert.equal(isRecoverableRoutingError(null, 'HTTP 503 Service Unavailable (request 400)'), true);
    assert.equal(isRecoverableRoutingError(null, '429 Too Many Requests: retry after 400ms'), true);
  });

  it('fails over on 429/503 and real timeouts, but never on context_length', async () => {
    const routes = makeTestRoutes();
    const k0 = buildSmartRouteSourceKey(routes[0].sources[0]);
    const k1 = buildSmartRouteSourceKey(routes[0].sources[1]);

    const claude429Redacted = await emitClaudeTurnError({
      type: 'result',
      subtype: 'error_during_execution',
      is_error: true,
      status: 429,
      result: 'Rate limit reached with Authorization: Bearer sk-ant-secret999',
    });
    assert.equal(claude429Redacted.message.includes('sk-ant-secret999'), false);
    assert.match(claude429Redacted.message, /Bearer \[REDACTED\]/);
    const hop429SkipAgy = findNextRouteFailoverTarget(
      { routeModelId: 'route:dual-route', visitedKeys: new Set(), currentSourceKey: k0 },
      routes,
      claude429Redacted,
      (src) => src.engine !== 'agy',
    );
    assert.ok(hop429SkipAgy);
    assert.equal(hop429SkipAgy.nextTarget.providerId, 'relay-b');

    const claude503 = await emitClaudeTurnError({
      type: 'result',
      subtype: 'error_during_execution',
      is_error: true,
      status: 503,
      result: 'Upstream temporarily down',
    });
    const hop1 = findNextRouteFailoverTarget(
      { routeModelId: 'route:dual-route', visitedKeys: new Set(), currentSourceKey: k0 },
      routes,
      claude503,
    );
    assert.ok(hop1);
    assert.equal(hop1.nextTarget.sourceKey, k1);

    const realTimeout = { code: 'TURN_STALL_TIMEOUT', message: 'Turn stalled with no provider activity for 30m' };
    assert.equal(isRecoverableRoutingError(realTimeout.code, realTimeout.message), true);
    const hop2 = findNextRouteFailoverTarget(
      { routeModelId: 'route:dual-route', visitedKeys: hop1.nextVisited, currentSourceKey: k1 },
      routes,
      realTimeout,
    );
    assert.ok(hop2);
    assert.equal(hop2.nextTarget.providerId, 'relay-b');

    assert.equal(isRecoverableRoutingError('ETIMEDOUT', 'connect ETIMEDOUT 10.0.0.1:443'), true);
    assert.equal(isRecoverableRoutingError('context_length', 'Prompt exceeded context_length'), false);
    assert.equal(isRecoverableRoutingError('429', 'Prompt exceeded context_length'), false);
    assert.equal(isRecoverableRoutingError('error_during_execution', 'API Error: 400 context_length_exceeded'), false);
    assert.equal(
      findNextRouteFailoverTarget(
        { routeModelId: 'route:dual-route', visitedKeys: new Set(), currentSourceKey: k0 },
        routes,
        { code: '429', message: 'context_length limit reached' },
      ),
      null,
    );
  });

  it('distinguishes AGY terminal 404 from AGY transient errors in actual auto & ordered route selection', async () => {
    const routes = makeTestRoutes();
    const autoInitial = resolveSmartRouteTarget('route:auto-route', routes);
    assert.ok(autoInitial);
    assert.equal(autoInitial.engine, 'agy');

    const terminalRes = await runAgyTurnWithPromptError(
      () => new AcpRpcError(-32000, 'HTTP 404: session not found during timeout'),
    );
    assert.equal(terminalRes.promptCalls, 1, 'Terminal AGY 404 must fail fast without ACP prompt retries');
    assert.equal(terminalRes.turnError.code, 'AGY_SESSION_NOT_FOUND');
    assert.equal(isRecoverableRoutingError(terminalRes.turnError.code, terminalRes.turnError.message), false);
    assert.equal(
      findNextRouteFailoverTarget(
        { routeModelId: 'route:auto-route', visitedKeys: new Set(), currentSourceKey: autoInitial.sourceKey },
        routes,
        { code: terminalRes.turnError.code, message: terminalRes.turnError.message },
      ),
      null,
    );

    const transientRes = await runAgyTurnWithPromptError(
      () => new AcpRpcError(-32000, 'Authentication required with ya29.secret-agy-token'),
    );
    assert.equal(transientRes.promptCalls, 3, 'Transient AGY race should exhaust bounded ACP retries before failing over');
    assert.equal(transientRes.turnError.message.includes('ya29.secret-agy-token'), false);
    assert.equal(isRecoverableRoutingError(transientRes.turnError.code, transientRes.turnError.message), true);
    const autoFailover = findNextRouteFailoverTarget(
      { routeModelId: 'route:auto-route', visitedKeys: new Set(), currentSourceKey: autoInitial.sourceKey },
      routes,
      { code: transientRes.turnError.code, message: transientRes.turnError.message },
    );
    assert.ok(autoFailover);
    assert.equal(autoFailover.nextTarget.engine, 'claude-code');
    assert.equal(autoFailover.nextTarget.providerId, 'relay-a');

    const payload503 = buildAgyTurnErrorPayload('turn-503', Object.assign(new Error('503 Service Unavailable'), { status: 503 }));
    assert.equal(isRecoverableRoutingError(payload503.code, payload503.message), true);
  });
});
