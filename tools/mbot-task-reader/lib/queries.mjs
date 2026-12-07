/**
 * Purpose: Read-only SQLite and blackboard query helpers for progressive-disclosure MBot task review.
 * Context: Extracts clean reply bodies and compact run metadata while stripping multi-MB tool_calls_json and meta_json trajectories.
 * Exports/Usage: Imported by ../cli.mjs and ../cli.test.mjs.
 * Prerequisites: Node >= 22.18.0 built-in node:sqlite (DatabaseSync), node:fs, node:path.
 */
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const FILE_PATH_KEYS = ['file_path', 'path', 'TargetFile', 'file', 'Path', 'AbsolutePath'];

export function openReadOnlyDb(dbPath) {
  if (!fs.existsSync(dbPath)) {
    throw new Error(`SQLite database not found: ${dbPath}`);
  }
  return new DatabaseSync(dbPath, { open: true, readOnly: true });
}

export function truncateBody(text, maxChars) {
  const clean = typeof text === 'string' ? text.trim() : '';
  if (!clean) return { text: '', truncated: false, origChars: 0 };
  if (!maxChars || maxChars <= 0 || clean.length <= maxChars) {
    return { text: clean, truncated: false, origChars: clean.length };
  }
  const headLen = Math.max(100, Math.floor(maxChars * 0.7));
  const tailLen = Math.max(60, maxChars - headLen);
  const head = clean.slice(0, headLen).trimEnd();
  const tail = clean.slice(clean.length - tailLen).trimStart();
  return {
    text: `${head}\n\n... [omitted ${clean.length - headLen - tailLen} chars; orig=${clean.length} chars] ...\n\n${tail}`,
    truncated: true,
    origChars: clean.length,
  };
}

function parseOrigin(metaJson) {
  if (typeof metaJson !== 'string' || !metaJson) return 'legacy';
  try {
    const parsed = JSON.parse(metaJson);
    return typeof parsed?.origin === 'string' ? parsed.origin : 'legacy';
  } catch {
    return 'legacy';
  }
}

export function queryConversationIndex(db, opts = {}) {
  const limit = Math.min(200, Math.max(1, Number(opts.limit) || 30));
  const offset = Math.max(0, Number(opts.offset) || 0);
  const rows = db.prepare(`
    SELECT c.id, c.title, c.cwd, c.created_at, c.updated_at, c.meta_json, c.distill_mode,
      (SELECT count(*) FROM messages m WHERE m.conversation_id = c.id) AS msg_count,
      (SELECT count(*) FROM messages m WHERE m.conversation_id = c.id AND m.sender_kind = 'partner') AS reply_count,
      (SELECT COALESCE(SUM(length(m.content)), 0) FROM messages m WHERE m.conversation_id = c.id) AS body_bytes,
      (SELECT COALESCE(SUM(length(m.meta_json)), 0) FROM messages m WHERE m.conversation_id = c.id) AS meta_bytes,
      (SELECT count(*) FROM managed_harness_runs r WHERE r.parent_conversation_id = c.id) AS run_count,
      (SELECT count(*) FROM managed_harness_runs r WHERE r.parent_conversation_id = c.id AND r.status != 'completed') AS non_ok_runs,
      (SELECT COALESCE(SUM(length(r.final_output)), 0) FROM managed_harness_runs r WHERE r.parent_conversation_id = c.id) AS run_body_bytes,
      (SELECT COALESCE(SUM(length(r.tool_calls_json)), 0) FROM managed_harness_runs r WHERE r.parent_conversation_id = c.id) AS run_tc_bytes
    FROM conversations c
    ORDER BY c.updated_at DESC
  `).all();

  const originFilter = opts.origin && opts.origin !== 'all' ? String(opts.origin).toLowerCase() : null;
  const search = opts.query ? String(opts.query).toLowerCase() : null;
  const nonEmpty = Boolean(opts.nonEmpty);

  const filtered = rows
    .map((r) => ({
      id: r.id,
      title: r.title,
      origin: parseOrigin(r.meta_json),
      distillMode: r.distill_mode ?? 'auto',
      msgCount: Number(r.msg_count),
      replyCount: Number(r.reply_count),
      bodyKB: +(Number(r.body_bytes) / 1024).toFixed(1),
      metaKB: +(Number(r.meta_bytes) / 1024).toFixed(1),
      runCount: Number(r.run_count),
      nonOkRuns: Number(r.non_ok_runs),
      runBodyKB: +(Number(r.run_body_bytes) / 1024).toFixed(1),
      runToolsKB: +(Number(r.run_tc_bytes) / 1024).toFixed(1),
      updatedAt: r.updated_at,
    }))
    .filter((item) => {
      if (nonEmpty && item.msgCount === 0 && item.runCount === 0) return false;
      if (originFilter && item.origin !== originFilter) return false;
      if (search && !item.title.toLowerCase().includes(search) && !item.id.toLowerCase().includes(search)) return false;
      return true;
    });

  return {
    total: filtered.length,
    offset,
    limit,
    items: filtered.slice(offset, offset + limit),
  };
}

