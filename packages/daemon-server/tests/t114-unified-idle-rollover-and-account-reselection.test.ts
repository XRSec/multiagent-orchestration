/**
 * Purpose: Tests for Track T114 Pillars 1 & 2 (unified auto-distill 1h idle rollover & fresh-session account/route reselection).
 * Context: Verifies epoch-rollover-helper, session-lease-helper, scope-session-reselection, and scope-session-lifecycle.
 * Exports/Usage: Executed via `node --test packages/daemon-server/tests/t114-unified-idle-rollover-and-account-reselection.test.ts`.
 * Prerequisites: Node >= 22.18.0 (node:test, node:assert/strict) and @multiagent/daemon-server.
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
  TurnUsageMetrics,
} from '@multiagent/agent-bridge/contracts';
import {
  createMbotDaemon,
  DaemonSqliteStore,
  EngineService,
  PartnerSessionPool,
  type StoredAntigravityToken,
} from '../src/index.ts';
import { GroupBlackboardStore } from '../src/blackboard/index.ts';
import { ConversationCoordinator } from '../src/orchestrator/conversation-coordinator.ts';
import { emitEpochRolloverNotice } from '../src/orchestrator/epoch-rollover-helper.ts';
import { repositionMessageAfterRow } from '../src/db/queued-message-reanchor.ts';
import {
  evaluatePartnerSessionLease,
  GEMINI_CACHE_HOT_LEASE_IDLE_MS,
  resolveScopeCwd,
  toLeaseCheckSessionInfo,
} from '../src/orchestrator/session-lease-helper.ts';

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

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

function makeToken(refreshToken: string, email: string): StoredAntigravityToken {
  return {
    auth_method: 'consumer',
    id_token_email: email,
    token: { access_token: '', token_type: 'Bearer', refresh_token: refreshToken, expiry: '1970-01-01T00:00:00Z' },
  };
}

function writePartner(partnersRootDir: string, partnerId: string, defaultModel = 'gemini-4-neon'): void {
  const dir = path.join(partnersRootDir, partnerId);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'manifest.json'),
    JSON.stringify({
      id: partnerId,
      name: partnerId,
      description: `Partner ${partnerId}`,
      defaultHarness: 'agy',
      modelTier: 'pro',
      defaultModel,
      nativeTools: ['read_file'],
      skills: [],
      mcpServers: [],
    }),
    'utf8',
  );
  fs.writeFileSync(path.join(dir, 'SOUL.md'), `You are ${partnerId}.\n`, 'utf8');
}

interface RecordedSession {
  readonly sessionId: string;
  readonly partnerId: string;
  readonly resumeExternalSessionId?: string;
  readonly request: OpenPartnerSessionRequest;
  readonly prompts: string[];
  completedCount: number;
}

function createScriptedAgyAdapters(nextUsage?: () => TurnUsageMetrics | undefined) {
  const sessions: RecordedSession[] = [];
  let seq = 0;
  const makeAdapter = (harness: HarnessId): HarnessAdapter => ({
    id: harness,
    async openSession(request: OpenPartnerSessionRequest): Promise<HarnessSessionHandle> {
      seq += 1;
      const sessionId = `t114_sess_${harness}_${seq}`;
      const partnerId = request.artifact.partnerId;
      const rec: RecordedSession = {
        sessionId,
        partnerId,
        resumeExternalSessionId: request.resumeExternalSessionId,
        request,
        prompts: [],
        completedCount: 0,
      };
      sessions.push(rec);
      const listeners = new Set<(ev: NormalizedTurnEvent) => void>();
      let evSeq = 0;
      let turnSeq = 0;
      let state: 'idle' | 'running' | 'closed' = 'idle';
      const emit = (ev: DistributiveOmit<NormalizedTurnEvent, 'seq'>) => {
        const stamped = { ...ev, seq: ++evSeq } as NormalizedTurnEvent;
        for (const fn of [...listeners]) fn(stamped);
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
          queueMicrotask(() => {
            if (state === 'closed') return;
            const ts = new Date().toISOString();
            emit({ kind: 'turn_started', sessionId, turnId: tid, partnerId, timestamp: ts, promptText: text });
            emit({ kind: 'text_delta', sessionId, turnId: tid, partnerId, timestamp: ts, delta: `Reply ${tid}` });
            state = 'idle';
            const usage = nextUsage?.();
            emit({ kind: 'turn_completed', sessionId, turnId: tid, partnerId, timestamp: ts, stopReason: 'end_turn', ...(usage ? { usage } : {}) });
            rec.completedCount += 1;
          });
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
  return { sessions, adapters: { agy: makeAdapter('agy') } };
}

async function waitUntil(pred: () => boolean, label: string, timeoutMs = 3_000): Promise<void> {
  const start = Date.now();
  while (!pred()) {
    if (Date.now() - start > timeoutMs) throw new Error(`Timed out waiting for: ${label}`);
    await new Promise((r) => setTimeout(r, 15));
  }
}

describe('Track T114 Pillar 1: Unified Auto-Distill 1h Idle Rollover for 1:1 DMs & Groups', () => {
  it('triggers 1h idle_expired rollover, Turn-0 <epoch_handoff>, and deduplicated notice in distill_mode=auto 1:1 DM', async () => {
    const root = mkTempDir('mbot-t114-dm-auto-');
    const partnersRootDir = path.join(root, 'partners');
    const stateDir = path.join(root, '.mbot');
    writePartner(partnersRootDir, 'castor');

    const store = new DaemonSqliteStore(path.join(stateDir, 'daemon.sqlite'));
    cleanups.push(() => store.close());
    const bb = new GroupBlackboardStore(store.db, { mbotDir: stateDir });
    const rig = createScriptedAgyAdapters(() => ({ inputTokens: 40_000, outputTokens: 120 }));
    const coordinator = new ConversationCoordinator({
      store,
      workspaceRoot: root,
      poolConfig: { workspaceRoot: root, stateDir, partnersRootDir, adapters: rig.adapters, blackboardStore: bb },
    });
    cleanups.push(() => coordinator.close({ killSessions: true }));

    const conv = await coordinator.createConversation({
      id: 'conv_t114_dm_auto',
      kind: 'dm',
      title: 'Castor Auto DM',
      cwd: root,
      partnerIds: ['castor'],
    });
    assert.equal(bb.getConversationDistillMode(conv.id), 'auto');

    // Run Turn 1 so castor has contextTokens = 40K and a persisted externalSessionId
    await coordinator.postMessage({ conversationId: conv.id, content: 'Initial DM prompt' });
    await waitUntil(() => rig.sessions.find((s) => s.partnerId === 'castor')?.completedCount === 1, 'DM turn 1');

    const cursor = bb.getCursor(conv.id, 'castor')!;
    const cached = coordinator.sessionPool.listConversationSessions(conv.id).find((s) => s.partnerId === 'castor')!;
    const futureMs = cursor.lastTurnAtMs + GEMINI_CACHE_HOT_LEASE_IDLE_MS + 60_000;

    // Lease helper honors allowIdleRollover: true for 1:1 auto DM with contextTokens > 0
    const dmLease = evaluatePartnerSessionLease({
      blackboardStore: bb,
      conversationId: conv.id,
      partnerId: 'castor',
      cached: toLeaseCheckSessionInfo(cached),
      persisted: store.getPartnerScopeSession(conv.id, null, 'castor'),
      currentRuntimeEpochSha256: cached.handle.snapshot.runtimeEpochSha256,
      harness: 'agy',
      effectiveCwd: resolveScopeCwd(conv.cwd),
      permissionPolicy: cached.permissionPolicy,
      modelOverride: cached.modelOverride,
      allowIdleRollover: true,
      nowMs: futureMs,
    });
    assert.equal(dmLease.action, 'rotate_lease');
    if (dmLease.action === 'rotate_lease') {
      assert.equal(dmLease.reason, 'idle_expired');
      assert.equal(dmLease.forceFresh, true);
    }

    // Pre-turn assembly rotates epoch, injects <epoch_handoff>, and emits 1 deduplicated notice
    const assembled = coordinator.blackboard.assembleOutboundPromptWithMeta({
      conversationId: conv.id,
      partnerId: 'castor',
      harness: 'agy',
      userText: 'Back after 2h in 1:1 DM',
      nowMs: futureMs,
    });
    assert.equal(assembled.forceFresh, true);
    assert.equal(assembled.handoffInjected, true);
    assert.equal(assembled.mode, 'snapshot');
    assert.match(assembled.prompt, /<epoch_handoff version="1" epoch_no="1"/);

    // Calling assembleOutboundPromptWithMeta or emitEpochRolloverNotice again stays deduplicated
    const dupNotice = emitEpochRolloverNotice({
      appendChatMessage: (m) => store.appendMessage({ ...m, streamSeq: 999 }),
      notifiedKeys: new Set<string>(),
      conversationId: conv.id,
      partnerId: 'castor',
      epochNo: 1,
      reason: 'idle_expired',
      previousTokens: 40_000,
    });
    assert.equal(dupNotice, false);

    const notices = store.listMessages({ conversationId: conv.id }).filter((m) => m.meta?.kind === 'epoch_rollover');
    assert.equal(notices.length, 1);
    assert.equal(notices[0]!.meta?.reason, 'idle_expired');
    assert.equal(notices[0]!.meta?.previousTokens, 40_000);
  });

  it('does NOT trigger idle_expired rollover or emit notices for 0-turn empty DMs or distill_mode=off DMs', async () => {
    const root = mkTempDir('mbot-t114-dm-guards-');
    const partnersRootDir = path.join(root, 'partners');
    const stateDir = path.join(root, '.mbot');
    writePartner(partnersRootDir, 'castor');

    const store = new DaemonSqliteStore(path.join(stateDir, 'daemon.sqlite'));
    cleanups.push(() => store.close());
    const bb = new GroupBlackboardStore(store.db, { mbotDir: stateDir });
    const rig = createScriptedAgyAdapters(() => ({ inputTokens: 45_000, outputTokens: 100 }));
    const coordinator = new ConversationCoordinator({
      store,
      workspaceRoot: root,
      poolConfig: { workspaceRoot: root, stateDir, partnersRootDir, adapters: rig.adapters, blackboardStore: bb },
    });
    cleanups.push(() => coordinator.close({ killSessions: true }));

    // Case A: 0-turn empty auto DM (contextTokens === 0)
    const emptyDm = await coordinator.createConversation({
      id: 'conv_t114_empty_dm',
      kind: 'dm',
      title: 'Empty DM',
      cwd: root,
      partnerIds: ['castor'],
    });
    const baseMs = 1_765_000_000_000;
    bb.upsertCursor({ conversationId: emptyDm.id, partnerId: 'castor', leaseEpoch: 0, lastTurnAtMs: baseMs, estimatedTokens: 0 });
    coordinator.blackboard.epochStore.ensureActiveEpoch(emptyDm.id, 'castor', 0, 'agy');

    const emptyLease = evaluatePartnerSessionLease({
      blackboardStore: bb,
      conversationId: emptyDm.id,
      partnerId: 'castor',
      cached: { harness: 'agy', cwd: resolveScopeCwd(root), state: 'idle', runtimeEpochSha256: 'sha-empty' },
      currentRuntimeEpochSha256: 'sha-empty',
      harness: 'agy',
      effectiveCwd: resolveScopeCwd(root),
      allowIdleRollover: true,
      nowMs: baseMs + 2 * GEMINI_CACHE_HOT_LEASE_IDLE_MS,
    });
    assert.equal(emptyLease.action, 'reuse_hot_lease');

    const emptyAssembled = coordinator.blackboard.assembleOutboundPromptWithMeta({
      conversationId: emptyDm.id,
      partnerId: 'castor',
      harness: 'agy',
      userText: 'First real message',
      nowMs: baseMs + 2 * GEMINI_CACHE_HOT_LEASE_IDLE_MS,
    });
    assert.equal(emptyAssembled.forceFresh, false);
    assert.equal(emptyAssembled.handoffInjected, false);
    assert.equal(coordinator.blackboard.epochStore.getActiveEpoch(emptyDm.id, 'castor')?.epochNo, 0);
    assert.equal(store.listMessages({ conversationId: emptyDm.id }).filter((m) => m.meta?.kind === 'epoch_rollover').length, 0);

    // Case B: distill_mode === 'off' DM with contextTokens > 0
    const offDm = await coordinator.createConversation({
      id: 'conv_t114_off_dm',
      kind: 'dm',
      title: 'Off DM',
      cwd: root,
      partnerIds: ['castor'],
    });
    bb.setConversationDistillMode(offDm.id, 'off');
    await coordinator.postMessage({ conversationId: offDm.id, content: 'Off-mode turn 1' });
    await waitUntil(() => rig.sessions.find((s) => s.partnerId === 'castor')?.completedCount === 1, 'off DM turn 1');

    const offCursor = bb.getCursor(offDm.id, 'castor')!;
    const offCached = coordinator.sessionPool.listConversationSessions(offDm.id).find((s) => s.partnerId === 'castor')!;
    const offFutureMs = offCursor.lastTurnAtMs + 2 * GEMINI_CACHE_HOT_LEASE_IDLE_MS;

    const offLease = evaluatePartnerSessionLease({
      blackboardStore: bb,
      conversationId: offDm.id,
      partnerId: 'castor',
      cached: toLeaseCheckSessionInfo(offCached),
      persisted: store.getPartnerScopeSession(offDm.id, null, 'castor'),
      currentRuntimeEpochSha256: offCached.handle.snapshot.runtimeEpochSha256,
      harness: 'agy',
      effectiveCwd: resolveScopeCwd(root),
      permissionPolicy: offCached.permissionPolicy,
      modelOverride: offCached.modelOverride,
      allowIdleRollover: false,
      nowMs: offFutureMs,
    });
    assert.equal(offLease.action, 'reuse_hot_lease');

    const offAssembled = coordinator.blackboard.assembleOutboundPromptWithMeta({
      conversationId: offDm.id,
      partnerId: 'castor',
      harness: 'agy',
      userText: 'Later in off DM',
      nowMs: offFutureMs,
    });
    assert.equal(offAssembled.forceFresh, false);
    assert.equal(offAssembled.handoffInjected, false);
    assert.equal(coordinator.blackboard.epochStore.getActiveEpoch(offDm.id, 'castor')?.epochNo, 0);
    assert.equal(store.listMessages({ conversationId: offDm.id }).filter((m) => m.meta?.kind === 'epoch_rollover').length, 0);
  });

  it('orders lazy pre-turn idle_expired rollover notice strictly before the triggering user message across DB, snapshots, HTTP response, and SSE', async () => {
    const root = mkTempDir('mbot-t114-notice-order-');
    const partnersRootDir = path.join(root, 'partners');
    const stateDir = path.join(root, '.mbot');
    writePartner(partnersRootDir, 'castor');

    const store = new DaemonSqliteStore(path.join(stateDir, 'daemon.sqlite'));
    cleanups.push(() => store.close());
    const bb = new GroupBlackboardStore(store.db, { mbotDir: stateDir });
    const rig = createScriptedAgyAdapters(() => ({ inputTokens: 45_000, outputTokens: 120 }));
    const coordinator = new ConversationCoordinator({
      store,
      workspaceRoot: root,
      poolConfig: { workspaceRoot: root, stateDir, partnersRootDir, adapters: rig.adapters, blackboardStore: bb },
    });
    cleanups.push(() => coordinator.close({ killSessions: true }));

    const conv = await coordinator.createConversation({
      id: 'conv_t114_order',
      kind: 'dm',
      title: 'Order Check DM',
      cwd: root,
      partnerIds: ['castor'],
    });
    await coordinator.postMessage({ conversationId: conv.id, content: 'Turn 1 before idle gap' });
    await waitUntil(() => rig.sessions.find((s) => s.partnerId === 'castor')?.completedCount === 1, 'turn 1 complete');

    // Backdate cursor past idle TTL so the next postMessage triggers lazy idle_expired rollover.
    const staleMs = Date.now() - GEMINI_CACHE_HOT_LEASE_IDLE_MS - 60_000;
    const prevCursor = bb.getCursor(conv.id, 'castor')!;
    bb.upsertCursor({
      conversationId: conv.id,
      partnerId: 'castor',
      leaseEpoch: prevCursor.leaseEpoch,
      estimatedTokens: Math.max(prevCursor.estimatedTokens, 45_000),
      lastTurnAtMs: staleMs,
    });

    const sseMessages: Array<{ id: string; rowId: number; kind?: unknown }> = [];
    const unsub = coordinator.subscribeStream(
      (env) => {
        if (env.payload.type === 'message_created') {
          sseMessages.push({
            id: env.payload.message.id,
            rowId: env.payload.message.rowId,
            kind: env.payload.message.meta?.kind,
          });
        }
      },
      { conversationId: conv.id },
    );
    cleanups.push(unsub);

    const postRes = await coordinator.postMessage({ conversationId: conv.id, content: 'Turn 2 triggers rollover' });
    await waitUntil(
      () => rig.sessions.reduce((acc, s) => acc + s.completedCount, 0) >= 2,
      'turn 2 complete after rollover',
    );

    const timeline = store.listMessages({ conversationId: conv.id });
    const noticeIdx = timeline.findIndex((m) => m.meta?.kind === 'epoch_rollover');
    const triggerIdx = timeline.findIndex((m) => m.id === postRes.userMessage.id);
    assert.ok(noticeIdx >= 0, 'rollover notice should exist');
    assert.ok(triggerIdx > noticeIdx, `rollover notice (idx=${noticeIdx}) must precede triggering user message (idx=${triggerIdx})`);

    const notice = timeline[noticeIdx]!;
    const trigger = timeline[triggerIdx]!;
    assert.ok(notice.rowId < trigger.rowId, `expected notice.rowId (${notice.rowId}) < trigger.rowId (${trigger.rowId})`);
    assert.ok(notice.streamSeq < trigger.streamSeq, `expected notice.streamSeq (${notice.streamSeq}) < trigger.streamSeq (${trigger.streamSeq})`);
    assert.equal(notice.meta?.beforeMessageId, trigger.id);
    assert.equal(postRes.userMessage.rowId, trigger.rowId, 'postMessage response must return updated trigger rowId');

    const snapshotRow = store.db
      .prepare('SELECT message_row_id FROM turn_file_snapshots WHERE conversation_id = ? AND user_message_id = ?')
      .get(conv.id, trigger.id) as { message_row_id: number } | undefined;
    if (snapshotRow) {
      assert.equal(snapshotRow.message_row_id, trigger.rowId, 'snapshot message_row_id must track repositioned trigger');
    }

    // Live SSE anti-flicker order: repositioned trigger (with new rowId) must be emitted before notice.
    const repositionedEventIdx = sseMessages.findIndex((e) => e.id === trigger.id && e.rowId === trigger.rowId);
    const noticeEventIdx = sseMessages.findIndex((e) => e.id === notice.id);
    assert.ok(repositionedEventIdx >= 0 && noticeEventIdx > repositionedEventIdx, 'SSE must advance trigger rowId before emitting notice');

    // Guard: repositionMessageAfterRow must refuse to move a message past an intervening reply.
    const msgA = store.appendMessage({
      conversationId: conv.id, senderKind: 'user', senderId: 'user', content: 'A', streamSeq: 500,
    }).message;
    store.appendMessage({
      conversationId: conv.id, senderKind: 'partner', senderId: 'castor', content: 'Reply to A', streamSeq: 501,
    });
    const lateNotice = store.appendMessage({
      conversationId: conv.id, senderKind: 'system', senderId: 'mbot-blackboard', content: 'Late notice', streamSeq: 502,
    }).message;
    const blocked = repositionMessageAfterRow(store.db, {
      messageId: msgA.id, conversationId: conv.id, threadId: null, afterRowId: lateNotice.rowId, nextStreamSeq: 503,
    });
    assert.equal(blocked, null, 'must not reposition target message past intervening messages');
  });
});

describe('Track T114 Pillar 2: Fresh-Session Account & Smart-Route Reselection', () => {
  it('clears stale activeRouteTargets and releases sticky account on idle_expired & token_watermark rollovers while keeping warm turns sticky', async () => {
    const root = mkTempDir('mbot-t114-reselect-');
    const stateDir = path.join(root, '.mbot');
    const partnersRootDir = path.join(root, 'partners');
    const binDir = path.join(root, 'bin');
    fs.mkdirSync(stateDir, { recursive: true });
    fs.mkdirSync(partnersRootDir, { recursive: true });
    fs.mkdirSync(binDir, { recursive: true });
    fs.writeFileSync(path.join(binDir, 'agy'), '#!/bin/sh\necho "1.5.22"\n', { mode: 0o755 });
    writePartner(partnersRootDir, 'lead-dev', 'route:ultra-auto');

    const rig = createScriptedAgyAdapters();
    const daemon = createMbotDaemon({
      workspaceRoot: root,
      stateDir,
      partnersRootDir,
      dbPath: path.join(stateDir, 'daemon.sqlite'),
      host: '127.0.0.1',
      port: 0,
      autoStartScheduler: false,
      webUiDistDir: false,
      brokerMode: 'in-process',
      seedOptionalBundled: false,
      adapters: rig.adapters,
      engineServiceOptions: { binaryOptions: { env: { PATH: binDir } } },
    });
    await daemon.start();
    cleanups.push(() => daemon.stop({ shutdownSessions: true, killSessions: true }));

    const pool = daemon.service.engineService.agyAccountPool;
    const ultra1 = pool.upsertImportedAccount(
      { token: makeToken('1//0u1', 'ultra1@example.com'), subscriptionTier: 'Google AI Ultra' },
      { setDefault: true },
    ).account;
    const ultra2 = pool.upsertImportedAccount(
      { token: makeToken('1//0u2', 'ultra2@example.com'), subscriptionTier: 'Google AI Ultra' },
    ).account;
    pool.updatePoolStrategy('model-weighted');

    // Initial quota favors ultra1 (95% vs 86%) so initial session pins to ultra1
    daemon.service.engineService.configStore.updateAgyAccount(ultra1.id, {
      quotaGroups: [{ groupName: 'Gemini Models', pool: 'gemini', buckets: [{ id: 'g-5h', label: '5h', window: '5h', remainingPercent: 95, resetTime: null }] }],
    });
    daemon.service.engineService.configStore.updateAgyAccount(ultra2.id, {
      quotaGroups: [{ groupName: 'Gemini Models', pool: 'gemini', buckets: [{ id: 'g-5h', label: '5h', window: '5h', remainingPercent: 86, resetTime: null }] }],
    });

    // Save Smart Route pointing initially to gemini-4-neon (primary), with gemini-4-neon-high as second source
    daemon.service.sessionPool.smartRouteStore.upsertRoute({
      id: 'ultra-auto',
      name: 'Ultra Auto Route',
      strategy: 'ordered',
      sources: [
        { engine: 'agy', modelId: 'gemini-4-neon', tier: 'primary' },
        { engine: 'agy', modelId: 'gemini-4-neon-high', tier: 'secondary' },
      ],
    });

    const conv = await daemon.service.createConversation({
      id: 'conv_t114_reselect',
      kind: 'dm',
      title: 'T114 Reselect',
      cwd: root,
      partnerIds: ['lead-dev'],
    });
    const bb = daemon.service.blackboardStore;
    const epochStore = daemon.service.coordinator.blackboard.epochStore;

    // Spy on selectAccount calls & assignedCount increments
    let selectCallCount = 0;
    let nonPreferredSelectCalls = 0;
    const origSelectAccount = pool.selectAccount.bind(pool);
    pool.selectAccount = (opts) => {
      selectCallCount += 1;
      if (!opts?.preferredAccountId) nonPreferredSelectCalls += 1;
      return origSelectAccount(opts);
    };

    // 1. Single fresh open calls selectAccount at most once and picks ultra1 (95% > 86%)
    const s1 = await daemon.service.sessionPool.ensureScopeSession({
      conversationId: conv.id, threadId: null, partnerId: 'lead-dev', harness: 'agy', cwd: root,
    });
    assert.equal(selectCallCount, 1);
    assert.equal(nonPreferredSelectCalls, 1);
    assert.equal(s1.agyAccountId, ultra1.id);
    assert.equal(s1.modelOverride, 'gemini-4-neon');

    // Record warm turn activity (< 1h, < 400K) and flip quotas so ultra2 has higher quota (86% vs 49%)
    const e0 = epochStore.ensureActiveEpoch(conv.id, 'lead-dev', 0, 'agy');
    epochStore.updateEpochTokens(e0.id, 45_000, s1.handle.externalSessionId, undefined, 'agy');
    bb.upsertCursor({ conversationId: conv.id, partnerId: 'lead-dev', leaseEpoch: 0, estimatedTokens: 45_000, lastTurnAtMs: Date.now() });
    daemon.service.engineService.configStore.updateAgyAccount(ultra1.id, {
      quotaGroups: [{ groupName: 'Gemini Models', pool: 'gemini', buckets: [{ id: 'g-5h', label: '5h', window: '5h', remainingPercent: 49, resetTime: null }] }],
    });

    // Mutate Smart Route order to verify warm turn keeps cached activeRoute & sticky ultra1
    daemon.service.sessionPool.smartRouteStore.upsertRoute({
      id: 'ultra-auto',
      name: 'Ultra Auto Route',
      strategy: 'ordered',
      sources: [
        { engine: 'agy', modelId: 'gemini-4-neon-high', tier: 'primary' },
        { engine: 'agy', modelId: 'gemini-4-neon', tier: 'secondary' },
      ],
    });

    // 2. Warm turn within 1h and < 400K retains sticky account binding (reuse_hot_lease) without non-preferred selectAccount increments
    const nonPreferredBeforeWarm = nonPreferredSelectCalls;
    const sWarm = await daemon.service.sessionPool.ensureScopeSession({
      conversationId: conv.id, threadId: null, partnerId: 'lead-dev', harness: 'agy', cwd: root,
    });
    assert.equal(sWarm, s1);
    assert.equal(sWarm.agyAccountId, ultra1.id);
    assert.equal(sWarm.modelOverride, 'gemini-4-neon');
    assert.equal(nonPreferredSelectCalls, nonPreferredBeforeWarm, 'Warm reuse must not run unpinned selectAccount increments');
    assert.equal(rig.sessions.length, 1);

    // 3. Automatic idle_expired rollover clears stale activeRouteTargets and releases sticky ultra1 -> selects ultra2 (86% > 49%) + new route model
    bb.upsertCursor({
      conversationId: conv.id,
      partnerId: 'lead-dev',
      leaseEpoch: 0,
      estimatedTokens: 45_000,
      lastTurnAtMs: Date.now() - GEMINI_CACHE_HOT_LEASE_IDLE_MS - 60_000,
    });
    selectCallCount = 0;
    nonPreferredSelectCalls = 0;
    const sIdle = await daemon.service.sessionPool.ensureScopeSession({
      conversationId: conv.id, threadId: null, partnerId: 'lead-dev', harness: 'agy', cwd: root,
    });
    assert.equal(selectCallCount, 1);
    assert.equal(nonPreferredSelectCalls, 1);
    assert.equal(sIdle.agyAccountId, ultra2.id);
    assert.equal(sIdle.modelOverride, 'gemini-4-neon-high');
    assert.equal(rig.sessions.length, 2);
    assert.equal(rig.sessions[1]!.resumeExternalSessionId, undefined);

    // 4. Automatic token_watermark rollover (>= 400K) also clears stale activeRouteTargets & releases sticky account
    // Set ultra1 quota back above ultra2 (92% vs 40%) and flip route back to gemini-4-neon
    daemon.service.engineService.configStore.updateAgyAccount(ultra1.id, {
      quotaGroups: [{ groupName: 'Gemini Models', pool: 'gemini', buckets: [{ id: 'g-5h', label: '5h', window: '5h', remainingPercent: 92, resetTime: null }] }],
    });
    daemon.service.engineService.configStore.updateAgyAccount(ultra2.id, {
      quotaGroups: [{ groupName: 'Gemini Models', pool: 'gemini', buckets: [{ id: 'g-5h', label: '5h', window: '5h', remainingPercent: 40, resetTime: null }] }],
    });
    daemon.service.sessionPool.smartRouteStore.upsertRoute({
      id: 'ultra-auto',
      name: 'Ultra Auto Route',
      strategy: 'ordered',
      sources: [
        { engine: 'agy', modelId: 'gemini-4-neon', tier: 'primary' },
        { engine: 'agy', modelId: 'gemini-4-neon-high', tier: 'secondary' },
      ],
    });
    const e1 = epochStore.rotateEpoch({ conversationId: conv.id, partnerId: 'lead-dev', endEntrySeq: 1 });
    epochStore.updateEpochTokens(e1.id, 405_000, sIdle.handle.externalSessionId, undefined, 'agy');
    bb.upsertCursor({ conversationId: conv.id, partnerId: 'lead-dev', leaseEpoch: 0, estimatedTokens: 405_000, lastTurnAtMs: Date.now() });

    selectCallCount = 0;
    nonPreferredSelectCalls = 0;
    const sWatermark = await daemon.service.sessionPool.ensureScopeSession({
      conversationId: conv.id, threadId: null, partnerId: 'lead-dev', harness: 'agy', cwd: root,
    });
    assert.equal(selectCallCount, 1);
    assert.equal(nonPreferredSelectCalls, 1);
    assert.equal(sWatermark.agyAccountId, ultra1.id);
    assert.equal(sWatermark.modelOverride, 'gemini-4-neon');
    assert.equal(rig.sessions.length, 3);
    assert.equal(rig.sessions[2]!.resumeExternalSessionId, undefined);

    // 5. Explicit input.preferredAgyAccountId is still respected even during idle_expired / forceFresh rollover
    const e2 = epochStore.rotateEpoch({ conversationId: conv.id, partnerId: 'lead-dev', endEntrySeq: 2 });
    epochStore.updateEpochTokens(e2.id, 40_000, sWatermark.handle.externalSessionId, undefined, 'agy');
    bb.upsertCursor({
      conversationId: conv.id,
      partnerId: 'lead-dev',
      leaseEpoch: 0,
      estimatedTokens: 40_000,
      lastTurnAtMs: Date.now() - GEMINI_CACHE_HOT_LEASE_IDLE_MS - 60_000,
    });
    const sExplicit = await daemon.service.sessionPool.ensureScopeSession({
      conversationId: conv.id,
      threadId: null,
      partnerId: 'lead-dev',
      harness: 'agy',
      cwd: root,
      preferredAgyAccountId: ultra2.id,
    });
    assert.equal(sExplicit.agyAccountId, ultra2.id);
    assert.equal(rig.sessions.length, 4);
    assert.equal(rig.sessions[3]!.resumeExternalSessionId, undefined);
  });
});
