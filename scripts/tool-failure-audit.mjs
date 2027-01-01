#!/usr/bin/env node
/**
 * Purpose: Zero-dependency read-only CLI that audits tool-call failures (especially mbot-runtime codemode errors) across MBot SQLite and AGY raw transcripts.
 * Context: Surfaces both hard tool failures and soft-failed MCP/codemode responses (status=completed/DONE with embedded step errors), grouping by root-cause signature.
 * Exports/Usage: Export parseToolAuditArgs, resolveDefaultStateDir, classifyToolFailure, collectToolFailureAudit, formatToolFailureSummaryMarkdown, formatCodemodeFailuresMarkdown, runToolFailureAudit; CLI via `npm run retro:tools -- --days 3`.
 * Prerequisites: Node >= 22.18.0 ESM with built-in node:sqlite; zero external npm dependencies.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const DEFAULT_REPO_ROOT = path.resolve(path.dirname(__filename), '..');
const DEFAULT_DAYS = 3;
const DAY_MS = 24 * 60 * 60 * 1000;

const USAGE_TEXT = [
  'Usage: node scripts/tool-failure-audit.mjs [options]',
  '  --days <N>        Lookback window in days (default: 3)',
  '  --since <ISO>     Explicit ISO start timestamp (overrides --days)',
  '  --until <ISO>     Explicit ISO end timestamp (default: now)',
  '  --db <path>       Override MBot daemon.sqlite path',
  '  --agy-dir <path>  Override Antigravity accounts directory for raw transcript_full.jsonl scan',
  '  --no-raw-agy      Skip scanning raw AGY transcript_full.jsonl files',
  '  --out <dir>       Export directory (default: .mbot/retrospectives/<YYYY-MM-DD>-<N>d/tool-failures)',
  '  --no-write        Print summary to stdout without writing files',
  '  --json            Print JSON summary to stdout',
  '  -h, --help        Show this help message',
].join('\n');

function safeParseJson(raw, fallback = null) {
  if (typeof raw !== 'string' || !raw.trim()) return fallback;
  try { return JSON.parse(raw); } catch { return fallback; }
}

function clipText(raw, maxLen) {
  const s = String(raw ?? '').trim();
  return s.length <= maxLen ? s : `${s.slice(0, maxLen)}… [orig=${s.length}]`;
}

function stripAgyStepTimestamps(text) {
  return String(text ?? '').replace(/^(?:Created At:[^\n]*\n)?(?:Completed At:[^\n]*\n)?/i, '').trim();
}

export function resolveDefaultStateDir(env = process.env, platform = process.platform, homeDir = os.homedir()) {
  if (env.MBOT_STATE_DIR?.trim()) return env.MBOT_STATE_DIR.trim();
  if (platform === 'darwin') return path.join(homeDir, 'Library', 'Application Support', 'MBot');
  if (platform === 'win32') return path.join(env.APPDATA || path.join(homeDir, 'AppData', 'Roaming'), 'MBot');
  return path.join(env.XDG_DATA_HOME || path.join(homeDir, '.local', 'share'), 'mbot');
}

function readNextValue(argv, idx, flag) {
  const next = argv[idx + 1];
  if (next === undefined || next.startsWith('--')) throw new Error(`Missing value for ${flag}`);
  return next;
}

export function parseToolAuditArgs(argv = [], now = new Date()) {
  const opts = {
    days: DEFAULT_DAYS, since: null, until: now.toISOString(), dbPath: null, agyDir: null,
    includeRawAgy: true, outDir: null, noWrite: false, json: false, help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--') continue;
    if (arg === '-h' || arg === '--help') { opts.help = true; continue; }
    if (arg === '--json') { opts.json = true; continue; }
    if (arg === '--no-write') { opts.noWrite = true; continue; }
    if (arg === '--no-raw-agy') { opts.includeRawAgy = false; continue; }
    if (arg === '--days') { opts.days = Math.max(1, Number(readNextValue(argv, i++, arg)) || DEFAULT_DAYS); continue; }
    if (arg === '--since') { opts.since = new Date(readNextValue(argv, i++, arg)).toISOString(); continue; }
    if (arg === '--until') { opts.until = new Date(readNextValue(argv, i++, arg)).toISOString(); continue; }
    if (arg === '--db') { opts.dbPath = path.resolve(readNextValue(argv, i++, arg)); continue; }
    if (arg === '--agy-dir') { opts.agyDir = path.resolve(readNextValue(argv, i++, arg)); continue; }
    if (arg === '--out') { opts.outDir = path.resolve(readNextValue(argv, i++, arg)); continue; }
    throw new Error(`Unknown argument: ${arg}`);
  }
  const untilMs = Date.parse(opts.until);
  if (!opts.since) opts.since = new Date(untilMs - opts.days * DAY_MS).toISOString();
  if (!opts.outDir && !opts.noWrite) {
    const dayTag = opts.until.slice(0, 10);
    opts.outDir = path.join(DEFAULT_REPO_ROOT, '.mbot', 'retrospectives', `${dayTag}-${opts.days}d`, 'tool-failures');
  }
  return opts;
}

function resolveLogicalToolName(rawName, args) {
  const base = String(rawName || 'unknown');
  if (base === 'call_mcp_tool' && args && typeof args === 'object') {
    const srv = String(args.ServerName || args.serverName || args.server || '').trim();
    const tool = String(args.ToolName || args.toolName || args.tool || '').trim();
    if (srv || tool) return `mcp:${srv || 'unknown'}:${tool || 'unknown'}`;
  }
  if (/^mcp__([^_]+(?:-[^_]+)*)__(.+)$/.test(base)) {
    const m = /^mcp__([^_]+(?:-[^_]+)*)__(.+)$/.exec(base);
    return `mcp:${m[1]}:${m[2]}`;
  }
  return base;
}

function extractCodemodeSnippet(args) {
  if (!args || typeof args !== 'object') return '';
  const direct = typeof args.code === 'string' ? args.code : '';
  if (direct) return direct;
  const nested = args.Arguments && typeof args.Arguments === 'object' ? args.Arguments.code : '';
  return typeof nested === 'string' ? nested : '';
}

export function classifyToolFailure({ toolName, status, output, error, exitCode, args }) {
  const st = String(status || '').toLowerCase();
  const cleanOut = stripAgyStepTimestamps(output || '');
  const errStr = String(error || '').trim();
  const head = (errStr || cleanOut).slice(0, 800);
  const isCodemode = /codemode/i.test(toolName);
  const hardFail = st === 'failed' || st === 'error' || st === 'rejected' || st === 'cancelled' || Boolean(errStr);
  const stepErrMatch = /^Encountered error in step execution:\s*(.+)/im.exec(head);
  const softMcpErr = Boolean(stepErrMatch) || (isCodemode && /^(?:Error:|TypeError:|SyntaxError:|ReferenceError:|Script error|Tool error|Failed to )/im.test(head));
  const nonZeroCmd = toolName === 'run_command' && (
    (typeof exitCode === 'number' && exitCode !== 0) ||
    /^Command exited with code [1-9]\d*/im.test(head) ||
    /Command was terminated by signal or canceled/i.test(head)
  );
  const readFileSoftErr = toolName === 'read_file' && /^(?:file does not exist|declaring permissions:|failed to read|permission denied)/i.test(head);
  const editFileSoftErr = (toolName === 'edit_file' || toolName === 'write_file') && /^(?:declaring permissions:|failed to|target not found|old_string|match not found|file does not exist)/i.test(head);

  if (!hardFail && !softMcpErr && !nonZeroCmd && !readFileSoftErr && !editFileSoftErr) return null;

  const reasonLine = (stepErrMatch?.[1] || errStr || cleanOut.split('\n').find((l) => l.trim()) || 'unknown error').trim();
  if (isCodemode) {
    if (/timed out/i.test(head)) return { category: 'codemode_timeout', signature: 'codemode execution timed out', reason: clipText(reasonLine, 240) };
    if (/(?:TypeError|SyntaxError|ReferenceError|RangeError):/i.test(head)) {
      const m = /(?:TypeError|SyntaxError|ReferenceError|RangeError):[^\n]+/i.exec(head);
      return { category: 'codemode_script_error', signature: clipText(m ? m[0] : reasonLine, 120), reason: clipText(reasonLine, 240) };
    }
    return { category: 'codemode_other_error', signature: clipText(reasonLine, 120), reason: clipText(reasonLine, 240) };
  }
  if (toolName === 'read_file') {
    const p = String(args?.Path || args?.path || '');
    if (/must be an absolute path|path is not absolute/i.test(head)) return { category: 'read_file_relative_path', signature: 'relative path rejected (must be absolute)', reason: clipText(reasonLine, 240) };
    if (/%20/.test(p) && /does not exist/i.test(head)) return { category: 'read_file_url_encoded_path', signature: 'URL-encoded %20 path does not exist', reason: clipText(reasonLine, 240) };
    if (/file does not exist|ENOENT/i.test(head)) return { category: 'read_file_not_found', signature: 'file does not exist', reason: clipText(reasonLine, 240) };
    return { category: 'read_file_other', signature: clipText(reasonLine, 120), reason: clipText(reasonLine, 240) };
  }
  if (toolName === 'run_command') {
    if (/terminated by signal or canceled/i.test(head)) return { category: 'run_command_terminated', signature: 'command terminated/canceled', reason: clipText(reasonLine, 240) };
    const codeM = /Command exited with code (\d+)/i.exec(head);
    const sig = codeM ? `exit code ${codeM[1]}` : (typeof exitCode === 'number' ? `exit code ${exitCode}` : clipText(reasonLine, 100));
    return { category: 'run_command_failed', signature: sig, reason: clipText(reasonLine, 240) };
  }
  if (toolName === 'edit_file' || toolName === 'write_file') {
    return { category: 'file_edit_failed', signature: clipText(reasonLine, 120), reason: clipText(reasonLine, 240) };
  }
  if (toolName === 'define_subagent' && /already exists/i.test(head)) {
    return { category: 'define_subagent_duplicate', signature: 'agent name already exists', reason: clipText(reasonLine, 240) };
  }
  return { category: 'tool_other_error', signature: clipText(reasonLine, 120), reason: clipText(reasonLine, 240) };
}

