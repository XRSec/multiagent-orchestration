#!/usr/bin/env node
/**
 * Purpose: Zero-dependency read-only CLI for progressive-disclosure MBot task review (body-only projection).
 * Context: Prevents context-window flooding by separating compact indexes from clean reply bodies (stripping tool_calls_json & meta_json).
 * Exports/Usage: `node tools/mbot-task-reader/cli.mjs <stats|index|replies|runs|run-body|failures|events> [args] [--json]`.
 * Prerequisites: Node >= 22.18.0 (built-in node:sqlite) and ./lib/queries.mjs.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  openReadOnlyDb,
  queryBlackboardEvents,
  queryConversationIndex,
  queryConversationReplies,
  queryConversationRuns,
  queryDatabaseStats,
  queryFailureRuns,
  queryRunBody,
} from './lib/queries.mjs';

const DEFAULT_WORKSPACE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

function printHelp() {
  process.stdout.write([
    'Usage: node tools/mbot-task-reader/cli.mjs <command> [target] [options]',
    '',
    'Commands (all read-only, stripping raw tool_calls_json & meta_json):',
    '  stats                                         DB signal-vs-noise compression summary',
    '  index [--origin all|human|mcp|api|legacy] [--non-empty] [--query <str>] [--offset 0] [--limit 30]',
    '  replies <convIdPrefix> [--role partner|user|all] [--max-chars 2000] [--offset 0] [--limit 20]',
    '  runs <convIdPrefix> [--status all|completed|failed|aborted|running] [--limit 40]',
    '  run-body <runIdPrefix> [--max-chars 2200] [--include-files]',
    '  failures [--limit 25]                         List non-completed runs across all conversations',
    '  events [--kind all|pass|dispatch] [--track <str>] [--limit 40]',
    '',
    'Global flags: --db <path>  --events <path>  --json  --help',
  ].join('\n') + '\n');
}

export function parseArgs(argv) {
  const positionals = [];
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') { flags.help = true; continue; }
    if (arg === '--json' || arg === '--non-empty' || arg === '--include-files') {
      flags[arg.slice(2)] = true;
      continue;
    }
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      if (eq >= 0) {
        flags[arg.slice(2, eq)] = arg.slice(eq + 1);
      } else {
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith('--')) {
          flags[arg.slice(2)] = next;
          i += 1;
        } else {
          flags[arg.slice(2)] = true;
        }
      }
      continue;
    }
    positionals.push(arg);
  }
  return { command: positionals[0] || 'help', target: positionals[1], flags };
}

function formatIndex(res) {
  const lines = [`# Conversations (${res.items.length}/${res.total}, offset=${res.offset})`, ''];
  lines.push('| ID | Origin | Msgs (Replies) | Body vs Meta | Runs (Fail) | RunBody vs Tools | Updated | Title |');
  lines.push('| :--- | :--- | :---: | :---: | :---: | :---: | :--- | :--- |');
  for (const c of res.items) {
    lines.push(
      `| \`${c.id.slice(0, 13)}\` | ${c.origin} | ${c.msgCount} (${c.replyCount}) | ${c.bodyKB}K / ${c.metaKB}K | ${c.runCount} (${c.nonOkRuns}) | ${c.runBodyKB}K / ${c.runToolsKB}K | ${c.updatedAt.slice(5, 16)} | ${c.title.replace(/\|/g, '/').slice(0, 56)} |`,
    );
  }
  return lines.join('\n') + '\n';
}

function formatReplies(res) {
  const lines = [
    `# Replies: ${res.title} (\`${res.conversationId}\`)`,
    `Showing ${res.items.length}/${res.totalMessages} (offset=${res.offset})`,
    '',
  ];
  for (const m of res.items) {
    lines.push(`## [row ${m.rowId}] ${m.senderKind}:${m.senderId} (${m.createdAt.slice(0, 19)}, ${m.origChars} chars)`);
    lines.push(m.body || '(empty)');
    lines.push('');
  }
  return lines.join('\n');
}

function formatRuns(res) {
  const lines = [`# Runs: ${res.title} (\`${res.conversationId}\`) — ${res.runs.length} runs`, ''];
  lines.push('| RunID | Role | Status | Dur | OutChars | StrippedTools | Error | Title |');
  lines.push('| :--- | :--- | :--- | ---: | ---: | ---: | :--- | :--- |');
  for (const r of res.runs) {
    const dur = r.durationSec != null ? `${r.durationSec}s` : '-';
    const err = r.error ? r.error.replace(/\|/g, '/').slice(0, 48) : '-';
    lines.push(
      `| \`${r.runId.slice(0, 8)}\` | ${r.role} | ${r.status} | ${dur} | ${r.outChars} | ${r.toolCallsKB}K | ${err} | ${r.title.replace(/\|/g, '/').slice(0, 50)} |`,
    );
  }
  return lines.join('\n') + '\n';
}

function formatRunBody(res) {
  const lines = [
    `# Run \`${res.runId.slice(0, 8)}\` (${res.role} · ${res.status} · ${res.durationSec ?? '-'}s · ${res.harness}/${res.model})`,
    `Title: ${res.title}`,
  ];
  if (res.error) lines.push(`Error: ${res.error}`);
  if (res.touchedFiles && res.touchedFiles.length > 0) {
    lines.push(`Files (${res.touchedFiles.length}): ${res.touchedFiles.join(', ')}`);
  }
  lines.push('', res.body || '(empty output)', '');
  return lines.join('\n');
}

function formatFailures(items) {
  const lines = [`# Non-Completed Managed Harness Runs (${items.length})`, ''];
  lines.push('| RunID | Conv | Role | Status | Dur | Error | Title |');
  lines.push('| :--- | :--- | :--- | :--- | ---: | :--- | :--- |');
  for (const r of items) {
    const dur = r.durationSec != null ? `${r.durationSec}s` : '-';
    const err = (r.error || '-').replace(/\|/g, '/').slice(0, 52);
    lines.push(
      `| \`${r.runId.slice(0, 8)}\` | \`${String(r.conversationId).slice(0, 13)}\` | ${r.role} | ${r.status} | ${dur} | ${err} | ${r.title.replace(/\|/g, '/').slice(0, 46)} |`,
    );
  }
  return lines.join('\n') + '\n';
}

function formatEvents(items) {
  const lines = [`# Blackboard Events (${items.length})`, ''];
  for (const ev of items) {
    lines.push(`- **${ev.track || '-'}** [${ev.kind}] (${String(ev.ts || '').slice(5, 16)}, ${ev.actor}): ${ev.summary}`);
  }
  return lines.join('\n') + '\n';
}

function formatStats(s) {
  return [
    '# MBot Task Data Signal-vs-Noise Summary',
    `- Messages: ${s.messages.total} total (${s.messages.partnerReplies} partner replies) | clean bodies = ${s.messages.bodyKB} KB vs raw meta_json = ${s.messages.metaKB} KB`,
    `- Managed Runs: ${s.runs.total} total (completed=${s.runs.completed}, failed=${s.runs.failed}, aborted=${s.runs.aborted}) | clean final_output = ${s.runs.outputKB} KB vs tool_calls_json = ${s.runs.toolCallsKB} KB, thinking = ${s.runs.thinkingKB} KB`,
    `- Body-only projection removes **${s.compressionRatio}x** raw payload bloat.`,
  ].join('\n') + '\n';
}

function executeDbCommand(db, command, target, flags) {
  if (command === 'stats') {
    const data = queryDatabaseStats(db);
    return { data, text: formatStats(data) };
  }
  if (command === 'index') {
    const data = queryConversationIndex(db, {
      origin: flags.origin,
      nonEmpty: flags['non-empty'],
      query: flags.query,
      offset: flags.offset,
      limit: flags.limit,
    });
    return { data, text: formatIndex(data) };
  }
  if (command === 'replies') {
    if (!target) throw new Error('replies requires <convIdPrefix>');
    const data = queryConversationReplies(db, target, {
      role: flags.role,
      maxChars: flags['max-chars'],
      userMaxChars: flags['user-max-chars'],
      offset: flags.offset,
      limit: flags.limit,
    });
    return { data, text: formatReplies(data) };
  }
  if (command === 'runs') {
    if (!target) throw new Error('runs requires <convIdPrefix>');
    const data = queryConversationRuns(db, target, { status: flags.status, limit: flags.limit });
    return { data, text: formatRuns(data) };
  }
  if (command === 'run-body') {
    if (!target) throw new Error('run-body requires <runIdPrefix>');
    const data = queryRunBody(db, target, {
      maxChars: flags['max-chars'],
      includeFiles: flags['include-files'],
    });
    return { data, text: formatRunBody(data) };
  }
  if (command === 'failures') {
    const data = queryFailureRuns(db, { limit: flags.limit });
    return { data, text: formatFailures(data) };
  }
  throw new Error(`Unknown command: ${command}`);
}

export function runCli(argv = process.argv.slice(2)) {
  const { command, target, flags } = parseArgs(argv);
  if (flags.help || command === 'help') {
    printHelp();
    return 0;
  }
  const dbPath = path.resolve(flags.db || path.join(DEFAULT_WORKSPACE, '.mbot/daemon.sqlite'));
  const eventsPath = path.resolve(flags.events || path.join(DEFAULT_WORKSPACE, '.mbot/dev-blackboard/events.jsonl'));

  if (command === 'events') {
    const data = queryBlackboardEvents(eventsPath, { kind: flags.kind, track: flags.track, limit: flags.limit });
    process.stdout.write(flags.json ? `${JSON.stringify(data, null, 2)}\n` : formatEvents(data));
    return 0;
  }

  const db = openReadOnlyDb(dbPath);
  try {
    const { data, text } = executeDbCommand(db, command, target, flags);
    process.stdout.write(flags.json ? `${JSON.stringify(data, null, 2)}\n` : text);
    return 0;
  } finally {
    db.close();
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = runCli(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`mbot-task-reader error: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 1;
  }
}
