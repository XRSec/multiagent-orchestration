#!/usr/bin/env node
/**
 * Purpose: Zero-dependency read-only CLI that exports multi-day MBot session dossiers, KPIs, and anomaly signals for structured retrospectives.
 * Context: Bridges MBot SQLite history (conversations, messages, runs, dispatch jobs, blackboard affairs, callbacks) into compact Markdown/JSON packets for agent collection & audit passes.
 * Exports/Usage: Export parseRetroArgs, resolveDefaultDbPath, collectSessionRetrospective, formatRetroOverviewMarkdown, formatSessionDossierMarkdown, runSessionRetrospective; CLI via `npm run retro -- --days 3`.
 * Prerequisites: Node >= 22.18.0 ESM with built-in node:sqlite; zero external npm dependencies.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import {
  aggregateCapacityRolloversByPartner,
  detectAllAnomalies,
  formatConversationRef,
  normalizeDispatchTitle,
  parseRolloverInfo,
  summarizeSessionRollovers,
  truncateText,
  scanDiskMemoryAndBlackboards,
} from './session-retrospective-helpers.mjs';

export { formatConversationRef, normalizeDispatchTitle, parseRolloverInfo };

const __filename = fileURLToPath(import.meta.url);
const DEFAULT_REPO_ROOT = path.resolve(path.dirname(__filename), '..');
const DEFAULT_DAYS = 3;
const DEFAULT_MAX_MSG_CHARS = 800;
const DAY_MS = 24 * 60 * 60 * 1000;

const USAGE_TEXT = [
  'Usage: node scripts/session-retrospective.mjs [options]',
  '  --days <N>            Lookback window in days (default: 3)',
  '  --since <ISO>         Explicit ISO start timestamp (overrides --days)',
  '  --until <ISO>         Explicit ISO end timestamp (default: now)',
  '  --db <path>           Override MBot daemon.sqlite path',
  '  --out <dir>           Export directory (default: .mbot/retrospectives/<YYYY-MM-DD>-<N>d)',
  '  --no-write            Print overview to stdout without writing files',
  '  --max-msg-chars <N>   Max chars per message in exported dossiers (default: 800, 0 = unlimited)',
  '  --exclude-hidden      Skip hiddenInSidebar source-session DMs',
  '  --json                Print JSON summary to stdout',
  '  -h, --help            Show this help message',
].join('\n');

function safeParseJson(raw, fallback = null) {
  if (typeof raw !== 'string' || !raw.trim()) return fallback;
  try { return JSON.parse(raw); } catch { return fallback; }
}

export function resolveDefaultDbPath(env = process.env, platform = process.platform, homeDir = os.homedir()) {
  if (env.MBOT_STATE_DIR?.trim()) return path.join(env.MBOT_STATE_DIR.trim(), 'daemon.sqlite');
  if (platform === 'darwin') return path.join(homeDir, 'Library', 'Application Support', 'MBot', 'daemon.sqlite');
  if (platform === 'win32') return path.join(env.APPDATA || path.join(homeDir, 'AppData', 'Roaming'), 'MBot', 'daemon.sqlite');
  return path.join(env.XDG_DATA_HOME || path.join(homeDir, '.local', 'share'), 'mbot', 'daemon.sqlite');
}

function readNextValue(argv, idx, flag) {
  const next = argv[idx + 1];
  if (next === undefined || next.startsWith('--')) throw new Error(`Missing value for ${flag}`);
  return next;
}

export function parseRetroArgs(argv = [], now = new Date()) {
  const opts = {
    days: DEFAULT_DAYS, since: null, until: now.toISOString(), dbPath: null, outDir: null,
    noWrite: false, maxMsgChars: DEFAULT_MAX_MSG_CHARS, includeHidden: true, json: false, help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--') continue;
    if (arg === '-h' || arg === '--help') { opts.help = true; continue; }
    if (arg === '--json') { opts.json = true; continue; }
    if (arg === '--no-write') { opts.noWrite = true; continue; }
    if (arg === '--exclude-hidden') { opts.includeHidden = false; continue; }
    if (arg === '--days') { opts.days = Math.max(1, Number(readNextValue(argv, i++, arg)) || DEFAULT_DAYS); continue; }
    if (arg === '--since') { opts.since = new Date(readNextValue(argv, i++, arg)).toISOString(); continue; }
    if (arg === '--until') { opts.until = new Date(readNextValue(argv, i++, arg)).toISOString(); continue; }
    if (arg === '--db') { opts.dbPath = path.resolve(readNextValue(argv, i++, arg)); continue; }
    if (arg === '--out') { opts.outDir = path.resolve(readNextValue(argv, i++, arg)); continue; }
    if (arg === '--max-msg-chars') { opts.maxMsgChars = Math.max(0, Number(readNextValue(argv, i++, arg)) || 0); continue; }
    throw new Error(`Unknown argument: ${arg}`);
  }
  const untilMs = Date.parse(opts.until);
  if (!opts.since) opts.since = new Date(untilMs - opts.days * DAY_MS).toISOString();
  if (!opts.outDir && !opts.noWrite) {
    const dayTag = opts.until.slice(0, 10);
    opts.outDir = path.join(DEFAULT_REPO_ROOT, '.mbot', 'retrospectives', `${dayTag}-${opts.days}d`);
  }
  return opts;
}

function getExistingTables(db) {
  return new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => String(r.name)));
}

function querySafeAll(db, tables, tableName, sql, params = []) {
  if (!tables.has(tableName)) return [];
  return db.prepare(sql).all(...params);
}

function sanitizeMessageRow(row, maxMsgChars) {
  const meta = safeParseJson(row.meta_json, {}) || {};
  const proc = meta.processSummary && typeof meta.processSummary === 'object' ? meta.processSummary : null;
  const rollover = parseRolloverInfo(row.sender_kind, row.sender_id, row.content, meta);
  return {
    rowId: row.row_id,
    id: row.id,
    threadId: row.thread_id || null,
    senderKind: row.sender_kind,
    senderId: row.sender_id,
    createdAt: row.created_at,
    origChars: String(row.content ?? '').length,
    content: truncateText(row.content, maxMsgChars),
    flags: {
      turnError: meta.kind === 'turn_error',
      sourceSynced: meta.sourceSynced === true,
      deliveryMode: typeof meta.deliveryMode === 'string' ? meta.deliveryMode : null,
      epochRollover: rollover.isRollover,
      rolloverKind: rollover.kind,
      rolloverPartner: rollover.partnerId,
      rolloverK: rollover.rolloverK,
      processLabel: proc?.label || null,
      toolCount: typeof proc?.toolCount === 'number' ? proc.toolCount : null,
      durationMs: typeof proc?.durationMs === 'number' ? proc.durationMs : null,
    },
  };
}

function loadRecentGitCommits(repoRoot, sinceIso) {
  try {
    const raw = execFileSync('git', ['log', `--since=${sinceIso}`, '--pretty=format:%h|%aI|%s', '-n', '30'], {
      cwd: repoRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    if (!raw) return [];
    return raw.split('\n').map((line) => {
      const [sha, date, ...rest] = line.split('|');
      return { sha, date, subject: rest.join('|') };
    });
  } catch {
    return [];
  }
}

function buildSessionEntry(convRow, messages, affairs, runs, jobs) {
  const meta = safeParseJson(convRow.meta_json, {}) || {};
  const counts = {
    total: messages.length,
    user: messages.filter((m) => m.senderKind === 'user').length,
    partner: messages.filter((m) => m.senderKind === 'partner').length,
    system: messages.filter((m) => m.senderKind === 'system').length,
    turnErrors: messages.filter((m) => m.flags.turnError).length,
    ...summarizeSessionRollovers(messages),
  };
  return {
    id: convRow.id,
    kind: convRow.kind,
    title: convRow.title,
    dedicatedPartnerId: convRow.dedicated_partner_id || null,
    isSourceSession: Boolean(meta.sourceGroupId),
    hiddenInSidebar: Boolean(meta.hiddenInSidebar),
    sourceGroupId: meta.sourceGroupId || null,
    sourceGroupTitle: meta.sourceGroupTitle || null,
    sourcePartnerId: meta.sourcePartnerId || null,
    firstActivityAt: messages[0]?.createdAt || convRow.updated_at,
    lastActivityAt: messages[messages.length - 1]?.createdAt || convRow.updated_at,
    counts,
    affairsCount: {
      done: affairs.filter((a) => a.status === 'done').length,
      open: affairs.filter((a) => a.status !== 'done' && a.status !== 'dropped').length,
    },
    runsCount: {
      completed: runs.filter((r) => r.status === 'completed').length,
      failed: runs.filter((r) => r.status !== 'completed').length,
    },
    dispatchJobsCount: jobs.length,
    affairs,
    messages,
  };
}

function queryRetroTables(db, tables, range) {
  return {
    convRows: querySafeAll(db, tables, 'conversations', `
      SELECT c.id, c.kind, c.title, c.dedicated_partner_id, c.meta_json, c.updated_at
      FROM conversations c
      WHERE EXISTS (SELECT 1 FROM messages m WHERE m.conversation_id = c.id AND m.created_at >= ? AND m.created_at <= ?)
      ORDER BY c.updated_at DESC
    `, range),
    rawMsgs: querySafeAll(db, tables, 'messages', `
      SELECT row_id, id, conversation_id, thread_id, sender_kind, sender_id, content, meta_json, created_at
      FROM messages WHERE created_at >= ? AND created_at <= ? ORDER BY row_id ASC
    `, range),
    runs: querySafeAll(db, tables, 'managed_harness_runs', `
      SELECT run_id AS runId, parent_conversation_id AS parentConversationId, role, title, status,
             error_message AS errorMessage, started_at AS startedAt, completed_at AS completedAt
      FROM managed_harness_runs WHERE started_at >= ? AND started_at <= ? ORDER BY started_at DESC
    `, range),
    dispatchJobs: querySafeAll(db, tables, 'group_dispatch_jobs', `
      SELECT id, conversation_id AS conversationId, target_partner_id AS targetPartnerId, status, title,
             wave_id AS waveId, created_at AS createdAt, completed_at AS completedAt
      FROM group_dispatch_jobs WHERE created_at >= ? AND created_at <= ? ORDER BY created_at DESC
    `, range),
    affairs: querySafeAll(db, tables, 'group_blackboard_affairs', `
      SELECT g.conversation_id AS conversationId, c.title AS convTitle, g.affair_key AS affairKey,
             g.status, g.title, g.outcome, g.updated_at AS updatedAt
      FROM group_blackboard_affairs g LEFT JOIN conversations c ON c.id = g.conversation_id
      WHERE g.updated_at >= ? AND g.updated_at <= ? ORDER BY g.updated_at DESC
    `, range),
    callbacks: querySafeAll(db, tables, 'task_callbacks', `
      SELECT id, conversation_id AS conversationId, label, status, attempts,
             last_error AS lastError, created_at AS createdAt, fired_at AS firedAt
      FROM task_callbacks WHERE created_at >= ? AND created_at <= ? ORDER BY created_at DESC
    `, range),
    perms: querySafeAll(db, tables, 'permission_tickets', `
      SELECT request_id AS requestId, conversation_id AS conversationId, partner_id AS partnerId,
             tool_name AS toolName, status, created_at AS createdAt
      FROM permission_tickets WHERE created_at >= ? AND created_at <= ? ORDER BY created_at DESC
    `, range),
    bbEntriesCount: tables.has('group_blackboard_entries')
      ? Number(db.prepare('SELECT COUNT(*) AS cnt FROM group_blackboard_entries WHERE created_at >= ? AND created_at <= ?').get(...range)?.cnt ?? 0)
      : 0,
    digests: querySafeAll(db, tables, 'group_blackboard_digests', `
      SELECT key_id AS keyId, scope_type AS scopeType, conversation_id AS conversationId, status, updated_at AS updatedAt
      FROM group_blackboard_digests WHERE updated_at >= ? AND updated_at <= ? ORDER BY updated_at DESC
    `, range),
    orphanDigests: tables.has('group_blackboard_digests') && tables.has('conversations')
      ? db.prepare(`SELECT d.conversation_id AS conversationId, COUNT(*) AS count FROM group_blackboard_digests d LEFT JOIN conversations c ON c.id = d.conversation_id WHERE d.scope_type = 'group' AND d.status = 'active' AND c.id IS NULL GROUP BY d.conversation_id`).all()
      : [],
    companionSessions: querySafeAll(db, tables, 'companion_sessions', `
      SELECT cs.conversation_id AS conversationId, c.title AS convTitle, cs.model, cs.cumulative_tokens AS cumulativeTokens, cs.updated_at AS updatedAt
      FROM companion_sessions cs LEFT JOIN conversations c ON c.id = cs.conversation_id
      WHERE cs.updated_at >= ? AND cs.updated_at <= ? ORDER BY cs.updated_at DESC
    `, range),
  };
}

function buildRetroKpis(sessions, data, gitCommits) {
  return {
    activeSessions: sessions.length,
    primarySessions: sessions.filter((s) => !s.isSourceSession).length,
    sourceSessions: sessions.filter((s) => s.isSourceSession).length,
    totalMessages: sessions.reduce((acc, s) => acc + s.counts.total, 0),
    userMessages: sessions.reduce((acc, s) => acc + s.counts.user, 0),
    partnerMessages: sessions.reduce((acc, s) => acc + s.counts.partner, 0),
    epochRollovers: sessions.reduce((acc, s) => acc + s.counts.rollovers, 0),
    idleRollovers: sessions.reduce((acc, s) => acc + s.counts.idleRollovers, 0),
    capacityRollovers: sessions.reduce((acc, s) => acc + s.counts.capacityRollovers, 0),
    maxRolloverK: sessions.reduce((max, s) => Math.max(max, s.counts.maxRolloverK || 0), 0),
    capacityRolloversByPartner: aggregateCapacityRolloversByPartner(sessions),
    turnErrors: sessions.reduce((acc, s) => acc + s.counts.turnErrors, 0),
    managedRunsCompleted: data.runs.filter((r) => r.status === 'completed').length,
    managedRunsNonCompleted: data.runs.filter((r) => r.status !== 'completed').length,
    dispatchJobsCompleted: data.dispatchJobs.filter((j) => j.status === 'completed').length,
    dispatchJobsNonCompleted: data.dispatchJobs.filter((j) => j.status !== 'completed').length,
    affairsDone: data.affairs.filter((a) => a.status === 'done').length,
    affairsOpen: data.affairs.filter((a) => a.status !== 'done' && a.status !== 'dropped').length,
    blackboardEntries: data.bbEntriesCount,
    blackboardDigestsUpdated: (data.digests || []).length,
    orphanDigests: (data.orphanDigests || []).reduce((acc, r) => acc + Number(r.count || 0), 0),
    companionSessionsActive: (data.companionSessions || []).length,
    companionMaxTokens: (data.companionSessions || []).reduce((m, c) => Math.max(m, Number(c.cumulativeTokens || 0)), 0),
    partnerMemoryFilesUpdated: data.diskAudit?.partnerMemoryFilesUpdated3d ?? 0,
    callbacksDelivered: data.callbacks.filter((c) => c.status === 'delivered').length,
    callbacksFailed: data.callbacks.filter((c) => c.status !== 'delivered').length,
    permissionTickets: data.perms.length,
    gitCommits: gitCommits.length,
  };
}

export function collectSessionRetrospective(options) {
  const dbPath = options.dbPath || resolveDefaultDbPath();
  if (!fs.existsSync(dbPath)) throw new Error(`MBot database not found: ${dbPath}`);
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const tables = getExistingTables(db);
    const data = queryRetroTables(db, tables, [options.since, options.until]);
    data.diskAudit = scanDiskMemoryAndBlackboards(path.dirname(dbPath), Date.parse(options.since));
    const msgsByConv = new Map();
    for (const row of data.rawMsgs) {
      const list = msgsByConv.get(row.conversation_id) || [];
      list.push(sanitizeMessageRow(row, options.maxMsgChars));
      msgsByConv.set(row.conversation_id, list);
    }

    const sessions = [];
    for (const conv of data.convRows) {
      const meta = safeParseJson(conv.meta_json, {}) || {};
      if (!options.includeHidden && meta.hiddenInSidebar) continue;
      sessions.push(buildSessionEntry(
        conv,
        msgsByConv.get(conv.id) || [],
        data.affairs.filter((a) => a.conversationId === conv.id),
        data.runs.filter((r) => r.parentConversationId === conv.id),
        data.dispatchJobs.filter((j) => j.conversationId === conv.id),
      ));
    }

    const gitCommits = loadRecentGitCommits(options.repoRoot || DEFAULT_REPO_ROOT, options.since);
    const payload = {
      generatedAt: new Date().toISOString(),
      window: { since: options.since, until: options.until, days: options.days },
      kpis: buildRetroKpis(sessions, data, gitCommits),
      sessions,
      runs: data.runs,
      dispatchJobs: data.dispatchJobs,
      affairs: data.affairs,
      callbacks: data.callbacks,
      permissions: data.perms,
      gitCommits,
      memoryAudit: {
        digestsUpdated: data.digests.length,
        orphanDigests: data.orphanDigests,
        companionSessions: data.companionSessions,
        ...data.diskAudit,
      },
    };
    payload.anomalies = detectAllAnomalies(payload);
    return payload;
  } finally {
    db.close();
  }
}

export function formatRetroOverviewMarkdown(report) {
  const k = report.kpis;
  const rolloverSuffix = k.maxRolloverK > 0 ? `, max ${k.maxRolloverK}K` : '';
  const lines = [
    `# MBot Session Retrospective (${report.window.since.slice(0, 10)} ~ ${report.window.until.slice(0, 10)} · ${report.window.days}d)`,
    '',
    `- **Window (UTC)**: \`${report.window.since}\` -> \`${report.window.until}\``,
    `- **Sessions**: ${k.activeSessions} active (${k.primarySessions} primary + ${k.sourceSessions} source-session DMs) · **Messages**: ${k.totalMessages} (User ${k.userMessages} / Partner ${k.partnerMessages})`,
    `- **Execution**: Managed Runs ${k.managedRunsCompleted} ok / ${k.managedRunsNonCompleted} non-ok · Dispatch Jobs ${k.dispatchJobsCompleted} ok / ${k.dispatchJobsNonCompleted} non-ok`,
    `- **Blackboard & Ops**: Affairs ${k.affairsDone} done / ${k.affairsOpen} open · Entries ${k.blackboardEntries} · Rollovers ${k.epochRollovers} (idle ${k.idleRollovers} / cap ${k.capacityRollovers}${rolloverSuffix}) · Turn Errors ${k.turnErrors} · Callbacks ${k.callbacksDelivered} ok / ${k.callbacksFailed} failed · Git Commits ${k.gitCommits}`,
    `- **Memory & Companion**: Digests updated ${k.blackboardDigestsUpdated} (orphans ${k.orphanDigests}) · Companion sessions ${k.companionSessionsActive} (max ${Math.round((k.companionMaxTokens || 0) / 1000)}K tok) · Partner MEMORY.md writes ${k.partnerMemoryFilesUpdated}`,
  ];
  const partnerEntries = Object.entries(k.capacityRolloversByPartner || {});
  if (partnerEntries.length > 0) {
    lines.push(`- **Capacity Rollovers by Partner**: ${partnerEntries.map(([p, c]) => `${p}=${c}`).join(', ')}`);
  }
  lines.push(
    '',
    '## 1. Active Sessions Index',
    '',
    '| Session ID | Type | Title / Parent | Msgs (U/P/S) | Rollovers (I/C) | Affairs (Done/Open) | Runs (OK/Err) | Last Activity (UTC) |',
    '| :--- | :--- | :--- | ---: | ---: | ---: | ---: | :--- |',
  );
  for (const s of report.sessions) {
    const typeLabel = s.isSourceSession ? 'source-dm' : s.kind;
    const titleLabel = s.isSourceSession ? `${s.title} (← ${s.sourceGroupTitle || formatConversationRef(s.sourceGroupId)})` : s.title;
    const rollLabel = `${s.counts.idleRollovers}/${s.counts.capacityRollovers}${s.counts.maxRolloverK > 0 ? ` (max ${s.counts.maxRolloverK}K)` : ''}`;
    lines.push(`| \`${formatConversationRef(s.id)}\` | ${typeLabel} | ${titleLabel.replace(/\|/g, '/')} | ${s.counts.total} (${s.counts.user}/${s.counts.partner}/${s.counts.system}) | ${rollLabel} | ${s.affairsCount.done}/${s.affairsCount.open} | ${s.runsCount.completed}/${s.runsCount.failed} | ${s.lastActivityAt.slice(0, 19)} |`);
  }
  lines.push('', `## 2. Automated Anomaly & Friction Signals (${report.anomalies.length})`, '');
  if (report.anomalies.length === 0) {
    lines.push('- None detected.');
  } else {
    for (const a of report.anomalies) {
      lines.push(`- **[${a.severity.toUpperCase()} · ${a.category}]** (\`${a.ref}\`): ${a.summary}`);
    }
  }
  if (report.gitCommits.length > 0) {
    lines.push('', `## 3. Repository Git Commits (${report.gitCommits.length})`, '');
    for (const c of report.gitCommits) lines.push(`- \`${c.sha}\` (${c.date.slice(0, 16)}): ${c.subject}`);
  }
  return `${lines.join('\n')}\n`;
}

export function formatSessionDossierMarkdown(session) {
  const maxSuffix = session.counts.maxRolloverK > 0 ? `, max=${session.counts.maxRolloverK}K` : '';
  const lines = [
    `# Session Dossier: ${session.title}`,
    '',
    `- **ID**: \`${session.id}\` (${session.isSourceSession ? `source-session of ${session.sourceGroupTitle || session.sourceGroupId}` : session.kind})`,
    `- **Window**: ${session.firstActivityAt} -> ${session.lastActivityAt}`,
    `- **Counts**: ${session.counts.total} msgs (U=${session.counts.user}, P=${session.counts.partner}, S=${session.counts.system}, rollovers=${session.counts.rollovers} [idle=${session.counts.idleRollovers}, cap=${session.counts.capacityRollovers}${maxSuffix}], errors=${session.counts.turnErrors})`,
    '',
  ];
  if (session.affairs.length > 0) {
    lines.push('## Blackboard Affairs', '');
    for (const a of session.affairs) {
      lines.push(`- **${a.affairKey}** [\`${a.status}\`] ${a.title}${a.outcome ? ` — ${a.outcome}` : ''}`);
    }
    lines.push('');
  }
  lines.push('## Chronological Messages (Body-Only)', '');
  for (const m of session.messages) {
    const tags = [
      m.flags.turnError ? 'TURN_ERROR' : '',
      m.flags.sourceSynced ? 'sourceSynced' : '',
      m.flags.epochRollover ? `rollover=${m.flags.rolloverKind}${m.flags.rolloverK ? `:${m.flags.rolloverK}K` : ''}` : '',
      m.flags.deliveryMode ? `mode=${m.flags.deliveryMode}` : '',
      m.flags.processLabel ? m.flags.processLabel : '',
    ].filter(Boolean).join(', ');
    lines.push(`### #${m.rowId} [${m.createdAt.slice(0, 19)}] ${m.senderKind}:${m.senderId}${tags ? ` (${tags})` : ''}`, '', m.content || '(empty)', '');
  }
  return `${lines.join('\n')}\n`;
}

export function runSessionRetrospective(argv = process.argv.slice(2)) {
  const opts = parseRetroArgs(argv);
  if (opts.help) { process.stdout.write(`${USAGE_TEXT}\n`); return null; }
  const report = collectSessionRetrospective(opts);
  const overviewMd = formatRetroOverviewMarkdown(report);
  if (!opts.noWrite && opts.outDir) {
    const sessionsDir = path.join(opts.outDir, 'sessions');
    fs.mkdirSync(sessionsDir, { recursive: true });
    fs.writeFileSync(path.join(opts.outDir, 'inventory.json'), `${JSON.stringify(report, null, 2)}\n`, 'utf8');
    fs.writeFileSync(path.join(opts.outDir, 'overview.md'), overviewMd, 'utf8');
    for (const sess of report.sessions) {
      fs.writeFileSync(path.join(sessionsDir, `${sess.id}.md`), formatSessionDossierMarkdown(sess), 'utf8');
    }
  }
  if (opts.json) process.stdout.write(`${JSON.stringify({ outDir: opts.outDir, kpis: report.kpis, anomalies: report.anomalies }, null, 2)}\n`);
  else process.stdout.write(`${overviewMd}${opts.outDir ? `\n[retro] Exported packet to ${opts.outDir}\n` : ''}`);
  return report;
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  runSessionRetrospective(process.argv.slice(2));
}