function walkSqliteToolCalls(list, ctx, acc) {
  if (!Array.isArray(list)) return;
  for (const tc of list) {
    if (!tc || typeof tc !== 'object') continue;
    const args = typeof tc.arguments === 'string' ? safeParseJson(tc.arguments, {}) : (tc.arguments || {});
    const rawName = tc.toolName || tc.canonicalName || tc.name || 'unknown';
    const toolName = resolveLogicalToolName(rawName, args);
    acc.totalCalls += 1;
    acc.callsByTool[toolName] = (acc.callsByTool[toolName] || 0) + 1;
    const outStr = typeof tc.outputPreview === 'string'
      ? tc.outputPreview
      : (typeof tc.output === 'string' ? tc.output : (typeof tc.result === 'string' ? tc.result : ''));
    const cls = classifyToolFailure({ toolName, status: tc.status, output: outStr, error: tc.error, args });
    if (cls) {
      acc.failures.push({
        source: ctx.source,
        sessionRef: ctx.sessionRef,
        convId: ctx.convId || null,
        title: ctx.title || '',
        actor: ctx.actor || '',
        timestamp: ctx.timestamp || '',
        toolCallId: tc.toolCallId || tc.id || null,
        toolName,
        rawToolName: rawName,
        status: String(tc.status || 'unknown'),
        category: cls.category,
        signature: cls.signature,
        reason: cls.reason,
        codemodeCode: /codemode/i.test(toolName) ? clipText(extractCodemodeSnippet(args), 900) : '',
        argsPreview: clipText(JSON.stringify(args || {}), 280),
        outputPreview: clipText(stripAgyStepTimestamps(outStr || String(tc.error || '')), 420),
      });
    }
    if (tc.subagent && Array.isArray(tc.subagent.toolCalls)) {
      walkSqliteToolCalls(tc.subagent.toolCalls, { ...ctx, actor: `${ctx.actor}>subagent` }, acc);
    }
  }
}

