/**
 * Purpose: Track T82 unit & integration tests for defaultStartupModel Smart Route inheritance, 409 dead-route fast-fail, and always-on Blackboard E-seq decoupling.
 * Context: Verifies Part A (defaultStartupModel routing, legacy CC -> AGY epoch rotation, 409 dead-route guard) and Part B (distillMode='off' E-seq + 3s fail-open drain).
 * Exports/Usage: Executed via `node --test packages/daemon-server/tests/t82-smart-route-default-and-blackboard-decouple.test.ts`.
 * Prerequisites: Node >= 22.18.0 (node:test, node:assert/strict) and ../src/*.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { PartnerOrchestrationHub } from '@multiagent/agent-bridge';
import type {
  HarnessAdapter,
  HarnessId,
  HarnessSessionHandle,
  NormalizedTurnEvent,
  OpenPartnerSessionRequest,
} from '@multiagent/agent-bridge/contracts';
import { GroupBlackboardStore } from '../src/blackboard/index.ts';
import type { CompanionDistillerService } from '../src/blackboard/companion-distiller.ts';
import { EpochStore } from '../src/blackboard/epoch-store.ts';
import { DaemonSqliteStore } from '../src/db/sqlite-store.ts';
import {
  CLAUDE_PROVIDER_DISABLED_CODE,
  ClaudeProviderDisabledError,
  isExplicitClaudeModelId,
  resolveAvailableHarnessOrThrow,
} from '../src/engines/claude-availability-guard.ts';
import { EngineService } from '../src/engines/engine-service.ts';
import { resolveScopeRuntimeModelAndEnv } from '../src/engines/model-harness-router.ts';
import { SmartRouteStore } from '../src/engines/smart-route-store.ts';
import { createMbotDaemon } from '../src/index.ts';
import { BlackboardCoordinator } from '../src/orchestrator/blackboard-coordinator.ts';
import {
  resolveEffectiveMemberHarness,
  resolveRuntimeUpdatePlan,
} from '../src/orchestrator/conversation-runtime-helpers.ts';
import {
  SMART_ROUTE_NO_AVAILABLE_SOURCE_CODE,
  SmartRouteNoAvailableSourceError,
} from '../src/orchestrator/default-startup-route-helper.ts';
import { createActiveTurnTracker } from '../src/orchestrator/turn-trajectory.ts';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

interface RecordedCalls {
  readonly openRequests: OpenPartnerSessionRequest[];
  readonly sentPrompts: string[];
}

function createScriptedAdapter(harness: HarnessId, calls: RecordedCalls, replyPrefix: string): HarnessAdapter {
  let sessSeq = 0;
  return {
    id: harness,
    async openSession(request: OpenPartnerSessionRequest): Promise<HarnessSessionHandle> {
      calls.openRequests.push(request);
      const sessionId = `sess_${harness}_${++sessSeq}`;
      const listeners = new Set<(ev: NormalizedTurnEvent) => void>();
      let evSeq = 0;
      let turnSeq = 0;
      let state: 'idle' | 'running' | 'closed' = 'idle';
      const emit = (ev: Record<string, unknown>) => {
        const full = { ...ev, seq: ++evSeq } as NormalizedTurnEvent;
        for (const fn of [...listeners]) fn(full);
      };
      return {
        sessionId,
        externalSessionId: `ext_${sessionId}`,
        partnerId: request.artifact.partnerId,
        harness,
        snapshot: request.artifact.snapshot,
        getState: () => ({
          sessionId, partnerId: request.artifact.partnerId, harness, cwd: request.cwd, state, latestSeq: evSeq,
          runtimeEpochSha256: request.artifact.snapshot.runtimeEpochSha256, driftDetected: false, updatedAt: new Date().toISOString(),
        }),
        async sendPrompt({ turnId, text }) {
          calls.sentPrompts.push(text);
          const tid = turnId ?? `turn_${harness}_${++turnSeq}`;
          state = 'running';
          queueMicrotask(() => {
            const ts = new Date().toISOString();
            emit({ kind: 'turn_started', sessionId, turnId: tid, partnerId: request.artifact.partnerId, timestamp: ts, promptText: text });
            emit({ kind: 'text_delta', sessionId, turnId: tid, partnerId: request.artifact.partnerId, timestamp: ts, delta: `${replyPrefix}:${tid}` });
            state = 'idle';
            emit({ kind: 'turn_completed', sessionId, turnId: tid, partnerId: request.artifact.partnerId, timestamp: ts, stopReason: 'end_turn' });
          });
          return { turnId: tid };
        },
        async steer() { return { outcome: 'fallback_queued' as const, reason: 'STEER_UNSUPPORTED' as const }; },
        async respondPermission() {},
        async updateSessionConfig() {},
        async abort() { state = 'idle'; },
        async close() { state = 'closed'; },
        subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
      };
    },
  };
}

function seedAgyAccount(engineService: EngineService | undefined): void {
  const now = new Date().toISOString();
  engineService?.configStore.upsertAgyAccount(
    {
      id: 'agy-ready', label: 'Ready AGY', email: 'ready@example.com', fingerprint: 'fp-ready',
      subscriptionTier: 'pro', paused: false, weight: 1, concurrencyLimit: null,
      verificationRequired: false, verificationUrl: null, quotaGroups: [], quotaUpdatedAt: now,
      cooldownUntil: null, lastError: null, createdAt: now, updatedAt: now,
    },
    { setDefault: true },
  );
}

async function waitUntil(predicate: () => boolean, timeoutMs = 1500): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  assert.fail(`Timed out after ${timeoutMs}ms`);
}

describe('Track T82: defaultStartupModel Smart Route inheritance & always-on Blackboard E-seq', () => {
  it('Test 1: resolves defaultStartupModel Smart Route on default MBot across createConversation, resolveEffectiveMemberHarness, and ensureScopeSession while skipping disconnected CC source', async () => {
    const workspaceRoot = makeTempDir('t82-ws-');
    const partnersRootDir = makeTempDir('t82-partners-');
    const stateDir = makeTempDir('t82-state-');
    new SmartRouteStore(stateDir).upsertRoute({
      id: 'startup-combo',
      name: 'Startup Combo',
      sources: [
        { engine: 'claude-code', providerId: 'deleted-relay', modelId: 'claude-sonnet-4-6' },
        { engine: 'agy', modelId: 'gemini-4-hydrogen' },
      ],
    });
    const agyCalls: RecordedCalls = { openRequests: [], sentPrompts: [] };
    const ccCalls: RecordedCalls = { openRequests: [], sentPrompts: [] };
    const daemon = createMbotDaemon({
      workspaceRoot, partnersRootDir, stateDir, port: 0, brokerMode: 'in-process',
      enforceClaudeAvailability: false,
      adapters: {
        agy: createScriptedAdapter('agy', agyCalls, 'agy-ok'),
        'claude-code': createScriptedAdapter('claude-code', ccCalls, 'cc-ok'),
      },
    });
    seedAgyAccount(daemon.service.engineService);
    daemon.service.updateSettings({ defaultHarness: 'claude-code', defaultStartupModel: 'route:startup-combo' });

    try {
      const conv = await daemon.service.createConversation({
        kind: 'dm', title: 'Default MBot Route', agentMode: 'main-agent', cwd: workspaceRoot,
      });
      assert.equal(conv.members[0]?.partnerId, 'default');
      assert.equal(conv.members[0]?.harness, 'agy');
      assert.equal(conv.runtimeConfig?.harness, 'agy');
      assert.equal(daemon.service.store.getPartner('default')?.defaultModel, undefined);

      const effectiveHarness = resolveEffectiveMemberHarness({
        convConfig: conv.runtimeConfig,
        partner: daemon.service.store.getPartner('default'),
        member: conv.members[0]!,
        hasExplicitMemberHarness: false,
        smartRoutes: daemon.service.sessionPool.smartRouteStore.listRoutes(),
        isSourceAvailable: daemon.service.sessionPool.routeSourceAvailabilityCheck,
        defaultStartupModel: daemon.service.getSettings().defaultStartupModel,
        fallbackHarness: 'claude-code',
      });
      assert.equal(effectiveHarness, 'agy');

      const resetPlan = resolveRuntimeUpdatePlan({
        existing: conv,
        prev: conv.runtimeConfig ?? {},
        patch: { modelOverride: null },
        leadPartner: daemon.service.store.getPartner('default'),
        catalogModels: [],
        fallbackHarness: 'claude-code',
        smartRoutes: daemon.service.sessionPool.smartRouteStore.listRoutes(),
        isSourceAvailable: daemon.service.sessionPool.routeSourceAvailabilityCheck,
        defaultStartupModel: daemon.service.getSettings().defaultStartupModel,
      });
      assert.equal(resetPlan.targetHarness, 'agy');
      assert.equal(resetPlan.sessionPatch.model, 'gemini-4-hydrogen');

      const pooled = await daemon.service.sessionPool.ensureScopeSession({
        conversationId: conv.id, threadId: null, partnerId: 'default', harness: effectiveHarness, cwd: workspaceRoot,
      });
      assert.equal(pooled.harness, 'agy');
      assert.equal(agyCalls.openRequests.length, 1);
      assert.equal(agyCalls.openRequests[0]?.modelOverride, 'gemini-4-hydrogen');
      assert.equal(ccCalls.openRequests.length, 0);
    } finally {
      await daemon.stop({ shutdownSessions: true });
    }
  });

  it('Test 2: legacy claude-code conversation without modelOverride auto-rotates Epoch and switches to agy when defaultStartupModel resolves to agy', async () => {
    const workspaceRoot = makeTempDir('t82-legacy-ws-');
    const partnersRootDir = makeTempDir('t82-legacy-partners-');
    const stateDir = makeTempDir('t82-legacy-state-');
    new SmartRouteStore(stateDir).upsertRoute({
      id: 'global-agy-route',
      name: 'Global AGY Route',
      sources: [
        { engine: 'claude-code', providerId: 'missing-relay', modelId: 'claude-sonnet-4-6' },
        { engine: 'agy', modelId: 'gemini-4-hydrogen' },
      ],
    });
    const agyCalls: RecordedCalls = { openRequests: [], sentPrompts: [] };
    const ccCalls: RecordedCalls = { openRequests: [], sentPrompts: [] };
    const daemon = createMbotDaemon({
      workspaceRoot, partnersRootDir, stateDir, port: 0, brokerMode: 'in-process',
      enforceClaudeAvailability: false,
      adapters: {
        agy: createScriptedAdapter('agy', agyCalls, 'agy-handoff'),
        'claude-code': createScriptedAdapter('claude-code', ccCalls, 'cc-legacy'),
      },
    });
    seedAgyAccount(daemon.service.engineService);

    try {
      const conv = await daemon.service.createConversation({
        kind: 'dm', title: 'Legacy CC Conv', agentMode: 'main-agent', harness: 'claude-code', cwd: workspaceRoot,
      });
      await daemon.service.postMessage({ conversationId: conv.id, senderId: 'operator', content: 'Initial legacy CC turn' });
      await waitUntil(() => daemon.service.store.listMessages({ conversationId: conv.id }).some((m) => m.senderKind === 'partner'));
      assert.equal(ccCalls.openRequests.length, 1);
      assert.equal(daemon.service.store.getPartnerScopeSession(conv.id, null, 'default')?.externalSessionId, 'ext_sess_claude-code_1');

      daemon.service.updateSettings({ defaultStartupModel: 'route:global-agy-route' });

      await daemon.service.postMessage({ conversationId: conv.id, senderId: 'operator', content: 'Switch via global defaultStartupModel' });
      await waitUntil(() => agyCalls.sentPrompts.length === 1);

      const updated = daemon.service.getConversation(conv.id)!;
      assert.equal(updated.runtimeConfig?.harness, 'agy');
      assert.equal(updated.members[0]?.harness, 'agy');
      assert.equal(agyCalls.openRequests[0]?.resumeExternalSessionId, undefined);
      assert.equal(agyCalls.openRequests[0]?.modelOverride, 'gemini-4-hydrogen');
      assert.match(agyCalls.sentPrompts[0] ?? '', /<epoch_handoff\b[^>]*epoch_no="1"/);
      assert.match(agyCalls.sentPrompts[0] ?? '', /Initial legacy CC turn/);
      assert.equal(new EpochStore(daemon.service.store.db).getActiveEpoch(conv.id, 'default')?.harness, 'agy');
      assert.equal(daemon.service.store.getPartnerScopeSession(conv.id, null, 'default')?.externalSessionId, 'ext_sess_agy_1');
    } finally {
      await daemon.stop({ shutdownSessions: true });
    }
  });

  it('Test 3: distillMode=off persists deterministic E-seq entries + touchedFiles without calling CompanionDistiller and populates CC->AGY handoff packet', async () => {
    const stateDir = makeTempDir('t82-bb-');
    const store = new DaemonSqliteStore(path.join(stateDir, 'daemon.db'));
    const bb = new GroupBlackboardStore(store.db, { mbotDir: stateDir });
    const orchestration = new PartnerOrchestrationHub();
    let companionCalls = 0;
    const fakeDistiller = {
      async runBeat1PreTurn() { companionCalls += 1; return null; },
      async enqueueBeat2PostTurn() { companionCalls += 1; },
      async drainConversation() {},
    } as unknown as CompanionDistillerService;

    const coord = new BlackboardCoordinator({
      store, blackboardStore: bb, orchestration, companionDistiller: fakeDistiller,
      appendChatMessage: (input) => store.appendMessage({ ...input, streamSeq: store.getLatestStreamSeq() + 1 }),
    });

    try {
      const now = new Date().toISOString();
      const conv = store.createConversation({
        id: 'conv_t82_off', kind: 'dm', title: 'Off-mode Deterministic', replyMode: 'lead', cwd: '/repo/t82', keepAlive: true,
        members: [{ conversationId: 'conv_t82_off', partnerId: 'default', harness: 'claude-code', role: 'lead', position: 0, lastSeenSeq: 0 }],
        distillMode: 'off', archivedAt: null, trashedAt: null, createdAt: now, updatedAt: now,
      });
      store.appendMessage({ conversationId: conv.id, senderKind: 'user', senderId: 'operator', content: 'Fix login.ts bug', streamSeq: 1 });
      store.appendMessage({ conversationId: conv.id, senderKind: 'partner', senderId: 'default', content: 'Fixed auth flow in login.ts', streamSeq: 2 });

      const settled = createActiveTurnTracker({ turnId: 'turn_off_1' });
      settled.trajectory.applyEvent({
        kind: 'tool_call', sessionId: 's1', turnId: 'turn_off_1', partnerId: 'default', timestamp: now, seq: 1,
        call: { toolCallId: 'tc_1', canonicalName: 'edit_file', kind: 'native', toolName: 'edit_file', arguments: { Path: 'src/auth/login.ts' }, status: 'completed' },
      });
      coord.recordManagedHarnessFootprint(conv.id, ['src/auth/session.ts']);

      coord.recordTurnCompletion({
        conversationId: conv.id, partnerId: 'default', harness: 'claude-code',
        settled, replyText: 'Fixed auth flow in login.ts', suppressedNoReply: false,
      });

      assert.equal(companionCalls, 0);
      const entries = bb.listEntries(conv.id, { archived: false, order: 'asc' });
      assert.equal(entries.length, 1);
      assert.equal(entries[0]?.entrySeq, 1);
      assert.deepEqual(entries[0]?.touchedFiles, ['src/auth/login.ts', 'src/auth/session.ts']);
      assert.match(entries[0]?.summary ?? '', /Fixed auth flow in login\.ts/);

      const rotated = await coord.rotateScopeEpochForHarnessSwitch({
        conversationId: conv.id, partnerId: 'default', previousHarness: 'claude-code', nextHarness: 'agy', reason: 'test_switch',
      });
      assert.equal(rotated.nextEpoch.epochNo, 1);
      assert.ok(rotated.packet.l2Milestones.some((line) => line.includes('E-1') && line.includes('Fixed auth flow in login.ts') && line.includes('src/auth/login.ts')));
      assert.ok(rotated.packet.l3TailVerbatimTurns.some((t) => t.content.includes('Fix login.ts bug')));
      const handoffPrompt = coord.assembleOutboundPrompt({ conversationId: conv.id, partnerId: 'default', harness: 'agy', userText: 'Continue on AGY' });
      assert.match(handoffPrompt, /<epoch_handoff\b[^>]*epoch_no="1"/);
      assert.match(handoffPrompt, /src\/auth\/login\.ts/);
    } finally {
      store.close();
    }
  });

  it('Test 4: rotateScopeEpochForHarnessSwitch fails open promptly when companionDistiller.drainConversation stalls beyond harnessSwitchDrainTimeoutMs', async () => {
    const stateDir = makeTempDir('t82-drain-');
    const store = new DaemonSqliteStore(path.join(stateDir, 'daemon.db'));
    const bb = new GroupBlackboardStore(store.db, { mbotDir: stateDir });
    const orchestration = new PartnerOrchestrationHub();
    const stalledDistiller = {
      drainConversation: () => new Promise<void>((_, reject) => {
        const t = setTimeout(() => reject(new Error('late stalled drain rejection')), 150);
        t.unref?.();
      }),
    } as unknown as CompanionDistillerService;

    const coord = new BlackboardCoordinator({
      store, blackboardStore: bb, orchestration, companionDistiller: stalledDistiller,
      harnessSwitchDrainTimeoutMs: 50,
      appendChatMessage: (input) => store.appendMessage({ ...input, streamSeq: store.getLatestStreamSeq() + 1 }),
    });

    try {
      const now = new Date().toISOString();
      store.createConversation({
        id: 'conv_t82_drain', kind: 'dm', title: 'Fail-Open Drain', replyMode: 'lead', cwd: '/repo/t82', keepAlive: true,
        members: [{ conversationId: 'conv_t82_drain', partnerId: 'default', harness: 'claude-code', role: 'lead', position: 0, lastSeenSeq: 0 }],
        distillMode: 'auto', archivedAt: null, trashedAt: null, createdAt: now, updatedAt: now,
      });

      const startedAt = Date.now();
      const rotated = await coord.rotateScopeEpochForHarnessSwitch({
        conversationId: 'conv_t82_drain', partnerId: 'default', previousHarness: 'claude-code', nextHarness: 'agy',
      });
      const elapsedMs = Date.now() - startedAt;
      assert.ok(elapsedMs < 350, `Expected fail-open drain < 350ms, got ${elapsedMs}ms`);
      assert.equal(rotated.nextEpoch.epochNo, 1);
      assert.equal(rotated.nextEpoch.harness, 'agy');
      await new Promise((r) => setTimeout(r, 180));
    } finally {
      store.close();
    }
  });

  it('Test 5: dead Smart Route with zero available sources never picks a deleted source and throws 409 SMART_ROUTE_NO_AVAILABLE_SOURCE in postMessage, HTTP, and resolveScopeRuntimeModelAndEnv', async () => {
    const workspaceRoot = makeTempDir('t82-dead-ws-');
    const partnersRootDir = makeTempDir('t82-dead-partners-');
    const stateDir = makeTempDir('t82-dead-state-');
    new SmartRouteStore(stateDir).upsertRoute({
      id: 'dead-route',
      name: 'All Dead Sources',
      sources: [
        { engine: 'claude-code', providerId: 'deleted-cc', modelId: 'claude-sonnet-4-6' },
        { engine: 'agy', providerId: 'deleted-agy', modelId: 'gemini-4-hydrogen' },
      ],
    });
    const agyCalls: RecordedCalls = { openRequests: [], sentPrompts: [] };
    const ccCalls: RecordedCalls = { openRequests: [], sentPrompts: [] };
    const daemon = createMbotDaemon({
      workspaceRoot, partnersRootDir, stateDir, host: '127.0.0.1', port: 0, brokerMode: 'in-process',
      enforceClaudeAvailability: false,
      adapters: {
        agy: createScriptedAdapter('agy', agyCalls, 'should-not-run'),
        'claude-code': createScriptedAdapter('claude-code', ccCalls, 'should-not-run'),
      },
    });
    daemon.service.updateSettings({ defaultStartupModel: 'route:dead-route' });

    try {
      const addr = await daemon.start();
      const conv = await daemon.service.createConversation({
        kind: 'dm', title: 'Dead Route Conv', agentMode: 'main-agent', cwd: workspaceRoot,
      });

      await assert.rejects(
        () => daemon.service.postMessage({ conversationId: conv.id, senderId: 'operator', content: 'Try dead route' }),
        (err: unknown) =>
          err instanceof SmartRouteNoAvailableSourceError &&
          err.statusCode === 409 &&
          err.status === 409 &&
          err.code === SMART_ROUTE_NO_AVAILABLE_SOURCE_CODE,
      );

      const httpRes = await fetch(`${addr.baseUrl}/api/conversations/${conv.id}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: 'Try dead route via HTTP' }),
      });
      assert.equal(httpRes.status, 409);
      const httpBody = (await httpRes.json()) as { ok: false; error: { code?: string } };
      assert.equal(httpBody.error.code, SMART_ROUTE_NO_AVAILABLE_SOURCE_CODE);

      assert.throws(
        () =>
          resolveScopeRuntimeModelAndEnv({
            rawModelOverride: 'route:dead-route',
            harness: 'agy',
            smartRoutes: daemon.service.sessionPool.smartRouteStore.listRoutes(),
            engineService: daemon.service.engineService,
            enforceClaudeAvailability: false,
          }),
        (err: unknown) =>
          err instanceof SmartRouteNoAvailableSourceError &&
          err.statusCode === 409 &&
          err.code === SMART_ROUTE_NO_AVAILABLE_SOURCE_CODE,
      );

      assert.equal(agyCalls.openRequests.length, 0);
      assert.equal(ccCalls.openRequests.length, 0);
    } finally {
      await daemon.stop({ shutdownSessions: true });
    }
  });

  it('T82b Test 6: disabled Claude provider custom models (deepseek/mimo) fast-fail 409 without silent AGY hijack even when defaultHarness=agy', async () => {
    const workspaceRoot = makeTempDir('t82b-custom-ws-');
    const partnersRootDir = makeTempDir('t82b-custom-partners-');
    const stateDir = makeTempDir('t82b-custom-state-');
    const agyCalls: RecordedCalls = { openRequests: [], sentPrompts: [] };
    const ccCalls: RecordedCalls = { openRequests: [], sentPrompts: [] };
    const daemon = createMbotDaemon({
      workspaceRoot, partnersRootDir, stateDir, host: '127.0.0.1', port: 0, brokerMode: 'in-process',
      enforceClaudeAvailability: true,
      adapters: {
        agy: createScriptedAdapter('agy', agyCalls, 'should-not-run'),
        'claude-code': createScriptedAdapter('claude-code', ccCalls, 'should-not-run'),
      },
    });
    await daemon.service.engineService.upsertClaudeProvider({
      id: 'disabled-custom-relay',
      name: 'Disabled Relay',
      baseUrl: 'https://relay.example.com',
      authToken: 'tok-disabled',
      activate: false,
      models: [{ id: 'deepseek-v4.1-flash-free', enabled: true }],
      modelSlots: { defaultModel: 'mimo-v2.6-flash-free' },
    });
    const providers = daemon.service.engineService.configStore.getConfig().claudeProviders;
    assert.equal(isExplicitClaudeModelId('deepseek-v4.1-flash-free', [], providers), true);
    assert.equal(isExplicitClaudeModelId('mimo-v2.6-flash-free', [], providers), true);

    try {
      const addr = await daemon.start();
      daemon.service.updateSettings({ defaultHarness: 'agy', defaultStartupModel: 'deepseek-v4.1-flash-free' });
      const defaultConv = await daemon.service.createConversation({
        kind: 'dm', title: 'Default Disabled Custom Model', agentMode: 'main-agent', cwd: workspaceRoot,
      });
      const res1 = await fetch(`${addr.baseUrl}/api/conversations/${defaultConv.id}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: 'Try disabled custom defaultStartupModel' }),
      });
      assert.equal(res1.status, 409);
      const body1 = (await res1.json()) as { ok: false; error: { code?: string; message?: string } };
      assert.equal(body1.error.code, CLAUDE_PROVIDER_DISABLED_CODE);
      assert.ok(body1.error.message?.includes('模型不可用'));

      daemon.service.updateSettings({ defaultHarness: 'agy', defaultStartupModel: null });
      const overrideConv = await daemon.service.createConversation({
        kind: 'dm', title: 'Override Mimo Model', agentMode: 'main-agent', cwd: workspaceRoot,
        modelOverride: 'mimo-v2.6-flash-free',
      });
      await assert.rejects(
        () => daemon.service.postMessage({ conversationId: overrideConv.id, senderId: 'operator', content: 'Try mimo override' }),
        (err: unknown) =>
          err instanceof ClaudeProviderDisabledError && err.statusCode === 409 && err.code === CLAUDE_PROVIDER_DISABLED_CODE,
      );

      assert.throws(
        () =>
          resolveScopeRuntimeModelAndEnv({
            rawModelOverride: 'deepseek-v4.1-flash-free',
            harness: 'agy',
            smartRoutes: [],
            engineService: daemon.service.engineService,
            enforceClaudeAvailability: true,
          }),
        (err: unknown) =>
          err instanceof ClaudeProviderDisabledError && err.statusCode === 409 && err.code === CLAUDE_PROVIDER_DISABLED_CODE,
      );

      assert.equal(agyCalls.openRequests.length, 0);
      assert.equal(ccCalls.openRequests.length, 0);
    } finally {
      await daemon.stop({ shutdownSessions: true });
    }
  });

  it('T82b Test 7: empty defaultStartupModel with defaultHarness=claude-code throws 409 instead of silently hijacking to agy', async () => {
    const disabledWithReadyAgy = { isClaudeHarnessAvailable: () => false, hasReadyAgyCredential: () => true };
    assert.throws(
      () => resolveAvailableHarnessOrThrow({ requestedHarness: 'claude-code', engineService: disabledWithReadyAgy, fallbackHarness: 'claude-code' }),
      (err: unknown) => err instanceof ClaudeProviderDisabledError && err.statusCode === 409 && err.code === CLAUDE_PROVIDER_DISABLED_CODE,
    );
    assert.equal(
      resolveAvailableHarnessOrThrow({ requestedHarness: 'claude-code', engineService: disabledWithReadyAgy, fallbackHarness: 'agy' }),
      'agy',
    );

    const workspaceRoot = makeTempDir('t82b-defcc-ws-');
    const partnersRootDir = makeTempDir('t82b-defcc-partners-');
    const stateDir = makeTempDir('t82b-defcc-state-');
    const agyCalls: RecordedCalls = { openRequests: [], sentPrompts: [] };
    const ccCalls: RecordedCalls = { openRequests: [], sentPrompts: [] };
    const daemon = createMbotDaemon({
      workspaceRoot, partnersRootDir, stateDir, host: '127.0.0.1', port: 0, brokerMode: 'in-process',
      enforceClaudeAvailability: true,
      adapters: {
        agy: createScriptedAdapter('agy', agyCalls, 'should-not-run'),
        'claude-code': createScriptedAdapter('claude-code', ccCalls, 'should-not-run'),
      },
    });
    daemon.service.updateSettings({ defaultHarness: 'claude-code', defaultStartupModel: null });

    try {
      const addr = await daemon.start();
      const conv = await daemon.service.createConversation({
        kind: 'dm', title: 'Global Default CC Conv', agentMode: 'main-agent', cwd: workspaceRoot,
      });
      const res = await fetch(`${addr.baseUrl}/api/conversations/${conv.id}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: 'Must not hijack to agy' }),
      });
      assert.equal(res.status, 409);
      const body = (await res.json()) as { ok: false; error: { code?: string; message?: string } };
      assert.equal(body.error.code, CLAUDE_PROVIDER_DISABLED_CODE);
      assert.ok(body.error.message?.includes('模型不可用'));
      assert.equal(agyCalls.openRequests.length, 0);
      assert.equal(ccCalls.openRequests.length, 0);
    } finally {
      await daemon.stop({ shutdownSessions: true });
    }
  });

  it('A-182: skips blackboard turn entries for routine, ephemeral, system, and companion conversations while keeping normal distillMode=off fallback', () => {
    const stateDir = makeTempDir('t82-a182-skip-');
    const store = new DaemonSqliteStore(path.join(stateDir, 'daemon.db'));
    const bb = new GroupBlackboardStore(store.db, { mbotDir: stateDir });
    const orchestration = new PartnerOrchestrationHub();
    let distillerCalls = 0;
    const fakeDistiller = {
      async runBeat1PreTurn() { distillerCalls += 1; return null; },
      async enqueueBeat2PostTurn() { distillerCalls += 1; },
      async drainConversation() {},
    } as unknown as CompanionDistillerService;

    const coord = new BlackboardCoordinator({
      store, blackboardStore: bb, orchestration, companionDistiller: fakeDistiller,
      appendChatMessage: (input) => store.appendMessage({ ...input, streamSeq: store.getLatestStreamSeq() + 1 }),
    });

    try {
      const now = new Date().toISOString();
      const skipCases = [
        { id: 'conv_routine', meta: { origin: 'routine' }, distillMode: 'off' as const },
        { id: 'conv_ephemeral', meta: { ephemeral: true }, distillMode: 'off' as const },
        { id: 'conv_system', meta: { origin: 'system' }, distillMode: 'off' as const },
        { id: 'conv_companion', meta: { origin: 'companion' }, distillMode: 'auto' as const },
      ];
      for (const c of skipCases) {
        store.createConversation({
          id: c.id, kind: 'dm', title: c.id, replyMode: 'lead', cwd: '/repo/a182', keepAlive: false,
          members: [{ conversationId: c.id, partnerId: 'default', harness: 'agy', role: 'lead', position: 0, lastSeenSeq: 0 }],
          distillMode: c.distillMode, meta: c.meta, archivedAt: null, trashedAt: null, createdAt: now, updatedAt: now,
        });
        coord.recordManagedHarnessFootprint(c.id, ['should-not-persist.ts']);
        coord.recordTurnCompletion({
          conversationId: c.id, partnerId: 'default', harness: 'agy',
          settled: null, replyText: `Noisy turn for ${c.id}`, suppressedNoReply: false,
        });
        assert.equal(bb.listEntries(c.id, { archived: false, order: 'asc' }).length, 0, `${c.id} must not write group_blackboard_entries`);
      }
      assert.equal(distillerCalls, 0);

      store.createConversation({
        id: 'conv_human_off', kind: 'dm', title: 'Normal Human Off', replyMode: 'lead', cwd: '/repo/a182', keepAlive: true,
        members: [{ conversationId: 'conv_human_off', partnerId: 'default', harness: 'agy', role: 'lead', position: 0, lastSeenSeq: 0 }],
        distillMode: 'off', meta: { origin: 'human' }, archivedAt: null, trashedAt: null, createdAt: now, updatedAt: now,
      });
      coord.recordTurnCompletion({
        conversationId: 'conv_human_off', partnerId: 'default', harness: 'agy',
        settled: null, replyText: 'Normal user conversation turn summary', suppressedNoReply: false,
      });
      const normalEntries = bb.listEntries('conv_human_off', { archived: false, order: 'asc' });
      assert.equal(normalEntries.length, 1);
      assert.match(normalEntries[0]?.summary ?? '', /Normal user conversation turn summary/);
    } finally {
      store.close();
    }
  });
});
