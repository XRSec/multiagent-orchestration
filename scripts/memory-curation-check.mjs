#!/usr/bin/env node
/**
 * Purpose: Zero-dependency SQLite 5-priority dual-gate and error-backoff watermark check script for memory curation.
 * Context: Invoked by script-mode routines (`rtn_mem_group_*`, `rtn_mem_partner_*`) to guarantee zero LLM tokens when idle or backed off.
 * Exports/Usage: Exports parseCheckArgs, runWatermarkCheck, advanceWatermark, main; CLI exits 0 when idle/backed-off/advanced, 2 to escalate.
 * Prerequisites: Node >= 22.18.0 ESM with built-in node:crypto, node:fs, node:path, node:process, node:sqlite, and node:url.
 */
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const HOUR_MS = 3_600_000;
const ERROR_BACKOFF_SCHEDULE_MS = [6 * HOUR_MS, 24 * HOUR_MS, 72 * HOUR_MS];
const BACKLOG_COOLDOWN_MS = 12 * HOUR_MS;
const BLOAT_COOLDOWN_MS = 24 * HOUR_MS;
const DEFAULT_MIN_REVIEW_INTERVAL_MS = 72 * HOUR_MS;
const DEFAULT_THRESHOLD = 25;
const DONE_AFFAIRS_THRESHOLD = 3;
const GROUP_SOFT_LIMIT_BYTES = 6_144;
const PARTNER_SOFT_LIMIT_BYTES = 3_072;
const STATE_FILENAME = 'memory-curation-state.json';
const SQL_ID_CHUNK_SIZE = 400;
const EXCLUDED_ORIGINS = new Set(['routine', 'system', 'companion']);

const USAGE_TEXT = [
  'Usage: node scripts/memory-curation-check.mjs --mode <group|partner> --id <targetId> --db <sqlitePath> [options]',
  '  --mode <group|partner>           Target curation scope',
  '  --id <convId|partnerId>          Conversation or partner identifier',
  '  --db <sqlitePath>                Path to daemon.sqlite',
  '  --state-dir <dir>                Directory holding memory-curation-state.json (defaults to dirname(--db))',
  '  --routine-id <id>                Optional routine ID for baseline created_at lookup',
  '  --threshold <number>             Minimum human/API/MCP messages since baseline (default: 25)',
  '  --min-review-interval-ms <ms>    Minimum elapsed ms since lastReviewedAt for dual-gate (default: 259200000)',
  '  --advance                        Atomically advance lastReviewedAt to --now, clear error/backlog flags, exit 0',
  '  --now <iso>                      Override current ISO-8601 timestamp',
].join('\n');

function readFlagValue(argv, index, flag) {
  const value = argv[index + 1];
  if (value === undefined || value.startsWith('--')) throw new Error(`Missing value for ${flag}`);
  return value;
}

function parseIntFlag(raw, flag, min) {
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < min) throw new Error(`Invalid integer (>= ${min}) for ${flag}: ${raw}`);
  return parsed;
}

export function parseCheckArgs(argv = []) {
  const opts = {
    mode: '', id: '', db: '', stateDir: '', routineId: '',
    threshold: DEFAULT_THRESHOLD, minReviewIntervalMs: DEFAULT_MIN_REVIEW_INTERVAL_MS,
    advance: false, now: '', help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') opts.help = true;
    else if (arg === '--advance') opts.advance = true;
    else if (arg === '--mode') opts.mode = readFlagValue(argv, i++, arg);
    else if (arg === '--id') opts.id = readFlagValue(argv, i++, arg);
    else if (arg === '--db') opts.db = readFlagValue(argv, i++, arg);
    else if (arg === '--state-dir') opts.stateDir = readFlagValue(argv, i++, arg);
    else if (arg === '--routine-id') opts.routineId = readFlagValue(argv, i++, arg);
    else if (arg === '--threshold') opts.threshold = parseIntFlag(readFlagValue(argv, i++, arg), arg, 1);
    else if (arg === '--min-review-interval-ms') opts.minReviewIntervalMs = parseIntFlag(readFlagValue(argv, i++, arg), arg, 0);
    else if (arg === '--now') {
      const raw = readFlagValue(argv, i++, arg);
      const parsed = new Date(raw);
      if (Number.isNaN(parsed.getTime())) throw new Error(`Invalid ISO timestamp for --now: ${raw}`);
      opts.now = parsed.toISOString();
    } else throw new Error(`Unknown flag: ${arg}`);
  }
  if (!opts.help) {
    if (opts.mode !== 'group' && opts.mode !== 'partner') throw new Error(`--mode must be "group" or "partner", received "${opts.mode}"`);
    if (!opts.id.trim()) throw new Error('--id is required');
    if (!opts.advance && !opts.db.trim()) throw new Error('--db is required');
    if (!opts.stateDir.trim()) {
      if (!opts.db.trim() || opts.db === ':memory:') throw new Error('--state-dir is required when --db is omitted or :memory:');
      opts.stateDir = path.dirname(path.resolve(opts.db));
    }
  }
  return opts;
}

