/**
 * Purpose: Tests for Track T172 non-blocking managed harness dispatch, async failure/disconnect handling, wave idempotency, forceRetry, and subtree repoRoot.
 * Context: Verifies ManagedHarnessManager, DispatchQueueService, dispatch-wave-helper, and codemode dispatch-tools end-to-end.
 * Exports/Usage: Executed via `node --test packages/daemon-server/tests/t172-nonblocking-dispatch-and-idempotency.test.ts`.
 * Prerequisites: Node >= 22.18.0 with built-in node:test and node:assert/strict.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import {
  SessionRunnerBrokerClient,
  SessionRunnerBrokerServer,
  createCodemodeToolsApi,
  createDefaultBuiltInArtifact,
  executeCodemode,
  readBrokerDiscoveryRecord,
  type HarnessAdapter,
  type HarnessId,
  type HarnessSessionHandle,
  type NormalizedTurnEvent,
  type OpenPartnerSessionRequest,
} from '@multiagent/agent-bridge';
import { createMbotDaemon, type ConversationRecord } from '../src/index.ts';
import { ManagedHarnessManager } from '../src/orchestrator/managed-harness-manager.ts';
import { resolveEffectiveDispatchCwd } from '../src/orchestrator/dispatch-wave-helper.ts';
import { ManagedHarnessStore } from '../src/db/managed-harness-store.ts';
import { DaemonSqliteStore } from '../src/db/sqlite-store.ts';
import type { EngineService } from '../src/engines/engine-service.ts';
import { runCleanups } from './helpers/broker-cleanup.ts';

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  await runCleanups(cleanups, []);
});

function mkTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writePartnerFixture(
  partnersRootDir: string,
  id: string,
  opts?: { delegatesTo?: string[]; mbotControlEnabled?: boolean },
): void {
  const dir = path.join(partnersRootDir, id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'manifest.json'),
    JSON.stringify({
      id,
      name: id,
      description: `Test partner ${id}`,
      defaultHarness: 'claude-code',
      modelTier: 'pro',
      nativeTools: ['Read', 'Write'],
      skills: [],
      mcpServers: [],
      ...(opts?.delegatesTo ? { delegatesTo: opts.delegatesTo } : {}),
      ...(opts?.mbotControlEnabled !== undefined ? { mbotControlEnabled: opts.mbotControlEnabled } : {}),
    }),
    'utf8',
  );
  fs.writeFileSync(path.join(dir, 'SOUL.md'), `You are ${id}.\n`, 'utf8');
}

interface PromptGateControl {
  readonly request: OpenPartnerSessionRequest;
  readonly closed: boolean;
  readonly promptStarted: Promise<void>;
  finishTurn: (finalText?: string) => void;
  rejectPrompt: (err: Error) => void;
}

function createGatedAdapter(
  harness: HarnessId,
  controls: PromptGateControl[],
  options?: { hangSendPrompt?: boolean },
): HarnessAdapter {
  let seqCounter = 0;
  return {
    id: harness,
    async openSession(request: OpenPartnerSessionRequest): Promise<HarnessSessionHandle> {
      const sessionId = request.daemonSessionId ?? request.sessionId ?? `sess-${++seqCounter}`;
      let seq = 0;
      let state: 'idle' | 'running' | 'closed' = 'idle';
      const listeners = new Set<(ev: NormalizedTurnEvent) => void>();
      let rejectPromptFn: ((err: Error) => void) | undefined;
      let resolvePromptFn: ((val: { turnId: string }) => void) | undefined;
      let markPromptStarted!: () => void;
      const promptStarted = new Promise<void>((resolve) => {
        markPromptStarted = resolve;
      });
      const emit = (partial: Record<string, unknown>) => {
        seq += 1;
        const ev = {
          ...partial,
          seq,
          sessionId,
          partnerId: request.artifact.partnerId,
          timestamp: new Date().toISOString(),
        } as NormalizedTurnEvent;
        for (const l of listeners) l(ev);
      };
      const ctrl: PromptGateControl = {
        request,
        promptStarted,
        get closed() {
          return state === 'closed';
        },
        finishTurn(finalText = 'Done') {
          emit({ kind: 'text_delta', turnId: 'turn-1', delta: finalText });
          state = 'idle';
          emit({ kind: 'turn_completed', turnId: 'turn-1', stopReason: 'end_turn', usage: { totalContextTokens: 100 } });
          resolvePromptFn?.({ turnId: 'turn-1' });
        },
        rejectPrompt(err: Error) {
          state = 'idle';
          rejectPromptFn?.(err);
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
          latestSeq: seq,
          runtimeEpochSha256: request.artifact.snapshot.runtimeEpochSha256,
          driftDetected: false,
          updatedAt: new Date().toISOString(),
        }),
        async sendPrompt(input) {
          state = 'running';
          emit({ kind: 'turn_started', turnId: 'turn-1', promptText: input.text });
          markPromptStarted();
          if (options?.hangSendPrompt) {
            return new Promise<{ turnId: string }>((resolve, reject) => {
              resolvePromptFn = resolve;
              rejectPromptFn = reject;
            });
          }
          return { turnId: 'turn-1' };
        },
        async steer() { return { outcome: 'injected' }; },
        async respondPermission() {},
        async updateSessionConfig() {},
        async abort() { state = 'idle'; },
        async close() {
          state = 'closed';
          listeners.clear();
        },
        subscribe(listener) {
          listeners.add(listener);
          return () => { listeners.delete(listener); };
        },
      };
    },
  };
}

describe('Track T172: non-blocking dispatch, async failure guard, wave idempotency & subtree repoRoot', () => {
  it('persists job.runId immediately while sendPrompt is still pending and preserves wait:true terminal resolution', async () => {
    const root = mkTempDir('t172-nonblock-');
    const workspaceRoot = path.join(root, 'repo');
    const stateDir = path.join(root, '.mbot');
    const partnersDir = path.join(root, 'partners');
    fs.mkdirSync(workspaceRoot, { recursive: true });
    fs.mkdirSync(stateDir, { recursive: true });
    writePartnerFixture(partnersDir, 'lead-orch', { delegatesTo: ['lead-code'], mbotControlEnabled: true });

    const controls: PromptGateControl[] = [];
    const broker = new SessionRunnerBrokerServer({
      stateDir,
      adapters: {
        'claude-code': createGatedAdapter('claude-code', controls, { hangSendPrompt: true }),
        agy: createGatedAdapter('agy', controls, { hangSendPrompt: true }),
      },
    });
    await broker.start();
    cleanups.push(() => broker.shutdown({ killSessions: true }));

    const client = await SessionRunnerBrokerClient.connect(readBrokerDiscoveryRecord(stateDir)!);
    cleanups.push(() => client.closeClientOnly());

    const daemon = createMbotDaemon({
      dbPath: path.join(root, 'daemon.sqlite'),
      partnersRootDir: partnersDir,
      workspaceRoot,
      stateDir,
      seedOptionalBundled: false,
      brokerMode: 'auto',
      brokerClient: client,
      keepDaemonAlive: false,
      autoStartScheduler: false,
      webUiDistDir: false,
    });
    await daemon.start();
    cleanups.push(() => daemon.stop({ killSessions: true }));

    const conv = await daemon.service.createConversation({
      kind: 'group',
      title: 'T172 Group',
      cwd: workspaceRoot,
      members: [{ partnerId: 'lead-orch', role: 'lead', harness: 'claude-code' }],
    });
    const bridge = daemon.service.dispatchQueueService.createToolBridge({
      conversationId: conv.id,
      threadId: null,
      partnerId: 'lead-orch',
    });

    // 1. dispatchJob returns immediately with status='running' and persisted job.runId even though sendPrompt is hanging
    const startedAt = Date.now();
    const res = await bridge.dispatchJob({
      target: 'lead-code',
      title: 'Immediate RunId',
      brief: 'Long task',
      harness: 'claude-code',
    });
    const elapsedMs = Date.now() - startedAt;
    assert.ok(elapsedMs < 2_000, `dispatchJob blocked unexpectedly for ${elapsedMs}ms`);
    assert.equal(res.status, 'running');
    assert.ok(typeof res.runId === 'string' && res.runId.length > 0);
    const persistedJob = daemon.service.dispatchQueueService.getSnapshot(conv.id).jobs.find((j) => j.id === String(res.jobId));
    assert.equal(persistedJob?.runId, res.runId);

    // 2. Finish turn and check wait:true bounded resolution
    controls[0]!.finishTurn('All done');
    const waitPromise = daemon.service.managedHarnessManager.spawnManagedHarness({
      parentConversationId: conv.id,
      parentPartnerId: 'lead-orch',
      harness: 'claude-code',
      role: 'lo-worker',
      title: 'Wait True Test',
      prompt: 'Complete via wait:true',
      wait: true,
      timeoutMs: 3_000,
    });
    while (controls.length < 2) await new Promise((r) => setTimeout(r, 10));
    controls[1]!.finishTurn('Waited Output');
    const waitedRun = await waitPromise;
    assert.equal(waitedRun.status, 'completed');
    assert.equal(waitedRun.finalOutput, 'Waited Output');
  });

  it('keeps running on async transient disconnect and marks failed + releases AGY lease on non-transient async prompt failure', async () => {
    const root = mkTempDir('t172-async-err-');
    const stateDir = path.join(root, '.mbot');
    fs.mkdirSync(stateDir, { recursive: true });
    const sqliteStore = new DaemonSqliteStore(path.join(stateDir, 'daemon.sqlite'));
    cleanups.push(() => sqliteStore.close());
    const managedStore = new ManagedHarnessStore(sqliteStore.db);

    const controls: PromptGateControl[] = [];
    const broker = new SessionRunnerBrokerServer({
      stateDir,
      adapters: {
        'claude-code': createGatedAdapter('claude-code', controls, { hangSendPrompt: true }),
        agy: createGatedAdapter('agy', controls, { hangSendPrompt: true }),
      },
    });
    await broker.start();
    cleanups.push(() => broker.shutdown({ killSessions: true }));

    const client = await SessionRunnerBrokerClient.connect(readBrokerDiscoveryRecord(stateDir)!);
    cleanups.push(() => client.closeClientOnly());

    let activeLeases = 0;
    let recordedFailure = '';
    const mockEngineService = {
      configStore: {
        getConfig: () => ({ claudeProviders: [], agyApiProviders: [] }),
        getActiveClaudeProvider: () => undefined,
      },
      getBinaryPathOverride: () => undefined,
      getExtraEnv: () => undefined,
      resolveAgyLaunchIsolation: () => ({
        accountId: 'acc-1',
        geminiDir: path.join(stateDir, 'agy-acc-1', 'gemini'),
        appDataDir: path.join(stateDir, 'agy-acc-1', 'app'),
      }),
      agyAccountPool: {
        stateDir,
        resolveLaunchIsolation: () => ({
          accountId: 'acc-1',
          geminiDir: path.join(stateDir, 'agy-acc-1', 'gemini'),
          appDataDir: path.join(stateDir, 'agy-acc-1', 'app'),
        }),
        acquireLease: () => {
          activeLeases += 1;
          let released = false;
          return () => {
            if (released) return;
            released = true;
            activeLeases -= 1;
          };
        },
        recordPassiveAccountError: (_id: string, msg: string) => {
          recordedFailure = msg;
          return { cooledDown: true };
        },
        markAccountCooldown: (_id: string, _ms: number, msg: string) => {
          recordedFailure = msg;
        },
      },
    } as unknown as EngineService;

    const settledRuns: string[] = [];
    const manager = new ManagedHarnessManager({
      managedStore,
      sqliteStore,
      workspaceRoot: root,
      stateDir,
      getBrokerClient: async () => client,
      emitStreamEvent: (ev) => ({
        seq: 1,
        timestamp: ev.timestamp ?? new Date().toISOString(),
        conversationId: ev.conversationId,
        threadId: ev.threadId,
        payload: ev.payload,
      }),
      engineService: mockEngineService,
      onRunSettled: (run) => {
        settledRuns.push(run.runId);
      },
    });
    cleanups.push(() => manager.closeAll({ killSessions: true }));

    // 1. Non-transient async sendPrompt failure marks run failed, records passive AGY failure, and releases lease
    const agyRun = await manager.spawnManagedHarness({
      parentConversationId: 'conv-async-fail',
      harness: 'agy',
      role: 'lo-worker',
      prompt: 'Fail asynchronously',
    });
    assert.equal(agyRun.status, 'running');
    assert.equal(activeLeases, 1);

    await controls[0]!.promptStarted;
    controls[0]!.rejectPrompt(new Error('Upstream quota exceeded (429)'));
    await new Promise((r) => setTimeout(r, 50));

    const failedRecord = managedStore.getRun(agyRun.runId);
    assert.equal(failedRecord?.status, 'failed');
    assert.match(failedRecord?.errorMessage ?? '', /Upstream quota exceeded/);
    assert.equal(activeLeases, 0, 'AGY lease must be released on non-transient async prompt failure');
    assert.match(recordedFailure, /Upstream quota exceeded/);
    assert.equal(controls[0]?.closed, true);
    assert.deepEqual(settledRuns, [agyRun.runId]);

    // 2. Transient disconnect keeps status='running' and leaves remote broker session open
    const transientRun = await manager.spawnManagedHarness({
      parentConversationId: 'conv-async-transient',
      harness: 'claude-code',
      role: 'lo-worker',
      prompt: 'Transient disconnect mid-prompt',
    });
    assert.equal(transientRun.status, 'running');
    await controls[1]!.promptStarted;
    await client.closeClientOnly();
    await new Promise((r) => setTimeout(r, 50));

    const persistedTransient = managedStore.getRun(transientRun.runId);
    assert.equal(persistedTransient?.status, 'running');
    assert.equal(controls[1]?.closed, false);
    assert.equal(settledRuns.length, 1);
  });

  it('deduplicates wave-scoped dispatch_job via codemode unless forceRetry:true, and allows subtree repoRoot with Allowed roots diagnostics', async () => {
    const root = mkTempDir('t172-idem-');
    const mainRepo = path.join(root, 'main-repo');
    const subRepo = path.join(mainRepo, 'packages', 'agent-bridge');
    const secondaryRepo = path.join(root, 'secondary-repo');
    const groupWorkspace = path.join(root, 'workspaces', 'groups', 'conv_g1');
    const stateDir = path.join(root, '.mbot');
    const partnersDir = path.join(root, 'partners');
    fs.mkdirSync(subRepo, { recursive: true });
    fs.mkdirSync(secondaryRepo, { recursive: true });
    fs.mkdirSync(groupWorkspace, { recursive: true });
    fs.mkdirSync(stateDir, { recursive: true });
    writePartnerFixture(partnersDir, 'lead-orch', { delegatesTo: ['lead-code'], mbotControlEnabled: true });

    const controls: PromptGateControl[] = [];
    const broker = new SessionRunnerBrokerServer({
      stateDir,
      adapters: {
        'claude-code': createGatedAdapter('claude-code', controls, { hangSendPrompt: true }),
      },
    });
    await broker.start();
    cleanups.push(() => broker.shutdown({ killSessions: true }));

    const client = await SessionRunnerBrokerClient.connect(readBrokerDiscoveryRecord(stateDir)!);
    cleanups.push(() => client.closeClientOnly());

    const daemon = createMbotDaemon({
      dbPath: path.join(root, 'daemon.sqlite'),
      partnersRootDir: partnersDir,
      workspaceRoot: mainRepo,
      stateDir,
      seedOptionalBundled: false,
      brokerMode: 'auto',
      brokerClient: client,
      keepDaemonAlive: false,
      autoStartScheduler: false,
      webUiDistDir: false,
    });
    await daemon.start();
    cleanups.push(() => daemon.stop({ killSessions: true }));

    const conv = await daemon.service.createConversation({
      kind: 'group',
      title: 'Idem Group',
      cwd: mainRepo,
      extraDirs: [mainRepo, secondaryRepo],
      members: [{ partnerId: 'lead-orch', role: 'lead', harness: 'claude-code' }],
    });
    const toolsApi = createCodemodeToolsApi({
      partnerId: 'lead-orch',
      conversationId: conv.id,
      workspaceRoot: mainRepo,
      snapshot: createDefaultBuiltInArtifact({
        partnerId: 'lead-orch',
        harness: 'claude-code',
        harnessModel: 'claude-sonnet-4-6',
      }).snapshot,
      dispatchBridge: daemon.service.dispatchQueueService.createToolBridge({
        conversationId: conv.id,
        threadId: null,
        partnerId: 'lead-orch',
      }),
    });

    // 1. Subtree repoRoot resolves cleanly inside bound mainRepo
    assert.equal(resolveEffectiveDispatchCwd(conv as ConversationRecord, subRepo), path.resolve(subRepo));
    const subtreeExec = await executeCodemode({
      tools: toolsApi as unknown as Record<string, unknown>,
      code: `
        return await tools.dispatch_job({
          target: 'lead-code',
          harness: 'claude-code',
          mode: 'write',
          writePaths: ['src/z.ts', 'src/a.ts'],
          title: 'Wave Task One',
          brief: 'Implement task one',
          waveId: 'wave-t172',
          repoRoot: ${JSON.stringify(subRepo)},
        });
      `,
    });
    assert.equal(subtreeExec.ok, true, subtreeExec.error);
    const firstRes = subtreeExec.result as { jobId: string; status: string; deduplicated?: boolean; job: { cwd: string } };
    assert.equal(firstRes.status, 'running');
    assert.equal(firstRes.deduplicated, undefined);
    assert.equal(firstRes.job.cwd, path.resolve(subRepo));

    // 2. Zombie duplicate dispatch in same wave (even with whitespace/case variation and reordered writePaths) returns deduplicated:true
    const dupExec = await executeCodemode({
      tools: toolsApi as unknown as Record<string, unknown>,
      code: `
        return await tools.dispatch_job({
          target: 'lead-code',
          harness: 'claude-code',
          mode: 'write',
          writePaths: ['./src/a.ts', 'src/z.ts'],
          title: '  wave   task  one  ',
          brief: 'Zombie retry',
          waveId: 'wave-t172',
          repoRoot: ${JSON.stringify(subRepo)},
        });
      `,
    });
    assert.equal(dupExec.ok, true, dupExec.error);
    const dupRes = dupExec.result as { jobId: string; deduplicated?: boolean };
    assert.equal(dupRes.jobId, firstRes.jobId);
    assert.equal(dupRes.deduplicated, true);
    assert.equal(daemon.service.dispatchQueueService.getSnapshot(conv.id).jobs.length, 1);

    // 3. Even after completed, wave duplicate without forceRetry returns deduplicated:true
    controls[0]!.finishTurn('Completed first');
    await new Promise((r) => setTimeout(r, 30));
    const completedDupExec = await executeCodemode({
      tools: toolsApi as unknown as Record<string, unknown>,
      code: `
        return await tools.dispatch_job({
          target: 'lead-code',
          harness: 'claude-code',
          mode: 'write',
          writePaths: ['src/a.ts', 'src/z.ts'],
          title: 'Wave Task One',
          brief: 'After completion without forceRetry',
          waveId: 'wave-t172',
        });
      `,
    });
    assert.equal(completedDupExec.ok, true, completedDupExec.error);
    assert.equal((completedDupExec.result as { jobId: string; deduplicated?: boolean }).deduplicated, true);
    assert.equal(daemon.service.dispatchQueueService.getSnapshot(conv.id).jobs.length, 1);

    // 4. With forceRetry: true through codemode dispatch_job, a fresh job is created
    const forcedExec = await executeCodemode({
      tools: toolsApi as unknown as Record<string, unknown>,
      code: `
        return await tools.dispatch_job({
          target: 'lead-code',
          harness: 'claude-code',
          mode: 'write',
          writePaths: ['src/a.ts', 'src/z.ts'],
          title: 'Wave Task One',
          brief: 'Explicit forceRetry',
          waveId: 'wave-t172',
          forceRetry: true,
        });
      `,
    });
    assert.equal(forcedExec.ok, true, forcedExec.error);
    const forcedRes = forcedExec.result as { jobId: string; deduplicated?: boolean };
    assert.notEqual(forcedRes.jobId, firstRes.jobId);
    assert.equal(forcedRes.deduplicated, undefined);
    assert.equal(daemon.service.dispatchQueueService.getSnapshot(conv.id).jobs.length, 2);

    // 5. Invalid / escaping / non-existent repoRoot throws [DISPATCH_INVALID_REPO_ROOT] with Allowed roots: [...]
    const outsidePath = path.join(root, 'unbound-dir');
    fs.mkdirSync(outsidePath, { recursive: true });
    assert.throws(
      () => resolveEffectiveDispatchCwd(conv as ConversationRecord, outsidePath),
      (err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        assert.match(msg, /\[DISPATCH_INVALID_REPO_ROOT\]/);
        assert.match(msg, /Allowed roots: \[/);
        assert.ok(msg.includes(path.resolve(mainRepo)));
        assert.ok(msg.includes(path.resolve(secondaryRepo)));
        return true;
      },
    );
    assert.throws(
      () => resolveEffectiveDispatchCwd(conv as ConversationRecord, path.join(mainRepo, 'nonexistent-sub')),
      /\[DISPATCH_INVALID_REPO_ROOT\][\s\S]*Allowed roots: \[/,
    );
  });
});
