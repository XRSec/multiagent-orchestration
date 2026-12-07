/**
 * Purpose: Unit tests for tools/mbot-task-reader read-only body-only projection queries and truncation.
 * Context: Verifies signal-vs-noise stripping, prefix lookup, truncation, and failure listing against an in-memory SQLite fixture.
 * Exports/Usage: Run via `node --test tools/mbot-task-reader/cli.test.mjs`.
 * Prerequisites: Node >= 22.18.0 (node:test, node:assert/strict, node:sqlite) and ./lib/queries.mjs.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import {
  queryConversationIndex,
  queryConversationReplies,
  queryConversationRuns,
  queryDatabaseStats,
  queryFailureRuns,
  queryRunBody,
  truncateBody,
} from './lib/queries.mjs';

function createFixtureDb() {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE conversations (
      id TEXT PRIMARY KEY, title TEXT, cwd TEXT, created_at TEXT, updated_at TEXT, meta_json TEXT, distill_mode TEXT
    );
    CREATE TABLE messages (
      row_id INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT, conversation_id TEXT,
      sender_kind TEXT, sender_id TEXT, content TEXT, meta_json TEXT, created_at TEXT
    );
    CREATE TABLE managed_harness_runs (
      run_id TEXT PRIMARY KEY, parent_conversation_id TEXT, role TEXT, title TEXT, cwd TEXT,
      harness TEXT, resolved_model TEXT, status TEXT, duration_ms INTEGER,
      final_output TEXT, text_buffer TEXT, thinking_buffer TEXT, tool_calls_json TEXT,
      error_message TEXT, started_at TEXT, completed_at TEXT
    );
  `);
  db.prepare(`INSERT INTO conversations VALUES (?, ?, ?, ?, ?, ?, ?)`).run(
    'conv_abc12345', 'T20 Test Track', '/repo', '2026-12-06T00:00:00Z', '2026-12-06T01:00:00Z', '{"origin":"mcp"}', 'off',
  );
  db.prepare(`INSERT INTO messages (id, conversation_id, sender_kind, sender_id, content, meta_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`).run(
    'm1', 'conv_abc12345', 'user', 'user', 'Implement feature X', '{"huge":"' + 'x'.repeat(2000) + '"}', '2026-12-06T00:01:00Z',
  );
  db.prepare(`INSERT INTO messages (id, conversation_id, sender_kind, sender_id, content, meta_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`).run(
    'm2', 'conv_abc12345', 'partner', 'mtcode', 'Feature X completed and verified.', '{"trajectory":"' + 'y'.repeat(5000) + '"}', '2026-12-06T00:10:00Z',
  );
  db.prepare(`INSERT INTO managed_harness_runs VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    'run_1111aaaa', 'conv_abc12345', 'lo-worker', 'Lane 1', '/repo',
    'claude-code', 'sonnet', 'completed', 12500,
    'Clean worker summary.', '', 'long thinking'.repeat(200),
    JSON.stringify([{ toolName: 'Edit', arguments: { file_path: '/repo/src/a.ts' }, output: 'z'.repeat(8000) }]),
    null, '2026-12-06T00:02:00Z', '2026-12-06T00:03:00Z',
  );
  db.prepare(`INSERT INTO managed_harness_runs VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    'run_2222bbbb', 'conv_abc12345', 'lo-worker', 'Lane 2 failed', '/repo',
    'claude-code', 'sonnet', 'failed', 4000,
    null, 'Partial buffer before crash', '', '[]',
    'Broker disconnect', '2026-12-06T00:04:00Z', '2026-12-06T00:05:00Z',
  );
  return db;
}

test('truncateBody preserves head and tail with omission marker', () => {
  const res = truncateBody('A'.repeat(300) + 'B'.repeat(300), 200);
  assert.equal(res.truncated, true);
  assert.equal(res.origChars, 600);
  assert.match(res.text, /^A+\n\n\.\.\. \[omitted \d+ chars; orig=600 chars\] \.\.\.\n\nB+$/);
});

test('body-only queries strip meta_json and tool_calls_json while preserving clean content', () => {
  const db = createFixtureDb();
  try {
    const idx = queryConversationIndex(db, { nonEmpty: true });
    assert.equal(idx.total, 1);
    assert.equal(idx.items[0].origin, 'mcp');
    assert.equal(idx.items[0].nonOkRuns, 1);

    const replies = queryConversationReplies(db, 'conv_abc', { role: 'partner' });
    assert.equal(replies.items.length, 1);
    assert.equal(replies.items[0].body, 'Feature X completed and verified.');
    assert.equal('meta_json' in replies.items[0], false);

    const runs = queryConversationRuns(db, 'conv_abc');
    assert.equal(runs.runs.length, 2);
    assert.equal(runs.runs[0].durationSec, 12.5);

    const body = queryRunBody(db, 'run_1111', { includeFiles: true });
    assert.equal(body.body, 'Clean worker summary.');
    assert.deepEqual(body.touchedFiles, ['src/a.ts']);

    const failBody = queryRunBody(db, 'run_2222');
    assert.equal(failBody.body, 'Partial buffer before crash');
    assert.equal(failBody.error, 'Broker disconnect');

    const failures = queryFailureRuns(db);
    assert.equal(failures.length, 1);
    assert.equal(failures[0].runId, 'run_2222bbbb');

    const stats = queryDatabaseStats(db);
    assert.ok(stats.compressionRatio > 10);
  } finally {
    db.close();
  }
});