function resolveConversationByPrefix(db, idOrPrefix) {
  const exact = db.prepare('SELECT id, title, cwd, updated_at FROM conversations WHERE id = ?').get(idOrPrefix);
  if (exact) return exact;
  const matches = db.prepare('SELECT id, title, cwd, updated_at FROM conversations WHERE id LIKE ? ORDER BY updated_at DESC LIMIT 2').all(`${idOrPrefix}%`);
  if (matches.length === 1) return matches[0];
  if (matches.length > 1) throw new Error(`Ambiguous conversation prefix "${idOrPrefix}"; specify more characters.`);
  throw new Error(`Conversation not found: ${idOrPrefix}`);
}

export function queryConversationReplies(db, convIdOrPrefix, opts = {}) {
  const conv = resolveConversationByPrefix(db, convIdOrPrefix);
  const role = opts.role ?? 'partner';
  const maxChars = Number(opts.maxChars) > 0 ? Number(opts.maxChars) : 2000;
  const userMaxChars = Number(opts.userMaxChars) > 0 ? Number(opts.userMaxChars) : 450;
  const limit = Math.min(100, Math.max(1, Number(opts.limit) || 20));
  const offset = Math.max(0, Number(opts.offset) || 0);

  const whereKind = role === 'partner'
    ? "AND sender_kind = 'partner'"
    : role === 'user'
      ? "AND sender_kind = 'user'"
      : '';

  const rows = db.prepare(`
    SELECT row_id, id, sender_kind, sender_id, content, created_at
    FROM messages
    WHERE conversation_id = ? ${whereKind}
    ORDER BY row_id ASC
  `).all(conv.id);

  const items = rows.slice(offset, offset + limit).map((r) => {
    const cap = r.sender_kind === 'user' && role === 'all' ? userMaxChars : maxChars;
    const body = truncateBody(r.content, cap);
    return {
      rowId: Number(r.row_id),
      messageId: r.id,
      senderKind: r.sender_kind,
      senderId: r.sender_id,
      createdAt: r.created_at,
      origChars: body.origChars,
      truncated: body.truncated,
      body: body.text,
    };
  });

  return {
    conversationId: conv.id,
    title: conv.title,
    totalMessages: rows.length,
    offset,
    limit,
    items,
  };
}

export function queryConversationRuns(db, convIdOrPrefix, opts = {}) {
  const conv = resolveConversationByPrefix(db, convIdOrPrefix);
  const status = opts.status && opts.status !== 'all' ? String(opts.status) : null;
  const limit = Math.min(100, Math.max(1, Number(opts.limit) || 40));

  const rows = db.prepare(`
    SELECT run_id, role, title, harness, resolved_model, status, duration_ms,
           error_message, length(COALESCE(final_output, '')) AS out_chars,
           length(COALESCE(tool_calls_json, '')) AS tc_bytes,
           started_at, completed_at
    FROM managed_harness_runs
    WHERE parent_conversation_id = ?
      ${status ? 'AND status = ?' : ''}
    ORDER BY started_at ASC
    LIMIT ?
  `).all(...(status ? [conv.id, status, limit] : [conv.id, limit]));

  return {
    conversationId: conv.id,
    title: conv.title,
    runs: rows.map((r) => ({
      runId: r.run_id,
      role: r.role,
      title: r.title,
      harness: r.harness,
      model: r.resolved_model,
      status: r.status,
      durationSec: r.duration_ms != null ? +(Number(r.duration_ms) / 1000).toFixed(1) : null,
      outChars: Number(r.out_chars),
      toolCallsKB: +(Number(r.tc_bytes) / 1024).toFixed(1),
      error: r.error_message || null,
      startedAt: r.started_at,
      completedAt: r.completed_at,
    })),
  };
}

function extractTouchedFilesFromToolCalls(toolCallsJson, cwd) {
  if (typeof toolCallsJson !== 'string' || !toolCallsJson) return [];
  let calls;
  try { calls = JSON.parse(toolCallsJson); } catch { return []; }
  if (!Array.isArray(calls)) return [];
  const files = new Set();
  const baseCwd = cwd ? path.resolve(cwd) : '';
  for (const tc of calls) {
    const args = tc?.arguments;
    if (!args || typeof args !== 'object') continue;
    for (const k of FILE_PATH_KEYS) {
      const raw = args[k];
      if (typeof raw !== 'string' || !raw.trim()) continue;
      let clean = raw.trim();
      if (baseCwd && clean.startsWith(`${baseCwd}/`)) clean = clean.slice(baseCwd.length + 1);
      files.add(clean);
    }
  }
  return [...files].slice(0, 25);
}

