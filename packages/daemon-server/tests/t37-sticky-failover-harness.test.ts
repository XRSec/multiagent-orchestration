/**
 * Purpose: Unit & integration tests for Pillar 3 sticky AGY account binding, controlled rebind, model-aware failover, and managed child harness AGY pool isolation.
 * Context: Verifies persistence in SQLite partner_thread_sessions, cold re-open/restart affinity, model-weight rebind, 429 failover without Neon->student-pro leak, and ManagedHarnessManager lease lifecycle.
 * Exports/Usage: Executed via `node --test packages/daemon-server/tests/t37-sticky-failover-harness.test.ts`.
 * Prerequisites: Node >= 22.18.0, @multiagent/agent-bridge, and ../src/index.ts.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import type { SessionRunnerBrokerClient } from '@multiagent/agent-bridge';
import type {
  HarnessAdapter,
  HarnessSessionHandle,
  NormalizedTurnEvent,
  OpenPartnerSessionRequest,
} from '@multiagent/agent-bridge/contracts';
import {
  createMbotDaemon,
  DaemonSqliteStore,
  EngineService,
  ManagedHarnessManager,
  PartnerSessionPool,
  resolveAccountAgyAuthPaths,
  type StoredAntigravityToken,
} from '../src/index.ts';
import { ManagedHarnessStore } from '../src/db/managed-harness-store.ts';
import { resolveMbotAgyApiHomeDir } from '../src/engines/harness-runtime-isolation.ts';
import { canAttemptAgyAccountFailover, tryExecuteAgyAccountFailover } from '../src/orchestrator/agy-account-failover.ts';
import { resolveManagedHarnessModelAndEnv } from '../src/orchestrator/managed-harness-helpers.ts';

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function makeSandbox() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mbot-t37-sticky-'));
  tempDirs.push(root);
  const stateDir = path.join(root, '.mbot');
  const partnersRootDir = path.join(root, 'partners');
  const binDir = path.join(root, 'bin');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(partnersRootDir, { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });
  fs.writeFileSync(path.join(binDir, 'agy'), '#!/bin/sh\necho "1.5.22"\n', { mode: 0o755 });
  return { root, stateDir, partnersRootDir, binDir, dbPath: path.join(stateDir, 'daemon.sqlite') };
}

function makeToken(refreshToken: string, email: string): StoredAntigravityToken {
  return {
    auth_method: 'consumer',
    id_token_email: email,
    token: { access_token: '', token_type: 'Bearer', refresh_token: refreshToken, expiry: '1970-01-01T00:00:00Z' },
  };
}

function writePartnerFixture(partnersRootDir: string, partnerId = 'coder', defaultModel = 'gemini-4-neon'): void {
  const dir = path.join(partnersRootDir, partnerId);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'manifest.json'),
    JSON.stringify({
      id: partnerId,
      name: 'Coder',
      description: 'Writes code',
      defaultHarness: 'agy',
      modelTier: 'pro',
      defaultModel,
      nativeTools: [],
      mcpServers: [],
    }),
    'utf8',
  );
  fs.writeFileSync(path.join(dir, 'SOUL.md'), '# Coder\nSolve tasks cleanly.\n', 'utf8');
}

function createScriptedAgyAdapter(options?: { failFirstQuota?: boolean }) {
  const openRequests: OpenPartnerSessionRequest[] = [];
  let seqSeed = 0;
  const adapter: HarnessAdapter = {
    id: 'agy',
    async openSession(request: OpenPartnerSessionRequest): Promise<HarnessSessionHandle> {
      openRequests.push(request);
      const idx = ++seqSeed;
      const sessionId = `t37_sess_${idx}`;
      const listeners = new Set<(ev: NormalizedTurnEvent) => void>();
      let seq = 0;
      let turnSeq = 0;
      let state: 'idle' | 'running' | 'closed' = 'idle';
      const emit = (ev: DistributiveOmit<NormalizedTurnEvent, 'seq'>) => {
        const stamped = { ...ev, seq: ++seq } as NormalizedTurnEvent;
        for (const fn of [...listeners]) fn(stamped);
      };
      return {
        sessionId,
        externalSessionId: request.resumeExternalSessionId ?? `ext_${sessionId}`,
        partnerId: request.artifact.partnerId,
        harness: 'agy',
        snapshot: request.artifact.snapshot,
        getState: () => ({
          sessionId, partnerId: request.artifact.partnerId, harness: 'agy', cwd: request.cwd, state, latestSeq: seq,
          runtimeEpochSha256: request.artifact.snapshot.runtimeEpochSha256, driftDetected: false, updatedAt: new Date().toISOString(),
        }),
        async sendPrompt({ turnId, text }) {
          const tid = turnId ?? `turn_${++turnSeq}`;
          state = 'running';
          queueMicrotask(() => {
            if (state === 'closed') return;
            emit({ kind: 'turn_started', sessionId, partnerId: request.artifact.partnerId, timestamp: new Date().toISOString(), turnId: tid, promptText: text });
            if (options?.failFirstQuota && idx === 1) {
              state = 'idle';
              emit({ kind: 'turn_error', sessionId, partnerId: request.artifact.partnerId, timestamp: new Date().toISOString(), turnId: tid, code: 'QUOTA', message: '429 resource_exhausted' });
              return;
            }
            state = 'idle';
            emit({ kind: 'text_delta', sessionId, partnerId: request.artifact.partnerId, timestamp: new Date().toISOString(), turnId: tid, delta: `ok:${text}` });
            emit({ kind: 'turn_completed', sessionId, partnerId: request.artifact.partnerId, timestamp: new Date().toISOString(), turnId: tid, stopReason: 'end_turn' });
          });
          return { turnId: tid };
        },
        async steer() { return { outcome: 'fallback_queued', reason: 'INPUT_BOUNDARY_BUSY' }; },
        async respondPermission() {},
        async updateSessionConfig() {},
        async abort() { state = 'idle'; },
        async close() { state = 'closed'; listeners.clear(); },
        subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
      };
    },
  };
  return { adapter, openRequests };
}

function seedAccounts(engineService: EngineService) {
  const pool = engineService.agyAccountPool;
  const ultra1 = pool.upsertImportedAccount({ token: makeToken('1//0u1', 'ultra1@example.com'), subscriptionTier: 'Google AI Ultra' }, { setDefault: true }).account;
  const ultra2 = pool.upsertImportedAccount({ token: makeToken('1//0u2', 'ultra2@example.com'), subscriptionTier: 'Google AI Ultra' }).account;
  const studentPro = pool.upsertImportedAccount({ token: makeToken('1//0sp', 'student@example.com'), subscriptionTier: 'Google AI Student Pro' }).account;
  pool.updateAllocations({
    strategy: 'model-weighted',
    accounts: [
      { id: ultra1.id, plan: 'ultra' },
      { id: ultra2.id, plan: 'ultra' },
      { id: studentPro.id, plan: 'student-pro' },
    ],
  });
  return { pool, ultra1, ultra2, studentPro };
}

describe('Pillar 3 & Managed Child Harness AGY Pool Tests', () => {
  it('Test 1: persists sticky agy_account_id and reuses same account across turns, idle close, and daemon restart', async () => {
    const sb = makeSandbox();
    writePartnerFixture(sb.partnersRootDir, 'coder', 'gemini-4-neon');
    const rig = createScriptedAgyAdapter();
    const daemon = createMbotDaemon({
      workspaceRoot: sb.root, stateDir: sb.stateDir, partnersRootDir: sb.partnersRootDir, dbPath: sb.dbPath,
      host: '127.0.0.1', port: 0, autoStartScheduler: false, webUiDistDir: false, brokerMode: 'in-process',
      adapters: { agy: rig.adapter }, engineServiceOptions: { binaryOptions: { env: { PATH: sb.binDir } } },
    });

    let boundAccountId: string;
    let firstExtId: string | undefined;
    try {
      await daemon.start();
      await daemon.service.createConversation({ id: 'conv_t37_1', kind: 'dm', title: 'Sticky', cwd: sb.root, partnerIds: ['coder'] });
      const pool = daemon.service.engineService.agyAccountPool;
      const ultra1 = pool.upsertImportedAccount({ token: makeToken('1//0u1', 'ultra1@example.com'), subscriptionTier: 'Google AI Ultra' }, { setDefault: true }).account;
      const ultra2 = pool.upsertImportedAccount({ token: makeToken('1//0u2', 'ultra2@example.com'), subscriptionTier: 'Google AI Ultra' }).account;
      pool.updatePoolStrategy('model-weighted');

      const s1 = await daemon.service.sessionPool.ensureScopeSession({
        conversationId: 'conv_t37_1', threadId: null, partnerId: 'coder', harness: 'agy', cwd: sb.root,
      });
      boundAccountId = s1.agyAccountId!;
      assert.ok(boundAccountId === ultra1.id || boundAccountId === ultra2.id);

      const persisted1 = daemon.service.store.getPartnerScopeSession('conv_t37_1', null, 'coder');
      assert.equal(persisted1?.agyAccountId, boundAccountId);
      firstExtId = persisted1?.externalSessionId;
      assert.ok(firstExtId);

      // Turn 2 reuses cached scope session & same account
      const s2 = await daemon.service.sessionPool.ensureScopeSession({
        conversationId: 'conv_t37_1', threadId: null, partnerId: 'coder', harness: 'agy', cwd: sb.root,
      });
      assert.equal(s2.agyAccountId, boundAccountId);
      assert.equal(rig.openRequests.length, 1);

      // Simulate idle release (closeScopeSession) + cold re-open
      await daemon.service.sessionPool.closeScopeSession(s2.scopeKey);
      assert.equal(pool.getActiveLeases(boundAccountId), 0);

      const s3 = await daemon.service.sessionPool.ensureScopeSession({
        conversationId: 'conv_t37_1', threadId: null, partnerId: 'coder', harness: 'agy', cwd: sb.root,
      });
      assert.equal(s3.agyAccountId, boundAccountId);
      assert.equal(rig.openRequests.length, 2);
      assert.equal(rig.openRequests[1].resumeExternalSessionId, firstExtId);
    } finally {
      await daemon.stop({ shutdownSessions: true, killSessions: true });
    }

    // Simulate fresh daemon/PartnerSessionPool sharing the same SQLite store
    const rig2 = createScriptedAgyAdapter();
    const store2 = new DaemonSqliteStore(sb.dbPath);
    const engine2 = new EngineService({ stateDir: sb.stateDir, workspaceRoot: sb.root, binaryOptions: { env: { PATH: sb.binDir } } });
    const pool2 = new PartnerSessionPool({
      store: store2, workspaceRoot: sb.root, stateDir: sb.stateDir, partnersRootDir: sb.partnersRootDir,
      brokerMode: 'in-process', adapters: { agy: rig2.adapter }, engineService: engine2,
      emitStreamEvent: (ev) => ({ seq: 1, timestamp: new Date().toISOString(), ...ev }),
      appendChatMessage: (m) => ({
        message: { rowId: 1, id: 'm1', streamSeq: 1, conversationId: m.conversationId, threadId: m.threadId ?? null, senderKind: m.senderKind, senderId: m.senderId, content: m.content, mentions: [], createdAt: new Date().toISOString() },
        deduplicated: false,
      }),
    });
    try {
      const sRestart = await pool2.ensureScopeSession({
        conversationId: 'conv_t37_1', threadId: null, partnerId: 'coder', harness: 'agy', cwd: sb.root,
      });
      assert.equal(sRestart.agyAccountId, boundAccountId);
      assert.equal(rig2.openRequests[0].resumeExternalSessionId, firstExtId);
    } finally {
      await pool2.closeAll({ shutdownSessions: true, killSessions: true });
      store2.close();
    }
  });

  it('Test 2: performs controlled rebind on pause/cooldown and model weight===0 without leaking stale externalSessionId', async () => {
    const sb = makeSandbox();
    writePartnerFixture(sb.partnersRootDir, 'coder', 'gemini-4-hydrogen');
    const rig = createScriptedAgyAdapter();
    const daemon = createMbotDaemon({
      workspaceRoot: sb.root, stateDir: sb.stateDir, partnersRootDir: sb.partnersRootDir, dbPath: sb.dbPath,
      host: '127.0.0.1', port: 0, autoStartScheduler: false, webUiDistDir: false, brokerMode: 'in-process',
      adapters: { agy: rig.adapter }, engineServiceOptions: { binaryOptions: { env: { PATH: sb.binDir } } },
    });

    try {
      await daemon.start();
      const { pool, ultra1, ultra2, studentPro } = seedAccounts(daemon.service.engineService);
      await daemon.service.createConversation({ id: 'conv_t37_2a', kind: 'dm', title: 'Pause Rebind', cwd: sb.root, partnerIds: ['coder'], modelOverride: 'gemini-4-neon' });

      // Subtest 2a: bound Ultra account paused -> cold re-open switches & drops stale resumeExternalSessionId
      const s1 = await daemon.service.sessionPool.ensureScopeSession({
        conversationId: 'conv_t37_2a', threadId: null, partnerId: 'coder', harness: 'agy', cwd: sb.root,
      });
      const initialAcc = s1.agyAccountId!;
      assert.ok(initialAcc === ultra1.id || initialAcc === ultra2.id);
      const expectedFallback = initialAcc === ultra1.id ? ultra2.id : ultra1.id;

      await daemon.service.sessionPool.closeScopeSession(s1.scopeKey);
      pool.updateAccount(initialAcc, { paused: true });

      const s2 = await daemon.service.sessionPool.ensureScopeSession({
        conversationId: 'conv_t37_2a', threadId: null, partnerId: 'coder', harness: 'agy', cwd: sb.root,
      });
      assert.equal(s2.agyAccountId, expectedFallback);
      assert.equal(rig.openRequests[1].resumeExternalSessionId, undefined);
      assert.equal(daemon.service.store.getPartnerScopeSession('conv_t37_2a', null, 'coder')?.agyAccountId, expectedFallback);

      // Re-enable paused account for subtest 2b
      pool.updateAccount(initialAcc, { paused: false });
      await daemon.service.sessionPool.closeScopeSession(s2.scopeKey);

      // Subtest 2b: bound to student-pro on Hydrogen, switch model to Neon -> rebinds to Ultra & updates SQLite
      await daemon.service.createConversation({ id: 'conv_t37_2b', kind: 'dm', title: 'Model Rebind', cwd: sb.root, partnerIds: ['coder'], modelOverride: 'gemini-4-hydrogen' });
      const sh = await daemon.service.sessionPool.ensureScopeSession({
        conversationId: 'conv_t37_2b', threadId: null, partnerId: 'coder', harness: 'agy', cwd: sb.root,
      });
      assert.equal(sh.agyAccountId, studentPro.id);
      assert.equal(pool.getActiveLeases(studentPro.id), 1);

      await daemon.service.updateConversationRuntimeConfig('conv_t37_2b', { modelOverride: 'gemini-4-neon' });
      const sn = await daemon.service.sessionPool.ensureScopeSession({
        conversationId: 'conv_t37_2b', threadId: null, partnerId: 'coder', harness: 'agy', cwd: sb.root,
      });
      assert.notEqual(sn.agyAccountId, studentPro.id);
      assert.ok(sn.agyAccountId === ultra1.id || sn.agyAccountId === ultra2.id);
      assert.equal(pool.getActiveLeases(studentPro.id), 0);
      assert.equal(pool.getActiveLeases(sn.agyAccountId!), 1);
      assert.equal(rig.openRequests.at(-1)?.resumeExternalSessionId, undefined);
      assert.equal(daemon.service.store.getPartnerScopeSession('conv_t37_2b', null, 'coder')?.agyAccountId, sn.agyAccountId);
    } finally {
      await daemon.stop({ shutdownSessions: true, killSessions: true });
    }
  });

  it('Test 3: model-aware failover skips student-pro (neon:0) on Neon 429 and persists ultra-2', async () => {
    const sb = makeSandbox();
    writePartnerFixture(sb.partnersRootDir, 'coder', 'gemini-4-neon');
    const rig = createScriptedAgyAdapter();
    const daemon = createMbotDaemon({
      workspaceRoot: sb.root, stateDir: sb.stateDir, partnersRootDir: sb.partnersRootDir, dbPath: sb.dbPath,
      host: '127.0.0.1', port: 0, autoStartScheduler: false, webUiDistDir: false, brokerMode: 'in-process',
      adapters: { agy: rig.adapter }, engineServiceOptions: { binaryOptions: { env: { PATH: sb.binDir } } },
    });

    try {
      await daemon.start();
      const { pool, ultra1, ultra2, studentPro } = seedAccounts(daemon.service.engineService);
      await daemon.service.createConversation({ id: 'conv_t37_3', kind: 'dm', title: 'Failover', cwd: sb.root, partnerIds: ['coder'], modelOverride: 'gemini-4-neon' });

      const s1 = await daemon.service.sessionPool.ensureScopeSession({
        conversationId: 'conv_t37_3', threadId: null, partnerId: 'coder', harness: 'agy', cwd: sb.root,
        preferredAgyAccountId: ultra1.id,
      });
      assert.equal(s1.agyAccountId, ultra1.id);
      assert.equal(s1.modelOverride, 'gemini-4-neon');
      assert.equal(pool.getActiveLeases(ultra1.id), 1);

      // canAttemptAgyAccountFailover uses peek:true and respects modelOverride
      assert.equal(canAttemptAgyAccountFailover(s1, null, '429 rate limit exceeded', daemon.service.engineService), true);

      const handled = await tryExecuteAgyAccountFailover(
        {
          store: daemon.service.store,
          engineService: daemon.service.engineService,
          promptText: 'Continue neon task',
          closeScopeSession: (k) => daemon.service.sessionPool.closeScopeSession(k),
          ensureScopeSession: (i) => daemon.service.sessionPool.ensureScopeSession(i),
          startBackgroundTurn: () => {},
        },
        s1,
        '429 quota exceeded',
      );
      assert.equal(handled, true);
      assert.equal(pool.getActiveLeases(ultra1.id), 0);
      assert.equal(pool.getActiveLeases(ultra2.id), 1);
      assert.equal(pool.getActiveLeases(studentPro.id), 0);
      assert.equal(daemon.service.store.getPartnerScopeSession('conv_t37_3', null, 'coder')?.agyAccountId, ultra2.id);
    } finally {
      await daemon.stop({ shutdownSessions: true, killSessions: true });
    }
  });

  it('Test 4: resolves AGY pool isolation for spawn_harness without HOME overwrite and cleans up leases on completion/abort/failure', async () => {
    // Part A: Unit-level routing assertions on an isolated EngineService (does not pollute manager's pool counter)
    const unitSb = makeSandbox();
    const unitEngine = new EngineService({ stateDir: unitSb.stateDir, workspaceRoot: unitSb.root, binaryOptions: { env: { PATH: unitSb.binDir } } });
    const { studentPro: unitStudentPro } = seedAccounts(unitEngine);

    const modelInfo = resolveManagedHarnessModelAndEnv({
      harness: 'agy',
      model: 'gemini-4-hydrogen',
      smartRoutes: [],
      engineService: unitEngine,
    });
    assert.equal(modelInfo.providerId, 'antigravity-oauth');
    assert.equal(modelInfo.agyAccountId, unitStudentPro.id);
    assert.equal(modelInfo.geminiDir, resolveAccountAgyAuthPaths(unitSb.stateDir, unitStudentPro.id).geminiDir);
    assert.equal(modelInfo.appDataDir, 'antigravity-cli');
    assert.equal(modelInfo.extraEnv?.AGY_CLI_FORCE_FILE_TOKEN_STORAGE, '1');
    assert.equal('HOME' in (modelInfo.extraEnv ?? {}), false);

    // (c) Custom providerId bypasses resolveAgyLaunchIsolation
    await unitEngine.upsertAgyApiProvider({
      id: 'custom-agy-relay',
      name: 'Custom Relay',
      baseUrl: 'https://relay.example.com',
      apiKey: 'secret-relay-key',
      enabled: true,
    });
    let isolationCalls = 0;
    const origResolveIsolation = unitEngine.resolveAgyLaunchIsolation.bind(unitEngine);
    unitEngine.resolveAgyLaunchIsolation = (...args) => {
      isolationCalls += 1;
      return origResolveIsolation(...args);
    };
    const customApiInfo = resolveManagedHarnessModelAndEnv({
      harness: 'agy',
      providerId: 'custom-agy-relay',
      model: 'gemini-4-hydrogen',
      smartRoutes: [],
      engineService: unitEngine,
    });
    assert.equal(isolationCalls, 0);
    assert.equal(customApiInfo.providerId, 'custom-agy-relay');
    assert.equal(customApiInfo.agyAccountId, undefined);
    assert.equal(customApiInfo.geminiDir, resolveMbotAgyApiHomeDir(unitSb.stateDir));
    assert.equal(customApiInfo.appDataDir, 'antigravity-cli');
    assert.equal(customApiInfo.extraEnv?.GEMINI_API_KEY, 'secret-relay-key');
    assert.equal(customApiInfo.extraEnv?.AGY_CLI_FORCE_FILE_TOKEN_STORAGE, '1');

    assert.throws(
      () => resolveManagedHarnessModelAndEnv({
        harness: 'agy',
        providerId: 'unconfigured-custom-provider',
        model: 'gemini-4-hydrogen',
        smartRoutes: [],
        engineService: unitEngine,
      }),
      /unavailable or disabled/,
    );
    assert.equal(isolationCalls, 0);

    // (d) model: 'inherit' falls back cleanly instead of leaking 'inherit'
    const inheritInfo = resolveManagedHarnessModelAndEnv({
      harness: 'agy',
      model: '  InHeRiT ',
      smartRoutes: [],
      engineService: unitEngine,
    });
    assert.equal(inheritInfo.requestedModel, null);
    assert.equal(inheritInfo.modelSource, 'harness-default');
    assert.notEqual(inheritInfo.resolvedModel.toLowerCase(), 'inherit');
    assert.equal(isolationCalls, 1);

    // Part B: Full ManagedHarnessManager integration on a fresh EngineService & pool
    const sb = makeSandbox();
    const engineService = new EngineService({ stateDir: sb.stateDir, workspaceRoot: sb.root, binaryOptions: { env: { PATH: sb.binDir } } });
    const { pool, ultra1, ultra2, studentPro } = seedAccounts(engineService);

    const sqliteStore = new DaemonSqliteStore(sb.dbPath);
    const managedStore = new ManagedHarnessStore(sqliteStore.db);
    const nowIso = new Date().toISOString();
    sqliteStore.createConversation({
      id: 'conv_t37_4', kind: 'dm', replyMode: 'all', title: 'Child Harness', cwd: sb.root, keepAlive: false,
      members: [], createdAt: nowIso, updatedAt: nowIso,
    });

    const openedRequests: OpenPartnerSessionRequest[] = [];
    const controls: Array<{ emitCompleted: () => void }> = [];
    let failNextOpen = false;
    const mockBrokerClient = {
      async openSession(req: OpenPartnerSessionRequest): Promise<HarnessSessionHandle> {
        openedRequests.push(req);
        if (failNextOpen) throw new Error('Simulated broker open failure');
        const listeners = new Set<(ev: NormalizedTurnEvent) => void>();
        let seq = 0;
        let state: 'idle' | 'running' | 'closed' = 'idle';
        const emit = (ev: DistributiveOmit<NormalizedTurnEvent, 'seq'>) => {
          const stamped = { ...ev, seq: ++seq } as NormalizedTurnEvent;
          for (const fn of [...listeners]) fn(stamped);
        };
        controls.push({
          emitCompleted: () => {
            state = 'idle';
            emit({ kind: 'turn_completed', sessionId: req.daemonSessionId!, partnerId: req.artifact.partnerId, timestamp: new Date().toISOString(), turnId: 't1', stopReason: 'end_turn' });
          },
        });
        return {
          sessionId: req.daemonSessionId!,
          externalSessionId: `ext_${req.daemonSessionId}`,
          partnerId: req.artifact.partnerId,
          harness: 'agy',
          snapshot: req.artifact.snapshot,
          getState: () => ({
            sessionId: req.daemonSessionId!, partnerId: req.artifact.partnerId, harness: 'agy', cwd: req.cwd, state, latestSeq: seq,
            runtimeEpochSha256: req.artifact.snapshot.runtimeEpochSha256, driftDetected: false, updatedAt: new Date().toISOString(),
          }),
          async sendPrompt() { state = 'running'; return { turnId: 't1' }; },
          async steer() { return { outcome: 'injected' }; },
          async respondPermission() {},
          async updateSessionConfig() {},
          async abort() { state = 'idle'; },
          async close() { state = 'closed'; listeners.clear(); },
          subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
        };
      },
    } as unknown as SessionRunnerBrokerClient;

    const manager = new ManagedHarnessManager({
      managedStore,
      sqliteStore,
      workspaceRoot: sb.root,
      getBrokerClient: async () => mockBrokerClient,
      emitStreamEvent: (ev) => ({ seq: 1, timestamp: new Date().toISOString(), ...ev }),
      engineService,
    });

    try {
      // (a) & (b) Fresh pool routes hydrogen to studentPro, forwards isolation, tracks & releases lease on completion
      let managerIsolationCalls = 0;
      const origManagerResolve = engineService.resolveAgyLaunchIsolation.bind(engineService);
      engineService.resolveAgyLaunchIsolation = (...args) => {
        managerIsolationCalls += 1;
        return origManagerResolve(...args);
      };

      const run1 = await manager.spawnManagedHarness({
        parentConversationId: 'conv_t37_4', harness: 'agy', model: 'gemini-4-hydrogen', role: 'scout', title: 'Hydrogen Task', prompt: 'Task 1',
      });
      assert.equal(managerIsolationCalls, 1);
      assert.equal(run1.providerId, 'antigravity-oauth');
      assert.equal(run1.agyAccountId, studentPro.id);
      assert.equal(pool.getActiveLeases(studentPro.id), 1);
      assert.equal(openedRequests[0].geminiDir, resolveAccountAgyAuthPaths(sb.stateDir, studentPro.id).geminiDir);
      assert.equal(openedRequests[0].appDataDir, 'antigravity-cli');
      assert.equal(openedRequests[0].extraEnv?.AGY_CLI_FORCE_FILE_TOKEN_STORAGE, '1');
      assert.equal('HOME' in (openedRequests[0].extraEnv ?? {}), false);

      // Dedupe hit must NOT call resolveAgyLaunchIsolation or increment pool dispatch counters
      const dupRun = await manager.spawnManagedHarness({
        parentConversationId: 'conv_t37_4', harness: 'agy', model: 'gemini-4-hydrogen', role: 'scout', title: 'Hydrogen Task', prompt: 'Task 1 retry',
      });
      assert.equal(dupRun.runId, run1.runId);
      assert.equal(openedRequests.length, 1);
      assert.equal(managerIsolationCalls, 1);
      assert.equal(pool.getActiveLeases(studentPro.id), 1);

      controls[0].emitCompleted();
      await manager.waitManagedHarnesses([run1.runId], 2_000);
      assert.equal(pool.getActiveLeases(studentPro.id), 0);

      // 2. Abort releases lease
      const run2 = await manager.spawnManagedHarness({
        parentConversationId: 'conv_t37_4', harness: 'agy', model: 'gemini-4-hydrogen', role: 'scout', prompt: 'Task 2',
      });
      assert.ok(run2.agyAccountId);
      assert.equal(pool.getActiveLeases(run2.agyAccountId!), 1);
      await manager.abortManagedHarness(run2.runId);
      assert.equal(pool.getActiveLeases(run2.agyAccountId!), 0);

      // 3. Open failure releases lease cleanly across all accounts
      failNextOpen = true;
      await assert.rejects(() =>
        manager.spawnManagedHarness({
          parentConversationId: 'conv_t37_4', harness: 'agy', model: 'gemini-4-hydrogen', role: 'scout', prompt: 'Task 3',
        }),
      );
      for (const id of [ultra1.id, ultra2.id, studentPro.id]) {
        assert.equal(pool.getActiveLeases(id), 0);
      }
    } finally {
      await manager.closeAll({ killSessions: true });
      sqliteStore.close();
    }
  });
});
