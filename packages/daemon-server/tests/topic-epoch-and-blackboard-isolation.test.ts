/** Purpose: Regress per-topic epochs, lease cursors, layered blackboard reads and schema upgrades.
 * Context: Real SQLite stores with deterministic local turn and distiller inputs.
 * Usage: node --test tests/topic-epoch-and-blackboard-isolation.test.ts */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { PartnerOrchestrationHub } from '@multiagent/agent-bridge';
import { BLACKBOARD_SCHEMA_SQL, initializeBlackboardSchema } from '../src/db/blackboard-schema.ts';
import { DaemonSqliteStore } from '../src/db/sqlite-store.ts';
import { GroupBlackboardStore } from '../src/blackboard/group-blackboard-store.ts';
import { GroupAffairsStore } from '../src/blackboard/group-affairs-store.ts';
import { EpochStore } from '../src/blackboard/epoch-store.ts';
import { CompanionDistillerService } from '../src/blackboard/companion-distiller.ts';
import { assembleBlackboardOutboundPrompt, recordPostTurnEntry } from '../src/blackboard/perception-distiller.ts';
import { BlackboardCoordinator } from '../src/orchestrator/blackboard-coordinator.ts';
import { evaluatePartnerSessionLease } from '../src/orchestrator/session-lease-helper.ts';
import { createBlackboardReader } from '../src/orchestrator/runtime-mcp-host.ts';

const conversationId = 'conv-topic';
const partnerId = 'lead';
const scope = { conversationId, partnerId };
const topics = ['topic-a', 'topic-b'];

function fixture(t: TestContext, companionDistiller?: CompanionDistillerService) {
  const store = new DaemonSqliteStore(':memory:');
  t.after(() => store.close());
  const now = new Date().toISOString();
  store.createConversation({ id: conversationId, kind: 'group', title: 'Topics', replyMode: 'mentioned', cwd: '.', keepAlive: true,
    members: [{ ...scope, harness: 'agy', role: 'lead', position: 0, lastSeenSeq: 0 }], createdAt: now, updatedAt: now });
  let seq = 0;
  const root = store.appendMessage({ conversationId, streamSeq: ++seq, senderId: 'human', senderKind: 'user', content: 'shared-root' }).message;
  for (const id of topics) {
    store.createThread({ id, conversationId, threadRootId: root.id, title: id });
    store.appendMessage({ conversationId, threadId: id, streamSeq: ++seq, senderId: 'human', senderKind: 'user', content: `raw-${id}` });
  }
  const board = new GroupBlackboardStore(store.db);
  const epochs = new EpochStore(store.db);
  const affairs = new GroupAffairsStore(store.db);
  const notices: string[] = [];
  const coord = new BlackboardCoordinator({ store, blackboardStore: board, epochStore: epochs, affairsStore: affairs,
    orchestration: new PartnerOrchestrationHub(), companionDistiller,
    appendChatMessage: input => {
      if (input.clientMsgId) notices.push(input.clientMsgId);
      return store.appendMessage({ ...input, streamSeq: ++seq });
    } });
  const finish = (threadId: string | null, tokens: number) => coord.recordTurnCompletion({ ...scope, threadId,
    settled: null, harness: 'agy', replyText: `reply-${threadId ?? 'main'}`, suppressedNoReply: false, usage: { totalContextTokens: tokens } });
  return { board, epochs, coord, finish, notices, store, affairs };
}

test('main and two topics share only main background, including hot deltas, raw lookup, search and pagination', async t => {
  const { board } = fixture(t);
  const append = (summary: string, threadId?: string) => board.appendEntry({ conversationId, actorId: 'user', threadId, summary });
  append('shared-1');
  const a = append('private-A', topics[0]);
  append('private-B', topics[1]);
  append('shared-2');
  const messages = (threadId?: string) => board.listEntries(conversationId, { threadId }).map(e => e.summary);
  assert.deepEqual(messages(), ['shared-1', 'shared-2']);
  assert.deepEqual(messages('   '), messages());
  assert.deepEqual(messages(topics[0]), ['shared-1', 'private-A', 'shared-2']);
  assert.deepEqual(messages(topics[1]), ['shared-1', 'private-B', 'shared-2']);
  assert.deepEqual(board.listEntriesSince(conversationId, 1, topics[1]).map(e => e.entrySeq), [3, 4]);
  assert.equal(board.getRawEntry(conversationId, a.id), undefined);
  assert.equal(board.getRawEntry(conversationId, 'E-2', topics[1]), undefined);
  assert.equal(board.getRawEntry(conversationId, 'E-2', topics[0])?.threadId, topics[0]);
  assert.equal(board.pageEntries(conversationId, { limit: 1, threadId: topics[0] }).total, 3);
  assert.deepEqual(board.searchBlackboard('private', { conversationId }).entries, []);
  const reader = createBlackboardReader(board, undefined, { conversationId, threadId: topics[0] });
  assert.deepEqual((await reader.search({ conversationId, query: 'private' })).entries.map(e => e.seq), [2]);
  for (const threadId of [null, ...topics]) {
    board.upsertCursor({ ...scope, threadId, lastSeenEntrySeq: 1, estimatedTokens: 42 });
    const result = assembleBlackboardOutboundPrompt({ ...scope, threadId, store: board, userText: 'next', hasActiveEngineSession: true });
    assert.equal(result.mode, 'delta');
    assert.equal(result.prompt.includes('private-A'), threadId === topics[0]);
    assert.equal(result.prompt.includes('private-B'), threadId === topics[1]);
    assert.match(result.prompt, /shared-2/);
    assert.doesNotMatch(result.prompt, /shared-1/);
  }
});

