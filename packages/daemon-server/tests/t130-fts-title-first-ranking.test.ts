/**
 * Purpose: Unit & SQLite integration tests for Track T130 title/partner-name-first search ranking boost.
 * Context: Verifies scoreTitleFirstMatch, rankSearchRows, wider candidate pool, and FTS/LIKE/fallback title-first ordering.
 * Exports/Usage: Executed via `node --test --test-timeout=60000 tests/t130-fts-title-first-ranking.test.ts`.
 * Prerequisites: Node >= 22.18.0 with node:sqlite, node:test, node:assert/strict.
 */
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import {
  normalizeSearchTokens,
  rankSearchRows,
  scoreTitleFirstMatch,
  searchDaemonDatabase,
  type SearchRankableRow,
} from '../src/db/fts-search-store.ts';
import { initializeDatabase } from '../src/db/schema.ts';

function createDb(): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  initializeDatabase(db);
  return db;
}

function insertConversation(db: DatabaseSync, id: string, title: string, updatedAt: string, cwd = '/repo/app'): void {
  db.prepare(`
    INSERT INTO conversations (id, kind, title, reply_mode, cwd, keep_alive, archived_at, trashed_at, created_at, updated_at)
    VALUES (?, 'group', ?, 'all', ?, 1, NULL, NULL, ?, ?)
  `).run(id, title, cwd, updatedAt, updatedAt);
}

function insertMessage(db: DatabaseSync, id: string, convId: string, seq: number, content: string, createdAt: string): void {
  db.prepare(`
    INSERT INTO messages (id, stream_seq, conversation_id, thread_id, sender_kind, sender_id, content, mentions_json, created_at)
    VALUES (?, ?, ?, NULL, 'user', 'human', ?, '[]', ?)
  `).run(id, seq, convId, content, createdAt);
}

