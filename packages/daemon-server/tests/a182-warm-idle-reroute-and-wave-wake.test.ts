/**
 * Purpose: Integration tests for Phase 1 Warm-Idle Pool, 3-Tier Smart Reroute Continuation, Default Wake, 6K Output, and Wave Aggregation.
 * Context: Exercises ManagedHarnessManager, ManagedHarnessIdlePool, HarnessCompletionWake, EngineService.agyAccountPool, and CodemodeHarnessTools end-to-end.
 * Exports/Usage: Executed via `node --test packages/daemon-server/tests/a182-warm-idle-reroute-and-wave-wake.test.ts`.
 * Prerequisites: Node >= 22.18.0 ESM (erasableSyntaxOnly), @multiagent/agent-bridge, ../src/index.ts, ./helpers/broker-cleanup.ts.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import {
  createCodemodeHarnessTools,
  type SessionRunnerBrokerClient,
} from '@multiagent/agent-bridge';
import type {
  HarnessAdapter,
  HarnessId,
  HarnessSessionHandle,
  NormalizedTurnEvent,
  OpenPartnerSessionRequest,
} from '@multiagent/agent-bridge/contracts';
import {
  MbotDaemonService,
  type ManagedHarnessRunRecord,
  type StoredAntigravityToken,
} from '../src/index.ts';
import { ManagedHarnessStore } from '../src/db/managed-harness-store.ts';
import { DaemonSqliteStore } from '../src/db/sqlite-store.ts';
import { EngineService } from '../src/engines/engine-service.ts';
import { ManagedHarnessManager } from '../src/orchestrator/managed-harness-manager.ts';
import { runCleanups } from './helpers/broker-cleanup.ts';

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  await runCleanups(cleanups);
});

function mkTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeAgyToken(id: string): StoredAntigravityToken {
  return {
    auth_method: 'consumer',
    id_token_email: `${id}@example.com`,
    token: {
      access_token: `ya29.${id}`,
      token_type: 'Bearer',
      refresh_token: `1//0${id}`,
      expiry: '1970-01-01T00:00:00Z',
    },
  };
}

function createPoolEngineService(accountIds: readonly string[], poolStrategy: 'order' | 'round-robin' = 'order'): {
  tmp: string;
  stateDir: string;
  engineService: EngineService;
} {
  const tmp = mkTempDir('a182-pool-');
  const stateDir = path.join(tmp, '.mbot');
  const binDir = path.join(tmp, 'bin');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });
  fs.writeFileSync(path.join(binDir, 'agy'), '#!/bin/sh\necho "1.5.22"\n', { mode: 0o755 });
  const engineService = new EngineService({ stateDir, workspaceRoot: tmp, binaryOptions: { env: { PATH: binDir } } });
  const pool = engineService.agyAccountPool;
  accountIds.forEach((id, idx) => {
    pool.upsertImportedAccount(
      { accountId: id, token: makeAgyToken(id), subscriptionTier: 'Google AI Pro' },
      { setDefault: idx === 0 },
    );
  });
  pool.updatePoolStrategy(poolStrategy);
  return { tmp, stateDir, engineService };
}

function setupPartnerWorkspace(root: string): { stateDir: string; dbPath: string; partnersRootDir: string } {
  const stateDir = path.join(root, '.mbot');
  const dbPath = path.join(stateDir, 'daemon.sqlite');
  const partnersRootDir = path.join(root, 'partners');
  const partnerDir = path.join(partnersRootDir, 'lead-alpha');
  fs.mkdirSync(partnerDir, { recursive: true });
  fs.writeFileSync(
    path.join(partnerDir, 'manifest.json'),
    JSON.stringify({
      id: 'lead-alpha',
      name: 'Lead Alpha',
      description: 'Phase 1 test lead',
      defaultHarness: 'claude-code',
      modelTier: 'flash',
      nativeTools: ['read_file', 'write_file'],
      skills: [],
      mcpServers: [],
    }),
  );
  fs.writeFileSync(path.join(partnerDir, 'SOUL.md'), 'Lead partner.\n');
  return { stateDir, dbPath, partnersRootDir };
}

interface SessionCtrl {
  readonly sessionId: string;
  readonly request: OpenPartnerSessionRequest;
  readonly promptHistory: string[];
  readonly configPatches: Array<Parameters<HarnessSessionHandle['updateSessionConfig']>[0]>;
  readonly subscribeAfterSeqs: number[];
  getLatestSeq(): number;
  finishCurrent(output?: string): void;
  failCurrent(code?: string, message?: string): void;
}

interface AdapterTracker {
  readonly openRequests: OpenPartnerSessionRequest[];
  readonly closedSessions: string[];
  readonly parentControls: SessionCtrl[];
  readonly childControls: SessionCtrl[];
}

function createControllableAdapter(
  harness: HarnessId,
  tracker: AdapterTracker,
  options?: {
    holdChild?: boolean;
    failHotSwitchOnSessions?: Set<string>;
  },
): HarnessAdapter {
  let seqNum = 0;
  return {
    id: harness,
    async openSession(request: OpenPartnerSessionRequest): Promise<HarnessSessionHandle> {
      seqNum += 1;
      const isChild = request.sessionRole === 'subagent';
      if (isChild) tracker.openRequests.push(request);
      const sessionId = request.daemonSessionId ?? request.sessionId ?? `${harness}-s-${seqNum}`;
      let evSeq = 0;
      let state: 'idle' | 'running' | 'closed' = 'idle';
      let activeTurnId: string | undefined;
      const listeners = new Set<(ev: NormalizedTurnEvent) => void>();
      const history: NormalizedTurnEvent[] = [];
      const promptHistory: string[] = [];
      const configPatches: Array<Parameters<HarnessSessionHandle['updateSessionConfig']>[0]> = [];
      const subscribeAfterSeqs: number[] = [];

      const emit = (partial: DistributiveOmit<NormalizedTurnEvent, 'seq' | 'sessionId' | 'partnerId' | 'timestamp'>) => {
        evSeq += 1;
        const full = {
          ...partial,
          seq: evSeq,
          sessionId,
          partnerId: request.artifact.partnerId,
          timestamp: new Date().toISOString(),
        } as NormalizedTurnEvent;
        history.push(full);
        for (const l of listeners) l(full);
      };

      const ctrl: SessionCtrl = {
        sessionId,
        request,
        promptHistory,
        configPatches,
        subscribeAfterSeqs,
        getLatestSeq: () => evSeq,
        finishCurrent(output = 'done') {
          const turnId = activeTurnId ?? `turn-${evSeq + 1}`;
          emit({ kind: 'text_delta', turnId, delta: output });
          state = 'idle';
          activeTurnId = undefined;
          emit({ kind: 'turn_completed', turnId, stopReason: 'end_turn', usage: { totalContextTokens: 64 } });
        },
        failCurrent(code = '500', message = 'simulated child error') {
          const turnId = activeTurnId ?? `turn-${evSeq + 1}`;
          state = 'idle';
          activeTurnId = undefined;
          emit({ kind: 'turn_error', turnId, code, message });
        },
      };
      if (isChild) tracker.childControls.push(ctrl);
      else tracker.parentControls.push(ctrl);

      return {
        sessionId,
        externalSessionId: `ext-${sessionId}`,
        partnerId: request.artifact.partnerId,
        harness,
        snapshot: request.artifact.snapshot,
        getState: () => ({
          sessionId,
          partnerId: request.artifact.partnerId,
          harness,
          cwd: request.cwd,
          state,
          ...(activeTurnId ? { activeTurnId } : {}),
          latestSeq: evSeq,
          runtimeEpochSha256: request.artifact.snapshot.runtimeEpochSha256,
          driftDetected: false,
          updatedAt: new Date().toISOString(),
        }),
        subscribe(listener, opts) {
          const afterSeq = opts?.afterSeq ?? 0;
          subscribeAfterSeqs.push(afterSeq);
          for (const past of history) {
            if (past.seq > afterSeq) listener(past);
          }
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
        async sendPrompt(input) {
          const turnId = input.turnId ?? `turn-${evSeq + 1}`;
          promptHistory.push(input.text);
          state = 'running';
          activeTurnId = turnId;
          emit({ kind: 'turn_started', turnId, promptText: input.text });
          if (!isChild || !options?.holdChild) {
            ctrl.finishCurrent(`ACK:${input.text}`);
          }
          return { turnId };
        },
        async steer() {
          return { outcome: 'injected' };
        },
        async respondPermission() {},
        async updateSessionConfig(patch) {
          if (options?.failHotSwitchOnSessions?.has(sessionId)) {
            throw new Error('hot switch unsupported');
          }
          configPatches.push(patch);
        },
        async abort() {
          state = 'idle';
          activeTurnId = undefined;
        },
        async close() {
          state = 'closed';
          listeners.clear();
          if (isChild && !tracker.closedSessions.includes(sessionId)) {
            tracker.closedSessions.push(sessionId);
          }
        },
      };
    },
  };
}

function createFakeBrokerClient(adapters: Partial<Record<HarnessId, HarnessAdapter>>): SessionRunnerBrokerClient {
  return {
    openSession(req: OpenPartnerSessionRequest) {
      const adapter = adapters[req.artifact.harness];
      if (!adapter) throw new Error(`Missing adapter for ${req.artifact.harness}`);
      return adapter.openSession(req);
    },
    listSessions: async () => [],
    attachSession: async () => { throw new Error('not needed'); },
    ping: async () => ({ ok: true }),
    closeClientOnly: async () => {},
    shutdownBroker: async () => {},
    request: async () => ({}),
  } as unknown as SessionRunnerBrokerClient;
}

async function waitForCondition(predicate: () => boolean, label: string, timeoutMs = 4_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error(`Timed out waiting for: ${label}`);
}

function createManagerFixture(options?: {
  accountIds?: readonly string[];
  idleTtlMs?: number;
  maxIdleHandles?: number;
  holdChild?: boolean;
}) {
  const { tmp, engineService } = createPoolEngineService(options?.accountIds ?? ['acct-1']);
  const sqliteStore = new DaemonSqliteStore(':memory:');
  cleanups.push(() => sqliteStore.close());
  const now = new Date().toISOString();
  sqliteStore.createConversation({
    id: 'conv-pool',
    kind: 'dm',
    title: 'Pool',
    replyMode: 'all',
    cwd: tmp,
    keepAlive: true,
    members: [{ conversationId: 'conv-pool', partnerId: 'lead-alpha', harness: 'agy', role: 'lead', position: 0, lastSeenSeq: 0 }],
    createdAt: now,
    updatedAt: now,
  });

  const tracker: AdapterTracker = { openRequests: [], closedSessions: [], parentControls: [], childControls: [] };
  const agyAdapter = createControllableAdapter('agy', tracker, { holdChild: options?.holdChild ?? true });
  const ccAdapter = createControllableAdapter('claude-code', tracker, { holdChild: options?.holdChild ?? true });
  const brokerClient = createFakeBrokerClient({ agy: agyAdapter, 'claude-code': ccAdapter });

  const manager = new ManagedHarnessManager({
    managedStore: new ManagedHarnessStore(sqliteStore.db),
    sqliteStore,
    workspaceRoot: tmp,
    engineService,
    getBrokerClient: async () => brokerClient,
    emitStreamEvent: () => ({ seq: 1, timestamp: new Date().toISOString(), payload: { type: 'daemon_ready' } } as never),
    idleTtlMs: options?.idleTtlMs,
    maxIdleHandles: options?.maxIdleHandles,
  });
  cleanups.push(() => manager.closeAll({ killSessions: true }));

  return { manager, engineService, tracker };
}

function createServiceFixture(options?: {
  accountIds?: readonly string[];
  holdChild?: boolean;
  failHotSwitchOnSessions?: Set<string>;
}) {
  const root = mkTempDir('a182-svc-');
  const { stateDir, dbPath, partnersRootDir } = setupPartnerWorkspace(root);
  const binDir = path.join(root, 'bin');
  fs.mkdirSync(binDir, { recursive: true });
  fs.writeFileSync(path.join(binDir, 'agy'), '#!/bin/sh\necho "1.5.22"\n', { mode: 0o755 });
  const tracker: AdapterTracker = { openRequests: [], closedSessions: [], parentControls: [], childControls: [] };
  const agyAdapter = createControllableAdapter('agy', tracker, {
    holdChild: options?.holdChild ?? true,
    failHotSwitchOnSessions: options?.failHotSwitchOnSessions,
  });
  const ccAdapter = createControllableAdapter('claude-code', tracker, {
    holdChild: options?.holdChild ?? true,
    failHotSwitchOnSessions: options?.failHotSwitchOnSessions,
  });
  const brokerClient = createFakeBrokerClient({ agy: agyAdapter, 'claude-code': ccAdapter });

  const service = new MbotDaemonService({
    dbPath,
    stateDir,
    workspaceRoot: root,
    partnersRootDir,
    brokerMode: 'in-process',
    adapters: { agy: agyAdapter, 'claude-code': ccAdapter },
    brokerClient,
    engineServiceOptions: { binaryOptions: { env: { PATH: binDir } } },
    enforceClaudeAvailability: false,
    autoStartScheduler: false,
    autoStartAgyUsageRefresher: false,
  });
  cleanups.push(() => service.close({ killSessions: true }));

  const accountIds = options?.accountIds ?? ['acct-1'];
  accountIds.forEach((id, idx) => {
    service.engineService.agyAccountPool.upsertImportedAccount(
      { accountId: id, token: makeAgyToken(id), subscriptionTier: 'Google AI Pro' },
      { setDefault: idx === 0 },
    );
  });
  service.engineService.agyAccountPool.updatePoolStrategy('order');

  return { root, service, engineService: service.engineService, tracker };
}

describe('Phase 1 (A182): Warm-Idle Pool, 3-Tier Smart Reroute, Default Wake, 6K Output, and Wave Aggregation', () => {
  it('(a) manages Warm-Idle Pool lifecycle: AGY lease release, fail/abort immediate close, LRU eviction, and TTL expiry', async () => {
    // 1. Completed run parks with warmIdle: true & releases AGY concurrency lease immediately; failed/aborted never park
    const f1 = createManagerFixture({ accountIds: ['acct-1'], maxIdleHandles: 2 });
    const rOk = await f1.manager.spawnManagedHarness({
      parentConversationId: 'conv-pool',
      parentPartnerId: 'lead-alpha',
      harness: 'agy',
      model: 'gemini-4-hydrogen',
      prompt: 'Complete cleanly',
      wait: false,
    });
    assert.equal(f1.engineService.agyAccountPool.getActiveLeases('acct-1'), 1);
    f1.tracker.childControls[0]!.finishCurrent('ok');
    await f1.manager.waitManagedHarnesses([rOk.runId], 2_000);
    assert.equal(f1.manager.getManagedHarness(rOk.runId)?.warmIdle, true);
    assert.equal(f1.engineService.agyAccountPool.getActiveLeases('acct-1'), 0);
    assert.equal(f1.tracker.closedSessions.includes(rOk.daemonSessionId), false);

    // Failed run does NOT park and closes immediately
    const rFail = await f1.manager.spawnManagedHarness({
      parentConversationId: 'conv-pool',
      parentPartnerId: 'lead-alpha',
      harness: 'agy',
      model: 'gemini-4-hydrogen',
      prompt: 'Fail cleanly',
      wait: false,
    });
    assert.equal(f1.engineService.agyAccountPool.getActiveLeases('acct-1'), 1);
    f1.tracker.childControls[1]!.failCurrent('500', 'boom');
    await f1.manager.waitManagedHarnesses([rFail.runId], 2_000);
    assert.equal(f1.manager.getManagedHarness(rFail.runId)?.status, 'failed');
    assert.equal(f1.manager.getManagedHarness(rFail.runId)?.warmIdle, undefined);
    assert.equal(f1.engineService.agyAccountPool.getActiveLeases('acct-1'), 0);
    assert.equal(f1.tracker.closedSessions.includes(rFail.daemonSessionId), true);

    // Aborted run does NOT park and closes immediately
    const rAbort = await f1.manager.spawnManagedHarness({
      parentConversationId: 'conv-pool',
      parentPartnerId: 'lead-alpha',
      harness: 'agy',
      model: 'gemini-4-hydrogen',
      prompt: 'Abort cleanly',
      wait: false,
    });
    assert.equal(f1.engineService.agyAccountPool.getActiveLeases('acct-1'), 1);
    await f1.manager.abortManagedHarness(rAbort.runId);
    assert.equal(f1.manager.getManagedHarness(rAbort.runId)?.status, 'aborted');
    assert.equal(f1.manager.getManagedHarness(rAbort.runId)?.warmIdle, undefined);
    assert.equal(f1.engineService.agyAccountPool.getActiveLeases('acct-1'), 0);
    assert.equal(f1.tracker.closedSessions.includes(rAbort.daemonSessionId), true);

    // 2. LRU eviction (maxIdleHandles: 2): parking 3rd completed run evicts and closes 1st
    const r2 = await f1.manager.spawnManagedHarness({
      parentConversationId: 'conv-pool',
      parentPartnerId: 'lead-alpha',
      harness: 'agy',
      model: 'gemini-4-hydrogen',
      prompt: 'Park 2',
      wait: false,
    });
    f1.tracker.childControls[3]!.finishCurrent('ok-2');
    await f1.manager.waitManagedHarnesses([r2.runId], 2_000);
    assert.equal(f1.manager.getManagedHarness(rOk.runId)?.warmIdle, true);
    assert.equal(f1.manager.getManagedHarness(r2.runId)?.warmIdle, true);

    const r3 = await f1.manager.spawnManagedHarness({
      parentConversationId: 'conv-pool',
      parentPartnerId: 'lead-alpha',
      harness: 'agy',
      model: 'gemini-4-hydrogen',
      prompt: 'Park 3',
      wait: false,
    });
    f1.tracker.childControls[4]!.finishCurrent('ok-3');
    await f1.manager.waitManagedHarnesses([r3.runId], 2_000);
    assert.equal(f1.manager.getManagedHarness(rOk.runId)?.warmIdle, undefined);
    assert.equal(f1.tracker.closedSessions.includes(rOk.daemonSessionId), true);
    assert.equal(f1.manager.getManagedHarness(r2.runId)?.warmIdle, true);
    assert.equal(f1.manager.getManagedHarness(r3.runId)?.warmIdle, true);

    // 3. TTL expiry (idleTtlMs: 40): idle handle evicted and closed automatically
    const fTtl = createManagerFixture({ accountIds: ['acct-1'], idleTtlMs: 40 });
    const rTtl = await fTtl.manager.spawnManagedHarness({
      parentConversationId: 'conv-pool',
      parentPartnerId: 'lead-alpha',
      harness: 'agy',
      model: 'gemini-4-hydrogen',
      prompt: 'Expire TTL',
      wait: false,
    });
    fTtl.tracker.childControls[0]!.finishCurrent('ok-ttl');
    await fTtl.manager.waitManagedHarnesses([rTtl.runId], 2_000);
    assert.equal(fTtl.manager.getManagedHarness(rTtl.runId)?.warmIdle, true);

    await waitForCondition(
      () => fTtl.manager.getManagedHarness(rTtl.runId)?.warmIdle === undefined,
      'TTL eviction of idle handle',
    );
    assert.equal(fTtl.tracker.closedSessions.includes(rTtl.daemonSessionId), true);
  });

  it('(b) performs Tier 1 in_place_reuse with afterSeq subscription and triggers HarnessCompletionWake a second time', async () => {
    const { root, service, engineService, tracker } = createServiceFixture({ accountIds: ['acct-1'] });
    await service.createConversation({
      id: 'conv-t1',
      kind: 'dm',
      title: 'Tier 1 Reuse',
      cwd: root,
      members: [{ partnerId: 'lead-alpha', role: 'lead', harness: 'claude-code' }],
    });

    const tools = createCodemodeHarnessTools(
      service.managedHarnessManager.createToolBridge({
        conversationId: 'conv-t1',
        threadId: null,
        partnerId: 'lead-alpha',
        cwd: root,
      }),
    );

    const spawned = await tools.spawn_harness({
      harness: 'agy',
      model: 'gemini-4-hydrogen',
      role: 'worker',
      title: 'Multi-Turn Worker',
      prompt: 'Turn 1 work',
    });
    assert.equal(tracker.openRequests.length, 1);
    assert.equal(engineService.agyAccountPool.getActiveLeases('acct-1'), 1);

    const childCtrl = tracker.childControls[0]!;
    childCtrl.finishCurrent('Turn 1 output');
    await service.harnessCompletionWake.whenIdle();
    await waitForCondition(() => (tracker.parentControls[0]?.promptHistory.length ?? 0) === 1, 'parent woken after turn 1');

    assert.equal(service.getManagedHarness(spawned.runId)?.warmIdle, true);
    assert.equal(engineService.agyAccountPool.getActiveLeases('acct-1'), 0);
    const turn1LatestSeq = childCtrl.getLatestSeq();
    assert.ok(turn1LatestSeq > 0);

    // Follow-up via tools.message_harness -> Tier 1 in_place_reuse
    const msgRes = await tools.message_harness({ runId: spawned.runId, text: 'Follow-up turn 2' });
    assert.equal(msgRes.outcome, 'continued');
    assert.equal(msgRes.continuationTier, 'in_place_reuse');
    assert.equal(msgRes.runId, spawned.runId);
    assert.equal(tracker.openRequests.length, 1);
    assert.equal(engineService.agyAccountPool.getActiveLeases('acct-1'), 1);
    assert.deepEqual(childCtrl.subscribeAfterSeqs, [0, turn1LatestSeq]);

    // Turn 2 must stay running (turn 1's turn_completed was NOT replayed)
    assert.equal(service.getManagedHarness(spawned.runId)?.status, 'running');
    assert.equal(tracker.parentControls[0]?.promptHistory.length, 1);

    // Finish Turn 2 -> triggers HarnessCompletionWake a SECOND time
    childCtrl.finishCurrent('Turn 2 output');
    await service.harnessCompletionWake.whenIdle();
    await waitForCondition(() => (tracker.parentControls[0]?.promptHistory.length ?? 0) === 2, 'parent woken a second time');

    assert.equal(engineService.agyAccountPool.getActiveLeases('acct-1'), 0);
    assert.equal(service.getManagedHarness(spawned.runId)?.warmIdle, true);
    assert.match(tracker.parentControls[0]!.promptHistory[0]!, /Turn 1 output/);
    assert.match(tracker.parentControls[0]!.promptHistory[1]!, /Turn 2 output/);
  });

  it('(c) performs Tier 2 in_place_hot_switch and safely falls back to Tier 3 cold_continue if updateSessionConfig rejects', async () => {
    const failHotSwitchOnSessions = new Set<string>();
    const { root, service, tracker } = createServiceFixture({
      accountIds: ['acct-1'],
      failHotSwitchOnSessions,
    });
    await service.createConversation({
      id: 'conv-t2',
      kind: 'dm',
      title: 'Tier 2 Hot Switch',
      cwd: root,
      members: [{ partnerId: 'lead-alpha', role: 'lead', harness: 'claude-code' }],
    });

    const tools = createCodemodeHarnessTools(
      service.managedHarnessManager.createToolBridge({
        conversationId: 'conv-t2',
        threadId: null,
        partnerId: 'lead-alpha',
        cwd: root,
      }),
    );

    const spawned = await tools.spawn_harness({
      harness: 'agy',
      model: 'gemini-4-hydrogen',
      effort: 'low',
      role: 'worker',
      title: 'Hot Switch Worker',
      prompt: 'Initial prompt',
    });
    const ctrl1 = tracker.childControls[0]!;
    ctrl1.finishCurrent('initial done');
    await service.managedHarnessManager.waitManagedHarnesses([spawned.runId], 2_000);

    // Tier 2 hot switch: same handle, updateSessionConfig called, zero cold restart
    const hotRes = await tools.message_harness({
      runId: spawned.runId,
      text: 'Upgrade model',
      model: 'gemini-4-pro',
      effort: 'xhigh',
    });
    assert.equal(hotRes.outcome, 'continued');
    assert.equal(hotRes.continuationTier, 'in_place_hot_switch');
    assert.equal(hotRes.runId, spawned.runId);
    assert.equal(tracker.openRequests.length, 1);
    assert.deepEqual(ctrl1.configPatches, [{ model: 'gemini-4-pro', effortLevel: 'xhigh' }]);
    assert.equal(ctrl1.promptHistory[1], 'Upgrade model');

    ctrl1.finishCurrent('hot switched done');
    await service.managedHarnessManager.waitManagedHarnesses([spawned.runId], 2_000);

    // Next hot switch rejects updateSessionConfig -> closes old handle and falls back to Tier 3 cold_continue
    failHotSwitchOnSessions.add(ctrl1.sessionId);
    const fallbackRes = await tools.message_harness({
      runId: spawned.runId,
      text: 'Fallback to cold continue',
      model: 'gemini-4-neon',
      effort: 'high',
    });
    assert.equal(fallbackRes.outcome, 'continued');
    assert.equal(fallbackRes.continuationTier, 'cold_continue');
    assert.notEqual(fallbackRes.runId, spawned.runId);
    assert.equal(tracker.closedSessions.includes(ctrl1.sessionId), true);
    assert.equal(tracker.openRequests.length, 2);
    assert.equal(tracker.openRequests[1]?.modelOverride, 'gemini-4-neon');
    assert.equal(tracker.openRequests[1]?.effortLevel, 'high');
    assert.equal(tracker.openRequests[1]?.resumeExternalSessionId, `ext-${ctrl1.sessionId}`);

    tracker.childControls[1]!.finishCurrent('fallback done');
    await service.managedHarnessManager.waitManagedHarnesses([fallbackRes.runId], 2_000);
  });

  it('(d) reroutes Tier 3 cold_continue on AGY account cooldown and cross-harness switch, evicting idle handle and stripping externalSessionId', async () => {
    const { root, service, engineService, tracker } = createServiceFixture({
      accountIds: ['acct-1', 'acct-2'],
    });
    await service.createConversation({
      id: 'conv-t3',
      kind: 'dm',
      title: 'Tier 3 Reroute',
      cwd: root,
      members: [{ partnerId: 'lead-alpha', role: 'lead', harness: 'claude-code' }],
    });

    const tools = createCodemodeHarnessTools(
      service.managedHarnessManager.createToolBridge({
        conversationId: 'conv-t3',
        threadId: null,
        partnerId: 'lead-alpha',
        cwd: root,
      }),
    );

    // 1. Account cooldown reroute: acct-1 -> acct-2
    const r1 = await tools.spawn_harness({
      harness: 'agy',
      model: 'gemini-4-hydrogen',
      role: 'worker',
      title: 'Cooldown Reroute Worker',
      prompt: 'Run on acct-1',
    });
    const run1Before = service.getManagedHarness(r1.runId)!;
    assert.equal(run1Before.agyAccountId, 'acct-1');
    const ctrl1 = tracker.childControls[0]!;
    ctrl1.finishCurrent('Result from acct-1');
    await service.managedHarnessManager.waitManagedHarnesses([r1.runId], 2_000);
    assert.equal(service.getManagedHarness(r1.runId)?.warmIdle, true);

    engineService.agyAccountPool.markAccountCooldown('acct-1', 60_000, 'rate_limited');
    const statuses = new Map(engineService.agyAccountPool.listAccounts().map((a) => [a.id, a.status]));
    assert.equal(statuses.get('acct-1'), 'cooldown');
    assert.equal(statuses.get('acct-2'), 'ready');

    const rerouted = await tools.message_harness({
      runId: r1.runId,
      text: 'Continue on healthy account',
    });
    assert.equal(rerouted.outcome, 'continued');
    assert.equal(rerouted.continuationTier, 'cold_continue');
    assert.notEqual(rerouted.runId, r1.runId);
    assert.equal(rerouted.agyAccountId, 'acct-2');

    // Old handle must be evicted and closed; new session has different geminiDir, stripped externalSessionId, and handoff context
    assert.equal(service.getManagedHarness(r1.runId)?.warmIdle, undefined);
    assert.equal(tracker.closedSessions.includes(ctrl1.sessionId), true);
    assert.equal(tracker.openRequests.length, 2);
    assert.notEqual(tracker.openRequests[1]?.geminiDir, tracker.openRequests[0]?.geminiDir);
    assert.equal(tracker.openRequests[1]?.resumeExternalSessionId, undefined);
    const ctrl2 = tracker.childControls[1]!;
    assert.match(ctrl2.promptHistory[0] ?? '', /<previous_subagent_turn>/);
    assert.match(ctrl2.promptHistory[0] ?? '', /Result from acct-1/);
    assert.match(ctrl2.promptHistory[0] ?? '', /Continue on healthy account/);

    ctrl2.finishCurrent('Result from acct-2');
    await service.managedHarnessManager.waitManagedHarnesses([rerouted.runId], 2_000);
    assert.equal(service.getManagedHarness(rerouted.runId)?.warmIdle, true);

    // 2. Cross-harness continuation (agy -> claude-code): evicts idle handle, strips externalSessionId, injects handoff
    const cross = await tools.message_harness({
      runId: rerouted.runId,
      text: 'Hand off to Claude',
      harness: 'claude-code',
      model: 'claude-sonnet-4-6',
    });
    assert.equal(cross.outcome, 'continued');
    assert.equal(cross.continuationTier, 'cold_continue');
    assert.equal(cross.harness, 'claude-code');
    assert.notEqual(cross.runId, rerouted.runId);
    assert.equal(service.getManagedHarness(rerouted.runId)?.warmIdle, undefined);
    assert.equal(tracker.closedSessions.includes(ctrl2.sessionId), true);
    assert.equal(tracker.openRequests.length, 3);
    assert.equal(tracker.openRequests[2]?.artifact.harness, 'claude-code');
    assert.equal(tracker.openRequests[2]?.resumeExternalSessionId, undefined);
    const ctrl3 = tracker.childControls[2]!;
    assert.match(ctrl3.promptHistory[0] ?? '', /<previous_subagent_turn>/);
    assert.match(ctrl3.promptHistory[0] ?? '', /Result from acct-2/);
    assert.match(ctrl3.promptHistory[0] ?? '', /Hand off to Claude/);

    ctrl3.finishCurrent('Done on Claude');
    await service.managedHarnessManager.waitManagedHarnesses([cross.runId], 2_000);
  });

  it('(e) enforces default notifyOnComplete, 6K wake output cap, wave idle aggregation, wave early-error wake, and wakePolicy never', async () => {
    const { root, service, tracker } = createServiceFixture({ accountIds: ['acct-1'] });
    await service.createConversation({
      id: 'conv-wake',
      kind: 'dm',
      title: 'Wake & Wave',
      cwd: root,
      members: [{ partnerId: 'lead-alpha', role: 'lead', harness: 'claude-code' }],
    });

    const bridge = service.managedHarnessManager.createToolBridge({
      conversationId: 'conv-wake',
      threadId: null,
      partnerId: 'lead-alpha',
      cwd: root,
    });

    // 1. Default notifyOnComplete & 6K output cap (3,500-char output preserved untruncated)
    const defaultRun = await bridge.spawnHarness({
      harness: 'claude-code',
      model: 'claude-sonnet-4-6',
      role: 'worker',
      title: 'Default Wake 6K',
      prompt: 'Produce 3500 chars',
    });
    assert.equal(service.getManagedHarness(defaultRun.runId)?.notifyOnComplete, true);

    const optOutRun = await bridge.spawnHarness({
      harness: 'claude-code',
      model: 'claude-sonnet-4-6',
      role: 'worker',
      title: 'Opt-out Wake',
      prompt: 'Silent opt out',
      notifyOnComplete: false,
    });
    assert.equal(service.getManagedHarness(optOutRun.runId)?.notifyOnComplete, false);

    // Wait-mode spawn defaults notifyOnComplete to false
    const waitPromise = bridge.spawnHarness({
      harness: 'claude-code',
      model: 'claude-sonnet-4-6',
      role: 'worker',
      title: 'Wait Mode Spawn',
      prompt: 'Sync wait',
      wait: true,
      timeoutMs: 2_000,
    });
    await waitForCondition(() => tracker.childControls.length === 3, '3 initial child sessions opened');
    const longOutput = `START_${'X'.repeat(3_489)}_END!`;
    assert.equal(longOutput.length, 3_500);

    tracker.childControls[2]!.finishCurrent('sync-wait-done');
    const waitRun = await waitPromise;
    assert.equal(service.getManagedHarness(waitRun.runId)?.notifyOnComplete, false);

    tracker.childControls[1]!.finishCurrent('opt-out-done');
    tracker.childControls[0]!.finishCurrent(longOutput);
    await service.harnessCompletionWake.whenIdle();
    await waitForCondition(() => (tracker.parentControls[0]?.promptHistory.length ?? 0) === 1, 'single 6K wake received');

    const singleWake = tracker.parentControls[0]!.promptHistory[0]!;
    assert.match(singleWake, new RegExp(`runId="${defaultRun.runId}"`));
    assert.equal(singleWake.includes(longOutput), true);

    // 2. Wave aggregation (waveId: 'w-alpha', wakePolicy: 'on_error_or_wave_idle')
    const wAlphaRuns: ManagedHarnessRunRecord[] = [];
    for (let i = 1; i <= 3; i += 1) {
      const res = await bridge.spawnHarness({
        harness: 'claude-code',
        model: 'claude-sonnet-4-6',
        role: 'worker',
        title: `Wave Alpha ${i}`,
        prompt: `Alpha task ${i}`,
        waveId: 'w-alpha',
        wakePolicy: 'on_error_or_wave_idle',
      });
      wAlphaRuns.push(service.getManagedHarness(res.runId)!);
    }
    const alphaCtrls = tracker.childControls.slice(3, 6);
    alphaCtrls[0]!.finishCurrent('alpha-out-1');
    alphaCtrls[1]!.finishCurrent('alpha-out-2');
    await service.harnessCompletionWake.whenIdle();
    await new Promise((r) => setTimeout(r, 40));
    // Still 1 wake total (0 new wakes while run 3 is running)
    assert.equal(tracker.parentControls[0]!.promptHistory.length, 1);

    alphaCtrls[2]!.finishCurrent('alpha-out-3');
    await service.harnessCompletionWake.whenIdle();
    await waitForCondition(() => tracker.parentControls[0]!.promptHistory.length === 2, 'wave w-alpha aggregated wake');

    const alphaWake = tracker.parentControls[0]!.promptHistory[1]!;
    assert.match(alphaWake, /<managed_harness_wave_completed waveId="w-alpha" settledCount="3" totalCount="3" failedCount="0">/);
    for (const r of wAlphaRuns) {
      assert.equal(alphaWake.includes(r.runId), true);
    }

    // 3. Wave early-error wake (waveId: 'w-err', wakePolicy: 'on_error_or_wave_idle')
    const wErrRuns: ManagedHarnessRunRecord[] = [];
    for (let i = 1; i <= 3; i += 1) {
      const res = await bridge.spawnHarness({
        harness: 'claude-code',
        model: 'claude-sonnet-4-6',
        role: 'worker',
        title: `Wave Err ${i}`,
        prompt: `Err task ${i}`,
        waveId: 'w-err',
        wakePolicy: 'on_error_or_wave_idle',
      });
      wErrRuns.push(service.getManagedHarness(res.runId)!);
    }
    const errCtrls = tracker.childControls.slice(6, 9);
    errCtrls[0]!.finishCurrent('err-wave-ok-1');
    await service.harnessCompletionWake.whenIdle();
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(tracker.parentControls[0]!.promptHistory.length, 2);

    // Run 2 fails -> immediate aggregated wake for runs 1 & 2
    errCtrls[1]!.failCurrent('500', 'worker-2-crashed');
    await service.harnessCompletionWake.whenIdle();
    await waitForCondition(() => tracker.parentControls[0]!.promptHistory.length === 3, 'early-error wave wake');

    const earlyWake = tracker.parentControls[0]!.promptHistory[2]!;
    assert.match(earlyWake, /<managed_harness_wave_completed waveId="w-err" settledCount="2" totalCount="3" failedCount="1">/);
    assert.equal(earlyWake.includes(wErrRuns[0]!.runId), true);
    assert.equal(earlyWake.includes(wErrRuns[1]!.runId), true);
    assert.equal(earlyWake.includes(wErrRuns[2]!.runId), false);

    // Run 3 completes later -> wakes ONLY for run 3 (zero duplicate notification of runs 1 & 2)
    errCtrls[2]!.finishCurrent('err-wave-ok-3');
    await service.harnessCompletionWake.whenIdle();
    await waitForCondition(() => tracker.parentControls[0]!.promptHistory.length === 4, 'final wave tail wake');

    const tailWake = tracker.parentControls[0]!.promptHistory[3]!;
    assert.match(tailWake, /<managed_harness_wave_completed waveId="w-err" settledCount="1" totalCount="3" failedCount="0">/);
    assert.equal(tailWake.includes(wErrRuns[2]!.runId), true);
    assert.equal(tailWake.includes(wErrRuns[0]!.runId), false);
    assert.equal(tailWake.includes(wErrRuns[1]!.runId), false);

    // 4. wakePolicy: 'never' never wakes parent
    await bridge.spawnHarness({
      harness: 'claude-code',
      model: 'claude-sonnet-4-6',
      role: 'worker',
      title: 'Never Wake',
      prompt: 'Never wake parent',
      notifyOnComplete: true,
      wakePolicy: 'never',
    });
    tracker.childControls[9]!.finishCurrent('never-wake-done');
    await service.harnessCompletionWake.whenIdle();
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(tracker.parentControls[0]!.promptHistory.length, 4);
  });
});
