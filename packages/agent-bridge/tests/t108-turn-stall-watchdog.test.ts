/**
 * Purpose: Unit & integration tests for T108 Pillars 3 (suspend-safe turn watchdog), 4 (autoResolved permissions), and 5 (AGY bypass flag).
 * Context: Verifies deterministic fake-clock watchdog slices, AgySessionHandle timeout->abort->reuse lifecycle, permission gating, and spawn args.
 * Exports/Usage: Executed via `node --test packages/agent-bridge/tests/t108-turn-stall-watchdog.test.ts`.
 * Prerequisites: Node >= 22.18.0 and ../src/harness/*, ../src/broker/session-slot.ts.
 */
import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { ManagedBrokerSession } from '../src/broker/session-slot.ts';
import type {
  CompiledPartnerArtifact,
  NormalizedTurnEvent,
  OpenPartnerSessionRequest,
  PartnerRuntimeSnapshot,
  PermissionPolicy,
  PreparedMcpGatewaySession,
} from '../src/contracts.ts';
import { SessionEventReplayLog } from '../src/daemon/session-supervisor.ts';
import {
  AcpPermissionGate,
  type PermissionTurnEventPayload,
} from '../src/harness/acp-permission-gate.ts';
import {
  buildAgyAcpSpawnArgs,
  type AcpTransport,
} from '../src/harness/acp-stdio-transport.ts';
import { AgySessionHandle } from '../src/harness/agy-session-handle.ts';
import {
  buildAgySpawnSpec,
  defaultNormalizeToolFrame,
  resolveAgyPermissionPolicy,
} from '../src/harness/agy-session-helpers.ts';
import type { ClaudeStreamTransport } from '../src/harness/claude-code-stdio-transport.ts';
import { ClaudeSessionHandle } from '../src/harness/claude-session-handle.ts';
import {
  DEFAULT_TURN_STALL_MS,
  TURN_STALL_SLICE_MS,
  TURN_STALL_SUSPEND_GAP_MS,
  TURN_STALL_TIMEOUT_CODE,
  TurnStallWatchdog,
  resolveTurnStallMs,
  type TurnStallClock,
  type TurnStallDiagnostics,
} from '../src/harness/turn-stall-watchdog.ts';

interface FakeTimer {
  id: number;
  fn: () => void;
  fireAt: number;
  cleared: boolean;
  unrefCount: number;
  unref: () => void;
}

class FakeWatchdogClock {
  nowMs = 1_000;
  nextId = 1;
  readonly timers: FakeTimer[] = [];
  readonly clock: TurnStallClock;

  constructor() {
    this.clock = {
      now: () => this.nowMs,
      setTimeout: (fn, delayMs) => {
        const timer: FakeTimer = {
          id: this.nextId++,
          fn,
          fireAt: this.nowMs + delayMs,
          cleared: false,
          unrefCount: 0,
          unref() {
            this.unrefCount += 1;
          },
        };
        this.timers.push(timer);
        return timer;
      },
      clearTimeout: (handle) => {
        const timer = handle as FakeTimer;
        timer.cleared = true;
      },
    };
  }

  activeTimers(): FakeTimer[] {
    return this.timers.filter((t) => !t.cleared);
  }

  advanceAndFireSlice(deltaMs: number): void {
    this.nowMs += deltaMs;
    const due = this.activeTimers().sort((a, b) => a.fireAt - b.fireAt)[0];
    assert.ok(due, 'Expected an active watchdog timer to fire');
    due.cleared = true;
    due.fn();
  }
}

function makeSnapshot(partnerId = 'lead-code'): PartnerRuntimeSnapshot {
  return {
    partnerId,
    harness: 'agy',
    soulSha256: 'soul-sha',
    allowedNativeTools: ['run_command'],
    resolvedSkills: [],
    resolvedMcpServers: [],
    runtimeEpochSha256: 'epoch-sha',
    createdAt: '2026-12-12T00:00:00.000Z',
  };
}

