/**
 * Purpose: Regression tests for managed harness /steer attachments and /continue model, effort, harness, and attachments forwarding.
 * Context: Verifies Zod schemas, HTTP routes, continueManagedHarnessRun cross-harness resume cleanup, and ManagedHarnessManager passthrough.
 * Exports/Usage: Executed via `node --test packages/daemon-server/tests/managed-harness-continue-model-and-attachments.test.ts`.
 * Prerequisites: Node >= 22.18.0 ESM, node:test, node:assert/strict, @multiagent/agent-bridge, ../src/index.ts.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import {
  SessionRunnerBrokerClient,
  SessionRunnerBrokerServer,
  readBrokerDiscoveryRecord,
} from '@multiagent/agent-bridge';
import type {
  HarnessAdapter,
  HarnessId,
  HarnessSessionHandle,
  ImageAttachment,
  NormalizedTurnEvent,
  OpenPartnerSessionRequest,
} from '@multiagent/agent-bridge/contracts';
import {
  ContinueManagedHarnessBodySchema,
  SteerManagedHarnessBodySchema,
  createMbotDaemon,
  type ManagedHarnessRunRecord,
  type SpawnManagedHarnessInput,
} from '../src/index.ts';
import { continueManagedHarnessRun } from '../src/orchestrator/managed-harness-continue.ts';

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

const SAMPLE_ATTACHMENT: ImageAttachment = {
  id: 'img-1',
  name: 'diag.png',
  mimeType: 'image/png',
  dataBase64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
};

function makeFakeAdapter(
  harness: HarnessId,
  records: {
    openRequests: Array<OpenPartnerSessionRequest & { harness: HarnessId }>;
    sentPrompts: Array<{ harness: HarnessId; text: string; attachments?: readonly ImageAttachment[] }>;
    sentSteers: Array<{ harness: HarnessId; text: string; attachments?: readonly ImageAttachment[] }>;
    configPatches: Array<{ harness: HarnessId; patch: Parameters<HarnessSessionHandle['updateSessionConfig']>[0] }>;
    holdFirstTurn?: { fn: (() => void) | null };
  },
): HarnessAdapter {
  let seqNum = 0;
  let heldFirst = false;
  return {
    id: harness,
    async openSession(req) {
      seqNum += 1;
      const cur = seqNum;
      const sessionId = req.daemonSessionId ?? req.sessionId ?? `${harness}-sess-${cur}`;
      records.openRequests.push({ ...req, harness });
      const listeners = new Set<(ev: NormalizedTurnEvent) => void>();
      let evSeq = 0;
      let state: 'idle' | 'running' | 'closed' = 'idle';
      const emit = (ev: DistributiveOmit<NormalizedTurnEvent, 'seq' | 'sessionId' | 'partnerId' | 'timestamp'>) => {
        const full = {
          ...ev,
          seq: ++evSeq,
          sessionId,
          partnerId: req.artifact.partnerId,
          timestamp: new Date().toISOString(),
        } as NormalizedTurnEvent;
        for (const l of listeners) l(full);
      };
      const handle: HarnessSessionHandle = {
        harness,
        sessionId,
        externalSessionId: `ext-${harness}-${cur}`,
        partnerId: req.artifact.partnerId,
        snapshot: req.artifact.snapshot,
        subscribe(listener) {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
        getState: () => ({
          sessionId,
          partnerId: req.artifact.partnerId,
          harness,
          cwd: req.cwd,
          state,
          latestSeq: evSeq,
          runtimeEpochSha256: req.artifact.snapshot.runtimeEpochSha256,
          driftDetected: false,
          updatedAt: new Date().toISOString(),
        }),
        async sendPrompt(input) {
          records.sentPrompts.push({ harness, text: input.text, attachments: input.attachments });
          const tid = input.turnId ?? `t-${harness}-${cur}`;
          state = 'running';
          queueMicrotask(() => {
            emit({ kind: 'turn_started', turnId: tid, promptText: input.text });
            if (records.holdFirstTurn && cur === 1 && !heldFirst) {
              heldFirst = true;
              records.holdFirstTurn.fn = () => {
                state = 'idle';
                emit({ kind: 'text_delta', turnId: tid, delta: 'done-1' });
                emit({ kind: 'turn_completed', turnId: tid, stopReason: 'end_turn' });
              };
            } else {
              state = 'idle';
              emit({ kind: 'text_delta', turnId: tid, delta: `done-${harness}-${cur}` });
              emit({ kind: 'turn_completed', turnId: tid, stopReason: 'end_turn' });
            }
          });
          return { turnId: tid };
        },
        async steer(input) {
          records.sentSteers.push({ harness, text: input.text, attachments: input.attachments });
          return { outcome: 'injected' };
        },
        async respondPermission() {},
        async abort() {
          state = 'idle';
        },
        async close() {
          state = 'closed';
          listeners.clear();
        },
        async updateSessionConfig(patch) {
          records.configPatches.push({ harness, patch });
        },
      };
      return handle;
    },
  };
}

describe('Managed harness /steer attachments & /continue model/effort/harness/attachments', () => {
  const cleanups: Array<() => Promise<void> | void> = [];
  afterEach(async () => {
    while (cleanups.length > 0) await cleanups.pop()?.();
  });

  it('validates Steer and Continue schemas with text-only, image-only, max-6 cap, and model/effort/harness overrides', () => {
    const steerImgOnly = SteerManagedHarnessBodySchema.parse({ text: '', attachments: [SAMPLE_ATTACHMENT] });
    assert.equal(steerImgOnly.attachments?.length, 1);
    assert.throws(() => SteerManagedHarnessBodySchema.parse({ text: '   ' }));
    assert.throws(() =>
      SteerManagedHarnessBodySchema.parse({
        text: 'too many',
        attachments: Array.from({ length: 7 }, (_, i) => ({ ...SAMPLE_ATTACHMENT, id: `img-${i}` })),
      }),
    );

    const contFull = ContinueManagedHarnessBodySchema.parse({
      text: '',
      model: 'claude-sonnet-4-6',
      effort: null,
      harness: 'claude-code',
      attachments: [SAMPLE_ATTACHMENT],
    });
    assert.equal(contFull.model, 'claude-sonnet-4-6');
    assert.equal(contFull.effort, null);
    assert.equal(contFull.harness, 'claude-code');
    assert.equal(contFull.attachments?.length, 1);
    assert.throws(() => ContinueManagedHarnessBodySchema.parse({ text: '' }));
  });

  it('clears stale resumeExternalSessionId, accountId, and providerId when switching harness on continue', async () => {
    const baseRun: ManagedHarnessRunRecord = {
      runId: 'mh-prev',
      parentConversationId: 'conv-1',
      parentThreadId: null,
      parentPartnerId: 'lead-orch',
      daemonSessionId: 'ds-prev',
      externalSessionId: 'ext-agy-99',
      harness: 'agy',
      role: 'worker',
      title: 'Worker',
      cwd: '/tmp/ws',
      requestedModel: 'gemini-4-hydrogen',
      resolvedModel: 'gemini-4-hydrogen',
      modelSource: 'explicit',
      effortLevel: 'medium',
      permissionMode: 'bypass',
      status: 'completed',
      brokerManaged: true,
      prompt: 'initial',
      thinkingBuffer: '',
      textBuffer: 'done',
      toolCalls: [],
      finalOutput: 'done',
      errorMessage: null,
      contextTokens: 50,
      startedAt: '2026-12-17T00:00:00Z',
      updatedAt: '2026-12-17T00:01:00Z',
      completedAt: '2026-12-17T00:01:00Z',
      durationMs: 60_000,
      providerId: 'agy-provider-1',
      agyAccountId: 'agy-acc-1',
    };

    const spawned: SpawnManagedHarnessInput[] = [];
    const deps = {
      getRun: (id: string) => (id === baseRun.runId ? baseRun : undefined),
      steerRun: async () => ({ runId: baseRun.runId, ok: false, outcome: 'not_running' as const }),
      spawnRun: async (input: SpawnManagedHarnessInput): Promise<ManagedHarnessRunRecord> => {
        spawned.push(input);
        return { ...baseRun, runId: `mh-next-${spawned.length}`, harness: input.harness ?? baseRun.harness };
      },
    };

    await continueManagedHarnessRun(deps, baseRun.runId, 'Same harness follow-up', {
      model: 'gemini-4-neon',
      effort: 'high',
      harness: 'agy',
    });
    assert.equal(spawned[0]?.harness, 'agy');
    assert.equal(spawned[0]?.resumeExternalSessionId, 'ext-agy-99');
    assert.equal(spawned[0]?.accountId, 'agy-acc-1');
    assert.equal(spawned[0]?.providerId, 'agy-provider-1');

    await continueManagedHarnessRun(deps, baseRun.runId, 'Cross harness switch', {
      harness: 'claude-code',
      model: 'claude-sonnet-4-6',
      effort: 'high',
      attachments: [SAMPLE_ATTACHMENT],
    });
    assert.equal(spawned[1]?.harness, 'claude-code');
    assert.equal(spawned[1]?.model, 'claude-sonnet-4-6');
    assert.equal(spawned[1]?.resumeExternalSessionId, undefined);
    assert.equal(spawned[1]?.accountId, undefined);
    assert.equal(spawned[1]?.providerId, undefined);
    assert.equal(spawned[1]?.attachments?.length, 1);
  });

  it('forwards attachments on /steer, same-harness /continue, and cross-harness /continue over HTTP', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mbot-mh-attach-'));
    cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));
    const stateDir = path.join(root, 'state');
    const partnersRootDir = path.join(root, 'partners');
    const pDir = path.join(partnersRootDir, 'lead-orch');
    fs.mkdirSync(pDir, { recursive: true });
    fs.writeFileSync(
      path.join(pDir, 'manifest.json'),
      JSON.stringify({
        id: 'lead-orch',
        name: 'Lead',
        description: 'Lead',
        defaultHarness: 'agy',
        modelTier: 'flash',
        nativeTools: ['read_file'],
        skills: [],
        mcpServers: [],
      }),
    );
    fs.writeFileSync(path.join(pDir, 'SOUL.md'), 'Lead soul.\n');

    const holdFirstTurn: { fn: (() => void) | null } = { fn: null };
    const records = {
      openRequests: [] as Array<OpenPartnerSessionRequest & { harness: HarnessId }>,
      sentPrompts: [] as Array<{ harness: HarnessId; text: string; attachments?: readonly ImageAttachment[] }>,
      sentSteers: [] as Array<{ harness: HarnessId; text: string; attachments?: readonly ImageAttachment[] }>,
      configPatches: [] as Array<{ harness: HarnessId; patch: Parameters<HarnessSessionHandle['updateSessionConfig']>[0] }>,
    };

    const brokerServer = new SessionRunnerBrokerServer({
      stateDir,
      adapters: {
        agy: makeFakeAdapter('agy', { ...records, holdFirstTurn }),
        'claude-code': makeFakeAdapter('claude-code', records),
      },
    });
    await brokerServer.start();
    cleanups.push(() => brokerServer.shutdown({ killSessions: true }));
    const discovery = readBrokerDiscoveryRecord(stateDir);
    assert.ok(discovery, 'Expected broker discovery file');
    const brokerClient = await SessionRunnerBrokerClient.connect(discovery);
    cleanups.push(() => brokerClient.closeClientOnly());

    const daemon = createMbotDaemon({
      workspaceRoot: root,
      stateDir,
      partnersRootDir,
      dbPath: path.join(stateDir, 'daemon.sqlite'),
      host: '127.0.0.1',
      port: 0,
      autoStartScheduler: false,
      webUiDistDir: false,
      brokerClient,
      enforceClaudeAvailability: false,
    });
    cleanups.push(() => daemon.stop({ killSessions: true }));
    const addr = await daemon.start();

    await daemon.service.createConversation({
      id: 'conv-mh-1',
      kind: 'dm',
      title: 'MH',
      cwd: root,
      partnerIds: ['lead-orch'],
    });
    const run1 = await daemon.service.spawnManagedHarness({
      parentConversationId: 'conv-mh-1',
      parentPartnerId: 'lead-orch',
      harness: 'agy',
      role: 'worker',
      title: 'Test Worker',
      prompt: 'Initial task',
      model: 'gemini-4-hydrogen',
      effort: 'low',
    });
    await new Promise((r) => setTimeout(r, 40));

    const steerRes = await fetch(`${addr.baseUrl}/api/managed-harnesses/${run1.runId}/steer`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Look at this screenshot', attachments: [SAMPLE_ATTACHMENT] }),
    });
    assert.equal(steerRes.status, 200);
    assert.equal(records.sentSteers.length, 1);
    assert.equal(records.sentSteers[0]?.attachments?.[0]?.id, 'img-1');

    holdFirstTurn.fn?.();
    await daemon.service.waitManagedHarnesses([run1.runId], 2_000);

    // Same-harness warm-idle Tier 2 (in_place_hot_switch): updates model/effort and sends prompt + attachments in-place
    const contRes = await fetch(`${addr.baseUrl}/api/managed-harnesses/${run1.runId}/continue`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: '', model: 'gemini-4-neon', effort: 'high', attachments: [SAMPLE_ATTACHMENT] }),
    });
    assert.equal(contRes.status, 200);
    const contJson = (await contRes.json()) as {
      ok: true;
      data: { outcome: string; continuationTier?: string; runId: string };
    };
    assert.equal(contJson.data.outcome, 'continued');
    assert.equal(contJson.data.continuationTier, 'in_place_hot_switch');
    assert.equal(contJson.data.runId, run1.runId);
    await daemon.service.waitManagedHarnesses([contJson.data.runId], 2_000);

    assert.equal(records.openRequests.length, 1);
    assert.equal(records.configPatches.length, 1);
    assert.deepEqual(records.configPatches[0], {
      harness: 'agy',
      patch: { model: 'gemini-4-neon', effortLevel: 'high' },
    });
    assert.equal(records.sentPrompts.length, 2);
    assert.equal(records.sentPrompts[1]?.harness, 'agy');
    assert.equal(records.sentPrompts[1]?.attachments?.[0]?.id, 'img-1');

    // Cross-harness switch opens a fresh cold_continue session without stale externalSessionId
    const crossRes = await fetch(`${addr.baseUrl}/api/managed-harnesses/${contJson.data.runId}/continue`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        text: 'Switch to Claude Code',
        harness: 'claude-code',
        model: 'claude-sonnet-4-6',
        effort: 'medium',
        attachments: [SAMPLE_ATTACHMENT],
      }),
    });
    assert.equal(crossRes.status, 200);
    const crossJson = (await crossRes.json()) as {
      ok: true;
      data: { outcome: string; continuationTier?: string; runId: string };
    };
    assert.equal(crossJson.data.outcome, 'continued');
    assert.equal(crossJson.data.continuationTier, 'cold_continue');
    assert.notEqual(crossJson.data.runId, run1.runId);
    await daemon.service.waitManagedHarnesses([crossJson.data.runId], 2_000);

    assert.equal(records.openRequests.length, 2);
    assert.equal(records.openRequests[1]?.harness, 'claude-code');
    assert.equal(records.openRequests[1]?.resumeExternalSessionId, undefined);
    assert.equal(records.openRequests[1]?.modelOverride, 'claude-sonnet-4-6');
    assert.equal(records.openRequests[1]?.effortLevel, 'medium');
    assert.equal(records.sentPrompts.length, 3);
    assert.equal(records.sentPrompts[2]?.harness, 'claude-code');
    assert.match(records.sentPrompts[2]?.text ?? '', /<previous_subagent_turn>/);
    assert.equal(records.sentPrompts[2]?.attachments?.[0]?.id, 'img-1');
  });
});
