/**
 * Purpose: Unit and integration tests for Track T181 Lane A: ACP elicitation/create, interaction_* guard, and AGY host-layer bypass.
 * Context: Verifies initialize capabilities, host-layer bypass spawn args, form parsing/encoding, interaction_* mapping, and in-place turn continuation.
 * Exports/Usage: Executed via `node --test packages/agent-bridge/tests/t181-acp-elicitation-and-host-bypass.test.ts`.
 * Prerequisites: Node >= 22.18.0 and ../src/harness/*, ../src/daemon/session-supervisor.ts.
 */
import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import type {
  CompiledPartnerArtifact,
  McpLifecycleManager,
  NormalizedTurnEvent,
  OpenPartnerSessionRequest,
  PartnerRuntimeSnapshot,
  PreparedMcpGatewaySession,
} from '../src/contracts.ts';
import { SessionEventReplayLog } from '../src/daemon/session-supervisor.ts';
import {
  ACP_FORM_ELICITATION_METHOD,
  parseAcpFormElicitation,
} from '../src/harness/acp-elicitation.ts';
import {
  AcpPermissionGate,
  type PermissionTurnEventPayload,
} from '../src/harness/acp-permission-gate.ts';
import {
  AcpRpcError,
  buildAgyAcpSpawnArgs,
  type AcpTransport,
  type AcpTransportFactory,
} from '../src/harness/acp-stdio-transport.ts';
import { AgyHarnessAdapter } from '../src/harness/agy-adapter.ts';
import { AgySessionHandle } from '../src/harness/agy-session-handle.ts';
import {
  buildAgySpawnSpec,
  defaultNormalizeToolFrame,
  resolveAgyPermissionPolicy,
} from '../src/harness/agy-session-helpers.ts';

function makeSnapshot(partnerId = 'lead-code'): PartnerRuntimeSnapshot {
  return {
    partnerId,
    harness: 'agy',
    soulSha256: 'soul-sha',
    allowedNativeTools: ['run_command', 'read_file'],
    resolvedSkills: [],
    resolvedMcpServers: [],
    runtimeEpochSha256: 'epoch-sha',
    createdAt: '2026-12-16T00:00:00.000Z',
  };
}

function makeArtifact(
  partnerId = 'lead-code',
  defaultPermissionMode?: OpenPartnerSessionRequest['permissionMode'],
): CompiledPartnerArtifact {
  return {
    partnerId,
    harness: 'agy',
    ...(defaultPermissionMode
      ? {
          manifest: {
            id: partnerId,
            name: partnerId,
            description: 'test',
            modelTier: 'flash',
            defaultPermissionMode,
            mainAgent: true,
            subagent: true,
            inheritCustomizations: false,
            nativeTools: ['run_command'],
            skillMode: 'allowlist',
            skills: [],
            mcpMode: 'allowlist',
            mcpServers: [],
          },
        }
      : {}),
    compiledFilePath: '/tmp/partner.md',
    compiledSkillsDir: '/tmp/skills',
    subagentSpec: {
      typeName: partnerId,
      description: 'test',
      systemPrompt: 'test',
      model: 'flash',
      enableWriteTools: true,
      enableMcpTools: false,
    },
    snapshot: makeSnapshot(partnerId),
  };
}

function makePreparedMcp(partnerId = 'lead-code'): PreparedMcpGatewaySession {
  return {
    partnerId,
    activeBindings: [],
    blockedServers: [],
    async dispose() {},
  };
}

function createMockTransport() {
  const requests: Array<{ method: string; params: unknown }> = [];
  const notifications = new Set<(method: string, params: unknown) => void>();
  let serverRequestHandler: ((method: string, params: unknown) => Promise<unknown>) | undefined;
  const promptResolvers: Array<{
    resolve: (value: Record<string, unknown>) => void;
    reject: (err: Error) => void;
  }> = [];

  const transport: AcpTransport = {
    pid: 9001,
    async request<T>(method: string, params?: unknown): Promise<T> {
      requests.push({ method, params });
      if (method === 'initialize') {
        return { protocolVersion: 1, agentCapabilities: {} } as T;
      }
      if (method === 'session/new') {
        return { sessionId: 'ext-t181-1' } as T;
      }
      if (method === 'session/prompt') {
        return new Promise<T>((resolve, reject) => {
          promptResolvers.push({ resolve: (v) => resolve(v as T), reject });
        });
      }
      return {} as T;
    },
    async notify(): Promise<void> {},
    onNotification(handler) {
      notifications.add(handler);
      return () => notifications.delete(handler);
    },
    onServerRequest(handler) {
      serverRequestHandler = handler;
    },
    async close() {},
  };

  return {
    transport,
    requests,
    promptResolvers,
    emitUpdate(sessionId: string, update: Record<string, unknown>) {
      for (const h of [...notifications]) h('session/update', { sessionId, update });
    },
    invokeServerRequest(method: string, params: unknown) {
      assert.ok(serverRequestHandler, 'serverRequestHandler must be registered');
      return serverRequestHandler(method, params);
    },
  };
}

