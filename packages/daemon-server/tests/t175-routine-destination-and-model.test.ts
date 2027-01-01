/**
 * Purpose: Track T175 Lane A tests for 3-mode routine destinations (bound/persistent/fresh), FK migration, rebinding, and model/effort execution.
 * Context: Verifies contracts-routine.ts, RoutineRuntimeStore, sqlite-store.ts updateRoutine, routine-destination-helper.ts, and RoutineScheduler.
 * Exports/Usage: Executed via `node --test packages/daemon-server/tests/t175-routine-destination-and-model.test.ts`.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), @multiagent/agent-bridge/contracts, and ../src/index.ts.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, it } from 'node:test';
import type {
  HarnessAdapter,
  HarnessId,
  HarnessSessionHandle,
  NormalizedTurnEvent,
  OpenPartnerSessionRequest,
} from '@multiagent/agent-bridge/contracts';
import {
  CreateRoutineInputSchema,
  DaemonSqliteStore,
  MbotDaemonService,
  ROUTINE_RUN_MODES,
  UpdateRoutineInputSchema,
  type DaemonStreamEnvelope,
  type DispatchScopeInput,
} from '../src/index.ts';
import { RoutineRuntimeStore } from '../src/db/routine-runtime-store.ts';
import { RoutineScriptStore } from '../src/db/routine-script-store.ts';
import { normalizeRoutineModelOverride } from '../src/scheduler/routine-destination-helper.ts';
import { SmartRouteStore } from '../src/engines/smart-route-store.ts';

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await Promise.resolve(fn()).catch(() => {});
  }
});

function createTempDir(prefix = 'mbot-t175-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function seedPartnerDir(partnersRootDir: string, partnerId: string, defaultHarness: HarnessId = 'agy'): void {
  const dir = path.join(partnersRootDir, partnerId);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'manifest.json'),
    JSON.stringify({
      id: partnerId,
      name: `Partner ${partnerId}`,
      description: 'T175 test partner',
      defaultHarness,
      modelTier: 'flash',
      nativeTools: ['read_file'],
      skills: [],
      mcpServers: [],
    }),
  );
  fs.writeFileSync(path.join(dir, 'SOUL.md'), `You are ${partnerId}.\n`);
}

function createRecordingAdapter(
  harness: HarnessId,
  openRequests: OpenPartnerSessionRequest[],
  reply = 'Routine reply ok',
): HarnessAdapter {
  let seq = 0;
  return {
    id: harness,
    async openSession(request: OpenPartnerSessionRequest): Promise<HarnessSessionHandle> {
      openRequests.push(request);
      const sessionId = `t175_${harness}_${++seq}`;
      const listeners = new Set<(ev: NormalizedTurnEvent) => void>();
      let evSeq = 0;
      let turnSeq = 0;
      let state: 'idle' | 'running' | 'closed' = 'idle';
      const emit = (ev: Record<string, unknown>) => {
        const stamped = { ...ev, seq: ++evSeq } as NormalizedTurnEvent;
        for (const fn of [...listeners]) fn(stamped);
      };
      return {
        sessionId,
        externalSessionId: `ext_${sessionId}`,
        partnerId: request.artifact.partnerId,
        harness,
        snapshot: request.artifact.snapshot,
        getState: () => ({
          sessionId,
          partnerId: request.artifact.partnerId,
          harness,
          cwd: request.cwd,
          state,
          latestSeq: evSeq,
          runtimeEpochSha256: request.artifact.snapshot.runtimeEpochSha256,
          driftDetected: false,
          updatedAt: new Date().toISOString(),
        }),
        async sendPrompt({ turnId, text }) {
          const tid = turnId ?? `turn_${++turnSeq}`;
          state = 'running';
          queueMicrotask(() => {
            if (state === 'closed') return;
            const now = new Date().toISOString();
            emit({ kind: 'turn_started', sessionId, turnId: tid, partnerId: request.artifact.partnerId, timestamp: now, promptText: text });
            emit({ kind: 'text_delta', sessionId, turnId: tid, partnerId: request.artifact.partnerId, timestamp: now, delta: reply });
            state = 'idle';
            emit({ kind: 'turn_completed', sessionId, turnId: tid, partnerId: request.artifact.partnerId, timestamp: now, stopReason: 'end_turn' });
          });
          return { turnId: tid };
        },
        async steer() { return { outcome: 'fallback_queued' as const, reason: 'STEER_UNSUPPORTED' as const }; },
        async respondPermission() {},
        async updateSessionConfig() {},
        async abort() { state = 'idle'; },
        async close() { state = 'closed'; listeners.clear(); },
        subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
      };
    },
  };
}

function seedReadyRouteCredentials(service: MbotDaemonService): void {
  const now = new Date().toISOString();
  service.engineService.configStore.upsertAgyAccount(
    {
      id: 'agy-t175-acc',
      label: 'T175 AGY Account',
      email: 't175@example.com',
      fingerprint: 'fp-t175',
      subscriptionTier: 'pro',
      paused: false,
      weight: 1,
      concurrencyLimit: null,
      verificationRequired: false,
      verificationUrl: null,
      quotaGroups: [],
      quotaUpdatedAt: now,
      cooldownUntil: null,
      lastError: null,
      createdAt: now,
      updatedAt: now,
    },
    { setDefault: true },
  );
  service.engineService.configStore.upsertClaudeProvider(
    {
      id: 'relay-t175',
      name: 'Claude T175',
      providerKind: 'custom',
      source: 'snippet',
      baseUrl: 'https://example.invalid',
      authToken: 'test-token',
      updatedAt: now,
    },
    { activate: true },
  );
}

describe('Track T175 Lane A: Routine 3-mode destinations, FK migration, rebinding & model/effort execution', () => {
  it('(1) validates frozen contracts, effective runMode defaults, and unlocked UpdateRoutineInputSchema', () => {
    assert.deepEqual(ROUTINE_RUN_MODES, ['bound', 'persistent', 'fresh']);

    const freshParsed = CreateRoutineInputSchema.parse({
      name: 'Fresh Scan',
      partnerId: 'alpha',
      runMode: 'fresh',
      cwd: '  /tmp/proj  ',
      modelOverride: 'smart-route:fast',
      effortLevel: 'high',
      prompt: 'Inspect repo',
      scheduleKind: 'interval',
      intervalMs: 60_000,
    });
    assert.equal(freshParsed.conversationId, '');
    assert.equal(freshParsed.cwd, '/tmp/proj');
    assert.equal(freshParsed.modelOverride, 'smart-route:fast');
    assert.equal(freshParsed.effortLevel, 'high');

    const persistentLegacy = CreateRoutineInputSchema.parse({
      name: 'Legacy Persistent',
      partnerId: 'alpha',
      persistentSession: true,
      prompt: 'Ping',
      scheduleKind: 'interval',
      intervalMs: 60_000,
    });
    assert.equal(persistentLegacy.conversationId, '');

    assert.throws(() =>
      CreateRoutineInputSchema.parse({
        name: 'Bound Missing Conv',
        partnerId: 'alpha',
        prompt: 'Ping',
        scheduleKind: 'interval',
        intervalMs: 60_000,
      }),
    );

    const patchParsed = UpdateRoutineInputSchema.parse({
      partnerId: 'beta',
      conversationId: 'conv_2',
      threadId: null,
      runMode: 'bound',
      cwd: null,
      modelOverride: null,
      effortLevel: 'medium',
      autoConversationId: 'conv_auto_1',
    });
    assert.equal(patchParsed.partnerId, 'beta');
    assert.equal(patchParsed.conversationId, 'conv_2');
    assert.equal(patchParsed.threadId, null);
    assert.equal(patchParsed.modelOverride, null);
    assert.equal(patchParsed.effortLevel, 'medium');
    assert.equal(patchParsed.autoConversationId, 'conv_auto_1');
  });

  it('(2) idempotently migrates legacy routines FK constraints, preserves script configs, and cascades sidecar rows', () => {
    const dir = createTempDir('mbot-t175-fk-');
    const dbPath = path.join(dir, 'legacy.sqlite');
    const db = new DatabaseSync(dbPath);
    cleanups.push(() => { if (db.isOpen) db.close(); });

    db.exec('PRAGMA foreign_keys = ON;');
    db.exec(`
      CREATE TABLE conversations (id TEXT PRIMARY KEY);
      CREATE TABLE threads (id TEXT PRIMARY KEY);
      CREATE TABLE routines (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        partner_id TEXT NOT NULL,
        harness TEXT NOT NULL,
        conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
        thread_id TEXT REFERENCES threads(id) ON DELETE CASCADE,
        prompt TEXT NOT NULL,
        schedule_kind TEXT NOT NULL,
        interval_ms INTEGER,
        cron_expr TEXT,
        enabled INTEGER NOT NULL DEFAULT 1,
        persistent_session INTEGER NOT NULL DEFAULT 0,
        silent_when_idle INTEGER NOT NULL DEFAULT 1,
        last_run_at TEXT,
        next_run_at TEXT,
        last_status TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      INSERT INTO conversations VALUES ('conv_1');
      INSERT INTO routines VALUES (
        'rtn_legacy', 'Legacy', 'alpha', 'agy', 'conv_1', NULL, 'hello',
        'interval', 60000, NULL, 1, 0, 1, NULL, NULL, NULL, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'
      );
    `);
    const scriptStore = new RoutineScriptStore(db);
    scriptStore.upsert('rtn_legacy', {
      executionMode: 'script',
      scriptConfig: { command: 'echo ok', timeoutMs: 5000 },
      updatedAt: '2026-01-01T00:00:00.000Z',
    });

    const fkBefore = db.prepare('PRAGMA foreign_key_list(routines)').all() as Array<{ from?: string }>;
    assert.ok(fkBefore.some((r) => r.from === 'conversation_id'));

    const runtimeStore = new RoutineRuntimeStore(db);
    const fkAfter = db.prepare('PRAGMA foreign_key_list(routines)').all() as Array<{ from?: string }>;
    assert.equal(fkAfter.length, 0);

    // Idempotent second instantiation
    const runtimeStore2 = new RoutineRuntimeStore(db);
    assert.equal(scriptStore.get('rtn_legacy')?.scriptConfig?.command, 'echo ok');

    // Empty conversation_id insert succeeds under PRAGMA foreign_keys = ON
    db.exec(`
      INSERT INTO routines VALUES (
        'rtn_fresh', 'Fresh', 'alpha', 'agy', '', NULL, 'scan',
        'interval', 60000, NULL, 1, 0, 1, NULL, NULL, NULL, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'
      );
    `);
    runtimeStore2.upsert('rtn_fresh', {
      runMode: 'fresh',
      cwd: '/tmp/work',
      modelOverride: 'gemini-2.5-pro',
      effortLevel: 'high',
      autoConversationId: 'conv_auto',
    });

    const hydratedLegacy = runtimeStore2.hydrate({
      id: 'rtn_legacy', name: 'Legacy', partnerId: 'alpha', harness: 'agy', conversationId: 'conv_1', threadId: null,
      prompt: 'hello', scheduleKind: 'interval', intervalMs: 60000, enabled: true, persistentSession: false, silentWhenIdle: true,
      createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
    });
    assert.equal(hydratedLegacy.runMode, 'bound');
    assert.equal(runtimeStore2.get('rtn_fresh')?.runMode, 'fresh');

    // Cascade delete on routines removes sidecar rows
    db.prepare('DELETE FROM routines WHERE id = ?').run('rtn_fresh');
    assert.equal(runtimeStore2.get('rtn_fresh'), undefined);
    db.prepare('DELETE FROM routines WHERE id = ?').run('rtn_legacy');
    assert.equal(scriptStore.get('rtn_legacy'), undefined);
  });

  it('(3) auto-pauses bound routine on missing/trashed conversation with bound_conversation_missing without crashing tick()', async () => {
    const root = createTempDir('mbot-t175-bound-');
    const stateDir = path.join(root, '.mbot');
    const partnersRootDir = path.join(root, 'partners');
    seedPartnerDir(partnersRootDir, 'alpha');
    const openRequests: OpenPartnerSessionRequest[] = [];

    const service = new MbotDaemonService({
      dbPath: path.join(stateDir, 'daemon.sqlite'),
      stateDir,
      workspaceRoot: root,
      partnersRootDir,
      brokerMode: 'in-process',
      autoStartScheduler: false,
      adapters: { agy: createRecordingAdapter('agy', openRequests) },
    });
    cleanups.push(() => service.close({ killSessions: true }));

    await service.reloadPartners();
    const conv = await service.createConversation({
      id: 'conv_bound_trash',
      kind: 'dm',
      title: 'Bound DM',
      cwd: root,
      members: [{ partnerId: 'alpha' }],
    });

    const routine = service.createRoutine({
      id: 'rtn_bound_guard',
      name: 'Bound Guard',
      partnerId: 'alpha',
      conversationId: conv.id,
      prompt: 'Check status',
      scheduleKind: 'interval',
      intervalMs: 1_000,
    });
    assert.equal(routine.runMode, 'bound');

    // Trash conversation (immediately disables bound routine)
    await service.deleteConversation(conv.id, { permanent: false });
    const disabledOnTrash = service.listRoutines().find((r) => r.id === routine.id)!;
    assert.equal(disabledOnTrash.enabled, false);
    assert.equal(disabledOnTrash.nextRunAt, undefined);
    // Re-enable & force due in the past to verify scheduler.tick() bound-missing safety guard
    service.store.updateRoutine(routine.id, { enabled: true, nextRunAt: '2020-01-01T00:00:00.000Z' });

    const events: DaemonStreamEnvelope[] = [];
    const unsub = service.subscribeStream((env) => events.push(env));

    await service.scheduler.tick(new Date('2026-01-01T00:00:00.000Z'));
    unsub();

    const updated = service.listRoutines().find((r) => r.id === routine.id)!;
    assert.equal(updated.enabled, false);
    assert.equal(updated.lastStatus, 'bound_conversation_missing');
    assert.equal(updated.nextRunAt, undefined);
    assert.equal(openRequests.length, 0);
    assert.ok(events.some((e) => e.payload.type === 'routine_triggered' && e.payload.routineId === routine.id));
  });

  it('(4) handles persistent auto-create, reuse, trashed recovery, and fresh per-run DM creation with custom cwd', async () => {
    const root = createTempDir('mbot-t175-modes-');
    const customCwd = createTempDir('mbot-t175-cwd-');
    const stateDir = path.join(root, '.mbot');
    const partnersRootDir = path.join(root, 'partners');
    seedPartnerDir(partnersRootDir, 'alpha');
    const openRequests: OpenPartnerSessionRequest[] = [];

    const service = new MbotDaemonService({
      dbPath: path.join(stateDir, 'daemon.sqlite'),
      stateDir,
      workspaceRoot: root,
      partnersRootDir,
      brokerMode: 'in-process',
      autoStartScheduler: false,
      adapters: { agy: createRecordingAdapter('agy', openRequests) },
    });
    cleanups.push(() => service.close({ killSessions: true }));

    await service.reloadPartners();
    const events: DaemonStreamEnvelope[] = [];
    const unsub = service.subscribeStream((env) => events.push(env));

    // Persistent mode: auto-creates 1:1 DM, reuses it, and recovers when trashed
    const persistent = service.createRoutine({
      id: 'rtn_persist',
      name: 'Persistent Digest',
      partnerId: 'alpha',
      runMode: 'persistent',
      cwd: customCwd,
      modelOverride: 'gemini-2.5-pro',
      effortLevel: 'high',
      prompt: 'Run digest',
      scheduleKind: 'interval',
      intervalMs: 60_000,
      silentWhenIdle: false,
    });
    assert.equal(persistent.runMode, 'persistent');
    assert.equal(persistent.conversationId, '');

    const pRun1 = await service.triggerRoutineNow(persistent.id);
    const autoId1 = pRun1.routine.autoConversationId;
    assert.ok(autoId1);
    const conv1 = service.getConversation(autoId1)!;
    assert.equal(conv1.kind, 'dm');
    assert.equal(conv1.title, '[定时] Persistent Digest');
    assert.equal(conv1.cwd, customCwd);
    assert.equal(conv1.runtimeConfig?.modelOverride, 'gemini-2.5-pro');
    assert.equal(conv1.runtimeConfig?.effortLevel, 'high');
    assert.ok(events.some((e) => e.payload.type === 'conversation_upserted' && e.payload.conversation.id === autoId1));

    const pRun2 = await service.triggerRoutineNow(persistent.id);
    assert.equal(pRun2.routine.autoConversationId, autoId1);

    // Trash persistent conversation -> next run auto-recovers with a brand new DM
    await service.deleteConversation(autoId1, { permanent: false });
    const pRun3 = await service.triggerRoutineNow(persistent.id);
    const autoId2 = pRun3.routine.autoConversationId;
    assert.ok(autoId2 && autoId2 !== autoId1);
    assert.equal(service.getConversation(autoId2)?.title, '[定时] Persistent Digest');

    // Fresh mode: creates a new stamped 1:1 DM on every trigger
    const fresh = service.createRoutine({
      id: 'rtn_fresh',
      name: 'Fresh Audit',
      partnerId: 'alpha',
      runMode: 'fresh',
      prompt: 'Audit now',
      scheduleKind: 'interval',
      intervalMs: 60_000,
      silentWhenIdle: false,
    });
    const fRun1 = await service.triggerRoutineNow(fresh.id);
    const fConvId1 = fRun1.routine.autoConversationId!;
    assert.ok(fConvId1);
    const fConv1 = service.getConversation(fConvId1)!;
    assert.match(fConv1.title, /^\[定时\] Fresh Audit · \d{2}-\d{2} \d{2}:\d{2}$/);
    assert.equal(fConv1.cwd, root);

    const fRun2 = await service.triggerRoutineNow(fresh.id);
    const fConvId2 = fRun2.routine.autoConversationId!;
    assert.ok(fConvId2 && fConvId2 !== fConvId1);
    assert.equal(service.listRoutines().find((r) => r.id === fresh.id)?.autoConversationId, fConvId2);

    unsub();
  });

  it('(5) supports updateRoutine rebinding (partnerId/conversationId/threadId), modelOverride: null clearing, and smart-route/effort execution', async () => {
    const root = createTempDir('mbot-t175-rebind-');
    const stateDir = path.join(root, '.mbot');
    const partnersRootDir = path.join(root, 'partners');
    seedPartnerDir(partnersRootDir, 'alpha', 'agy');
    seedPartnerDir(partnersRootDir, 'beta', 'claude-code');
    const agyOpens: OpenPartnerSessionRequest[] = [];
    const ccOpens: OpenPartnerSessionRequest[] = [];

    new SmartRouteStore(stateDir).upsertRoute({
      id: 'fast-claude',
      name: 'Fast Claude Route',
      sources: [{ engine: 'claude-code', providerId: 'relay-t175', modelId: 'claude-sonnet-4-6' }],
    });

    const service = new MbotDaemonService({
      dbPath: path.join(stateDir, 'daemon.sqlite'),
      stateDir,
      workspaceRoot: root,
      partnersRootDir,
      brokerMode: 'in-process',
      autoStartScheduler: false,
      adapters: {
        agy: createRecordingAdapter('agy', agyOpens),
        'claude-code': createRecordingAdapter('claude-code', ccOpens),
      },
    });
    cleanups.push(() => service.close({ killSessions: true }));

    seedReadyRouteCredentials(service);
    await service.reloadPartners();

    const conv1 = await service.createConversation({
      id: 'conv_1',
      kind: 'group',
      title: 'Group 1',
      cwd: root,
      members: [{ partnerId: 'alpha' }, { partnerId: 'beta' }],
      modelOverride: 'gemini-2.5-flash',
      effortLevel: 'low',
    });
    const conv2 = await service.createConversation({
      id: 'conv_2',
      kind: 'group',
      title: 'Group 2',
      cwd: root,
      members: [{ partnerId: 'alpha' }, { partnerId: 'beta' }],
    });
    const rootMsg = await service.store.appendMessage({
      streamSeq: 1,
      conversationId: conv2.id,
      senderKind: 'user',
      senderId: 'operator',
      content: 'Thread root',
    });
    const thread2 = service.createThread({
      id: 'thr_2',
      conversationId: conv2.id,
      threadRootId: rootMsg.message.id,
      title: 'Branch 2',
    });

    assert.equal(normalizeRoutineModelOverride('smart-route:fast-claude'), 'route:fast-claude');
    assert.equal(normalizeRoutineModelOverride('   '), null);

    // Spy on sessionPool.dispatchAndWait to verify routeModelId normalization
    const dispatched: Array<Omit<DispatchScopeInput, 'deliveryMode'> & { deliveryMode?: string }> = [];
    const origDispatch = service.sessionPool.dispatchAndWait.bind(service.sessionPool);
    service.sessionPool.dispatchAndWait = async (input) => {
      dispatched.push(input);
      return origDispatch(input);
    };

    const routine = service.createRoutine({
      id: 'rtn_rebind',
      name: 'Rebindable Routine',
      partnerId: 'alpha',
      conversationId: conv1.id,
      modelOverride: 'smart-route:fast-claude',
      effortLevel: 'high',
      prompt: 'Run check',
      scheduleKind: 'interval',
      intervalMs: 60_000,
      silentWhenIdle: false,
    });

    await service.triggerRoutineNow(routine.id);
    assert.equal(dispatched[0]?.routeModelId, 'route:fast-claude');
    assert.equal(ccOpens.length, 1);
    assert.equal(ccOpens[0]?.modelOverride, 'claude-sonnet-4-6');
    assert.equal(ccOpens[0]?.effortLevel, 'high');
    // Unrelated user settings on bound conversation conv1 must not be corrupted!
    const conv1CfgAfter = service.store.getConversationRuntimeConfig(conv1.id);
    assert.equal(conv1CfgAfter?.modelOverride, 'gemini-2.5-flash');
    assert.equal(conv1CfgAfter?.effortLevel, 'low');

    // Rebind partnerId, conversationId, threadId, and clear modelOverride: null
    const rebound = service.updateRoutine(routine.id, {
      partnerId: 'beta',
      harness: 'claude-code',
      conversationId: conv2.id,
      threadId: thread2.id,
      modelOverride: null,
      effortLevel: null,
    });
    assert.equal(rebound.partnerId, 'beta');
    assert.equal(rebound.conversationId, conv2.id);
    assert.equal(rebound.threadId, thread2.id);
    assert.equal(rebound.modelOverride, null);
    assert.equal(rebound.effortLevel, null);

    // Persisted check via fresh listRoutines()
    const reloaded = service.listRoutines().find((r) => r.id === routine.id)!;
    assert.equal(reloaded.partnerId, 'beta');
    assert.equal(reloaded.conversationId, conv2.id);
    assert.equal(reloaded.threadId, thread2.id);
    assert.equal(reloaded.modelOverride, null);

    const conv2CfgBefore = service.store.getConversationRuntimeConfig(conv2.id);
    await service.triggerRoutineNow(routine.id);
    assert.equal(dispatched[1]?.conversationId, conv2.id);
    assert.equal(dispatched[1]?.threadId, thread2.id);
    assert.equal(dispatched[1]?.partnerId, 'beta');
    assert.equal(dispatched[1]?.routeModelId, undefined);
    // conv2 runtimeConfig remains untouched after bound routine run with cleared modelOverride/effortLevel
    assert.deepEqual(service.store.getConversationRuntimeConfig(conv2.id), conv2CfgBefore);
  });
});
