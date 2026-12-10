/**
 * Purpose: Track T72 Part A tests for deferred message_created broadcast, pre-dispatch rollback, and GroupWake pendingMessageIds.
 * Context: Verifies post-message-pipeline.ts, ConversationCoordinator, and GroupWakeCoalescer SQLite migration/FIFO tracking.
 * Exports/Usage: Executed via `node --test packages/daemon-server/tests/t72-deferred-dispatch-and-group-pending.test.ts`.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), @multiagent/agent-bridge/contracts, and ../src/index.ts.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, it } from 'node:test';
import type {
  HarnessAdapter,
  HarnessId,
  HarnessSessionHandle,
  NormalizedTurnEvent,
  OpenPartnerSessionRequest,
} from '@multiagent/agent-bridge/contracts';
import {
  GroupWakeCoalescer,
  MbotDaemonService,
  type DaemonStreamEnvelope,
  type GroupWakeRecord,
} from '../src/index.ts';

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
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mbot-t72-test-'));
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
    emit({ kind: 'turn_completed', turnId, stopReason: 'end_turn', usage: { totalContextTokens: 24 } });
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

describe('Track T72 Part A: Deferred message_created broadcast & rollback', () => {
  it('Test 1: emits ZERO message_created while pre-turn perception is pending, then emits message_created strictly before turn_started', async () => {
    const { service, ws } = await startService(['lead']);
    const conv = await service.createConversation({
      kind: 'dm',
      title: 'Deferred Broadcast DM',
      cwd: ws.workspaceDir,
      members: [{ partnerId: 'lead', harness: 'claude-code', role: 'lead' }],
    });

    const events: DaemonStreamEnvelope[] = [];
    const unsubscribe = service.subscribeStream((env) => events.push(env), { conversationId: conv.id });
    cleanups.push(unsubscribe);

    let markEntered!: () => void;
    const perceptionEntered = new Promise<void>((resolve) => {
      markEntered = resolve;
    });
    let releasePerception!: () => void;
    const perceptionGate = new Promise<void>((resolve) => {
      releasePerception = resolve;
    });

    const blackboard = service.coordinator.blackboard;
    const originalPerception = blackboard.runPreTurnPerception.bind(blackboard);
    blackboard.runPreTurnPerception = async (input) => {
      markEntered();
      await perceptionGate;
      return originalPerception(input);
    };

    const postPromise = service.postMessage({
      conversationId: conv.id,
      content: 'Deferred broadcast test message',
    });

    await perceptionEntered;
    await new Promise((resolve) => setTimeout(resolve, 40));

    assert.equal(
      events.filter((e) => e.payload.type === 'message_created').length,
      0,
      'must emit zero message_created events while perception is pending',
    );
    assert.equal(
      events.filter((e) => e.payload.type === 'turn_event' && e.payload.event.kind === 'turn_started').length,
      0,
      'must emit zero turn_started events while perception is pending',
    );

    releasePerception();
    const { userMessage } = await postPromise;

    await waitForCondition(
      () => events.some((e) => e.payload.type === 'turn_event' && e.payload.event.kind === 'turn_started'),
      'turn_started emitted after dispatch commit',
    );

    const msgCreatedIdx = events.findIndex(
      (e) => e.payload.type === 'message_created' && e.payload.message.id === userMessage.id,
    );
    const turnStartedIdx = events.findIndex(
      (e) => e.payload.type === 'turn_event' && e.payload.event.kind === 'turn_started',
    );
    assert.ok(msgCreatedIdx >= 0, 'message_created event must be emitted after perception resolves');
    assert.ok(turnStartedIdx >= 0, 'turn_started event must be emitted');
    assert.ok(msgCreatedIdx < turnStartedIdx, `expected message_created (${msgCreatedIdx}) strictly before turn_started (${turnStartedIdx})`);
  });

  it('Test 2: rolls back uncommitted user message on pre-dispatch perception failure with zero message_created emitted', async () => {
    const { service, ws } = await startService(['lead']);
    const conv = await service.createConversation({
      kind: 'dm',
      title: 'Rollback On Failure DM',
      cwd: ws.workspaceDir,
      members: [{ partnerId: 'lead', harness: 'claude-code', role: 'lead' }],
    });

    const events: DaemonStreamEnvelope[] = [];
    const unsubscribe = service.subscribeStream((env) => events.push(env), { conversationId: conv.id });
    cleanups.push(unsubscribe);

    const blackboard = service.coordinator.blackboard;
    blackboard.runPreTurnPerception = async () => {
      throw new Error('synthetic pre-turn perception failure');
    };

    await assert.rejects(
      () =>
        service.postMessage({
          conversationId: conv.id,
          content: 'This message should roll back cleanly',
          clientMsgId: 'cmsg-t72-rollback-1',
        }),
      /synthetic pre-turn perception failure/,
    );

    assert.equal(
      events.filter((e) => e.payload.type === 'message_created').length,
      0,
      'must emit zero message_created SSE events on pre-dispatch failure',
    );
    assert.deepEqual(service.listMessages({ conversationId: conv.id }), []);
    assert.equal(service.store.getMessageByClientMsgId(conv.id, 'cmsg-t72-rollback-1'), undefined);
    const rowCount = service.store.db
      .prepare('SELECT COUNT(*) AS cnt FROM messages WHERE conversation_id = ?')
      .get(conv.id) as { cnt: number };
    assert.equal(rowCount.cnt, 0);
  });
});

describe('Track T72 Part A: GroupWakeCoalescer pendingMessageIds migration & group coalescing', () => {
  it('Test 3: idempotently migrates legacy group_pending_wakes table and falls back to [latestUserMessageId]', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mbot-t72-legacy-wake-'));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    const dbPath = path.join(dir, 'legacy-wakes.sqlite');

    const db = new DatabaseSync(dbPath);
    cleanups.push(() => {
      if (db.isOpen) db.close();
    });
    db.exec(`
      CREATE TABLE group_pending_wakes (
        wake_key TEXT PRIMARY KEY,
        conversation_id TEXT NOT NULL,
        thread_id TEXT,
        partner_id TEXT NOT NULL,
        latest_user_message_id TEXT NOT NULL,
        count INTEGER NOT NULL,
        latest_content_preview TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `);
    db.prepare(
      `INSERT INTO group_pending_wakes (
        wake_key, conversation_id, thread_id, partner_id,
        latest_user_message_id, count, latest_content_preview, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run('conv-legacy::root::alpha', 'conv-legacy', null, 'alpha', 'msg-legacy-1', 2, 'Legacy preview', '2026-12-08T10:00:00.000Z');

    const coalescer1 = new GroupWakeCoalescer({ db });
    const cols = db.prepare('PRAGMA table_info(group_pending_wakes)').all() as Array<{ name?: string }>;
    assert.ok(cols.some((c) => c.name === 'pending_message_ids_json'));

    const hydrated1 = coalescer1.getPendingWake('conv-legacy', null, 'alpha');
    assert.ok(hydrated1);
    assert.deepEqual(hydrated1.pendingMessageIds, ['msg-legacy-1']);

    // Idempotent re-initialization and malformed JSON fallback.
    db.prepare('UPDATE group_pending_wakes SET pending_message_ids_json = ? WHERE wake_key = ?').run(
      '{malformed-json',
      'conv-legacy::root::alpha',
    );
    const coalescer2 = new GroupWakeCoalescer({ db });
    const hydrated2 = coalescer2.getPendingWake('conv-legacy', null, 'alpha');
    assert.ok(hydrated2);
    assert.deepEqual(hydrated2.pendingMessageIds, ['msg-legacy-1']);
    assert.deepEqual(coalescer2.listAllPendingWakes()[0]?.pendingMessageIds, ['msg-legacy-1']);
  });

  it('Test 4: tracks multiple coalesced group message IDs in FIFO order in group_wake_updated SSE and clears on drain, steer, and cancel', async () => {
    const { service, rig, ws } = await startService(['partner-a', 'partner-b'], {
      holdAll: true,
      steerOutcome: 'injected',
    });
    const conv = await service.createConversation({
      kind: 'group',
      title: 'Pending IDs Group',
      replyMode: 'mentioned',
      cwd: ws.workspaceDir,
      members: [
        { partnerId: 'partner-a', harness: 'claude-code', role: 'lead' },
        { partnerId: 'partner-b', harness: 'claude-code', role: 'specialist' },
      ],
    });

    const wakeSnapshots: GroupWakeRecord[][] = [];
    const unsubscribe = service.subscribeStream(
      (env) => {
        if (env.payload.type === 'group_wake_updated') wakeSnapshots.push(env.payload.wakes);
      },
      { conversationId: conv.id },
    );
    cleanups.push(unsubscribe);

    // Phase A: 2 coalesced messages -> drain on settle.
    await service.postMessage({ conversationId: conv.id, content: '@partner-a turn 1', mentions: ['partner-a'] });
    const slotA = rig.getSlot('partner-a');
    await waitForCondition(() => slotA.promptHistory.length === 1 && slotA.hasActiveTurn(), 'partner-a busy turn 1');

    const p1 = await service.postMessage({ conversationId: conv.id, content: '@partner-a queued 1', mentions: ['partner-a'] });
    const p2 = await service.postMessage({ conversationId: conv.id, content: '@partner-a queued 2', mentions: ['partner-a'] });

    const expectedIdsA = [p1.userMessage.id, p2.userMessage.id];
    const latestWakeA = wakeSnapshots.at(-1)?.[0];
    assert.ok(latestWakeA, 'expected group_wake_updated SSE snapshot');
    assert.equal(latestWakeA.count, 2);
    assert.deepEqual(latestWakeA.pendingMessageIds, expectedIdsA);
    assert.deepEqual(service.listGroupWakes(conv.id)[0]?.pendingMessageIds, expectedIdsA);

    slotA.finishCurrent('Turn 1 done');
    await waitForCondition(() => slotA.promptHistory.length === 2 && slotA.hasActiveTurn(), 'partner-a catch-up drain');
    assert.deepEqual(service.listGroupWakes(conv.id), []);
    assert.deepEqual(wakeSnapshots.at(-1), []);

    // Phase B: 2 coalesced messages while catch-up turn is busy -> steer clears cleanly.
    const p3 = await service.postMessage({ conversationId: conv.id, content: '@partner-a steer 1', mentions: ['partner-a'] });
    const p4 = await service.postMessage({ conversationId: conv.id, content: '@partner-a steer 2', mentions: ['partner-a'] });
    assert.deepEqual(service.listGroupWakes(conv.id)[0]?.pendingMessageIds, [p3.userMessage.id, p4.userMessage.id]);

    const steerRes = await service.steerGroupWake(conv.id, 'partner-a');
    assert.equal(steerRes.promoted, true);
    assert.deepEqual(steerRes.wakes, []);
    assert.deepEqual(service.listGroupWakes(conv.id), []);
    assert.deepEqual(wakeSnapshots.at(-1), []);

    // Phase C: 2 coalesced messages while still busy -> cancel clears cleanly.
    const p5 = await service.postMessage({ conversationId: conv.id, content: '@partner-a cancel 1', mentions: ['partner-a'] });
    const p6 = await service.postMessage({ conversationId: conv.id, content: '@partner-a cancel 2', mentions: ['partner-a'] });
    assert.deepEqual(service.listGroupWakes(conv.id)[0]?.pendingMessageIds, [p5.userMessage.id, p6.userMessage.id]);

    const cancelRes = service.cancelGroupWake(conv.id, 'partner-a');
    assert.equal(cancelRes.cancelled, true);
    assert.deepEqual(cancelRes.wakes, []);
    assert.deepEqual(service.listGroupWakes(conv.id), []);
    assert.deepEqual(wakeSnapshots.at(-1), []);

    slotA.finishCurrent('Done');
  });
});