const cleanupQueue: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanupQueue.length > 0) {
    const fn = cleanupQueue.pop();
    if (fn) await fn();
  }
});

describe('T181-1: AGY initialize elicitation capability & host-layer bypass', () => {
  it('declares clientCapabilities.elicitation.form: {} in ACP initialize', async () => {
    const mock = createMockTransport();
    const factory: AcpTransportFactory = async () => mock.transport;
    const mcpLifecycleManager: McpLifecycleManager = {
      preparePartnerSession: async () => makePreparedMcp(),
    };
    const adapter = new AgyHarnessAdapter({ transportFactory: factory, mcpLifecycleManager });
    const handle = await adapter.openSession({
      artifact: makeArtifact('lead-code', 'bypass'),
      cwd: '/tmp/ws',
    });
    cleanupQueue.push(() => handle.close());

    const initReq = mock.requests.find((r) => r.method === 'initialize');
    assert.ok(initReq, 'Expected initialize RPC request');
    assert.deepEqual(initReq.params, {
      protocolVersion: 1,
      clientCapabilities: {
        fs: { readTextFile: true, writeTextFile: true },
        terminal: true,
        elicitation: { form: {} },
      },
    });
  });

  it('omits --dangerously-skip-permissions under bypass while resolving auto-allow policy', () => {
    const args = buildAgyAcpSpawnArgs('lead-code', { permissionMode: 'bypass' });
    assert.equal(args.includes('--dangerously-skip-permissions'), false);

    const request: OpenPartnerSessionRequest = {
      artifact: makeArtifact('lead-code', 'default'),
      cwd: '/tmp/ws',
      permissionMode: 'bypass',
    };
    const spec = buildAgySpawnSpec(request, {});
    assert.equal(spec.args.includes('--dangerously-skip-permissions'), false);
    assert.equal(resolveAgyPermissionPolicy(request), 'auto-allow');

    assert.throws(
      () => buildAgyAcpSpawnArgs('lead-code', { extraArgs: ['--dangerously-skip-permissions'] }),
      /Forbidden AGY ACP flag/,
    );
  });
});