function scanSqliteSource(dbPath, sinceIso, untilIso) {
  const acc = { totalCalls: 0, callsByTool: {}, failures: [] };
  if (!fs.existsSync(dbPath)) return acc;
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => String(r.name)));
    if (tables.has('messages')) {
      const msgRows = db.prepare(`
        SELECT m.row_id, m.id, m.conversation_id, c.title AS conv_title, m.sender_id, m.created_at, m.meta_json
        FROM messages m LEFT JOIN conversations c ON c.id = m.conversation_id
        WHERE m.created_at >= ? AND m.created_at <= ? AND m.meta_json IS NOT NULL
        ORDER BY m.row_id ASC
      `).all(sinceIso, untilIso);
      for (const m of msgRows) {
        const meta = safeParseJson(m.meta_json);
        walkSqliteToolCalls(meta?.trajectory?.toolCalls, {
          source: 'sqlite:message',
          sessionRef: `${String(m.conversation_id).slice(0, 13)}#row${m.row_id}`,
          convId: m.conversation_id,
          title: m.conv_title || '',
          actor: m.sender_id || '',
          timestamp: m.created_at || '',
        }, acc);
      }
    }
    if (tables.has('managed_harness_runs')) {
      const runRows = db.prepare(`
        SELECT run_id, parent_conversation_id, role, title, tool_calls_json, started_at
        FROM managed_harness_runs
        WHERE started_at >= ? AND started_at <= ? AND tool_calls_json IS NOT NULL
        ORDER BY started_at DESC
      `).all(sinceIso, untilIso);
      for (const r of runRows) {
        walkSqliteToolCalls(safeParseJson(r.tool_calls_json), {
          source: 'sqlite:managed_run',
          sessionRef: `run:${String(r.run_id).slice(0, 8)}`,
          convId: r.parent_conversation_id,
          title: r.title || '',
          actor: r.role || '',
          timestamp: r.started_at || '',
        }, acc);
      }
    }
  } finally {
    db.close();
  }
  return acc;
}

