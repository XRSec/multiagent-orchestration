/**
 * Purpose: Track T182 Lane A unit and integration tests for RoutineScheduler re-entrancy guard, script-first lazy destination, 1-minute curation stagger, and ephemeral exclusion.
 * Context: Verifies RoutineScheduler.tick() pre-claiming, zero-conversation script_ok runs, MemoryCurationSeeder staggered slots, and memory-curation-check.mjs ephemeral filtering.
 * Exports/Usage: Executed via `node --test packages/daemon-server/tests/t182-scheduler-reentrancy-stagger-and-ephemeral.test.ts`.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), @multiagent/agent-bridge/contracts, ../src/index.ts, and ../../../scripts/memory-curation-check.mjs.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import type {
  HarnessAdapter,
  HarnessSessionHandle,
  NormalizedTurnEvent,
  OpenPartnerSessionRequest,
} from '@multiagent/agent-bridge/contracts';
import {
  DaemonSqliteStore,
  GROUP_CURATION_CRON,
  MbotDaemonService,
  MemoryCurationSeeder,
  PARTNER_CURATION_CRON,
  buildGroupMemoryRoutineId,
  buildPartnerMemoryRoutineId,
} from '../src/index.ts';
import {
  allocateStaggeredCurationCron,
  formatDailyCronFromMinutes,
} from '../src/scheduler/memory-curation-seeder.ts';
import { computeNextRunIso } from '../src/scheduler/routine-scheduler-helpers.ts';
import { GroupBlackboardStore } from '../src/blackboard/group-blackboard-store.ts';

const CHECK_SCRIPT_PATH = fileURLToPath(new URL('../../../scripts/memory-curation-check.mjs', import.meta.url));
const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await Promise.resolve(fn()).catch(() => {});
  }
});

function createTempSandbox(prefix = 'mbot-t182-sched-') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));
  const stateDir = path.join(root, '.mbot');
  const partnersRootDir = path.join(root, 'partners');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(partnersRootDir, { recursive: true });
  return { root, stateDir, partnersRootDir, dbPath: path.join(stateDir, 'daemon.sqlite') };
}

function writePartnerFixture(partnersRootDir: string, partnerId: string, name = partnerId): void {
  const dir = path.join(partnersRootDir, partnerId);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'manifest.json'),
    JSON.stringify({
      id: partnerId,
      name,
      description: 'T182 test partner',
      modelTier: 'flash',
      nativeTools: ['read_file'],
      skills: [],
      mcpServers: [],
    }),
  );
  fs.writeFileSync(path.join(dir, 'SOUL.md'), 'Be concise and deterministic.\n');
}

function createDeferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createControlledAdapter(onTurn: (promptText: string) => Promise<string> | string): HarnessAdapter {
  let sessionSeq = 0;
  return {
    id: 'agy',
    async openSession(request: OpenPartnerSessionRequest): Promise<HarnessSessionHandle> {
      const sessionId = `t182_agy_${++sessionSeq}`;
      const listeners = new Set<(ev: NormalizedTurnEvent) => void>();
      let seq = 0;
      let turnCounter = 0;
      let state: 'idle' | 'running' | 'closed' = 'idle';
      const emit = (ev: Record<string, unknown>) => {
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
          void (async () => {
            const now = new Date().toISOString();
            emit({ kind: 'turn_started', sessionId, turnId: tid, partnerId: request.artifact.partnerId, timestamp: now, promptText: text });
            const reply = await onTurn(text);
            if ((state as 'idle' | 'running' | 'closed') === 'closed') return;
            emit({ kind: 'text_delta', sessionId, turnId: tid, partnerId: request.artifact.partnerId, timestamp: new Date().toISOString(), delta: reply });
            state = 'idle';
            emit({ kind: 'turn_completed', sessionId, turnId: tid, partnerId: request.artifact.partnerId, timestamp: new Date().toISOString(), stopReason: 'end_turn' });
          })();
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
}

function runCheckCli(args: string[]): { exitCode: number; stdout: string; stderr: string } {
  try {
    const stdout = execFileSync(process.execPath, [CHECK_SCRIPT_PATH, ...args], { encoding: 'utf8' });
    return { exitCode: 0, stdout, stderr: '' };
  } catch (err) {
    const e = err as { status?: number; stdout?: string; stderr?: string };
    return { exitCode: e.status ?? 1, stdout: String(e.stdout ?? ''), stderr: String(e.stderr ?? '') };
  }
}

describe('Track T182 Lane A: Scheduler re-entrancy, lazy fresh session, 1-min stagger & ephemeral exclusion', () => {
  it('(1) prevents overlapping tick() calls and concurrent triggers from double-dispatching due routines', async () => {
    const { root, stateDir, partnersRootDir, dbPath } = createTempSandbox('mbot-t182-reentry-');
    writePartnerFixture(partnersRootDir, 'alpha', 'Alpha');

    const firstTurnEntered = createDeferred<void>();
    const releaseFirstTurn = createDeferred<void>();
    const dispatchLog: string[] = [];

    const adapter = createControlledAdapter(async (promptText) => {
      dispatchLog.push(promptText);
      if (promptText.includes('FIRST_ROUTINE')) {
        firstTurnEntered.resolve();
        await releaseFirstTurn.promise;
      }
      return 'OK';
    });

    const service = new MbotDaemonService({
      dbPath,
      stateDir,
      workspaceRoot: root,
      partnersRootDir,
      seedOptionalBundled: false,
      registerAgentsJson: 'none',
      autoStartScheduler: false,
      brokerMode: 'in-process',
      adapters: { agy: adapter, 'claude-code': adapter },
    });
    cleanups.push(() => service.close({ killSessions: true }));

    await service.reloadPartners();
    const conv1 = await service.createConversation({
      id: 'conv_r1',
      kind: 'dm',
      title: 'Conv 1',
      cwd: root,
      members: [{ partnerId: 'alpha' }],
    });
    const conv2 = await service.createConversation({
      id: 'conv_r2',
      kind: 'dm',
      title: 'Conv 2',
      cwd: root,
      members: [{ partnerId: 'alpha' }],
    });

    const r1 = service.createRoutine({
      id: 'rtn_first',
      name: 'First',
      partnerId: 'alpha',
      conversationId: conv1.id,
      prompt: 'FIRST_ROUTINE',
      scheduleKind: 'interval',
      intervalMs: 60_000,
    });
    const r2 = service.createRoutine({
      id: 'rtn_second',
      name: 'Second',
      partnerId: 'alpha',
      conversationId: conv2.id,
      prompt: 'SECOND_ROUTINE',
      scheduleKind: 'interval',
      intervalMs: 60_000,
    });

    const dueNow = new Date(Date.now() + 120_000);
    const tick1 = service.scheduler.tick(dueNow);
    await firstTurnEntered.promise;

    // Fire overlapping ticks while r1 is blocked on async turn, plus a manual trigger of pre-claimed r2.
    await Promise.all([
      service.scheduler.tick(dueNow),
      service.scheduler.tick(dueNow),
      assert.rejects(() => service.triggerRoutineNow(r2.id), /already running/i),
    ]);

    releaseFirstTurn.resolve();
    await tick1;

    assert.deepEqual(dispatchLog, ['FIRST_ROUTINE', 'SECOND_ROUTINE']);

    // Pre-claimed IDs must be released cleanly in finally so subsequent manual triggers succeed.
    const manualSecond = await service.triggerRoutineNow(r2.id);
    assert.equal(manualSecond.routine.id, r2.id);
    assert.deepEqual(dispatchLog, ['FIRST_ROUTINE', 'SECOND_ROUTINE', 'SECOND_ROUTINE']);
  });

  it('(2) script-mode fresh/persistent routines create 0 conversations when idle and create fresh/persistent DM only on escalation', async () => {
    const { root, stateDir, partnersRootDir, dbPath } = createTempSandbox('mbot-t182-lazy-fresh-');
    writePartnerFixture(partnersRootDir, 'alpha', 'Alpha');

    const seenPrompts: string[] = [];
    const adapter = createControlledAdapter((promptText) => {
      seenPrompts.push(promptText);
      return 'Escalated cleanly.';
    });

    const service = new MbotDaemonService({
      dbPath,
      stateDir,
      workspaceRoot: root,
      partnersRootDir,
      seedOptionalBundled: false,
      registerAgentsJson: 'none',
      autoStartScheduler: false,
      brokerMode: 'in-process',
      adapters: { agy: adapter, 'claude-code': adapter },
    });
    cleanups.push(() => service.close({ killSessions: true }));
    await service.reloadPartners();

    const flagFile = path.join(root, 'escalate.flag');
    const freshScript = service.createRoutine({
      id: 'rtn_fresh_script',
      name: 'Fresh Lazy Check',
      partnerId: 'alpha',
      runMode: 'fresh',
      executionMode: 'script',
      scriptConfig: {
        command: `if [ -f "${flagFile}" ]; then echo "ALERT_NEEDED"; exit 2; fi; echo "IDLE_OK"; exit 0`,
      },
      prompt: 'Handle alert.',
      scheduleKind: 'interval',
      intervalMs: 60_000,
      silentWhenIdle: true,
    });
    const persistentScript = service.createRoutine({
      id: 'rtn_persistent_script',
      name: 'Persistent Lazy Check',
      partnerId: 'alpha',
      runMode: 'persistent',
      executionMode: 'script',
      scriptConfig: {
        command: `if [ -f "${flagFile}" ]; then echo "PERSIST_ALERT"; exit 2; fi; echo "PERSIST_IDLE"; exit 0`,
      },
      prompt: 'Handle persistent alert.',
      scheduleKind: 'interval',
      intervalMs: 60_000,
      silentWhenIdle: true,
    });

    const upsertedConvEvents: string[] = [];
    const triggeredEvents: Array<{ routineId: string; conversationId: string }> = [];
    const unsub = service.subscribeStream((env) => {
      if (env.payload.type === 'conversation_upserted') upsertedConvEvents.push(env.payload.conversation.id);
      if (env.payload.type === 'routine_triggered') {
        triggeredEvents.push({ routineId: env.payload.routineId, conversationId: env.payload.conversationId });
      }
    });

    // Idle script_ok runs (via both triggerRoutineNow and tick): ZERO conversations created in SQLite.
    const idleFresh = await service.triggerRoutineNow(freshScript.id);
    assert.equal(idleFresh.routine.lastStatus, 'script_ok');
    assert.equal(idleFresh.suppressedIdle, true);
    assert.equal(service.listConversations().length, 0);
    assert.equal(seenPrompts.length, 0);
    assert.equal(upsertedConvEvents.length, 0);

    await service.scheduler.tick(new Date(Date.now() + 120_000));
    assert.equal(service.listConversations().length, 0);
    assert.equal(seenPrompts.length, 0);
    assert.ok(triggeredEvents.some((e) => e.routineId === freshScript.id && e.conversationId === ''));
    assert.ok(triggeredEvents.some((e) => e.routineId === persistentScript.id && e.conversationId === ''));

    // Trigger escalation -> fresh DM and persistent DM are created ONLY now.
    fs.writeFileSync(flagFile, 'boom');
    const escFresh = await service.triggerRoutineNow(freshScript.id);
    assert.equal(escFresh.routine.lastStatus, 'script_escalated');
    assert.equal(seenPrompts.length, 1);
    assert.match(seenPrompts[0], /<routine_script_alert/);

    const escPersist = await service.triggerRoutineNow(persistentScript.id);
    assert.equal(escPersist.routine.lastStatus, 'script_escalated');
    assert.equal(seenPrompts.length, 2);
    assert.ok(escPersist.routine.autoConversationId);

    const convs = service.listConversations();
    assert.equal(convs.length, 2);
    assert.ok(convs.every((c) => c.meta?.origin === 'routine'));
    assert.ok(convs.some((c) => c.meta?.initiatorId === freshScript.id && c.title.startsWith('[定时] Fresh Lazy Check')));
    assert.ok(convs.some((c) => c.id === escPersist.routine.autoConversationId));
    unsub();
  });

  it('(3) MemoryCurationSeeder allocates 1-minute staggered crons with hour wraparound, skips occupied slots & ephemeral groups', async () => {
    assert.equal(GROUP_CURATION_CRON, '0 3 * * *');
    assert.equal(PARTNER_CURATION_CRON, '20 3 * * *');
    assert.equal(formatDailyCronFromMinutes(23 * 60 + 59), '59 23 * * *');
    assert.equal(formatDailyCronFromMinutes(23 * 60 + 60), '0 0 * * *');
    assert.equal(formatDailyCronFromMinutes(24 * 60 + 5), '5 0 * * *');

    // Verify wraparound & collision avoidance helper when 03:00 and 03:01 are already occupied
    const nextGroupCron = allocateStaggeredCurationCron('group', [
      { id: 'rtn_mem_group_a', cronExpr: '0 3 * * *' },
      { id: 'rtn_mem_group_b', cronExpr: '1 3 * * *' },
      { id: 'rtn_non_mem_ignored', cronExpr: '2 3 * * *' },
    ]);
    assert.equal(nextGroupCron, '2 3 * * *');

    const { root, stateDir, partnersRootDir, dbPath } = createTempSandbox('mbot-t182-stagger-');
    writePartnerFixture(partnersRootDir, 'alpha', 'Alpha');
    writePartnerFixture(partnersRootDir, 'beta', 'Beta');
    writePartnerFixture(partnersRootDir, 'gamma', 'Gamma');

    const adapter = createControlledAdapter(() => 'NO_REPLY');
    const service = new MbotDaemonService({
      dbPath,
      stateDir,
      workspaceRoot: root,
      partnersRootDir,
      seedOptionalBundled: false,
      registerAgentsJson: 'none',
      autoStartScheduler: false,
      brokerMode: 'in-process',
      adapters: { agy: adapter, 'claude-code': adapter },
    });
    cleanups.push(() => service.close({ killSessions: true }));
    await service.reloadPartners();

    // Create 3 normal groups and 1 ephemeral group BEFORE seeding
    await service.createConversation({
      id: 'conv_g1',
      kind: 'group',
      title: 'Group 1',
      cwd: root,
      members: [{ partnerId: 'alpha', role: 'lead' }],
    });
    await service.createConversation({
      id: 'conv_g2',
      kind: 'group',
      title: 'Group 2',
      cwd: root,
      members: [{ partnerId: 'beta', role: 'lead' }],
    });
    await service.createConversation({
      id: 'conv_g3',
      kind: 'group',
      title: 'Group 3',
      cwd: root,
      members: [{ partnerId: 'gamma', role: 'lead' }],
    });
    await service.createConversation({
      id: 'conv_ephemeral_grp',
      kind: 'group',
      title: 'Ephemeral Group',
      cwd: root,
      members: [{ partnerId: 'alpha', role: 'lead' }],
      meta: { ephemeral: true },
    });

    // Pre-occupy slot 21 3 * * * with an existing partner memory routine so seeder must skip it
    service.scheduler.createRoutine({
      id: buildPartnerMemoryRoutineId('preseeded'),
      name: 'Preseeded · 每日整理记忆',
      partnerId: 'alpha',
      runMode: 'fresh',
      executionMode: 'script',
      scriptConfig: { command: 'echo ok' },
      scheduleKind: 'cron',
      cronExpr: '21 3 * * *',
    }, true);

    const seeded = service.seedMemoryCurationRoutines();
    // Groups created via service.createConversation() were already auto-seeded incrementally; partners seed here.
    assert.equal(seeded.groupsSeeded, 0);
    assert.equal(seeded.partnersSeeded, 4); // alpha, beta, gamma, default

    const routines = service.listRoutines();
    assert.equal(routines.find((r) => r.id === buildGroupMemoryRoutineId('conv_ephemeral_grp')), undefined);

    const groupCrons = ['conv_g1', 'conv_g2', 'conv_g3']
      .map((id) => routines.find((r) => r.id === buildGroupMemoryRoutineId(id))?.cronExpr)
      .sort();
    assert.deepEqual(groupCrons, ['0 3 * * *', '1 3 * * *', '2 3 * * *']);

    const partnerCrons = ['alpha', 'beta', 'default', 'gamma']
      .map((id) => routines.find((r) => r.id === buildPartnerMemoryRoutineId(id))?.cronExpr)
      .sort();
    // 21 3 * * * was occupied by preseeded -> skipped -> allocates 20, 22, 23, 24!
    assert.deepEqual(partnerCrons, ['20 3 * * *', '22 3 * * *', '23 3 * * *', '24 3 * * *']);

    const sampleGroupPrompt = routines.find((r) => r.id === buildGroupMemoryRoutineId('conv_g1'))?.prompt ?? '';
    const samplePartnerPrompt = routines.find((r) => r.id === buildPartnerMemoryRoutineId('alpha'))?.prompt ?? '';
    for (const prompt of [sampleGroupPrompt, samplePartnerPrompt]) {
      assert.match(prompt, /ephemeral \(meta\.ephemeral === true\)/);
      assert.doesNotMatch(prompt, /--advance|dispatch_cross_conversation|send_to_peer/);
    }
    assert.match(sampleGroupPrompt, /curation_read_delta[\s\S]*curation_patch_group_digests[\s\S]*curation_read_active_memory[\s\S]*curation_advance_watermark/);
    assert.match(samplePartnerPrompt, /curation_read_delta[\s\S]*curation_patch_partner_memories[\s\S]*curation_read_active_memory[\s\S]*curation_advance_watermark/);

    // Direct MemoryCurationSeeder call on an ephemeral group created after initial seed also returns false
    const standaloneSeeder = new MemoryCurationSeeder({
      store: service.store,
      scheduler: service.scheduler,
      stateDir,
      workspaceRoot: root,
      dbPath,
    });
    const lateEphemeral = await service.createConversation({
      id: 'conv_late_ephemeral',
      kind: 'group',
      title: 'Late Ephemeral',
      cwd: root,
      members: [{ partnerId: 'alpha' }],
      meta: { ephemeral: true },
    });
    assert.equal(standaloneSeeder.ensureGroupRoutine(lateEphemeral), false);
    assert.equal(service.listRoutines().find((r) => r.id === buildGroupMemoryRoutineId('conv_late_ephemeral')), undefined);

    // Batch seedMissingRoutines() on a DB with pre-existing groups + ephemeral group + partners
    const batchBox = createTempSandbox('mbot-t182-batch-seed-');
    const batchStore = new DaemonSqliteStore(batchBox.dbPath);
    cleanups.push(() => batchStore.close());
    const nowIso = new Date().toISOString();
    for (const pid of ['p1', 'p2']) {
      batchStore.upsertPartner({
        partnerId: pid,
        name: pid,
        description: pid,
        defaultHarness: 'agy',
        modelTier: 'flash',
        allowedTools: [],
        skills: [],
        mcpServers: [],
        runtimeEpochSha256: `ep-${pid}`,
        updatedAt: nowIso,
      });
    }
    for (const [cid, eph] of [['bg1', false], ['bg2', false], ['bg_eph', true]] as const) {
      batchStore.createConversation({
        id: cid,
        kind: 'group',
        title: cid,
        replyMode: 'lead',
        cwd: batchBox.root,
        keepAlive: true,
        members: [{ conversationId: cid, partnerId: 'p1', harness: 'agy', role: 'lead', position: 0, lastSeenSeq: 0 }],
        ...(eph ? { meta: { ephemeral: true } } : {}),
        createdAt: nowIso,
        updatedAt: nowIso,
      });
    }
    const batchSeeder = new MemoryCurationSeeder({
      store: batchStore,
      stateDir: batchBox.stateDir,
      workspaceRoot: batchBox.root,
      dbPath: batchBox.dbPath,
    });
    const batchRes = batchSeeder.seedMissingRoutines();
    assert.deepEqual(batchRes, { groupsSeeded: 2, partnersSeeded: 2 });
    assert.equal(batchStore.getRoutine(buildGroupMemoryRoutineId('bg1'))?.cronExpr, '0 3 * * *');
    assert.equal(batchStore.getRoutine(buildGroupMemoryRoutineId('bg2'))?.cronExpr, '1 3 * * *');
    assert.equal(batchStore.getRoutine(buildGroupMemoryRoutineId('bg_eph')), undefined);
    assert.equal(batchStore.getRoutine(buildPartnerMemoryRoutineId('p1'))?.cronExpr, '20 3 * * *');
    assert.equal(batchStore.getRoutine(buildPartnerMemoryRoutineId('p2'))?.cronExpr, '21 3 * * *');
  });

  it('(4) scripts/memory-curation-check.mjs excludes meta.ephemeral === true conversations while counting normal ones', () => {
    const { stateDir, dbPath } = createTempSandbox('mbot-t182-check-');
    const store = new DaemonSqliteStore(dbPath);
    cleanups.push(() => store.close());

    const now = '2026-12-16T01:00:00.000Z';
    store.upsertPartner({
      partnerId: 'alpha',
      name: 'Alpha',
      description: 'Alpha',
      defaultHarness: 'agy',
      modelTier: 'flash',
      allowedTools: [],
      skills: [],
      mcpServers: [],
      runtimeEpochSha256: 'ep-alpha',
      updatedAt: now,
    });
    store.upsertPartner({
      partnerId: 'ephemeral-only',
      name: 'Ephemeral Only',
      description: 'Only ephemeral chats',
      defaultHarness: 'agy',
      modelTier: 'flash',
      allowedTools: [],
      skills: [],
      mcpServers: [],
      runtimeEpochSha256: 'ep-eph',
      updatedAt: now,
    });

    // Normal DM (10 user msgs) + Normal Group (10 user msgs) -> total 20
    store.createConversation({
      id: 'conv_norm_dm',
      kind: 'dm',
      title: 'Normal DM',
      replyMode: 'all',
      cwd: process.cwd(),
      keepAlive: true,
      members: [{ conversationId: 'conv_norm_dm', partnerId: 'alpha', harness: 'agy', role: 'lead', position: 0, lastSeenSeq: 0 }],
      createdAt: now,
      updatedAt: now,
    });
    store.createConversation({
      id: 'conv_norm_grp',
      kind: 'group',
      title: 'Normal Group',
      replyMode: 'lead',
      cwd: process.cwd(),
      keepAlive: true,
      members: [{ conversationId: 'conv_norm_grp', partnerId: 'alpha', harness: 'agy', role: 'lead', position: 0, lastSeenSeq: 0 }],
      createdAt: now,
      updatedAt: now,
    });
    // Ephemeral DM (25 user msgs) + Ephemeral Group (25 user msgs) -> MUST be excluded
    store.createConversation({
      id: 'conv_eph_dm',
      kind: 'dm',
      title: 'Temp DM',
      replyMode: 'all',
      cwd: process.cwd(),
      keepAlive: true,
      members: [
        { conversationId: 'conv_eph_dm', partnerId: 'alpha', harness: 'agy', role: 'lead', position: 0, lastSeenSeq: 0 },
        { conversationId: 'conv_eph_dm', partnerId: 'ephemeral-only', harness: 'agy', role: 'specialist', position: 1, lastSeenSeq: 0 },
      ],
      meta: { ephemeral: true },
      createdAt: now,
      updatedAt: now,
    });
    store.createConversation({
      id: 'conv_eph_grp',
      kind: 'group',
      title: 'Temp Group',
      replyMode: 'lead',
      cwd: process.cwd(),
      keepAlive: true,
      members: [{ conversationId: 'conv_eph_grp', partnerId: 'alpha', harness: 'agy', role: 'lead', position: 0, lastSeenSeq: 0 }],
      meta: { ephemeral: true },
      createdAt: now,
      updatedAt: now,
    });

    for (let i = 0; i < 15; i += 1) {
      const ts = `2026-12-16T01:05:${String(i).padStart(2, '0')}.000Z`;
      store.appendMessage({ streamSeq: i + 1, conversationId: 'conv_norm_dm', senderKind: 'user', senderId: 'user', content: `Norm DM ${i}`, createdAt: ts });
    }
    for (let i = 0; i < 10; i += 1) {
      const ts = `2026-12-16T01:05:${String(i).padStart(2, '0')}.000Z`;
      store.appendMessage({ streamSeq: i + 1, conversationId: 'conv_norm_grp', senderKind: 'user', senderId: 'user', content: `@alpha Norm Grp ${i}`, createdAt: ts });
      store.appendMessage({ streamSeq: i + 11, conversationId: 'conv_norm_grp', senderKind: 'user', senderId: 'user', content: `Unrelated Grp ${i}`, createdAt: ts });
    }
    store.appendMessage({ streamSeq: 21, conversationId: 'conv_norm_grp', senderKind: 'partner', senderId: 'alpha', content: 'Active in normal group', createdAt: '2026-12-16T01:06:00.000Z' });

    for (let i = 0; i < 30; i += 1) {
      const ts = `2026-12-16T01:07:${String(i).padStart(2, '0')}.000Z`;
      store.appendMessage({ streamSeq: i + 1, conversationId: 'conv_eph_dm', senderKind: 'user', senderId: 'user', content: `Eph DM ${i}`, createdAt: ts });
      store.appendMessage({ streamSeq: i + 1, conversationId: 'conv_eph_grp', senderKind: 'user', senderId: 'user', content: `Eph Grp ${i}`, createdAt: ts });
    }

    // Partner alpha: counts ONLY normal DM (15) + targeted normal group (10) = 25, ignoring unrelated group & 60 ephemeral msgs
    const alphaRes = runCheckCli(['--mode', 'partner', '--id', 'alpha', '--db', dbPath, '--state-dir', stateDir]);
    assert.equal(alphaRes.exitCode, 2);
    const alphaPayload = JSON.parse(alphaRes.stdout.trim()) as {
      newHumanMessages: number;
      dmHumanMessages: number;
      groupHumanMessages: number;
      conversationCount: number;
    };
    assert.equal(alphaPayload.dmHumanMessages, 15);
    assert.equal(alphaPayload.groupHumanMessages, 10);
    assert.equal(alphaPayload.newHumanMessages, 25);
    assert.equal(alphaPayload.conversationCount, 2);

    // Partner ephemeral-only: 25 ephemeral msgs -> idle exit 0
    const ephPartnerRes = runCheckCli(['--mode', 'partner', '--id', 'ephemeral-only', '--db', dbPath, '--state-dir', stateDir]);
    assert.equal(ephPartnerRes.exitCode, 0);
    assert.equal(ephPartnerRes.stdout, '');

    // Group mode on ephemeral group -> idle exit 0
    const ephGroupRes = runCheckCli(['--mode', 'group', '--id', 'conv_eph_grp', '--db', dbPath, '--state-dir', stateDir]);
    assert.equal(ephGroupRes.exitCode, 0);
    assert.equal(ephGroupRes.stdout, '');
  });

  it('(5) evaluates scheduler Cron in local system timezone and guards groups/<id>/MEMORY.md against DM, routine & ephemeral chats', () => {
    // Local timezone Cron: 03:15 local time from 2026-12-17 02:00 local time -> 2026-12-17 03:15 local time
    const localFrom = new Date(2026, 11, 17, 2, 0, 0, 0);
    const nextIso = computeNextRunIso({ scheduleKind: 'cron', cronExpr: '15 3 * * *' }, localFrom);
    const nextDate = new Date(nextIso);
    assert.equal(nextDate.getFullYear(), 2026);
    assert.equal(nextDate.getMonth(), 11);
    assert.equal(nextDate.getDate(), 17);
    assert.equal(nextDate.getHours(), 3);
    assert.equal(nextDate.getMinutes(), 15);

    // MEMORY.md projection guard: only eligible kind='group' writes groups/<id>/MEMORY.md
    const { stateDir, dbPath } = createTempSandbox('mbot-t182-memguard-');
    const store = new DaemonSqliteStore(dbPath);
    cleanups.push(() => store.close());
    const now = '2026-12-17T01:00:00.000Z';
    store.upsertPartner({
      partnerId: 'alpha', name: 'Alpha', description: 'Alpha', defaultHarness: 'agy', modelTier: 'flash',
      allowedTools: [], skills: [], mcpServers: [], runtimeEpochSha256: 'ep', updatedAt: now,
    });
    const cases: Array<{ id: string; kind: 'group' | 'dm'; title: string; meta?: Record<string, unknown>; expectMemoryMd: boolean }> = [
      { id: 'conv_real_group', kind: 'group', title: 'Core Team', expectMemoryMd: true },
      { id: 'conv_dm_chat', kind: 'dm', title: 'Direct Chat', expectMemoryMd: false },
      { id: 'conv_rtn_dm', kind: 'dm', title: '[定时] Routine', meta: { origin: 'routine' }, expectMemoryMd: false },
      { id: 'conv_eph_grp', kind: 'group', title: 'Temp Group', meta: { ephemeral: true }, expectMemoryMd: false },
    ];
    const bb = new GroupBlackboardStore(store.db, { mbotDir: stateDir });
    for (const c of cases) {
      store.createConversation({
        id: c.id, kind: c.kind, title: c.title, replyMode: 'lead', cwd: process.cwd(), keepAlive: true,
        members: [{ conversationId: c.id, partnerId: 'alpha', harness: 'agy', role: 'lead', position: 0, lastSeenSeq: 0 }],
        ...(c.meta ? { meta: c.meta } : {}), createdAt: now, updatedAt: now,
      });
      bb.applyDigestPatches(c.id, [{ op: 'ADD', scopeType: 'group', prefix: 'S', content: `Digest for ${c.id}` }]);
      bb.projectBlackboardJson(c.id);
      const memPath = path.join(stateDir, 'groups', c.id, 'MEMORY.md');
      assert.equal(fs.existsSync(memPath), c.expectMemoryMd, `expected MEMORY.md=${c.expectMemoryMd} for ${c.id}`);
      if (c.expectMemoryMd) assert.match(fs.readFileSync(memPath, 'utf8'), /Core Team/);
    }
  });
});