describe('T181-2: ACP elicitation/create parser, gate guard & multi-field encoding', () => {
  it('strips Antigravity boilerplate when fields have own text, rejects invalid forms, and handles other choice sentinel', () => {
    assert.throws(
      () => parseAcpFormElicitation({ mode: 'url', message: 'hi', requestedSchema: { properties: {} } }),
      (err: unknown) => err instanceof AcpRpcError && err.code === -32602,
    );

    const parsed = parseAcpFormElicitation({
      mode: 'form',
      message: 'The agent has 2 questions.',
      requestedSchema: {
        properties: {
          db: {
            type: 'string',
            title: 'Database engine',
            oneOf: [
              { const: 'pg', title: 'PostgreSQL' },
              { const: 'other', title: 'Other' },
            ],
          },
          db_other: { type: 'string', title: 'Specify DB' },
          bare: { type: 'string' },
        },
        required: ['db'],
      },
    });

    assert.equal(parsed.summary, 'Database engine');
    assert.equal(parsed.questions.length, 2);
    assert.equal(parsed.questions[0]?.question, 'Database engine');
    assert.deepEqual(parsed.questions[0]?.options, [{ label: 'PostgreSQL' }]);
    assert.equal(parsed.questions[1]?.question, 'The agent has 2 questions.');

    const accepted = parsed.encodeReply({
      requestId: 'r1',
      optionId: 'allow',
      answers: {
        'Database engine': 'DuckDB',
        'The agent has 2 questions.': 'custom-note',
      },
    });
    assert.deepEqual(accepted, {
      action: 'accept',
      content: {
        db: 'other',
        db_other: 'DuckDB',
        bare: 'custom-note',
      },
    });
  });

  it('auto-allows regular tools in <1ms under auto-allow while parking multi-field elicitation/create', async () => {
    const events: PermissionTurnEventPayload[] = [];
    const gate = new AcpPermissionGate({ policy: 'auto-allow', emitEvent: (ev) => events.push(ev) });

    for (const toolTitle of ['Bash', 'Read']) {
      const started = performance.now();
      const res = await gate.handleServerRequest('session/request_permission', {
        toolCall: { title: toolTitle },
        options: [{ optionId: 'allow_once', name: 'Allow', kind: 'allow_once' }],
      });
      const elapsed = performance.now() - started;
      assert.deepEqual(res, { outcome: { outcome: 'selected', optionId: 'allow_once' } });
      assert.ok(elapsed < 50, `Expected near-instant auto-allow, got ${elapsed}ms`);
    }
    assert.equal(gate.hasPending, false);

    const formParams = {
      mode: 'form',
      message: 'The agent has 5 questions.',
      requestedSchema: {
        properties: {
          framework: {
            type: 'string',
            title: 'Target framework',
            oneOf: [
              { const: 'react', title: 'React', description: 'SPA UI' },
              { const: 'vue', title: 'Vue' },
            ],
            default: 'react',
          },
          framework__other: { type: 'string' },
          modules: {
            type: 'array',
            title: 'Optional modules',
            items: {
              anyOf: [
                { const: 'auth', title: 'Auth' },
                { const: 'metrics', title: 'Metrics' },
              ],
            },
          },
          strictMode: {
            type: 'boolean',
            title: 'Enable strict mode?',
            default: true,
          },
          workers: {
            type: 'integer',
            title: 'Worker count',
          },
          threshold: {
            type: 'number',
            title: 'Confidence threshold',
          },
        },
        required: ['strictMode', 'workers'],
      },
    };

    const formPromise = gate.handleServerRequest(ACP_FORM_ELICITATION_METHOD, formParams);
    assert.equal(gate.hasPending, true);

    const reqEv = events.find((e) => e.kind === 'permission_requested' && e.toolName === 'ask_question');
    assert.ok(reqEv && reqEv.kind === 'permission_requested');
    assert.equal(reqEv.autoResolved, undefined);
    assert.equal(reqEv.questions?.length, 5);
    assert.deepEqual(reqEv.questions?.[0]?.options, [
      { label: 'React (Recommended)', description: 'SPA UI' },
      { label: 'Vue' },
    ]);
    assert.equal(reqEv.questions?.[1]?.multiSelect, true);
    assert.deepEqual(reqEv.questions?.[2]?.options, [
      { label: 'Yes (Recommended)' },
      { label: 'No' },
    ]);

    gate.respondPermission({
      requestId: reqEv.requestId,
      optionId: 'allow',
      answers: {
        'Target framework': 'Svelte',
        'Optional modules': 'Auth, Metrics',
        'Enable strict mode?': 'Yes',
        'Worker count': '4',
        'Confidence threshold': '0.85',
      },
      customText: 'Svelte | 4 | 0.85',
    });

    const rpcReply = await formPromise;
    assert.deepEqual(rpcReply, {
      action: 'accept',
      content: {
        framework__other: 'Svelte',
        modules: ['auth', 'metrics'],
        strictMode: true,
        workers: 4,
        threshold: 0.85,
      },
    });
    assert.equal(gate.hasPending, false);

    // Cancel / skip encodes as { action: 'decline' }
    const skipPromise = gate.handleServerRequest(ACP_FORM_ELICITATION_METHOD, formParams);
    const skipReq = events.filter((e) => e.kind === 'permission_requested').at(-1);
    assert.ok(skipReq && skipReq.kind === 'permission_requested');
    gate.respondPermission({ requestId: skipReq.requestId, cancelled: true });
    assert.deepEqual(await skipPromise, { action: 'decline' });

    // cancelAllPending resolves parked elicitation with { action: 'decline' }
    const closePromise = gate.handleServerRequest(ACP_FORM_ELICITATION_METHOD, formParams);
    gate.cancelAllPending();
    assert.deepEqual(await closePromise, { action: 'decline' });
  });
});