function collectRecentAgyTranscripts(rootDir, sinceMs) {
  const found = [];
  if (!rootDir || !fs.existsSync(rootDir)) return found;
  const walk = (dir) => {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name === 'transcript_full.jsonl') {
        try { if (fs.statSync(p).mtimeMs >= sinceMs) found.push(p); } catch { /* ignore */ }
      }
    }
  };
  walk(rootDir);
  return found;
}

function scanSingleAgyTranscript(filePath, sinceIso, untilIso, acc) {
  const sessionId = path.basename(path.dirname(path.dirname(path.dirname(filePath))));
  const lines = fs.readFileSync(filePath, 'utf8').split('\n');
  const pendingFifo = [];
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    const obj = safeParseJson(line);
    if (!obj) continue;
    const ts = typeof obj.created_at === 'string' ? obj.created_at : '';
    const inWindow = !ts || (ts >= sinceIso && ts <= untilIso);
    if (obj.type === 'PLANNER_RESPONSE' && Array.isArray(obj.tool_calls)) {
      for (const tc of obj.tool_calls) {
        const args = tc?.args || tc?.arguments || {};
        const toolName = resolveLogicalToolName(tc?.name || 'unknown', args);
        pendingFifo.push({ rawName: tc?.name || 'unknown', toolName, args, createdAt: ts, inWindow });
        if (inWindow) {
          acc.totalCalls += 1;
          acc.callsByTool[toolName] = (acc.callsByTool[toolName] || 0) + 1;
        }
      }
      continue;
    }
    if (obj.type === 'GENERIC') {
      const matched = pendingFifo.shift();
      if (!matched || (!matched.inWindow && !inWindow)) continue;
      const contentStr = typeof obj.content === 'string' ? obj.content : '';
      const cls = classifyToolFailure({
        toolName: matched.toolName,
        status: obj.status,
        output: contentStr,
        error: obj.error,
        exitCode: obj.exit_code,
        args: matched.args,
      });
      if (cls) {
        acc.failures.push({
          source: 'agy:transcript',
          sessionRef: `agy:${sessionId.slice(0, 8)}#step${obj.step_index ?? '?'}`,
          convId: sessionId,
          title: `AGY session ${sessionId.slice(0, 8)}`,
          actor: 'agy',
          timestamp: ts || matched.createdAt || '',
          toolCallId: `step_${obj.step_index ?? ''}`,
          toolName: matched.toolName,
          rawToolName: matched.rawName,
          status: String(obj.status || 'unknown'),
          category: cls.category,
          signature: cls.signature,
          reason: cls.reason,
          codemodeCode: /codemode/i.test(matched.toolName) ? clipText(extractCodemodeSnippet(matched.args), 900) : '',
          argsPreview: clipText(JSON.stringify(matched.args || {}), 280),
          outputPreview: clipText(stripAgyStepTimestamps(contentStr || String(obj.error || '')), 420),
        });
      }
      continue;
    }
    if (obj.type === 'ERROR_MESSAGE' && inWindow) {
      const errText = String(obj.error || obj.content || 'upstream API error');
      acc.apiErrors.push({
        source: 'agy:transcript',
        sessionRef: `agy:${sessionId.slice(0, 8)}#step${obj.step_index ?? '?'}`,
        timestamp: ts,
        error: clipText(errText, 260),
      });
    }
  }
}