function makeCompiledArtifact(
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

function createMockAcpTransport() {
  const notifications = new Set<(method: string, params: unknown) => void>();
  let serverRequestHandler: ((method: string, params: unknown) => Promise<unknown>) | undefined;
  const sentNotifications: Array<{ method: string; params: unknown }> = [];
  const promptResolvers: Array<{
    resolve: (value: Record<string, unknown>) => void;
    reject: (err: Error) => void;
  }> = [];

  const transport: AcpTransport = {
    pid: 4242,
    async request<T>(method: string): Promise<T> {
      if (method === 'session/prompt') {
        return new Promise<T>((resolve, reject) => {
          promptResolvers.push({
            resolve: (v) => resolve(v as T),
            reject,
          });
        });
      }
      return undefined as T;
    },
    async notify(method: string, params?: unknown): Promise<void> {
      sentNotifications.push({ method, params });
    },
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
    sentNotifications,
    promptResolvers,
    emitUpdate(sessionId: string, update: Record<string, unknown>) {
      for (const h of [...notifications]) h('session/update', { sessionId, update });
    },
    invokePermission(params: unknown) {
      assert.ok(serverRequestHandler, 'serverRequestHandler must be registered');
      return serverRequestHandler('session/request_permission', params);
    },
  };
}

function createMockClaudeTransport() {
  const frameHandlers = new Set<(frame: Record<string, unknown>) => void>();
  const closeHandlers = new Set<(info: { code: number | null; signal: NodeJS.Signals | null; stderrTail: string }) => void>();
  const sentFrames: Array<Record<string, unknown>> = [];
  const transport: ClaudeStreamTransport = {
    pid: 5151,
    async send(frame) {
      sentFrames.push(frame);
    },
    onFrame(handler) {
      frameHandlers.add(handler);
      return () => frameHandlers.delete(handler);
    },
    onClose(handler) {
      closeHandlers.add(handler);
      return () => closeHandlers.delete(handler);
    },
    async close() {},
  };
  return {
    transport,
    sentFrames,
    emitFrame(frame: Record<string, unknown>) {
      for (const h of [...frameHandlers]) h(frame);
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

describe('T108 Pillar 3: Suspend-safe TurnStallWatchdog & AgySessionHandle wiring', () => {
  it('exposes spec defaults and respects MBOT_TURN_STALL_MS=0 disable + positive overrides', () => {
    assert.equal(DEFAULT_TURN_STALL_MS, 30 * 60_000);
    assert.equal(TURN_STALL_SLICE_MS, 30_000);
    assert.equal(TURN_STALL_SUSPEND_GAP_MS, 15_000);
    assert.equal(resolveTurnStallMs(undefined, {}), DEFAULT_TURN_STALL_MS);
    assert.equal(resolveTurnStallMs(undefined, { MBOT_TURN_STALL_MS: '0' }), 0);
    assert.equal(resolveTurnStallMs(undefined, { MBOT_TURN_STALL_MS: '45000' }), 45_000);
    assert.equal(resolveTurnStallMs(undefined, { MBOT_TURN_STALL_MS: 'invalid' }), DEFAULT_TURN_STALL_MS);

    const fake = new FakeWatchdogClock();
    let fired = 0;
    const disabled = new TurnStallWatchdog({
      timeoutMs: 0,
      clock: fake.clock,
      onStallTimeout: () => { fired += 1; },
    });
    disabled.start();
    assert.equal(disabled.isEnabled, false);
    assert.equal(disabled.isActive, false);
    assert.equal(fake.timers.length, 0);
    assert.equal(fired, 0);
  });

  it('calls .unref() on every timer, resets budget on activity, skips sleep jumps, and pauses on pending permissions', () => {
    const fake = new FakeWatchdogClock();
    let pendingPerm = false;
    const fired: TurnStallDiagnostics[] = [];
    const watchdog = new TurnStallWatchdog({
      timeoutMs: 90,
      sliceMs: 30,
      suspendGapMs: 15,
      clock: fake.clock,
      hasPendingPermissions: () => pendingPerm,
      onStallTimeout: (d) => fired.push(d),
    });

    watchdog.start();
    assert.equal(watchdog.remainingMs, 90);
    assert.equal(fake.timers.at(-1)?.unrefCount, 1);

    // 1. Partial silence (30ms) deducts 30ms -> 60ms remaining
    fake.advanceAndFireSlice(30);
    assert.equal(watchdog.remainingMs, 60);
    assert.equal(fired.length, 0);

    // 2. Activity resets full 90ms budget and re-arms .unref()'d timer
    fake.nowMs += 10;
    watchdog.recordActivity();
    assert.equal(watchdog.remainingMs, 90);
    assert.equal(fake.timers.at(-1)?.unrefCount, 1);

    // 3. Simulated macOS lid-close sleep jump (500ms > 30ms slice + 15ms suspendGap) -> NOT deducted
    fake.advanceAndFireSlice(500);
    assert.equal(watchdog.remainingMs, 90);
    assert.equal(fired.length, 0);

    // 4. Pending permission pauses watchdog without deducting remainingMs
    pendingPerm = true;
    fake.advanceAndFireSlice(30);
    fake.advanceAndFireSlice(30);
    assert.equal(watchdog.remainingMs, 90);
    assert.equal(fired.length, 0);

    // 5. Permission cleared -> genuine 90ms silence (3 slices of 30ms) triggers timeout
    pendingPerm = false;
    fake.advanceAndFireSlice(30);
    assert.equal(watchdog.remainingMs, 60);
    fake.advanceAndFireSlice(30);
    assert.equal(watchdog.remainingMs, 30);
    assert.equal(fired.length, 0);
    fake.advanceAndFireSlice(30);
    assert.equal(fired.length, 1);
    assert.equal(fired[0]?.activeSilenceMs, 90);
    assert.equal(fired[0]?.suspendAdjustedMs, 500);
    assert.equal(watchdog.isActive, false);
    assert.ok(fake.timers.every((t) => t.unrefCount === 1));
  });

  it('in AgySessionHandle, resets on ACP updates, pauses on pending permission, and emits TURN_STALL_TIMEOUT before abort() leaving session reusable', async () => {
    const fake = new FakeWatchdogClock();
    const mock = createMockAcpTransport();
    const replayLog = new SessionEventReplayLog();
    const timeline: string[] = [];

    const origNotify = mock.transport.notify.bind(mock.transport);
    mock.transport.notify = async (method, params) => {
      timeline.push(`notify:${method}`);
      return origNotify(method, params);
    };

    const handle = new AgySessionHandle({
      sessionId: 'agy-stall-1',
      externalSessionId: 'ext-stall-1',
      cwd: '/tmp/ws',
      snapshot: makeSnapshot(),
      transport: mock.transport,
      preparedMcp: makePreparedMcp(),
      replayLog,
      allowedServerNames: [],
      mcpServers: [],
      normalizeToolFrame: defaultNormalizeToolFrame,
      permissionPolicy: 'ask',
      forkCapabilities: { supportsNativeFork: false, supportsTurnLevelFork: false },
      turnStallMs: 100,
      turnStallSliceMs: 50,
      turnStallSuspendGapMs: 20,
      turnStallClock: fake.clock,
    });
    cleanupQueue.push(() => handle.close());

    const events: NormalizedTurnEvent[] = [];
    handle.subscribe((ev) => {
      events.push(ev);
      if (ev.kind === 'turn_error') timeline.push(`event:turn_error:${ev.code}`);
    });

    const turn1 = handle.sendPrompt({ turnId: 'turn-1', text: 'Run long build' });
    // Keep alive via ACP tool_call + subagent activity
    fake.advanceAndFireSlice(50);
    mock.emitUpdate('ext-stall-1', {
      sessionUpdate: 'tool_call',
      toolCallId: 'tc-run-1',
      name: 'run_command',
      status: 'running',
      rawInput: { CommandLine: 'npm test' },
    });
    fake.advanceAndFireSlice(50);
    mock.emitUpdate('ext-stall-1', {
      sessionUpdate: 'tool_call',
      toolCallId: 'tc-sub-1',
      name: 'invoke_subagent',
      status: 'running',
      rawInput: { TypeName: 'lead-code', Description: 'Implement slice' },
    });

    // Pending interactive permission pauses watchdog
    const permPromise = mock.invokePermission({
      toolCall: { title: 'run_command' },
      options: [{ optionId: 'allow_once', name: 'Allow', kind: 'allow_once' }],
    });
    fake.advanceAndFireSlice(50);
    fake.advanceAndFireSlice(50);
    fake.advanceAndFireSlice(50);
    assert.equal(handle.getState().state, 'running');

    const permReq = events.find((e) => e.kind === 'permission_requested');
    assert.ok(permReq && permReq.kind === 'permission_requested');
    await handle.respondPermission({ requestId: permReq.requestId, optionId: 'allow_once' });
    await permPromise;

    // Now genuine silence for 100ms (2 slices of 50ms) triggers TURN_STALL_TIMEOUT
    fake.advanceAndFireSlice(50);
    fake.advanceAndFireSlice(50);

    await assert.rejects(turn1, (err: Error & { code?: string }) => err.code === TURN_STALL_TIMEOUT_CODE);

    // turn_error emitted FIRST, then session/cancel via abort()
    assert.deepEqual(timeline.slice(-2), [`event:turn_error:${TURN_STALL_TIMEOUT_CODE}`, 'notify:session/cancel']);
    const turnErr = events.find((e) => e.kind === 'turn_error');
    assert.ok(turnErr && turnErr.kind === 'turn_error');
    assert.equal(turnErr.code, TURN_STALL_TIMEOUT_CODE);
    assert.match(turnErr.message, /100ms/);
    assert.match(turnErr.message, /run_command/);
    assert.match(turnErr.message, /subagent:lead-code/);

    // Late RPC settlement from timed-out turn-1 must not corrupt session state
    mock.promptResolvers[0]?.resolve({ stopReason: 'cancelled' });
    await Promise.resolve();

    // Session remains reusable for next turn
    const turn2 = handle.sendPrompt({ turnId: 'turn-2', text: 'Retry cleanly' });
    mock.emitUpdate('ext-stall-1', { sessionUpdate: 'agent_message_chunk', content: { text: 'Recovered.' } });
    mock.promptResolvers[1]?.resolve({ stopReason: 'end_turn' });
    await turn2;
    assert.equal(handle.getState().state, 'idle');
  });
});

describe('T108 Pillar 4: autoResolved permission tagging & SessionSlot suppression', () => {
  it('tags permission_requested with autoResolved: true in AcpPermissionGate auto-allow/closed and omits it in ask mode', async () => {
    const autoEvents: PermissionTurnEventPayload[] = [];
    const autoGate = new AcpPermissionGate({
      policy: 'auto-allow',
      emitEvent: (ev) => autoEvents.push(ev),
    });
    const res = await autoGate.handleServerRequest('session/request_permission', {
      toolCall: { title: 'run_command' },
      options: [{ optionId: 'allow_always', name: 'Always allow', kind: 'allow_always' }],
    });
    assert.deepEqual(res, { outcome: { outcome: 'selected', optionId: 'allow_always' } });
    assert.deepEqual(autoEvents.map((e) => e.kind), ['permission_requested', 'permission_resolved']);
    assert.equal(autoEvents[0]?.kind === 'permission_requested' ? autoEvents[0].autoResolved : undefined, true);
    assert.equal(autoGate.hasPending, false);

    const askEvents: PermissionTurnEventPayload[] = [];
    const askGate = new AcpPermissionGate({
      policy: 'ask',
      emitEvent: (ev) => askEvents.push(ev),
    });
    const pending = askGate.handleServerRequest('session/request_permission', {
      toolCall: { title: 'write_file' },
      options: [{ optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' }],
    });
    assert.equal(askGate.hasPending, true);
    assert.equal(askEvents[0]?.kind === 'permission_requested' ? askEvents[0].autoResolved : 'missing', undefined);
    askGate.cancelAllPending();
    await pending;
    assert.equal(askGate.hasPending, false);
  });

  it('tags permission_requested with autoResolved: true in ClaudeSessionHandle auto-allow and skips SessionSlot #pendingPermissions', async () => {
    const setupClaude = (policy: PermissionPolicy, sessionId: string) => {
      const mock = createMockClaudeTransport();
      const handle = new ClaudeSessionHandle({
        sessionId,
        cwd: '/tmp/ws',
        snapshot: makeSnapshot('claude-worker'),
        transport: mock.transport,
        preparedMcp: makePreparedMcp('claude-worker'),
        replayLog: new SessionEventReplayLog(),
        allowedServerNames: [],
        permissionPolicy: policy,
        ultracode: false,
      });
      cleanupQueue.push(() => handle.close());
      return { mock, handle };
    };

    const auto = setupClaude('auto-allow', 'cc-auto-1');
    const autoSlot = new ManagedBrokerSession({ handle: auto.handle, cwd: '/tmp/ws' });
    cleanupQueue.push(() => autoSlot.close());
    const autoEvents: NormalizedTurnEvent[] = [];
    auto.handle.subscribe((e) => autoEvents.push(e));
    auto.mock.emitFrame({
      type: 'control_request',
      request_id: 'req-auto-1',
      request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'ls' }, tool_use_id: 'tu-1' },
    });
    assert.deepEqual(autoEvents.map((e) => e.kind), ['turn_started', 'permission_requested', 'permission_resolved']);
    assert.equal(autoEvents[1]?.kind === 'permission_requested' ? autoEvents[1].autoResolved : undefined, true);
    assert.equal(autoSlot.getDescriptor().pendingPermissions.length, 0);

    // Also verify ManagedBrokerSession directly skips autoResolved even before permission_resolved arrives
    const ask = setupClaude('ask', 'cc-ask-1');
    const askSlot = new ManagedBrokerSession({ handle: ask.handle, cwd: '/tmp/ws' });
    cleanupQueue.push(() => askSlot.close());
    const askEvents: NormalizedTurnEvent[] = [];
    ask.handle.subscribe((e) => askEvents.push(e));
    ask.mock.emitFrame({
      type: 'control_request',
      request_id: 'req-ask-1',
      request: { subtype: 'can_use_tool', tool_name: 'Write', input: { path: 'a.ts' }, tool_use_id: 'tu-2' },
    });
    assert.equal(askEvents[0]?.kind, 'turn_started');
    assert.equal(askEvents[1]?.kind === 'permission_requested' ? askEvents[1].autoResolved : 'missing', undefined);
    assert.equal(askSlot.getDescriptor().pendingPermissions.length, 1);
  });
});

describe('T108 Pillar 5: AGY host-layer bypass & forbidden raw flag guard', () => {
  it('omits --dangerously-skip-permissions for all permissionModes (host-layer bypass) and still rejects raw extraArgs', () => {
    for (const permissionMode of [undefined, 'default', 'accept-edits', 'auto', 'bypass'] as const) {
      const args = buildAgyAcpSpawnArgs('lead-code', permissionMode ? { permissionMode } : undefined);
      assert.equal(args.includes('--dangerously-skip-permissions'), false);
      assert.deepEqual(args, [
        '--settings',
        '{"useG1Credits":false}',
        'acp',
        '--disable-telemetry',
        '--agent',
        'lead-code',
      ]);
    }

    assert.throws(
      () => buildAgyAcpSpawnArgs('lead-code', { extraArgs: ['--dangerously-skip-permissions'] }),
      /Forbidden AGY ACP flag/,
    );
    assert.throws(
      () => buildAgyAcpSpawnArgs('lead-code', { extraArgs: ['--dangerously-skip-permissions=true'] }),
      /Forbidden AGY ACP flag/,
    );
  });

  it('defaults AGY compaction to 650K and honors process, env and extraEnv in order', () => {
    const key = 'AGY_CLI_AUTO_COMPACT_OVERRIDE';
    const previous = process.env[key];
    const req = { artifact: makeCompiledArtifact('lead-code', 'default'), cwd: '/tmp/ws' };
    try {
      delete process.env[key];
      assert.equal(buildAgySpawnSpec(req, {}).env?.[key], '650K');
      process.env[key] = '600K';
      assert.equal(buildAgySpawnSpec(req, {}).env?.[key], '600K');
      const custom = { ...req, env: { [key]: '450K' } };
      assert.equal(buildAgySpawnSpec(custom, {}).env?.[key], '450K');
      assert.equal(buildAgySpawnSpec({ ...custom, extraEnv: { [key]: '' } }, {}).env?.[key], '');
    } finally {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    }
  });

  it('omits --dangerously-skip-permissions in buildAgySpawnSpec while resolveAgyPermissionPolicy maps bypass to auto-allow', () => {
    const reqFromRequest: OpenPartnerSessionRequest = {
      artifact: makeCompiledArtifact('lead-code', 'default'),
      cwd: '/tmp/ws',
      permissionMode: 'bypass',
    };
    const specFromRequest = buildAgySpawnSpec(reqFromRequest, {});
    assert.equal(specFromRequest.args.includes('--dangerously-skip-permissions'), false);
    assert.equal(resolveAgyPermissionPolicy(reqFromRequest), 'auto-allow');

    const reqFromManifest: OpenPartnerSessionRequest = {
      artifact: makeCompiledArtifact('lead-code', 'bypass'),
      cwd: '/tmp/ws',
    };
    const specFromManifest = buildAgySpawnSpec(reqFromManifest, {});
    assert.equal(specFromManifest.args.includes('--dangerously-skip-permissions'), false);
    assert.equal(resolveAgyPermissionPolicy(reqFromManifest), 'auto-allow');

    const reqAuto: OpenPartnerSessionRequest = {
      artifact: makeCompiledArtifact('lead-code', 'auto'),
      cwd: '/tmp/ws',
    };
    const specAuto = buildAgySpawnSpec(reqAuto, {});
    assert.equal(specAuto.args.includes('--dangerously-skip-permissions'), false);
    assert.equal(resolveAgyPermissionPolicy(reqAuto), 'ask');
  });
});
