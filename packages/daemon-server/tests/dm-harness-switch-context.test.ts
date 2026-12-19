/**
 * Purpose: Regression tests for same-partner DM context continuity across AGY <-> Claude harness switches.
 * Context: Verifies round-trip transcript/handoff/memory continuity, cross-partner & resume-ID isolation, and reproduces E-359 Turn-0 handoff loss on destination open rejection.
 * Exports/Usage: Executed via `node --test --test-timeout=60000 packages/daemon-server/tests/dm-harness-switch-context.test.ts`.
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
import { GroupBlackboardStore } from '../src/blackboard/index.ts';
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
  | { kind: 'ok'; reply: string; delayMs?: number }
  | { kind: 'turn_error_after_accept'; code: string; message: string }
  | { kind: 'reject'; message: string };

interface RecordedHarnessCalls {
  readonly openRequests: OpenPartnerSessionRequest[];
  readonly sentPrompts: string[];
  readonly configPatches: SessionRuntimeConfigPatch[];
}

function makeEmptyCalls(): RecordedHarnessCalls {
  return { openRequests: [], sentPrompts: [], configPatches: [] };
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
      const finishTurn = () => {
        const ts = new Date().toISOString();
        emit({ kind: 'turn_started', sessionId, turnId: tid, partnerId: request.artifact.partnerId, timestamp: ts, promptText: text });
        if (next.kind === 'turn_error_after_accept') {
          state = 'idle';
          emit({ kind: 'turn_error', sessionId, turnId: tid, partnerId: request.artifact.partnerId, timestamp: ts, code: next.code, message: next.message });
          return;
        }
        emit({ kind: 'text_delta', sessionId, turnId: tid, partnerId: request.artifact.partnerId, timestamp: ts, delta: next.reply });
        state = 'idle';
        emit({ kind: 'turn_completed', sessionId, turnId: tid, partnerId: request.artifact.partnerId, timestamp: ts, stopReason: 'end_turn' });
      };
      if (next.kind === 'ok' && next.delayMs) {
        setTimeout(finishTurn, next.delayMs);
      } else {
        queueMicrotask(finishTurn);
      }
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

type ScriptedOpenBehavior =
  | 'ok'
  | { kind: 'ok'; delayMs?: number }
  | { rejectMessage: string; delayMs?: number };

function createScriptedAdapter(
  harness: HarnessId,
  outcomes: ScriptedOutcome[],
  calls: RecordedHarnessCalls,
  openBehaviors: ScriptedOpenBehavior[] = [],
): HarnessAdapter {
  let sessSeq = 0;
  return {
    id: harness,
    async openSession(request: OpenPartnerSessionRequest): Promise<HarnessSessionHandle> {
      calls.openRequests.push(request);
      const nextOpen = openBehaviors.shift() ?? 'ok';
      if (typeof nextOpen !== 'string' && nextOpen.delayMs) {
        await new Promise((r) => setTimeout(r, nextOpen.delayMs));
      }
      if (typeof nextOpen !== 'string' && 'rejectMessage' in nextOpen) {
        throw new Error(nextOpen.rejectMessage);
      }
      return createScriptedHandle(harness, `sess_${harness}_${++sessSeq}`, request, outcomes, calls);
    },
  };
}

function seedReadyCredentials(daemon: ReturnType<typeof createMbotDaemon>): void {
  const now = new Date().toISOString();
  daemon.service.engineService?.configStore.upsertAgyAccount(
    {
      id: 'agy-dm-test', label: 'AGY DM Test', email: 'agy-dm@example.com', fingerprint: 'fp-agy-dm',
      subscriptionTier: 'pro', paused: false, weight: 1, concurrencyLimit: null,
      verificationRequired: false, verificationUrl: null, quotaGroups: [], quotaUpdatedAt: now,
      cooldownUntil: null, lastError: null, createdAt: now, updatedAt: now,
    },
    { setDefault: true },
  );
  daemon.service.engineService?.configStore.upsertClaudeProvider(
    { id: 'relay-dm-test', name: 'Claude DM Relay', providerKind: 'custom', source: 'snippet', updatedAt: now },
    { activate: true },
  );
}

function seedPartnerManifest(partnersRootDir: string, partnerId: string, defaultHarness: HarnessId): void {
  const dir = path.join(partnersRootDir, partnerId);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({
    id: partnerId, name: `Partner ${partnerId}`, description: `Synthetic DM partner ${partnerId}`,
    defaultHarness, modelTier: 'inherit', nativeTools: ['read_file'], skills: [], mcpServers: [],
  }, null, 2));
  fs.writeFileSync(path.join(dir, 'SOUL.md'), `# ${partnerId}\nSynthetic isolated DM partner.\n`);
  fs.writeFileSync(path.join(dir, 'mcp.json'), JSON.stringify({ servers: {} }));
}

async function waitUntil(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  assert.fail(`Timed out after ${timeoutMs}ms waiting for test condition`);
}

function setupDmFixture(opts: {
  prefix: string;
  agyOutcomes: ScriptedOutcome[];
  ccOutcomes: ScriptedOutcome[];
  agyOpenBehaviors?: ScriptedOpenBehavior[];
  ccOpenBehaviors?: ScriptedOpenBehavior[];
}) {
  const workspaceRoot = makeTempDir(`${opts.prefix}-ws-`);
  const partnersRootDir = makeTempDir(`${opts.prefix}-partners-`);
  const stateDir = makeTempDir(`${opts.prefix}-state-`);
  seedPartnerManifest(partnersRootDir, 'alpha', 'agy');
  seedPartnerManifest(partnersRootDir, 'beta', 'claude-code');
  const agyCalls = makeEmptyCalls();
  const ccCalls = makeEmptyCalls();
  const daemon = createMbotDaemon({
    workspaceRoot, partnersRootDir, stateDir, port: 0, brokerMode: 'in-process',
    adapters: {
      agy: createScriptedAdapter('agy', opts.agyOutcomes, agyCalls, opts.agyOpenBehaviors),
      'claude-code': createScriptedAdapter('claude-code', opts.ccOutcomes, ccCalls, opts.ccOpenBehaviors),
    },
  });
  seedReadyCredentials(daemon);
  return { workspaceRoot, stateDir, daemon, agyCalls, ccCalls };
}

function seedDmMemoriesAndGoal(
  daemon: ReturnType<typeof createMbotDaemon>,
  workspaceRoot: string,
  conversationId: string,
  tokens: { alphaMem: string; betaMem: string; goalPin: string },
): void {
  const memStore = daemon.service.coordinator.blackboard.partnerMemoryStore;
  memStore.upsertMemory({
    partnerId: 'alpha', scopeKind: 'dm', workspaceRoot, category: 'preference',
    keySlug: 'alpha-dm-pref', content: tokens.alphaMem, sourceConversationId: conversationId,
  });
  memStore.upsertMemory({
    partnerId: 'beta', scopeKind: 'dm', workspaceRoot, category: 'preference',
    keySlug: 'beta-dm-secret', content: tokens.betaMem,
  });
  new GroupBlackboardStore(daemon.service.store.db).applyDigestPatches(conversationId, [
    { op: 'ADD', scopeType: 'group', prefix: 'G', keyId: 'G-1', content: tokens.goalPin },
  ]);
}

function modelForHarness(harness: HarnessId): string {
  return harness === 'agy' ? 'gemini-2.5-pro' : 'claude-sonnet-4-6';
}

function otherHarness(harness: HarnessId): HarnessId {
  return harness === 'agy' ? 'claude-code' : 'agy';
}

async function runPreSendOpenRejectScenario(sourceHarness: HarnessId): Promise<void> {
  const targetHarness = otherHarness(sourceHarness);
  const srcCallsKey = sourceHarness === 'agy' ? 'agyCalls' : 'ccCalls';
  const dstCallsKey = targetHarness === 'agy' ? 'agyCalls' : 'ccCalls';
  const memToken = `DM_MEM_RETRY_${sourceHarness}_TO_${targetHarness}`;
  const goalToken = `GOAL_RETRY_${sourceHarness}_TO_${targetHarness}`;

  const fixture = setupDmFixture({
    prefix: `dm-open-reject-${sourceHarness}`,
    agyOutcomes: sourceHarness === 'agy'
      ? [{ kind: 'ok', reply: 'SRC_REPLY_TOKEN' }]
      : [{ kind: 'ok', reply: 'DST_RECOVERED_REPLY' }, { kind: 'ok', reply: 'DST_WARM_REPLY' }],
    ccOutcomes: sourceHarness === 'claude-code'
      ? [{ kind: 'ok', reply: 'SRC_REPLY_TOKEN' }]
      : [{ kind: 'ok', reply: 'DST_RECOVERED_REPLY' }, { kind: 'ok', reply: 'DST_WARM_REPLY' }],
    agyOpenBehaviors: targetHarness === 'agy' ? [{ rejectMessage: 'ECONNREFUSED agy open failed pre-send' }, 'ok'] : [],
    ccOpenBehaviors: targetHarness === 'claude-code' ? [{ rejectMessage: 'ECONNREFUSED claude open failed pre-send' }, 'ok'] : [],
  });

  const { workspaceRoot, daemon } = fixture;
  const srcCalls = fixture[srcCallsKey];
  const dstCalls = fixture[dstCallsKey];

  try {
    await daemon.service.coordinator.reloadPartners();
    const conv = await daemon.service.coordinator.createConversation({
      kind: 'dm', title: `Pre-send reject ${sourceHarness}->${targetHarness}`,
      partnerIds: ['alpha'], harness: sourceHarness, modelOverride: modelForHarness(sourceHarness), cwd: workspaceRoot,
    });
    seedDmMemoriesAndGoal(daemon, workspaceRoot, conv.id, {
      alphaMem: memToken, betaMem: 'BETA_ISOLATED_TOKEN', goalPin: goalToken,
    });

    await daemon.service.coordinator.postMessage({
      conversationId: conv.id, senderId: 'operator', content: 'SRC_USER_PROMPT_TOKEN',
    });
    await waitUntil(() => daemon.service.store.listMessages({ conversationId: conv.id }).some((m) => m.content.includes('SRC_REPLY_TOKEN')));
    assert.equal(srcCalls.openRequests.length, 1);

    await daemon.service.coordinator.updateConversationRuntimeConfig(conv.id, {
      harness: targetHarness, modelOverride: modelForHarness(targetHarness),
    });
    assert.equal(daemon.service.store.getPartnerScopeSession(conv.id, null, 'alpha')?.externalSessionId, undefined);

    await assert.rejects(
      () => daemon.service.coordinator.postMessage({
        conversationId: conv.id, senderId: 'operator', content: 'FIRST_SEND_OPEN_REJECTS',
      }),
      /open failed pre-send/,
    );
    assert.equal(dstCalls.openRequests.length, 1);
    assert.equal(dstCalls.openRequests[0]?.resumeExternalSessionId, undefined);
    assert.equal(dstCalls.sentPrompts.length, 0);

    await daemon.service.coordinator.postMessage({
      conversationId: conv.id, senderId: 'operator', content: 'RETRY_SAME_EPOCH_AFTER_OPEN_FAIL',
    });
    await waitUntil(() => daemon.service.store.listMessages({ conversationId: conv.id }).some((m) => m.content.includes('DST_RECOVERED_REPLY')));

    assert.equal(dstCalls.openRequests.length, 2);
    assert.equal(dstCalls.openRequests[1]?.resumeExternalSessionId, undefined);
    assert.equal(dstCalls.sentPrompts.length, 1);
    const recoveredPrompt = dstCalls.sentPrompts[0] ?? '';
    assert.match(recoveredPrompt, /<epoch_handoff\b[^>]*epoch_no="1"/);
    assert.match(recoveredPrompt, new RegExp(goalToken));
    assert.match(recoveredPrompt, /SRC_USER_PROMPT_TOKEN/);
    assert.match(recoveredPrompt, /SRC_REPLY_TOKEN/);
    assert.match(recoveredPrompt, new RegExp(memToken));
    assert.doesNotMatch(recoveredPrompt, /BETA_ISOLATED_TOKEN/);

    await daemon.service.coordinator.postMessage({
      conversationId: conv.id, senderId: 'operator', content: 'WARM_TURN_AFTER_RECOVERY',
    });
    await waitUntil(() => daemon.service.store.listMessages({ conversationId: conv.id }).some((m) => m.content.includes('DST_WARM_REPLY')));

    assert.equal(dstCalls.openRequests.length, 2);
    assert.equal(dstCalls.sentPrompts.length, 2);
    assert.doesNotMatch(dstCalls.sentPrompts[1] ?? '', /<epoch_handoff/);
    assert.match(dstCalls.sentPrompts[1] ?? '', new RegExp(memToken));
  } finally {
    await daemon.stop();
  }
}

describe('Same-partner DM context continuity across AGY <-> Claude switches (E-359)', () => {
  it('retains transcript, delivers one-time handoff + DM private memory on AGY -> Claude -> AGY round-trip without resume-ID sharing or cross-partner leakage', async () => {
    const { workspaceRoot, daemon, agyCalls, ccCalls } = setupDmFixture({
      prefix: 'dm-roundtrip',
      agyOutcomes: [
        { kind: 'ok', reply: 'AGY_T1_REPLY_301' },
        { kind: 'ok', reply: 'AGY_RETURN_T4_REPLY_304' },
        { kind: 'ok', reply: 'AGY_WARM_T5_REPLY_305' },
      ],
      ccOutcomes: [
        { kind: 'ok', reply: 'CC_T2_REPLY_302' },
        { kind: 'ok', reply: 'CC_WARM_T3_REPLY_303' },
      ],
    });

    try {
      await daemon.service.coordinator.reloadPartners();
      const conv = await daemon.service.coordinator.createConversation({
        kind: 'dm', title: 'AGY <-> Claude Round-trip', partnerIds: ['alpha'],
        harness: 'agy', modelOverride: 'gemini-2.5-pro', cwd: workspaceRoot,
      });
      seedDmMemoriesAndGoal(daemon, workspaceRoot, conv.id, {
        alphaMem: 'ALPHA_DM_MEMORY_TOKEN_4401',
        betaMem: 'BETA_DM_SECRET_TOKEN_9902',
        goalPin: 'GOAL_ROUNDTRIP_CONTRACT_1100',
      });

      await daemon.service.coordinator.postMessage({ conversationId: conv.id, senderId: 'operator', content: 'USER_T1_AGY_INITIAL' });
      await waitUntil(() => daemon.service.store.listMessages({ conversationId: conv.id }).some((m) => m.content.includes('AGY_T1_REPLY_301')));
      assert.equal(agyCalls.openRequests[0]?.resumeExternalSessionId, undefined);
      assert.match(agyCalls.sentPrompts[0] ?? '', /<partner_companion_memory>/);
      assert.match(agyCalls.sentPrompts[0] ?? '', /ALPHA_DM_MEMORY_TOKEN_4401/);
      assert.doesNotMatch(agyCalls.sentPrompts[0] ?? '', /BETA_DM_SECRET_TOKEN_9902/);

      await daemon.service.coordinator.updateConversationRuntimeConfig(conv.id, {
        harness: 'claude-code', modelOverride: 'claude-sonnet-4-6',
      });
      const epochs = new EpochStore(daemon.service.store.db);
      assert.equal(epochs.getActiveEpoch(conv.id, 'alpha')?.epochNo, 1);
      assert.equal(daemon.service.store.getPartnerScopeSession(conv.id, null, 'alpha')?.externalSessionId, undefined);

      await daemon.service.coordinator.postMessage({ conversationId: conv.id, senderId: 'operator', content: 'USER_T2_CC_SWITCH' });
      await waitUntil(() => daemon.service.store.listMessages({ conversationId: conv.id }).some((m) => m.content.includes('CC_T2_REPLY_302')));
      assert.equal(ccCalls.openRequests.length, 1);
      assert.equal(ccCalls.openRequests[0]?.resumeExternalSessionId, undefined);
      const ccFirstPrompt = ccCalls.sentPrompts[0] ?? '';
      assert.match(ccFirstPrompt, /<epoch_handoff\b[^>]*epoch_no="1"/);
      assert.match(ccFirstPrompt, /GOAL_ROUNDTRIP_CONTRACT_1100/);
      assert.match(ccFirstPrompt, /USER_T1_AGY_INITIAL/);
      assert.match(ccFirstPrompt, /AGY_T1_REPLY_301/);
      assert.match(ccFirstPrompt, /ALPHA_DM_MEMORY_TOKEN_4401/);
      assert.doesNotMatch(ccFirstPrompt, /BETA_DM_SECRET_TOKEN_9902/);

      await daemon.service.coordinator.postMessage({ conversationId: conv.id, senderId: 'operator', content: 'USER_T3_CC_WARM' });
      await waitUntil(() => daemon.service.store.listMessages({ conversationId: conv.id }).some((m) => m.content.includes('CC_WARM_T3_REPLY_303')));
      assert.equal(ccCalls.openRequests.length, 1);
      assert.doesNotMatch(ccCalls.sentPrompts[1] ?? '', /<epoch_handoff/);
      assert.match(ccCalls.sentPrompts[1] ?? '', /ALPHA_DM_MEMORY_TOKEN_4401/);

      await daemon.service.coordinator.updateConversationRuntimeConfig(conv.id, {
        harness: 'agy', modelOverride: 'gemini-2.5-pro',
      });
      assert.equal(epochs.getActiveEpoch(conv.id, 'alpha')?.epochNo, 2);
      assert.equal(daemon.service.store.getPartnerScopeSession(conv.id, null, 'alpha')?.externalSessionId, undefined);

      await daemon.service.coordinator.postMessage({ conversationId: conv.id, senderId: 'operator', content: 'USER_T4_AGY_RETURN' });
      await waitUntil(() => daemon.service.store.listMessages({ conversationId: conv.id }).some((m) => m.content.includes('AGY_RETURN_T4_REPLY_304')));
      assert.equal(agyCalls.openRequests.length, 2);
      assert.equal(agyCalls.openRequests[1]?.resumeExternalSessionId, undefined);
      const agyReturnPrompt = agyCalls.sentPrompts[1] ?? '';
      assert.match(agyReturnPrompt, /<epoch_handoff\b[^>]*epoch_no="2"/);
      assert.doesNotMatch(agyReturnPrompt, /epoch_no="1"/);
      assert.match(agyReturnPrompt, /CC_T2_REPLY_302/);
      assert.match(agyReturnPrompt, /CC_WARM_T3_REPLY_303/);
      assert.match(agyReturnPrompt, /ALPHA_DM_MEMORY_TOKEN_4401/);
      assert.doesNotMatch(agyReturnPrompt, /BETA_DM_SECRET_TOKEN_9902/);

      await daemon.service.coordinator.postMessage({ conversationId: conv.id, senderId: 'operator', content: 'USER_T5_AGY_WARM' });
      await waitUntil(() => daemon.service.store.listMessages({ conversationId: conv.id }).some((m) => m.content.includes('AGY_WARM_T5_REPLY_305')));
      assert.equal(agyCalls.openRequests.length, 2);
      assert.doesNotMatch(agyCalls.sentPrompts[2] ?? '', /<epoch_handoff/);

      const savedTranscript = daemon.service.store.listMessages({ conversationId: conv.id });
      const contents = savedTranscript.map((m) => m.content);
      for (const expected of [
        'USER_T1_AGY_INITIAL', 'AGY_T1_REPLY_301',
        'USER_T2_CC_SWITCH', 'CC_T2_REPLY_302',
        'USER_T3_CC_WARM', 'CC_WARM_T3_REPLY_303',
        'USER_T4_AGY_RETURN', 'AGY_RETURN_T4_REPLY_304',
        'USER_T5_AGY_WARM', 'AGY_WARM_T5_REPLY_305',
      ]) {
        assert.ok(contents.includes(expected), `Saved transcript missing ${expected}`);
      }
      const bb = new GroupBlackboardStore(daemon.service.store.db);
      assert.ok(bb.listEntries(conv.id, { archived: false, order: 'asc' }).length >= 5);
    } finally {
      await daemon.stop();
    }
  });

  it('Direction agy -> claude-code: retry after pre-send destination openSession rejection preserves Turn-0 <epoch_handoff> and DM memory without warm replay', async () => {
    await runPreSendOpenRejectScenario('agy');
  });

  it('Direction claude-code -> agy: retry after pre-send destination openSession rejection preserves Turn-0 <epoch_handoff> and DM memory without warm replay', async () => {
    await runPreSendOpenRejectScenario('claude-code');
  });

  it('Ambiguous post-acceptance turn_error (turn_started emitted) does not double-replay <epoch_handoff> on the next turn in the same epoch', async () => {
    const { workspaceRoot, daemon, ccCalls } = setupDmFixture({
      prefix: 'dm-post-accept-err',
      agyOutcomes: [{ kind: 'ok', reply: 'AGY_INIT_REPLY' }],
      ccOutcomes: [
        { kind: 'turn_error_after_accept', code: 'UPSTREAM_ABORT', message: 'Stream failed after turn_started' },
        { kind: 'ok', reply: 'CC_NEXT_TURN_OK' },
      ],
    });

    try {
      await daemon.service.coordinator.reloadPartners();
      const conv = await daemon.service.coordinator.createConversation({
        kind: 'dm', title: 'Post-accept failure distinction', partnerIds: ['alpha'],
        harness: 'agy', modelOverride: 'gemini-2.5-pro', cwd: workspaceRoot,
      });
      seedDmMemoriesAndGoal(daemon, workspaceRoot, conv.id, {
        alphaMem: 'ALPHA_POST_ACCEPT_MEM', betaMem: 'BETA_POST_ACCEPT_SECRET', goalPin: 'GOAL_POST_ACCEPT',
      });

      await daemon.service.coordinator.postMessage({ conversationId: conv.id, senderId: 'operator', content: 'AGY_INIT_MSG' });
      await waitUntil(() => daemon.service.store.listMessages({ conversationId: conv.id }).some((m) => m.content.includes('AGY_INIT_REPLY')));

      await daemon.service.coordinator.updateConversationRuntimeConfig(conv.id, {
        harness: 'claude-code', modelOverride: 'claude-sonnet-4-6',
      });

      await daemon.service.coordinator.postMessage({ conversationId: conv.id, senderId: 'operator', content: 'CC_ACCEPTED_THEN_ERROR' });
      await waitUntil(() => daemon.service.store.listMessages({ conversationId: conv.id }).some((m) => m.meta?.kind === 'turn_error'));
      assert.equal(ccCalls.openRequests.length, 1);
      assert.match(ccCalls.sentPrompts[0] ?? '', /<epoch_handoff\b[^>]*epoch_no="1"/);

      await daemon.service.coordinator.postMessage({ conversationId: conv.id, senderId: 'operator', content: 'CC_FOLLOWUP_SAME_SESSION' });
      await waitUntil(() => daemon.service.store.listMessages({ conversationId: conv.id }).some((m) => m.content.includes('CC_NEXT_TURN_OK')));
      assert.equal(ccCalls.openRequests.length, 1);
      assert.doesNotMatch(ccCalls.sentPrompts[1] ?? '', /<epoch_handoff/);
      assert.match(ccCalls.sentPrompts[1] ?? '', /ALPHA_POST_ACCEPT_MEM/);
      assert.doesNotMatch(ccCalls.sentPrompts[1] ?? '', /BETA_POST_ACCEPT_SECRET/);
    } finally {
      await daemon.stop();
    }
  });

  it('Concurrent Promise.all DM sends: first pre-open rejection releases claim so second delivers <epoch_handoff> once without warm replay', async () => {
    const { workspaceRoot, daemon, ccCalls } = setupDmFixture({
      prefix: 'dm-conc-reject',
      agyOutcomes: [{ kind: 'ok', reply: 'SRC_CONC_REPLY' }],
      ccOutcomes: [{ kind: 'ok', reply: 'DST_CONC_RECOVERED' }, { kind: 'ok', reply: 'DST_CONC_WARM' }],
      ccOpenBehaviors: [{ rejectMessage: 'ECONNREFUSED slow open reject', delayMs: 25 }, 'ok'],
    });
    try {
      await daemon.service.coordinator.reloadPartners();
      const conv = await daemon.service.coordinator.createConversation({
        kind: 'dm', title: 'Concurrent open reject', partnerIds: ['alpha'],
        harness: 'agy', modelOverride: 'gemini-2.5-pro', cwd: workspaceRoot,
      });
      seedDmMemoriesAndGoal(daemon, workspaceRoot, conv.id, {
        alphaMem: 'ALPHA_CONC_REJECT_MEM', betaMem: 'BETA_CONC_SECRET', goalPin: 'GOAL_CONC_REJECT',
      });
      await daemon.service.coordinator.postMessage({ conversationId: conv.id, senderId: 'operator', content: 'SRC_CONC_PROMPT' });
      await waitUntil(() => daemon.service.store.listMessages({ conversationId: conv.id }).some((m) => m.content.includes('SRC_CONC_REPLY')));

      await daemon.service.coordinator.updateConversationRuntimeConfig(conv.id, {
        harness: 'claude-code', modelOverride: 'claude-sonnet-4-6',
      });
      const settled = await Promise.allSettled([
        daemon.service.coordinator.postMessage({ conversationId: conv.id, senderId: 'operator', content: 'CONC_FIRST_SEND' }),
        daemon.service.coordinator.postMessage({ conversationId: conv.id, senderId: 'operator', content: 'CONC_SECOND_SEND' }),
      ]);
      const rejected = settled.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
      const fulfilled = settled.filter((r) => r.status === 'fulfilled');
      assert.equal(rejected.length, 1);
      assert.match(String(rejected[0]!.reason), /slow open reject/);
      assert.equal(fulfilled.length, 1);
      await waitUntil(() => daemon.service.store.listMessages({ conversationId: conv.id }).some((m) => m.content.includes('DST_CONC_RECOVERED')));

      assert.equal(ccCalls.openRequests.length, 2);
      assert.equal(ccCalls.sentPrompts.length, 1);
      assert.match(ccCalls.sentPrompts[0] ?? '', /<epoch_handoff\b[^>]*epoch_no="1"/);
      assert.match(ccCalls.sentPrompts[0] ?? '', /SRC_CONC_REPLY/);
      assert.match(ccCalls.sentPrompts[0] ?? '', /ALPHA_CONC_REJECT_MEM/);
      assert.doesNotMatch(ccCalls.sentPrompts[0] ?? '', /BETA_CONC_SECRET/);

      await daemon.service.coordinator.postMessage({ conversationId: conv.id, senderId: 'operator', content: 'CONC_WARM_AFTER' });
      await waitUntil(() => daemon.service.store.listMessages({ conversationId: conv.id }).some((m) => m.content.includes('DST_CONC_WARM')));
      assert.equal(ccCalls.openRequests.length, 2);
      assert.doesNotMatch(ccCalls.sentPrompts[1] ?? '', /<epoch_handoff/);
    } finally {
      await daemon.stop();
    }
  });

  it('Concurrent Promise.all DM sends on healthy slow open: opens once, delivers <epoch_handoff> once, and queues second turn cleanly', async () => {
    const { workspaceRoot, daemon, agyCalls } = setupDmFixture({
      prefix: 'dm-conc-ok',
      ccOutcomes: [{ kind: 'ok', reply: 'CC_SRC_OK' }],
      agyOutcomes: [{ kind: 'ok', reply: 'AGY_T0_FIRST_OK', delayMs: 80 }, { kind: 'ok', reply: 'AGY_QUEUED_SECOND_OK' }],
      agyOpenBehaviors: [{ kind: 'ok', delayMs: 30 }],
    });
    try {
      await daemon.service.coordinator.reloadPartners();
      const conv = await daemon.service.coordinator.createConversation({
        kind: 'dm', title: 'Concurrent healthy open', partnerIds: ['alpha'],
        harness: 'claude-code', modelOverride: 'claude-sonnet-4-6', cwd: workspaceRoot,
      });
      seedDmMemoriesAndGoal(daemon, workspaceRoot, conv.id, {
        alphaMem: 'ALPHA_CONC_OK_MEM', betaMem: 'BETA_CONC_OK_SECRET', goalPin: 'GOAL_CONC_OK',
      });
      await daemon.service.coordinator.postMessage({ conversationId: conv.id, senderId: 'operator', content: 'CC_SRC_PROMPT' });
      await waitUntil(() => daemon.service.store.listMessages({ conversationId: conv.id }).some((m) => m.content.includes('CC_SRC_OK')));

      await daemon.service.coordinator.updateConversationRuntimeConfig(conv.id, {
        harness: 'agy', modelOverride: 'gemini-2.5-pro',
      });
      const [r1, r2] = await Promise.all([
        daemon.service.coordinator.postMessage({ conversationId: conv.id, senderId: 'operator', content: 'CONC_T0_TURN' }),
        daemon.service.coordinator.postMessage({ conversationId: conv.id, senderId: 'operator', content: 'CONC_QUEUED_TURN' }),
      ]);
      const actions = [r1.dispatches[0]?.action, r2.dispatches[0]?.action].sort();
      assert.deepEqual(actions, ['queued', 'woken']);
      await waitUntil(() => {
        const msgs = daemon.service.store.listMessages({ conversationId: conv.id });
        return msgs.some((m) => m.content.includes('AGY_T0_FIRST_OK')) && msgs.some((m) => m.content.includes('AGY_QUEUED_SECOND_OK'));
      });

      assert.equal(agyCalls.openRequests.length, 1);
      assert.equal(agyCalls.sentPrompts.length, 2);
      assert.match(agyCalls.sentPrompts[0] ?? '', /<epoch_handoff\b[^>]*epoch_no="1"/);
      assert.match(agyCalls.sentPrompts[0] ?? '', /ALPHA_CONC_OK_MEM/);
      assert.doesNotMatch(agyCalls.sentPrompts[1] ?? '', /<epoch_handoff/);
      assert.match(agyCalls.sentPrompts[1] ?? '', /ALPHA_CONC_OK_MEM/);
      assert.doesNotMatch(agyCalls.sentPrompts[1] ?? '', /BETA_CONC_OK_SECRET/);
    } finally {
      await daemon.stop();
    }
  });

  it('Epoch-bound handoff claim tokens enforce single active claim, mismatch rejection, release-and-reclaim, and idempotent commit', async () => {
    const { workspaceRoot, daemon } = setupDmFixture({
      prefix: 'dm-claim-state',
      agyOutcomes: [],
      ccOutcomes: [],
    });
    try {
      await daemon.service.coordinator.reloadPartners();
      const conv = await daemon.service.coordinator.createConversation({
        kind: 'dm', title: 'Claim state invariants', partnerIds: ['alpha'],
        harness: 'agy', modelOverride: 'gemini-2.5-pro', cwd: workspaceRoot,
      });
      const bb = daemon.service.coordinator.blackboard;
      const { nextEpoch } = await bb.rotateScopeEpochForHarnessSwitch({
        conversationId: conv.id, partnerId: 'alpha', previousHarness: 'agy', nextHarness: 'claude-code',
      });

      const claim1 = bb.assembleOutboundPromptWithMeta({
        conversationId: conv.id, partnerId: 'alpha', harness: 'claude-code', userText: 'first', deferHandoffCommit: true,
      });
      assert.equal(claim1.epochId, nextEpoch.id);
      assert.equal(claim1.handoffInjected, true);
      assert.ok(claim1.handoffClaimToken);

      const blocked = bb.assembleOutboundPromptWithMeta({
        conversationId: conv.id, partnerId: 'alpha', harness: 'claude-code', userText: 'concurrent', deferHandoffCommit: true,
      });
      assert.equal(blocked.handoffInjected, false);
      assert.equal(blocked.handoffClaimToken, undefined);

      assert.equal(bb.releaseEpochHandoffClaim(nextEpoch.id, 'wrong-token'), false);
      assert.equal(bb.commitEpochHandoffDelivery(nextEpoch.id, 'wrong-token'), false);
      assert.equal(bb.releaseEpochHandoffClaim(nextEpoch.id, claim1.handoffClaimToken!), true);
      assert.equal(bb.releaseEpochHandoffClaim(nextEpoch.id, claim1.handoffClaimToken!), false);

      const claim2 = bb.assembleOutboundPromptWithMeta({
        conversationId: conv.id, partnerId: 'alpha', harness: 'claude-code', userText: 'retry', deferHandoffCommit: true,
      });
      assert.equal(claim2.handoffInjected, true);
      assert.ok(claim2.handoffClaimToken && claim2.handoffClaimToken !== claim1.handoffClaimToken);
      assert.equal(bb.commitEpochHandoffDelivery(nextEpoch.id, claim2.handoffClaimToken!), true);
      assert.equal(bb.commitEpochHandoffDelivery(nextEpoch.id, claim2.handoffClaimToken!), false);
      assert.equal(bb.releaseEpochHandoffClaim(nextEpoch.id, claim2.handoffClaimToken!), false);

      const afterCommit = bb.assembleOutboundPromptWithMeta({
        conversationId: conv.id, partnerId: 'alpha', harness: 'claude-code', userText: 'warm', deferHandoffCommit: true,
      });
      assert.equal(afterCommit.handoffInjected, false);
    } finally {
      await daemon.stop();
    }
  });

  it('Smart Route cross-engine fallback (agy -> claude-code & claude-code -> agy): preserves <epoch_handoff> on confirmed pre-open rejection, delivers once on next accepted attempt, no duplicate', async () => {
    for (const sourceHarness of ['agy', 'claude-code'] as const) {
      const targetHarness = otherHarness(sourceHarness);
      const { workspaceRoot, stateDir, daemon, agyCalls, ccCalls } = setupDmFixture({
        prefix: `sr-fallback-reject-${sourceHarness}`,
        agyOutcomes: sourceHarness === 'agy'
          ? [{ kind: 'ok', reply: 'SR_SRC_TURN_OK' }, { kind: 'turn_error_after_accept', code: 'RATE_LIMIT', message: '429 Quota exceeded' }]
          : [{ kind: 'ok', reply: 'SR_DST_RECOVERED' }, { kind: 'ok', reply: 'SR_DST_WARM' }],
        ccOutcomes: sourceHarness === 'claude-code'
          ? [{ kind: 'ok', reply: 'SR_SRC_TURN_OK' }, { kind: 'turn_error_after_accept', code: 'RATE_LIMIT', message: '429 Quota exceeded' }]
          : [{ kind: 'ok', reply: 'SR_DST_RECOVERED' }, { kind: 'ok', reply: 'SR_DST_WARM' }],
        agyOpenBehaviors: targetHarness === 'agy' ? [{ rejectMessage: 'ECONNREFUSED agy failover open failed' }, 'ok'] : ['ok'],
        ccOpenBehaviors: targetHarness === 'claude-code' ? [{ rejectMessage: 'ECONNREFUSED cc failover open failed' }, 'ok'] : ['ok'],
      });
      const srcCalls = sourceHarness === 'agy' ? agyCalls : ccCalls;
      const dstCalls = targetHarness === 'agy' ? agyCalls : ccCalls;
      try {
        new SmartRouteStore(stateDir).upsertRoute({
          id: 'cross-sr',
          name: 'Cross Engine Route',
          sources: [
            { engine: sourceHarness, modelId: modelForHarness(sourceHarness) },
            { engine: targetHarness, providerId: targetHarness === 'claude-code' ? 'relay-dm-test' : undefined, modelId: modelForHarness(targetHarness) },
          ],
        });
        await daemon.service.coordinator.reloadPartners();
        const conv = await daemon.service.coordinator.createConversation({
          kind: 'dm', title: `SmartRoute ${sourceHarness}->${targetHarness}`, partnerIds: ['alpha'],
          modelOverride: 'route:cross-sr', cwd: workspaceRoot,
        });
        seedDmMemoriesAndGoal(daemon, workspaceRoot, conv.id, {
          alphaMem: `ALPHA_SR_MEM_${sourceHarness}`, betaMem: 'BETA_SR_SECRET', goalPin: `GOAL_SR_${sourceHarness}`,
        });

        await daemon.service.postMessage({ conversationId: conv.id, senderId: 'operator', content: 'SR_TURN_1_SRC' });
        await waitUntil(() => daemon.service.store.listMessages({ conversationId: conv.id }).some((m) => m.content.includes('SR_SRC_TURN_OK')));
        assert.equal(srcCalls.openRequests.length, 1);

        // Turn 2 triggers 429 failover -> target openSession rejects pre-open
        await daemon.service.postMessage({ conversationId: conv.id, senderId: 'operator', content: 'SR_TURN_2_FAILOVER_OPEN_REJECT' });
        await waitUntil(() => daemon.service.store.listMessages({ conversationId: conv.id }).some((m) => m.meta?.code === 'ROUTE_FAILOVER_FAILED'));
        assert.equal(dstCalls.openRequests.length, 1);
        assert.equal(dstCalls.sentPrompts.length, 0);

        // Next accepted attempt MUST deliver <epoch_handoff epoch_no="1"> once
        await daemon.service.postMessage({ conversationId: conv.id, senderId: 'operator', content: 'SR_TURN_3_RECOVER' });
        await waitUntil(() => daemon.service.store.listMessages({ conversationId: conv.id }).some((m) => m.content.includes('SR_DST_RECOVERED')));
        assert.equal(dstCalls.openRequests.length, 2);
        assert.equal(dstCalls.sentPrompts.length, 1);
        assert.match(dstCalls.sentPrompts[0] ?? '', /<epoch_handoff\b[^>]*epoch_no="1"/);
        assert.match(dstCalls.sentPrompts[0] ?? '', /SR_SRC_TURN_OK/);
        assert.match(dstCalls.sentPrompts[0] ?? '', new RegExp(`ALPHA_SR_MEM_${sourceHarness}`));
        assert.doesNotMatch(dstCalls.sentPrompts[0] ?? '', /BETA_SR_SECRET/);

        // Subsequent warm turn MUST NOT duplicate <epoch_handoff>
        await daemon.service.postMessage({ conversationId: conv.id, senderId: 'operator', content: 'SR_TURN_4_WARM' });
        await waitUntil(() => daemon.service.store.listMessages({ conversationId: conv.id }).some((m) => m.content.includes('SR_DST_WARM')));
        assert.equal(dstCalls.openRequests.length, 2);
        assert.doesNotMatch(dstCalls.sentPrompts[1] ?? '', /<epoch_handoff/);
      } finally {
        await daemon.stop();
      }
    }
  });

  it('Smart Route failover race with concurrent postMessage during slow open: healthy open queues cleanly with 1 handoff, pre-open reject preserves 1 handoff for concurrent message', async () => {
    // Subcase 1: slow healthy open on fallback engine + concurrent postMessage
    {
      const { workspaceRoot, stateDir, daemon, ccCalls } = setupDmFixture({
        prefix: 'sr-race-ok',
        agyOutcomes: [{ kind: 'ok', reply: 'SRC_OK_RACE' }, { kind: 'turn_error_after_accept', code: 'RATE_LIMIT', message: '429 rate limit' }],
        ccOutcomes: [{ kind: 'ok', reply: 'CC_FAILOVER_OK', delayMs: 40 }, { kind: 'ok', reply: 'CC_QUEUED_FOLLOWUP_OK' }],
        ccOpenBehaviors: [{ kind: 'ok', delayMs: 45 }],
      });
      try {
        new SmartRouteStore(stateDir).upsertRoute({
          id: 'race-route-ok', name: 'Race Route OK',
          sources: [{ engine: 'agy', modelId: 'gemini-2.5-pro' }, { engine: 'claude-code', providerId: 'relay-dm-test', modelId: 'claude-sonnet-4-6' }],
        });
        await daemon.service.coordinator.reloadPartners();
        const conv = await daemon.service.coordinator.createConversation({
          kind: 'dm', title: 'SR Race Healthy', partnerIds: ['alpha'], modelOverride: 'route:race-route-ok', cwd: workspaceRoot,
        });
        await daemon.service.postMessage({ conversationId: conv.id, senderId: 'operator', content: 'RACE_INIT' });
        await waitUntil(() => daemon.service.store.listMessages({ conversationId: conv.id }).some((m) => m.content.includes('SRC_OK_RACE')));

        await daemon.service.postMessage({ conversationId: conv.id, senderId: 'operator', content: 'RACE_TRIGGER_FAILOVER' });
        // Wait until failover has entered openSession (ccCalls.openRequests.length === 1) while still opening
        await waitUntil(() => ccCalls.openRequests.length === 1);
        const concurrentRes = await daemon.service.postMessage({ conversationId: conv.id, senderId: 'operator', content: 'RACE_CONCURRENT_FOLLOWUP' });
        assert.equal(concurrentRes.dispatches[0]?.action, 'queued');

        await waitUntil(() => {
          const msgs = daemon.service.store.listMessages({ conversationId: conv.id });
          return msgs.some((m) => m.content.includes('CC_FAILOVER_OK')) && msgs.some((m) => m.content.includes('CC_QUEUED_FOLLOWUP_OK'));
        });
        assert.equal(ccCalls.openRequests.length, 1);
        assert.equal(ccCalls.sentPrompts.length, 2);
        assert.match(ccCalls.sentPrompts[0] ?? '', /<epoch_handoff\b[^>]*epoch_no="1"/);
        assert.doesNotMatch(ccCalls.sentPrompts[1] ?? '', /<epoch_handoff/);
      } finally {
        await daemon.stop();
      }
    }

    // Subcase 2: slow pre-open reject on fallback engine + concurrent postMessage
    {
      const { workspaceRoot, stateDir, daemon, ccCalls } = setupDmFixture({
        prefix: 'sr-race-reject',
        agyOutcomes: [{ kind: 'ok', reply: 'SRC_OK_RACE2' }, { kind: 'turn_error_after_accept', code: 'RATE_LIMIT', message: '429 rate limit' }],
        ccOutcomes: [{ kind: 'ok', reply: 'CC_CONCURRENT_RECOVERED' }, { kind: 'ok', reply: 'CC_AFTER_WARM' }],
        ccOpenBehaviors: [{ rejectMessage: 'ECONNREFUSED slow failover open reject', delayMs: 45 }, 'ok'],
      });
      try {
        new SmartRouteStore(stateDir).upsertRoute({
          id: 'race-route-reject', name: 'Race Route Reject',
          sources: [{ engine: 'agy', modelId: 'gemini-2.5-pro' }, { engine: 'claude-code', providerId: 'relay-dm-test', modelId: 'claude-sonnet-4-6' }],
        });
        await daemon.service.coordinator.reloadPartners();
        const conv = await daemon.service.coordinator.createConversation({
          kind: 'dm', title: 'SR Race Reject', partnerIds: ['alpha'], modelOverride: 'route:race-route-reject', cwd: workspaceRoot,
        });
        await daemon.service.postMessage({ conversationId: conv.id, senderId: 'operator', content: 'RACE2_INIT' });
        await waitUntil(() => daemon.service.store.listMessages({ conversationId: conv.id }).some((m) => m.content.includes('SRC_OK_RACE2')));

        await daemon.service.postMessage({ conversationId: conv.id, senderId: 'operator', content: 'RACE2_TRIGGER_FAILOVER' });
        await waitUntil(() => ccCalls.openRequests.length === 1);
        const concurrentPost = await daemon.service.postMessage({ conversationId: conv.id, senderId: 'operator', content: 'RACE2_CONCURRENT_RECOVER' });
        assert.equal(concurrentPost.dispatches[0]?.action, 'woken');
        await waitUntil(() => daemon.service.store.listMessages({ conversationId: conv.id }).some((m) => m.content.includes('CC_CONCURRENT_RECOVERED')));

        assert.equal(ccCalls.openRequests.length, 2);
        assert.equal(ccCalls.sentPrompts.length, 1);
        assert.match(ccCalls.sentPrompts[0] ?? '', /<epoch_handoff\b[^>]*epoch_no="1"/);

        await daemon.service.postMessage({ conversationId: conv.id, senderId: 'operator', content: 'RACE2_WARM_NEXT' });
        await waitUntil(() => daemon.service.store.listMessages({ conversationId: conv.id }).some((m) => m.content.includes('CC_AFTER_WARM')));
        assert.doesNotMatch(ccCalls.sentPrompts[1] ?? '', /<epoch_handoff/);
      } finally {
        await daemon.stop();
      }
    }
  });

  it('Concurrent topic thread completion does not consume or invalidate another scope active handoff claim or pending handoff', async () => {
    const { workspaceRoot, daemon, ccCalls } = setupDmFixture({
      prefix: 'dm-thread-claim-iso',
      agyOutcomes: [{ kind: 'ok', reply: 'MAIN_AGY_OK' }],
      ccOutcomes: [{ kind: 'ok', reply: 'MAIN_CC_RECOVERED' }, { kind: 'ok', reply: 'MAIN_CC_WARM' }],
      ccOpenBehaviors: [{ rejectMessage: 'ECONNREFUSED slow cc open', delayMs: 45 }, 'ok'],
    });
    try {
      await daemon.service.coordinator.reloadPartners();
      const conv = await daemon.service.coordinator.createConversation({
        kind: 'dm', title: 'Thread Claim Isolation', partnerIds: ['alpha'],
        harness: 'agy', modelOverride: 'gemini-2.5-pro', cwd: workspaceRoot,
      });
      await daemon.service.postMessage({ conversationId: conv.id, senderId: 'operator', content: 'INIT_MAIN_TURN' });
      await waitUntil(() => daemon.service.store.listMessages({ conversationId: conv.id }).some((m) => m.content.includes('MAIN_AGY_OK')));
      const rootMsg = daemon.service.store.listMessages({ conversationId: conv.id })[0]!;
      const thrA = daemon.service.createThread({ id: 'thr_concurrent', conversationId: conv.id, threadRootId: rootMsg.id, title: 'Concurrent Topic' });

      await daemon.service.coordinator.updateConversationRuntimeConfig(conv.id, {
        harness: 'claude-code', modelOverride: 'claude-sonnet-4-6',
      });

      const pendingPost = daemon.service.postMessage({
        conversationId: conv.id, threadId: null, senderId: 'operator', content: 'MAIN_CLAIM_IN_FLIGHT',
      });
      await waitUntil(() => ccCalls.openRequests.length === 1);

      // While main holds the active handoff claim awaiting openSession, concurrent topic thread completes a turn.
      daemon.service.coordinator.blackboard.recordTurnCompletion({
        conversationId: conv.id, threadId: thrA.id, partnerId: 'alpha', harness: 'agy',
        settled: null, replyText: 'Concurrent thread turn completed', suppressedNoReply: false,
        usage: { inputTokens: 1_500, outputTokens: 100 },
      });

      await assert.rejects(() => pendingPost, /slow cc open/);
      assert.equal(ccCalls.sentPrompts.length, 0);

      // Main retry MUST still deliver Epoch 1 <epoch_handoff> once despite concurrent thread completion bumping contextTokens > 0.
      await daemon.service.postMessage({ conversationId: conv.id, threadId: null, senderId: 'operator', content: 'MAIN_RETRY_AFTER_THREAD_COMPLETE' });
      await waitUntil(() => daemon.service.store.listMessages({ conversationId: conv.id }).some((m) => m.content.includes('MAIN_CC_RECOVERED')));
      assert.equal(ccCalls.sentPrompts.length, 1);
      assert.match(ccCalls.sentPrompts[0] ?? '', /<epoch_handoff\b[^>]*epoch_no="1"/);

      await daemon.service.postMessage({ conversationId: conv.id, threadId: null, senderId: 'operator', content: 'MAIN_WARM_FOLLOWUP' });
      await waitUntil(() => daemon.service.store.listMessages({ conversationId: conv.id }).some((m) => m.content.includes('MAIN_CC_WARM')));
      assert.doesNotMatch(ccCalls.sentPrompts[1] ?? '', /<epoch_handoff/);
    } finally {
      await daemon.stop();
    }
  });

  it('Queue observer throw after enqueue commits handoff claim instead of releasing it (zero duplicate release or handoff)', async () => {
    const { workspaceRoot, daemon, ccCalls } = setupDmFixture({
      prefix: 'dm-observer-throw',
      agyOutcomes: [{ kind: 'ok', reply: 'AGY_OBS_INIT' }],
      ccOutcomes: [
        { kind: 'ok', reply: 'CC_ENQUEUED_WITH_HANDOFF' },
        { kind: 'ok', reply: 'CC_AFTER_OBSERVER_THROW' },
      ],
    });
    try {
      await daemon.service.coordinator.reloadPartners();
      const conv = await daemon.service.coordinator.createConversation({
        kind: 'dm', title: 'Observer Throw Guard', partnerIds: ['alpha'],
        harness: 'agy', modelOverride: 'gemini-2.5-pro', cwd: workspaceRoot,
      });
      await daemon.service.postMessage({ conversationId: conv.id, senderId: 'operator', content: 'INIT_OBS' });
      await waitUntil(() => daemon.service.store.listMessages({ conversationId: conv.id }).some((m) => m.content.includes('AGY_OBS_INIT')));

      await daemon.service.coordinator.updateConversationRuntimeConfig(conv.id, {
        harness: 'claude-code', modelOverride: 'claude-sonnet-4-6',
      });

      const scopeKey = `${conv.id}::main::alpha`;
      const orch = daemon.service.sessionPool.orchestration;
      orch.setQueuePaused(scopeKey, true);

      let throwNextObserver = true;
      orch.setMutationObserver(() => {
        if (throwNextObserver) {
          throwNextObserver = false;
          throw new Error('synthetic observer failure after enqueue');
        }
      });

      await assert.rejects(
        () => daemon.service.postMessage({ conversationId: conv.id, senderId: 'operator', content: 'QUEUED_DURING_OBSERVER_THROW' }),
        /synthetic observer failure after enqueue/,
      );

      // Item WAS enqueued with Epoch 1 <epoch_handoff> before observer threw; unpause & drain it.
      assert.equal(orch.getQueueStatus(scopeKey).items.length, 1);
      orch.setQueuePaused(scopeKey, false);
      assert.equal(daemon.service.sessionPool.drainScopeIfIdle(scopeKey), true);

      await waitUntil(() => daemon.service.store.listMessages({ conversationId: conv.id }).some((m) => m.content.includes('CC_ENQUEUED_WITH_HANDOFF')));
      assert.equal(ccCalls.sentPrompts.length, 1);
      assert.match(ccCalls.sentPrompts[0] ?? '', /<epoch_handoff\b[^>]*epoch_no="1"/);

      // Subsequent turn MUST NOT duplicate Epoch 1 <epoch_handoff> (claim was committed, not released!)
      await daemon.service.postMessage({ conversationId: conv.id, senderId: 'operator', content: 'FOLLOWUP_NO_DUP_HANDOFF' });
      await waitUntil(() => daemon.service.store.listMessages({ conversationId: conv.id }).some((m) => m.content.includes('CC_AFTER_OBSERVER_THROW')));
      assert.equal(ccCalls.sentPrompts.length, 2);
      assert.doesNotMatch(ccCalls.sentPrompts[1] ?? '', /<epoch_handoff/);
    } finally {
      daemon.service.sessionPool.orchestration.setMutationObserver(undefined);
      await daemon.stop();
    }
  });
});