export function buildWatermarkKey(mode, id) { return `${mode}:${id}`; }

export function readWatermarkState(statePath) {
  try {
    const raw = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  } catch { return {}; }
}

export function writeWatermarkStateAtomic(statePath, state) {
  const dir = path.dirname(statePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(dir, `.${path.basename(statePath)}.${randomUUID()}.tmp`);
  try {
    fs.writeFileSync(tmpPath, `${JSON.stringify(state, null, 2)}\n`, { encoding: 'utf8', flag: 'wx' });
    fs.renameSync(tmpPath, statePath);
  } catch (error) {
    fs.rmSync(tmpPath, { force: true });
    throw error;
  }
}

const normIso = (v) => (typeof v === 'string' && v.trim() && Number.isFinite(Date.parse(v)) ? v : null);
const normCount = (v) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.trunc(v) : 0);

function normalizeWatermarkEntry(raw) {
  const prev = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  return {
    lastReviewedAt: normIso(prev.lastReviewedAt),
    lastReviewedId: typeof prev.lastReviewedId === 'string' ? prev.lastReviewedId : '',
    lastCheckedAt: normIso(prev.lastCheckedAt),
    hasBacklog: prev.hasBacklog === true,
    remainingCount: normCount(prev.remainingCount),
    lastErrorAt: normIso(prev.lastErrorAt),
    consecutiveErrors: normCount(prev.consecutiveErrors),
    lastHumanMessageCount: normCount(prev.lastHumanMessageCount),
    lastEntryCount: normCount(prev.lastEntryCount),
    lastDoneAffairCount: normCount(prev.lastDoneAffairCount),
    lastActiveBytes: normCount(prev.lastActiveBytes),
  };
}

function safeParseJson(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch { return null; }
}

const getExistingTables = (db) => new Set(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r) => String(r.name ?? '')));
const hasColumn = (db, table, col) => db.prepare(`PRAGMA table_info(${table})`).all().some((r) => r.name === col);

function buildCompositeCursor(timeCol, idCol, since, sinceId) {
  if (!since) return { clause: '', params: [] };
  if (sinceId && idCol) return { clause: ` AND ((${timeCol} > ?) OR (${timeCol} = ? AND ${idCol} > ?))`, params: [since, since, sinceId] };
  return { clause: ` AND ${timeCol} > ?`, params: [since] };
}

function countByIds(db, table, convCol, timeCol, idCol, ids, since, sinceId, extraWhere = '', extraParams = []) {
  if (ids.length === 0) return 0;
  let total = 0;
  const whereExtra = extraWhere ? ` AND ${extraWhere}` : '';
  const cursor = buildCompositeCursor(timeCol, idCol, since, sinceId);
  for (let i = 0; i < ids.length; i += SQL_ID_CHUNK_SIZE) {
    const chunk = ids.slice(i, i + SQL_ID_CHUNK_SIZE);
    const placeholders = chunk.map(() => '?').join(', ');
    const sql = `SELECT COUNT(*) AS cnt FROM ${table} WHERE ${convCol} IN (${placeholders})${whereExtra}${cursor.clause}`;
    total += Number(db.prepare(sql).get(...chunk, ...extraParams, ...cursor.params)?.cnt ?? 0);
  }
  return total;
}

function isExcludedConversationMeta(metaJson) {
  const meta = safeParseJson(metaJson);
  if (!meta) return false;
  if (typeof meta.origin === 'string' && EXCLUDED_ORIGINS.has(meta.origin)) return true;
  return meta.hidden === true || meta.ephemeral === true || meta.sourceSession === true;
}