test('concurrent 160K rotations, notices, handoff claims and harness switches stay in their originating topics', async t => {
  const { board, epochs, coord, finish, notices } = fixture(t);
  finish(null, 1100);
  const main = epochs.getActiveEpoch(conversationId, partnerId);
  const cursor = board.getCursor(conversationId, partnerId);
  await Promise.all(topics.map(async threadId => finish(threadId, 160_000)));
  await coord.awaitPendingRollovers(conversationId);
  assert.equal(new Set(notices).size, 2);
  for (const threadId of topics) {
    const other = topics.find(id => id !== threadId)!;
    const history = epochs.listEpochs(conversationId, partnerId, threadId);
    assert.deepEqual(history.map(e => [e.epochNo, e.contextTokens]), [[0, 160000], [1, 0]]);
    assert.equal(board.getCursor(conversationId, partnerId, threadId)?.estimatedTokens, 0);
    const handoff = coord.assembleOutboundPromptWithMeta({ ...scope, threadId, userText: 'next', deferHandoffCommit: true });
    assert.ok(handoff.handoffInjected && handoff.handoffClaimToken);
    assert.ok(handoff.prompt.includes(`reply-${threadId}`));
    assert.ok(handoff.prompt.includes(`raw-${threadId}`));
    assert.ok(handoff.prompt.includes('shared-root'));
    assert.ok(!handoff.prompt.includes(other));
    assert.ok(coord.commitEpochHandoffDelivery(handoff.epochId, handoff.handoffClaimToken));
  }
  const beforeB = epochs.getActiveEpoch(conversationId, partnerId, topics[1]);
  const switched = await coord.rotateScopeEpochForHarnessSwitch({ ...scope, threadId: topics[0], previousHarness: 'agy', nextHarness: 'claude-code' });
  assert.equal(switched.nextEpoch.epochNo, 2);
  assert.equal(switched.nextEpoch.harness, 'claude-code');
  assert.equal(board.getGroupLeaseEpoch(conversationId, topics[0]), 1);
  assert.equal(board.getGroupLeaseEpoch(conversationId, topics[1]), 0);
  assert.deepEqual(epochs.getActiveEpoch(conversationId, partnerId, topics[1]), beforeB);
  assert.deepEqual(epochs.getActiveEpoch(conversationId, partnerId), main);
  assert.deepEqual(board.getCursor(conversationId, partnerId), cursor);
  assert.deepEqual(board.listCursors(conversationId), [cursor]);
  assert.equal(board.getGroupLeaseEpoch(conversationId), 0);
  finish(null, 160000);
  await coord.awaitPendingRollovers(conversationId);
  assert.ok(notices.includes(`epoch-rollover:${conversationId}:${partnerId}:1`));
});

test('lease checks and explicit compaction only affect the requested scope', async t => {
  const { board, coord, epochs, finish } = fixture(t);
  finish(null, 90);
  finish(topics[0], 130000);
  finish(topics[1], 60);
  const lease = (threadId?: string) => evaluatePartnerSessionLease({ ...scope, threadId, blackboardStore: board,
    currentRuntimeEpochSha256: 'same', harness: 'agy', effectiveCwd: process.cwd(), leasePolicy: { tokenWatermark: 120000 },
    cached: { state: 'idle', harness: 'agy', cwd: process.cwd(), runtimeEpochSha256: 'same' } });
  assert.equal(lease().action, 'reuse_hot_lease');
  assert.equal(lease(topics[0]).action, 'rotate_lease');
  assert.equal(lease(topics[1]).action, 'reuse_hot_lease');
  const main = board.listEntries(conversationId);
  const b = board.listCursors(conversationId, topics[1]);
  await coord.handleCompactOrLearnCommand(conversationId, topics[0]);
  assert.deepEqual(board.listEntries(conversationId), main);
  assert.deepEqual(board.listCursors(conversationId, topics[1]), b);
  assert.equal(epochs.getActiveEpoch(conversationId, partnerId)?.epochNo, 0);
  assert.equal(epochs.getActiveEpoch(conversationId, partnerId, topics[0])?.epochNo, 1);
  assert.equal(epochs.getActiveEpoch(conversationId, partnerId, topics[1])?.epochNo, 0);
  assert.equal(board.listEntries(conversationId, { threadId: topics[0], ownOnly: true })[0].archived, true);
});

