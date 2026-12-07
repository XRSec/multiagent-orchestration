/**
 * Purpose: Unit and integration tests for 5-field cron matching and RoutineScheduler execution.
 * Context: Verifies cron parsing/matching, routine CRUD, silentWhenIdle NO_REPLY suppression, and live interval timers.
 * Exports/Usage: Executed via `node --test tests/cron-and-routines.test.ts` or `npm --prefix packages/daemon-server run verify`.
 * Prerequisites: Node >= 22.18.0, @multiagent/agent-bridge/contracts, and ../src/index.ts.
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
  MbotDaemonService,
  computeNextCronDate,
  matchesCron,
  parseCronExpression,
} from '../src/index.ts';

const tempDirs: string[] = [];

function createSandboxDir(): { workspaceRoot: string; partnersRootDir: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mbot-cron-test-'));
  tempDirs.push(root);
  const partnersRootDir = path.join(root, 'partners');
  const partnerDir = path.join(partnersRootDir, 'cron-watcher');
  fs.mkdirSync(partnerDir, { recursive: true });
  fs.writeFileSync(
    path.join(partnerDir, 'manifest.json'),
    JSON.stringify({
      id: 'cron-watcher',
      name: 'Cron Watcher',
      description: 'Runs scheduled diagnostics',
      modelTier: 'flash',
      nativeTools: ['read_file'],
      skills: [],
      mcpServers: [],
    }),
  );
  fs.writeFileSync(path.join(partnerDir, 'SOUL.md'), 'Monitor workspace and report concisely.\n');
  return { workspaceRoot: root, partnersRootDir };
}

type TurnEventInput<T = NormalizedTurnEvent> = T extends unknown ? Omit<T, 'seq'> : never;

function createScriptedAdapter(responder: (prompt: string) => string): HarnessAdapter {
  let sessionSeq = 0;
  return {
    id: 'agy',
    async openSession(request: OpenPartnerSessionRequest): Promise<HarnessSessionHandle> {
      sessionSeq += 1;
      const sessionId = `mock_agy_${sessionSeq}`;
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
          const tid = turnId ?? `turn_${++turnCounter}`;
          state = 'running';
          queueMicrotask(() => {
            if (state === 'closed') return;
            const now = new Date().toISOString();
            emit({ kind: 'turn_started', sessionId, turnId: tid, partnerId: request.artifact.partnerId, timestamp: now, promptText: text });
            const reply = responder(text);
            emit({ kind: 'text_delta', sessionId, turnId: tid, partnerId: request.artifact.partnerId, timestamp: now, delta: reply });
            state = 'idle';
            emit({ kind: 'turn_completed', sessionId, turnId: tid, partnerId: request.artifact.partnerId, timestamp: now, stopReason: 'end_turn' });
          });
          return { turnId: tid };
        },
        async steer() {
          return { outcome: 'fallback_queued', reason: 'STEER_UNSUPPORTED' };
        },
        async respondPermission() {},
        async updateSessionConfig() {},
        async abort() {
          state = 'idle';
        },
        async close() {
          state = 'closed';
          listeners.clear();
        },
        subscribe(listener) {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
      };
    },
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('5-field cron matcher', () => {
  it('supports wildcards, steps, ranges, lists, and Sunday 0/7', () => {
    assert.equal(matchesCron('* * * * *', new Date('2026-03-10T12:34:00.000Z')), true);
    assert.equal(matchesCron('*/5 * * * *', new Date('2026-03-10T12:15:00.000Z')), true);
    assert.equal(matchesCron('*/5 * * * *', new Date('2026-03-10T12:17:00.000Z')), false);
    assert.equal(matchesCron('0,30 9-17 * * 1-5', new Date('2026-03-10T09:30:00.000Z')), true);
    assert.equal(matchesCron('0,30 9-17 * * 1-5', new Date('2026-03-10T18:00:00.000Z')), false);
    assert.equal(matchesCron('15 8 * * 7', new Date('2026-03-08T08:15:00.000Z')), true);

    const next = computeNextCronDate('*/15 10 * * *', new Date('2026-03-10T09:50:12.000Z'));
    assert.equal(next.toISOString(), '2026-03-10T10:00:00.000Z');
  });

  it('rejects malformed cron expressions', () => {
    for (const bad of ['* * *', '60 * * * *', '* 24 * * *', '* * 5-1 * *', '*/0 * * * *', 'abc * * * *']) {
      assert.throws(() => parseCronExpression(bad));
    }
  });
});