function isGroupExcludedByMeta(db, tables, groupId) {
  if (!tables.has('conversations')) return false;
  const trashCol = hasColumn(db, 'conversations', 'trashed_at');
  const metaCol = hasColumn(db, 'conversations', 'meta_json');
  const row = db.prepare(`SELECT ${trashCol ? 'trashed_at' : 'NULL AS trashed_at'}, ${metaCol ? 'meta_json' : 'NULL AS meta_json'} FROM conversations WHERE id = ?`).get(groupId);
  return Boolean(row && (row.trashed_at != null || (metaCol && isExcludedConversationMeta(row.meta_json))));
}

function isEffectiveInboundMessage(metaJson) {
  const meta = safeParseJson(metaJson);
  if (!meta) return true;
  if (meta.sourceSynced === true) return false;
  return !(typeof meta.callerKind === 'string' && EXCLUDED_ORIGINS.has(meta.callerKind));
}

function countEffectiveInboundMessages(db, ids, since, sinceId, hasMetaCol, hasIdCol) {
  if (ids.length === 0) return 0;
  const idCol = hasIdCol ? 'id' : '';
  if (!hasMetaCol) return countByIds(db, 'messages', 'conversation_id', 'created_at', idCol, ids, since, sinceId, "sender_kind IN ('user', 'human')");
  let total = 0;
  const cursor = buildCompositeCursor('created_at', idCol, since, sinceId);
  for (let i = 0; i < ids.length; i += SQL_ID_CHUNK_SIZE) {
    const chunk = ids.slice(i, i + SQL_ID_CHUNK_SIZE);
    const sql = `SELECT meta_json FROM messages WHERE conversation_id IN (${chunk.map(() => '?').join(', ')}) AND sender_kind IN ('user', 'human')${cursor.clause}`;
    for (const row of db.prepare(sql).iterate(...chunk, ...cursor.params)) {
      if (isEffectiveInboundMessage(row.meta_json)) total += 1;
    }
  }
  return total;
}

function extractReplyToInfo(row, meta) {
  if (meta?.replyTo && typeof meta.replyTo === 'object' && !Array.isArray(meta.replyTo)) {
    return {
      directSenderId: typeof meta.replyTo.senderId === 'string' ? meta.replyTo.senderId : '',
      replyToMsgId: typeof meta.replyTo.messageId === 'string' ? meta.replyTo.messageId : (typeof meta.replyTo.id === 'string' ? meta.replyTo.id : ''),
    };
  }
  const replyToMsgId = (typeof meta?.replyTo === 'string' && meta.replyTo)
    || (typeof meta?.reply_to_message_id === 'string' && meta.reply_to_message_id)
    || (typeof meta?.replyToMessageId === 'string' && meta.replyToMessageId)
    || (typeof row.reply_to_message_id === 'string' ? row.reply_to_message_id : '');
  return { directSenderId: '', replyToMsgId };
}

function isDirectGroupTarget(row, meta, mentions, partnerId, mentionRegex) {
  if (mentionRegex.test(String(row.content ?? ''))) return { matched: true, replyId: '' };
  if (Array.isArray(meta?.targetPartnerIds) && meta.targetPartnerIds.includes(partnerId)) return { matched: true, replyId: '' };
  if (Array.isArray(mentions) && mentions.includes(partnerId)) return { matched: true, replyId: '' };
  const reply = extractReplyToInfo(row, meta);
  if (reply.directSenderId === partnerId) return { matched: true, replyId: '' };
  return { matched: false, replyId: reply.replyToMsgId };
}

function lookupPartnerMsgIds(db, candidateIds, partnerId) {
  const matched = new Set();
  const unique = [...new Set(candidateIds.filter(Boolean))];
  for (let i = 0; i < unique.length; i += SQL_ID_CHUNK_SIZE) {
    const chunk = unique.slice(i, i + SQL_ID_CHUNK_SIZE);
    const rows = db.prepare(`SELECT id, sender_kind, sender_id FROM messages WHERE id IN (${chunk.map(() => '?').join(', ')})`).all(...chunk);
    for (const r of rows) if (r.sender_kind === 'partner' && r.sender_id === partnerId) matched.add(String(r.id));
  }
  return matched;
}

