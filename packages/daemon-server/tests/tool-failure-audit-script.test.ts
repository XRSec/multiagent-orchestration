/**
 * Purpose: Unit & integration tests for scripts/tool-failure-audit.mjs (soft/hard failure classification, SQLite + AGY JSONL scanning, codemode dossier export).
 * Context: Verifies zero-dependency tool-call failure auditing without touching live user stateDir.
 * Exports/Usage: Executed via `node --test packages/daemon-server/tests/tool-failure-audit-script.test.ts`.
 * Prerequisites: Node >= 22.18.0 (node:test, node:assert/strict, node:sqlite), ../../../scripts/tool-failure-audit.mjs.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, it } from 'node:test';
// @ts-expect-error -- untyped ESM CLI script without .d.ts
import { classifyToolFailure, collectToolFailureAudit, parseToolAuditArgs, runToolFailureAudit } from '../../../scripts/tool-failure-audit.mjs';

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0, tempDirs.length)) fs.rmSync(dir, { recursive: true, force: true });
});

function mkTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

describe('scripts/tool-failure-audit.mjs', () => {
  it('classifies soft-failed codemode errors, relative read_file paths, and non-zero run_command exits', () => {
    const cmTimeout = classifyToolFailure({
      toolName: 'mcp:mbot-runtime:codemode',
      status: 'completed',
      output: 'Encountered error in step execution: Error: codemode execution timed out after 65000ms',
      args: { code: 'await tools.dispatch_job(...)' },
    });
    assert.equal(cmTimeout?.category, 'codemode_timeout');

    const cmType = classifyToolFailure({
      toolName: 'mcp:mbot-runtime:codemode',
      status: 'DONE',
      output: 'Created At: 2026-12-15\nCompleted At: 2026-12-15\nEncountered error in step execution: Error: TypeError: (board.affairs || []).filter is not a function',
      args: {},
    });
    assert.equal(cmType?.category, 'codemode_script_error');

    const rfRel = classifyToolFailure({
      toolName: 'read_file',
      status: 'failed',
      output: 'declaring permissions: failed to parse path: docs/foo.md must be an absolute path: path is not absolute',
      args: { Path: 'docs/foo.md' },
    });
    assert.equal(rfRel?.category, 'read_file_relative_path');

    const rfEnc = classifyToolFailure({
      toolName: 'read_file',
      status: 'failed',
      output: 'file does not exist',
      args: { Path: '/tmp/Application%20Support/task.log' },
    });
    assert.equal(rfEnc?.category, 'read_file_url_encoded_path');

    const okCall = classifyToolFailure({
      toolName: 'mcp:mbot-runtime:codemode',
      status: 'completed',
      output: '{"ok":true}',
      args: {},
    });
    assert.equal(okCall, null);

    const mbotTimeout = classifyToolFailure({
      toolName: 'mcp:mbot-runtime:mbot_codemode',
      status: 'completed',
      output: 'Encountered error in step execution: Error: mbot_codemode execution timed out after 65000ms',
      args: { code: 'await tools.dispatch_job(...)' },
    });
    assert.equal(mbotTimeout?.category, 'codemode_timeout');

    const mbotType = classifyToolFailure({
      toolName: 'mcp:mbot-runtime:mbot_codemode',
      status: 'DONE',
      output: 'Created At: 2026-12-15\nCompleted At: 2026-12-15\nEncountered error in step execution: Error: TypeError: (board.affairs || []).filter is not a function',
      args: {},
    });
    assert.equal(mbotType?.category, 'codemode_script_error');

    const mbotOkCall = classifyToolFailure({
      toolName: 'mcp:mbot-runtime:mbot_codemode',
      status: 'completed',
      output: '{"ok":true}',
      args: {},
    });
    assert.equal(mbotOkCall, null);
  });

  it('scans SQLite + AGY transcript_full.jsonl and exports summary + codemode dossier', () => {
    const root = mkTempDir('mbot-tool-audit-');
    const dbPath = path.join(root, 'daemon.sqlite');
    const agyDir = path.join(root, 'agy');
    const outDir = path.join(root, 'out');

    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE conversations (id TEXT PRIMARY KEY, title TEXT);
      CREATE TABLE messages (row_id INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT, conversation_id TEXT, sender_id TEXT, created_at TEXT, meta_json TEXT);
      CREATE TABLE managed_harness_runs (run_id TEXT PRIMARY KEY, parent_conversation_id TEXT, role TEXT, title TEXT, tool_calls_json TEXT, started_at TEXT);
    `);
    db.prepare('INSERT INTO conversations VALUES (?, ?)').run('conv_1', 'Test Group');
    db.prepare('INSERT INTO messages (id, conversation_id, sender_id, created_at, meta_json) VALUES (?, ?, ?, ?, ?)').run(
      'm1', 'conv_1', 'lead-orchestrator', '2026-12-14T10:00:00Z',
      JSON.stringify({
        trajectory: {
          toolCalls: [{
            toolCallId: 'c1',
            toolName: 'call_mcp_tool',
            status: 'completed',
            arguments: { ServerName: 'mbot-runtime', ToolName: 'codemode', Arguments: { code: 'board.affairs.filter()' } },
            outputPreview: 'Encountered error in step execution: Error: TypeError: board.affairs.filter is not a function',
          }],
        },
      }),
    );
    db.prepare('INSERT INTO messages (id, conversation_id, sender_id, created_at, meta_json) VALUES (?, ?, ?, ?, ?)').run(
      'm2', 'conv_1', 'lead-orchestrator', '2026-12-14T10:05:00Z',
      JSON.stringify({
        trajectory: {
          toolCalls: [{
            toolCallId: 'c2',
            toolName: 'call_mcp_tool',
            status: 'completed',
            arguments: { ServerName: 'mbot-runtime', ToolName: 'mbot_codemode', Arguments: { code: 'await tools.board_page({ limit: 5 })' } },
            outputPreview: '{"entries":[]}',
          }],
        },
      }),
    );
    db.close();

    const agyLogs = path.join(agyDir, 'acc1', '.gemini', 'antigravity-cli', 'brain', 'sess-1234', '.system_generated', 'logs');
    fs.mkdirSync(agyLogs, { recursive: true });
    fs.writeFileSync(path.join(agyLogs, 'transcript_full.jsonl'), [
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-14T11:00:00Z',
        tool_calls: [
          { name: 'call_mcp_tool', args: { ServerName: 'mbot-runtime', ToolName: 'codemode', Arguments: { code: 'await tools.dispatch_job({})' } } },
          { name: 'read_file', args: { Path: 'relative/file.ts' } },
        ],
      }),
      JSON.stringify({
        type: 'GENERIC', step_index: 2, status: 'DONE', created_at: '2026-12-14T11:01:05Z',
        content: 'Created At: x\nCompleted At: y\nEncountered error in step execution: Error: codemode execution timed out after 65000ms',
      }),
      JSON.stringify({
        type: 'GENERIC', step_index: 3, status: 'ERROR', created_at: '2026-12-14T11:01:06Z',
        content: 'declaring permissions: failed to parse path: relative/file.ts must be an absolute path',
      }),
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-14T11:02:00Z',
        tool_calls: [
          { name: 'call_mcp_tool', args: { ServerName: 'mbot-runtime', ToolName: 'mbot_codemode', Arguments: { code: 'await tools.board_page({})' } } },
        ],
      }),
      JSON.stringify({
        type: 'GENERIC', step_index: 4, status: 'DONE', created_at: '2026-12-14T11:02:05Z',
        content: 'Created At: x\nCompleted At: y\nEncountered error in step execution: Error: TypeError: tools.board_page is not a function',
      }),
      JSON.stringify({
        type: 'ERROR_MESSAGE', step_index: 5, status: 'DONE', created_at: '2026-12-14T11:05:00Z',
        error: 'API error (attempt 1): stream reading error: unexpected EOF',
      }),
    ].join('\n'), 'utf8');

    const opts = parseToolAuditArgs([
      '--since', '2026-12-12T00:00:00Z', '--until', '2026-12-15T23:59:59Z',
      '--db', dbPath, '--agy-dir', agyDir, '--out', outDir,
    ]);
    const report = collectToolFailureAudit(opts);
    assert.equal(report.totals.sqliteCodemodeCalls, 2);
    assert.equal(report.totals.sqliteCodemodeFailures, 1);
    assert.equal(report.totals.agyCodemodeCalls, 2);
    assert.equal(report.totals.agyCodemodeFailures, 2);
    assert.equal(report.totals.agyFailures, 3);
    assert.equal(report.totals.agyApiErrors, 1);
    assert.equal(report.sqlite.callsByTool['mcp:mbot-runtime:mbot_codemode'], 1);
    assert.equal(report.sqlite.callsByTool['mcp:mbot-runtime:codemode'], 1);
    assert.equal(report.agy.callsByTool['mcp:mbot-runtime:mbot_codemode'], 1);
    assert.equal(report.agy.callsByTool['mcp:mbot-runtime:codemode'], 1);

    runToolFailureAudit([
      '--since', '2026-12-12T00:00:00Z', '--until', '2026-12-15T23:59:59Z',
      '--db', dbPath, '--agy-dir', agyDir, '--out', outDir, '--json',
    ]);
    assert.ok(fs.existsSync(path.join(outDir, 'tool-failures.json')));
    assert.ok(fs.existsSync(path.join(outDir, 'tool-failures-summary.md')));
    assert.ok(fs.existsSync(path.join(outDir, 'codemode-failures.md')));
  });
});
