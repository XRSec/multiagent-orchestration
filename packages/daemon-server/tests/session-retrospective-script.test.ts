/**
 * Purpose: Unit & integration tests for scripts/session-retrospective.mjs (CLI parser, SQLite dossier exporter, anomaly detector).
 * Context: Verifies zero-dependency multi-day MBot retrospective generation without touching live user stateDir.
 * Exports/Usage: Executed via `node --test packages/daemon-server/tests/session-retrospective-script.test.ts`.
 * Prerequisites: Node >= 22.18.0 (node:test, node:assert/strict, node:sqlite), ../../../scripts/session-retrospective.mjs.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, it } from 'node:test';
// @ts-expect-error -- untyped ESM CLI script without .d.ts
import { collectSessionRetrospective, formatRetroOverviewMarkdown, formatSessionDossierMarkdown, parseRetroArgs, resolveDefaultDbPath, runSessionRetrospective } from '../../../scripts/session-retrospective.mjs';

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0, tempDirs.length)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function mkTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function seedFixtureDb(dbPath: string): void {
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE conversations (id TEXT PRIMARY KEY, kind TEXT, title TEXT, dedicated_partner_id TEXT, meta_json TEXT, updated_at TEXT);
    CREATE TABLE messages (row_id INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT, conversation_id TEXT, thread_id TEXT, sender_kind TEXT, sender_id TEXT, content TEXT, meta_json TEXT, created_at TEXT);
    CREATE TABLE managed_harness_runs (run_id TEXT PRIMARY KEY, parent_conversation_id TEXT, role TEXT, title TEXT, status TEXT, error_message TEXT, started_at TEXT, completed_at TEXT);
    CREATE TABLE group_dispatch_jobs (id TEXT PRIMARY KEY, conversation_id TEXT, target_partner_id TEXT, status TEXT, title TEXT, wave_id TEXT, created_at TEXT, completed_at TEXT);
    CREATE TABLE group_blackboard_affairs (conversation_id TEXT, affair_key TEXT, status TEXT, title TEXT, outcome TEXT, updated_at TEXT);
    CREATE TABLE group_blackboard_entries (id TEXT PRIMARY KEY, created_at TEXT);
    CREATE TABLE task_callbacks (id TEXT PRIMARY KEY, conversation_id TEXT, label TEXT, status TEXT, attempts INTEGER, last_error TEXT, created_at TEXT, fired_at TEXT);
    CREATE TABLE permission_tickets (request_id TEXT PRIMARY KEY, conversation_id TEXT, partner_id TEXT, tool_name TEXT, status TEXT, created_at TEXT);
  `);

  db.prepare('INSERT INTO conversations VALUES (?, ?, ?, ?, ?, ?)').run(
    'conv_main_1', 'group', 'Core Group', null, '{}', '2026-12-15T10:00:00Z',
  );
  db.prepare('INSERT INTO conversations VALUES (?, ?, ?, ?, ?, ?)').run(
    'conv_src_1', 'dm', 'lead-orchestrator', null,
    JSON.stringify({ hiddenInSidebar: true, sourceGroupId: 'conv_main_1', sourceGroupTitle: 'Core Group', sourcePartnerId: 'lead-orchestrator' }),
    '2026-12-15T10:05:00Z',
  );
  db.prepare('INSERT INTO conversations VALUES (?, ?, ?, ?, ?, ?)').run(
    'conv_old_1', 'dm', 'Old Chat', null, '{}', '2026-12-01T10:00:00Z',
  );

  const insMsg = db.prepare('INSERT INTO messages (id, conversation_id, thread_id, sender_kind, sender_id, content, meta_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
  insMsg.run('m1', 'conv_main_1', null, 'user', 'user', 'Run task A', '{}', '2026-12-14T10:00:00Z');
  insMsg.run('m2', 'conv_main_1', null, 'partner', 'lead-orchestrator', 'Completed task A', JSON.stringify({ processSummary: { label: '读了 2 个文件', toolCount: 2, durationMs: 1200 } }), '2026-12-14T10:02:00Z');
  insMsg.run('m3', 'conv_src_1', null, 'user', 'user', 'Option A', JSON.stringify({ sourceSynced: true }), '2026-12-15T01:00:00Z');
  insMsg.run('m4', 'conv_src_1', null, 'user', 'user', 'Option A', JSON.stringify({ sourceSynced: true }), '2026-12-15T01:01:00Z');
  insMsg.run('m5', 'conv_old_1', null, 'user', 'user', 'Too old', '{}', '2026-12-01T10:00:00Z');

  db.prepare('INSERT INTO managed_harness_runs VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
    'run_ok_12345', 'conv_main_1', 'lead-code', 'Lane 1', 'completed', null, '2026-12-14T10:00:10Z', '2026-12-14T10:01:10Z',
  );
  db.prepare('INSERT INTO managed_harness_runs VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
    'run_err_6789', 'conv_main_1', 'lead-code', 'Lane 2', 'failed', 'Broker session no longer active after daemon restart', '2026-12-14T10:00:10Z', '2026-12-14T10:01:50Z',
  );
  db.prepare('INSERT INTO group_dispatch_jobs VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
    'djob_1', 'conv_main_1', 'lead-code', 'failed', 'Lane 2', 'w1', '2026-12-14T10:00:05Z', '2026-12-14T10:01:50Z',
  );
  db.prepare('INSERT INTO group_blackboard_affairs VALUES (?, ?, ?, ?, ?, ?)').run(
    'conv_main_1', 'A-1', 'todo', 'Verify upgrade', 'All checks passed EXIT 0', '2026-12-15T08:00:00Z',
  );
  db.prepare('INSERT INTO group_blackboard_entries VALUES (?, ?)').run('e1', '2026-12-14T10:05:00Z');
  db.prepare('INSERT INTO task_callbacks VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
    'cb_fail_1', 'conv_main_1', 'Wave 1', 'failed', 1, 'Chrome extension is not connected', '2026-12-14T10:00:00Z', null,
  );
  db.close();
}

describe('scripts/session-retrospective.mjs', () => {
  it('parses CLI flags and resolves cross-platform default DB paths', () => {
    const now = new Date('2026-12-15T12:00:00.000Z');
    const parsed = parseRetroArgs(['--days', '5', '--max-msg-chars', '500', '--exclude-hidden', '--no-write'], now);
    assert.equal(parsed.days, 5);
    assert.equal(parsed.since, '2026-12-10T12:00:00.000Z');
    assert.equal(parsed.until, '2026-12-15T12:00:00.000Z');
    assert.equal(parsed.maxMsgChars, 500);
    assert.equal(parsed.includeHidden, false);
    assert.equal(parsed.outDir, null);

    assert.equal(
      resolveDefaultDbPath({ MBOT_STATE_DIR: '/tmp/custom-mbot' }, 'darwin', '/home/tester'),
      path.join('/tmp/custom-mbot', 'daemon.sqlite'),
    );
    assert.match(resolveDefaultDbPath({}, 'darwin', '/home/tester'), /Library[\/]Application Support[\/]MBot[\/]daemon.sqlite$/);
    assert.match(resolveDefaultDbPath({}, 'linux', '/home/tester'), /.local[\/]share[\/]mbot[\/]daemon.sqlite$/);
  });

  it('collects windowed KPIs, detects anomalies, and exports Markdown + JSON packet', () => {
    const root = mkTempDir('mbot-retro-test-');
    const dbPath = path.join(root, 'daemon.sqlite');
    const outDir = path.join(root, 'out');
    seedFixtureDb(dbPath);

    const opts = parseRetroArgs([
      '--since', '2026-12-12T12:00:00Z',
      '--until', '2026-12-15T12:00:00Z',
      '--db', dbPath,
      '--out', outDir,
    ]);
    const report = collectSessionRetrospective({ ...opts, repoRoot: root });
    assert.equal(report.kpis.activeSessions, 2);
    assert.equal(report.kpis.primarySessions, 1);
    assert.equal(report.kpis.sourceSessions, 1);
    assert.equal(report.kpis.totalMessages, 4);
    assert.equal(report.kpis.managedRunsCompleted, 1);
    assert.equal(report.kpis.managedRunsNonCompleted, 1);
    assert.equal(report.kpis.callbacksFailed, 1);

    const cats = new Set(report.anomalies.map((a: { category: string }) => a.category));
    assert.ok(cats.has('harness_run_failure'));
    assert.ok(cats.has('dispatch_job_non_completed'));
    assert.ok(cats.has('callback_failure'));
    assert.ok(cats.has('stale_open_affair'));
    assert.ok(cats.has('duplicate_user_message'));

    const overviewMd = formatRetroOverviewMarkdown(report);
    assert.match(overviewMd, /Core Group/);
    assert.match(overviewMd, /source-dm/);
    const dossierMd = formatSessionDossierMarkdown(report.sessions[0]);
    assert.match(dossierMd, /Chronological Messages/);

    // Verify full CLI write pipeline
    runSessionRetrospective([
      '--since', '2026-12-12T12:00:00Z',
      '--until', '2026-12-15T12:00:00Z',
      '--db', dbPath,
      '--out', outDir,
      '--json',
    ]);
    assert.ok(fs.existsSync(path.join(outDir, 'inventory.json')));
    assert.ok(fs.existsSync(path.join(outDir, 'overview.md')));
    assert.ok(fs.existsSync(path.join(outDir, 'sessions', 'conv_main_1.md')));
    assert.ok(fs.existsSync(path.join(outDir, 'sessions', 'conv_src_1.md')));
  });
});
