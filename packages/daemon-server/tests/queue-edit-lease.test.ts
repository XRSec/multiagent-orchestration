/**
 * Purpose: Unit and integration tests for QueueEditLeaseRegistry and ConversationHistoryService edit-lease drain pausing.
 * Context: Verifies editing a queued message blocks premature dispatch of stale text and resumes drain on save, cancel, delete, or TTL expiry.
 * Exports/Usage: Executed via `node --test packages/daemon-server/tests/queue-edit-lease.test.ts`.
 * Prerequisites: node:test, node:assert/strict, ../src/orchestrator/queue-edit-lease.ts, ../src/orchestrator/conversation-history-service.ts.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { PartnerOrchestrationHub } from '@multiagent/agent-bridge';
import { DaemonSqliteStore, buildScopeKey } from '../src/db/sqlite-store.ts';
import { TurnSnapshotStore } from '../src/db/turn-snapshot-store.ts';
import { ConversationHistoryService } from '../src/orchestrator/conversation-history-service.ts';
import { QueueEditLeaseRegistry } from '../src/orchestrator/queue-edit-lease.ts';
import type { PartnerSessionPool } from '../src/orchestrator/session-pool.ts';
import type { BlackboardCoordinator } from '../src/orchestrator/blackboard-coordinator.ts';

function makeTempDb(t: test.TestContext): DaemonSqliteStore {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mbot-edit-lease-'));
  const store = new DaemonSqliteStore(path.join(dir, 'daemon.sqlite'));
  t.after(() => {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return store;
}

function createHarness(t: test.TestContext) {
  const store = makeTempDb(t);
  const nowIso = new Date().toISOString();
  const conv = store.createConversation({
    id: 'conv-lease-1',
    kind: 'dm',
    title: 'Queue Lease DM',
    cwd: process.cwd(),
    keepAlive: true,
    replyMode: 'all',
    createdAt: nowIso,
    updatedAt: nowIso,
    members: [{ conversationId: 'conv-lease-1', partnerId: 'lead', harness: 'agy', role: 'lead', position: 0, lastSeenSeq: 0 }],
  });
  const orchestration = new PartnerOrchestrationHub();
  const scopeKey = buildScopeKey(conv.id, null, 'lead');
  let idle = false;
  const drainedTexts: string[] = [];

  const sessionPool = {
    orchestration,
    drainScopeIfIdle(key: string) {
      if (!idle || key !== scopeKey) return false;
      const drained = orchestration.drainNextForRecipient(key);
      if (!drained) return false;
      drainedTexts.push(drained.message.text);
      return true;
    },
    listActiveTurnSnapshots: () => [],
    closeScopeSession: async () => {},
    clearScopeExternalSessionBinding: () => {},
  } as unknown as PartnerSessionPool;

  const history = new ConversationHistoryService({
    store,
    sessionPool,
    blackboard: {} as BlackboardCoordinator,
    snapshotStore: new TurnSnapshotStore(store.db),
    snapshotService: {} as never,
    emitStreamEvent: () => ({ seq: 0, timestamp: nowIso, conversationId: conv.id, payload: { type: 'conversation_upserted', conversation: conv } }),
  });

  const enqueue = async (text: string): Promise<string> => {
    const res = await orchestration.sendMessage({
      recipientId: scopeKey,
      text,
      deliveryMode: 'queue',
      provenance: { callerId: 'user', callerKind: 'lead', attested: true },
    });
    assert.ok(res.queuedMessageId);
    return res.queuedMessageId;
  };

  return {
    store,
    conv,
    orchestration,
    scopeKey,
    history,
    drainedTexts,
    enqueue,
    setIdle(next: boolean) {
      idle = next;
    },
  };
}

test('QueueEditLeaseRegistry pauses drain until release, item removal, or TTL expiration', async () => {
  let now = 10_000;
  const releasedScopes: string[] = [];
  const registry = new QueueEditLeaseRegistry({
    now: () => now,
    onReleased: (scopeKey) => releasedScopes.push(scopeKey),
  });

  const lease = registry.acquire('s1', 'm1', 1_000);
  assert.equal(lease.acquired, true);
  assert.equal(registry.isDrainPaused('s1', [{ messageId: 'm1' }]), true);
  assert.equal(registry.isDrainPaused('s1', [{ messageId: 'm2' }]), false, 'disappeared item must not hold lease');

  registry.acquire('s1', 'm1', 1_000);
  assert.equal(registry.release('s1', 'other-id'), false);
  assert.equal(registry.isDrainPaused('s1', [{ messageId: 'm1' }]), true);

  assert.equal(registry.release('s1', 'm1'), true);
  assert.equal(registry.isDrainPaused('s1', [{ messageId: 'm1' }]), false);
  assert.deepEqual(releasedScopes, ['s1']);

  registry.acquire('s2', 'm2', 1_000);
  now += 1_001;
  assert.equal(registry.isDrainPaused('s2', [{ messageId: 'm2' }]), false, 'expired lease must auto-clear');
  registry.dispose();
});

test('editing queued head pauses drain when active turn finishes, then dispatches edited text on save', async (t) => {
  const { conv, orchestration, scopeKey, history, drainedTexts, enqueue, setIdle } = createHarness(t);

  const messageId = await enqueue('Old stale prompt');

  // User starts editing q while the previous turn is still running.
  const lease = history.acquireQueueEditLease(conv.id, messageId, { recipientId: 'lead', threadId: null });
  assert.equal(lease.acquired, true);

  // Previous turn settles and session tries to drain next queued item.
  setIdle(true);
  const drainedDuringEdit = orchestration.drainNextForRecipient(scopeKey);
  assert.equal(drainedDuringEdit, undefined, 'must NOT dispatch old text while user holds edit lease');
  assert.deepEqual(drainedTexts, []);

  // User clicks Save with updated text -> saves new text, releases lease, and immediately dispatches NEW text.
  const updated = history.updateConversationQueueItem(conv.id, messageId, {
    recipientId: 'lead',
    threadId: null,
    text: 'New edited prompt',
  });
  assert.equal(updated.item.text, 'New edited prompt');
  assert.equal(updated.items.length, 0, 'post-save items snapshot reflects immediate drain');
  assert.deepEqual(drainedTexts, ['New edited prompt']);
});

test('cancelling edit lease resumes original queued item when session became idle during edit', async (t) => {
  const { conv, orchestration, scopeKey, history, drainedTexts, enqueue, setIdle } = createHarness(t);

  const messageId = await enqueue('Original prompt');

  assert.equal(history.acquireQueueEditLease(conv.id, messageId, { recipientId: 'lead' }).acquired, true);
  setIdle(true);
  assert.equal(orchestration.drainNextForRecipient(scopeKey), undefined);

  const rel = history.releaseQueueEditLease(conv.id, messageId, { recipientId: 'lead' });
  assert.equal(rel.released, true);
  assert.deepEqual(drainedTexts, ['Original prompt']);
});

test('cancelling edited item releases lease and resumes next queued item; missing item acquire returns acquired:false', async (t) => {
  const { conv, orchestration, scopeKey, history, drainedTexts, enqueue, setIdle } = createHarness(t);

  const q1Id = await enqueue('First');
  await enqueue('Second');

  assert.equal(history.acquireQueueEditLease(conv.id, 'missing-msg', { recipientId: 'lead' }).acquired, false);
  assert.equal(history.acquireQueueEditLease(conv.id, q1Id, { recipientId: 'lead' }).acquired, true);

  setIdle(true);
  assert.equal(orchestration.drainNextForRecipient(scopeKey), undefined);

  history.cancelConversationQueueItem(conv.id, q1Id, { recipientId: 'lead' });
  assert.deepEqual(drainedTexts, ['Second']);
});
