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
import { collectSessionRetrospective, formatConversationRef, formatRetroOverviewMarkdown, formatSessionDossierMarkdown, normalizeDispatchTitle, parseRetroArgs, parseRolloverInfo, resolveDefaultDbPath, runSessionRetrospective } from '../../../scripts/session-retrospective.mjs';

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

  it('preserves full conv_bundled_* short names while compacting UUID conversation IDs', () => {
    assert.equal(formatConversationRef('conv_bundled_quant-research'), 'conv_bundled_quant-research');
    assert.equal(formatConversationRef('conv_bundled_mbot-core'), 'conv_bundled_mbot-core');
    assert.equal(formatConversationRef('conv_15dbd8ac-4997-4435-8ea1-2c6f2185545f'), 'conv_15dbd8ac');
    assert.equal(normalizeDispatchTitle('  Run   Unit\tTests  '), 'run unit tests');
  });

  it('splits idle vs capacity rollovers per partner, detects >=300K high_context_turn, and detects duplicate_dispatch_job', () => {
    const root = mkTempDir('mbot-retro-t178-');
    const dbPath = path.join(root, 'daemon.sqlite');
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

    const ts = '2026-12-15T10:00:00Z';
    const insConv = db.prepare('INSERT INTO conversations VALUES (?, ?, ?, ?, ?, ?)');
    insConv.run('conv_bundled_quant-research', 'group', 'Quant Research', null, '{}', ts);
    insConv.run('conv_bundled_mbot-core', 'group', 'MBot Core', null, '{}', ts);
    insConv.run('conv_15dbd8ac-4997-4435-8ea1-2c6f2185545f', 'dm', 'UUID Session', null, '{}', ts);

    const insMsg = db.prepare('INSERT INTO messages (id, conversation_id, thread_id, sender_kind, sender_id, content, meta_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
    // Multi-partner group: 3 distinct partners each 1 capacity rollover + 2 idle rollovers => NO high_epoch_rollover, NO high_context_turn
    insMsg.run('q1', 'conv_bundled_quant-research', null, 'system', 'mbot-blackboard', '上下文已达 180K · 已为 @alpha 自动开启新会话（Epoch #1）', '{}', '2026-12-15T08:00:00Z');
    insMsg.run('q2', 'conv_bundled_quant-research', null, 'system', 'mbot-blackboard', '上下文已达 220K · 已为 @beta 自动开启新会话（Epoch #1）', '{}', '2026-12-15T08:05:00Z');
    insMsg.run('q3', 'conv_bundled_quant-research', null, 'system', 'mbot-blackboard', '上下文已达 240K · 已为 @gamma 自动开启新会话（Epoch #1）', '{}', '2026-12-15T08:10:00Z');
    insMsg.run('q4', 'conv_bundled_quant-research', null, 'system', 'mbot-blackboard', '缓存空闲超时 · 已为 @alpha 自动开启新会话（Epoch #2）', '{}', '2026-12-15T08:15:00Z');
    insMsg.run('q5', 'conv_bundled_quant-research', null, 'system', 'mbot-blackboard', 'idle cache rollover for @beta', '{}', '2026-12-15T08:20:00Z');

    // Single-partner 3 capacity rollovers hitting 320K => triggers BOTH high_epoch_rollover & high_context_turn (medium)
    insMsg.run('m1', 'conv_bundled_mbot-core', null, 'system', 'mbot-blackboard', '上下文已达 210K · 已为 @lead-code 自动开启新会话（Epoch #1）', '{}', '2026-12-15T09:00:00Z');
    insMsg.run('m2', 'conv_bundled_mbot-core', null, 'system', 'mbot-blackboard', '上下文已达 280K · 已为 @lead-code 自动开启新会话（Epoch #2）', '{}', '2026-12-15T09:10:00Z');
    insMsg.run('m3', 'conv_bundled_mbot-core', null, 'system', 'mbot-blackboard', '上下文已达 320K · 已为 @lead-code 自动开启新会话（Epoch #3）', '{}', '2026-12-15T09:20:00Z');

    // Default partner fallback without @mention + UUID session
    insMsg.run('u1', 'conv_15dbd8ac-4997-4435-8ea1-2c6f2185545f', null, 'system', 'mbot-blackboard', '上下文已达 190K · 自动开启新会话（Epoch #1）', '{}', '2026-12-15T09:30:00Z');

    // Dispatch jobs: duplicate in conv_bundled_quant-research wave-1, distinct wave/title/null waveId should NOT duplicate
    const insJob = db.prepare('INSERT INTO group_dispatch_jobs VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
    insJob.run('dj1', 'conv_bundled_quant-research', 'alpha', 'completed', '  Verify   Schema ', 'wave-1', '2026-12-15T08:01:00Z', '2026-12-15T08:02:00Z');
    insJob.run('dj2', 'conv_bundled_quant-research', 'beta', 'completed', 'verify schema', 'wave-1', '2026-12-15T08:02:00Z', '2026-12-15T08:03:00Z');
    insJob.run('dj3', 'conv_bundled_quant-research', 'alpha', 'completed', 'Verify Schema', 'wave-2', '2026-12-15T08:04:00Z', '2026-12-15T08:05:00Z');
    insJob.run('dj4', 'conv_bundled_quant-research', 'alpha', 'completed', 'Run Lint', 'wave-1', '2026-12-15T08:06:00Z', '2026-12-15T08:07:00Z');
    insJob.run('dj5', 'conv_bundled_mbot-core', 'lead-code', 'completed', 'Standalone Check', null, '2026-12-15T09:01:00Z', '2026-12-15T09:02:00Z');
    insJob.run('dj6', 'conv_bundled_mbot-core', 'lead-code', 'completed', 'Standalone Check', null, '2026-12-15T09:03:00Z', '2026-12-15T09:04:00Z');
    db.close();

    const parsedIdle = parseRolloverInfo('system', 'mbot-blackboard', '缓存空闲超时 · 已为 @alpha 自动开启新会话（Epoch #2）', { reason: 'idle_expired', previousTokens: 350000 });
    assert.deepEqual(parsedIdle, { isRollover: true, kind: 'idle', partnerId: 'alpha', rolloverK: null });

    const report = collectSessionRetrospective({
      since: '2026-12-14T00:00:00Z',
      until: '2026-12-16T00:00:00Z',
      dbPath,
      includeHidden: true,
      maxMsgChars: 800,
      days: 2,
      repoRoot: root,
    });

    assert.equal(report.kpis.epochRollovers, 9);
    assert.equal(report.kpis.idleRollovers, 2);
    assert.equal(report.kpis.capacityRollovers, 7);
    assert.equal(report.kpis.maxRolloverK, 320);
    assert.deepEqual(report.kpis.capacityRolloversByPartner, {
      alpha: 1, beta: 1, gamma: 1, 'lead-code': 3, default: 1,
    });

    const quantSess = report.sessions.find((s: { id: string }) => s.id === 'conv_bundled_quant-research');
    assert.equal(quantSess.counts.idleRollovers, 2);
    assert.equal(quantSess.counts.capacityRollovers, 3);
    assert.equal(quantSess.counts.maxRolloverK, 240);

    const highRolloverAnomalies = report.anomalies.filter((a: { category: string }) => a.category === 'high_epoch_rollover');
    assert.equal(highRolloverAnomalies.length, 1);
    assert.equal(highRolloverAnomalies[0].conversationId, 'conv_bundled_mbot-core');
    assert.equal(highRolloverAnomalies[0].ref, 'conv_bundled_mbot-core');

    const highCtxAnomalies = report.anomalies.filter((a: { category: string }) => a.category === 'high_context_turn');
    assert.equal(highCtxAnomalies.length, 1);
    assert.equal(highCtxAnomalies[0].severity, 'medium');
    assert.equal(highCtxAnomalies[0].maxRolloverK, 320);
    assert.equal(highCtxAnomalies[0].ref, 'conv_bundled_mbot-core');
    assert.match(highCtxAnomalies[0].summary, /320K/);

    const dupJobAnomalies = report.anomalies.filter((a: { category: string }) => a.category === 'duplicate_dispatch_job');
    assert.equal(dupJobAnomalies.length, 1);
    assert.equal(dupJobAnomalies[0].conversationId, 'conv_bundled_quant-research');
    assert.equal(dupJobAnomalies[0].ref, 'conv_bundled_quant-research');
    assert.equal(dupJobAnomalies[0].waveId, 'wave-1');
    assert.equal(dupJobAnomalies[0].count, 2);

    const overviewMd = formatRetroOverviewMarkdown(report);
    assert.match(overviewMd, /`conv_bundled_quant-research`/);
    assert.match(overviewMd, /`conv_bundled_mbot-core`/);
    assert.match(overviewMd, /`conv_15dbd8ac`/);
    assert.doesNotMatch(overviewMd, /`conv_bundled_`/);
    assert.match(overviewMd, /idle 2 \/ cap 7, max 320K/);
  });
});