test('late Beat2 callbacks persist rich entries and token cursors in separate lanes', async t => {
  const sessions = new Set<string>();
  const distiller = new CompanionDistillerService({ runner: { async runTurn(input) {
    sessions.add(input.conversationId);
    const fact = input.prompt.includes('reply-topic-a') ? 'fact-A' : 'fact-B';
    return { companionSessionId: `s-${sessions.size}`, outputText: JSON.stringify({ fact, inferredIntent: 'test', anchors: [] }), estimatedTokens: 50 };
  } } });
  const { board, coord, finish } = fixture(t, distiller);
  finish(topics[0], 125);
  finish(topics[1], 250);
  await coord.awaitPendingRollovers(conversationId);
  assert.equal(sessions.size, 2);
  assert.equal(board.listEntries(conversationId).length, 0);
  for (const [i, threadId] of topics.entries()) {
    const entries = board.listEntries(conversationId, { threadId });
    assert.equal(entries.length, 1);
    assert.match(entries[0].summary, i ? /fact-B/ : /fact-A/);
    assert.equal(board.getCursor(conversationId, partnerId, threadId)?.estimatedTokens, i ? 250 : 125);
    assert.equal(board.getCursor(conversationId, partnerId, threadId)?.lastSeenEntrySeq, entries[0].entrySeq);
  }
});

test('legacy SQLite upgrade is repeatable, backs up the file and preserves all non-target values', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'topic-legacy-'));
  const file = path.join(dir, 'legacy.sqlite');
  const db = new DatabaseSync(file);
  t.after(() => { db.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const oldSchema = BLACKBOARD_SCHEMA_SQL.replaceAll('  thread_id TEXT,', '');
  db.exec(`BEGIN; ${oldSchema}
    INSERT INTO session_epochs (id, conversation_id, partner_id, epoch_no, context_tokens, created_at)
      VALUES ('epoch', 'conv-topic', 'lead', 3, 456, 't');
    INSERT INTO group_blackboard_entries (id, conversation_id, entry_seq, actor_id, summary, created_at)
      VALUES ('entry', 'conv-topic', 7, 'lead', 'legacy', 't');
    INSERT INTO partner_group_cursors (conversation_id, partner_id, last_seen_entry_seq, lease_epoch, estimated_tokens)
      VALUES ('conv-topic', 'lead', 7, 3, 456);
    COMMIT;`);
  const tables = ['session_epochs', 'group_blackboard_entries', 'partner_group_cursors'];
  const before = tables.map(name => db.prepare(`SELECT * FROM ${name}`).all());
  initializeBlackboardSchema(db);
  initializeBlackboardSchema(db);
  const backup = fs.readdirSync(dir).filter(n => n.startsWith('legacy.sqlite.bak.'));
  assert.equal(backup.length, 1);
  const snapshot = new DatabaseSync(path.join(dir, backup[0]), { readOnly: true });
  try {
    tables.forEach((name, index) => {
      const cols = Object.keys(before[index][0]);
      assert.ok(!cols.includes('thread_id'));
      assert.deepEqual(snapshot.prepare(`SELECT * FROM ${name}`).all(), before[index]);
      assert.deepEqual(db.prepare(`SELECT ${cols.join(',')} FROM ${name} WHERE thread_id IS NULL`).all(), before[index]);
    });
  } finally { snapshot.close(); }
  const board = new GroupBlackboardStore(db);
  const epochs = new EpochStore(db);
  assert.equal(epochs.getActiveEpoch(conversationId, partnerId)?.epochNo, 3);
  assert.equal(epochs.ensureActiveEpoch(conversationId, partnerId, 0, 'agy', topics[0]).epochNo, 0);
  recordPostTurnEntry(board, { conversationId, threadId: topics[0], actorId: partnerId, summary: 'new', rawBytes: 3, updateCursorPartnerId: partnerId });
  assert.equal(board.getCursor(conversationId, partnerId)?.estimatedTokens, 456);
  assert.equal(board.listEntries(conversationId).length, 1);
  assert.equal(board.listEntries(conversationId, { threadId: topics[0] }).length, 2);
  assert.equal(db.prepare('PRAGMA integrity_check').get()?.integrity_check, 'ok');
});
