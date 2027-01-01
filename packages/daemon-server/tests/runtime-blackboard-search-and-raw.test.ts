/**
 * Purpose: Regression tests for codemode board_search archived history lookup and board_raw verbatim message hydration.
 * Context: Verifies createBlackboardReader + createCodemodeBoardTools across archived entries, user/partner raw messages, and thread isolation.
 * Exports/Usage: Executed via `node --test packages/daemon-server/tests/runtime-blackboard-search-and-raw.test.ts`.
 * Prerequisites: Node >= 22.18.0 (node:test, node:assert/strict), @multiagent/agent-bridge, ../src/db, ../src/blackboard, ../src/orchestrator.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createCodemodeBoardTools } from '@multiagent/agent-bridge';
import { GroupBlackboardStore } from '../src/blackboard/index.ts';
import { DaemonSqliteStore } from '../src/db/sqlite-store.ts';
import { createBlackboardReader } from '../src/orchestrator/runtime-mcp-host.ts';

function createTestEnv(): { sqlite: DaemonSqliteStore; board: GroupBlackboardStore; convId: string; nextSeq: () => number } {
  const sqlite = new DaemonSqliteStore(':memory:');
  const convId = 'conv-board-raw-test';
  const now = new Date().toISOString();
  sqlite.createConversation({
    id: convId,
    kind: 'dm',
    title: 'Board Raw Test',
    replyMode: 'all',
    cwd: '.',
    keepAlive: true,
    members: [{ conversationId: convId, partnerId: 'default', harness: 'agy', role: 'lead', position: 0, lastSeenSeq: 0 }],
    createdAt: now,
    updatedAt: now,
  });
  let seq = 0;
  return { sqlite, board: new GroupBlackboardStore(sqlite.db), convId, nextSeq: () => ++seq };
}

describe('codemode board_search archived history & board_raw verbatim hydration', () => {
  it('searches archived entries by default, respects includeArchived=false, and hydrates user/partner verbatim message content via board_raw', async () => {
    const { sqlite, board, convId, nextSeq } = createTestEnv();
    try {
      const userFullText = 'Detailed user question about t3code, orca, and cindy upstream parity.';
      const partnerFullText = '# Full Research Report\n1. AGY unified slot\n2. CC empty fork fallback\n3. Media cap 30 MiB';
      const userMsg = sqlite.appendMessage({
        conversationId: convId,
        streamSeq: nextSeq(),
        senderKind: 'user',
        senderId: 'user',
        content: userFullText,
      }).message;
      const partnerTurnId = 'turn_partner_research_52';
      sqlite.appendMessage({
        conversationId: convId,
        streamSeq: nextSeq(),
        senderKind: 'partner',
        senderId: 'default',
        content: partnerFullText,
        turnId: partnerTurnId,
      });

      const e1 = board.appendEntry({
        conversationId: convId,
        actorId: 'user',
        summary: 'User asked about upstream parity',
        fact: 'Asked to compare t3code and orca',
        rawMessageId: userMsg.id,
        rawBytes: Buffer.byteLength(userFullText, 'utf8'),
      });
      const e2 = board.appendEntry({
        conversationId: convId,
        actorId: 'default',
        summary: 't3code/orca/cindy parity gap summary',
        fact: 'Identified 6 P0/P1/P2 gaps',
        rawMessageId: partnerTurnId,
        rawBytes: Buffer.byteLength(partnerFullText, 'utf8'),
        touchedFiles: ['packages/daemon-server/src/engines/agy-credential-slot.ts'],
      });

      board.archiveEntries(convId, [e1.id, e2.id]);

      const tools = createCodemodeBoardTools(convId, createBlackboardReader(board));

      const archivedHit = await tools.board_search({ query: 't3code' });
      assert.equal(archivedHit.entries.length, 2);
      assert.equal(archivedHit.entries[0]?.seq, 2);
      assert.equal(archivedHit.entries[0]?.archived, true);
      assert.equal(archivedHit.entries[0]?.rawMessageId, partnerTurnId);

      const activeOnly = await tools.board_search({ query: 't3code', includeArchived: false });
      assert.equal(activeOnly.entries.length, 0);

      const rawPartner = await tools.board_raw({ entrySeq: 2 });
      assert.ok(rawPartner);
      assert.equal(rawPartner.content, partnerFullText);
      assert.equal(rawPartner.rawMessageId, partnerTurnId);
      assert.deepEqual(rawPartner.touchedFiles, ['packages/daemon-server/src/engines/agy-credential-slot.ts']);

      const rawUser = await tools.board_raw({ entrySeq: 1 });
      assert.ok(rawUser);
      assert.equal(rawUser.content, userFullText);

      const rawByTurn = await tools.board_raw({ rawMessageId: partnerTurnId });
      assert.equal(rawByTurn?.content, partnerFullText);
      const rawByMsgId = await tools.board_raw({ rawMessageId: userMsg.id });
      assert.equal(rawByMsgId?.content, userFullText);

      const unindexed = sqlite.appendMessage({
        conversationId: convId,
        streamSeq: nextSeq(),
        senderKind: 'user',
        senderId: 'user',
        content: 'Unindexed direct message text',
      }).message;
      const directHit = await tools.board_raw({ rawMessageId: unindexed.id });
      assert.equal(directHit?.content, 'Unindexed direct message text');
      assert.equal(directHit?.rawMessageId, unindexed.id);

      await assert.rejects(() => tools.board_raw({}), /entrySeq.*rawMessageId/i);
    } finally {
      sqlite.close();
    }
  });

  it('enforces thread scope isolation on board_search and board_raw', async () => {
    const { sqlite, board, convId, nextSeq } = createTestEnv();
    try {
      const rootMsg = sqlite.appendMessage({
        conversationId: convId,
        streamSeq: nextSeq(),
        senderKind: 'user',
        senderId: 'user',
        content: 'Root topic anchor',
      }).message;
      const threadA = sqlite.createThread({ conversationId: convId, threadRootId: rootMsg.id, title: 'Topic A' });
      const threadB = sqlite.createThread({ conversationId: convId, threadRootId: rootMsg.id, title: 'Topic B' });
      const secretMsg = sqlite.appendMessage({
        conversationId: convId,
        threadId: threadA.id,
        streamSeq: nextSeq(),
        senderKind: 'user',
        senderId: 'user',
        content: 'Top-secret thread A verbatim content',
      }).message;
      board.appendEntry({
        conversationId: convId,
        threadId: threadA.id,
        actorId: 'user',
        summary: 'Secret alpha entry',
        rawMessageId: secretMsg.id,
      });

      const toolsA = createCodemodeBoardTools(convId, createBlackboardReader(board, undefined, { conversationId: convId, threadId: threadA.id }));
      const toolsB = createCodemodeBoardTools(convId, createBlackboardReader(board, undefined, { conversationId: convId, threadId: threadB.id }));

      assert.equal((await toolsA.board_search({ query: 'Secret alpha' })).entries.length, 1);
      assert.equal((await toolsA.board_raw({ rawMessageId: secretMsg.id }))?.content, 'Top-secret thread A verbatim content');

      assert.equal((await toolsB.board_search({ query: 'Secret alpha' })).entries.length, 0);
      assert.equal(await toolsB.board_raw({ rawMessageId: secretMsg.id }), null);
    } finally {
      sqlite.close();
    }
  });
});
