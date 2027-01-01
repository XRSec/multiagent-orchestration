/**
 * Purpose: Regression tests for Affair A-168 queued-turn Epoch rollover race, prompt refresh, and late-settling guards.
 * Context: Verifies PartnerSessionPool, queued-turn-delivery.ts, and epoch-usage-helper.ts under async rollover/reopen races.
 * Exports/Usage: Executed via `node --test --test-timeout=60000 packages/daemon-server/tests/t168-queued-turn-epoch-rollover-race.test.ts`.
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
import { CompanionDistillerService, type CompanionSessionRunner } from '../src/blackboard/companion-distiller.ts';
import { EpochStore } from '../src/blackboard/epoch-store.ts';
import { GroupBlackboardStore } from '../src/blackboard/index.ts';
import { DaemonSqliteStore } from '../src/db/sqlite-store.ts';
import { buildCoordinatorHandoffPacket } from '../src/orchestrator/blackboard-coordinator-helpers.ts';
import { ConversationCoordinator } from '../src/orchestrator/conversation-coordinator.ts';
import { resolveTurnEpochUsageAndSync, setTurnExpectedEpochId } from '../src/orchestrator/epoch-usage-helper.ts';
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

function writePartner(partnersRootDir: string, partnerId: string, harness: HarnessId = 'agy'): void {
  const dir = path.join(partnersRootDir, partnerId);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'manifest.json'),
    JSON.stringify({
      id: partnerId, name: partnerId, description: `Partner ${partnerId}`,
      defaultHarness: harness, modelTier: 'flash', nativeTools: ['read_file'], skills: [], mcpServers: [],
    }),
  );
  fs.writeFileSync(path.join(dir, 'SOUL.md'), `You are ${partnerId}.\n`);
}

interface ScriptedSession {
  readonly sessionId: string;
  readonly externalSessionId: string;
  readonly resumeExternalSessionId?: string;
  readonly prompts: string[];
  completedCount: number;
  finishHold?: (reply?: string) => void;
}

function createRaceTestAdapters(options?: {
  nextUsage?: (sessionIndex: number, turnIndex: number) => TurnUsageMetrics | undefined;
  holdFirstTurn?: boolean;
  settleSynchronously?: boolean;
  onOpenSession?: (sessionIndex: number, request: OpenPartnerSessionRequest) => Promise<void> | void;
}) {
  const sessions: ScriptedSession[] = [];
  let seq = 0;
  const makeAdapter = (harness: HarnessId): HarnessAdapter => ({
    id: harness,
    async openSession(request: OpenPartnerSessionRequest): Promise<HarnessSessionHandle> {
      seq += 1;
      const sessionIndex = seq;
      await options?.onOpenSession?.(sessionIndex, request);
      const sessionId = `sess_${harness}_${sessionIndex}`;
      const externalSessionId = `ext_${sessionId}`;
      const partnerId = request.artifact.partnerId;
      const rec: ScriptedSession = {
        sessionId, externalSessionId, resumeExternalSessionId: request.resumeExternalSessionId, prompts: [], completedCount: 0,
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
        sessionId, externalSessionId, partnerId, harness, snapshot: request.artifact.snapshot,
        getState: () => ({
          sessionId, partnerId, harness, cwd: request.cwd, state, latestSeq: evSeq,
          runtimeEpochSha256: request.artifact.snapshot.runtimeEpochSha256, driftDetected: false, updatedAt: new Date().toISOString(),
        }),
        async sendPrompt({ turnId, text }) {
          const turnIdx = ++turnSeq;
          const tid = turnId ?? `turn_${turnIdx}`;
          rec.prompts.push(text);
          state = 'running';
          const complete = (replyText = `Reply ${sessionIndex}:${turnIdx}`) => {
            if (state === 'closed') return;
            const ts = new Date().toISOString();
            emit({ kind: 'turn_started', sessionId, turnId: tid, partnerId, timestamp: ts, promptText: text });
            emit({ kind: 'text_delta', sessionId, turnId: tid, partnerId, timestamp: ts, delta: replyText });
            state = 'idle';
            const usage = options?.nextUsage?.(sessionIndex, turnIdx);
            emit({ kind: 'turn_completed', sessionId, turnId: tid, partnerId, timestamp: ts, stopReason: 'end_turn', ...(usage ? { usage } : {}) });
            rec.completedCount += 1;
          };
          if (options?.holdFirstTurn && sessionIndex === 1 && turnIdx === 1) rec.finishHold = complete;
          else if (options?.settleSynchronously) complete();
          else queueMicrotask(() => complete());
          return { turnId: tid };
        },
        async steer() { return { outcome: 'fallback_queued' as const, reason: 'STEER_UNSUPPORTED' as const }; },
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

async function waitUntil(pred: () => boolean, label: string, timeoutMs = 4_000): Promise<void> {
  const start = Date.now();
  while (!pred()) {
    if (Date.now() - start > timeoutMs) throw new Error(`Timed out waiting for: ${label}`);
    await new Promise((r) => setTimeout(r, 15));
  }
}

describe('Affair A-168: Queued-turn Epoch rollover race & prompt refresh', () => {
  it('awaits async performEpochRollover, reopens fresh Epoch 1 session, refreshes queued prompts, and blocks concurrent jump-ahead', async () => {
    const root = mkTempDir('mbot-a168-race-');
    const partnersRootDir = path.join(root, 'partners');
    const stateDir = path.join(root, '.mbot');
    writePartner(partnersRootDir, 'lead-dev');

    const store = new DaemonSqliteStore(path.join(stateDir, 'daemon.db'));
    cleanups.push(() => store.close());
    const bb = new GroupBlackboardStore(store.db, { mbotDir: stateDir });

    let releaseBeat2!: () => void;
    let beat2Started!: () => void;
    const beat2StartedPromise = new Promise<void>((r) => { beat2Started = r; });
    const beat2HoldPromise = new Promise<void>((r) => { releaseBeat2 = r; });

    let releaseOpen2!: () => void;
    let open2Started!: () => void;
    const open2StartedPromise = new Promise<void>((r) => { open2Started = r; });
    const open2HoldPromise = new Promise<void>((r) => { releaseOpen2 = r; });

    const companionRunner: CompanionSessionRunner = {
      async runTurn(input) {
        const isBeat2 = input.prompt.includes('BEAT-2');
        if (isBeat2) {
          beat2Started();
          await beat2HoldPromise;
        }
        return {
          companionSessionId: input.companionSessionId ?? 'comp_a168',
          outputText: JSON.stringify({
            fact: isBeat2 ? 'Turn 1 distilled fact before rollover' : 'Beat 1 intent',
            inferredIntent: 'finish turn 1 and handoff',
            anchors: ['a168-rollover'],
            brief: '',
          }),
          estimatedTokens: 300,
        };
      },
    };
    const companion = new CompanionDistillerService({ runner: companionRunner, preTurnTimeoutMs: 500 });

    const rig = createRaceTestAdapters({
      holdFirstTurn: true,
      nextUsage: (sessIdx) => (sessIdx === 1 ? { inputTokens: 405_000, outputTokens: 200 } : { inputTokens: 5_000, outputTokens: 100 }),
      onOpenSession: async (sessIdx) => {
        if (sessIdx === 2) {
          open2Started();
          await open2HoldPromise;
        }
      },
    });
    const coordinator = new ConversationCoordinator({
      store, workspaceRoot: root, companionDistiller: companion,
      poolConfig: { workspaceRoot: root, stateDir, partnersRootDir, adapters: rig.adapters, blackboardStore: bb },
    });
    cleanups.push(() => coordinator.close({ killSessions: true }));

    const conv = await coordinator.createConversation({
      id: 'conv_a168_race', kind: 'dm', title: 'A168 Race', cwd: root,
      members: [{ partnerId: 'lead-dev', role: 'lead' }],
    });
    bb.applyDigestPatches(conv.id, [{ op: 'ADD', scopeType: 'group', prefix: 'G', content: 'Keep FIFO ordering on rollover' }]);

    // 1. Start Turn 1 on sess_1 (Epoch 0) and hold it
    await coordinator.postMessage({ conversationId: conv.id, content: 'Turn 1 heavy work' });
    await waitUntil(() => Boolean(rig.sessions[0]?.finishHold), 'turn 1 held');

    // 2. Enqueue Message 2 and Message 3 while Epoch 0 is still active (both get stale pre-rollover delta prompts)
    const m2Res = await coordinator.postMessage({ conversationId: conv.id, content: 'Message 2 queued before rollover', deliveryMode: 'queue' });
    assert.equal(m2Res.dispatches[0]?.action, 'queued');
    const m3Res = await coordinator.postMessage({ conversationId: conv.id, content: 'Message 3 also queued before rollover', deliveryMode: 'queue' });
    assert.equal(m3Res.dispatches[0]?.action, 'queued');

    // 3. Complete Turn 1 at 405K -> triggers async performEpochRollover (blocked on Beat 2) AND scheduleNextQueuedDrain(sess_1)
    rig.sessions[0]!.finishHold!('Turn 1 finished at 405K');
    await beat2StartedPromise;

    // While Message 2 is awaiting rollover, sess_1 must stay busy (draining=true) and NOT launch Message 2 onto sess_1
    assert.equal(rig.sessions[0]!.prompts.length, 1, 'Message 2 must NOT run on stale >400K sess_1');
    assert.ok(coordinator.sessionPool.getBusyScopeDaemonSessionId(conv.id, null, 'lead-dev'), 'Scope must remain busy while awaiting rollover');

    // Concurrent Message C arrives via dispatchToScope while awaitPendingRollovers is in flight -> must enqueue, NOT jump ahead!
    const mCRes = await coordinator.sessionPool.dispatchToScope({
      conversationId: conv.id, threadId: null, partnerId: 'lead-dev', harness: 'agy', cwd: root,
      promptText: 'Message C concurrent during rollover wait\n\n<group_blackboard mode="delta" lease_epoch="0" />',
      rawPromptText: 'Message C concurrent during rollover wait',
      deliveryMode: 'queue',
      provenance: { callerId: 'operator', callerKind: 'lead', attested: true },
    });
    assert.equal(mCRes.wakeKind, 'queued');

    // 4. Release Beat 2 -> performEpochRollover finishes -> Message 2 begins reopening sess_2
    releaseBeat2();
    await open2StartedPromise;

    // Concurrent Message D arrives while sess_2 openSession is awaiting -> must NOT jump ahead or open a 3rd session!
    const mDPromise = coordinator.sessionPool.dispatchToScope({
      conversationId: conv.id, threadId: null, partnerId: 'lead-dev', harness: 'agy', cwd: root,
      promptText: 'Message D concurrent during reopen\n\n<group_blackboard mode="delta" lease_epoch="0" />',
      rawPromptText: 'Message D concurrent during reopen',
      deliveryMode: 'queue',
      provenance: { callerId: 'operator', callerKind: 'lead', attested: true },
    });
    releaseOpen2();
    const mDRes = await mDPromise;
    assert.equal(mDRes.wakeKind, 'queued');

    // 5. Wait for all 4 queued turns (Message 2, Message 3, Message C, Message D) to finish on sess_2
    await waitUntil(() => rig.sessions.length === 2 && rig.sessions[1]!.completedCount === 4, 'all 4 turns completed on sess_2');
    await coordinator.blackboard.awaitPendingRollovers(conv.id);

    assert.equal(rig.sessions.length, 2, 'Must open exactly one fresh session for Epoch 1');
    assert.equal(rig.sessions[0]!.prompts.length, 1, 'Stale sess_1 must never receive post-rollover queued turns');
    const sess2 = rig.sessions[1]!;
    assert.equal(sess2.resumeExternalSessionId, undefined, 'Epoch 1 session must open fresh without resuming stale externalSessionId');

    // Verify FIFO ordering and refreshed prompts on sess_2
    assert.ok(sess2.prompts[0]!.startsWith('Message 2 queued before rollover'));
    assert.ok(sess2.prompts[0]!.includes('<epoch_handoff version="1" epoch_no="1"'), 'Message 2 must receive <epoch_handoff>');
    assert.ok(sess2.prompts[0]!.includes('<group_blackboard mode="handoff_carried"'), 'Message 2 must use handoff_carried mode');
    assert.ok(sess2.prompts[0]!.includes('Turn 1 distilled fact before rollover'), 'Message 2 handoff must include Turn 1 Beat 2 fact');
    assert.equal(sess2.prompts[0]!.includes('<group_blackboard mode="delta"'), false);

    assert.ok(sess2.prompts[1]!.startsWith('Message 3 also queued before rollover'));
    assert.ok(sess2.prompts[1]!.includes('<group_blackboard mode="delta"'), 'Message 3 must refresh to Epoch 1 delta mode');
    assert.equal(sess2.prompts[1]!.includes('<epoch_handoff'), false, 'Message 3 must NOT duplicate <epoch_handoff>');

    assert.ok(sess2.prompts[2]!.startsWith('Message C concurrent during rollover wait'));
    assert.ok(sess2.prompts[3]!.startsWith('Message D concurrent during reopen'));
  });

  it('preserves queue-edited text, waiter settlement, and handoff status across rollover, plus /compact rotation while queued', async () => {
    const root = mkTempDir('mbot-a168-edit-');
    const partnersRootDir = path.join(root, 'partners');
    const stateDir = path.join(root, '.mbot');
    writePartner(partnersRootDir, 'lead-dev');

    const store = new DaemonSqliteStore(path.join(stateDir, 'daemon.db'));
    cleanups.push(() => store.close());
    const bb = new GroupBlackboardStore(store.db, { mbotDir: stateDir });
    const rig = createRaceTestAdapters({
      holdFirstTurn: true,
      nextUsage: () => ({ inputTokens: 15_000, outputTokens: 100 }),
    });
    const coordinator = new ConversationCoordinator({
      store, workspaceRoot: root,
      poolConfig: { workspaceRoot: root, stateDir, partnersRootDir, adapters: rig.adapters, blackboardStore: bb },
    });
    cleanups.push(() => coordinator.close({ killSessions: true }));

    const conv = await coordinator.createConversation({
      id: 'conv_a168_edit', kind: 'dm', title: 'A168 Edit & Compact', cwd: root,
      members: [{ partnerId: 'lead-dev', role: 'lead' }],
    });
    bb.setConversationDistillMode(conv.id, 'off');

    await coordinator.postMessage({ conversationId: conv.id, content: 'Turn 1 held' });
    await waitUntil(() => Boolean(rig.sessions[0]?.finishHold), 'turn 1 held');

    // Queue a user message and edit it before drain
    const queuedPost = await coordinator.postMessage({ conversationId: conv.id, content: 'Original queued text', deliveryMode: 'queue' });
    coordinator.historyService.updateConversationQueueItem(conv.id, queuedPost.userMessage.id, {
      recipientId: 'lead-dev', text: 'Edited queued text',
    });

    // Also queue a dispatchAndWait turn and wait until it is actually enqueued in FIFO queue
    const scopeKey = `${conv.id}::main::lead-dev`;
    const waitPromise = coordinator.sessionPool.dispatchAndWait({
      conversationId: conv.id, threadId: null, partnerId: 'lead-dev', harness: 'agy', cwd: root,
      promptText: 'Waiter stale prompt\n\n<group_blackboard mode="delta" lease_epoch="0" />',
      rawPromptText: 'Waiter raw text',
      deliveryMode: 'queue',
      provenance: { callerId: 'operator', callerKind: 'lead', attested: true },
    });
    await waitUntil(() => coordinator.sessionPool.orchestration.getQueueStatus(scopeKey).items.length === 2, 'waiter enqueued');

    // Compact / rotate epoch while Turn 1 is still running on sess_1
    await coordinator.blackboard.handleCompactOrLearnCommand(conv.id, null);

    // Finish Turn 1 -> late-settling Turn 1 must NOT bind ext_sess_agy_1 onto empty Epoch 1!
    rig.sessions[0]!.finishHold!('Turn 1 settled late');

    const waitedResult = await waitPromise;
    assert.equal(waitedResult.replyText, 'Reply 2:2');
    await waitUntil(() => rig.sessions.length === 2 && rig.sessions[1]!.completedCount === 2, 'edited + waiter turns finished');

    const sess2 = rig.sessions[1]!;
    assert.equal(sess2.resumeExternalSessionId, undefined);
    assert.ok(sess2.prompts[0]!.startsWith('Edited queued text'), 'Edited queue text must survive prompt refresh');
    assert.ok(sess2.prompts[0]!.includes('<epoch_handoff version="1" epoch_no="1"'));
    assert.ok(sess2.prompts[1]!.startsWith('Waiter raw text'));
    assert.ok(sess2.prompts[1]!.includes('<group_blackboard mode="delta"'));
  });

  it('prevents late-settling turn in epoch-usage-helper from binding stale externalSessionId onto a newly opened empty Epoch', () => {
    const root = mkTempDir('mbot-a168-late-');
    const store = new DaemonSqliteStore(path.join(root, 'daemon.db'));
    cleanups.push(() => store.close());
    const bb = new GroupBlackboardStore(store.db, { mbotDir: path.join(root, '.mbot') });
    const now = new Date().toISOString();
    store.createConversation({
      id: 'conv_late', kind: 'dm', title: 'Late Settle', replyMode: 'all', cwd: root, keepAlive: false, createdAt: now, updatedAt: now,
      members: [{ conversationId: 'conv_late', partnerId: 'lead-dev', harness: 'agy', role: 'lead', position: 0, lastSeenSeq: 0 }],
    });
    const epochStore = new EpochStore(bb.db);
    const e0 = epochStore.ensureActiveEpoch('conv_late', 'lead-dev', 0, 'agy');
    epochStore.updateEpochTokens(e0.id, 100_000, 'ext_stale_0', undefined, 'agy');
    store.upsertPartnerScopeSession({
      scopeKey: 'conv_late::main::lead-dev', conversationId: 'conv_late', threadId: null, partnerId: 'lead-dev',
      harness: 'agy', daemonSessionId: 'd_0', externalSessionId: 'ext_stale_0', runtimeEpochSha256: 'sha', updatedAt: now,
    });

    const tracker = createActiveTurnTracker({ turnId: 'late_turn' });
    setTurnExpectedEpochId(tracker, e0.id);

    // Rotate Epoch 0 -> Epoch 1 while turn is still in flight
    const e1 = epochStore.rotateEpoch({ conversationId: 'conv_late', partnerId: 'lead-dev', endEntrySeq: 1 });
    assert.equal(e1.externalSessionId, null);
    assert.equal(e1.contextTokens, 0);

    // Case A: late turn settles with expectedEpochId === e0.id
    const resA = resolveTurnEpochUsageAndSync({
      epochStore, blackboard: bb, store, conversationId: 'conv_late', partnerId: 'lead-dev', harness: 'agy',
      settled: tracker, replyText: 'Late reply', explicitUsage: { inputTokens: 405_000, outputTokens: 100 },
      getLatestEntrySeq: () => 1,
      buildHandoffPacket: (epochNo) => buildCoordinatorHandoffPacket({ blackboard: bb, conversationId: 'conv_late', epochNo }),
    });
    assert.equal(resA.activeEpoch.id, e0.id);
    const e1AfterA = epochStore.getActiveEpoch('conv_late', 'lead-dev')!;
    assert.equal(e1AfterA.id, e1.id);
    assert.equal(e1AfterA.externalSessionId, null, 'Empty Epoch 1 must NOT receive stale externalSessionId');
    assert.equal(e1AfterA.contextTokens, 0, 'Empty Epoch 1 must NOT receive stale contextTokens');

    // Case B: direct call without expectedEpochId when scopeRecord still points to closed ext_stale_0
    resolveTurnEpochUsageAndSync({
      epochStore, blackboard: bb, store, conversationId: 'conv_late', partnerId: 'lead-dev', harness: 'agy',
      settled: null, replyText: 'Fallback reply', explicitUsage: { inputTokens: 5_000, outputTokens: 50 },
      getLatestEntrySeq: () => 1,
      buildHandoffPacket: (epochNo) => buildCoordinatorHandoffPacket({ blackboard: bb, conversationId: 'conv_late', epochNo }),
    });
    const e1AfterB = epochStore.getActiveEpoch('conv_late', 'lead-dev')!;
    assert.equal(e1AfterB.externalSessionId, null, 'Closed ext_stale_0 from scopeRecord must NOT bind onto empty Epoch 1');
  });

  it('clears draining and releases handoff claim if reopen fails on rollover so queue never deadlocks', async () => {
    const root = mkTempDir('mbot-a168-err-');
    const partnersRootDir = path.join(root, 'partners');
    const stateDir = path.join(root, '.mbot');
    writePartner(partnersRootDir, 'lead-dev');

    const store = new DaemonSqliteStore(path.join(stateDir, 'daemon.db'));
    cleanups.push(() => store.close());
    const bb = new GroupBlackboardStore(store.db, { mbotDir: stateDir });

    let failSecondOpen = true;
    const rig = createRaceTestAdapters({
      holdFirstTurn: true,
      nextUsage: (sessIdx) => (sessIdx === 1 ? { inputTokens: 405_000, outputTokens: 200 } : { inputTokens: 5_000, outputTokens: 100 }),
      onOpenSession: (sessIdx) => {
        if (sessIdx === 2 && failSecondOpen) {
          failSecondOpen = false;
          throw new Error('Transient openSession failure');
        }
      },
    });
    const coordinator = new ConversationCoordinator({
      store, workspaceRoot: root,
      poolConfig: { workspaceRoot: root, stateDir, partnersRootDir, adapters: rig.adapters, blackboardStore: bb },
    });
    cleanups.push(() => coordinator.close({ killSessions: true }));

    const conv = await coordinator.createConversation({
      id: 'conv_a168_err', kind: 'dm', title: 'A168 Error Safety', cwd: root,
      members: [{ partnerId: 'lead-dev', role: 'lead' }],
    });
    bb.setConversationDistillMode(conv.id, 'off');

    await coordinator.postMessage({ conversationId: conv.id, content: 'Turn 1 held' });
    await waitUntil(() => Boolean(rig.sessions[0]?.finishHold), 'turn 1 held');

    const scopeKey = `${conv.id}::main::lead-dev`;
    const waiterPromise = coordinator.sessionPool.dispatchAndWait({
      conversationId: conv.id, threadId: null, partnerId: 'lead-dev', harness: 'agy', cwd: root,
      promptText: 'Queued turn that fails reopen',
      rawPromptText: 'Queued turn that fails reopen',
      deliveryMode: 'queue',
      provenance: { callerId: 'operator', callerKind: 'lead', attested: true },
    });
    await waitUntil(() => coordinator.sessionPool.orchestration.getQueueStatus(scopeKey).items.length === 1, 'waiter enqueued before finishHold');

    rig.sessions[0]!.finishHold!('Turn 1 hit 405K');
    await assert.rejects(waiterPromise, /Transient openSession failure/);

    // Queue & pool must NOT be deadlocked (draining cleared, scope no longer busy)
    assert.equal(coordinator.sessionPool.getBusyScopeDaemonSessionId(conv.id, null, 'lead-dev'), undefined);

    // Subsequent message must succeed, open sess_2, and STILL receive <epoch_handoff> (claim was released!)
    await coordinator.postMessage({ conversationId: conv.id, content: 'Recovery turn after reopen failure' });
    await waitUntil(() => rig.sessions.length === 2 && rig.sessions[1]!.completedCount === 1, 'recovery turn completed');

    const sess2 = rig.sessions[1]!;
    assert.equal(sess2.resumeExternalSessionId, undefined);
    assert.ok(sess2.prompts[0]!.startsWith('Recovery turn after reopen failure'));
    assert.ok(sess2.prompts[0]!.includes('<epoch_handoff version="1" epoch_no="1"'), 'Handoff claim must have been released on failed reopen');
  });

  it('drains multiple queued turns sequentially when sendPrompt settles synchronously (hot reuse and rollover reopen)', async () => {
    for (const triggerRollover of [false, true]) {
      const root = mkTempDir(`mbot-a168-sync-${triggerRollover ? 'rot' : 'hot'}-`);
      const partnersRootDir = path.join(root, 'partners');
      const stateDir = path.join(root, '.mbot');
      writePartner(partnersRootDir, 'lead-dev');

      const store = new DaemonSqliteStore(path.join(stateDir, 'daemon.db'));
      cleanups.push(() => store.close());
      const bb = new GroupBlackboardStore(store.db, { mbotDir: stateDir });
      const rig = createRaceTestAdapters({
        holdFirstTurn: true,
        settleSynchronously: true,
        nextUsage: (sessIdx) => (triggerRollover && sessIdx === 1 ? { inputTokens: 405_000, outputTokens: 200 } : { inputTokens: 5_000, outputTokens: 100 }),
      });
      const coordinator = new ConversationCoordinator({
        store, workspaceRoot: root,
        poolConfig: { workspaceRoot: root, stateDir, partnersRootDir, adapters: rig.adapters, blackboardStore: bb },
      });
      cleanups.push(() => coordinator.close({ killSessions: true }));

      const conv = await coordinator.createConversation({
        id: `conv_a168_sync_${triggerRollover ? 'rot' : 'hot'}`, kind: 'dm', title: 'Sync Drain', cwd: root,
        members: [{ partnerId: 'lead-dev', role: 'lead' }],
      });
      bb.setConversationDistillMode(conv.id, 'off');

      await coordinator.postMessage({ conversationId: conv.id, content: 'Sync Turn 1 held' });
      await waitUntil(() => Boolean(rig.sessions[0]?.finishHold), 'turn 1 held');

      const q1 = await coordinator.postMessage({ conversationId: conv.id, content: 'Sync Q1', deliveryMode: 'queue' });
      const q2 = await coordinator.postMessage({ conversationId: conv.id, content: 'Sync Q2', deliveryMode: 'queue' });
      const q3 = await coordinator.postMessage({ conversationId: conv.id, content: 'Sync Q3', deliveryMode: 'queue' });
      assert.equal(q1.dispatches[0]?.action, 'queued');
      assert.equal(q2.dispatches[0]?.action, 'queued');
      assert.equal(q3.dispatches[0]?.action, 'queued');

      rig.sessions[0]!.finishHold!('Sync Turn 1 settled');
      if (triggerRollover) {
        await waitUntil(() => rig.sessions.length === 2 && rig.sessions[1]!.completedCount === 3, 'all 3 sync turns completed on reopened sess_2');
        assert.equal(rig.sessions[0]!.prompts.length, 1);
        assert.ok(rig.sessions[1]!.prompts[0]!.startsWith('Sync Q1'));
        assert.ok(rig.sessions[1]!.prompts[1]!.startsWith('Sync Q2'));
        assert.ok(rig.sessions[1]!.prompts[2]!.startsWith('Sync Q3'));
      } else {
        await waitUntil(() => rig.sessions.length === 1 && rig.sessions[0]!.completedCount === 4, 'all 3 sync turns completed on hot sess_1');
        assert.ok(rig.sessions[0]!.prompts[1]!.startsWith('Sync Q1'));
        assert.ok(rig.sessions[0]!.prompts[2]!.startsWith('Sync Q2'));
        assert.ok(rig.sessions[0]!.prompts[3]!.startsWith('Sync Q3'));
      }
      assert.equal(coordinator.sessionPool.getBusyScopeDaemonSessionId(conv.id, null, 'lead-dev'), undefined);
    }
  });
});