function countTargetedGroupHumanMessages(db, groupIds, partnerId, since, sinceId, hasMetaCol, hasIdCol) {
  if (groupIds.length === 0) return 0;
  const hasMentionsCol = hasColumn(db, 'messages', 'mentions_json');
  const hasReplyCol = hasColumn(db, 'messages', 'reply_to_message_id');
  const mentionRegex = new RegExp(`(?<![a-zA-Z0-9_.-])@${partnerId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![a-zA-Z0-9_-])`);
  const cursor = buildCompositeCursor('created_at', hasIdCol ? 'id' : '', since, sinceId);
  const cols = ['content', hasMetaCol ? 'meta_json' : 'NULL AS meta_json', hasMentionsCol ? 'mentions_json' : 'NULL AS mentions_json', hasReplyCol ? 'reply_to_message_id' : 'NULL AS reply_to_message_id'].join(', ');
  const pendingReplyIds = [];
  let matches = 0;
  for (let i = 0; i < groupIds.length; i += SQL_ID_CHUNK_SIZE) {
    const chunk = groupIds.slice(i, i + SQL_ID_CHUNK_SIZE);
    const sql = `SELECT ${cols} FROM messages WHERE conversation_id IN (${chunk.map(() => '?').join(', ')}) AND sender_kind IN ('user', 'human')${cursor.clause}`;
    for (const row of db.prepare(sql).iterate(...chunk, ...cursor.params)) {
      if (hasMetaCol && !isEffectiveInboundMessage(row.meta_json)) continue;
      const meta = hasMetaCol ? safeParseJson(row.meta_json) : null;
      const mentions = hasMentionsCol ? safeParseJson(row.mentions_json) : null;
      const res = isDirectGroupTarget(row, meta, mentions, partnerId, mentionRegex);
      if (res.matched) matches += 1;
      else if (res.replyId) pendingReplyIds.push(res.replyId);
    }
  }
  if (pendingReplyIds.length === 0 || !hasIdCol) return matches;
  const partnerMsgs = lookupPartnerMsgIds(db, pendingReplyIds, partnerId);
  return matches + pendingReplyIds.filter((id) => partnerMsgs.has(id)).length;
}

function filterActivePartnerGroups(db, groupIds, partnerId, since, sinceId, hasMetaCol, hasIdCol) {
  if (groupIds.length === 0) return [];
  const active = new Set();
  const cursor = buildCompositeCursor('created_at', hasIdCol ? 'id' : '', since, sinceId);
  for (let i = 0; i < groupIds.length; i += SQL_ID_CHUNK_SIZE) {
    const chunk = groupIds.slice(i, i + SQL_ID_CHUNK_SIZE);
    const sql = `SELECT ${hasMetaCol ? 'conversation_id AS id, meta_json' : 'conversation_id AS id'} FROM messages WHERE conversation_id IN (${chunk.map(() => '?').join(', ')}) AND sender_kind = 'partner' AND sender_id = ?${cursor.clause}`;
    for (const row of db.prepare(sql).iterate(...chunk, partnerId, ...cursor.params)) {
      if (row.id && (!hasMetaCol || isEffectiveInboundMessage(row.meta_json))) active.add(String(row.id));
    }
  }
  return [...active];
}

function listChildSourceSessionsForGroup(db, tables, groupId) {
  if (!tables.has('conversations') || !hasColumn(db, 'conversations', 'meta_json')) return [];
  const trashFilter = hasColumn(db, 'conversations', 'trashed_at') ? ' AND trashed_at IS NULL' : '';
  const rows = db.prepare(`SELECT id, meta_json FROM conversations WHERE meta_json LIKE ?${trashFilter}`).all(`%${groupId}%`);
  return rows.filter((r) => {
    const meta = safeParseJson(r.meta_json);
    return meta && meta.sourceGroupId === groupId && !isExcludedConversationMeta(r.meta_json) && r.id && String(r.id) !== groupId;
  }).map((r) => String(r.id));
}

function resolveBaselineCursor(db, tables, opts, lastReviewedAt, lastReviewedId, nowIso) {
  if (lastReviewedAt && lastReviewedAt <= nowIso) return { since: lastReviewedAt, sinceId: lastReviewedId };
  if (!tables.has('routines')) return { since: null, sinceId: '' };
  const routineId = opts.routineId?.trim() || `rtn_mem_${opts.mode}_${opts.id}`;
  const createdAt = db.prepare('SELECT created_at FROM routines WHERE id = ?').get(routineId)?.created_at;
  return typeof createdAt === 'string' && createdAt < nowIso ? { since: createdAt, sinceId: '' } : { since: null, sinceId: '' };
}