describe('T181-3: interaction_* guard under auto-allow & AgySessionHandle end-to-end continuation', () => {
  it('parks interaction_* even under auto-allow, populates questions, and maps direct optionId and UI answers', async () => {
    const events: PermissionTurnEventPayload[] = [];
    const gate = new AcpPermissionGate({ policy: 'auto-allow', emitEvent: (ev) => events.push(ev) });

    const reqPayload = {
      toolCall: {
        toolCallId: 'interaction_123',
        title: 'Choose deployment target',
      },
      options: [
        { optionId: 'opt_staging', name: 'Staging (Recommended)', kind: 'allow_once' },
        { optionId: 'opt_prod', name: 'Production', kind: 'allow_once' },
      ],
    };

    // 1. UI submits { optionId: 'allow', answers: { 'Choose deployment target': 'Production' } }
    const p1 = gate.handleServerRequest('session/request_permission', reqPayload);
    assert.equal(gate.hasPending, true);
    const ev1 = events.at(-1);
    assert.ok(ev1 && ev1.kind === 'permission_requested');
    assert.equal(ev1.autoResolved, undefined);
    assert.deepEqual(ev1.questions, [
      {
        question: 'Choose deployment target',
        options: [{ label: 'Staging (Recommended)' }, { label: 'Production' }],
      },
    ]);

    gate.respondPermission({
      requestId: ev1.requestId,
      optionId: 'allow',
      answers: { 'Choose deployment target': 'Production' },
    });
    assert.deepEqual(await p1, { outcome: { outcome: 'selected', optionId: 'opt_prod' } });

    // 2. UI submits stripped-(Recommended) label -> maps back to opt_staging
    const p2 = gate.handleServerRequest('session/request_permission', reqPayload);
    const ev2 = events.at(-1);
    assert.ok(ev2 && ev2.kind === 'permission_requested');
    gate.respondPermission({
      requestId: ev2.requestId,
      optionId: 'allow',
      answers: { 'Choose deployment target': 'Staging' },
    });
    assert.deepEqual(await p2, { outcome: { outcome: 'selected', optionId: 'opt_staging' } });

    // 3. Direct optionId selection works
    const p3 = gate.handleServerRequest('session/request_permission', reqPayload);
    const ev3 = events.at(-1);
    assert.ok(ev3 && ev3.kind === 'permission_requested');
    gate.respondPermission({ requestId: ev3.requestId, optionId: 'opt_prod' });
    assert.deepEqual(await p3, { outcome: { outcome: 'selected', optionId: 'opt_prod' } });
  });

  it('keeps active AgySessionHandle turn alive during parked elicitation/create and completes same turn on submit', async () => {
    const mock = createMockTransport();
    const handle = new AgySessionHandle({
      sessionId: 'agy-t181-e2e',
      externalSessionId: 'ext-t181-e2e',
      cwd: '/tmp/ws',
      snapshot: makeSnapshot(),
      transport: mock.transport,
      preparedMcp: makePreparedMcp(),
      replayLog: new SessionEventReplayLog(),
      allowedServerNames: [],
      mcpServers: [],
      normalizeToolFrame: defaultNormalizeToolFrame,
      permissionPolicy: 'auto-allow',
      forkCapabilities: { supportsNativeFork: false, supportsTurnLevelFork: false },
    });
    cleanupQueue.push(() => handle.close());

    const events: NormalizedTurnEvent[] = [];
    handle.subscribe((ev) => events.push(ev));

    let turnSettled = false;
    const turnPromise = handle.sendPrompt({ turnId: 'turn-e2e-1', text: 'Configure deploy' }).then((res) => {
      turnSettled = true;
      return res;
    });

    // Regular Read tool auto-allows immediately without blocking turn
    const readRes = await mock.invokeServerRequest('session/request_permission', {
      toolCall: { title: 'Read' },
      options: [{ optionId: 'allow_once', name: 'Allow', kind: 'allow_once' }],
    });
    assert.deepEqual(readRes, { outcome: { outcome: 'selected', optionId: 'allow_once' } });

    // Elicitation parks during active turn
    const elicitationPromise = mock.invokeServerRequest(ACP_FORM_ELICITATION_METHOD, {
      mode: 'form',
      message: 'The agent has a question.',
      requestedSchema: {
        properties: {
          env: {
            type: 'string',
            title: 'Environment',
            enum: ['dev', 'prod'],
            default: 'dev',
          },
        },
        required: ['env'],
      },
    });

    assert.equal(turnSettled, false);
    assert.equal(handle.getState().state, 'running');
    assert.equal(handle.getState().activeTurnId, 'turn-e2e-1');

    const askReq = events.find((e) => e.kind === 'permission_requested' && e.toolName === 'ask_question');
    assert.ok(askReq && askReq.kind === 'permission_requested');
    assert.equal(askReq.turnId, 'turn-e2e-1');
    assert.equal(askReq.questions?.[0]?.question, 'Environment');

    await handle.respondPermission({
      requestId: askReq.requestId,
      optionId: 'allow',
      answers: { Environment: 'prod' },
    });

    assert.deepEqual(await elicitationPromise, { action: 'accept', content: { env: 'prod' } });
    assert.equal(turnSettled, false);

    mock.emitUpdate('ext-t181-e2e', {
      sessionUpdate: 'agent_message_chunk',
      content: { text: 'Deployed to prod.' },
    });
    mock.promptResolvers[0]?.resolve({ stopReason: 'end_turn' });

    const turnResult = await turnPromise;
    assert.deepEqual(turnResult, { turnId: 'turn-e2e-1' });
    assert.equal(handle.getState().state, 'idle');

    const completed = events.filter((e) => e.kind === 'turn_completed');
    assert.equal(completed.length, 1);
    assert.equal(completed[0]?.turnId, 'turn-e2e-1');
  });
});
