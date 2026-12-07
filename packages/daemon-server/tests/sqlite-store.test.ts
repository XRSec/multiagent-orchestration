/**
 * Purpose: Persistence and WAL durability integration tests for DaemonSqliteStore.
 * Context: Verifies partners, conversations, isolated topic threads, idempotent messages, tickets, handoffs, routines, and stream replay.
 * Exports/Usage: Executed via `node --test tests/sqlite-store.test.ts` or `npm --prefix packages/daemon-server run verify`.
 * Prerequisites: Node >= 22.18.0 with built-in node:sqlite and node:test.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { DaemonSqliteStore, buildScopeKey } from '../src/index.ts';

const tempDirs: string[] = [];

function createTempDbPath(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mbot-sqlite-test-'));
  tempDirs.push(dir);
  return path.join(dir, 'daemon.sqlite');
}

function seedPartner(store: DaemonSqliteStore, partnerId: string) {
  return store.upsertPartner({
    partnerId,
    name: partnerId,
    description: `Test partner ${partnerId}`,
    defaultHarness: 'agy',
    modelTier: 'flash',
    allowedTools: ['read_file'],
    skills: [],
    mcpServers: [],
    runtimeEpochSha256: `sha_${partnerId}`,
    updatedAt: '2026-01-01T00:00:00.000Z',
  });
}

function seedConversation(store: DaemonSqliteStore, id = 'conv_1') {
  seedPartner(store, 'alpha');
  return store.createConversation({
    id,
    kind: 'dm',
    title: 'Alpha DM',
    replyMode: 'all',
    cwd: '/tmp/workspace',
    keepAlive: true,
    members: [
      { conversationId: id, partnerId: 'alpha', harness: 'agy', role: 'lead', position: 0, lastSeenSeq: 0 },
    ],
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  });
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('DaemonSqliteStore WAL persistence and domain invariants', () => {
  it('persists WAL data and replays stream events across close and reopen', () => {
    const dbPath = createTempDbPath();
    const store1 = new DaemonSqliteStore(dbPath);
    try {
      const modeRow = store1.db.prepare('PRAGMA journal_mode').get() as { journal_mode?: string };
      assert.equal(modeRow.journal_mode?.toLowerCase(), 'wal');

      seedConversation(store1, 'conv_wal');
      const rootMsg = store1.appendMessage({
        id: 'msg_root',
        streamSeq: 1,
        conversationId: 'conv_wal',
        senderKind: 'user',
        senderId: 'user',
        content: 'Root topic prompt',
      }).message;
      const ev1 = store1.appendStreamEvent({
        conversationId: 'conv_wal',
        payload: { type: 'message_created', message: rootMsg },
      });
      const ev2 = store1.appendStreamEvent({
        conversationId: 'conv_wal',
        payload: { type: 'partner_skipped', partnerId: 'alpha', reason: 'not_mentioned' },
      });
      assert.equal(ev1.seq, 1);
      assert.equal(ev2.seq, 2);
    } finally {
      store1.close();
    }

    const store2 = new DaemonSqliteStore(dbPath);
    try {
      assert.equal(store2.listPartners().length, 1);
      assert.equal(store2.getConversation('conv_wal')?.title, 'Alpha DM');
      assert.equal(store2.getLatestStreamSeq(), 2);

      const replayed = store2.listStreamEventsAfter(1);
      assert.equal(replayed.length, 1);
      assert.equal(replayed[0].seq, 2);
      assert.equal(replayed[0].isReplay, true);
      assert.deepEqual(replayed[0].payload, {
        type: 'partner_skipped',
        partnerId: 'alpha',
        reason: 'not_mentioned',
      });
    } finally {
      store2.close();
    }
  });

  it('enforces clientMsgId idempotency per conversation', () => {
    const store = new DaemonSqliteStore(':memory:');
    try {
      seedConversation(store, 'conv_a');
      seedConversation(store, 'conv_b');

      const first = store.appendMessage({
        streamSeq: 1,
        conversationId: 'conv_a',
        senderKind: 'user',
        senderId: 'user',
        content: 'Hello once',
        clientMsgId: 'client-123',
      });
      assert.equal(first.deduplicated, false);

      const duplicate = store.appendMessage({
        streamSeq: 2,
        conversationId: 'conv_a',
        senderKind: 'user',
        senderId: 'user',
        content: 'Hello again',
        clientMsgId: 'client-123',
      });
      assert.equal(duplicate.deduplicated, true);
      assert.equal(duplicate.message.id, first.message.id);
      assert.equal(duplicate.message.content, 'Hello once');

      const otherConv = store.appendMessage({
        streamSeq: 3,
        conversationId: 'conv_b',
        senderKind: 'user',
        senderId: 'user',
        content: 'Same clientMsgId in conv_b',
        clientMsgId: 'client-123',
      });
      assert.equal(otherConv.deduplicated, false);
      assert.notEqual(otherConv.message.id, first.message.id);
    } finally {
      store.close();
    }
  });

  it('validates threadRootId and isolates main-chat vs thread messages', () => {
    const store = new DaemonSqliteStore(':memory:');
    try {
      seedConversation(store, 'conv_1');
      seedConversation(store, 'conv_2');

      const msgConv1 = store.appendMessage({
        id: 'msg_1',
        streamSeq: 1,
        conversationId: 'conv_1',
        senderKind: 'user',
        senderId: 'user',
        content: 'Main chat message',
      }).message;

      assert.throws(
        () => store.createThread({ conversationId: 'conv_1', threadRootId: 'missing_msg', title: 'Bad' }),
        /does not belong to conversation/,
      );
      assert.throws(
        () => store.createThread({ conversationId: 'conv_2', threadRootId: 'msg_1', title: 'Cross-conv' }),
        /does not belong to conversation/,
      );

      const thread = store.createThread({
        id: 'thr_1',
        conversationId: 'conv_1',
        threadRootId: msgConv1.id,
        title: 'Deep Dive',
      });
      assert.equal(thread.threadRootId, 'msg_1');
      assert.equal(buildScopeKey('conv_1', null, 'alpha'), 'conv_1::main::alpha');
      assert.equal(buildScopeKey('conv_1', 'thr_1', 'alpha'), 'conv_1::thread:thr_1::alpha');

      store.appendMessage({
        id: 'msg_thr_1',
        streamSeq: 2,
        conversationId: 'conv_1',
        threadId: 'thr_1',
        senderKind: 'partner',
        senderId: 'alpha',
        content: 'Thread reply',
      });

      assert.throws(
        () =>
          store.appendMessage({
            streamSeq: 3,
            conversationId: 'conv_2',
            threadId: 'thr_1',
            senderKind: 'user',
            senderId: 'user',
            content: 'Wrong conv thread',
          }),
        /does not belong to conversation/,
      );

      const mainMsgs = store.listMessages({ conversationId: 'conv_1', threadId: null });
      const threadMsgs = store.listMessages({ conversationId: 'conv_1', threadId: 'thr_1' });
      assert.deepEqual(mainMsgs.map((m) => m.id), ['msg_1']);
      assert.deepEqual(threadMsgs.map((m) => m.id), ['msg_thr_1']);
    } finally {
      store.close();
    }
  });

  it('persists permission_tickets, task_handoffs, and routines lifecycles', () => {
    const dbPath = createTempDbPath();
    const store1 = new DaemonSqliteStore(dbPath);
    try {
      seedConversation(store1, 'conv_ops');
      seedPartner(store1, 'beta');

      store1.upsertPermissionTicket({
        requestId: 'req_1',
        daemonSessionId: 'ds_1',
        conversationId: 'conv_ops',
        threadId: null,
        partnerId: 'alpha',
        toolName: 'bash',
        summary: 'Run build',
        options: [{ optionId: 'allow', name: 'Allow' }, { optionId: 'deny', name: 'Deny' }],
        status: 'pending',
        createdAt: '2026-01-01T00:00:00.000Z',
      });
      assert.equal(store1.listPendingPermissionTickets('conv_ops').length, 1);

      const resolved = store1.resolvePermissionTicket('req_1', {
        status: 'selected',
        selectedOptionId: 'allow',
        resolvedAt: '2026-01-01T00:01:00.000Z',
      });
      assert.equal(resolved.status, 'selected');
      assert.equal(resolved.selectedOptionId, 'allow');
      assert.equal(store1.listPendingPermissionTickets('conv_ops').length, 0);

      store1.createTaskHandoff({
        handoffId: 'hoff_1',
        conversationId: 'conv_ops',
        threadId: null,
        fromPartnerId: 'alpha',
        toPartnerId: 'beta',
        objective: 'Audit SQL schema',
        deliveryMode: 'queue',
        status: 'queued',
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      });
      const updatedHandoff = store1.updateTaskHandoff('hoff_1', {
        status: 'completed',
        wakeKind: 'resumed',
        resultSummary: 'Schema verified',
      });
      assert.equal(updatedHandoff.status, 'completed');

      store1.createRoutine({
        id: 'rtn_1',
        name: 'Hourly Digest',
        partnerId: 'alpha',
        harness: 'agy',
        conversationId: 'conv_ops',
        threadId: null,
        prompt: 'Summarize updates',
        scheduleKind: 'cron',
        cronExpr: '0 * * * *',
        enabled: true,
        persistentSession: false,
        silentWhenIdle: true,
        nextRunAt: '2026-01-01T01:00:00.000Z',
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      });
      store1.updateRoutine('rtn_1', { lastStatus: 'suppressed_idle', enabled: false });
    } finally {
      store1.close();
    }

    const store2 = new DaemonSqliteStore(dbPath);
    try {
      assert.equal(store2.getPermissionTicket('req_1')?.selectedOptionId, 'allow');
      assert.equal(store2.listTaskHandoffs('conv_ops')[0]?.resultSummary, 'Schema verified');
      const routine = store2.getRoutine('rtn_1');
      assert.equal(routine?.lastStatus, 'suppressed_idle');
      assert.equal(routine?.enabled, false);
      assert.equal(store2.deleteRoutine('rtn_1'), true);
      assert.equal(store2.listRoutines().length, 0);
    } finally {
      store2.close();
    }
  });
});