export function queryRunBody(db, runIdOrPrefix, opts = {}) {
  const exact = db.prepare('SELECT * FROM managed_harness_runs WHERE run_id = ?').get(runIdOrPrefix);
  const row = exact ?? db.prepare('SELECT * FROM managed_harness_runs WHERE run_id LIKE ? ORDER BY started_at DESC LIMIT 1').get(`${runIdOrPrefix}%`);
  if (!row) throw new Error(`Managed harness run not found: ${runIdOrPrefix}`);

  const maxChars = Number(opts.maxChars) > 0 ? Number(opts.maxChars) : 2200;
  const rawBody = (row.final_output && String(row.final_output).trim())
    ? String(row.final_output)
    : String(row.text_buffer || '');
  const body = truncateBody(rawBody, maxChars);

  return {
    runId: row.run_id,
    conversationId: row.parent_conversation_id,
    role: row.role,
    title: row.title,
    harness: row.harness,
    model: row.resolved_model,
    status: row.status,
    durationSec: row.duration_ms != null ? +(Number(row.duration_ms) / 1000).toFixed(1) : null,
    error: row.error_message || null,
    origChars: body.origChars,
    truncated: body.truncated,
    body: body.text,
    ...(opts.includeFiles ? { touchedFiles: extractTouchedFilesFromToolCalls(row.tool_calls_json, row.cwd) } : {}),
  };
}

export function queryFailureRuns(db, opts = {}) {
  const limit = Math.min(100, Math.max(1, Number(opts.limit) || 25));
  const rows = db.prepare(`
    SELECT r.run_id, r.parent_conversation_id, c.title AS conv_title, r.role, r.title,
           r.status, r.duration_ms, r.error_message, r.started_at, r.completed_at
    FROM managed_harness_runs r
    LEFT JOIN conversations c ON c.id = r.parent_conversation_id
    WHERE r.status != 'completed'
    ORDER BY r.started_at DESC
    LIMIT ?
  `).all(limit);

  return rows.map((r) => ({
    runId: r.run_id,
    conversationId: r.parent_conversation_id,
    convTitle: r.conv_title || '',
    role: r.role,
    title: r.title,
    status: r.status,
    durationSec: r.duration_ms != null ? +(Number(r.duration_ms) / 1000).toFixed(1) : null,
    error: r.error_message || null,
    startedAt: r.started_at,
  }));
}

export function queryBlackboardEvents(eventsPath, opts = {}) {
  if (!fs.existsSync(eventsPath)) return [];
  const lines = fs.readFileSync(eventsPath, 'utf8').split(/\r?\n/).filter(Boolean);
  const kindFilter = opts.kind && opts.kind !== 'all' ? String(opts.kind).toLowerCase() : null;
  const trackFilter = opts.track ? String(opts.track).toLowerCase() : null;
  const limit = Math.min(200, Math.max(1, Number(opts.limit) || 40));

  const parsed = [];
  for (const line of lines) {
    try {
      const ev = JSON.parse(line);
      if (kindFilter && String(ev.kind || '').toLowerCase() !== kindFilter) continue;
      if (trackFilter && !String(ev.track || '').toLowerCase().includes(trackFilter)) continue;
      parsed.push({
        ts: ev.ts,
        kind: ev.kind,
        track: ev.track,
        actor: ev.actor,
        summary: ev.summary,
      });
    } catch {
      // Ignore malformed lines.
    }
  }
  return parsed.slice(-limit);
}

export function queryDatabaseStats(db) {
  const msg = db.prepare(`
    SELECT count(*) AS total,
      SUM(CASE WHEN sender_kind = 'partner' THEN 1 ELSE 0 END) AS partner_replies,
      COALESCE(SUM(length(content)), 0) AS body_bytes,
      COALESCE(SUM(length(meta_json)), 0) AS meta_bytes
    FROM messages
  `).get();
  const runs = db.prepare(`
    SELECT count(*) AS total,
      SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END) AS completed,
      SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed,
      SUM(CASE WHEN status = 'aborted' THEN 1 ELSE 0 END) AS aborted,
      COALESCE(SUM(length(final_output)), 0) AS output_bytes,
      COALESCE(SUM(length(tool_calls_json)), 0) AS tool_calls_bytes,
      COALESCE(SUM(length(thinking_buffer)), 0) AS thinking_bytes
    FROM managed_harness_runs
  `).get();
  const rawTotal = Number(msg.body_bytes) + Number(msg.meta_bytes) + Number(runs.output_bytes) + Number(runs.tool_calls_bytes) + Number(runs.thinking_bytes);
  const cleanTotal = Number(msg.body_bytes) + Number(runs.output_bytes);
  return {
    messages: {
      total: Number(msg.total),
      partnerReplies: Number(msg.partner_replies),
      bodyKB: +(Number(msg.body_bytes) / 1024).toFixed(1),
      metaKB: +(Number(msg.meta_bytes) / 1024).toFixed(1),
    },
    runs: {
      total: Number(runs.total),
      completed: Number(runs.completed),
      failed: Number(runs.failed),
      aborted: Number(runs.aborted),
      outputKB: +(Number(runs.output_bytes) / 1024).toFixed(1),
      toolCallsKB: +(Number(runs.tool_calls_bytes) / 1024).toFixed(1),
      thinkingKB: +(Number(runs.thinking_bytes) / 1024).toFixed(1),
    },
    compressionRatio: +(rawTotal / Math.max(1, cleanTotal)).toFixed(1),
  };
}