describe('RoutineScheduler CRUD, silent-idle suppression, and interval timers', () => {
  it('executes manual triggers, suppresses NO_REPLY when silentWhenIdle is true, and supports CRUD', async () => {
    const { workspaceRoot, partnersRootDir } = createSandboxDir();
    let replyMode: 'idle' | 'active' = 'idle';
    const adapter = createScriptedAdapter(() => (replyMode === 'idle' ? 'NO_REPLY' : 'Alert: disk usage 92%'));
    const service = new MbotDaemonService({
      workspaceRoot,
      partnersRootDir,
      brokerMode: 'in-process',
      adapters: { agy: adapter, 'claude-code': adapter },
    });

    try {
      await service.reloadPartners();
      const conv = await service.createConversation({
        id: 'conv_rtn',
        kind: 'dm',
        title: 'Routine Monitor',
        cwd: workspaceRoot,
        members: [{ partnerId: 'cron-watcher' }],
      });

      const silentRoutine = service.createRoutine({
        id: 'rtn_silent',
        name: 'Quiet Check',
        partnerId: 'cron-watcher',
        conversationId: conv.id,
        prompt: 'Check status',
        scheduleKind: 'cron',
        cronExpr: '0,30 * * * *',
        silentWhenIdle: true,
      });
      assert.equal(silentRoutine.harness, 'agy');
      assert.ok(silentRoutine.nextRunAt);

      const events: string[] = [];
      const unsub = service.subscribeStream((env) => events.push(env.payload.type));

      const idleRun = await service.triggerRoutineNow('rtn_silent');
      assert.equal(idleRun.suppressedIdle, true);
      assert.equal(idleRun.routine.lastStatus, 'suppressed_idle');
      assert.equal(service.listMessages({ conversationId: conv.id }).length, 0);
      assert.ok(events.includes('routine_triggered'));

      const loudRoutine = service.updateRoutine('rtn_silent', { silentWhenIdle: false });
      assert.equal(loudRoutine.silentWhenIdle, false);
      const emptyRun = await service.triggerRoutineNow('rtn_silent');
      assert.equal(emptyRun.suppressedIdle, false);
      assert.equal(emptyRun.routine.lastStatus, 'completed_empty');

      replyMode = 'active';
      const activeRun = await service.triggerRoutineNow('rtn_silent');
      assert.equal(activeRun.suppressedIdle, false);
      assert.equal(activeRun.routine.lastStatus, 'completed');
      assert.equal(service.listMessages({ conversationId: conv.id }).length, 1);

      unsub();
      assert.equal(service.deleteRoutine('rtn_silent'), true);
      assert.equal(service.listRoutines().length, 0);
    } finally {
      await service.close();
    }
  });

  it('auto-triggers interval routines via live scheduler timer', async () => {
    const { workspaceRoot, partnersRootDir } = createSandboxDir();
    let triggerCount = 0;
    const adapter = createScriptedAdapter(() => {
      triggerCount += 1;
      return `Heartbeat #${triggerCount}`;
    });
    const service = new MbotDaemonService({
      workspaceRoot,
      partnersRootDir,
      brokerMode: 'in-process',
      adapters: { agy: adapter, 'claude-code': adapter },
    });

    try {
      await service.reloadPartners();
      const conv = await service.createConversation({
        id: 'conv_timer',
        kind: 'dm',
        title: 'Timer Channel',
        cwd: workspaceRoot,
        members: [{ partnerId: 'cron-watcher' }],
      });

      const routine = service.createRoutine({
        id: 'rtn_interval',
        name: 'Fast Heartbeat',
        partnerId: 'cron-watcher',
        conversationId: conv.id,
        prompt: 'Emit heartbeat',
        scheduleKind: 'interval',
        intervalMs: 25,
        silentWhenIdle: false,
      });
      assert.equal(routine.scheduleKind, 'interval');

      await new Promise<void>((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error('Timed out waiting for interval routine')), 2000);
        const unsub = service.subscribeStream((env) => {
          if (env.payload.type === 'routine_triggered' && env.payload.routineId === 'rtn_interval') {
            clearTimeout(timeout);
            unsub();
            resolve();
          }
        });
        service.startScheduler(15);
      });

      service.stopScheduler();
      assert.ok(triggerCount >= 1);
      const saved = service.listRoutines().find((r) => r.id === 'rtn_interval');
      assert.equal(saved?.lastStatus, 'completed');
      assert.ok(service.listMessages({ conversationId: conv.id }).length >= 1);
    } finally {
      await service.close();
    }
  });
});