function summarizeClusters(failures) {
  const byCategory = new Map();
  const byTool = new Map();
  for (const f of failures) {
    byTool.set(f.toolName, (byTool.get(f.toolName) || 0) + 1);
    const key = `${f.toolName}::${f.category}::${f.signature}`;
    const cur = byCategory.get(key) || {
      toolName: f.toolName, category: f.category, signature: f.signature, count: 0, sampleRefs: [], sampleReason: f.reason,
    };
    cur.count += 1;
    if (cur.sampleRefs.length < 4 && !cur.sampleRefs.includes(f.sessionRef)) cur.sampleRefs.push(f.sessionRef);
    byCategory.set(key, cur);
  }
  return {
    byTool: Object.fromEntries([...byTool.entries()].sort((a, b) => b[1] - a[1])),
    clusters: [...byCategory.values()].sort((a, b) => b.count - a.count),
  };
}

function countCodemodeCalls(callsByTool) {
  let total = 0;
  for (const [toolName, count] of Object.entries(callsByTool)) {
    if (/codemode/i.test(toolName)) total += count;
  }
  return total;
}

export function collectToolFailureAudit(options) {
  const stateDir = resolveDefaultStateDir();
  const dbPath = options.dbPath || path.join(stateDir, 'daemon.sqlite');
  const agyDir = options.agyDir || path.join(stateDir, 'engines', 'antigravity', 'accounts');
  const sqliteAcc = scanSqliteSource(dbPath, options.since, options.until);
  const agyAcc = { filesScanned: 0, totalCalls: 0, callsByTool: {}, failures: [], apiErrors: [] };
  if (options.includeRawAgy) {
    const files = collectRecentAgyTranscripts(agyDir, Date.parse(options.since));
    agyAcc.filesScanned = files.length;
    for (const fp of files) scanSingleAgyTranscript(fp, options.since, options.until, agyAcc);
  }
  const sqliteSummary = summarizeClusters(sqliteAcc.failures);
  const agySummary = summarizeClusters(agyAcc.failures);
  const codemodeFailuresSqlite = sqliteAcc.failures.filter((f) => /codemode/i.test(f.toolName));
  const codemodeFailuresAgy = agyAcc.failures.filter((f) => /codemode/i.test(f.toolName));
  const sqliteRuntimeCalls = countCodemodeCalls(sqliteAcc.callsByTool);
  const agyRuntimeCalls = countCodemodeCalls(agyAcc.callsByTool);

  return {
    generatedAt: new Date().toISOString(),
    window: { since: options.since, until: options.until, days: options.days },
    totals: {
      sqliteCalls: sqliteAcc.totalCalls,
      sqliteFailures: sqliteAcc.failures.length,
      sqliteCodemodeCalls: sqliteRuntimeCalls,
      sqliteCodemodeFailures: codemodeFailuresSqlite.length,
      agyTranscriptFiles: agyAcc.filesScanned,
      agyCalls: agyAcc.totalCalls,
      agyFailures: agyAcc.failures.length,
      agyCodemodeCalls: agyRuntimeCalls,
      agyCodemodeFailures: codemodeFailuresAgy.length,
      agyApiErrors: agyAcc.apiErrors.length,
    },
    sqlite: { callsByTool: sqliteAcc.callsByTool, ...sqliteSummary, failures: sqliteAcc.failures },
    agy: { callsByTool: agyAcc.callsByTool, ...agySummary, failures: agyAcc.failures, apiErrors: agyAcc.apiErrors },
    codemodeFailures: { sqlite: codemodeFailuresSqlite, agy: codemodeFailuresAgy },
  };
}

