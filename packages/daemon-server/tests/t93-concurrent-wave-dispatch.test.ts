/**
 * Purpose: Unit and end-to-end integration tests for Track T93 Part B concurrent wave dispatch, multi-root cwd forwarding, partner-aware child resolution, and lane capping.
 * Context: Verifies DispatchJobStore migration, dispatch-wave-helper, managed-harness-partner-resolver, DispatchQueueService wave convergence, and VerifyLockManager sharing.
 * Exports/Usage: Executed via `node --test packages/daemon-server/tests/t93-concurrent-wave-dispatch.test.ts`.
 * Prerequisites: Node >= 22.18.0 (node:test, node:assert/strict, node:sqlite), @multiagent/agent-bridge, ../src/*.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, it } from 'node:test';
import {
  SessionRunnerBrokerClient,
  SessionRunnerBrokerServer,
  readBrokerDiscoveryRecord,
  type GroupDispatchToolBridge,
} from '@multiagent/agent-bridge';
import type {
  HarnessAdapter,
  HarnessId,
  HarnessSessionHandle,
  NormalizedTurnEvent,
  OpenPartnerSessionRequest,
} from '@multiagent/agent-bridge/contracts';
import {
  DispatchJobStore,
  MbotDaemonService,
  createMbotDaemon,
  type ConversationRecord,
} from '../src/index.ts';
import {
  DEFAULT_MAX_CONCURRENT_DISPATCH_JOBS,
  buildWaveSettledWakePrompt,
  collectConversationExtraDirs,
  expandHomePrefix,
  isDedicatedGroupWorkspace,
  resolveEffectiveDispatchCwd,
  resolveMaxConcurrentDispatchJobs,
} from '../src/orchestrator/dispatch-wave-helper.ts';
import {
  applyPartnerDefaultsToSpawnInput,
  resolveManagedPartnerDefinition,
} from '../src/orchestrator/managed-harness-partner-resolver.ts';
import { runCleanups } from './helpers/broker-cleanup.ts';

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

interface FakeSessionControl {
  readonly request: OpenPartnerSessionRequest;
  readonly sentTexts: string[];
  emit(partial: DistributiveOmit<NormalizedTurnEvent, 'seq' | 'sessionId' | 'partnerId' | 'timestamp'>): void;
  recordTouchedFile(filePath: string): void;
  finishTurn(text?: string): void;
  failTurn(code: string, message: string): void;
}

const cleanups: Array<() => Promise<void> | void> = [];
const stateDirs: string[] = [];

afterEach(async () => {
  await runCleanups(cleanups, stateDirs.splice(0, stateDirs.length));
});

function mkTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writePartnerFixture(
  partnersRootDir: string,
  id: string,
  opts?: {
    defaultHarness?: HarnessId;
    defaultModel?: string;
    defaultEffort?: 'low' | 'medium' | 'high';
    delegatesTo?: string[];
    mbotControlEnabled?: boolean;
    nativeTools?: string[];
    soul?: string;
  },
): void {
  const dir = path.join(partnersRootDir, id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'manifest.json'),
    JSON.stringify({
      id,
      name: id,
      description: `Test partner ${id}`,
      defaultHarness: opts?.defaultHarness ?? 'claude-code',
      ...(opts?.defaultModel ? { defaultModel: opts.defaultModel } : {}),
      ...(opts?.defaultEffort ? { defaultEffort: opts.defaultEffort } : {}),
      modelTier: 'pro',
      nativeTools: opts?.nativeTools ?? ['Read', 'Write'],
      skills: [],
      mcpServers: [],
      ...(opts?.delegatesTo ? { delegatesTo: opts.delegatesTo } : {}),
      ...(opts?.mbotControlEnabled !== undefined ? { mbotControlEnabled: opts.mbotControlEnabled } : {}),
    }),
    'utf8',
  );
  fs.writeFileSync(path.join(dir, 'SOUL.md'), opts?.soul ?? `You are ${id}.\n`, 'utf8');
}

function createFakeAdapter(
  harness: HarnessId,
  controls: FakeSessionControl[],
  options?: { holdTurn?: boolean },
): HarnessAdapter {
  let sessionCounter = 0;
  return {
    id: harness,
    async openSession(request: OpenPartnerSessionRequest): Promise<HarnessSessionHandle> {
      const sessionId = request.daemonSessionId ?? request.sessionId ?? `sess-${harness}-${++sessionCounter}`;
      let seq = 0;
      let turnCounter = 0;
      let toolCounter = 0;
      let state: 'idle' | 'running' | 'closed' = 'idle';
      let activeTurnId: string | undefined;
      const listeners = new Set<(ev: NormalizedTurnEvent) => void>();
      const ctrl: FakeSessionControl = {
        request,
        sentTexts: [],
        emit(partial) {
          seq += 1;
          const ev = {
            ...partial,
            seq,
            sessionId,
            partnerId: request.artifact.partnerId,
            timestamp: new Date().toISOString(),
          } as NormalizedTurnEvent;
          for (const listener of [...listeners]) listener(ev);
        },
        recordTouchedFile(filePath: string) {
          const toolCallId = `tc-${++toolCounter}`;
          ctrl.emit({
            kind: 'tool_call',
            turnId: activeTurnId ?? `turn-${turnCounter}`,
            call: {
              toolCallId,
              canonicalName: 'edit_file',
              kind: 'native',
              toolName: 'edit_file',
              arguments: { path: filePath },
              status: 'completed',
            },
          });
        },
        finishTurn(text) {
          const turnId = activeTurnId ?? `turn-${turnCounter}`;
          if (text) ctrl.emit({ kind: 'text_delta', turnId, delta: text });
          state = 'idle';
          activeTurnId = undefined;
          ctrl.emit({ kind: 'turn_completed', turnId, stopReason: 'end_turn', usage: { totalContextTokens: 100 } });
        },
        failTurn(code: string, message: string) {
          const turnId = activeTurnId ?? `turn-${turnCounter}`;
          state = 'idle';
          activeTurnId = undefined;
          ctrl.emit({ kind: 'turn_error', turnId, code, message });
        },
      };
      controls.push(ctrl);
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
          latestSeq: seq,
          runtimeEpochSha256: request.artifact.snapshot.runtimeEpochSha256,
          driftDetected: false,
          updatedAt: new Date().toISOString(),
        }),
        async sendPrompt(input) {
          const turnId = input.turnId ?? `turn-${++turnCounter}`;
          ctrl.sentTexts.push(input.text);
          state = 'running';
          activeTurnId = turnId;
          ctrl.emit({ kind: 'turn_started', turnId, promptText: input.text });
          if (!options?.holdTurn) ctrl.finishTurn(`Echo: ${input.text}`);
          return { turnId };
        },
        async steer() { return { outcome: 'injected' }; },
        async respondPermission() {},
        async updateSessionConfig() {},
        async abort() { state = 'idle'; activeTurnId = undefined; },
        async close() { state = 'closed'; listeners.clear(); },
        subscribe(listener) {
          listeners.add(listener);
          return () => { listeners.delete(listener); };
        },
      };
    },
  };
}

async function setupMultiRootDaemon(opts?: {
  holdTurn?: boolean;
  withSecondaryRepo?: boolean;
  customLeadCodeInState?: boolean;
}) {
  const root = mkTempDir('mbot-t93-');
  const workspaceRoot = path.join(root, 'repo-main');
  const secondaryRepo = path.join(root, 'repo-secondary');
  const stateDir = path.join(root, '.mbot');
  const partnersRootDir = path.join(root, 'partners');
  stateDirs.push(stateDir);
  fs.mkdirSync(workspaceRoot, { recursive: true });
  if (opts?.withSecondaryRepo) fs.mkdirSync(secondaryRepo, { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });

  writePartnerFixture(partnersRootDir, 'lead-orch', {
    defaultHarness: 'claude-code',
    delegatesTo: ['lead-code'],
    mbotControlEnabled: true,
  });
  if (opts?.customLeadCodeInState) {
    writePartnerFixture(path.join(stateDir, 'partners'), 'lead-code', {
      defaultHarness: 'claude-code',
      defaultModel: 'claude-sonnet-4-6',
      defaultEffort: 'medium',
      nativeTools: ['Read', 'Edit'],
      soul: 'Custom stateDir lead-code override.\n',
    });
  }

  const controls: FakeSessionControl[] = [];
  const brokerServer = new SessionRunnerBrokerServer({
    stateDir,
    adapters: {
      'claude-code': createFakeAdapter('claude-code', controls, { holdTurn: opts?.holdTurn }),
      agy: createFakeAdapter('agy', controls, { holdTurn: opts?.holdTurn }),
    },
  });
  await brokerServer.start();
  cleanups.push(() => brokerServer.shutdown({ killSessions: true }));

  const discovery = readBrokerDiscoveryRecord(stateDir);
  assert.ok(discovery, 'Expected broker discovery record');
  const brokerClient = await SessionRunnerBrokerClient.connect(discovery);
  cleanups.push(() => brokerClient.closeClientOnly());

  const daemon = createMbotDaemon({
    dbPath: path.join(root, 'daemon.sqlite'),
    partnersRootDir,
    workspaceRoot,
    stateDir,
    seedOptionalBundled: false,
    brokerMode: 'auto',
    brokerClient,
    keepDaemonAlive: false,
    autoStartScheduler: false,
    webUiDistDir: false,
  });
  await daemon.start();
  cleanups.push(() => daemon.stop({ killSessions: true }));

  const service: MbotDaemonService = daemon.service;
  const extraDirs = opts?.withSecondaryRepo ? [workspaceRoot, secondaryRepo] : [workspaceRoot];
  const groupConv = await service.createConversation({
    kind: 'group',
    title: 'T93 Isolated Group',
    cwd: workspaceRoot,
    extraDirs,
    distillMode: 'off',
    members: [{ partnerId: 'lead-orch', harness: 'claude-code', role: 'lead' }],
  });
  const dmConv = await service.createConversation({
    kind: 'dm',
    title: 'T93 Standalone DM',
    cwd: workspaceRoot,
    distillMode: 'off',
    members: [{ partnerId: 'lead-orch', harness: 'claude-code', role: 'lead' }],
  });

  const groupLeadBridge: GroupDispatchToolBridge = service.dispatchQueueService.createToolBridge({
    conversationId: groupConv.id,
    threadId: null,
    partnerId: 'lead-orch',
  });
  const dmLeadBridge: GroupDispatchToolBridge = service.dispatchQueueService.createToolBridge({
    conversationId: dmConv.id,
    threadId: null,
    partnerId: 'lead-orch',
  });

  return {
    root,
    workspaceRoot,
    secondaryRepo,
    stateDir,
    service,
    groupConv,
    dmConv,
    controls,
    groupLeadBridge,
    dmLeadBridge,
  };
}

async function waitForCondition(predicate: () => boolean, label: string, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  assert.fail(`Timed out waiting for: ${label}`);
}

describe('Track T93 Part B: multi-root dispatch, partner-backed subagents, wave convergence & lane cap', () => {
  it('resolves canonical repo root from isolated group extraDirs, shares VerifyLock with DM, and forwards addDirs', async () => {
    const fx = await setupMultiRootDaemon({ holdTurn: true, withSecondaryRepo: true });
    assert.equal(isDedicatedGroupWorkspace(fx.groupConv.cwd), true);
    assert.equal(isDedicatedGroupWorkspace(fx.dmConv.cwd), false);
    assert.equal(expandHomePrefix('~/repo-test'), path.join(os.homedir(), 'repo-test'));

    // Default dispatch from isolated group resolves to canonical repoRoot (extraDirs[0]), matching standalone DM
    const groupJob = await fx.groupLeadBridge.dispatchJob({
      target: 'lead-code',
      mode: 'write',
      writePaths: ['packages/daemon-server/src/a.ts'],
      title: 'Canonical Repo Job',
      brief: 'Edit primary repo',
    });
    assert.equal((groupJob.job as { cwd: string }).cwd, path.resolve(fx.workspaceRoot));

    // VerifyLock acquired by group shares mutex with standalone DM operating directly on workspaceRoot
    const groupLock = await fx.groupLeadBridge.acquireVerifyLock({ label: 'group-verify' });
    assert.equal(groupLock.acquired, true);
    const dmLock = await fx.dmLeadBridge.acquireVerifyLock({ label: 'dm-verify' });
    assert.equal(dmLock.acquired, false);
    assert.equal(dmLock.holder?.label, 'group-verify');
    assert.equal((await fx.groupLeadBridge.releaseVerifyLock({ token: groupLock.token! })).released, true);

    // Explicit repoRoot selection for secondary bound repo + rejection of unbound repoRoot
    const secondaryJob = await fx.groupLeadBridge.dispatchJob({
      target: 'lead-code',
      mode: 'write',
      writePaths: ['src/b.ts'],
      repoRoot: fx.secondaryRepo,
      title: 'Secondary Repo Job',
      brief: 'Edit secondary repo',
    });
    assert.equal((secondaryJob.job as { cwd: string }).cwd, path.resolve(fx.secondaryRepo));
    await assert.rejects(
      async () => await fx.groupLeadBridge.dispatchJob({
        target: 'lead-code',
        repoRoot: path.join(fx.root, 'unbound-repo'),
        title: 'Invalid Repo',
        brief: 'Should fail',
      }),
      /\[DISPATCH_INVALID_REPO_ROOT\]/,
    );

    // Child artifact receives deduplicated extraDirs + group workspace cwd alongside AGY tempRoot
    const expectedExtraDirs = collectConversationExtraDirs(fx.groupConv);
    const firstCtrl = fx.controls[0]!;
    for (const dir of expectedExtraDirs) {
      assert.equal(firstCtrl.request.artifact.addDirs?.includes(dir), true, `Expected addDirs to include ${dir}`);
    }
    const addDirs = firstCtrl.request.artifact.addDirs ?? [];
    assert.equal(new Set(addDirs).size, addDirs.length, 'addDirs must be deduplicated');
  });

  it('loads real bundled lead-code SOUL.md & manifest defaults and honors explicit caller overrides', async () => {
    const fx = await setupMultiRootDaemon({ holdTurn: true });

    // 1. Default dispatch_job({ target: 'lead-code' }) loads bundled lead-code SOUL.md + inherits model (no stock Hydrogen pin)
    const defaultJob = await fx.groupLeadBridge.dispatchJob({
      target: 'lead-code',
      mode: 'write',
      writePaths: ['packages/daemon-server/src/x.ts'],
      title: 'Real Partner Resolution',
      brief: 'Verify lead-code bundle',
    });
    assert.equal(defaultJob.status, 'running');
    const defaultCtrl = fx.controls[0]!;
    assert.equal(defaultCtrl.request.artifact.harness, 'claude-code');
    assert.notEqual(defaultCtrl.request.modelOverride, 'gemini-4-hydrogen');
    assert.equal(defaultCtrl.request.effortLevel, 'high');
    assert.match(defaultCtrl.request.artifact.subagentSpec.systemPrompt, /lead-code/);
    assert.equal(defaultCtrl.request.artifact.snapshot.allowedNativeTools.includes('Read'), true);
    const workerRuntimeGrant = defaultCtrl.request.artifact.snapshot.resolvedMcpServers.find((m) => m.name === 'mbot-runtime');
    assert.ok(workerRuntimeGrant, 'Dispatched lead-code must receive worker ask_lead-only mbot-runtime grant');
    const grantUrl = (workerRuntimeGrant.spec as { url?: string }).url;
    assert.ok(grantUrl, 'Expected HTTP mbot-runtime grant URL for lead-code');
    const scoutCheck = await fetch(grantUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'mbot_codemode', arguments: { code: 'return await tools.run_readonly_cmd({ command: "pwd" });' } } }),
    });
    const scoutJson = (await scoutCheck.json()) as { result?: { isError?: boolean; content?: Array<{ text?: string }> } };
    assert.equal(scoutJson.result?.isError, true);
    assert.match(scoutJson.result?.content?.[0]?.text ?? '', /\[WORKER_ASK_LEAD_ONLY_FORBIDDEN\]/);

    // 2. Explicit caller overrides (harness: claude-code, systemPrompt) are honored without leaking AGY-only model
    const overrideJob = await fx.groupLeadBridge.dispatchJob({
      target: 'lead-code',
      harness: 'claude-code',
      mode: 'write',
      writePaths: ['packages/web-ui/src/y.ts'],
      title: 'Override Harness',
      brief: 'Run on claude-code',
    });
    assert.equal(overrideJob.status, 'running');
    const overrideCtrl = fx.controls[1]!;
    assert.equal(overrideCtrl.request.artifact.harness, 'claude-code');
    assert.notEqual(overrideCtrl.request.modelOverride, 'gemini-4-hydrogen');
    assert.match(overrideCtrl.request.artifact.subagentSpec.systemPrompt, /lead-code/);

    // 3. Direct resolver honors canonical workspace-first precedence (<workspaceRoot>/partners > <stateDir>/partners > bundled-partners) and systemPrompt override
    const tmpRoot = mkTempDir('mbot-t93-resolver-');
    const stateDir = path.join(tmpRoot, '.mbot');
    const wsRoot = path.join(tmpRoot, 'ws');
    writePartnerFixture(path.join(stateDir, 'partners'), 'lead-code', {
      defaultHarness: 'agy',
      defaultModel: 'gemini-2.5-pro',
      defaultEffort: 'low',
      soul: 'StateDir fallback SOUL',
    });
    const stateDef = resolveManagedPartnerDefinition({ agentName: 'lead-code', stateDir, workspaceRoot: wsRoot });
    assert.equal(stateDef?.systemPrompt, 'StateDir fallback SOUL');
    assert.equal(stateDef?.partnerOrigin, 'state');

    writePartnerFixture(path.join(wsRoot, 'partners'), 'lead-code', {
      defaultHarness: 'claude-code',
      defaultModel: 'claude-sonnet-4-6',
      soul: 'Workspace override SOUL',
    });
    const wsDef = resolveManagedPartnerDefinition({ agentName: 'lead-code', stateDir, workspaceRoot: wsRoot });
    assert.equal(wsDef?.systemPrompt, 'Workspace override SOUL');
    assert.equal(wsDef?.partnerOrigin, 'workspace');
    const applied = applyPartnerDefaultsToSpawnInput({
      parentConversationId: 'c1',
      prompt: 'go',
      harness: 'claude-code',
      model: 'claude-haiku-4-5',
      effort: 'high',
      systemPrompt: 'Caller explicit prompt',
    }, wsDef);
    assert.equal(applied.harness, 'claude-code');
    assert.equal(applied.model, 'claude-haiku-4-5');
    assert.equal(applied.effort, 'high');
    assert.equal(applied.systemPrompt, 'Caller explicit prompt');
  });

  it('converges 3 disjoint wave jobs into 1 <dispatch_wave_settled> wake and auto-drains overlapping 4th job', async () => {
    const fx = await setupMultiRootDaemon({ holdTurn: true });
    const waveId = 'wave-t93-a';

    const j1 = await fx.groupLeadBridge.dispatchJob({
      target: 'lead-code', mode: 'write', writePaths: ['packages/a'], affairKey: 'A-101',
      waveId, wakePolicy: 'on_error_or_wave_idle', title: 'Lane A', brief: 'Work A',
    });
    const j2 = await fx.groupLeadBridge.dispatchJob({
      target: 'lead-code', mode: 'write', writePaths: ['packages/b'], affairKey: 'A-102',
      waveId, wakePolicy: 'on_error_or_wave_idle', title: 'Lane B', brief: 'Work B',
    });
    const j3 = await fx.groupLeadBridge.dispatchJob({
      target: 'lead-code', mode: 'write', writePaths: ['packages/c'], affairKey: 'A-103',
      waveId, wakePolicy: 'on_error_or_wave_idle', title: 'Lane C', brief: 'Work C',
    });
    assert.equal(j1.status, 'running');
    assert.equal(j2.status, 'running');
    assert.equal(j3.status, 'running');
    assert.equal(fx.controls.length, 3);

    // 4th job overlaps Lane A -> blocked_by_conflict
    const j4 = await fx.groupLeadBridge.dispatchJob({
      target: 'lead-code', mode: 'write', writePaths: ['packages/a/sub.ts'], affairKey: 'A-104',
      waveId, wakePolicy: 'on_error_or_wave_idle', title: 'Lane A Followup', brief: 'Work A2',
    });
    assert.equal(j4.status, 'blocked_by_conflict');
    assert.deepEqual(j4.blockedByJobIds, [j1.jobId]);

    const findCtrl = (briefFragment: string) =>
      fx.controls.find((c) => c.sentTexts.some((t) => t.includes(briefFragment)))!;

    // Complete j1 -> auto-drains j4 immediately, still ZERO Lead wakes
    const c1 = findCtrl('Work A');
    c1.recordTouchedFile('packages/a/index.ts');
    c1.finishTurn('Summary A');

    await waitForCondition(() => {
      const snap = fx.service.getConversationDispatchJobs(fx.groupConv.id);
      return snap.jobs.find((j) => j.id === j4.jobId)?.status === 'running' && Boolean(findCtrl('Work A2'));
    }, 'j4 auto-drained on j1 completion');
    assert.equal(
      fx.controls.some((c) => c.request.artifact.partnerId === 'lead-orch'),
      false,
      'Must suppress intermediate Lead wakes while wave jobs remain',
    );

    // Complete j2 and j3 -> j4 still running -> still ZERO Lead wakes
    const c2 = findCtrl('Work B');
    c2.recordTouchedFile('packages/b/index.ts');
    c2.finishTurn('Summary B');
    const c3 = findCtrl('Work C');
    c3.recordTouchedFile('packages/c/index.ts');
    c3.finishTurn('Summary C');

    await waitForCondition(() => {
      const snap = fx.service.getConversationDispatchJobs(fx.groupConv.id);
      return snap.jobs.filter((j) => j.status === 'completed').length === 3;
    }, 'j1-j3 completed');
    assert.equal(fx.controls.some((c) => c.request.artifact.partnerId === 'lead-orch'), false);

    // Complete j4 -> wave goes idle -> exactly 1 consolidated <dispatch_wave_settled> wake to Lead
    const c4 = findCtrl('Work A2');
    c4.recordTouchedFile('packages/a/sub.ts');
    c4.finishTurn('Summary A2');

    await waitForCondition(
      () => fx.controls.some((c) => c.request.artifact.partnerId === 'lead-orch' && c.sentTexts.some((t) => t.includes('<dispatch_wave_settled'))),
      'consolidated wave_settled wake sent to Lead',
    );
    const leadCtrls = fx.controls.filter((c) => c.request.artifact.partnerId === 'lead-orch');
    assert.equal(leadCtrls.length, 1);
    const leadPrompts = leadCtrls[0]!.sentTexts;
    assert.equal(leadPrompts.length, 1);
    const wakeMsg = leadPrompts[0]!;
    assert.match(wakeMsg, /<dispatch_wave_settled waveId="wave-t93-a" total="4" completed="4" failed="0" cancelled="0">/);
    for (const id of [j1.jobId, j2.jobId, j3.jobId, j4.jobId]) {
      assert.equal(wakeMsg.includes(String(id)), true, `Wake summary must list jobId ${String(id)}`);
    }
    assert.equal(wakeMsg.includes('A-101'), true);
    assert.equal(wakeMsg.includes('packages/a/index.ts'), true);
    assert.equal(wakeMsg.includes('packages/a/sub.ts'), true);
    assert.equal(wakeMsg.includes('Summary A2'), true);
  });

  it('enforces MAX_CONCURRENT_LANES cap via MBOT_MAX_CONCURRENT_DISPATCH_JOBS and auto-drains queued slots', async () => {
    assert.equal(resolveMaxConcurrentDispatchJobs(undefined), DEFAULT_MAX_CONCURRENT_DISPATCH_JOBS);
    assert.equal(resolveMaxConcurrentDispatchJobs('0'), DEFAULT_MAX_CONCURRENT_DISPATCH_JOBS);
    assert.equal(resolveMaxConcurrentDispatchJobs('invalid'), DEFAULT_MAX_CONCURRENT_DISPATCH_JOBS);
    assert.equal(resolveMaxConcurrentDispatchJobs('2'), 2);

    const prevEnv = process.env.MBOT_MAX_CONCURRENT_DISPATCH_JOBS;
    process.env.MBOT_MAX_CONCURRENT_DISPATCH_JOBS = '2';
    cleanups.push(() => {
      if (prevEnv === undefined) delete process.env.MBOT_MAX_CONCURRENT_DISPATCH_JOBS;
      else process.env.MBOT_MAX_CONCURRENT_DISPATCH_JOBS = prevEnv;
    });

    const fx = await setupMultiRootDaemon({ holdTurn: true });
    const j1 = await fx.groupLeadBridge.dispatchJob({
      target: 'lead-code', mode: 'write', writePaths: ['packages/one'], title: 'One', brief: 'Lane 1',
      waveId: 'wave-cap', wakePolicy: 'on_error_or_wave_idle',
    });
    const j2 = await fx.groupLeadBridge.dispatchJob({
      target: 'lead-code', mode: 'write', writePaths: ['packages/two'], title: 'Two', brief: 'Lane 2',
      waveId: 'wave-cap', wakePolicy: 'on_error_or_wave_idle',
    });
    const j3 = await fx.groupLeadBridge.dispatchJob({
      target: 'lead-code', mode: 'write', writePaths: ['packages/three'], title: 'Three', brief: 'Lane 3',
      waveId: 'wave-cap', wakePolicy: 'on_error_or_wave_idle',
    });

    assert.equal(j1.status, 'running');
    assert.equal(j2.status, 'running');
    assert.equal(j3.status, 'queued');
    assert.equal(fx.controls.length, 2);

    const c1 = fx.controls.find((c) => c.sentTexts.some((t) => t.includes('Lane 1')))!;
    c1.finishTurn('Lane 1 done');

    await waitForCondition(() => {
      const snap = fx.service.getConversationDispatchJobs(fx.groupConv.id);
      return snap.jobs.find((j) => j.id === j3.jobId)?.status === 'running'
        && fx.controls.some((c) => c.sentTexts.some((t) => t.includes('Lane 3')));
    }, 'queued Lane 3 auto-drained when slot freed');
    assert.equal(fx.controls.some((c) => c.sentTexts.some((t) => t.includes('Lane 3'))), true);
  });

  it('wakes Lead immediately on worker failure even when wakePolicy is on_error_or_wave_idle', async () => {
    const fx = await setupMultiRootDaemon({ holdTurn: true });
    const j1 = await fx.groupLeadBridge.dispatchJob({
      target: 'lead-code', mode: 'write', writePaths: ['packages/x'], affairKey: 'A-ERR',
      waveId: 'wave-err', wakePolicy: 'on_error_or_wave_idle', title: 'Failing Job', brief: 'Will fail',
    });
    const j2 = await fx.groupLeadBridge.dispatchJob({
      target: 'lead-code', mode: 'write', writePaths: ['packages/y'], affairKey: 'A-OK',
      waveId: 'wave-err', wakePolicy: 'on_error_or_wave_idle', title: 'Sibling Job', brief: 'Still running',
    });
    assert.equal(j1.status, 'running');
    assert.equal(j2.status, 'running');

    const failCtrl = fx.controls.find((c) => c.sentTexts.some((t) => t.includes('Will fail')))!;
    failCtrl.failTurn('TOOL_CRASH', 'Simulated compile failure');

    await waitForCondition(
      () => fx.controls.some((c) => c.request.artifact.partnerId === 'lead-orch' && c.sentTexts.some((t) => t.includes('status="failed"'))),
      'immediate Lead wake on worker failure',
    );
    const leadCtrl = fx.controls.find((c) => c.request.artifact.partnerId === 'lead-orch')!;
    assert.match(leadCtrl.sentTexts[0]!, /<dispatch_job_settled jobId="[^"]+" target="lead-code" kind="subagent" status="failed" remainingActiveJobs="1">/);
    assert.match(leadCtrl.sentTexts[0]!, /Simulated compile failure/);
  });

  it('runs idempotent SQLite migration on legacy group_dispatch_jobs table and maps waveId/wakePolicy', () => {
    const db = new DatabaseSync(':memory:');
    cleanups.push(() => db.close());

    db.exec(`
      CREATE TABLE group_dispatch_jobs (
        id TEXT PRIMARY KEY,
        conversation_id TEXT NOT NULL,
        thread_id TEXT,
        cwd TEXT NOT NULL,
        parent_partner_id TEXT NOT NULL,
        target_partner_id TEXT NOT NULL,
        target_kind TEXT NOT NULL,
        run_id TEXT,
        mode TEXT NOT NULL,
        write_paths_json TEXT NOT NULL DEFAULT '[]',
        delivery TEXT NOT NULL,
        status TEXT NOT NULL,
        title TEXT NOT NULL,
        brief TEXT NOT NULL,
        affair_key TEXT,
        blocked_by_json TEXT NOT NULL DEFAULT '[]',
        priority INTEGER NOT NULL DEFAULT 100,
        result_summary TEXT,
        error_message TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        completed_at TEXT
      );
    `);
    db.prepare(`
      INSERT INTO group_dispatch_jobs (
        id, conversation_id, cwd, parent_partner_id, target_partner_id, target_kind,
        mode, write_paths_json, delivery, status, title, brief, created_at, updated_at
      ) VALUES ('legacy-1', 'conv-legacy', '/repo', 'lead-orch', 'lead-code', 'subagent',
        'write', '["src/a.ts"]', 'new', 'completed', 'Legacy', 'Legacy brief', '2026-12-09T00:00:00Z', '2026-12-09T00:00:00Z')
    `).run();

    // Instantiate twice to guarantee idempotency
    const store1 = new DispatchJobStore(db);
    const store2 = new DispatchJobStore(db);

    const legacy = store2.getJob('legacy-1');
    assert.ok(legacy);
    assert.equal(legacy.waveId, null);
    assert.equal(legacy.wakePolicy, 'each');

    const created = store1.createJob({
      conversationId: 'conv-legacy',
      cwd: '/repo',
      parentPartnerId: 'lead-orch',
      targetPartnerId: 'lead-code',
      targetKind: 'subagent',
      mode: 'write',
      writePaths: ['src/b.ts'],
      delivery: 'new',
      status: 'running',
      title: 'Wave Job',
      brief: 'Wave brief',
      affairKey: 'A-41',
      waveId: 'wave-mig',
      wakePolicy: 'on_error_or_wave_idle',
    });
    assert.equal(created.waveId, 'wave-mig');
    assert.equal(created.wakePolicy, 'on_error_or_wave_idle');
    assert.deepEqual(store2.listJobsByWave('conv-legacy', 'wave-mig').map((j) => j.id), [created.id]);

    const wavePrompt = buildWaveSettledWakePrompt('wave-mig', [created], new Map([[created.id, ['src/b.ts']]]));
    assert.match(wavePrompt, /waveId="wave-mig"/);
    assert.equal(resolveEffectiveDispatchCwd({
      id: 'c-fallback',
      kind: 'group',
      title: 'Fallback',
      replyMode: 'lead',
      cwd: '/tmp/workspaces/groups/conv_missing',
      keepAlive: true,
      members: [],
      meta: { extraDirs: ['/tmp/nonexistent-t93-dir'] },
      archivedAt: null,
      trashedAt: null,
      createdAt: '2026-12-10T00:00:00Z',
      updatedAt: '2026-12-10T00:00:00Z',
    } as ConversationRecord), path.resolve('/tmp/workspaces/groups/conv_missing'));
  });
});
