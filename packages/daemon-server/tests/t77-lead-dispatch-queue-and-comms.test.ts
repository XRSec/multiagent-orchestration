/**
 * Purpose: Unit and end-to-end integration tests for Track T77 Part B (Lead dispatch queue, path leases, verify lock, comms, HTTP/SSE).
 * Context: Verifies DispatchJobStore path arbitration, VerifyLockManager, ManagedHarnessManager steer fallback, DispatchQueueService, HTTP route, and live-only SSE.
 * Exports/Usage: Executed via `node --test packages/daemon-server/tests/t77-lead-dispatch-queue-and-comms.test.ts`.
 * Prerequisites: Node >= 22.18.0 (node:test, node:assert/strict, node:http), @multiagent/agent-bridge, and ../src/index.ts.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import {
  SessionRunnerBrokerClient,
  SessionRunnerBrokerServer,
  createCodemodeToolsApi,
  readBrokerDiscoveryRecord,
  type GroupDispatchToolBridge,
} from '@multiagent/agent-bridge';
import type {
  HarnessAdapter,
  HarnessId,
  HarnessSessionHandle,
  NormalizedTurnEvent,
  OpenPartnerSessionRequest,
  SteerFallbackReason,
} from '@multiagent/agent-bridge/contracts';
import {
  MbotDaemonService,
  VerifyLockManager,
  createMbotDaemon,
  findConflictingJobs,
  normalizeLeasePath,
  pathsOverlap,
  type DaemonStreamEnvelope,
  type DispatchJobRecord,
  type DispatchJobsSnapshot,
} from '../src/index.ts';

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

interface FakeSessionControl {
  readonly request: OpenPartnerSessionRequest;
  readonly sentTexts: string[];
  readonly steeredTexts: string[];
  emit(partial: DistributiveOmit<NormalizedTurnEvent, 'seq' | 'sessionId' | 'partnerId' | 'timestamp'>): void;
  finishTurn(text?: string): void;
  failTurn(code: string, message: string): void;
  aborted: boolean;
  closed: boolean;
}

const cleanups: Array<() => Promise<void> | void> = [];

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

function writePartnerFixture(
  partnersRootDir: string,
  id: string,
  opts?: { defaultHarness?: HarnessId; delegatesTo?: string[]; mbotControlEnabled?: boolean },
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

function createFakeAdapter(
  harness: HarnessId,
  controls: FakeSessionControl[],
  options?: {
    holdTurn?: boolean;
    steerOutcome?: 'injected' | 'fallback_queued';
    steerReason?: SteerFallbackReason;
  },
): HarnessAdapter {
  let sessionCounter = 0;
  return {
    id: harness,
    async openSession(request: OpenPartnerSessionRequest): Promise<HarnessSessionHandle> {
      const sessionId = request.daemonSessionId ?? request.sessionId ?? `sess-${++sessionCounter}`;
      let seq = 0;
      let turnCounter = 0;
      let state: 'idle' | 'running' | 'closed' = 'idle';
      let activeTurnId: string | undefined;
      const listeners = new Set<(ev: NormalizedTurnEvent) => void>();
      const ctrl: FakeSessionControl = {
        request,
        sentTexts: [],
        steeredTexts: [],
        aborted: false,
        closed: false,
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
          if (!options?.holdTurn) {
            ctrl.finishTurn(`Echo: ${input.text}`);
          }
          return { turnId };
        },
        async steer(input) {
          ctrl.steeredTexts.push(input.text);
          const outcome = options?.steerOutcome ?? 'injected';
          return outcome === 'fallback_queued'
            ? { outcome: 'fallback_queued', reason: options?.steerReason ?? 'STEER_UNSUPPORTED' }
            : { outcome: 'injected' };
        },
        async respondPermission() {},
        async updateSessionConfig() {},
        async abort() {
          ctrl.aborted = true;
          state = 'idle';
          activeTurnId = undefined;
        },
        async close() {
          ctrl.closed = true;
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

async function setupDaemonFixture(options?: {
  holdTurn?: boolean;
  steerOutcome?: 'injected' | 'fallback_queued';
  steerReason?: SteerFallbackReason;
}) {
  const root = mkTempDir('mbot-t77-');
  const workspaceRoot = path.join(root, 'repo');
  const stateDir = path.join(root, '.mbot');
  const partnersRootDir = path.join(root, 'partners');
  fs.mkdirSync(workspaceRoot, { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });
  writePartnerFixture(partnersRootDir, 'lead-orch', {
    defaultHarness: 'claude-code',
    delegatesTo: ['lead-code'],
    mbotControlEnabled: true,
  });
  writePartnerFixture(partnersRootDir, 'backend', { defaultHarness: 'claude-code' });
  writePartnerFixture(partnersRootDir, 'reviewer', { defaultHarness: 'claude-code' });

  const controls: FakeSessionControl[] = [];
  const adapter = createFakeAdapter('claude-code', controls, options);
  const brokerServer = new SessionRunnerBrokerServer({
    stateDir,
    adapters: { 'claude-code': adapter, agy: createFakeAdapter('agy', controls, options) },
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
  const addr = await daemon.start();
  cleanups.push(() => daemon.stop({ killSessions: true }));

  const service: MbotDaemonService = daemon.service;
  const conv = await service.createConversation({
    kind: 'group',
    title: 'T77 Dispatch Group',
    cwd: workspaceRoot,
    distillMode: 'off',
    members: [
      { partnerId: 'lead-orch', harness: 'claude-code', role: 'lead' },
      { partnerId: 'backend', harness: 'claude-code', role: 'specialist' },
      { partnerId: 'reviewer', harness: 'claude-code', role: 'specialist' },
    ],
  });

  const leadBridge: GroupDispatchToolBridge = service.dispatchQueueService.createToolBridge({
    conversationId: conv.id,
    threadId: null,
    partnerId: 'lead-orch',
  });
  const backendBridge: GroupDispatchToolBridge = service.dispatchQueueService.createToolBridge({
    conversationId: conv.id,
    threadId: null,
    partnerId: 'backend',
  });

  return { root, workspaceRoot, stateDir, service, addr, conv, controls, leadBridge, backendBridge };
}

async function waitForCondition(predicate: () => boolean, label: string, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  assert.fail(`Timed out waiting for: ${label}`);
}

function httpGetJson(baseUrl: string, routePath: string): Promise<{ status: number; body: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const url = new URL(routePath, baseUrl);
    http.get(url, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => {
        resolve({
          status: res.statusCode ?? 0,
          body: JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>,
        });
      });
    }).on('error', reject);
  });
}

function openSseReader(baseUrl: string, routePath: string) {
  const events: Array<{ event: string; data: DaemonStreamEnvelope }> = [];
  const url = new URL(routePath, baseUrl);
  const req = http.request(url, { method: 'GET' }, (res) => {
    let buf = '';
    res.setEncoding('utf8');
    res.on('data', (chunk: string) => {
      buf += chunk;
      let idx: number;
      while ((idx = buf.indexOf('\n\n')) !== -1) {
        const frame = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        const lines = frame.split('\n').filter((l) => !l.startsWith(':') && l.trim().length > 0);
        let event = 'message';
        const dataLines: string[] = [];
        for (const l of lines) {
          if (l.startsWith('event: ')) event = l.slice(7).trim();
          else if (l.startsWith('data: ')) dataLines.push(l.slice(6));
        }
        if (dataLines.length > 0) {
          events.push({ event, data: JSON.parse(dataLines.join('\n')) as DaemonStreamEnvelope });
        }
      }
    });
  });
  req.end();
  cleanups.push(() => { req.destroy(); });
  return {
    events,
    close: () => req.destroy(),
  };
}

describe('Track T77 Part B.3-B.5: dispatch queue, path leases, verify lock, comms, HTTP/SSE', () => {
  it('normalizes lease paths and enforces accurate overlap matrix without sibling prefix false positives', () => {
    assert.equal(normalizeLeasePath(''), '*');
    assert.equal(normalizeLeasePath('.'), '*');
    assert.equal(normalizeLeasePath('./'), '*');
    assert.equal(normalizeLeasePath('*'), '*');
    assert.equal(normalizeLeasePath('**'), '*');
    assert.equal(normalizeLeasePath('.\\packages\\\\web-ui/'), 'packages/web-ui');
    assert.equal(normalizeLeasePath('././packages/daemon-server/src/'), 'packages/daemon-server/src');

    assert.equal(pathsOverlap('*', 'packages/web-ui'), true);
    assert.equal(pathsOverlap('packages/web-ui', '**'), true);
    assert.equal(pathsOverlap('packages/web-ui', 'packages/web-ui'), true);
    assert.equal(pathsOverlap('packages/web-ui', 'packages/web-ui/src/App.tsx'), true);
    assert.equal(pathsOverlap('packages/web-ui/src/App.tsx', 'packages/web-ui'), true);
    assert.equal(pathsOverlap('packages/web-ui', 'packages/web-ui-v2'), false);
    assert.equal(pathsOverlap('packages/web-ui-v2/index.ts', 'packages/web-ui'), false);

    const active: DispatchJobRecord[] = [
      {
        id: 'job-write',
        conversationId: 'c1',
        threadId: null,
        cwd: '/repo',
        parentPartnerId: 'lead-orch',
        targetPartnerId: 'lead-code',
        targetKind: 'subagent',
        runId: 'r1',
        mode: 'write',
        writePaths: ['packages/web-ui'],
        delivery: 'new',
        status: 'waiting_lead_answer',
        title: 'UI',
        brief: 'edit ui',
        affairKey: null,
        waveId: null,
        wakePolicy: 'each',
        blockedByJobIds: [],
        priority: 100,
        resultSummary: null,
        errorMessage: null,
        createdAt: '2026-12-09T00:00:00.000Z',
        updatedAt: '2026-12-09T00:00:00.000Z',
        completedAt: null,
      },
      {
        id: 'job-readonly',
        conversationId: 'c1',
        threadId: null,
        cwd: '/repo',
        parentPartnerId: 'lead-orch',
        targetPartnerId: 'lead-code',
        targetKind: 'subagent',
        runId: 'r2',
        mode: 'read_only',
        writePaths: [],
        delivery: 'new',
        status: 'running',
        title: 'Inspect',
        brief: 'read',
        affairKey: null,
        waveId: null,
        wakePolicy: 'each',
        blockedByJobIds: [],
        priority: 100,
        resultSummary: null,
        errorMessage: null,
        createdAt: '2026-12-09T00:00:00.000Z',
        updatedAt: '2026-12-09T00:00:00.000Z',
        completedAt: null,
      },
    ];
    assert.deepEqual(findConflictingJobs(['packages/web-ui-v2'], active), []);
    assert.deepEqual(findConflictingJobs(['packages/web-ui/src/main.tsx'], active).map((j) => j.id), ['job-write']);
  });

  it('runs disjoint writePaths subagent jobs in parallel, parks overlapping job, and auto-drains on completion', async () => {
    const fx = await setupDaemonFixture({ holdTurn: true });

    const jobA = await fx.leadBridge.dispatchJob({
      target: 'lead-code',
      mode: 'write',
      writePaths: ['packages/web-ui'],
      title: 'Update Web UI',
      brief: 'Modify UI components',
    });
    const jobB = await fx.leadBridge.dispatchJob({
      target: 'lead-code',
      mode: 'write',
      writePaths: ['packages/daemon-server'],
      title: 'Update Daemon',
      brief: 'Modify daemon routes',
    });

    assert.equal(jobA.status, 'running');
    assert.equal(jobB.status, 'running');
    assert.notEqual(jobA.runId, jobB.runId);
    assert.equal(fx.controls.length, 2);

    const jobC = await fx.leadBridge.dispatchJob({
      target: 'lead-code',
      mode: 'write',
      writePaths: ['packages/web-ui/src/App.tsx'],
      title: 'Polish App.tsx',
      brief: 'Initial brief',
    });
    assert.equal(jobC.status, 'blocked_by_conflict');
    assert.deepEqual(jobC.blockedByJobIds, [jobA.jobId]);
    assert.equal(fx.controls.length, 2);

    const updated = await fx.leadBridge.manageJob({
      action: 'update_queued',
      jobId: String(jobC.jobId),
      brief: 'Updated brief before execution',
    });
    assert.equal((updated.job as DispatchJobRecord).brief, 'Updated brief before execution');

    const ctrlA = fx.controls.find((c) => c.request.sessionId === (jobA.job as DispatchJobRecord).runId || c.sentTexts[0]?.includes('Modify UI components'))!;
    assert.ok(ctrlA);
    ctrlA.finishTurn('UI task done');

    await waitForCondition(() => {
      const snap = fx.service.getConversationDispatchJobs(fx.conv.id);
      const c = snap.jobs.find((j) => j.id === jobC.jobId);
      const dispatched = fx.controls.some((ctrl) => ctrl.sentTexts.some((t) => t.includes('Updated brief before execution')));
      return c?.status === 'running' && Boolean(c.runId) && dispatched;
    }, 'blocked job C auto-drained to running with updated brief');

    const ctrlC = fx.controls.find((c) => c.sentTexts.some((t) => t.includes('Updated brief before execution')));
    assert.ok(ctrlC, 'Auto-drained job C must execute with updated brief');
  });

  it('preserves steer messages on fallback_queued in ManagedHarnessManager and DispatchQueueService priority-0 queue', async () => {
    const fx = await setupDaemonFixture({ holdTurn: true, steerOutcome: 'fallback_queued', steerReason: 'STEER_UNSUPPORTED' });

    // 1. Direct ManagedHarnessManager.steerManagedHarness fallback queue
    const directRun = await fx.service.spawnManagedHarness({
      parentConversationId: fx.conv.id,
      parentPartnerId: 'lead-orch',
      role: 'lead-code',
      title: 'Direct Steer Test',
      prompt: 'First prompt',
      wait: false,
    });
    const directCtrl = fx.controls[fx.controls.length - 1]!;
    const directSteerRes = await fx.service.steerManagedHarness(directRun.runId, 'Follow-up direct steer');
    assert.equal(directSteerRes.ok, true);
    assert.equal(directSteerRes.outcome, 'fallback_queued');

    // Finishing turn 1 triggers the queued steer turn instead of completing early
    directCtrl.finishTurn('Turn 1 done');
    await waitForCondition(() => directCtrl.sentTexts.includes('Follow-up direct steer'), 'direct steer sent after turn 1');
    assert.equal(fx.service.getManagedHarness(directRun.runId)?.status, 'running');

    directCtrl.finishTurn('Turn 2 done');
    await waitForCondition(() => fx.service.getManagedHarness(directRun.runId)?.status === 'completed', 'direct run completed after turn 2');

    // 2. DispatchQueueService steer fallback creates priority-0 durable job ahead of priority-100 queued job
    const runningJob = await fx.leadBridge.dispatchJob({
      target: 'lead-code',
      mode: 'write',
      writePaths: ['packages/shared'],
      title: 'Main Task',
      brief: 'Run main task',
    });
    assert.equal(runningJob.status, 'running');

    const normalQueued = await fx.leadBridge.dispatchJob({
      target: 'lead-code',
      delivery: 'queue',
      mode: 'write',
      writePaths: ['packages/shared'],
      title: 'Normal Queued',
      brief: 'Low priority queued task',
    });
    assert.equal(normalQueued.status, 'blocked_by_conflict');

    const steerFallback = await fx.leadBridge.manageJob({
      action: 'steer',
      jobId: String(runningJob.jobId),
      text: 'Priority-0 steer follow-up',
    });
    assert.equal(steerFallback.outcome, 'fallback_queued');
    assert.ok(steerFallback.queuedJobId);
    assert.equal((steerFallback.job as DispatchJobRecord).priority, 0);

    const runningCtrl = fx.controls.find((c) => c.sentTexts[0]?.includes('Run main task'))!;
    runningCtrl.finishTurn('Main task finished');

    await waitForCondition(() => {
      const snap = fx.service.getConversationDispatchJobs(fx.conv.id);
      const q = snap.jobs.find((j) => j.id === steerFallback.queuedJobId);
      return q?.status === 'running';
    }, 'priority-0 steer follow-up drained before priority-100 job');

    const snapNow = fx.service.getConversationDispatchJobs(fx.conv.id);
    assert.equal(snapNow.jobs.find((j) => j.id === normalQueued.jobId)?.status, 'blocked_by_conflict');
  });

  it('preempts active job, cancels it cleanly, and launches replacement immediately', async () => {
    const fx = await setupDaemonFixture({ holdTurn: true });

    const first = await fx.leadBridge.dispatchJob({
      target: 'lead-code',
      mode: 'write',
      writePaths: ['packages/web-ui'],
      title: 'Old Task',
      brief: 'Old work',
    });
    assert.equal(first.status, 'running');
    const firstCtrl = fx.controls[0]!;

    const second = await fx.leadBridge.dispatchJob({
      target: 'lead-code',
      delivery: 'preempt',
      mode: 'write',
      writePaths: ['packages/web-ui'],
      title: 'New Preempting Task',
      brief: 'Urgent work',
    });
    assert.equal(second.status, 'running');
    assert.equal(firstCtrl.aborted, true);

    const snap = fx.service.getConversationDispatchJobs(fx.conv.id);
    assert.equal(snap.jobs.find((j) => j.id === first.jobId)?.status, 'cancelled');
    assert.equal(snap.jobs.find((j) => j.id === second.jobId)?.status, 'running');
  });

  it('silently delegates to group partner with zero fake user bubbles and completes ask_lead -> answer_worker -> reply_lead', async () => {
    const fx = await setupDaemonFixture({ holdTurn: true });

    // Authorization checks
    await assert.rejects(
      async () => await fx.backendBridge.dispatchJob({ target: 'reviewer', title: 'No', brief: 'No' }),
      /\[DISPATCH_FORBIDDEN\]/,
    );
    await assert.rejects(
      async () => await fx.leadBridge.dispatchJob({ target: 'nonexistent-bot', title: 'No', brief: 'No' }),
      /\[TARGET_NOT_IN_GROUP\]/,
    );

    // Silent partner dispatch
    const partnerJobRes = await fx.leadBridge.dispatchJob({
      target: 'backend',
      mode: 'write',
      writePaths: ['packages/daemon-server/src/http'],
      title: 'Add dispatch route',
      brief: 'Implement dispatch route',
    });
    assert.equal(partnerJobRes.status, 'running');
    assert.equal(partnerJobRes.targetKind, 'partner');

    // Timeline has ZERO user messages
    assert.equal(fx.service.listMessages({ conversationId: fx.conv.id }).length, 0);

    // Other active job holding packages/web-ui to test GRANT_PATHS_CONFLICT
    const uiJob = await fx.leadBridge.dispatchJob({
      target: 'lead-code',
      mode: 'write',
      writePaths: ['packages/web-ui'],
      title: 'UI Lock Holder',
      brief: 'Hold UI lease',
    });
    assert.equal(uiJob.status, 'running');

    // Specialist asks Lead a question
    const askRes = await fx.backendBridge.askLead({
      jobId: String(partnerJobRes.jobId),
      question: 'Can I also edit shared contracts?',
      context: 'Need type update',
      options: ['grant', 'deny'],
    });
    assert.equal(askRes.status, 'pending');
    assert.equal(askRes.toLeadId, 'lead-orch');

    const waitingSnap = fx.service.getConversationDispatchJobs(fx.conv.id);
    assert.equal(waitingSnap.jobs.find((j) => j.id === partnerJobRes.jobId)?.status, 'waiting_lead_answer');
    assert.equal(waitingSnap.pendingQuestions.length, 1);

    // Overlapping grantPaths rejected
    await assert.rejects(
      async () => await fx.leadBridge.answerWorker({
        questionId: String(askRes.questionId),
        answer: 'Try UI',
        grantPaths: ['packages/web-ui/src/App.tsx'],
      }),
      /\[GRANT_PATHS_CONFLICT\]/,
    );

    // Disjoint grantPaths succeeds and injects/delivers answer
    const answerRes = await fx.leadBridge.answerWorker({
      questionId: String(askRes.questionId),
      answer: 'Approved for contracts',
      grantPaths: ['packages/daemon-server/src/contracts-dispatch.ts'],
    });
    assert.equal((answerRes.job as DispatchJobRecord).status, 'running');
    assert.deepEqual((answerRes.job as DispatchJobRecord).writePaths, [
      'packages/daemon-server/src/http',
      'packages/daemon-server/src/contracts-dispatch.ts',
    ]);
    assert.equal(answerRes.deliveryOutcome, 'injected');

    const backendCtrl = fx.controls.find((c) => c.request.artifact.partnerId === 'backend')!;
    assert.ok(backendCtrl.steeredTexts.some((t) => t.includes('Approved for contracts')));

    // Lead finishes its question-handling turn before the worker reports completion
    const leadCtrl = fx.controls.find((c) => c.request.artifact.partnerId === 'lead-orch')!;
    assert.ok(leadCtrl, 'Lead session was woken');
    assert.ok(leadCtrl.sentTexts.some((t) => t.includes('<worker_question')));
    leadCtrl.finishTurn('Answered worker question.');
    await waitForCondition(
      () => fx.service.sessionPool.listConversationSessions(fx.conv.id).every((s) => s.partnerId !== 'lead-orch' || s.activeTurn === null),
      'lead session settled after answering worker',
    );

    // Specialist replies to Lead, then finishes turn
    const replyRes = await fx.backendBridge.replyLead({
      jobId: String(partnerJobRes.jobId),
      summary: 'Route implemented and verified',
      status: 'completed',
      touchedFiles: ['packages/daemon-server/src/http/dispatch-routes.ts'],
    });
    assert.equal(replyRes.notified, true);
    assert.equal(replyRes.toLeadId, 'lead-orch');

    backendCtrl.finishTurn('Done.');
    await waitForCondition(() => {
      const snap = fx.service.getConversationDispatchJobs(fx.conv.id);
      return snap.jobs.find((j) => j.id === partnerJobRes.jobId)?.status === 'completed';
    }, 'partner job marked completed on turn settle');

    await waitForCondition(() => fx.controls.some((c) => c.request.artifact.partnerId === 'lead-orch' &&
      c.sentTexts.some((text) => text.includes('<partner_reply_to_lead'))), 'explicit reply delivered to Lead');
    const leadMessages = fx.controls.filter((c) => c.request.artifact.partnerId === 'lead-orch').flatMap((c) => c.sentTexts);
    assert.equal(leadMessages.filter((t) => t.includes('<partner_reply_to_lead')).length, 1);
    assert.equal(
      leadMessages.some((t) => t.includes(`<dispatch_job_settled jobId="${String(partnerJobRes.jobId)}"`)),
      false,
      'Must not send duplicate dispatch_job_settled wake after reply_lead(completed)',
    );
    assert.equal(
      fx.service.listMessages({ conversationId: fx.conv.id }).filter((m) => m.senderKind === 'user').length,
      0,
    );
  });

  it('enforces single-repo VerifyLockManager mutual exclusion, release, and TTL expiry', () => {
    let nowMs = 1_700_000_000_000;
    const locks = new VerifyLockManager({ now: () => nowMs, defaultTtlMs: 5_000 });
    const cwd = path.join(os.tmpdir(), 't77-verify-lock-repo');

    const first = locks.acquire(cwd, { partnerId: 'lead-code', label: 'typecheck' });
    assert.equal(first.acquired, true);
    assert.ok(first.token);

    const second = locks.acquire(`${cwd}/`, { partnerId: 'backend', label: 'unit tests' });
    assert.equal(second.acquired, false);
    assert.equal(second.holder?.partnerId, 'lead-code');

    assert.equal(locks.release(cwd, 'wrong-token').released, false);
    assert.equal(locks.release(cwd, first.token!).released, true);

    const third = locks.acquire(cwd, { partnerId: 'backend', label: 'unit tests', ttlMs: 1_000 });
    assert.equal(third.acquired, true);
    assert.equal(locks.getSnapshot(cwd).locked, true);

    nowMs += 1_000;
    assert.equal(locks.getSnapshot(cwd).locked, false);
    const fourth = locks.acquire(cwd, { partnerId: 'lead-orch', label: 'final check' });
    assert.equal(fourth.acquired, true);
  });

  it('serves GET /api/conversations/:id/dispatch-jobs, emits live-only dispatch_jobs_updated SSE, and binds RuntimeMcpHost tools', async () => {
    const fx = await setupDaemonFixture({ holdTurn: true });
    const sse = openSseReader(fx.addr.baseUrl, `/api/events?conversationId=${encodeURIComponent(fx.conv.id)}`);

    // Give SSE connection a moment to subscribe
    await new Promise((resolve) => setTimeout(resolve, 60));

    const lockRes = await fx.leadBridge.acquireVerifyLock({ label: 'vitest' });
    assert.equal(lockRes.acquired, true);

    const jobRes = await fx.leadBridge.dispatchJob({
      target: 'lead-code',
      mode: 'write',
      writePaths: ['packages/daemon-server/src/http'],
      title: 'HTTP SSE Verification',
      brief: 'Verify SSE and REST route',
    });

    await waitForCondition(
      () => sse.events.some((e) => e.event === 'dispatch_jobs_updated' && e.data.payload.type === 'dispatch_jobs_updated'),
      'dispatch_jobs_updated SSE received',
    );

    const httpSnap = await httpGetJson(fx.addr.baseUrl, `/api/conversations/${encodeURIComponent(fx.conv.id)}/dispatch-jobs`);
    assert.equal(httpSnap.status, 200);
    assert.equal(httpSnap.body.ok, true);
    const snap = httpSnap.body.data as DispatchJobsSnapshot;
    assert.equal(snap.conversationId, fx.conv.id);
    assert.equal(snap.jobs.some((j) => j.id === jobRes.jobId), true);
    assert.equal(snap.verifyLock?.locked, true);
    assert.equal(snap.verifyLock?.holder?.label, 'vitest');

    // Verify live-only SSE: dispatch_jobs_updated must NOT be persisted in stream_events
    const persistedRows = fx.service.store.db
      .prepare("SELECT COUNT(*) AS cnt FROM stream_events WHERE payload_json LIKE '%dispatch_jobs_updated%'")
      .get() as { cnt: number };
    assert.equal(persistedRows.cnt, 0);

    // Verify RuntimeMcpHost binds tools.dispatch_job / manage_job / ask_lead / etc. on bound sessions
    const partnerTools = createCodemodeToolsApi({
      partnerId: 'lead-orch',
      conversationId: fx.conv.id,
      workspaceRoot: fx.workspaceRoot,
      skillsRootDir: fx.service.capabilityRegistry.skillsDir,
      snapshot: {
        partnerId: 'lead-orch',
        harness: 'claude-code',
        soulSha256: 's',
        allowedNativeTools: [],
        resolvedSkills: [],
        resolvedMcpServers: [],
        runtimeEpochSha256: 'e',
        createdAt: new Date().toISOString(),
      },
      preparedMcp: { dispose: async () => {}, listTools: () => [], callTool: async () => ({}) } as never,
      stdioPool: fx.service.sessionPool.runtimeMcpHost.stdioPool,
      resultBucket: fx.service.sessionPool.runtimeMcpHost.resultBucket,
      blackboard: fx.service.sessionPool.runtimeMcpHost.blackboard,
      dispatchBridge: fx.leadBridge,
    });
    const listRes = await partnerTools.manage_job({ action: 'list' });
    assert.equal((listRes as unknown as DispatchJobsSnapshot).jobs.length, 1);

    // Verify RuntimeMcpHost.bindSession automatically wires dispatchBridge
    const bound = await fx.service.sessionPool.runtimeMcpHost.bindSession({
      partnerId: 'lead-orch',
      conversationId: fx.conv.id,
      workspaceRoot: fx.workspaceRoot,
      snapshot: {
        partnerId: 'lead-orch',
        harness: 'claude-code',
        soulSha256: 's',
        allowedNativeTools: [],
        resolvedSkills: [],
        resolvedMcpServers: [],
        runtimeEpochSha256: 'e',
        createdAt: new Date().toISOString(),
      },
    });
    const hostListRes = await bound.tools.manage_job({ action: 'list' });
    assert.equal((hostListRes as unknown as DispatchJobsSnapshot).jobs.length, 1);
  });
});