function listPartnerConversations(db, tables, partnerId) {
  if (!tables.has('conversation_members')) return { dmIds: [], groupIds: [] };
  const rows = tables.has('conversations')
    ? db.prepare(`SELECT m.conversation_id AS id, c.kind AS kind${hasColumn(db, 'conversations', 'meta_json') ? ', c.meta_json AS meta_json' : ''} FROM conversation_members m JOIN conversations c ON c.id = m.conversation_id WHERE m.partner_id = ?${hasColumn(db, 'conversations', 'trashed_at') ? ' AND c.trashed_at IS NULL' : ''}`).all(partnerId)
    : db.prepare("SELECT conversation_id AS id, 'dm' AS kind FROM conversation_members WHERE partner_id = ?").all(partnerId);
  const dmSet = new Set();
  const groupSet = new Set();
  for (const row of rows) {
    const convId = String(row.id ?? '');
    if (!convId || isExcludedConversationMeta(row.meta_json)) continue;
    if (String(row.kind ?? 'dm') === 'dm') dmSet.add(convId);
    else groupSet.add(convId);
  }
  return { dmIds: [...dmSet], groupIds: [...groupSet] };
}

function computeGroupActiveMemoryBytes(db, tables, groupId) {
  if (!tables.has('group_blackboard_digests')) return 0;
  const rows = db.prepare("SELECT key_id, content FROM group_blackboard_digests WHERE scope_type = 'group' AND conversation_id = ? AND status = 'active'").all(groupId);
  return rows.reduce((sum, r) => (String(r.key_id ?? '').startsWith('S-') ? sum + Buffer.byteLength(String(r.content ?? ''), 'utf8') : sum), 0);
}

function computePartnerActiveMemoryBytes(db, tables, partnerId, visibleGroupIds) {
  if (!tables.has('partner_memories')) return 0;
  const hasScope = hasColumn(db, 'partner_memories', 'scope_kind') && hasColumn(db, 'partner_memories', 'scope_id');
  const statusClause = hasColumn(db, 'partner_memories', 'status') ? " AND status = 'active'" : '';
  const visibleSet = new Set(visibleGroupIds);
  if (!hasScope) {
    const rows = db.prepare(`SELECT workspace_root, content FROM partner_memories WHERE partner_id = ?${statusClause}`).all(partnerId);
    return rows.reduce((sum, r) => (String(r.workspace_root ?? '') === '*' ? sum + Buffer.byteLength(String(r.content ?? ''), 'utf8') : sum), 0);
  }
  const rows = db.prepare(`SELECT scope_kind, scope_id, content FROM partner_memories WHERE partner_id = ?${statusClause}`).all(partnerId);
  return rows.reduce((sum, r) => {
    const ok = (r.scope_kind === 'dm' && r.scope_id === '*') || (r.scope_kind === 'group_private' && visibleSet.has(String(r.scope_id ?? '')));
    return ok ? sum + Buffer.byteLength(String(r.content ?? ''), 'utf8') : sum;
  }, 0);
}

function collectGroupDeltaStats(db, tables, groupId, since, sinceId, hasMetaCol, hasMsgIdCol) {
  if (isGroupExcludedByMeta(db, tables, groupId)) {
    return { excluded: true, newHumanMessages: 0, newDoneAffairs: 0, newEntries: 0, activeMemoryBytes: 0 };
  }
  const childSourceIds = listChildSourceSessionsForGroup(db, tables, groupId);
  const scopeIds = [groupId, ...childSourceIds];
  const newHumanMessages = tables.has('messages') ? countEffectiveInboundMessages(db, scopeIds, since, sinceId, hasMetaCol, hasMsgIdCol) : 0;
  const affairIdCol = tables.has('group_blackboard_affairs') && hasColumn(db, 'group_blackboard_affairs', 'affair_key') ? 'affair_key' : 'id';
  const newDoneAffairs = tables.has('group_blackboard_affairs') ? countByIds(db, 'group_blackboard_affairs', 'conversation_id', 'updated_at', affairIdCol, scopeIds, since, sinceId, "status = 'done'") : 0;
  const entryIdCol = tables.has('group_blackboard_entries') && hasColumn(db, 'group_blackboard_entries', 'id') ? 'id' : '';
  const newEntries = tables.has('group_blackboard_entries') ? countByIds(db, 'group_blackboard_entries', 'conversation_id', 'created_at', entryIdCol, [groupId], since, sinceId) : 0;
  return {
    excluded: false, newHumanMessages, newDoneAffairs, newEntries,
    activeMemoryBytes: computeGroupActiveMemoryBytes(db, tables, groupId),
    ...(childSourceIds.length > 0 ? { sourceSessionIds: childSourceIds } : {}),
  };
}

