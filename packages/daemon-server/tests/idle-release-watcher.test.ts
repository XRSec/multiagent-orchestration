/**
 * Purpose: Deterministic unit & integration tests for Track T18 tiered idle session release, LRU cap, resume continuity, and prompt-hash rotation.
 * Context: Verifies IdleReleaseSettings, BrokerCompanionSessionRunner, IdleReleaseWatcher, PartnerSessionPool stale-resume fallback, and MbotDaemonService wiring.
 * Exports/Usage: Executed via `node --test packages/daemon-server/tests/idle-release-watcher.test.ts`.
 * Prerequisites: Node >= 22.18.0 (node:test, node:assert/strict), @multiagent/agent-bridge/contracts, ../src/*.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import type { SessionRunnerBrokerClient } from '@multiagent/agent-bridge';
import { buildHarnessLaunchCommand } from '@multiagent/agent-bridge/contracts';
import type {
  HarnessAdapter,
  HarnessId,
  HarnessSessionHandle,
  NormalizedTurnEvent,
  OpenPartnerSessionRequest,
} from '@multiagent/agent-bridge/contracts';
import {
  BrokerCompanionSessionRunner,
  computeCompanionPromptHash,
} from '../src/blackboard/companion-session-runner.ts';
import { CompanionSessionStore } from '../src/blackboard/companion-session-store.ts';
import {
  DEFAULT_IDLE_RELEASE_SETTINGS,
  IdleReleaseSettingsSchema,
  type WorkbenchSettings,
} from '../src/contracts.ts';
import { DaemonSqliteStore } from '../src/db/sqlite-store.ts';
import { IdleReleaseWatcher } from '../src/orchestrator/idle-release-watcher.ts';
import { MbotDaemonService } from '../src/orchestrator/index.ts';
import { WorkbenchSettingsStore } from '../src/settings/settings-store.ts';

const cleanups: Array<() => Promise<void> | void> = [];
const MIN = 60_000;

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
});

function mkTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function setupPartnerWorkspace() {
  const root = mkTempDir('mbot-t18-');
  const partnersRootDir = path.join(root, 'partners');
  const stateDir = path.join(root, '.mbot');
  fs.mkdirSync(partnersRootDir, { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });
  const alphaDir = path.join(partnersRootDir, 'alpha');
  fs.mkdirSync(alphaDir, { recursive: true });
  fs.writeFileSync(
    path.join(alphaDir, 'manifest.json'),
    JSON.stringify({
      id: 'alpha',
      name: 'Alpha',
      description: 'Worker',
      defaultHarness: 'claude-code',
      modelTier: 'flash',
      nativeTools: ['read_file'],
      skills: [],
      mcpServers: [],
    }),
  );
  fs.writeFileSync(path.join(alphaDir, 'SOUL.md'), 'Alpha instructions.\n');
  return { root, partnersRootDir, stateDir, dbPath: path.join(stateDir, 'daemon.sqlite') };
}

interface FakeHandleControl {
  readonly request: OpenPartnerSessionRequest;
  readonly handle: HarnessSessionHandle;
  closed: boolean;
  setRunning: (running: boolean) => void;
}

function createFakeHandle(
  request: OpenPartnerSessionRequest,
  opts?: {
    externalSessionId?: string | undefined;
    outputText?: string;
    usage?: { inputTokens?: number; outputTokens?: number };
    deferComplete?: boolean;
    withLaunchSystemPrompt?: string;
  },
): FakeHandleControl & { finishPendingTurn?: () => void } {
  const sessionId = request.daemonSessionId ?? request.sessionId ?? `sess_${Math.random().toString(36).slice(2, 8)}`;
  const partnerId = request.artifact.partnerId;
  const listeners = new Set<(ev: NormalizedTurnEvent) => void>();
  let seq = 0;
  let turnSeq = 0;
  let state: 'idle' | 'running' | 'closed' = 'idle';
  const emit = (ev: Record<string, unknown>) => {
    const full = { ...ev, seq: ++seq } as NormalizedTurnEvent;
    for (const fn of [...listeners]) fn(full);
  };
  const launchCommand = opts?.withLaunchSystemPrompt
    ? buildHarnessLaunchCommand({
        command: 'claude',
        args: ['--print', '--system-prompt', opts.withLaunchSystemPrompt],
        cwd: request.cwd,
      })
    : undefined;
  let pendingFinish: (() => void) | undefined;
  const control: FakeHandleControl & { finishPendingTurn?: () => void } = {
    request,
    closed: false,
    setRunning(running) {
      state = running ? 'running' : 'idle';
    },
    handle: {
      sessionId,
      externalSessionId: opts && 'externalSessionId' in opts ? opts.externalSessionId : (request.resumeExternalSessionId ?? `ext_${sessionId}`),
      partnerId,
      harness: request.artifact.harness,
      snapshot: request.artifact.snapshot,
      ...(launchCommand ? { launchCommand } : {}),
      getState: () => ({
        sessionId,
        partnerId,
        harness: request.artifact.harness,
        cwd: request.cwd,
        state,
        latestSeq: seq,
        runtimeEpochSha256: request.artifact.snapshot.runtimeEpochSha256,
        driftDetected: false,
        updatedAt: new Date().toISOString(),
      }),
      async sendPrompt({ turnId, text }) {
        const tid = turnId ?? `turn_${++turnSeq}`;
        state = 'running';
        const complete = () => {
          if (state === 'closed') return;
          const ts = new Date().toISOString();
          emit({ kind: 'turn_started', sessionId, turnId: tid, partnerId, timestamp: ts, promptText: text });
          emit({ kind: 'text_delta', sessionId, turnId: tid, partnerId, timestamp: ts, delta: opts?.outputText ?? '{"fact":"ok","inferred_intent":"","anchors":[]}' });
          state = 'idle';
          emit({
            kind: 'turn_completed',
            sessionId,
            turnId: tid,
            partnerId,
            timestamp: ts,
            stopReason: 'end_turn',
            ...(opts?.usage ? { usage: opts.usage } : {}),
          });
        };
        if (opts?.deferComplete) {
          pendingFinish = complete;
          control.finishPendingTurn = complete;
        } else {
          queueMicrotask(complete);
        }
        return { turnId: tid };
      },
      async steer() {
        return { outcome: 'fallback_queued', reason: 'INPUT_BOUNDARY_BUSY' };
      },
      async respondPermission() {},
      async updateSessionConfig() {},
      async abort() {
        state = 'idle';
      },
      async close() {
        control.closed = true;
        state = 'closed';
        listeners.clear();
      },
      subscribe(listener) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    },
  };
  void pendingFinish;
  return control;
}

function makeFakeSettings(overrides?: Partial<WorkbenchSettings['idleRelease']>, auxModel?: string | null): WorkbenchSettings {
  return {
    defaultCwd: '/tmp',
    permissionPolicy: 'ask',
    defaultTaskPermissionMode: 'default',
    defaultPartnerPermissionMode: 'default',
    defaultHarness: 'claude-code',
    defaultStartupModel: null,
    defaultAuxModel: auxModel ?? null,
    defaultPassiveModels: null,
    sidebarShortcuts: { partners: false, importSession: false, routines: false },
    idleRelease: { ...DEFAULT_IDLE_RELEASE_SETTINGS, ...overrides },
    updatedAt: new Date().toISOString(),
  };
}

describe('Track T18: IdleReleaseSettings & WorkbenchSettingsStore', () => {
  it('provides defaults, migrates legacy JSON missing idleRelease, and merges partial updates', () => {
    const sb = setupPartnerWorkspace();
    const store = new WorkbenchSettingsStore({ stateDir: sb.stateDir, workspaceRoot: sb.root });
    assert.deepEqual(store.getSettings().idleRelease, {
      primaryMinutes: 15,
      automatedMinutes: 3,
      companionMinutes: 5,
      maxIdleResident: 8,
    });

    // Legacy settings.json without idleRelease
    fs.writeFileSync(
      store.filePath,
      JSON.stringify({ defaultCwd: sb.root, permissionPolicy: 'auto-allow', defaultHarness: 'claude-code' }),
    );
    const migrated = store.getSettings();
    assert.deepEqual(migrated.idleRelease, DEFAULT_IDLE_RELEASE_SETTINGS);

    const updated = store.updateSettings({ idleRelease: { primaryMinutes: 0, maxIdleResident: 4 } });
    assert.deepEqual(updated.idleRelease, {
      primaryMinutes: 0,
      automatedMinutes: 3,
      companionMinutes: 5,
      maxIdleResident: 4,
    });
    assert.equal(new WorkbenchSettingsStore({ stateDir: sb.stateDir, workspaceRoot: sb.root }).getSettings().idleRelease.maxIdleResident, 4);

    assert.throws(() => IdleReleaseSettingsSchema.parse({ primaryMinutes: -1, automatedMinutes: 3, companionMinutes: 5, maxIdleResident: 8 }));
    assert.throws(() => IdleReleaseSettingsSchema.parse({ primaryMinutes: 1441, automatedMinutes: 3, companionMinutes: 5, maxIdleResident: 8 }));
    assert.throws(() => IdleReleaseSettingsSchema.parse({ primaryMinutes: 15, automatedMinutes: 3, companionMinutes: 5, maxIdleResident: 65 }));
    assert.throws(() => IdleReleaseSettingsSchema.parse({ primaryMinutes: 1.5, automatedMinutes: 3, companionMinutes: 5, maxIdleResident: 8 }));
  });
});

describe('Track T18 Pillar A: BrokerCompanionSessionRunner idle release, tokens, prompt rotation, and stale resume', () => {
  it('reaps idle companion at 5m, preserves SQLite externalSessionId & cumulativeTokens across transparent resume', async () => {
    const store = new DaemonSqliteStore(':memory:');
    cleanups.push(() => store.close());
    const sessionStore = new CompanionSessionStore(store.db);

    let nowMs = 1_000;
    const opened: FakeHandleControl[] = [];
    const fakeBroker = {
      async openSession(req: OpenPartnerSessionRequest) {
        const ctrl = createFakeHandle(req, { usage: { inputTokens: 2_500, outputTokens: 500 } });
        opened.push(ctrl);
        return ctrl.handle;
      },
      async attachSession() {
        throw new Error('not attached');
      },
      async request() {
        return {};
      },
    } as unknown as SessionRunnerBrokerClient;

    const runner = new BrokerCompanionSessionRunner({
      getBrokerClient: async () => fakeBroker,
      workspaceRoot: '/tmp',
      sessionStore,
      now: () => nowMs,
    });

    await runner.runTurn({ conversationId: 'conv-1', companionSessionId: null, prompt: 'beat 1' });
    assert.equal(opened.length, 1);
    const firstExtId = opened[0]!.handle.externalSessionId!;
    assert.equal(sessionStore.get('conv-1')?.cumulativeTokens, 3_000);
    assert.equal(sessionStore.get('conv-1')?.externalSessionId, firstExtId);

    // 4m -> not reaped at 5m TTL
    nowMs += 4 * MIN;
    assert.deepEqual(await runner.reapIdleSessions({ maxIdleMs: 5 * MIN }), []);
    assert.equal(opened[0]!.closed, false);

    // 5m -> reaped, SQLite row preserved
    nowMs += 1 * MIN;
    assert.deepEqual(await runner.reapIdleSessions({ maxIdleMs: 5 * MIN }), ['conv-1']);
    assert.equal(opened[0]!.closed, true);
    assert.equal(sessionStore.get('conv-1')?.externalSessionId, firstExtId);
    assert.equal(sessionStore.get('conv-1')?.cumulativeTokens, 3_000);

    // Next turn transparently resumes & accumulates tokens (3000 + 3000 = 6000)
    nowMs += 10_000;
    await runner.runTurn({ conversationId: 'conv-1', companionSessionId: null, prompt: 'beat 2' });
    assert.equal(opened.length, 2);
    assert.equal(opened[1]!.request.resumeExternalSessionId, firstExtId);
    assert.equal(sessionStore.get('conv-1')?.cumulativeTokens, 6_000);
  });

  it('never closes an in-flight companion handle during idle sweep', async () => {
    let nowMs = 0;
    let ctrl!: FakeHandleControl & { finishPendingTurn?: () => void };
    const fakeBroker = {
      async openSession(req: OpenPartnerSessionRequest) {
        ctrl = createFakeHandle(req, { deferComplete: true });
        return ctrl.handle;
      },
      async attachSession() {
        throw new Error('none');
      },
      async request() {
        return {};
      },
    } as unknown as SessionRunnerBrokerClient;

    const runner = new BrokerCompanionSessionRunner({
      getBrokerClient: async () => fakeBroker,
      workspaceRoot: '/tmp',
      now: () => nowMs,
    });

    const turnPromise = runner.runTurn({ conversationId: 'conv-flight', companionSessionId: null, prompt: 'working' });
    await new Promise((r) => setTimeout(r, 10));
    nowMs += 60 * MIN;
    assert.equal(runner.listIdleCandidates().length, 0);
    assert.deepEqual(await runner.reapIdleSessions({ maxIdleMs: 5 * MIN }), []);
    assert.equal(ctrl.closed, false);

    ctrl.finishPendingTurn?.();
    await turnPromise;
  });

  it('auto-rotates companion session without --resume when promptHash or model changes, and recovers silently on stale resume', async () => {
    const store = new DaemonSqliteStore(':memory:');
    cleanups.push(() => store.close());
    const sessionStore = new CompanionSessionStore(store.db);

    let nowMs = 0;
    let auxModel = 'claude-haiku-4-5';
    let failResumeOnce = false;
    const closedBrokerIds: string[] = [];
    const opened: FakeHandleControl[] = [];

    const fakeBroker = {
      async openSession(req: OpenPartnerSessionRequest) {
        if (req.resumeExternalSessionId && failResumeOnce) {
          failResumeOnce = false;
          throw new Error('No conversation found with session ID');
        }
        const ctrl = createFakeHandle(req, { withLaunchSystemPrompt: 'prompt-v1' });
        opened.push(ctrl);
        return ctrl.handle;
      },
      async attachSession() {
        throw new Error('detached');
      },
      async request(method: string, params?: { daemonSessionId?: string }) {
        if (method === 'session.close' && params?.daemonSessionId) closedBrokerIds.push(params.daemonSessionId);
        return {};
      },
    } as unknown as SessionRunnerBrokerClient;

    // 1) Model change rotates cleanly without --resume
    const runner1 = new BrokerCompanionSessionRunner({
      getBrokerClient: async () => fakeBroker,
      workspaceRoot: '/tmp',
      sessionStore,
      getSettings: () => makeFakeSettings(undefined, auxModel),
      systemPrompt: 'prompt-v1',
      now: () => nowMs,
    });
    await runner1.runTurn({ conversationId: 'conv-rot', companionSessionId: null, prompt: 't1' });
    assert.equal(opened[0]!.request.modelOverride, 'claude-haiku-4-5');

    auxModel = 'claude-sonnet-4-6';
    await runner1.runTurn({ conversationId: 'conv-rot', companionSessionId: null, prompt: 't2' });
    assert.equal(opened[0]!.closed, true);
    assert.equal(opened[1]!.request.resumeExternalSessionId, undefined);
    assert.equal(opened[1]!.request.modelOverride, 'claude-sonnet-4-6');

    // 2) Persisted promptHash change across restart closes old broker session & opens fresh without --resume
    const runner2 = new BrokerCompanionSessionRunner({
      getBrokerClient: async () => fakeBroker,
      workspaceRoot: '/tmp',
      sessionStore,
      getSettings: () => makeFakeSettings(undefined, auxModel),
      systemPrompt: 'prompt-v2',
      now: () => nowMs,
    });
    assert.notEqual(computeCompanionPromptHash('prompt-v1'), computeCompanionPromptHash('prompt-v2'));
    await runner2.runTurn({ conversationId: 'conv-rot', companionSessionId: null, prompt: 't3' });
    assert.equal(opened[2]!.request.resumeExternalSessionId, undefined);
    assert.ok(closedBrokerIds.includes(opened[1]!.handle.sessionId));

    // 3) Stale resume throws once -> silently clears & retries without --resume
    await runner2.reapIdleSessions({ maxIdleMs: 0 });
    await runner2.closeIdleSession('conv-rot');
    failResumeOnce = true;
    await runner2.runTurn({ conversationId: 'conv-rot', companionSessionId: null, prompt: 't4' });
    assert.equal(opened.length, 4);
    assert.equal(opened[3]!.request.resumeExternalSessionId, undefined);
  });
});

describe('Track T18 Pillar B: IdleReleaseWatcher tiered TTL, LRU cap, safety gates, and daemon integration', () => {
  it('enforces tiered TTL (3m automated vs 15m human vs 5m companion), non-resumable 30m floor, and preserves SQLite resume IDs', async () => {
    const sb = setupPartnerWorkspace();
    let nowMs = 0;
    const opened: FakeHandleControl[] = [];
    const adapter: HarnessAdapter = {
      id: 'claude-code',
      async openSession(req) {
        const omitExt = req.artifact.partnerId === 'alpha' && req.cwd.endsWith('no-resume');
        const ctrl = createFakeHandle(req, { externalSessionId: omitExt ? undefined : `ext_${opened.length + 1}` });
        opened.push(ctrl);
        return ctrl.handle;
      },
    };

    const service = new MbotDaemonService({
      dbPath: sb.dbPath,
      stateDir: sb.stateDir,
      workspaceRoot: sb.root,
      partnersRootDir: sb.partnersRootDir,
      brokerMode: 'in-process',
      adapters: { agy: adapter, 'claude-code': adapter },
      autoStartScheduler: false,
      idleReleaseScanIntervalMs: 0,
      idleReleaseNow: () => nowMs,
    });
    cleanups.push(() => service.close({ shutdownSessions: true }));

    const humanConv = await service.createConversation({
      id: 'conv-human', kind: 'dm', title: 'Human', cwd: sb.root, origin: 'human',
      members: [{ partnerId: 'alpha', harness: 'claude-code', role: 'lead' }],
    });
    const mcpConv = await service.createConversation({
      id: 'conv-mcp', kind: 'dm', title: 'MCP', cwd: sb.root, origin: 'mcp',
      members: [{ partnerId: 'alpha', harness: 'claude-code', role: 'lead' }],
    });
    const noResDir = path.join(sb.root, 'no-resume');
    fs.mkdirSync(noResDir, { recursive: true });
    const noResConv = await service.createConversation({
      id: 'conv-nores', kind: 'dm', title: 'NoResume', cwd: noResDir, origin: 'mcp',
      members: [{ partnerId: 'alpha', harness: 'claude-code', role: 'lead' }],
    });

    await service.sessionPool.dispatchAndWait({
      conversationId: humanConv.id, threadId: null, partnerId: 'alpha', harness: 'claude-code',
      cwd: humanConv.cwd, promptText: 'hi human', provenance: { callerId: 'user', callerKind: 'lead', attested: true },
    });
    await service.sessionPool.dispatchAndWait({
      conversationId: mcpConv.id, threadId: null, partnerId: 'alpha', harness: 'claude-code',
      cwd: mcpConv.cwd, promptText: 'hi mcp', provenance: { callerId: 'mcp', callerKind: 'lead', attested: true },
    });
    await service.sessionPool.dispatchAndWait({
      conversationId: noResConv.id, threadId: null, partnerId: 'alpha', harness: 'claude-code',
      cwd: noResConv.cwd, promptText: 'hi nores', provenance: { callerId: 'mcp', callerKind: 'lead', attested: true },
    });

    // At 3m: only automated resumable conv-mcp is released; conv-human (15m) & conv-nores (30m floor) remain!
    nowMs += 3 * MIN;
    const sweep3 = await service.idleReleaseWatcher.scanNow();
    assert.deepEqual(sweep3.reclaimedPrimary, ['conv-mcp::main::alpha']);
    assert.equal(opened[1]!.closed, true);
    assert.equal(opened[0]!.closed, false);
    assert.equal(opened[2]!.closed, false);
    // SQLite externalSessionId preserved for conv-mcp
    assert.equal(service.store.getPartnerScopeSession(mcpConv.id, null, 'alpha')?.externalSessionId, 'ext_2');

    // Next message to conv-mcp transparently resumes with ext_2
    await service.sessionPool.dispatchAndWait({
      conversationId: mcpConv.id, threadId: null, partnerId: 'alpha', harness: 'claude-code',
      cwd: mcpConv.cwd, promptText: 'resume mcp', provenance: { callerId: 'mcp', callerKind: 'lead', attested: true },
    });
    assert.equal(opened.at(-1)!.request.resumeExternalSessionId, 'ext_2');

    // At 15m (nowMs = 15m): conv-human is released; conv-nores STILL protected by 30m floor!
    nowMs = 15 * MIN;
    const sweep15 = await service.idleReleaseWatcher.scanNow();
    assert.ok(sweep15.reclaimedPrimary.includes('conv-human::main::alpha'));
    assert.equal(sweep15.reclaimedPrimary.includes('conv-nores::main::alpha'), false);

    // At 30m: conv-nores is now eligible and released
    nowMs = 30 * MIN;
    const sweep30 = await service.idleReleaseWatcher.scanNow();
    assert.ok(sweep30.reclaimedPrimary.includes('conv-nores::main::alpha'));
  });

  it('enforces LRU resident cap (5m floor, max 4 evictions per sweep) and hot-reloads 0 disable setting', async () => {
    let nowMs = 20 * MIN;
    const closedIds: string[] = [];
    let settings = makeFakeSettings({ primaryMinutes: 0, automatedMinutes: 0, companionMinutes: 0, maxIdleResident: 4 });

    const primaryList = [
      { scopeKey: 'p1', conversationId: 'c1', threadId: null, partnerId: 'a', harness: 'agy' as const, daemonSessionId: 'd1', externalSessionId: 'e1', lastActivityAt: 1 * MIN, idleMs: 19 * MIN, turnGeneration: 1 },
      { scopeKey: 'p2', conversationId: 'c2', threadId: null, partnerId: 'a', harness: 'agy' as const, daemonSessionId: 'd2', externalSessionId: 'e2', lastActivityAt: 2 * MIN, idleMs: 18 * MIN, turnGeneration: 1 },
      { scopeKey: 'p3', conversationId: 'c3', threadId: null, partnerId: 'a', harness: 'agy' as const, daemonSessionId: 'd3', externalSessionId: 'e3', lastActivityAt: 10 * MIN, idleMs: 10 * MIN, turnGeneration: 1 },
      { scopeKey: 'p4', conversationId: 'c4', threadId: null, partnerId: 'a', harness: 'agy' as const, daemonSessionId: 'd4', externalSessionId: 'e4', lastActivityAt: 11 * MIN, idleMs: 9 * MIN, turnGeneration: 1 },
      { scopeKey: 'p5', conversationId: 'c5', threadId: null, partnerId: 'a', harness: 'agy' as const, daemonSessionId: 'd5', externalSessionId: 'e5', lastActivityAt: 12 * MIN, idleMs: 8 * MIN, turnGeneration: 1 },
      { scopeKey: 'p6', conversationId: 'c6', threadId: null, partnerId: 'a', harness: 'agy' as const, daemonSessionId: 'd6', externalSessionId: 'e6', lastActivityAt: 17 * MIN, idleMs: 3 * MIN, turnGeneration: 1 }, // < 5m floor
      { scopeKey: 'p7', conversationId: 'c7', threadId: null, partnerId: 'a', harness: 'agy' as const, daemonSessionId: 'd7', externalSessionId: null, lastActivityAt: 0, idleMs: 20 * MIN, turnGeneration: 1 }, // non-resumable < 30m
    ];
    const companionList = [
      { conversationId: 'comp1', daemonSessionId: 'cd1', externalSessionId: 'ce1', lastActivityAt: 3 * MIN, idleMs: 17 * MIN },
      { conversationId: 'comp2', daemonSessionId: 'cd2', externalSessionId: 'ce2', lastActivityAt: 18 * MIN, idleMs: 2 * MIN }, // < 5m floor
      { conversationId: 'comp3', daemonSessionId: 'cd3', externalSessionId: 'ce3', lastActivityAt: 19 * MIN, idleMs: 1 * MIN }, // < 5m floor
    ];

    const watcher = new IdleReleaseWatcher({
      getSettings: () => settings,
      listPrimaryCandidates: () => primaryList.filter((p) => !closedIds.includes(p.scopeKey)),
      closePrimarySession: async (k) => { closedIds.push(k); return true; },
      listLivePrimaryDaemonIds: () => [],
      listCompanionCandidates: () => companionList.filter((c) => !closedIds.includes(c.conversationId)),
      closeCompanionSession: async (id) => { closedIds.push(id); return true; },
      listLiveCompanionDaemonIds: () => [],
      getQueuedMessageCount: () => 0,
      listPendingPermissions: () => [],
      listManagedHarnesses: () => [],
      listRoutines: () => [],
      getConversation: (id) => ({ id, kind: 'dm', title: id, replyMode: 'all', cwd: '/tmp', keepAlive: true, members: [], archivedAt: null, trashedAt: null, meta: { origin: 'human' }, createdAt: '', updatedAt: '' }),
      scanIntervalMs: 0,
      now: () => nowMs,
    });

    // Total 10 > 4 (excess 6, capped at 4 evictions): oldest >=5m are p1(19m), p2(18m), comp1(17m), p3(10m); p7 skipped (<30m non-resumable)
    const sweep1 = await watcher.scanNow();
    assert.deepEqual(sweep1.items.map((i) => i.id), ['p1', 'p2', 'comp1', 'p3']);
    assert.equal(sweep1.items.every((i) => i.reason === 'lru_resident_cap'), true);

    // Hot-reload maxIdleResident = 0 disables LRU cap even for remaining > 5m sessions
    settings = makeFakeSettings({ primaryMinutes: 0, automatedMinutes: 0, companionMinutes: 0, maxIdleResident: 0 });
    const sweep2 = await watcher.scanNow();
    assert.equal(sweep2.items.length, 0);
  });

  it('blocks release on queued messages, pending permissions, running child harnesses, frequent routines, and orphaned broker guard', async () => {
    let nowMs = 0;
    const closedScopes: string[] = [];
    const closedOrphans: string[] = [];
    let queuedFor: string | null = 'c1::main::a';
    let pendingPermFor: string | null = 'c2';
    let runningHarnessFor: string | null = 'c3';

    const fakeBroker = {
      async listSessions() {
        return [
          { daemonSessionId: 'orphan-comp', partnerId: 'companion_distiller', harness: 'claude-code', cwd: '/tmp', state: 'idle', snapshot: {} as never, lastSeq: 0, activeTurnId: null, pendingPermissions: [] },
          { daemonSessionId: 'active-comp', partnerId: 'companion_distiller', harness: 'claude-code', cwd: '/tmp', state: 'running', snapshot: {} as never, lastSeq: 0, activeTurnId: 't1', pendingPermissions: [] },
        ];
      },
      async request(method: string, params?: { daemonSessionId?: string }) {
        if (method === 'session.close' && params?.daemonSessionId) closedOrphans.push(params.daemonSessionId);
        return {};
      },
    } as unknown as SessionRunnerBrokerClient;

    const baseCand = (idx: number) => ({
      scopeKey: `c${idx}::main::a`,
      conversationId: `c${idx}`,
      threadId: null,
      partnerId: 'a',
      harness: 'claude-code' as const,
      daemonSessionId: `d${idx}`,
      externalSessionId: `e${idx}`,
      lastActivityAt: 0,
      idleMs: 20 * MIN,
      turnGeneration: 1,
    });

    const watcher = new IdleReleaseWatcher({
      getSettings: () => makeFakeSettings({ primaryMinutes: 15, companionMinutes: 5 }),
      listPrimaryCandidates: () => [1, 2, 3, 4, 5].map(baseCand).filter((c) => !closedScopes.includes(c.scopeKey)),
      closePrimarySession: async (k) => { closedScopes.push(k); return true; },
      listLivePrimaryDaemonIds: () => [],
      getQueuedMessageCount: (k) => (k === queuedFor ? 1 : 0),
      listPendingPermissions: (cid) => (cid === pendingPermFor ? [{} as never] : []),
      listManagedHarnesses: (cid) => (cid === runningHarnessFor ? [{ status: 'running', daemonSessionId: 'mh1' } as never] : []),
      listRoutines: () => [
        { id: 'r1', name: 'freq', partnerId: 'a', harness: 'claude-code', conversationId: 'c4', threadId: null, prompt: 'x', scheduleKind: 'interval', intervalMs: 30 * MIN, enabled: true, persistentSession: true, silentWhenIdle: true, createdAt: '', updatedAt: '' },
        { id: 'r2', name: 'slow', partnerId: 'a', harness: 'claude-code', conversationId: 'c5', threadId: null, prompt: 'x', scheduleKind: 'interval', intervalMs: 120 * MIN, enabled: true, persistentSession: true, silentWhenIdle: true, createdAt: '', updatedAt: '' },
      ],
      getConversation: (id) => ({ id, kind: 'dm', title: id, replyMode: 'all', cwd: '/tmp', keepAlive: true, members: [], archivedAt: null, trashedAt: null, meta: { origin: 'human' }, createdAt: '', updatedAt: '' }),
      getBrokerClientIfConnected: () => fakeBroker,
      scanIntervalMs: 0,
      now: () => nowMs,
    });

    // Sweep 1: c1(queued), c2(perm), c3(harness), c4(freq routine) blocked; c5(slow routine) released; orphan-comp seen at t=0
    const s1 = await watcher.scanNow();
    assert.deepEqual(s1.reclaimedPrimary, ['c5::main::a']);
    assert.deepEqual(closedOrphans, []);

    // Sweep 2 at +5m: orphan-comp idle >= 5m -> closed; active-comp untouched
    nowMs = 5 * MIN;
    queuedFor = null;
    pendingPermFor = null;
    runningHarnessFor = null;
    const s2 = await watcher.scanNow();
    assert.deepEqual(s2.reclaimedOrphanBroker, ['orphan-comp']);
    assert.deepEqual(closedOrphans, ['orphan-comp']);
    assert.deepEqual(s2.reclaimedPrimary, ['c1::main::a', 'c2::main::a', 'c3::main::a']);
  });

  it('recovers silently when primary PartnerSessionPool resumeExternalSessionId fails on reopen', async () => {
    const sb = setupPartnerWorkspace();
    let failResumeOnce = true;
    const opened: FakeHandleControl[] = [];
    const adapter: HarnessAdapter = {
      id: 'claude-code',
      async openSession(req) {
        if (req.resumeExternalSessionId && failResumeOnce) {
          failResumeOnce = false;
          throw new Error('Resume session expired');
        }
        const ctrl = createFakeHandle(req);
        opened.push(ctrl);
        return ctrl.handle;
      },
    };
    const service = new MbotDaemonService({
      dbPath: sb.dbPath,
      stateDir: sb.stateDir,
      workspaceRoot: sb.root,
      partnersRootDir: sb.partnersRootDir,
      brokerMode: 'in-process',
      adapters: { agy: adapter, 'claude-code': adapter },
      autoStartScheduler: false,
      idleReleaseScanIntervalMs: 0,
    });
    cleanups.push(() => service.close({ shutdownSessions: true }));

    const conv = await service.createConversation({
      id: 'conv-stale', kind: 'dm', title: 'Stale', cwd: sb.root,
      members: [{ partnerId: 'alpha', harness: 'claude-code', role: 'lead' }],
    });
    service.store.upsertPartnerScopeSession({
      conversationId: conv.id,
      threadId: null,
      partnerId: 'alpha',
      harness: 'claude-code',
      daemonSessionId: 'old-daemon-id',
      externalSessionId: 'stale-ext-id',
      runtimeEpochSha256: 'old-sha',
      updatedAt: new Date().toISOString(),
    });

    const result = await service.sessionPool.dispatchAndWait({
      conversationId: conv.id,
      threadId: null,
      partnerId: 'alpha',
      harness: 'claude-code',
      cwd: conv.cwd,
      promptText: 'hello after stale resume',
      provenance: { callerId: 'user', callerKind: 'lead', attested: true },
    });
    assert.ok(result.replyText.length > 0);
    assert.equal(opened.length, 1);
    assert.equal(opened[0]!.request.resumeExternalSessionId, undefined);
    assert.notEqual(service.store.getPartnerScopeSession(conv.id, null, 'alpha')?.externalSessionId, 'stale-ext-id');
  });
});
