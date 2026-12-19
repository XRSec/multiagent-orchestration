/**
 * Purpose: Comprehensive unit and integration tests for Track T113 Pillars 1-4 (no ping-pong bumps, Turn-0 hydration, dispatch fallback, rollover notice).
 * Context: Verifies epoch-usage-helper, session-lease-helper, epoch-rollover-helper, blackboard-coordinator, group-wake-service, and dispatch-queue-service.
 * Exports/Usage: Executed via `node --test packages/daemon-server/tests/t113-epoch-rollover-and-hydration.test.ts`.
 * Prerequisites: Node >= 22.18.0 (node:test, node:assert/strict) and @multiagent/daemon-server.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import type { GroupDispatchToolBridge } from '@multiagent/agent-bridge';
import type {
  HarnessAdapter,
  HarnessId,
  HarnessSessionHandle,
  NormalizedTurnEvent,
  OpenPartnerSessionRequest,
  TurnUsageMetrics,
} from '@multiagent/agent-bridge/contracts';
import { CompanionDistillerService, type CompanionSessionRunner } from '../src/blackboard/companion-distiller.ts';
import { EpochStore } from '../src/blackboard/epoch-store.ts';
import { GroupBlackboardStore } from '../src/blackboard/index.ts';
import { DaemonSqliteStore } from '../src/db/sqlite-store.ts';
import { createMbotDaemon } from '../src/index.ts';
import { buildCoordinatorHandoffPacket } from '../src/orchestrator/blackboard-coordinator-helpers.ts';
import { ConversationCoordinator } from '../src/orchestrator/conversation-coordinator.ts';
import { emitEpochRolloverNotice } from '../src/orchestrator/epoch-rollover-helper.ts';
import { resolveTurnEpochUsageAndSync } from '../src/orchestrator/epoch-usage-helper.ts';
import { evaluatePartnerSessionLease, GEMINI_CACHE_HOT_LEASE_IDLE_MS, resolveScopeCwd, toLeaseCheckSessionInfo } from '../src/orchestrator/session-lease-helper.ts';
import { createActiveTurnTracker } from '../src/orchestrator/turn-trajectory.ts';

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

function writePartner(
  partnersRootDir: string,
  partnerId: string,
  opts?: { harness?: HarnessId; delegatesTo?: string[]; mbotControlEnabled?: boolean },
): void {
  const dir = path.join(partnersRootDir, partnerId);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'manifest.json'),
    JSON.stringify({
      id: partnerId,
      name: partnerId,
      description: `Partner ${partnerId}`,
      defaultHarness: opts?.harness ?? 'agy',
      modelTier: 'flash',
      nativeTools: ['read_file'],
      skills: [],
      mcpServers: [],
      ...(opts?.delegatesTo ? { delegatesTo: opts.delegatesTo } : {}),
      ...(opts?.mbotControlEnabled !== undefined ? { mbotControlEnabled: opts.mbotControlEnabled } : {}),
    }),
  );
  fs.writeFileSync(path.join(dir, 'SOUL.md'), `You are ${partnerId}.\n`);
}

interface RecordedSession {
  readonly sessionId: string;
  readonly partnerId: string;
  readonly resumeExternalSessionId?: string;
  readonly prompts: string[];
  completedCount: number;
  finishHold?: (reply?: string) => void;
}

function createScriptedAdapters(options?: {
  nextUsage?: (partnerId: string) => TurnUsageMetrics | undefined;
  holdPartner?: (partnerId: string) => boolean;
}) {
  const sessions: RecordedSession[] = [];
  let seq = 0;
  const makeAdapter = (harness: HarnessId): HarnessAdapter => ({
    id: harness,
    async openSession(request: OpenPartnerSessionRequest): Promise<HarnessSessionHandle> {
      seq += 1;
      const sessionId = `sess_${harness}_${seq}`;
      const partnerId = request.artifact.partnerId;
      const rec: RecordedSession = {
        sessionId,
        partnerId,
        resumeExternalSessionId: request.resumeExternalSessionId,
        prompts: [],
        completedCount: 0,
      };
      sessions.push(rec);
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
        externalSessionId: request.resumeExternalSessionId ?? `ext_${sessionId}`,
        partnerId,
        harness,
        snapshot: request.artifact.snapshot,
        getState: () => ({
          sessionId, partnerId, harness, cwd: request.cwd, state, latestSeq: evSeq,
          runtimeEpochSha256: request.artifact.snapshot.runtimeEpochSha256,
          driftDetected: false, updatedAt: new Date().toISOString(),
        }),
        async sendPrompt({ turnId, text }) {
          const tid = turnId ?? `turn_${++turnSeq}`;
          rec.prompts.push(text);
          state = 'running';
          const complete = (replyText = `Completed ${tid} for ${partnerId}.`) => {
            if (state === 'closed') return;
            const ts = new Date().toISOString();
            emit({ kind: 'turn_started', sessionId, turnId: tid, partnerId, timestamp: ts, promptText: text });
            emit({ kind: 'text_delta', sessionId, turnId: tid, partnerId, timestamp: ts, delta: replyText });
            state = 'idle';
            const usage = options?.nextUsage?.(partnerId);
            emit({ kind: 'turn_completed', sessionId, turnId: tid, partnerId, timestamp: ts, stopReason: 'end_turn', ...(usage ? { usage } : {}) });
            rec.completedCount += 1;
          };
          if (options?.holdPartner?.(partnerId)) {
            rec.finishHold = complete;
          } else {
            queueMicrotask(() => complete());
          }
          return { turnId: tid };
        },
        async steer() { return { outcome: 'injected' }; },
        async respondPermission() {},
        async updateSessionConfig() {},
        async abort() { state = 'idle'; },
        async close() { state = 'closed'; listeners.clear(); },
        subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
      };
    },
  });
  return { sessions, adapters: { agy: makeAdapter('agy'), 'claude-code': makeAdapter('claude-code') } };
}

async function waitUntil(pred: () => boolean, label: string, timeoutMs = 4_000): Promise<void> {
  const start = Date.now();
  while (!pred()) {
    if (Date.now() - start > timeoutMs) throw new Error(`Timed out waiting for: ${label}`);
    await new Promise((r) => setTimeout(r, 15));
  }
}

describe('Track T113 Pillar 1: Zero Ping-Pong Group Epoch Bumps & Lease Stability', () => {
  it('isolates externalSessionId drift and 400K rollover to that single partner while keeping sibling partners on reuse_hot_lease + delta', async () => {
    const root = mkTempDir('mbot-t113-p1-');
    const partnersRootDir = path.join(root, 'partners');
    const stateDir = path.join(root, '.mbot');
    writePartner(partnersRootDir, 'lead-dev');
    writePartner(partnersRootDir, 'backend');

    const store = new DaemonSqliteStore(path.join(stateDir, 'daemon.db'));
    cleanups.push(() => store.close());
    const bb = new GroupBlackboardStore(store.db, { mbotDir: stateDir });
    const usageByPartner = new Map<string, TurnUsageMetrics>([
      ['lead-dev', { inputTokens: 40_000, cacheReadInputTokens: 0, outputTokens: 200 }],
      ['backend', { inputTokens: 35_000, cacheReadInputTokens: 0, outputTokens: 200 }],
    ]);
    const rig = createScriptedAdapters({ nextUsage: (p) => usageByPartner.get(p) });
    const coordinator = new ConversationCoordinator({
      store,
      workspaceRoot: root,
      poolConfig: { workspaceRoot: root, stateDir, partnersRootDir, adapters: rig.adapters, blackboardStore: bb },
    });
    cleanups.push(() => coordinator.close({ killSessions: true }));

    const conv = await coordinator.createConversation({
      id: 'conv_t113_p1', kind: 'group', title: 'T113 P1', cwd: root,
      members: [
        { partnerId: 'lead-dev', role: 'lead' },
        { partnerId: 'backend', role: 'specialist' },
      ],
    });
    bb.setConversationDistillMode(conv.id, 'off');

    await coordinator.postMessage({ conversationId: conv.id, content: '@lead-dev start lead' });
    await waitUntil(() => rig.sessions.filter((s) => s.partnerId === 'lead-dev' && s.completedCount === 1).length === 1, 'lead turn 1');
    await coordinator.postMessage({ conversationId: conv.id, content: '@backend start backend' });
    await waitUntil(() => rig.sessions.filter((s) => s.partnerId === 'backend' && s.completedCount === 1).length === 1, 'backend turn 1');
    await coordinator.blackboard.awaitPendingRollovers(conv.id);

    assert.equal(bb.getGroupLeaseEpoch(conv.id), 0);

    // 1. Simulate externalSessionId drift on lead-dev only
    store.upsertPartnerScopeSession({
      scopeKey: `${conv.id}::main::lead-dev`,
      conversationId: conv.id,
      threadId: null,
      partnerId: 'lead-dev',
      harness: 'agy',
      daemonSessionId: 'd_drift',
      externalSessionId: 'ext_drifted_lead',
      runtimeEpochSha256: 'sha-1',
      updatedAt: new Date().toISOString(),
    });
    const driftRes = resolveTurnEpochUsageAndSync({
      epochStore: coordinator.blackboard.epochStore,
      blackboard: bb,
      store,
      conversationId: conv.id,
      partnerId: 'lead-dev',
      harness: 'agy',
      settled: createActiveTurnTracker({ turnId: 't_drift' }),
      replyText: 'Drifted turn reply',
      explicitUsage: { inputTokens: 12_000, outputTokens: 100 },
      getLatestEntrySeq: () => bb.listEntries(conv.id, { limit: 1, order: 'desc' })[0]?.entrySeq ?? 0,
      buildHandoffPacket: (epochNo) => buildCoordinatorHandoffPacket({ blackboard: bb, conversationId: conv.id, epochNo }),
    });
    assert.equal(driftRes.rotatedOnExternalSessionChange, true);
    assert.equal(bb.getGroupLeaseEpoch(conv.id), 0, 'Single-partner drift must NOT bump groupLeaseEpoch');

    // Sibling backend remains warm on reuse_hot_lease + delta
    const backendCached = coordinator.sessionPool.listConversationSessions(conv.id).find((s) => s.partnerId === 'backend')!;
    const backendLeaseAfterDrift = evaluatePartnerSessionLease({
      blackboardStore: bb,
      conversationId: conv.id,
      partnerId: 'backend',
      cached: toLeaseCheckSessionInfo(backendCached),
      persisted: store.getPartnerScopeSession(conv.id, null, 'backend'),
      currentRuntimeEpochSha256: backendCached.handle.snapshot.runtimeEpochSha256,
      harness: 'agy',
      effectiveCwd: resolveScopeCwd(conv.cwd),
      permissionPolicy: backendCached.permissionPolicy,
      modelOverride: backendCached.modelOverride,
    });
    assert.equal(backendLeaseAfterDrift.action, 'reuse_hot_lease');

    // 2. lead-dev crosses 400K -> rolls over lead-dev ONLY, keeps groupLeaseEpoch at 0
    usageByPartner.set('lead-dev', { inputTokens: 405_000, cacheReadInputTokens: 0, outputTokens: 250 });
    await coordinator.postMessage({ conversationId: conv.id, content: '@lead-dev heavy context' });
    await waitUntil(() => rig.sessions.find((s) => s.partnerId === 'lead-dev')?.completedCount === 2, 'lead turn 165k');
    await coordinator.blackboard.awaitPendingRollovers(conv.id);

    assert.equal(bb.getGroupLeaseEpoch(conv.id), 0, 'Single-partner 400K rollover must NOT bump groupLeaseEpoch');
    const leadEpochs = coordinator.blackboard.epochStore.listEpochs(conv.id, 'lead-dev');
    assert.equal(leadEpochs[leadEpochs.length - 1]!.contextTokens, 0);
    assert.equal(bb.getCursor(conv.id, 'lead-dev')?.estimatedTokens, 0);

    // Sibling backend STILL runs Turn 2 on same hot session in delta mode
    await coordinator.postMessage({ conversationId: conv.id, content: '@backend stay warm' });
    await waitUntil(() => rig.sessions.find((s) => s.partnerId === 'backend')?.completedCount === 2, 'backend turn 2');
    const backendSessions = rig.sessions.filter((s) => s.partnerId === 'backend');
    assert.equal(backendSessions.length, 1, 'Sibling partner must reuse hot session without ping-pong rotation');
    assert.match(backendSessions[0]!.prompts[1]!, /<group_blackboard mode="delta"/);
  });

  it('guards against duplicate rollover when activeEpoch.contextTokens === 0 and never inflates nextLeaseEpoch beyond groupEpoch', () => {
    const root = mkTempDir('mbot-t113-lease-');
    const store = new DaemonSqliteStore(path.join(root, 'daemon.sqlite'));
    cleanups.push(() => store.close());
    const bb = new GroupBlackboardStore(store.db, { mbotDir: path.join(root, '.mbot') });
    const now = new Date().toISOString();
    store.createConversation({
      id: 'conv_lease_guard', kind: 'group', title: 'Lease Guard', replyMode: 'all', cwd: root, keepAlive: false, createdAt: now, updatedAt: now,
      members: [
        { conversationId: 'conv_lease_guard', partnerId: 'a', harness: 'agy', role: 'lead', position: 0, lastSeenSeq: 0 },
        { conversationId: 'conv_lease_guard', partnerId: 'b', harness: 'agy', role: 'specialist', position: 1, lastSeenSeq: 0 },
      ],
    });

    const epochStore = new EpochStore(bb.db);
    const e0 = epochStore.ensureActiveEpoch('conv_lease_guard', 'a', 0, 'agy');
    epochStore.updateEpochTokens(e0.id, 170_000, 'ext_0', undefined, 'agy');
    epochStore.rotateEpoch({ conversationId: 'conv_lease_guard', partnerId: 'a', endEntrySeq: 1 });
    bb.upsertCursor({ conversationId: 'conv_lease_guard', partnerId: 'a', leaseEpoch: 0, estimatedTokens: 170_000, lastTurnAtMs: 1_765_000_000_000 });

    const cached = { harness: 'agy' as const, cwd: root, state: 'idle', runtimeEpochSha256: 'sha-1' };
    const freshEpochDecision = evaluatePartnerSessionLease({
      blackboardStore: bb, conversationId: 'conv_lease_guard', partnerId: 'a', cached,
      currentRuntimeEpochSha256: 'sha-1', harness: 'agy', effectiveCwd: root,
      isMultiMemberGroup: true, nowMs: 1_765_000_060_000,
    });
    assert.equal(freshEpochDecision.action, 'reuse_hot_lease');

    const eB = epochStore.ensureActiveEpoch('conv_lease_guard', 'b', 0, 'agy');
    epochStore.updateEpochTokens(eB.id, 405_000, 'ext_b', undefined, 'agy');
    bb.upsertCursor({ conversationId: 'conv_lease_guard', partnerId: 'b', leaseEpoch: 0, estimatedTokens: 405_000, lastTurnAtMs: 1_765_000_000_000 });
    const supersede = evaluatePartnerSessionLease({
      blackboardStore: bb, conversationId: 'conv_lease_guard', partnerId: 'b', cached,
      currentRuntimeEpochSha256: 'sha-1', harness: 'agy', effectiveCwd: root,
      isMultiMemberGroup: true, nowMs: 1_765_000_060_000,
    });
    assert.equal(supersede.action, 'rotate_lease');
    if (supersede.action === 'rotate_lease') {
      assert.equal(supersede.reason, 'token_watermark');
      assert.equal(supersede.nextLeaseEpoch, 0);
    }
  });
});

describe('Track T113 Pillar 2 & 4: Turn-0 <epoch_handoff> Hydration, Idle Expiry & Rollover Notice Hygiene', () => {
  it('keeps warm turns in delta mode, hydrates Epoch 1 Turn 0 once with fresh session + notice, and excludes notice from distiller/L3', async () => {
    const root = mkTempDir('mbot-t113-p2-');
    const partnersRootDir = path.join(root, 'partners');
    const stateDir = path.join(root, '.mbot');
    writePartner(partnersRootDir, 'lead-dev');
    writePartner(partnersRootDir, 'backend');

    const store = new DaemonSqliteStore(path.join(stateDir, 'daemon.db'));
    cleanups.push(() => store.close());
    const bb = new GroupBlackboardStore(store.db, { mbotDir: stateDir });
    const distillerPrompts: string[] = [];
    const companionRunner: CompanionSessionRunner = {
      async runTurn(input) {
        distillerPrompts.push(input.prompt);
        return {
          companionSessionId: input.companionSessionId ?? 'comp_t113',
          outputText: JSON.stringify({ fact: 'Distilled turn step', inferredIntent: 'verify t113', anchors: ['t113'], brief: '' }),
          estimatedTokens: 200,
        };
      },
    };
    const companion = new CompanionDistillerService({ runner: companionRunner, preTurnTimeoutMs: 500 });
    let nextLeadTokens = 50_000;
    const rig = createScriptedAdapters({
      nextUsage: (p) => (p === 'lead-dev' ? { inputTokens: nextLeadTokens, outputTokens: 200 } : { inputTokens: 10_000, outputTokens: 100 }),
    });
    const coordinator = new ConversationCoordinator({
      store,
      workspaceRoot: root,
      companionDistiller: companion,
      poolConfig: { workspaceRoot: root, stateDir, partnersRootDir, adapters: rig.adapters, blackboardStore: bb },
    });
    cleanups.push(() => coordinator.close({ killSessions: true }));

    const conv = await coordinator.createConversation({
      id: 'conv_t113_p2', kind: 'group', title: 'T113 P2', cwd: root,
      members: [
        { partnerId: 'lead-dev', role: 'lead' },
        { partnerId: 'backend', role: 'specialist' },
      ],
    });
    bb.applyDigestPatches(conv.id, [{ op: 'ADD', scopeType: 'group', prefix: 'G', content: 'Frozen API contract v1' }]);

    // Warm Turn 1 + Turn 2 under 400K -> stays on same session + Turn 2 uses delta
    await coordinator.postMessage({ conversationId: conv.id, content: '@lead-dev warm turn 1' });
    await waitUntil(() => rig.sessions.find((s) => s.partnerId === 'lead-dev')?.completedCount === 1, 'warm turn 1');
    await coordinator.blackboard.awaitPendingRollovers(conv.id);

    await coordinator.postMessage({ conversationId: conv.id, content: '@lead-dev warm turn 2' });
    await waitUntil(() => rig.sessions.find((s) => s.partnerId === 'lead-dev')?.completedCount === 2, 'warm turn 2');
    await coordinator.blackboard.awaitPendingRollovers(conv.id);
    assert.equal(rig.sessions.filter((s) => s.partnerId === 'lead-dev').length, 1);
    assert.match(rig.sessions[0]!.prompts[1]!, /<group_blackboard mode="delta"/);

    // Turn 3 hits 405K -> rolls over to Epoch 1 and emits 1 token_watermark system notice
    nextLeadTokens = 405_000;
    await coordinator.postMessage({ conversationId: conv.id, content: '@lead-dev cross 165k' });
    await waitUntil(() => rig.sessions.find((s) => s.partnerId === 'lead-dev')?.completedCount === 3, 'turn 165k');
    await coordinator.blackboard.awaitPendingRollovers(conv.id);

    const noticesAfter165k = store.listMessages({ conversationId: conv.id })
      .filter((m) => m.senderKind === 'system' && m.meta?.kind === 'epoch_rollover');
    assert.equal(noticesAfter165k.length, 1);
    const notice = noticesAfter165k[0]!;
    assert.equal(notice.senderId, 'mbot-blackboard');
    assert.equal(notice.clientMsgId, `epoch-rollover:${conv.id}:lead-dev:1`);
    assert.equal(notice.content, '上下文已达 405K · 已为 @lead-dev 自动开启新会话（Epoch #1）并载入黑板记忆');
    assert.deepEqual(notice.meta, {
      kind: 'epoch_rollover',
      partnerId: 'lead-dev',
      epochNo: 1,
      reason: 'token_watermark',
      previousTokens: 405_000,
      handoffLoaded: true,
    });

    // Verify SQLite-level deduplication when re-emitting with a fresh in-memory Set
    const dedupInserted = emitEpochRolloverNotice({
      appendChatMessage: (i) => coordinator.appendChatMessage(i),
      notifiedKeys: new Set<string>(),
      conversationId: conv.id,
      partnerId: 'lead-dev',
      epochNo: 1,
      reason: 'token_watermark',
      previousTokens: 405_000,
    });
    assert.equal(dedupInserted, false);
    assert.equal(
      store.listMessages({ conversationId: conv.id }).filter((m) => m.meta?.kind === 'epoch_rollover').length,
      1,
    );

    // Epoch 1 Turn 0 -> fresh engine session (resumeExternalSessionId === undefined) + <epoch_handoff> + handoff_carried (zero snapshot dup)
    nextLeadTokens = 6_000;
    await coordinator.postMessage({ conversationId: conv.id, content: '@lead-dev epoch 1 turn 0' });
    await waitUntil(() => rig.sessions.filter((s) => s.partnerId === 'lead-dev').length === 2, 'epoch 1 session opened');
    const epoch1Session = rig.sessions.filter((s) => s.partnerId === 'lead-dev')[1]!;
    await waitUntil(() => epoch1Session.completedCount === 1, 'epoch 1 turn 0 completed');
    await coordinator.blackboard.awaitPendingRollovers(conv.id);

    assert.equal(epoch1Session.resumeExternalSessionId, undefined);
    const e1t0 = epoch1Session.prompts[0]!;
    assert.ok(e1t0.includes('<group_blackboard mode="handoff_carried"'));
    assert.equal(e1t0.includes('<group_blackboard mode="snapshot"'), false);
    assert.ok(e1t0.includes('<epoch_handoff version="1" epoch_no="1"'));
    assert.ok(e1t0.includes('Frozen API contract v1'));

    // Epoch 1 Turn 1 -> reuses Epoch 1 session + delta mode, no repeated <epoch_handoff>
    await coordinator.postMessage({ conversationId: conv.id, content: '@lead-dev epoch 1 turn 1' });
    await waitUntil(() => epoch1Session.completedCount === 2, 'epoch 1 turn 1 completed');
    await coordinator.blackboard.awaitPendingRollovers(conv.id);
    assert.match(epoch1Session.prompts[1]!, /<group_blackboard mode="delta"/);
    assert.equal(epoch1Session.prompts[1]!.includes('<epoch_handoff'), false);

    // System rollover notice must NEVER leak into group_blackboard_entries, distiller prompts, or L3 handoff turns
    const entries = bb.listEntries(conv.id, { archived: false });
    assert.equal(entries.some((e) => e.actorId === 'mbot-blackboard' || e.summary.includes('上下文已达')), false);
    assert.equal(distillerPrompts.some((p) => p.includes('上下文已达 405K')), false);
    const l3Packet = buildCoordinatorHandoffPacket({ blackboard: bb, conversationId: conv.id, epochNo: 2 });
    assert.equal(l3Packet.l3TailVerbatimTurns.some((t) => t.actor === 'mbot-blackboard' || t.content.includes('上下文已达')), false);
  });

  it('handles pre-turn idle_expired rollover in multi-member groups and hydrates GroupWakeService catch-up on rotated epochs', async () => {
    const root = mkTempDir('mbot-t113-idle-');
    const partnersRootDir = path.join(root, 'partners');
    const stateDir = path.join(root, '.mbot');
    writePartner(partnersRootDir, 'lead-dev');
    writePartner(partnersRootDir, 'backend');

    const store = new DaemonSqliteStore(path.join(stateDir, 'daemon.db'));
    cleanups.push(() => store.close());
    const bb = new GroupBlackboardStore(store.db, { mbotDir: stateDir });
    let holdLead = false;
    const leadIdleUsages: TurnUsageMetrics[] = [
      { inputTokens: 40_000, outputTokens: 150 },
      { inputTokens: 405_000, outputTokens: 150 },
      { inputTokens: 8_000, outputTokens: 100 },
    ];
    const rig = createScriptedAdapters({
      nextUsage: () => leadIdleUsages.shift() ?? { inputTokens: 8_000, outputTokens: 100 },
      holdPartner: (p) => p === 'lead-dev' && holdLead,
    });
    const coordinator = new ConversationCoordinator({
      store,
      workspaceRoot: root,
      poolConfig: { workspaceRoot: root, stateDir, partnersRootDir, adapters: rig.adapters, blackboardStore: bb },
    });
    cleanups.push(() => coordinator.close({ killSessions: true }));

    const conv = await coordinator.createConversation({
      id: 'conv_t113_idle', kind: 'group', title: 'T113 Idle', cwd: root,
      members: [
        { partnerId: 'lead-dev', role: 'lead' },
        { partnerId: 'backend', role: 'specialist' },
      ],
    });

    // Run Turn 1 so lead-dev has contextTokens = 40K and a persisted externalSessionId
    await coordinator.postMessage({ conversationId: conv.id, content: '@lead-dev initial idle setup' });
    await waitUntil(() => rig.sessions.find((s) => s.partnerId === 'lead-dev')?.completedCount === 1, 'initial turn');

    // Simulate > 1h idle via assembleOutboundPromptWithMeta(nowMs)
    const cursor = bb.getCursor(conv.id, 'lead-dev')!;
    const assembledIdle = coordinator.blackboard.assembleOutboundPromptWithMeta({
      conversationId: conv.id,
      partnerId: 'lead-dev',
      harness: 'agy',
      userText: 'Back after 2 hours',
      nowMs: cursor.lastTurnAtMs + GEMINI_CACHE_HOT_LEASE_IDLE_MS + 60_000,
    });
    assert.equal(assembledIdle.forceFresh, true);
    assert.equal(assembledIdle.handoffInjected, true);
    assert.equal(assembledIdle.mode, 'snapshot');
    assert.ok(assembledIdle.prompt.includes('<epoch_handoff version="1" epoch_no="1"'));
    assert.ok(assembledIdle.prompt.includes('<group_blackboard mode="handoff_carried"'));
    assert.equal(bb.getGroupLeaseEpoch(conv.id), 0);

    const idleNotices = store.listMessages({ conversationId: conv.id }).filter((m) => m.meta?.kind === 'epoch_rollover');
    assert.equal(idleNotices.length, 1);
    assert.equal(idleNotices[0]!.content, '缓存空闲超时 · 已为 @lead-dev 自动开启新会话（Epoch #1）并载入黑板记忆');
    assert.equal(idleNotices[0]!.meta?.reason, 'idle_expired');
    assert.equal(idleNotices[0]!.meta?.previousTokens, 40_000);

    // Next warm turn on Epoch 1 (after contextTokens > 0) returns delta + forceFresh=false
    const e1 = coordinator.blackboard.epochStore.getActiveEpoch(conv.id, 'lead-dev')!;
    coordinator.blackboard.epochStore.updateEpochTokens(e1.id, 12_000, 'ext_sess_agy_1', undefined, 'agy');
    const warmNext = coordinator.blackboard.assembleOutboundPromptWithMeta({
      conversationId: conv.id,
      partnerId: 'lead-dev',
      harness: 'agy',
      userText: 'Warm follow-up',
      nowMs: Date.now() + 5_000,
    });
    assert.equal(warmNext.forceFresh, false);
    assert.equal(warmNext.handoffInjected, false);
    assert.equal(warmNext.mode, 'delta');

    // Coalesced GroupWakeService drain after 405K rollover delivers <epoch_handoff> + opens fresh session
    holdLead = true;
    await coordinator.postMessage({ conversationId: conv.id, content: '@lead-dev hold me' });
    await waitUntil(() => rig.sessions.some((s) => s.partnerId === 'lead-dev' && Boolean(s.finishHold)), 'lead held');
    const heldSession = rig.sessions.find((s) => s.partnerId === 'lead-dev' && Boolean(s.finishHold))!;
    // While busy, send a second message that coalesces into GroupWakeService
    const coalescedRes = await coordinator.postMessage({ conversationId: conv.id, content: '@lead-dev wake catchup' });
    assert.equal(coalescedRes.dispatches.find((d) => d.partnerId === 'lead-dev')?.action, 'queued');
    assert.equal(coordinator.groupWakeService.listGroupWakes(conv.id).length, 1);
    holdLead = false;
    heldSession.finishHold!('Held turn hit 405K');
    await waitUntil(() => rig.sessions.filter((s) => s.partnerId === 'lead-dev').length >= 2, 'wake opened fresh session');
    const wakeSession = rig.sessions.filter((s) => s.partnerId === 'lead-dev').pop()!;
    await waitUntil(() => wakeSession.completedCount >= 1, 'wake turn completed');
    assert.equal(wakeSession.resumeExternalSessionId, undefined);
    assert.ok(wakeSession.prompts[0]!.includes('<epoch_handoff version="1" epoch_no="2"'));
  });
});

describe('Track T113 Pillar 3: DispatchQueueService Blackboard Fallback for Partner Jobs & Wave Wakes', () => {
  it('injects blackboard delta when warm and <epoch_handoff> + forceFresh when rotated across #launchPartnerJob and #wakeLead', async () => {
    const root = mkTempDir('mbot-t113-p3-');
    const partnersRootDir = path.join(root, 'partners');
    const stateDir = path.join(root, '.mbot');
    writePartner(partnersRootDir, 'lead-orch', { harness: 'agy', delegatesTo: ['lead-code'], mbotControlEnabled: true });
    writePartner(partnersRootDir, 'backend', { harness: 'agy' });

    const rig = createScriptedAdapters({
      nextUsage: () => ({ inputTokens: 20_000, outputTokens: 150 }),
      holdPartner: (p) => p === 'backend',
    });
    const daemon = createMbotDaemon({
      dbPath: path.join(root, 'daemon.sqlite'),
      partnersRootDir,
      workspaceRoot: root,
      stateDir,
      seedOptionalBundled: false,
      adapters: rig.adapters,
      brokerMode: 'in-process',
      keepDaemonAlive: false,
      autoStartScheduler: false,
      webUiDistDir: false,
    });
    await daemon.start();
    cleanups.push(() => daemon.stop({ killSessions: true }));

    const service = daemon.service;
    const conv = await service.createConversation({
      kind: 'group',
      title: 'T113 Dispatch Fallback',
      cwd: root,
      distillMode: 'off',
      members: [
        { partnerId: 'lead-orch', harness: 'agy', role: 'lead' },
        { partnerId: 'backend', harness: 'agy', role: 'specialist' },
      ],
    });
    service.blackboardStore.applyDigestPatches(conv.id, [{ op: 'ADD', scopeType: 'group', prefix: 'G', content: 'Strict TypeScript ESM' }]);

    // Warm both lead-orch and backend first
    await service.postMessage({ conversationId: conv.id, content: '@lead-orch init lead' });
    await waitUntil(() => rig.sessions.find((s) => s.partnerId === 'lead-orch')?.completedCount === 1, 'lead warm');
    await service.postMessage({ conversationId: conv.id, content: '@backend init backend' });
    await waitUntil(() => Boolean(rig.sessions.find((s) => s.partnerId === 'backend')?.finishHold), 'backend warm held');
    rig.sessions.find((s) => s.partnerId === 'backend')!.finishHold!('backend warm ready');
    await waitUntil(() => rig.sessions.find((s) => s.partnerId === 'backend')?.completedCount === 1, 'backend warm done');

    const leadBridge: GroupDispatchToolBridge = service.dispatchQueueService.createToolBridge({
      conversationId: conv.id, threadId: null, partnerId: 'lead-orch',
    });
    const backendBridge: GroupDispatchToolBridge = service.dispatchQueueService.createToolBridge({
      conversationId: conv.id, threadId: null, partnerId: 'backend',
    });

    // 1. Warm partner dispatch -> #launchPartnerJob attaches <group_blackboard mode="delta"
    const warmJob = await leadBridge.dispatchJob({
      target: 'backend',
      mode: 'write',
      writePaths: ['src/api'],
      title: 'Warm backend job',
      brief: 'Implement endpoint A',
    });
    assert.equal(warmJob.status, 'running');
    await waitUntil(
      () => rig.sessions.some((s) => s.partnerId === 'backend' && s.prompts.some((p) => p.includes('Implement endpoint A'))),
      'warm backend job prompt delivered',
    );
    const backendWarmSess = rig.sessions.filter((s) => s.partnerId === 'backend').pop()!;
    const warmJobPrompt = backendWarmSess.prompts.find((p) => p.includes('Implement endpoint A'))!;
    assert.match(warmJobPrompt, /<dispatch_job /);
    assert.match(warmJobPrompt, /<group_blackboard mode="delta"/);
    assert.ok(backendWarmSess.resumeExternalSessionId, 'Warm dispatch must resume persisted session if reopened for dispatch cwd');

    // Warm lead wake -> #wakeLead attaches <group_blackboard mode="delta"
    await backendBridge.replyLead({ jobId: String(warmJob.jobId), summary: 'Warm job done', status: 'completed' });
    const leadWarmSess = rig.sessions.find((s) => s.partnerId === 'lead-orch')!;
    await waitUntil(() => leadWarmSess.prompts.some((p) => p.includes('<partner_reply_to_lead')), 'warm lead wake delivered');
    const warmWakePrompt = leadWarmSess.prompts.find((p) => p.includes('<partner_reply_to_lead'))!;
    assert.match(warmWakePrompt, /<group_blackboard mode="delta"/);
    backendWarmSess.finishHold!('Done warm');
    await waitUntil(() => service.getConversationDispatchJobs(conv.id).jobs[0]?.status === 'completed', 'warm job settled');

    // Second warm dispatch on same dispatch cwd reuses the exact same backend session
    const backendCountBeforeWarm2 = rig.sessions.filter((s) => s.partnerId === 'backend').length;
    const warmJob2 = await leadBridge.dispatchJob({
      target: 'backend',
      mode: 'write',
      writePaths: ['src/api2'],
      title: 'Warm backend job 2',
      brief: 'Implement endpoint B',
    });
    assert.equal(warmJob2.status, 'running');
    await waitUntil(() => backendWarmSess.prompts.some((p) => p.includes('Implement endpoint B')), 'warm job 2 delivered');
    assert.equal(rig.sessions.filter((s) => s.partnerId === 'backend').length, backendCountBeforeWarm2);
    backendWarmSess.finishHold!('Done warm 2');
    await waitUntil(() => service.getConversationDispatchJobs(conv.id).jobs.every((j) => j.status === 'completed'), 'warm job 2 settled');
    await waitUntil(() => leadWarmSess.completedCount >= 3 && !service.dispatchQueueService.hasPendingWake(conv.id), 'warm job 2 wake settled');

    // 2. Rotate BOTH backend and lead-orch to Epoch 1 (simulating post-rollover cold Epoch 1 Turn 0)
    const bbCoord = service.coordinator.blackboard;
    const latestSeq = service.blackboardStore.listEntries(conv.id, { limit: 1, order: 'desc' })[0]?.entrySeq ?? 0;
    for (const pid of ['backend', 'lead-orch'] as const) {
      const cur = bbCoord.epochStore.getActiveEpoch(conv.id, pid)!;
      const packet = buildCoordinatorHandoffPacket({ blackboard: service.blackboardStore, conversationId: conv.id, epochNo: cur.epochNo + 1 });
      bbCoord.epochStore.rotateEpoch({ conversationId: conv.id, partnerId: pid, endEntrySeq: latestSeq, handoffPacketJson: JSON.stringify(packet) });
      service.blackboardStore.upsertCursor({ conversationId: conv.id, partnerId: pid, leaseEpoch: 0, estimatedTokens: 0 });
    }

    // Dispatch cold rotated partner job -> #launchPartnerJob injects <epoch_handoff> + forceFresh opens fresh session
    const backendCountBeforeCold = rig.sessions.filter((s) => s.partnerId === 'backend').length;
    const coldJob = await leadBridge.dispatchJob({
      target: 'backend',
      mode: 'write',
      writePaths: ['src/worker'],
      title: 'Cold rotated backend job',
      brief: 'Implement worker B',
    });
    assert.equal(coldJob.status, 'running');
    await waitUntil(() => rig.sessions.filter((s) => s.partnerId === 'backend').length === backendCountBeforeCold + 1, 'cold backend opened fresh session');
    const backendFreshSess = rig.sessions.filter((s) => s.partnerId === 'backend').pop()!;
    assert.equal(backendFreshSess.resumeExternalSessionId, undefined);
    const coldJobPrompt = backendFreshSess.prompts[0]!;
    assert.match(coldJobPrompt, /<dispatch_job /);
    assert.match(coldJobPrompt, /<epoch_handoff version="1" epoch_no="1"/);
    assert.match(coldJobPrompt, /Strict TypeScript ESM/);

    // Complete cold job WITHOUT replyLead -> #wakeLead fires <dispatch_job_settled> to rotated lead-orch with <epoch_handoff> + forceFresh
    backendFreshSess.finishHold!('Worker B finished');
    await waitUntil(() => rig.sessions.filter((s) => s.partnerId === 'lead-orch').length === 2, 'cold lead opened fresh session on wake');
    const leadFreshSess = rig.sessions.filter((s) => s.partnerId === 'lead-orch').pop()!;
    assert.equal(leadFreshSess.resumeExternalSessionId, undefined);
    const coldWakePrompt = leadFreshSess.prompts[0]!;
    assert.match(coldWakePrompt, /<dispatch_job_settled /);
    assert.match(coldWakePrompt, /<epoch_handoff version="1" epoch_no="1"/);
    assert.match(coldWakePrompt, /Strict TypeScript ESM/);
  });
});