function collectPartnerDeltaStats(db, tables, partnerId, since, sinceId, hasMetaCol, hasMsgIdCol) {
  const { dmIds, groupIds } = listPartnerConversations(db, tables, partnerId);
  const hasMessages = tables.has('messages');
  const engagedGroupIds = hasMessages ? filterActivePartnerGroups(db, groupIds, partnerId, since, sinceId, hasMetaCol, hasMsgIdCol) : [];
  const dmHumanMessages = hasMessages ? countEffectiveInboundMessages(db, dmIds, since, sinceId, hasMetaCol, hasMsgIdCol) : 0;
  const groupHumanMessages = hasMessages ? countTargetedGroupHumanMessages(db, engagedGroupIds, partnerId, since, sinceId, hasMetaCol, hasMsgIdCol) : 0;
  let newDoneAffairs = 0;
  if (tables.has('group_blackboard_affairs')) {
    const idCol = hasColumn(db, 'group_blackboard_affairs', 'affair_key') ? 'affair_key' : 'id';
    newDoneAffairs += countByIds(db, 'group_blackboard_affairs', 'conversation_id', 'updated_at', idCol, dmIds, since, sinceId, "status = 'done'");
    if (engagedGroupIds.length > 0) {
      const hasActors = hasColumn(db, 'group_blackboard_affairs', 'owner') && hasColumn(db, 'group_blackboard_affairs', 'assignee');
      const filter = hasActors ? "status = 'done' AND (owner IN (?, ?) OR assignee IN (?, ?))" : "status = 'done'";
      const params = hasActors ? [partnerId, `partner:${partnerId}`, partnerId, `partner:${partnerId}`] : [];
      newDoneAffairs += countByIds(db, 'group_blackboard_affairs', 'conversation_id', 'updated_at', idCol, engagedGroupIds, since, sinceId, filter, params);
    }
  }
  let newEntries = 0;
  if (tables.has('group_blackboard_entries')) {
    const idCol = hasColumn(db, 'group_blackboard_entries', 'id') ? 'id' : '';
    newEntries += countByIds(db, 'group_blackboard_entries', 'conversation_id', 'created_at', idCol, dmIds, since, sinceId);
    if (engagedGroupIds.length > 0) newEntries += countByIds(db, 'group_blackboard_entries', 'conversation_id', 'created_at', idCol, engagedGroupIds, since, sinceId, 'actor_id IN (?, ?)', [`partner:${partnerId}`, partnerId]);
  }
  return {
    excluded: false, newHumanMessages: dmHumanMessages + groupHumanMessages, dmHumanMessages, groupHumanMessages,
    newDoneAffairs, newEntries, activeMemoryBytes: computePartnerActiveMemoryBytes(db, tables, partnerId, groupIds),
    conversationCount: dmIds.length + engagedGroupIds.length,
  };
}

function evaluatePriorityGates(entry, stats, opts, nowMs) {
  const softLimitBytes = opts.mode === 'group' ? GROUP_SOFT_LIMIT_BYTES : PARTNER_SOFT_LIMIT_BYTES;
  if (stats.excluded) return { shouldCurate: false, reason: 'excluded', softLimitBytes };
  const ageMs = entry.lastReviewedAt ? nowMs - Date.parse(entry.lastReviewedAt) : Infinity;
  if (entry.hasBacklog && ageMs >= BACKLOG_COOLDOWN_MS) return { shouldCurate: true, reason: 'backlog_drain', softLimitBytes };
  if (stats.activeMemoryBytes > softLimitBytes && ageMs >= BLOAT_COOLDOWN_MS) return { shouldCurate: true, reason: 'bloat_recovery', softLimitBytes };
  const intervalMs = opts.minReviewIntervalMs ?? DEFAULT_MIN_REVIEW_INTERVAL_MS;
  const activityMet = stats.newHumanMessages >= opts.threshold || stats.newDoneAffairs >= DONE_AFFAIRS_THRESHOLD;
  if (ageMs >= intervalMs && activityMet) return { shouldCurate: true, reason: 'regular_dual_gate', softLimitBytes };
  return { shouldCurate: false, reason: 'quiet', softLimitBytes };
}

