/**
 * Purpose: Track T169 unit and integration tests for AGY/ACP 6-item reliability & parity hardening.
 * Context: Covers cancel-settle tools, EPIPE exit attribution, 12KB MCP pinning/filtering, permission denial diagnostics, block separation/slash guard, missing-node/error.data, and plan/session_info_update.
 * Exports/Usage: Executed via `node --test packages/agent-bridge/tests/t169-agy-acp-hardening.test.ts`.
 * Prerequisites: Node >= 22.18.0 (node:test, node:assert/strict) and @multiagent/agent-bridge modules.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import {
  AcpPermissionGate,
  AcpRpcError,
  AgyAuthError,
  AgyHarnessAdapter,
  createDefaultBuiltInArtifact,
  createStdioAcpTransport,
  dedupeAgyHttpMcpServers,
  extractAgyAuthDiagnostics,
  isTransientAgyAuthRaceError,
  toAgyAuthError,
  type AcpTransport,
  type AcpTransportFactory,
  type CompiledPartnerArtifact,
  type NormalizedTurnEvent,
} from '../src/index.ts';
import {
  AGY_MCP_DECLARATION_BUDGET_BYTES,
  filterMcpServersByCapabilities,
  normalizeAcpPlanUpdate,
  parseAcpMcpCapabilities,
  parseAcpSessionInfoUpdate,
  prioritizeAgyMcpServers,
  toNormalizedPlanTurnEvent,
} from '../src/harness/agy-acp-capabilities.ts';
import {
  AGY_MISSING_NODE_CODE,
  buildAgyTurnErrorPayload,
  isMissingNodeError,
} from '../src/harness/agy-auth-errors.ts';
import {
  buildAcpPromptBlocks,
  defaultNormalizeToolFrame,
  escapeAgyContextSlashCommands,
  toReplayPayload,
} from '../src/harness/agy-session-helpers.ts';
import { AgySessionHandle, isTerminalAgyNotFoundError } from '../src/harness/agy-session-handle.ts';
import { SessionEventReplayLog } from '../src/daemon/session-supervisor.ts';
import type { PermissionTurnEventPayload } from '../src/harness/acp-permission-gate.ts';

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const task = cleanups.pop();
    if (task) await task();
  }
});

function createTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeArtifactWithMcp(servers: Array<{ name: string; url: string }>): CompiledPartnerArtifact {
  const base = createDefaultBuiltInArtifact({ partnerId: 't169-partner', harness: 'agy' });
  return {
    ...base,
    snapshot: {
      ...base.snapshot,
      resolvedMcpServers: servers.map((srv, idx) => ({
        name: srv.name,
        source: 'shared',
        transport: 'http',
        spec: { type: 'http', url: srv.url, warmup: false },
        configSha256: `sha-${idx}`,
      })),
    },
  };
}

function createScriptedFactory(
  handler: (
    method: string,
    params: unknown,
    emit: (method: string, params: unknown) => void,
  ) => Promise<unknown> | unknown,
): {
  factory: AcpTransportFactory;
  requests: Array<{ method: string; params: unknown }>;
  notifications: Array<{ method: string; params: unknown }>;
  emit: (method: string, params: unknown) => void;
} {
  const requests: Array<{ method: string; params: unknown }> = [];
  const notifications: Array<{ method: string; params: unknown }> = [];
  const listeners = new Set<(method: string, params: unknown) => void>();
  const emit = (method: string, params: unknown) => {
    for (const fn of [...listeners]) fn(method, params);
  };
  const factory: AcpTransportFactory = async () =>
    ({
      request: async <T>(method: string, params?: unknown): Promise<T> => {
        requests.push({ method, params });
        return (await handler(method, params, emit)) as T;
      },
      notify: async (method: string, params?: unknown) => {
        notifications.push({ method, params });
      },
      onNotification: (fn) => {
        listeners.add(fn);
        return () => listeners.delete(fn);
      },
      onServerRequest: () => {},
      close: async () => {},
    }) satisfies AcpTransport;
  return { factory, requests, notifications, emit };
}

describe('T169-1: Cancel-settle tools & stdin EPIPE exit attribution', () => {
  it('synthesizes failed tool_call_update events for still-active tools on abort() and leaves finished tools untouched', async () => {
    let resolvePrompt: ((res: Record<string, unknown>) => void) | undefined;
    const mock = createScriptedFactory((method) => {
      if (method === 'initialize') return { protocolVersion: 1 };
      if (method === 'session/new') return { sessionId: 'ext-cancel-1' };
      if (method === 'session/prompt') {
        return new Promise((resolve) => {
          resolvePrompt = resolve as (res: Record<string, unknown>) => void;
        });
      }
      return {};
    });

    const handle = await new AgyHarnessAdapter({ transportFactory: mock.factory }).openSession({
      artifact: createDefaultBuiltInArtifact({ partnerId: 'default', harness: 'agy' }),
      cwd: process.cwd(),
    });
    cleanups.push(() => handle.close());

    const events: NormalizedTurnEvent[] = [];
    handle.subscribe((ev) => events.push(ev));

    const promptPromise = handle.sendPrompt({ turnId: 'turn-abort-1', text: 'Do work' });
    mock.emit('session/update', {
      sessionId: 'ext-cancel-1',
      update: { sessionUpdate: 'tool_call', toolCallId: 'tc-done', name: 'read_file', status: 'completed', rawOutput: 'ok' },
    });
    mock.emit('session/update', {
      sessionId: 'ext-cancel-1',
      update: { sessionUpdate: 'tool_call', toolCallId: 'tc-stuck', name: 'run_command', status: 'running' },
    });

    await handle.abort();
    assert.equal(mock.notifications.some((n) => n.method === 'session/cancel'), true);

    const settledStuck = events.filter(
      (e): e is Extract<NormalizedTurnEvent, { kind: 'tool_call_update' }> =>
        e.kind === 'tool_call_update' && e.call.toolCallId === 'tc-stuck',
    );
    assert.equal(settledStuck.length, 1);
    assert.equal(settledStuck[0]?.call.status, 'failed');
    assert.equal(settledStuck[0]?.call.output, 'Cancelled');
    assert.equal(events.some((e) => e.kind === 'tool_call_update' && e.call.toolCallId === 'tc-done'), false);

    resolvePrompt?.({ stopReason: 'cancelled' });
    await promptPromise;
    assert.equal(handle.getState().state, 'idle');
  });

  it('attributes stdin EPIPE / closed stream failures to child exit code, signal, and stderrTail', async () => {
    const dir = createTempDir('mbot-t169-epipe-');
    const scriptPath = path.join(dir, 'epipe-child.mjs');
    fs.writeFileSync(
      scriptPath,
      [
        'process.stderr.write("fatal-acp-crash\\n");',
        'process.stdin.destroy();',
        'setTimeout(() => process.exit(42), 25);',
      ].join('\n'),
      'utf8',
    );
    const transport = await createStdioAcpTransport({
      command: process.execPath,
      args: [scriptPath],
      cwd: dir,
    });
    cleanups.push(() => transport.close());

    await new Promise((resolve) => setTimeout(resolve, 10));
    await assert.rejects(
      () => transport.request('initialize', { protocolVersion: 1 }),
      (err: Error & { exitCode?: number | null }) => {
        assert.match(err.message, /code=42/);
        assert.match(err.message, /fatal-acp-crash/);
        assert.equal(err.exitCode, 42);
        return true;
      },
    );
  });
});

describe('T169-2: 12KB MCP budget pinning & initialize mcpCapabilities transport filtering', () => {
  it('parses mcpCapabilities, filters unsupported transports, and pins mbot-runtime at index 0', () => {
    assert.equal(AGY_MCP_DECLARATION_BUDGET_BYTES, 12 * 1024);
    assert.equal(parseAcpMcpCapabilities({ protocolVersion: 1 }), undefined);
    assert.deepEqual(
      parseAcpMcpCapabilities({ agentCapabilities: { mcpCapabilities: { http: true, sse: false } } }),
      { http: true, sse: false },
    );
    assert.deepEqual(
      parseAcpMcpCapabilities({ agent_capabilities: { mcp_capabilities: { sse: true } } }),
      { http: false, sse: true },
    );

    const servers = [
      { type: 'http', name: 'context7', url: 'https://ctx7.example/mcp' },
      { type: 'sse', name: 'legacy-sse', url: 'https://sse.example/events' },
      { type: 'stdio', name: 'local-cli', command: 'node' },
      { type: 'http', name: 'mbot-runtime', url: 'http://127.0.0.1:4100/mcp' },
    ] as const;

    const httpOnly = filterMcpServersByCapabilities(servers, { http: true, sse: false });
    assert.deepEqual(
      httpOnly.map((s) => s.name),
      ['context7', 'local-cli', 'mbot-runtime'],
    );
    assert.deepEqual(
      prioritizeAgyMcpServers(httpOnly).map((s) => s.name),
      ['mbot-runtime', 'context7', 'local-cli'],
    );

    const deduped = dedupeAgyHttpMcpServers([
      { type: 'http', name: 'alpha-ext', url: 'https://alpha.example/mcp' },
      { type: 'http', name: 'mbot-runtime', url: 'http://127.0.0.1:4100/mcp' },
      { type: 'stdio', name: 'beta-stdio', command: 'node' },
    ]);
    assert.equal(deduped[0]?.name, 'mbot-runtime');
  });

  it('coordinates initialize mcpCapabilities filtering & mbot-runtime pinning in AgyHarnessAdapter', async () => {
    const bigPayloadUrl = `https://ext.example/mcp?pad=${'x'.repeat(500)}`;
    const mock = createScriptedFactory((method) => {
      if (method === 'initialize') {
        return { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true, sse: false } } };
      }
      if (method === 'session/new') return { sessionId: 'ext-mcp-1' };
      return {};
    });
    const artifact = makeArtifactWithMcp([
      { name: 'ext-one', url: bigPayloadUrl },
      { name: 'ext-two', url: `${bigPayloadUrl}&n=2` },
      { name: 'mbot-runtime', url: 'http://127.0.0.1:4200/mcp' },
    ]);
    const handle = await new AgyHarnessAdapter({ transportFactory: mock.factory }).openSession({
      artifact,
      cwd: process.cwd(),
    });
    cleanups.push(() => handle.close());

    const newParams = mock.requests.find((r) => r.method === 'session/new')?.params as { mcpServers: Array<{ name: string }> };
    assert.deepEqual(
      newParams.mcpServers.map((s) => s.name),
      ['mbot-runtime', 'ext-one', 'ext-two'],
    );

    // When http capability is explicitly false, http servers are filtered out
    const noHttpMock = createScriptedFactory((method) => {
      if (method === 'initialize') return { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: false } } };
      if (method === 'session/new') return { sessionId: 'ext-no-http' };
      return {};
    });
    const noHttpHandle = await new AgyHarnessAdapter({ transportFactory: noHttpMock.factory }).openSession({
      artifact,
      cwd: process.cwd(),
    });
    cleanups.push(() => noHttpHandle.close());
    const noHttpParams = noHttpMock.requests.find((r) => r.method === 'session/new')?.params as { mcpServers: unknown[] };
    assert.equal(noHttpParams.mcpServers.length, 0);
  });
});

describe('T169-3: Structured permission denial diagnostics & globally unique requestId protection', () => {
  it('prevents requestId collisions across concurrent gates and emits structured denial/cancel diagnostics', async () => {
    const eventsA: PermissionTurnEventPayload[] = [];
    const eventsB: PermissionTurnEventPayload[] = [];
    const collidingGenerator = () => 'dup-req-id';
    const gateA = new AcpPermissionGate({
      policy: 'ask',
      emitEvent: (ev) => eventsA.push(ev),
      generateRequestId: collidingGenerator,
    });
    const gateB = new AcpPermissionGate({
      policy: 'ask',
      emitEvent: (ev) => eventsB.push(ev),
      generateRequestId: collidingGenerator,
    });

    const p1 = gateA.handleServerRequest('session/request_permission', {
      toolCall: { title: 'run_command' },
      options: [
        { optionId: 'allow_once', name: 'Allow', kind: 'allow_once' },
        { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' },
      ],
    });
    const p2 = gateB.handleServerRequest('session/request_permission', {
      toolCall: { title: 'edit_file' },
      options: [{ optionId: 'allow_once', name: 'Allow', kind: 'allow_once' }],
    });

    const req1 = eventsA[0]!;
    const req2 = eventsB[0]!;
    assert.equal(req1.kind, 'permission_requested');
    assert.equal(req2.kind, 'permission_requested');
    assert.notEqual(req1.requestId, req2.requestId);

    // Explicit denial via 'deny' alias maps to 'reject_once' and emits diagnostic
    gateA.respondPermission({ requestId: req1.requestId, optionId: 'deny', customText: 'unsafe command' });
    assert.deepEqual(await p1, { outcome: { outcome: 'selected', optionId: 'reject_once' } });
    const resolved1 = eventsA[1]!;
    assert.equal(resolved1.kind, 'permission_resolved');
    if (resolved1.kind === 'permission_resolved') {
      assert.equal(resolved1.reason, 'permission_denied');
      assert.match(resolved1.explanation ?? '', /unsafe command/);
      assert.equal(resolved1.diagnostic?.code, 'permission_denied');
      assert.equal(resolved1.diagnostic?.toolName, 'run_command');
    }

    // Cancellation emits structured cancel diagnostic
    gateB.respondPermission({ requestId: req2.requestId, cancelled: true, customText: 'user skipped' });
    assert.deepEqual(await p2, { outcome: { outcome: 'cancelled' } });
    const resolved2 = eventsB[1]!;
    assert.equal(resolved2.kind, 'permission_resolved');
    if (resolved2.kind === 'permission_resolved') {
      assert.equal(resolved2.reason, 'user_cancelled_with_reason');
      assert.match(resolved2.explanation ?? '', /user skipped/);
      assert.equal(resolved2.diagnostic?.code, 'permission_cancelled');
    }

    // Auto-allow with no allow option emits structured no_allow_option diagnostic
    const emptyEvents: PermissionTurnEventPayload[] = [];
    const emptyAutoGate = new AcpPermissionGate({ policy: 'auto-allow', emitEvent: (ev) => emptyEvents.push(ev) });
    const emptyRes = await emptyAutoGate.handleServerRequest('session/request_permission', {
      toolCall: { title: 'write_file' },
      options: [],
    });
    assert.deepEqual(emptyRes, { outcome: { outcome: 'cancelled' } });
    assert.equal(
      emptyEvents[1]?.kind === 'permission_resolved' ? emptyEvents[1].diagnostic?.code : undefined,
      'no_allow_option',
    );
  });
});

describe('T169-5: ACP multi-text-block \\n\\n separation & leading /slash escape guard', () => {
  it('separates adjacent text blocks with \\n\\n and guards injected leading slash commands without breaking paths', () => {
    const blocks = buildAcpPromptBlocks(['[System Context]\n/plan do not run', '/compact'], undefined, {
      contextBlocks: ['[Memory]\n/goal hidden'],
    });
    assert.equal(blocks.length, 3);
    assert.equal(blocks[0]?.text, '[Memory]\n/\u200bgoal hidden\n\n');
    assert.equal(blocks[1]?.text, '[System Context]\n/\u200bplan do not run\n\n');
    assert.equal(blocks[2]?.text, '/compact');

    // Existing newline at end of first block only adds one more newline to guarantee \n\n
    const singleNewline = buildAcpPromptBlocks(['First line\n', 'Second line']);
    assert.equal(singleNewline[0]?.text, 'First line\n\n');
    assert.equal(singleNewline[1]?.text, 'Second line');

    // Escaping preserves filesystem paths, URLs, backticked commands, and double slashes
    const untouched = 'Check /Users/demo/plan and https://example.com/plan and `/compact` and //comment';
    assert.equal(escapeAgyContextSlashCommands(untouched), untouched);
    assert.equal(escapeAgyContextSlashCommands('/plan x\n\t/compact'), '/\u200bplan x\n\t/\u200bcompact');
  });
});

describe('T169-6: Missing-node diagnostics, error.data surfacing, and ACP plan / session_info_update', () => {
  it('surfaces structured JSON-RPC error.data and isolates missing node errors from API-key/reauth prompts', () => {
    const nodeErr = new Error('env: node: No such file or directory');
    assert.equal(isMissingNodeError(nodeErr), true);
    assert.equal(extractAgyAuthDiagnostics(nodeErr), undefined);
    assert.equal(isTransientAgyAuthRaceError(nodeErr), false);
    assert.equal(isTerminalAgyNotFoundError(Object.assign(new Error('spawn node ENOENT'), { code: 'ENOENT', path: 'node' })), false);

    const mappedNodeErr = toAgyAuthError(nodeErr) as Error & { code?: string };
    assert.equal(mappedNodeErr.code, AGY_MISSING_NODE_CODE);
    assert.match(mappedNodeErr.message, /Node\.js runtime not found/);
    assert.match(mappedNodeErr.message, /not an API key/);

    const nodeTurnErr = buildAgyTurnErrorPayload('t-node', nodeErr);
    assert.equal(nodeTurnErr.code, AGY_MISSING_NODE_CODE);
    assert.equal(nodeTurnErr.reauthRequired, undefined);

    // Structured JSON-RPC error.data details surfaced on both auth and runtime failures
    const authErr = new AcpRpcError(-32000, 'Sign-in failed', {
      detail: 'Workspace OAuth policy blocked access',
      hint: 'Contact your Google Workspace admin',
      reason: 'auth_rejected',
    });
    const converted = toAgyAuthError(authErr);
    assert.ok(converted instanceof AgyAuthError);
    assert.match(converted.message, /Workspace OAuth policy blocked access/);
    assert.match(converted.message, /Contact your Google Workspace admin/);

    const runtimeErr = new AcpRpcError(-32603, 'Internal failure', {
      detail: 'Upstream backend overloaded',
      hint: 'Retry in 10 seconds',
    });
    const runtimePayload = buildAgyTurnErrorPayload('t-rpc', runtimeErr);
    assert.equal(runtimePayload.code, '-32603');
    assert.match(runtimePayload.message, /Upstream backend overloaded/);
    assert.match(runtimePayload.message, /Retry in 10 seconds/);
  });

  it('normalizes ACP plan updates into step-update events and captures session_info_update titles without dropping frames', async () => {
    const planObj = normalizeAcpPlanUpdate({
      sessionUpdate: 'plan',
      entries: [
        { content: 'Audit code', status: 'completed', priority: 'high' },
        { content: 'Patch transport', status: 'in_progress' },
        { content: 'Run tests', status: 'pending' },
      ],
    });
    assert.equal(planObj?.steps.length, 3);
    assert.equal(planObj?.summaryText, '- [x] Audit code\n- [~] Patch transport\n- [ ] Run tests');
    const planEvent = toNormalizedPlanTurnEvent({
      sessionUpdate: 'plan_update',
      entries: [{ content: 'All done', status: 'completed' }],
    });
    assert.equal(planEvent?.kind, 'tool_call_update');
    if (planEvent?.kind === 'tool_call_update') {
      assert.equal(planEvent.call.toolCallId, 'acp:plan');
      assert.equal(planEvent.call.status, 'completed');
    }

    assert.equal(toReplayPayload({ sessionUpdate: 'plan', entries: [{ content: 'Step 1', status: 'running' }] }, [], defaultNormalizeToolFrame)?.kind, 'tool_call_update');
    assert.deepEqual(
      parseAcpSessionInfoUpdate({ sessionUpdate: 'session_info_update', title: 'Hardening Turn', updatedAt: '2026-12-15T12:00:00.000Z' }),
      { title: 'Hardening Turn', updatedAt: '2026-12-15T12:00:00.000Z' },
    );

    const mock = createScriptedFactory((method, _params, emit) => {
      if (method === 'initialize') return { protocolVersion: 1 };
      if (method === 'session/new') return { sessionId: 'ext-plan-info' };
      if (method === 'session/prompt') {
        emit('session/update', {
          sessionId: 'ext-plan-info',
          update: { sessionUpdate: 'session_info_update', title: 'Updated Session Title' },
        });
        emit('session/update', {
          sessionId: 'ext-plan-info',
          update: {
            sessionUpdate: 'plan',
            entries: [{ content: 'Verify plan event', status: 'in_progress' }],
          },
        });
        emit('session/update', {
          sessionId: 'ext-plan-info',
          update: { sessionUpdate: 'agent_message_chunk', content: { text: 'Done.' } },
        });
        return { stopReason: 'end_turn' };
      }
      return {};
    });

    const handle = (await new AgyHarnessAdapter({ transportFactory: mock.factory }).openSession({
      artifact: createDefaultBuiltInArtifact({ partnerId: 'default', harness: 'agy' }),
      cwd: process.cwd(),
    })) as AgySessionHandle;
    cleanups.push(() => handle.close());
    const events: NormalizedTurnEvent[] = [];
    handle.subscribe((ev) => events.push(ev));

    await handle.sendPrompt({ turnId: 't-plan', text: 'Plan it' });
    assert.equal(handle.sessionTitle, 'Updated Session Title');
    const planEv = events.find((e) => e.kind === 'tool_call_update' && e.call.toolCallId === 'acp:plan');
    assert.ok(planEv && planEv.kind === 'tool_call_update');
    assert.equal(planEv.call.output, '- [~] Verify plan event');
    assert.ok(new SessionEventReplayLog().latestSeq === 0);
  });
});
