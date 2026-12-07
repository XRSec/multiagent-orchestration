/**
 * Purpose: Deterministic unit and integration tests for Track T22 Pillar B script-mode routines and IdleReleaseWatcher exemption.
 * Context: Verifies zero-LLM healthy script runs, non-zero/regex/timeout escalation with <routine_script_alert>, sidecar persistence, and idle keep-warm exclusion.
 * Exports/Usage: Executed via `node --test packages/daemon-server/tests/script-routine-runner.test.ts`.
 * Prerequisites: Node >= 22.18.0 (node:test, node:assert/strict), @multiagent/agent-bridge/contracts, ../src/*.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import type {
  HarnessAdapter,
  HarnessSessionHandle,
  NormalizedTurnEvent,
  OpenPartnerSessionRequest,
} from '@multiagent/agent-bridge/contracts';
import {
  DEFAULT_IDLE_RELEASE_SETTINGS,
  MbotDaemonService,
  type RoutineRecord,
  type WorkbenchSettings,
} from '../src/index.ts';
import { IdleReleaseWatcher } from '../src/orchestrator/idle-release-watcher.ts';
import {
  MAX_SCRIPT_OUTPUT_TAIL_CHARS,
  buildScriptAlertPrompt,
  evaluateScriptEscalation,
} from '../src/scheduler/routine-script-runner.ts';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function createSandboxDir(): { workspaceRoot: string; partnersRootDir: string; dbPath: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mbot-t22-script-'));
  tempDirs.push(root);
  const partnersRootDir = path.join(root, 'partners');
  const partnerDir = path.join(partnersRootDir, 'ops-watcher');
  fs.mkdirSync(partnerDir, { recursive: true });
  fs.writeFileSync(
    path.join(partnerDir, 'manifest.json'),
    JSON.stringify({
      id: 'ops-watcher',
      name: 'Ops Watcher',
      description: 'Escalates script anomalies',
      modelTier: 'flash',
      nativeTools: ['read_file'],
      skills: [],
      mcpServers: [],
    }),
  );
  fs.writeFileSync(path.join(partnerDir, 'SOUL.md'), 'Investigate script alerts concisely.\n');
  return { workspaceRoot: root, partnersRootDir, dbPath: path.join(root, 'daemon.sqlite') };
}

type TurnEventInput<T = NormalizedTurnEvent> = T extends unknown ? Omit<T, 'seq'> : never;

function createCountingAdapter(onPrompt?: (prompt: string) => string): {
  adapter: HarnessAdapter;
  getCallCount: () => number;
  receivedPrompts: string[];
} {
  let sessionSeq = 0;
  let callCount = 0;
  const receivedPrompts: string[] = [];
  const adapter: HarnessAdapter = {
    id: 'agy',
    async openSession(request: OpenPartnerSessionRequest): Promise<HarnessSessionHandle> {
      sessionSeq += 1;
      const sessionId = `mock_script_${sessionSeq}`;
      const listeners = new Set<(ev: NormalizedTurnEvent) => void>();
      let seq = 0;
      let state: 'idle' | 'running' | 'closed' = 'idle';
      let turnCounter = 0;
      const emit = (ev: TurnEventInput) => {
        const stamped = { ...ev, seq: ++seq } as NormalizedTurnEvent;
        for (const fn of [...listeners]) fn(stamped);
      };
      return {
        sessionId,
        externalSessionId: `ext_${sessionId}`,
        partnerId: request.artifact.partnerId,
        harness: 'agy',
        snapshot: request.artifact.snapshot,
        getState: () => ({
          sessionId,
          partnerId: request.artifact.partnerId,
          harness: 'agy',
          cwd: request.cwd,
          state,
          latestSeq: seq,
          runtimeEpochSha256: request.artifact.snapshot.runtimeEpochSha256,
          driftDetected: false,
          updatedAt: new Date().toISOString(),
        }),
        async sendPrompt({ turnId, text }) {
          callCount += 1;
          receivedPrompts.push(text);
          const tid = turnId ?? `turn_${++turnCounter}`;
          state = 'running';
          queueMicrotask(() => {
            if (state === 'closed') return;
            const now = new Date().toISOString();
            emit({ kind: 'turn_started', sessionId, turnId: tid, partnerId: request.artifact.partnerId, timestamp: now, promptText: text });
            const reply = onPrompt ? onPrompt(text) : 'Escalation acknowledged.';
            emit({ kind: 'text_delta', sessionId, turnId: tid, partnerId: request.artifact.partnerId, timestamp: now, delta: reply });
            state = 'idle';
            emit({ kind: 'turn_completed', sessionId, turnId: tid, partnerId: request.artifact.partnerId, timestamp: now, stopReason: 'end_turn' });
          });
          return { turnId: tid };
        },
        async steer() { return { outcome: 'fallback_queued', reason: 'STEER_UNSUPPORTED' }; },
        async respondPermission() {},
        async updateSessionConfig() {},
        async abort() { state = 'idle'; },
        async close() { state = 'closed'; listeners.clear(); },
        subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
      };
    },
  };
  return { adapter, getCallCount: () => callCount, receivedPrompts };
}

describe('evaluateScriptEscalation & buildScriptAlertPrompt', () => {
  it('evaluates timeout, non-zero exit, regex pattern, and invalid-regex substring fallback', () => {
    assert.deepEqual(
      evaluateScriptEscalation({
        exitCode: 0,
        timedOut: true,
        output: '',
        config: { command: 'sleep 10', escalateOnNonZero: false },
      }),
      { shouldEscalate: true, reason: 'timeout' },
    );

    assert.deepEqual(
      evaluateScriptEscalation({
        exitCode: 2,
        timedOut: false,
        output: 'fail',
        config: { command: 'exit 2', escalateOnNonZero: true },
      }),
      { shouldEscalate: true, reason: 'non_zero_exit' },
    );

    assert.deepEqual(
      evaluateScriptEscalation({
        exitCode: 1,
        timedOut: false,
        output: 'ok',
        config: { command: 'exit 1', escalateOnNonZero: false },
      }),
      { shouldEscalate: false, reason: null },
    );

    assert.deepEqual(
      evaluateScriptEscalation({
        exitCode: 0,
        timedOut: false,
        output: 'CRITICAL: queue depth exceeded',
        config: { command: 'echo', escalatePattern: 'WARN|CRITICAL' },
      }),
      { shouldEscalate: true, reason: 'pattern_match' },
    );

    assert.deepEqual(
      evaluateScriptEscalation({
        exitCode: 0,
        timedOut: false,
        output: 'found [UNCLOSED token in log',
        config: { command: 'echo', escalatePattern: '[unclosed' },
      }),
      { shouldEscalate: true, reason: 'pattern_match' },
    );
  });

  it('builds <routine_script_alert> prompt combining instruction and bounded output', () => {
    const routine: RoutineRecord = {
      id: 'rtn_1',
      name: 'Disk Watch',
      partnerId: 'ops-watcher',
      harness: 'agy',
      conversationId: 'conv_1',
      threadId: null,
      prompt: 'Diagnose disk alert.',
      scheduleKind: 'interval',
      intervalMs: 60_000,
      enabled: true,
      persistentSession: false,
      silentWhenIdle: true,
      executionMode: 'script',
      scriptConfig: { command: 'df -h' },
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    };
    const text = buildScriptAlertPrompt(
      routine,
      { exitCode: 2, timedOut: false, output: '95% full', outputTail: '95% full' },
      'non_zero_exit',
    );
    assert.match(text, /^Diagnose disk alert\./);
    assert.match(text, /<routine_script_alert routine="Disk Watch" exitCode="2" reason="non_zero_exit">/);
    assert.match(text, /95% full/);
  });
});

describe('RoutineScheduler script execution & persistence', () => {
  it('runs healthy exit-0 script with 0 LLM calls, truncates tail <= 2000 chars, and persists across reload', async () => {
    const { workspaceRoot, partnersRootDir, dbPath } = createSandboxDir();
    const { adapter, getCallCount } = createCountingAdapter();
    const service = new MbotDaemonService({
      dbPath,
      workspaceRoot,
      partnersRootDir,
      brokerMode: 'in-process',
      adapters: { agy: adapter, 'claude-code': adapter },
    });

    try {
      await service.reloadPartners();
      const conv = await service.createConversation({
        id: 'conv_script_ok',
        kind: 'dm',
        title: 'Script Monitor',
        cwd: workspaceRoot,
        members: [{ partnerId: 'ops-watcher' }],
      });

      const created = service.createRoutine({
        id: 'rtn_script_ok',
        name: 'Healthy Poll',
        partnerId: 'ops-watcher',
        conversationId: conv.id,
        executionMode: 'script',
        scriptConfig: {
          command: 'node -e "process.stdout.write(\'x\'.repeat(2500) + \'ALL_GOOD\')"',
          escalatePattern: 'ERROR|FATAL',
        },
        scheduleKind: 'interval',
        intervalMs: 60_000,
        silentWhenIdle: true,
      });
      assert.equal(created.executionMode, 'script');
      assert.equal(created.prompt, '');

      const triggeredEvents: Array<{ routineId: string; suppressedIdle?: boolean }> = [];
      const unsub = service.subscribeStream((env) => {
        if (env.payload.type === 'routine_triggered') {
          triggeredEvents.push({ routineId: env.payload.routineId, suppressedIdle: env.payload.suppressedIdle });
        }
      });

      const res = await service.triggerRoutineNow('rtn_script_ok');
      unsub();

      assert.equal(getCallCount(), 0);
      assert.equal(service.listMessages({ conversationId: conv.id }).length, 0);
      assert.equal(res.suppressedIdle, true);
      assert.equal(res.routine.lastStatus, 'script_ok');
      assert.equal(res.routine.lastExitCode, 0);
      assert.ok(res.routine.lastOutputTail && res.routine.lastOutputTail.length <= MAX_SCRIPT_OUTPUT_TAIL_CHARS);
      assert.ok(res.routine.lastOutputTail.endsWith('ALL_GOOD'));
      assert.deepEqual(triggeredEvents, [{ routineId: 'rtn_script_ok', suppressedIdle: true }]);
    } finally {
      await service.close();
    }

    const reloaded = new MbotDaemonService({
      dbPath,
      workspaceRoot,
      partnersRootDir,
      brokerMode: 'in-process',
      adapters: { agy: adapter, 'claude-code': adapter },
    });
    try {
      const saved = reloaded.listRoutines().find((r) => r.id === 'rtn_script_ok');
      assert.equal(saved?.executionMode, 'script');
      assert.equal(saved?.lastExitCode, 0);
      assert.ok(saved?.lastOutputTail?.endsWith('ALL_GOOD'));
      assert.equal(saved?.scriptConfig?.escalatePattern, 'ERROR|FATAL');
    } finally {
      await reloaded.close();
    }
  });

  it('escalates non-zero exit, regex pattern match, invalid-regex fallback, and timeout to LLM', async () => {
    const { workspaceRoot, partnersRootDir } = createSandboxDir();
    const { adapter, getCallCount, receivedPrompts } = createCountingAdapter(() => 'Alert handled');
    const service = new MbotDaemonService({
      workspaceRoot,
      partnersRootDir,
      brokerMode: 'in-process',
      adapters: { agy: adapter, 'claude-code': adapter },
    });

    try {
      await service.reloadPartners();
      const conv = await service.createConversation({
        id: 'conv_escalate',
        kind: 'dm',
        title: 'Escalation Channel',
        cwd: workspaceRoot,
        members: [{ partnerId: 'ops-watcher' }],
      });

      service.createRoutine({
        id: 'rtn_nonzero',
        name: 'NonZero Check',
        partnerId: 'ops-watcher',
        conversationId: conv.id,
        prompt: 'Check stderr failure.',
        executionMode: 'script',
        scriptConfig: { command: 'echo "ALERT: disk 95%" >&2; exit 2' },
        scheduleKind: 'interval',
        intervalMs: 60_000,
        silentWhenIdle: false,
      });

      const nonZeroRun = await service.triggerRoutineNow('rtn_nonzero');
      assert.equal(nonZeroRun.routine.lastStatus, 'script_escalated');
      assert.equal(nonZeroRun.routine.lastExitCode, 2);
      assert.match(nonZeroRun.routine.lastOutputTail ?? '', /ALERT: disk 95%/);
      assert.equal(getCallCount(), 1);
      assert.match(receivedPrompts[0]!, /<routine_script_alert[^>]*exitCode="2" reason="non_zero_exit">/);

      // Update escalateOnNonZero: false -> should NOT escalate on exit 1 without pattern match
      service.updateRoutine('rtn_nonzero', {
        scriptConfig: { command: 'echo "ignored exit"; exit 1', escalateOnNonZero: false },
      });
      const ignoredRun = await service.triggerRoutineNow('rtn_nonzero');
      assert.equal(ignoredRun.routine.lastStatus, 'script_ok');
      assert.equal(ignoredRun.routine.lastExitCode, 1);
      assert.equal(getCallCount(), 1);

      // Exit 0 with regex escalatePattern match
      service.createRoutine({
        id: 'rtn_regex',
        name: 'Regex Check',
        partnerId: 'ops-watcher',
        conversationId: conv.id,
        executionMode: 'script',
        scriptConfig: { command: 'echo "CRITICAL: queue depth 500"', escalatePattern: 'WARN|CRITICAL' },
        scheduleKind: 'interval',
        intervalMs: 60_000,
      });
      const regexRun = await service.triggerRoutineNow('rtn_regex');
      assert.equal(regexRun.routine.lastStatus, 'script_escalated');
      assert.equal(regexRun.routine.lastExitCode, 0);
      assert.equal(getCallCount(), 2);
      assert.match(receivedPrompts[1]!, /reason="pattern_match"/);

      // Invalid regex fallback to case-insensitive substring match
      service.updateRoutine('rtn_regex', {
        scriptConfig: { command: 'echo "Matched [UNCLOSED literal"', escalatePattern: '[unclosed' },
      });
      const fallbackRun = await service.triggerRoutineNow('rtn_regex');
      assert.equal(fallbackRun.routine.lastStatus, 'script_escalated');
      assert.equal(getCallCount(), 3);

      // Timeout escalation
      service.createRoutine({
        id: 'rtn_timeout',
        name: 'Timeout Check',
        partnerId: 'ops-watcher',
        conversationId: conv.id,
        executionMode: 'script',
        scriptConfig: { command: 'sleep 2', timeoutMs: 120 },
        scheduleKind: 'interval',
        intervalMs: 60_000,
      });
      const timeoutRun = await service.triggerRoutineNow('rtn_timeout');
      assert.equal(timeoutRun.routine.lastStatus, 'script_escalated');
      assert.equal(getCallCount(), 4);
      assert.match(receivedPrompts[3]!, /exitCode="timeout" reason="timeout"/);
    } finally {
      await service.close();
    }
  });
});

describe('IdleReleaseWatcher script routine keep-warm exemption', () => {
  it('reclaims idle sessions for frequent script routines while pinning frequent llm routines', async () => {
    const closed: string[] = [];
    const settings: WorkbenchSettings = {
      defaultCwd: '/tmp',
      permissionPolicy: 'ask',
      defaultTaskPermissionMode: 'default',
      defaultPartnerPermissionMode: 'default',
      defaultHarness: 'agy',
      sidebarShortcuts: { partners: true, importSession: true, routines: true },
      idleRelease: { ...DEFAULT_IDLE_RELEASE_SETTINGS, primaryMinutes: 10, automatedMinutes: 10 },
      updatedAt: '2026-01-01T00:00:00.000Z',
    };
    const routines: RoutineRecord[] = [
      {
        id: 'rtn_script_freq',
        name: 'Frequent Script',
        partnerId: 'ops-watcher',
        harness: 'agy',
        conversationId: 'conv_script',
        threadId: null,
        prompt: '',
        scheduleKind: 'interval',
        intervalMs: 60_000,
        enabled: true,
        persistentSession: false,
        silentWhenIdle: true,
        executionMode: 'script',
        scriptConfig: { command: 'echo ok' },
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      },
      {
        id: 'rtn_llm_freq',
        name: 'Frequent LLM',
        partnerId: 'ops-watcher',
        harness: 'agy',
        conversationId: 'conv_llm',
        threadId: null,
        prompt: 'Check status',
        scheduleKind: 'interval',
        intervalMs: 60_000,
        enabled: true,
        persistentSession: false,
        silentWhenIdle: true,
        executionMode: 'llm',
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      },
    ];

    const watcher = new IdleReleaseWatcher({
      getSettings: () => settings,
      listPrimaryCandidates: () => [
        {
          scopeKey: 'conv_script::main::ops-watcher',
          conversationId: 'conv_script',
          threadId: null,
          partnerId: 'ops-watcher',
          harness: 'agy',
          daemonSessionId: 'ds_script',
          externalSessionId: 'ext_script',
          lastActivityAt: 0,
          idleMs: 20 * 60_000,
          turnGeneration: 1,
        },
        {
          scopeKey: 'conv_llm::main::ops-watcher',
          conversationId: 'conv_llm',
          threadId: null,
          partnerId: 'ops-watcher',
          harness: 'agy',
          daemonSessionId: 'ds_llm',
          externalSessionId: 'ext_llm',
          lastActivityAt: 0,
          idleMs: 20 * 60_000,
          turnGeneration: 1,
        },
      ],
      closePrimarySession: async (scopeKey) => {
        closed.push(scopeKey);
        return true;
      },
      listLivePrimaryDaemonIds: () => [],
      getQueuedMessageCount: () => 0,
      listPendingPermissions: () => [],
      listManagedHarnesses: () => [],
      listRoutines: () => routines,
      getConversation: () => undefined,
      now: () => 20 * 60_000,
    });

    const summary = await watcher.scanNow();
    assert.deepEqual(summary.reclaimedPrimary, ['conv_script::main::ops-watcher']);
    assert.deepEqual(closed, ['conv_script::main::ops-watcher']);
  });
});
