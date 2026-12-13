/**
 * Purpose: Unit & HTTP route integration tests for Track T123 SQLite FTS5/LIKE search and GET /api/search.
 * Context: Verifies empty-token zero-SQL short-circuit (T3Code #54237), accent folding, CJK substrings, triggers, and HTTP routing.
 * Exports/Usage: Executed via `node --import tsx --test tests/t123-fts5-search-and-routes.test.ts`.
 * Prerequisites: Node >= 22.18.0 with node:sqlite, node:test, node:assert/strict, node:http.
 */
import assert from 'node:assert/strict';
import http from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, it } from 'node:test';
import type { DaemonServiceFacade } from '../src/contracts.ts';
import { normalizeSearchTokens, searchDaemonDatabase } from '../src/db/fts-search-store.ts';
import { initializeDatabase } from '../src/db/schema.ts';
import { createDaemonHttpServer } from '../src/http/index.ts';

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
});

function createSeededDb(): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  initializeDatabase(db);
  const now = '2026-12-12T10:00:00.000Z';
  const insertConv = db.prepare(`
    INSERT INTO conversations (id, kind, title, reply_mode, cwd, keep_alive, archived_at, trashed_at, created_at, updated_at)
    VALUES (?, 'group', ?, 'all', ?, 1, ?, ?, ?, ?)
  `);
  insertConv.run('conv-active', 'Architecture Review', '/repo/alpha', null, null, now, now);
  insertConv.run('conv-archived', 'Legacy Café Notes', '/repo/legacy', '2026-12-11T00:00:00.000Z', null, now, '2026-12-11T00:00:00.000Z');
  insertConv.run('conv-trashed', 'Deleted Secret', '/repo/trash', null, '2026-12-11T00:00:00.000Z', now, '2026-12-11T00:00:00.000Z');

  const insertMsg = db.prepare(`
    INSERT INTO messages (id, stream_seq, conversation_id, thread_id, sender_kind, sender_id, content, mentions_json, created_at)
    VALUES (?, ?, ?, NULL, 'user', 'human', ?, '[]', ?)
  `);
  insertMsg.run('msg-1', 1, 'conv-active', 'Let us meet at the Café for naïve TypeScript search', '2026-12-12T10:01:00.000Z');
  insertMsg.run('msg-2', 2, 'conv-active', '我们需要实现全文搜索与中文分词回退策略', '2026-12-12T10:02:00.000Z');
  insertMsg.run('msg-arch', 1, 'conv-archived', 'Archived message mentioning quantum espresso', '2026-12-11T00:01:00.000Z');
  insertMsg.run('msg-trash', 1, 'conv-trashed', 'Trashed message mentioning quantum secret', '2026-12-11T00:02:00.000Z');

  db.prepare(`
    INSERT INTO group_blackboard_entries (id, conversation_id, entry_seq, actor_id, summary, fact, inferred_intent, topic, created_at)
    VALUES ('bb-1', 'conv-active', 1, 'p-lead', 'Blackboard FTS5 indexing plan', 'SQLite unicode61 handles diacritics', '加速全局搜索', 'search-plan', '2026-12-12T10:03:00.000Z')
  `).run();

  db.prepare(`
    INSERT INTO group_blackboard_affairs (id, conversation_id, affair_key, status, title, outcome, stage, updated_at, created_at)
    VALUES ('aff-1', 'conv-active', 'A-73', 'in_progress', 'Global Command Palette Search', 'Wire /api/search into Cmd+K', 'impl', '2026-12-12T10:04:00.000Z', '2026-12-12T10:04:00.000Z')
  `).run();
  return db;
}

function httpGetJson(baseUrl: string, pathname: string): Promise<{ status: number; json: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const req = http.request(new URL(pathname, baseUrl), { method: 'GET' }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, json: JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown> }));
    });
    req.on('error', reject);
    req.end();
  });
}