describe('T130 Title-First FTS Search Ranking', () => {
  it('scores exact > prefix > all-tokens > partial > body-only and enforces kind tiebreak bonuses', () => {
    const tokens = normalizeSearchTokens('Alice Wu');
    assert.deepEqual(tokens, ['alice', 'wu']);

    const exactConv = scoreTitleFirstMatch('Alice Wu', null, 'conversation', tokens);
    const prefixConv = scoreTitleFirstMatch('Alice Wu Engineering', null, 'conversation', tokens);
    const firstTokenPrefixConv = scoreTitleFirstMatch('Alice Notes', null, 'conversation', tokens);
    const allTokensConv = scoreTitleFirstMatch('Meet Wu and Alice', null, 'conversation', tokens);
    const partialConv = scoreTitleFirstMatch('Notes for Wu', null, 'conversation', tokens);
    const bodyOnlyMsg = scoreTitleFirstMatch('', 'Random Chat', 'message', tokens);

    assert.ok(exactConv > prefixConv, `exact (${exactConv}) > prefix (${prefixConv})`);
    assert.ok(prefixConv > firstTokenPrefixConv, `prefix (${prefixConv}) > firstTokenPrefix (${firstTokenPrefixConv})`);
    assert.ok(prefixConv > allTokensConv, `prefix (${prefixConv}) > allTokens (${allTokensConv})`);
    assert.ok(allTokensConv > partialConv, `allTokens (${allTokensConv}) > partial (${partialConv})`);
    assert.ok(partialConv > bodyOnlyMsg, `partial (${partialConv}) > bodyOnly (${bodyOnlyMsg})`);

    // Accent-folded exact title match
    const cafeExact = scoreTitleFirstMatch('Café Notes', null, 'conversation', normalizeSearchTokens('cafe notes'));
    const cafePrefix = scoreTitleFirstMatch('Cafe Notes Archive', null, 'conversation', normalizeSearchTokens('cafe notes'));
    assert.ok(cafeExact > cafePrefix);

    // Kind tiebreak bonus: conversation (+40) > affair (+25) > blackboard (+15) > message (+0)
    const convScore = scoreTitleFirstMatch('Sprint Plan', null, 'conversation', ['sprint', 'plan']);
    const affairScore = scoreTitleFirstMatch('Sprint Plan', null, 'affair', ['sprint', 'plan']);
    const bbScore = scoreTitleFirstMatch('Sprint Plan', null, 'blackboard', ['sprint', 'plan']);
    const msgInNamedConv = scoreTitleFirstMatch('', 'Sprint Plan', 'message', ['sprint', 'plan']);
    assert.equal(convScore - affairScore, 15);
    assert.equal(affairScore - bbScore, 10);
    assert.ok(bbScore > msgInNamedConv);

    // Empty tokens returns 0
    assert.equal(scoreTitleFirstMatch('Alice', null, 'conversation', []), 0);
  });

  it('rankSearchRows sorts by score DESC, breaks ties by updated_at DESC, and slices to limit', () => {
    const rows: SearchRankableRow[] = [
      { kind: 'message', title: '', conv_title: 'Unrelated', updated_at: '2026-12-12T12:00:00.000Z' },
      { kind: 'conversation', title: 'Alpha Beta', conv_title: 'Alpha Beta', updated_at: '2026-12-10T08:00:00.000Z' },
      { kind: 'conversation', title: 'Alpha Beta Older', conv_title: 'Alpha Beta Older', updated_at: '2026-12-11T08:00:00.000Z' },
      { kind: 'conversation', title: 'Alpha Beta Newer', conv_title: 'Alpha Beta Newer', updated_at: '2026-12-12T08:00:00.000Z' },
    ];
    const ranked = rankSearchRows(rows, ['alpha', 'beta'], 3);
    assert.equal(ranked.length, 3);
    assert.equal(ranked[0]?.title, 'Alpha Beta');
    assert.equal(ranked[1]?.title, 'Alpha Beta Newer');
    assert.equal(ranked[2]?.title, 'Alpha Beta Older');
  });

  it('ranks exact & prefix conversation titles ahead of newer high-frequency body matches across a wider candidate pool', () => {
    const db = createDb();
    insertConversation(db, 'conv-exact', 'Phoenix', '2026-12-01T00:00:00.000Z');
    insertConversation(db, 'conv-prefix', 'Phoenix Architecture', '2026-12-02T00:00:00.000Z');
    insertConversation(db, 'conv-contains', 'Review Phoenix Plan', '2026-12-03T00:00:00.000Z');
    insertConversation(db, 'conv-noise', 'General Engineering', '2026-12-12T00:00:00.000Z');

    for (let i = 1; i <= 35; i += 1) {
      const ts = `2026-12-12T10:${String(i).padStart(2, '0')}:00.000Z`;
      insertMessage(db, `msg-${i}`, 'conv-noise', i, 'phoenix phoenix phoenix deployment details', ts);
    }

    const hits = searchDaemonDatabase(db, { query: 'phoenix', limit: 5 });
    assert.equal(hits.length, 5);
    assert.equal(hits[0]?.id, 'conv-exact');
    assert.equal(hits[1]?.id, 'conv-prefix');
    assert.equal(hits[2]?.id, 'conv-contains');
    assert.equal(hits[3]?.kind, 'message');
  });

  it('ranks CJK conversation titles ahead of body-only message hits in LIKE-hybrid and fallback modes', () => {
    const db = createDb();
    insertConversation(db, 'conv-cjk-title', '架构评审', '2026-12-05T00:00:00.000Z');
    insertConversation(db, 'conv-cjk-other', '日常闲聊', '2026-12-12T00:00:00.000Z');
    insertMessage(db, 'msg-cjk-1', 'conv-cjk-other', 1, '今天讨论了架构评审细节与数据库索引', '2026-12-12T11:00:00.000Z');

    const hybridHits = searchDaemonDatabase(db, { query: '架构评审', limit: 5 });
    assert.equal(hybridHits[0]?.kind, 'conversation');
    assert.equal(hybridHits[0]?.id, 'conv-cjk-title');

    // Verify source-table fallback mode also applies title-first ranking
    const fallbackDb = createDb();
    insertConversation(fallbackDb, 'conv-fb-title', '架构评审', '2026-12-05T00:00:00.000Z');
    insertConversation(fallbackDb, 'conv-fb-other', '日常闲聊', '2026-12-12T00:00:00.000Z');
    insertMessage(fallbackDb, 'msg-fb-1', 'conv-fb-other', 1, '今天讨论了架构评审细节', '2026-12-12T11:00:00.000Z');
    const origExec = fallbackDb.exec.bind(fallbackDb);
    fallbackDb.exec = ((sql: string) => {
      if (/CREATE VIRTUAL TABLE/i.test(sql)) throw new Error('fts5 disabled');
      return origExec(sql);
    }) as typeof fallbackDb.exec;

    const fallbackHits = searchDaemonDatabase(fallbackDb, { query: '架构评审', limit: 5 });
    assert.equal(fallbackHits[0]?.kind, 'conversation');
    assert.equal(fallbackHits[0]?.id, 'conv-fb-title');
  });
});