export function advanceWatermark(opts) {
  const nowIso = opts.now || new Date().toISOString();
  const statePath = path.join(path.resolve(opts.stateDir), STATE_FILENAME);
  const state = readWatermarkState(statePath);
  const key = buildWatermarkKey(opts.mode, opts.id);
  const prev = normalizeWatermarkEntry(state[key]);
  state[key] = {
    ...prev, lastReviewedAt: nowIso, lastReviewedId: nowIso === prev.lastReviewedAt ? prev.lastReviewedId : '',
    lastCheckedAt: prev.lastCheckedAt ?? nowIso, hasBacklog: false, remainingCount: 0, lastErrorAt: null, consecutiveErrors: 0,
  };
  writeWatermarkStateAtomic(statePath, state);
  return { advanced: true, key, entry: state[key] };
}

export function runWatermarkCheck(opts) {
  const nowIso = opts.now || new Date().toISOString();
  const nowMs = Date.parse(nowIso);
  const statePath = path.join(path.resolve(opts.stateDir), STATE_FILENAME);
  const state = readWatermarkState(statePath);
  const key = buildWatermarkKey(opts.mode, opts.id);
  const prev = normalizeWatermarkEntry(state[key]);

  if (prev.consecutiveErrors > 0 && prev.lastErrorAt) {
    const backoffMs = ERROR_BACKOFF_SCHEDULE_MS[Math.min(prev.consecutiveErrors - 1, ERROR_BACKOFF_SCHEDULE_MS.length - 1)];
    if (nowMs - Date.parse(prev.lastErrorAt) < backoffMs) {
      state[key] = { ...prev, lastCheckedAt: nowIso };
      writeWatermarkStateAtomic(statePath, state);
      return { shouldCurate: false, reason: 'error_backoff', payload: null };
    }
  }

  const db = new DatabaseSync(path.resolve(opts.db), { readOnly: true });
  let cursor = { since: prev.lastReviewedAt, sinceId: prev.lastReviewedId };
  let stats;
  try {
    const tables = getExistingTables(db);
    cursor = resolveBaselineCursor(db, tables, opts, prev.lastReviewedAt, prev.lastReviewedId, nowIso);
    const hasMsg = tables.has('messages');
    const hasMeta = hasMsg && hasColumn(db, 'messages', 'meta_json');
    const hasId = hasMsg && hasColumn(db, 'messages', 'id');
    stats = opts.mode === 'group'
      ? collectGroupDeltaStats(db, tables, opts.id, cursor.since, cursor.sinceId, hasMeta, hasId)
      : collectPartnerDeltaStats(db, tables, opts.id, cursor.since, cursor.sinceId, hasMeta, hasId);
  } finally { db.close(); }

  state[key] = {
    ...prev, lastCheckedAt: nowIso, lastHumanMessageCount: stats.newHumanMessages,
    lastEntryCount: stats.newEntries, lastDoneAffairCount: stats.newDoneAffairs, lastActiveBytes: stats.activeMemoryBytes,
  };
  writeWatermarkStateAtomic(statePath, state);

  const gate = evaluatePriorityGates(prev, stats, opts, nowMs);
  const { excluded: _ignored, ...publicStats } = stats;
  return {
    shouldCurate: gate.shouldCurate,
    reason: gate.reason,
    payload: gate.shouldCurate
      ? { shouldCurate: true, reason: gate.reason, mode: opts.mode, id: opts.id, threshold: opts.threshold, softLimitBytes: gate.softLimitBytes, since: cursor.since, sinceId: cursor.sinceId, ...publicStats }
      : null,
  };
}

export function main(argv = process.argv.slice(2), io = { out: (s) => process.stdout.write(s), err: (s) => process.stderr.write(s) }) {
  const opts = parseCheckArgs(argv);
  if (opts.help) { io.out(`${USAGE_TEXT}\n`); return 0; }
  if (opts.advance) { advanceWatermark(opts); return 0; }
  const result = runWatermarkCheck(opts);
  if (!result.shouldCurate) return 0;
  io.out(`${JSON.stringify(result.payload)}\n`);
  return 2;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { process.exitCode = main(process.argv.slice(2)); }
  catch (error) { process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`); process.exitCode = 1; }
}
