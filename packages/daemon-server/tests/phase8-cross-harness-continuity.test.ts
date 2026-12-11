/**
 * Purpose: Integration tests for Smart Route resolution, recoverable failover, and Phase 8 cross-harness Epoch handoff continuity.
 * Context: Verifies `route:<id>` -> harness/model/provider resolution, `agy <-> claude-code` 3-Layer Sandwich Handoff, single-shot Turn 0 hydration, and ordered failover.
 * Exports/Usage: Executed via `node --test packages/daemon-server/tests/phase8-cross-harness-continuity.test.ts`.
 * Prerequisites: Node >= 22.18.0 (node:test, node:assert/strict) and ../src/index.ts.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import type {
  HarnessAdapter,
  HarnessId,
  HarnessSessionHandle,
  NormalizedTurnEvent,
  OpenPartnerSessionRequest,
  SessionRuntimeConfigPatch,
} from '@multiagent/agent-bridge/contracts';
import { EpochStore } from '../src/blackboard/epoch-store.ts';
import { SmartRouteStore } from '../src/engines/smart-route-store.ts';
import { createMbotDaemon } from '../src/index.ts';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

type ScriptedOutcome =
  | { kind: 'ok'; reply: string }
  | { kind: 'turn_error'; code: string; message: string }
  | { kind: 'reject'; message: string };

interface RecordedHarnessCalls {
  readonly openRequests: OpenPartnerSessionRequest[];
  readonly sentPrompts: string[];
  readonly configPatches: SessionRuntimeConfigPatch[];
}

function createScriptedHandle(
  harness: HarnessId,
  sessionId: string,
  request: OpenPartnerSessionRequest,
  outcomes: ScriptedOutcome[],
  calls: RecordedHarnessCalls,
): HarnessSessionHandle {
  const listeners = new Set<(ev: NormalizedTurnEvent) => void>();
  let evSeq = 0;
  let turnSeq = 0;
  let state: 'idle' | 'running' | 'closed' = 'idle';
  const emit = (ev: Record<string, unknown>) => {
    const full = { ...ev, seq: ++evSeq } as NormalizedTurnEvent;
    for (const fn of [...listeners]) fn(full);
  };
  return {
    sessionId, externalSessionId: `ext_${sessionId}`, partnerId: request.artifact.partnerId, harness, snapshot: request.artifact.snapshot,
    getState: () => ({
      sessionId, partnerId: request.artifact.partnerId, harness, cwd: request.cwd, state, latestSeq: evSeq,
      runtimeEpochSha256: request.artifact.snapshot.runtimeEpochSha256, driftDetected: false, updatedAt: new Date().toISOString(),
    }),
    async sendPrompt({ turnId, text }) {
      calls.sentPrompts.push(text);
      const tid = turnId ?? `turn_${harness}_${++turnSeq}`;
      const next = outcomes.shift() ?? { kind: 'ok', reply: `${harness}:default-ok` };
      if (next.kind === 'reject') { state = 'idle'; throw new Error(next.message); }
      state = 'running';
      queueMicrotask(() => {
        const ts = new Date().toISOString();
        emit({ kind: 'turn_started', sessionId, turnId: tid, partnerId: request.artifact.partnerId, timestamp: ts, promptText: text });
        if (next.kind === 'turn_error') {
          state = 'idle';
          emit({ kind: 'turn_error', sessionId, turnId: tid, partnerId: request.artifact.partnerId, timestamp: ts, code: next.code, message: next.message });
          return;
        }
        emit({ kind: 'text_delta', sessionId, turnId: tid, partnerId: request.artifact.partnerId, timestamp: ts, delta: next.reply });
        state = 'idle';
        emit({ kind: 'turn_completed', sessionId, turnId: tid, partnerId: request.artifact.partnerId, timestamp: ts, stopReason: 'end_turn' });
      });
      return { turnId: tid };
    },
    async steer() { return { outcome: 'fallback_queued' as const, reason: 'STEER_UNSUPPORTED' as const }; },
    async respondPermission() {},
    async updateSessionConfig(patch) { calls.configPatches.push(patch); },
    async abort() { state = 'idle'; },
    async close() { state = 'closed'; },
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
  };
}

function createScriptedAdapter(harness: HarnessId, outcomes: ScriptedOutcome[], calls: RecordedHarnessCalls): HarnessAdapter {
  let sessSeq = 0;
  return {
    id: harness,
    async openSession(request: OpenPartnerSessionRequest): Promise<HarnessSessionHandle> {
      calls.openRequests.push(request);
      return createScriptedHandle(harness, `sess_${harness}_${++sessSeq}`, request, outcomes, calls);
    },
  };
}

function makeEmptyCalls(): RecordedHarnessCalls {
  return { openRequests: [], sentPrompts: [], configPatches: [] };
}

function seedReadyRouteCredentials(
  daemon: ReturnType<typeof createMbotDaemon>,
  claudeProvider: { id: string; baseUrl?: string; authToken?: string } = { id: 'relay-1' },
): void {
  const now = new Date().toISOString();
  daemon.service.engineService?.configStore.upsertAgyAccount(
    {
      id: 'agy-test-acc',
      label: 'AGY Test Account',
      email: 'agy-test@example.com',
      fingerprint: 'fp-agy-test',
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
  daemon.service.engineService?.configStore.upsertClaudeProvider(
    {
      id: claudeProvider.id,
      name: `Claude ${claudeProvider.id}`,
      providerKind: 'custom',
      source: 'snippet',
      ...(claudeProvider.baseUrl ? { baseUrl: claudeProvider.baseUrl } : {}),
      ...(claudeProvider.authToken ? { authToken: claudeProvider.authToken } : {}),
      updatedAt: now,
    },
    { activate: true },
  );
}

async function waitUntil(predicate: () => boolean, timeoutMs = 1500): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  assert.fail(`Timed out after ${timeoutMs}ms waiting for test condition`);
}

describe('Phase 8 cross-harness continuity & Smart Route failover', () => {
  it('resolves route:<id> to source #1 harness/model and persists Epoch 0 harness', async () => {
    const workspaceRoot = makeTempDir('p8-route-ws-');
    const partnersRootDir = makeTempDir('p8-route-partners-');
    const stateDir = makeTempDir('p8-route-state-');
    new SmartRouteStore(stateDir).upsertRoute({
      id: 'combo',
      name: 'Partner Combo',
      sources: [
        { engine: 'agy', modelId: 'gemini-2.5-pro' },
        { engine: 'claude-code', providerId: 'relay-1', modelId: 'claude-sonnet-4-6' },
      ],
    });
    const agyCalls = makeEmptyCalls();
    const ccCalls = makeEmptyCalls();
    const daemon = createMbotDaemon({
      workspaceRoot, partnersRootDir, stateDir, port: 0,
      brokerMode: 'in-process',
      adapters: {
        agy: createScriptedAdapter('agy', [{ kind: 'ok', reply: '已收到伙伴模型请求' }], agyCalls),
        'claude-code': createScriptedAdapter('claude-code', [], ccCalls),
      },
    });
    seedReadyRouteCredentials(daemon);
    try {
      const conv = await daemon.service.coordinator.createConversation({
        kind: 'dm', title: 'Route Init', agentMode: 'main-agent', modelOverride: 'route:combo', cwd: workspaceRoot,
      });
      assert.equal(conv.members[0]?.harness, 'agy');
      await daemon.service.coordinator.postMessage({
        conversationId: conv.id, senderId: 'operator', content: '我要的是伙伴模型，而不是白名单',
      });
      await waitUntil(() => daemon.service.store.listMessages({ conversationId: conv.id }).some((m) => m.senderKind === 'partner'));

      assert.equal(agyCalls.openRequests.length, 1);
      assert.equal(agyCalls.openRequests[0]?.modelOverride, 'gemini-2.5-pro');
      assert.equal(ccCalls.openRequests.length, 0);
      const activeEpoch = new EpochStore(daemon.service.store.db).getActiveEpoch(conv.id, 'default');
      assert.equal(activeEpoch?.epochNo, 0);
      assert.equal(activeEpoch?.harness, 'agy');
    } finally {
      await daemon.stop();
    }
  });

  it('hydrates 3-Layer Sandwich Handoff once on manual agy -> claude-code switch and keeps same-harness switches hot', async () => {
    const workspaceRoot = makeTempDir('p8-switch-ws-');
    const partnersRootDir = makeTempDir('p8-switch-partners-');
    const stateDir = makeTempDir('p8-switch-state-');
    const agyCalls = makeEmptyCalls();
    const ccCalls = makeEmptyCalls();
    const daemon = createMbotDaemon({
      workspaceRoot, partnersRootDir, stateDir, port: 0,
      brokerMode: 'in-process',
      adapters: {
        agy: createScriptedAdapter('agy', [{ kind: 'ok', reply: '已完成初版架构' }, { kind: 'ok', reply: '热切换模型完成' }], agyCalls),
        'claude-code': createScriptedAdapter('claude-code', [{ kind: 'ok', reply: '已接手架构并续写' }, { kind: 'ok', reply: '增量继续推进' }], ccCalls),
      },
    });
    try {
      const conv = await daemon.service.coordinator.createConversation({
        kind: 'dm', title: 'Manual Switch', agentMode: 'main-agent', harness: 'agy', modelOverride: 'gemini-2.5-pro', cwd: workspaceRoot,
      });
      await daemon.service.coordinator.postMessage({ conversationId: conv.id, senderId: 'operator', content: '请帮我设计一个架构' });
      await waitUntil(() => daemon.service.store.listMessages({ conversationId: conv.id }).some((m) => m.content.includes('已完成初版架构')));

      await daemon.service.coordinator.updateConversationRuntimeConfig(conv.id, { modelOverride: 'gemini-2.5-flash' });
      assert.equal(agyCalls.configPatches.length, 1);
      assert.equal(agyCalls.configPatches[0]?.model, 'gemini-2.5-flash');
      assert.equal(new EpochStore(daemon.service.store.db).getActiveEpoch(conv.id, 'default')?.epochNo, 0);
      assert.equal(daemon.service.store.getPartnerScopeSession(conv.id, null, 'default')?.externalSessionId, 'ext_sess_agy_1');

      await daemon.service.coordinator.updateConversationRuntimeConfig(conv.id, { harness: 'claude-code', modelOverride: 'claude-sonnet-4-6' });
      const epochs = new EpochStore(daemon.service.store.db);
      assert.equal(epochs.getActiveEpoch(conv.id, 'default')?.epochNo, 1);
      assert.equal(epochs.getActiveEpoch(conv.id, 'default')?.harness, 'claude-code');
      assert.equal(daemon.service.store.getPartnerScopeSession(conv.id, null, 'default')?.externalSessionId, undefined);

      await daemon.service.coordinator.postMessage({ conversationId: conv.id, senderId: 'operator', content: '学习下 cindy 的换 model（换 harness）后的会话延续' });
      await waitUntil(() => daemon.service.store.listMessages({ conversationId: conv.id }).some((m) => m.content.includes('已接手架构并续写')));
      assert.equal(ccCalls.openRequests.length, 1);
      assert.equal(ccCalls.openRequests[0]?.resumeExternalSessionId, undefined);
      assert.match(ccCalls.sentPrompts[0] ?? '', /<epoch_handoff\b[^>]*epoch_no="1"/);
      assert.match(ccCalls.sentPrompts[0] ?? '', /## L1 Verbatim Pin/);
      assert.match(ccCalls.sentPrompts[0] ?? '', /## L2 Distilled Milestones/);
      assert.match(ccCalls.sentPrompts[0] ?? '', /## L3 Tail Verbatim Window/);
      assert.match(ccCalls.sentPrompts[0] ?? '', /请帮我设计一个架构/);
      assert.match(ccCalls.sentPrompts[0] ?? '', /已完成初版架构/);

      await daemon.service.coordinator.postMessage({ conversationId: conv.id, senderId: 'operator', content: '继续下一步' });
      await waitUntil(() => daemon.service.store.listMessages({ conversationId: conv.id }).some((m) => m.content.includes('增量继续推进')));
      assert.equal(ccCalls.openRequests.length, 1);
      assert.doesNotMatch(ccCalls.sentPrompts[1] ?? '', /<epoch_handoff/);
    } finally {
      await daemon.stop();
    }
  });

  it('fails over recoverable 429 error across harnesses with provider env and handoff without persisting turn_error', async () => {
    const workspaceRoot = makeTempDir('p8-failover-ws-');
    const partnersRootDir = makeTempDir('p8-failover-partners-');
    const stateDir = makeTempDir('p8-failover-state-');
    new SmartRouteStore(stateDir).upsertRoute({
      id: 'failover-route',
      name: 'AGY -> Relay Claude',
      sources: [
        { engine: 'agy', modelId: 'gemini-2.5-pro' },
        { engine: 'claude-code', providerId: 'relay-1', modelId: 'claude-sonnet-4-6', effortLevel: 'high' },
      ],
    });
    const agyCalls = makeEmptyCalls();
    const ccCalls = makeEmptyCalls();
    const daemon = createMbotDaemon({
      workspaceRoot, partnersRootDir, stateDir, port: 0,
      brokerMode: 'in-process',
      adapters: {
        agy: createScriptedAdapter('agy', [
          { kind: 'ok', reply: '第一轮结果已生成' },
          { kind: 'turn_error', code: 'RATE_LIMIT', message: '429 Quota exceeded' },
        ], agyCalls),
        'claude-code': createScriptedAdapter('claude-code', [
          { kind: 'ok', reply: '已自动切换到备用源并完成' },
          { kind: 'ok', reply: '后续轮次保持在健康源' },
        ], ccCalls),
      },
    });
    seedReadyRouteCredentials(daemon, {
      id: 'relay-1',
      baseUrl: 'https://relay.example.com',
      authToken: 'sk-relay-secret',
    });
    try {
      const conv = await daemon.service.coordinator.createConversation({
        kind: 'dm', title: 'Auto Failover', agentMode: 'main-agent', modelOverride: 'route:failover-route', cwd: workspaceRoot,
      });
      await daemon.service.coordinator.postMessage({ conversationId: conv.id, senderId: 'operator', content: '先完成第一轮' });
      await waitUntil(() => daemon.service.store.listMessages({ conversationId: conv.id }).some((m) => m.content.includes('第一轮结果已生成')));

      await daemon.service.coordinator.postMessage({ conversationId: conv.id, senderId: 'operator', content: '继续执行第二步' });
      await waitUntil(() => daemon.service.store.listMessages({ conversationId: conv.id }).some((m) => m.content.includes('已自动切换到备用源并完成')));

      assert.equal(ccCalls.openRequests.length, 1);
      assert.equal(ccCalls.openRequests[0]?.extraEnv?.ANTHROPIC_BASE_URL, 'https://relay.example.com');
      assert.equal(ccCalls.openRequests[0]?.extraEnv?.ANTHROPIC_AUTH_TOKEN, 'sk-relay-secret');
      assert.equal(ccCalls.openRequests[0]?.modelOverride, 'claude-sonnet-4-6');
      assert.equal(ccCalls.openRequests[0]?.effortLevel, 'high');
      assert.match(ccCalls.sentPrompts[0] ?? '', /<epoch_handoff\b[^>]*epoch_no="1"/);
      assert.match(ccCalls.sentPrompts[0] ?? '', /第一轮结果已生成/);
      assert.equal(new EpochStore(daemon.service.store.db).getActiveEpoch(conv.id, 'default')?.harness, 'claude-code');
      assert.equal(daemon.service.store.listMessages({ conversationId: conv.id }).filter((m) => m.meta?.kind === 'turn_error').length, 0);

      await daemon.service.coordinator.postMessage({ conversationId: conv.id, senderId: 'operator', content: '再跟进第三步' });
      await waitUntil(() => daemon.service.store.listMessages({ conversationId: conv.id }).some((m) => m.content.includes('后续轮次保持在健康源')));
      assert.equal(agyCalls.openRequests.length, 1);
      assert.doesNotMatch(ccCalls.sentPrompts[1] ?? '', /<epoch_handoff/);
    } finally {
      await daemon.stop();
    }
  });

  it('does not fail over on non-recoverable errors and persists turn_error when route sources are exhausted', async () => {
    const workspaceRoot = makeTempDir('p8-nofailover-ws-');
    const partnersRootDir = makeTempDir('p8-nofailover-partners-');
    const stateDir = makeTempDir('p8-nofailover-state-');
    new SmartRouteStore(stateDir).upsertRoute({
      id: 'strict-route',
      name: 'Strict Route',
      sources: [
        { engine: 'agy', modelId: 'gemini-2.5-pro' },
        { engine: 'claude-code', modelId: 'claude-sonnet-4-6' },
      ],
    });
    const agyCalls = makeEmptyCalls();
    const ccCalls = makeEmptyCalls();
    const daemon = createMbotDaemon({
      workspaceRoot, partnersRootDir, stateDir, port: 0,
      brokerMode: 'in-process',
      adapters: {
        agy: createScriptedAdapter('agy', [
          { kind: 'turn_error', code: 'PERMISSION_DENIED', message: 'permission_denied: missing scope' },
          { kind: 'turn_error', code: 'RATE_LIMIT', message: '429 rate limit' },
        ], agyCalls),
        'claude-code': createScriptedAdapter('claude-code', [
          { kind: 'reject', message: '503 Service Unavailable' },
        ], ccCalls),
      },
    });
    seedReadyRouteCredentials(daemon);
    try {
      const conv1 = await daemon.service.coordinator.createConversation({
        kind: 'dm', title: 'Non-recoverable', agentMode: 'main-agent', modelOverride: 'route:strict-route', cwd: workspaceRoot,
      });
      await daemon.service.coordinator.postMessage({ conversationId: conv1.id, senderId: 'operator', content: '触发权限错误' });
      await waitUntil(() => daemon.service.store.listMessages({ conversationId: conv1.id }).some((m) => m.meta?.kind === 'turn_error'));
      assert.equal(ccCalls.openRequests.length, 0);

      const conv2 = await daemon.service.coordinator.createConversation({
        kind: 'dm', title: 'Exhausted', agentMode: 'main-agent', modelOverride: 'route:strict-route', cwd: workspaceRoot,
      });
      await daemon.service.coordinator.postMessage({ conversationId: conv2.id, senderId: 'operator', content: '触发全源耗尽' });
      await waitUntil(() => daemon.service.store.listMessages({ conversationId: conv2.id }).some((m) => m.meta?.kind === 'turn_error'));
      assert.equal(ccCalls.openRequests.length, 1);
      const err2 = daemon.service.store.listMessages({ conversationId: conv2.id }).find((m) => m.meta?.kind === 'turn_error');
      assert.match(err2?.content ?? '', /503 Service Unavailable/);
    } finally {
      await daemon.stop();
    }
  });

  it('skips AGY agent updates on claude-code routes and lazily syncs AGY tier only on mismatch when failing over to agy', async () => {
    const workspaceRoot = makeTempDir('p8-lazysync-ws-');
    const partnersRootDir = makeTempDir('p8-lazysync-partners-');
    const stateDir = makeTempDir('p8-lazysync-state-');
    const partnerDir = path.join(partnersRootDir, 'router-bot');
    fs.mkdirSync(partnerDir, { recursive: true });
    fs.writeFileSync(path.join(partnerDir, 'manifest.json'), JSON.stringify({
      id: 'router-bot', name: 'RouterBot', description: 'Tests lazy AGY tier sync',
      defaultHarness: 'agy', modelTier: 'inherit', defaultModel: 'auto/gemini-4-hydrogen',
      nativeTools: ['read_file'], skills: [], mcpServers: [],
    }, null, 2));
    fs.writeFileSync(path.join(partnerDir, 'SOUL.md'), '# RouterBot\nReady.\n');
    fs.writeFileSync(path.join(partnerDir, 'mcp.json'), JSON.stringify({ servers: {} }));

    new SmartRouteStore(stateDir).upsertRoute({
      id: 'cc-to-agy-carbon',
      name: 'CC then AGY Carbon',
      sources: [
        { engine: 'claude-code', modelId: 'claude-sonnet-4-6' },
        { engine: 'agy', modelId: 'auto/gemini-4-carbon' },
      ],
    });
    const agyCalls = makeEmptyCalls();
    const ccCalls = makeEmptyCalls();
    const daemon = createMbotDaemon({
      workspaceRoot, partnersRootDir, stateDir, port: 0,
      brokerMode: 'in-process',
      adapters: {
        agy: createScriptedAdapter('agy', [{ kind: 'ok', reply: 'AGY Carbon 接管完成' }, { kind: 'ok', reply: '同 tier 不重复更新' }], agyCalls),
        'claude-code': createScriptedAdapter('claude-code', [{ kind: 'turn_error', code: 'RATE_LIMIT', message: '429 over quota' }], ccCalls),
      },
    });
    seedReadyRouteCredentials(daemon);
    const syncEvents: Array<{ modelId: string; previousTier: string; desiredTier: string }> = [];
    daemon.service.sessionPool.setOnSyncAgyModelTier((ev) => { syncEvents.push(ev); });

    try {
      await daemon.service.coordinator.reloadPartners();
      const runtimeAgyPath = path.join(stateDir, 'runtime', 'agy', 'partners', 'router-bot', '.agents', 'agents', 'router-bot.md');
      assert.match(fs.readFileSync(runtimeAgyPath, 'utf8'), /^model:\s*"flash"$/m);

      const conv = await daemon.service.coordinator.createConversation({
        kind: 'dm', title: 'Lazy AGY Sync', partnerIds: ['router-bot'], modelOverride: 'route:cc-to-agy-carbon', cwd: workspaceRoot,
      });
      await daemon.service.coordinator.postMessage({ conversationId: conv.id, senderId: 'operator', content: '先走 CC，失败切回 AGY Carbon' });
      await waitUntil(() => daemon.service.store.listMessages({ conversationId: conv.id }).some((m) => m.content.includes('AGY Carbon 接管完成')));

      assert.equal(ccCalls.openRequests.length, 1);
      assert.equal(agyCalls.openRequests.length, 1);
      assert.equal(agyCalls.openRequests[0]?.modelOverride, 'auto/gemini-4-carbon');
      assert.equal(agyCalls.openRequests[0]?.artifact.subagentSpec.model, 'pro');
      assert.match(fs.readFileSync(runtimeAgyPath, 'utf8'), /^model:\s*"pro"$/m);
      assert.deepEqual(syncEvents, [{ conversationId: conv.id, partnerId: 'router-bot', modelId: 'auto/gemini-4-carbon', previousTier: 'flash', desiredTier: 'pro' }]);

      await daemon.service.sessionPool.ensureScopeSession({
        conversationId: conv.id, threadId: null, partnerId: 'router-bot', harness: 'agy', cwd: workspaceRoot, forceFresh: true,
      });
      assert.equal(syncEvents.length, 1);

      const ccOnlyConv = await daemon.service.coordinator.createConversation({
        kind: 'dm', title: 'Stay on CC', partnerIds: ['router-bot'], harness: 'claude-code', modelOverride: 'claude-sonnet-4-6', cwd: workspaceRoot,
      });
      await daemon.service.sessionPool.ensureScopeSession({
        conversationId: ccOnlyConv.id, threadId: null, partnerId: 'router-bot', harness: 'claude-code', cwd: workspaceRoot,
      });
      assert.equal(syncEvents.length, 1);
      assert.match(fs.readFileSync(runtimeAgyPath, 'utf8'), /^model:\s*"pro"$/m);
    } finally {
      await daemon.stop();
    }
  });
});
