/**
 * Purpose: Track T105 backend tests for atomic queued-message re-anchoring on session entry, edit/cancel sync, steer preservation, and pagination.
 * Context: Verifies db/queued-message-reanchor.ts, orchestrator/queued-delivery-reanchor.ts, post-message-pipeline.ts, scope-session-lifecycle.ts, conversation-history-service.ts, and group-wake-service.ts.
 * Exports/Usage: Executed via `node --test packages/daemon-server/tests/t105-queued-message-reanchor.test.ts`.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), @multiagent/agent-bridge/contracts, and ../src/index.ts.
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
} from '@multiagent/agent-bridge/contracts';
import { MbotDaemonService, type DaemonStreamEnvelope } from '../src/index.ts';
import { reanchorMessageToLatest } from '../src/db/queued-message-reanchor.ts';
import { TurnSnapshotStore } from '../src/db/turn-snapshot-store.ts';

interface PartnerTurnSlot {
  readonly promptHistory: string[];
  readonly steers: string[];
  finishCurrent(replyText?: string): void;
  hasActiveTurn(): boolean;
}

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const task = cleanups.pop()!;
    await Promise.resolve(task()).catch(() => {});
  }
});

function createWorkspace(partnerIds: readonly string[]) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mbot-t105-test-'));
  const prevHome = process.env.HOME;
  process.env.HOME = root;
  cleanups.push(() => {
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    fs.rmSync(root, { recursive: true, force: true });
  });
  const stateDir = path.join(root, '.mbot');
  const dbPath = path.join(stateDir, 'daemon.sqlite');
  const partnersRootDir = path.join(root, 'partners');
  const workspaceDir = path.join(root, 'workspace');
  fs.mkdirSync(workspaceDir, { recursive: true });
  for (const id of partnerIds) {
    const dir = path.join(partnersRootDir, id);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'manifest.json'),
      JSON.stringify({
        id,
        name: id,
        description: `Test partner ${id}`,
        modelTier: 'flash',
        nativeTools: ['read_file'],
        skills: [],
        mcpServers: [],
      }),
    );
    fs.writeFileSync(path.join(dir, 'SOUL.md'), `You are ${id}.\n`);
  }
  return { root, stateDir, dbPath, partnersRootDir, workspaceDir };
}

function openMockHandle(
  harness: HarnessId,
  sessionId: string,
  request: OpenPartnerSessionRequest,
  slot: PartnerTurnSlot,
  opts: { holdAll?: boolean; steerOutcome?: 'injected' | 'fallback_queued' },
): HarnessSessionHandle {
  const partnerId = request.artifact.partnerId;
  const listeners = new Set<(ev: NormalizedTurnEvent) => void>();
  let seq = 0;
  let turnIdx = 0;
  let state: 'idle' | 'running' | 'closed' = 'idle';
  let activeTurnId: string | undefined;
  const emit = (partial: Record<string, unknown>) => {
    const ev = { ...partial, seq: ++seq, sessionId, partnerId, timestamp: new Date().toISOString() } as NormalizedTurnEvent;
    for (const fn of [...listeners]) fn(ev);
  };
  const finish = (replyText = 'done') => {
    if (!activeTurnId) return;
    const turnId = activeTurnId;
    emit({ kind: 'text_delta', turnId, delta: replyText });
    state = 'idle';
    activeTurnId = undefined;
    emit({ kind: 'turn_completed', turnId, stopReason: 'end_turn', usage: { totalContextTokens: 20 } });
  };
  slot.finishCurrent = finish;
  slot.hasActiveTurn = () => state === 'running';
  return {
    sessionId,
    externalSessionId: `ext-${sessionId}`,
    partnerId,
    harness,
    snapshot: request.artifact.snapshot,
    getState: () => ({
      sessionId,
      partnerId,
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
      const turnId = input.turnId ?? `turn-${partnerId}-${++turnIdx}`;
      slot.promptHistory.push(input.text);
      state = 'running';
      activeTurnId = turnId;
      emit({ kind: 'turn_started', turnId, promptText: input.text });
      if (!opts.holdAll) finish(`ACK:${turnIdx}`);
      return { turnId };
    },
    async steer(input) {
      slot.steers.push(input.text);
      if (opts.steerOutcome === 'injected') {
        emit({ kind: 'steer_applied', turnId: activeTurnId ?? 'turn-steer', text: input.text, outcome: 'injected' });
        return { outcome: 'injected' as const };
      }
      return { outcome: 'fallback_queued' as const, reason: 'STEER_UNSUPPORTED' as const };
    },
    async updateSessionConfig() {},
    async respondPermission() {},
    async abort() {
      state = 'idle';
      activeTurnId = undefined;
    },
    async close() {
      state = 'closed';
      activeTurnId = undefined;
      listeners.clear();
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

function createRig(opts: { holdAll?: boolean; steerOutcome?: 'injected' | 'fallback_queued' } = {}) {
  const slots = new Map<string, PartnerTurnSlot>();
  let sessionSeq = 0;
  const getSlot = (partnerId: string): PartnerTurnSlot => {
    const existing = slots.get(partnerId);
    if (existing) return existing;
    const created: PartnerTurnSlot = {
      promptHistory: [],
      steers: [],
      finishCurrent: () => {
        throw new Error(`No active turn for ${partnerId}`);
      },
      hasActiveTurn: () => false,
    };
    slots.set(partnerId, created);
    return created;
  };
  const makeAdapter = (harness: HarnessId): HarnessAdapter => ({
    id: harness,
    async openSession(request: OpenPartnerSessionRequest) {
      const sessionId = request.daemonSessionId ?? `inproc-${harness}-${++sessionSeq}`;
      return openMockHandle(harness, sessionId, request, getSlot(request.artifact.partnerId), opts);
    },
  });
  return {
    adapters: { agy: makeAdapter('agy'), 'claude-code': makeAdapter('claude-code') } satisfies Partial<Record<HarnessId, HarnessAdapter>>,
    getSlot,
  };
}

async function startService(partnerIds: readonly string[], rigOpts?: Parameters<typeof createRig>[0]) {
  const ws = createWorkspace(partnerIds);
  const rig = createRig(rigOpts);
  const service = new MbotDaemonService({
    dbPath: ws.dbPath,
    stateDir: ws.stateDir,
    partnersRootDir: ws.partnersRootDir,
    workspaceRoot: ws.workspaceDir,
    adapters: rig.adapters,
    brokerMode: 'in-process',
    autoStartScheduler: false,
    seedOptionalBundled: false,
  });
  cleanups.push(() => service.close({ killSessions: true }));
  await service.reloadPartners();
  return { service, rig, ws };
}

async function waitForCondition(predicate: () => boolean, label: string, timeoutMs = 4_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  throw new Error(`Timed out waiting for: ${label}`);
}

describe('Track T105: Atomic Re-Anchor of Queued Messages on Session Entry', () => {
  it('1. 1:1 busy partner: re-anchors queued messages strictly after preceding reply and supports beforeRowId pagination', async () => {
    const { service, rig, ws } = await startService(['lead'], { holdAll: true });
    const conv = await service.createConversation({
      kind: 'dm',
      title: 'T105 DM Re-Anchor',
      cwd: ws.workspaceDir,
      members: [{ partnerId: 'lead', harness: 'claude-code', role: 'lead' }],
    });
    const events: DaemonStreamEnvelope[] = [];
    cleanups.push(service.subscribeStream((ev) => events.push(ev), { conversationId: conv.id }));

    const p1 = await service.postMessage({ conversationId: conv.id, content: 'Msg 1 initial' });
    assert.equal(p1.userMessage.meta?.queuedPending, undefined);
    const slot = rig.getSlot('lead');
    await waitForCondition(() => slot.promptHistory.length === 1 && slot.hasActiveTurn(), 'turn 1 active');

    await new Promise((r) => setTimeout(r, 15));
    const p2 = await service.postMessage({ conversationId: conv.id, content: 'Msg 2 queued' });
    await new Promise((r) => setTimeout(r, 15));
    const p3 = await service.postMessage({ conversationId: conv.id, content: 'Msg 3 queued' });

    const origP2 = service.store.getMessageById(p2.userMessage.id)!;
    const origP3 = service.store.getMessageById(p3.userMessage.id)!;
    assert.equal(origP2.meta?.queuedPending, true);
    assert.equal(origP2.meta?.queuedAt, origP2.createdAt);
    assert.equal(origP3.meta?.queuedPending, true);
    assert.equal(origP3.meta?.queuedAt, origP3.createdAt);

    // Finish Turn 1 -> Reply 1 persisted, then Msg 2 drains and re-anchors strictly after Reply 1.
    slot.finishCurrent('Reply 1');
    await waitForCondition(() => slot.promptHistory.length === 2 && slot.hasActiveTurn(), 'Msg 2 drained into Turn 2');

    const midPage = service.store.listMessagesPage({ conversationId: conv.id, limit: 20 });
    const deliveredMid = midPage.messages.filter((m) => m.meta?.queuedPending !== true);
    assert.deepEqual(
      deliveredMid.map((m) => m.content),
      ['Msg 1 initial', 'Reply 1', 'Msg 2 queued'],
    );
    const reply1 = deliveredMid[1];
    const reanchoredP2 = deliveredMid[2];
    assert.ok(reanchoredP2.rowId > reply1.rowId, `expected Msg 2 rowId (${reanchoredP2.rowId}) > Reply 1 rowId (${reply1.rowId})`);
    assert.ok(reanchoredP2.rowId > origP2.rowId, 'expected fresh monotonic rowId on re-anchor');
    assert.equal(reanchoredP2.meta?.queuedPending, undefined);
    assert.equal(reanchoredP2.meta?.queuedAt, origP2.createdAt);
    assert.equal(typeof reanchoredP2.meta?.deliveredAt, 'string');
    assert.equal(reanchoredP2.createdAt, reanchoredP2.meta?.deliveredAt);
    assert.ok(reanchoredP2.createdAt > origP2.createdAt);

    // Snapshot row_id should be relinked to new rowId.
    const snap = new TurnSnapshotStore(service.store.db).getSnapshot(conv.id, p2.userMessage.id);
    assert.equal(snap?.messageRowId, reanchoredP2.rowId);

    // Re-anchoring again is an idempotent no-op.
    assert.equal(reanchorMessageToLatest(service.store.db, service.store, { messageId: p2.userMessage.id }), null);

    // Msg 3 must STILL be queuedPending while Turn 2 is active.
    const stillQueuedP3 = service.store.getMessageById(p3.userMessage.id)!;
    assert.equal(stillQueuedP3.meta?.queuedPending, true);
    assert.equal(service.listConversationQueue(conv.id).length, 1);

    // Settle Turn 2 -> Msg 3 drains and re-anchors after Reply 2 -> settle Turn 3.
    slot.finishCurrent('Reply 2');
    await waitForCondition(() => slot.promptHistory.length === 3 && slot.hasActiveTurn(), 'Msg 3 drained into Turn 3');
    slot.finishCurrent('Reply 3');
    await waitForCondition(
      () => service.store.listMessages({ conversationId: conv.id }).length === 6,
      'all 6 messages settled',
    );

    const finalMsgs = service.store.listMessages({ conversationId: conv.id });
    assert.deepEqual(
      finalMsgs.map((m) => m.content),
      ['Msg 1 initial', 'Reply 1', 'Msg 2 queued', 'Reply 2', 'Msg 3 queued', 'Reply 3'],
    );

    // Verify beforeRowId pagination returns the exact re-anchored chronological order after reload.
    const latestPage = service.store.listMessagesPage({ conversationId: conv.id, latest: true, limit: 2 });
    assert.deepEqual(latestPage.messages.map((m) => m.content), ['Msg 3 queued', 'Reply 3']);
    assert.equal(latestPage.hasMore, true);
    const olderPage = service.store.listMessagesPage({
      conversationId: conv.id,
      beforeRowId: latestPage.oldestRowId!,
      limit: 2,
    });
    assert.deepEqual(olderPage.messages.map((m) => m.content), ['Msg 2 queued', 'Reply 2']);

    // Verify message_created SSE event emitted with re-anchored rowId.
    assert.ok(
      events.some(
        (e) =>
          e.payload.type === 'message_created' &&
          e.payload.message.id === p2.userMessage.id &&
          e.payload.message.rowId === reanchoredP2.rowId &&
          e.payload.message.meta?.queuedPending === undefined,
      ),
    );
  });

  it('2. Group coalesced wake: re-anchors pendingMessageIds in original relative order after Reply 1; steerGroupWake & mixed dispatch behave properly', async () => {
    const { service, rig, ws } = await startService(['alpha', 'beta'], { holdAll: true, steerOutcome: 'injected' });
    const conv = await service.createConversation({
      kind: 'group',
      title: 'T105 Group Wake Re-Anchor',
      replyMode: 'mentioned',
      cwd: ws.workspaceDir,
      members: [
        { partnerId: 'alpha', harness: 'claude-code', role: 'lead' },
        { partnerId: 'beta', harness: 'claude-code', role: 'specialist' },
      ],
    });

    await service.postMessage({ conversationId: conv.id, content: '@alpha initial task', mentions: ['alpha'] });
    const slotA = rig.getSlot('alpha');
    const slotB = rig.getSlot('beta');
    await waitForCondition(() => slotA.promptHistory.length === 1 && slotA.hasActiveTurn(), 'alpha turn 1 active');

    await new Promise((r) => setTimeout(r, 10));
    const g1 = await service.postMessage({ conversationId: conv.id, content: '@alpha queued group 1', mentions: ['alpha'] });
    await new Promise((r) => setTimeout(r, 10));
    const g2 = await service.postMessage({ conversationId: conv.id, content: '@alpha queued group 2', mentions: ['alpha'] });
    assert.equal(service.store.getMessageById(g1.userMessage.id)?.meta?.queuedPending, true);
    assert.equal(service.store.getMessageById(g2.userMessage.id)?.meta?.queuedPending, true);

    slotA.finishCurrent('Alpha Reply 1');
    await waitForCondition(() => slotA.promptHistory.length === 2 && slotA.hasActiveTurn(), 'alpha catch-up turn active');

    const msgsAfterDrain = service.store.listMessages({ conversationId: conv.id });
    assert.deepEqual(
      msgsAfterDrain.map((m) => m.content),
      ['@alpha initial task', 'Alpha Reply 1', '@alpha queued group 1', '@alpha queued group 2'],
    );
    const [, replyA1, reG1, reG2] = msgsAfterDrain;
    assert.ok(replyA1.rowId < reG1.rowId && reG1.rowId < reG2.rowId);
    assert.equal(reG1.meta?.queuedPending, undefined);
    assert.equal(reG2.meta?.queuedPending, undefined);
    assert.equal(reG1.meta?.queuedAt, g1.userMessage.createdAt);
    assert.equal(reG2.meta?.queuedAt, g2.userMessage.createdAt);

    // Mixed dispatch: alpha is busy (queued) AND beta is idle (woken) -> NOT marked queuedPending, retains original rowId.
    const mixed = await service.postMessage({
      conversationId: conv.id,
      content: '@alpha @beta mixed wake',
      mentions: ['alpha', 'beta'],
    });
    await waitForCondition(() => slotB.promptHistory.length === 1, 'beta woken immediately');
    const persistedMixed = service.store.getMessageById(mixed.userMessage.id)!;
    assert.equal(persistedMixed.meta?.queuedPending, undefined);
    assert.equal(persistedMixed.rowId, mixed.userMessage.rowId);

    // steerGroupWake on alpha re-anchors pending message before steer injection.
    slotB.finishCurrent('Beta done');
    const gSteer = await service.postMessage({ conversationId: conv.id, content: '@alpha steer wake', mentions: ['alpha'] });
    assert.equal(service.store.getMessageById(gSteer.userMessage.id)?.meta?.queuedPending, true);
    const steerRes = await service.steerGroupWake(conv.id, 'alpha');
    assert.equal(steerRes.promoted, true);
    const steeredMsg = service.store.getMessageById(gSteer.userMessage.id)!;
    assert.equal(steeredMsg.meta?.queuedPending, undefined);
    assert.ok(steeredMsg.rowId > gSteer.userMessage.rowId);

    slotA.finishCurrent('Alpha done');
  });

  it('3. Queue edit & cancel + group wake cancel: updates content before delivery and removes cancelled queuedPending rows cleanly', async () => {
    const { service, rig, ws } = await startService(['lead', 'beta'], { holdAll: true });
    const dmConv = await service.createConversation({
      kind: 'dm',
      title: 'T105 Edit & Cancel DM',
      cwd: ws.workspaceDir,
      members: [{ partnerId: 'lead', harness: 'claude-code', role: 'lead' }],
    });
    const events: DaemonStreamEnvelope[] = [];
    cleanups.push(service.subscribeStream((ev) => events.push(ev), { conversationId: dmConv.id }));

    await service.postMessage({ conversationId: dmConv.id, content: 'DM turn 1' });
    const slotLead = rig.getSlot('lead');
    await waitForCondition(() => slotLead.promptHistory.length === 1 && slotLead.hasActiveTurn(), 'dm turn 1 active');

    const qEdit = await service.postMessage({ conversationId: dmConv.id, content: 'original queued text' });
    const qCancel = await service.postMessage({ conversationId: dmConv.id, content: 'to be cancelled' });

    service.updateConversationQueueItem(dmConv.id, qEdit.userMessage.id, {
      recipientId: 'lead',
      text: 'edited queued text',
    });
    assert.equal(service.store.getMessageById(qEdit.userMessage.id)?.content, 'edited queued text');

    const cancelRes = service.cancelConversationQueueItem(dmConv.id, qCancel.userMessage.id, { recipientId: 'lead' });
    assert.equal(cancelRes.cancelled, true);
    assert.equal(service.store.getMessageById(qCancel.userMessage.id), undefined);
    assert.ok(
      events.some((e) => e.payload.type === 'messages_rewound' && e.payload.removedMessageIds.includes(qCancel.userMessage.id)),
    );

    slotLead.finishCurrent('DM reply 1');
    await waitForCondition(() => slotLead.promptHistory.length === 2, 'edited item drained');
    slotLead.finishCurrent('DM reply 2');
    await waitForCondition(() => service.store.listMessages({ conversationId: dmConv.id }).length === 4, 'dm settled');
    const dmMsgs = service.store.listMessages({ conversationId: dmConv.id });
    assert.deepEqual(
      dmMsgs.map((m) => m.content),
      ['DM turn 1', 'DM reply 1', 'edited queued text', 'DM reply 2'],
    );

    // Group wake cancel removes undelivered queuedPending message and emits messages_rewound.
    const grpConv = await service.createConversation({
      kind: 'group',
      title: 'T105 Group Cancel',
      replyMode: 'mentioned',
      cwd: ws.workspaceDir,
      members: [
        { partnerId: 'lead', harness: 'claude-code', role: 'lead' },
        { partnerId: 'beta', harness: 'claude-code', role: 'specialist' },
      ],
    });
    const grpEvents: DaemonStreamEnvelope[] = [];
    cleanups.push(service.subscribeStream((ev) => grpEvents.push(ev), { conversationId: grpConv.id }));

    await service.postMessage({ conversationId: grpConv.id, content: '@beta turn 1', mentions: ['beta'] });
    const slotBeta = rig.getSlot('beta');
    await waitForCondition(() => slotBeta.promptHistory.length === 1 && slotBeta.hasActiveTurn(), 'beta turn 1 active');

    const gCancel = await service.postMessage({ conversationId: grpConv.id, content: '@beta cancelled wake msg', mentions: ['beta'] });
    assert.equal(service.store.getMessageById(gCancel.userMessage.id)?.meta?.queuedPending, true);
    const grpCancelRes = service.cancelGroupWake(grpConv.id, 'beta');
    assert.equal(grpCancelRes.cancelled, true);
    assert.equal(service.store.getMessageById(gCancel.userMessage.id), undefined);
    assert.ok(
      grpEvents.some((e) => e.payload.type === 'messages_rewound' && e.payload.removedMessageIds.includes(gCancel.userMessage.id)),
    );
    slotBeta.finishCurrent('Beta reply 1');
  });

  it('4. Steer preservation & queue promote: mid-turn steer retains original rowId/createdAt while promoted-to-steer re-anchors', async () => {
    const { service, rig, ws } = await startService(['lead'], { holdAll: true, steerOutcome: 'injected' });
    const conv = await service.createConversation({
      kind: 'dm',
      title: 'T105 Steer Preservation',
      cwd: ws.workspaceDir,
      members: [{ partnerId: 'lead', harness: 'claude-code', role: 'lead' }],
    });

    await service.postMessage({ conversationId: conv.id, content: 'Turn 1' });
    const slot = rig.getSlot('lead');
    await waitForCondition(() => slot.promptHistory.length === 1 && slot.hasActiveTurn(), 'turn 1 active');

    // Direct mid-turn steer: retains original rowId and createdAt, never marked queuedPending.
    const steerPost = await service.postMessage({
      conversationId: conv.id,
      content: 'Live mid-turn steer',
      deliveryMode: 'steer',
    });
    const persistedSteer = service.store.getMessageById(steerPost.userMessage.id)!;
    assert.equal(persistedSteer.rowId, steerPost.userMessage.rowId);
    assert.equal(persistedSteer.createdAt, steerPost.userMessage.createdAt);
    assert.equal(persistedSteer.meta?.queuedPending, undefined);
    assert.equal(persistedSteer.meta?.deliveredAt, undefined);

    // Queued message promoted to immediate steer injection: re-anchors to delivery time.
    const qPromoted = await service.postMessage({ conversationId: conv.id, content: 'Promote me to steer' });
    const origPromoted = service.store.getMessageById(qPromoted.userMessage.id)!;
    assert.equal(origPromoted.meta?.queuedPending, true);
    await new Promise((r) => setTimeout(r, 15));

    const promoteRes = await service.promoteConversationQueueItem(conv.id, qPromoted.userMessage.id, { recipientId: 'lead' });
    assert.equal(promoteRes.outcome, 'injected');
    const afterPromote = service.store.getMessageById(qPromoted.userMessage.id)!;
    assert.ok(afterPromote.rowId > origPromoted.rowId);
    assert.equal(afterPromote.meta?.queuedPending, undefined);
    assert.equal(afterPromote.meta?.queuedAt, origPromoted.createdAt);
    assert.equal(afterPromote.createdAt, afterPromote.meta?.deliveredAt);

    slot.finishCurrent('Turn 1 finished');
  });
});