describe('T123 SQLite FTS5 Search Store', () => {
  it('normalizes tokens with NFD accent folding and strips empty/punctuation-only queries', () => {
    assert.deepEqual(normalizeSearchTokens(''), []);
    assert.deepEqual(normalizeSearchTokens('   \t\n  '), []);
    assert.deepEqual(normalizeSearchTokens('... --- ??? !@#$ > @ #'), []);
    assert.deepEqual(normalizeSearchTokens('Café, Naïve!  搜索 '), ['cafe', 'naive', '搜索']);
  });

  it('short-circuits empty/punctuation queries with ZERO SQL queries (T3Code #54237)', () => {
    const db = createSeededDb();
    let sqlCalls = 0;
    const origPrepare = db.prepare.bind(db);
    const origExec = db.exec.bind(db);
    db.prepare = ((sql: string) => { sqlCalls += 1; return origPrepare(sql); }) as typeof db.prepare;
    db.exec = ((sql: string) => { sqlCalls += 1; return origExec(sql); }) as typeof db.exec;

    assert.deepEqual(searchDaemonDatabase(db, { query: '' }), []);
    assert.deepEqual(searchDaemonDatabase(db, { query: '   ' }), []);
    assert.deepEqual(searchDaemonDatabase(db, { query: '... --- !!' }), []);
    assert.equal(sqlCalls, 0);
  });

  it('finds ASCII, accent-folded, CJK substring, and blackboard/affair hits with trigger sync', () => {
    const db = createSeededDb();

    const cafeHits = searchDaemonDatabase(db, { query: 'cafe naive' });
    assert.ok(cafeHits.some((h) => h.kind === 'message' && h.id === 'msg-1' && h.routePath === '/chat/conv-active'));

    const cjkHits = searchDaemonDatabase(db, { query: '全文搜索' });
    assert.ok(cjkHits.some((h) => h.kind === 'message' && h.id === 'msg-2'));

    const bbHits = searchDaemonDatabase(db, { query: '加速全局', scope: 'blackboard' });
    assert.ok(bbHits.some((h) => h.kind === 'blackboard' && h.id === 'bb-1'));

    const affairHits = searchDaemonDatabase(db, { query: 'A-73', scope: 'blackboard' });
    assert.ok(affairHits.some((h) => h.kind === 'affair' && h.id === 'aff-1'));

    db.prepare(`
      INSERT INTO messages (id, stream_seq, conversation_id, thread_id, sender_kind, sender_id, content, mentions_json, created_at)
      VALUES ('msg-live', 3, 'conv-active', NULL, 'partner', 'p-lead', 'Live trigger résumé update', '[]', '2026-12-12T10:05:00.000Z')
    `).run();
    const liveHits = searchDaemonDatabase(db, { query: 'resume', scope: 'messages' });
    assert.ok(liveHits.some((h) => h.id === 'msg-live'));
  });

  it('respects includeArchived filtering and always excludes trashed conversations', () => {
    const db = createSeededDb();
    const withoutArchived = searchDaemonDatabase(db, { query: 'quantum', includeArchived: false });
    assert.equal(withoutArchived.length, 0);

    const withArchived = searchDaemonDatabase(db, { query: 'quantum', includeArchived: true });
    assert.equal(withArchived.length, 1);
    assert.equal(withArchived[0]?.conversationId, 'conv-archived');
    assert.equal(withArchived[0]?.archived, true);
  });

  it('falls back cleanly to parameterized source queries when FTS5 creation fails', () => {
    const db = createSeededDb();
    const origExec = db.exec.bind(db);
    db.exec = ((sql: string) => {
      if (/CREATE VIRTUAL TABLE/i.test(sql)) throw new Error('fts5 module disabled');
      return origExec(sql);
    }) as typeof db.exec;

    const accentFallback = searchDaemonDatabase(db, { query: 'cafe' });
    assert.ok(accentFallback.some((h) => h.id === 'msg-1'));

    const cjkFallback = searchDaemonDatabase(db, { query: '分词回退' });
    assert.ok(cjkFallback.some((h) => h.id === 'msg-2'));
  });
});

describe('T123 HTTP GET /api/search Route', () => {
  it('serves search results, short-circuits empty queries, and validates query parameters', async () => {
    const db = createSeededDb();
    const facade = {
      getHealth: () => ({ ok: true, stateDir: '/tmp/nonexistent-t123' }),
      listSettings: () => ({}),
      getSettings: () => ({}),
      listPartners: () => [],
      listConversations: () => [],
      listRoutines: () => [],
      listPendingPermissions: () => [],
      store: { db },
    } as unknown as DaemonServiceFacade;
    const server = createDaemonHttpServer(facade, { port: 0, webUiDistDir: false });
    const addr = await server.start();
    cleanups.push(() => server.stop());

    const emptyRes = await httpGetJson(addr.baseUrl, '/api/search?q=---');
    assert.equal(emptyRes.status, 200);
    assert.equal(emptyRes.json.ok, true);
    assert.deepEqual((emptyRes.json.data as { hits: unknown[] }).hits, []);

    const searchRes = await httpGetJson(addr.baseUrl, '/api/search?q=cafe&scope=all&limit=10');
    assert.equal(searchRes.status, 200);
    const data = searchRes.json.data as { hits: Array<{ id: string; routePath: string }>; tookMs: number };
    assert.ok(data.hits.some((h) => h.id === 'msg-1' && h.routePath === '/chat/conv-active'));
    assert.equal(typeof data.tookMs, 'number');

    const badScope = await httpGetJson(addr.baseUrl, '/api/search?q=cafe&scope=invalid');
    assert.equal(badScope.status, 400);
  });
});