export function formatToolFailureSummaryMarkdown(report) {
  const t = report.totals;
  const lines = [
    `# MBot Tool-Call & Codemode Failure Audit (${report.window.since.slice(0, 10)} ~ ${report.window.until.slice(0, 10)} · ${report.window.days}d)`,
    '',
    `- **Window (UTC)**: \`${report.window.since}\` -> \`${report.window.until}\``,
    `- **MBot SQLite (Persisted Messages + Managed Runs)**: ${t.sqliteCalls} calls · **${t.sqliteFailures} failures** · \`mbot-runtime:codemode\`: ${t.sqliteCodemodeCalls} calls / **${t.sqliteCodemodeFailures} failures**`,
    `- **AGY Raw Disk Transcripts (${t.agyTranscriptFiles} files)**: ${t.agyCalls} calls · **${t.agyFailures} failures** · \`mbot-runtime:codemode\`: ${t.agyCodemodeCalls} calls / **${t.agyCodemodeFailures} failures** · Upstream API Errors: **${t.agyApiErrors}**`,
    '',
    '## 1. Failure Clusters — AGY Raw Transcripts (Full Picture incl. Subagents)',
    '',
    '| Count | Tool | Category | Signature | Sample Refs |',
    '| ---: | :--- | :--- | :--- | :--- |',
  ];
  for (const c of report.agy.clusters.slice(0, 25)) {
    lines.push(`| ${c.count} | \`${c.toolName}\` | ${c.category} | ${c.signature.replace(/\|/g, '/')} | ${c.sampleRefs.join(', ')} |`);
  }
  lines.push('', '## 2. Failure Clusters — MBot SQLite (Messages & Managed Runs)', '', '| Count | Tool | Category | Signature | Sample Refs |', '| ---: | :--- | :--- | :--- | :--- |');
  for (const c of report.sqlite.clusters.slice(0, 25)) {
    lines.push(`| ${c.count} | \`${c.toolName}\` | ${c.category} | ${c.signature.replace(/\|/g, '/')} | ${c.sampleRefs.join(', ')} |`);
  }
  if (report.agy.apiErrors.length > 0) {
    lines.push('', `## 3. Upstream API / Stream Errors (${report.agy.apiErrors.length})`, '');
    for (const e of report.agy.apiErrors) {
      lines.push(`- [${e.timestamp.slice(0, 19)}] \`${e.sessionRef}\`: ${e.error}`);
    }
  }
  return `${lines.join('\n')}\n`;
}

export function formatCodemodeFailuresMarkdown(report) {
  const all = [...report.codemodeFailures.agy, ...report.codemodeFailures.sqlite];
  const lines = [
    `# Codemode Failure Dossier (${report.window.since.slice(0, 10)} ~ ${report.window.until.slice(0, 10)})`,
    '',
    `- **AGY Raw Transcript Codemode Failures**: ${report.codemodeFailures.agy.length}`,
    `- **MBot SQLite Codemode Failures**: ${report.codemodeFailures.sqlite.length}`,
    '',
  ];
  for (let i = 0; i < all.length; i += 1) {
    const f = all[i];
    lines.push(
      `## #${i + 1} [${f.source}] ${f.sessionRef} (${f.timestamp.slice(0, 19)}) · ${f.category}`,
      `- **Tool**: \`${f.toolName}\` (status=\`${f.status}\`)`,
      `- **Reason**: ${f.reason}`,
      '',
      '### Script Snippet',
      '```js',
      f.codemodeCode || f.argsPreview,
      '```',
      '',
      '### Error Output',
      '```text',
      f.outputPreview,
      '```',
      '',
    );
  }
  return `${lines.join('\n')}\n`;
}

export function runToolFailureAudit(argv = process.argv.slice(2)) {
  const opts = parseToolAuditArgs(argv);
  if (opts.help) { process.stdout.write(`${USAGE_TEXT}\n`); return null; }
  const report = collectToolFailureAudit(opts);
  const summaryMd = formatToolFailureSummaryMarkdown(report);
  const codemodeMd = formatCodemodeFailuresMarkdown(report);
  if (!opts.noWrite && opts.outDir) {
    fs.mkdirSync(opts.outDir, { recursive: true });
    fs.writeFileSync(path.join(opts.outDir, 'tool-failures.json'), `${JSON.stringify(report, null, 2)}\n`, 'utf8');
    fs.writeFileSync(path.join(opts.outDir, 'tool-failures-summary.md'), summaryMd, 'utf8');
    fs.writeFileSync(path.join(opts.outDir, 'codemode-failures.md'), codemodeMd, 'utf8');
  }
  if (opts.json) process.stdout.write(`${JSON.stringify({ outDir: opts.outDir, totals: report.totals, agyClusters: report.agy.clusters.slice(0, 15), sqliteClusters: report.sqlite.clusters.slice(0, 15) }, null, 2)}\n`);
  else process.stdout.write(`${summaryMd}${opts.outDir ? `\n[retro:tools] Exported tool-failure dossier to ${opts.outDir}\n` : ''}`);
  return report;
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  runToolFailureAudit(process.argv.slice(2));
}
