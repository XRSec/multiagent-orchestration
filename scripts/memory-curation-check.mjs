#!/usr/bin/env node
/**
 * Purpose: Zero-dependency SQLite watermark gate script for scheduled group and partner memory curation routines.
 * Context: Invoked by script-mode routines (`rtn_mem_group_*`, `rtn_mem_partner_*`) to guarantee zero LLM tokens when idle, while counting human + API/MCP tasks and excluding routine/companion/source-session noise.
 * Exports/Usage: Exports parseCheckArgs, runWatermarkCheck, advanceWatermark, main; CLI exits 0 when idle/advanced, 2 to escalate.
 * Prerequisites: Node >= 22.18.0 ESM with built-in node:sqlite, node:fs, node:path, node:process, and node:url.
 */
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const DEFAULT_THRESHOLD = 20;
const DONE_AFFAIRS_THRESHOLD = 2;
const ACTIVE_PARTNER_REPLIES_THRESHOLD = 6;
const DIGEST_COOLDOWN_MS = 7 * 24 * 60 * 60 * 1000;
const STATE_FILENAME = 'memory-curation-state.json';
const SQL_ID_CHUNK_SIZE = 400;
const EXCLUDED_ORIGINS = new Set(['routine', 'system', 'companion']);

const USAGE_TEXT = [
  'Usage: node scripts/memory-curation-check.mjs --mode <group|partner> --id <targetId> --db <sqlitePath> [options]',
  '  --mode <group|partner>  Target curation scope',
  '  --id <convId|partnerId> Conversation or partner identifier',
  '  --db <sqlitePath>       Path to daemon.sqlite',
  '  --state-dir <dir>       Directory holding memory-curation-state.json (defaults to dirname(--db))',
  '  --routine-id <id>       Optional routine ID for baseline created_at lookup (defaults to rtn_mem_<mode>_<id>)',
  '  --threshold <number>    Minimum human/API/MCP messages since baseline to escalate (default: 20)',
  '  --advance               Atomically advance lastReviewedAt to --now (or current ISO time) and exit 0',
  '  --now <iso>             Override current ISO-8601 timestamp',
].join('\n');

function readFlagValue(argv, index, flag) {
  const value = argv[index + 1];
  if (value === undefined || value.startsWith('--')) throw new Error(`Missing value for ${flag}`);
  return value;
}

function parseIsoTimestamp(raw) {
  const parsed = new Date(raw);
  if (Number.isNaN(parsed.getTime())) throw new Error(`Invalid ISO timestamp for --now: ${raw}`);
  return parsed.toISOString();
}

function parseThreshold(raw) {
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 1) throw new Error(`Invalid positive integer for --threshold: ${raw}`);
  return parsed;
}

export function parseCheckArgs(argv = []) {
  const opts = {
    mode: '', id: '', db: '', stateDir: '', routineId: '',
    threshold: DEFAULT_THRESHOLD, advance: false, now: '', help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') opts.help = true;
    else if (arg === '--advance') opts.advance = true;
    else if (arg === '--mode') { opts.mode = readFlagValue(argv, i, arg); i += 1; }
    else if (arg === '--id') { opts.id = readFlagValue(argv, i, arg); i += 1; }
    else if (arg === '--db') { opts.db = readFlagValue(argv, i, arg); i += 1; }
    else if (arg === '--state-dir') { opts.stateDir = readFlagValue(argv, i, arg); i += 1; }
    else if (arg === '--routine-id') { opts.routineId = readFlagValue(argv, i, arg); i += 1; }
    else if (arg === '--threshold') { opts.threshold = parseThreshold(readFlagValue(argv, i, arg)); i += 1; }
    else if (arg === '--now') { opts.now = parseIsoTimestamp(readFlagValue(argv, i, arg)); i += 1; }
    else throw new Error(`Unknown flag: ${arg}`);
  }
  if (!opts.help) validateCheckOptions(opts);
  return opts;
}

function validateCheckOptions(opts) {
  if (opts.mode !== 'group' && opts.mode !== 'partner') {
    throw new Error(`--mode must be "group" or "partner", received "${opts.mode}"`);
  }
  if (!opts.id.trim()) throw new Error('--id is required');
  if (!opts.advance && !opts.db.trim()) throw new Error('--db is required');
  if (!opts.stateDir.trim()) {
    if (!opts.db.trim() || opts.db === ':memory:') {
      throw new Error('--state-dir is required when --db is omitted or :memory:');
    }
    opts.stateDir = path.dirname(path.resolve(opts.db));
  }
}

export function buildWatermarkKey(mode, id) {
  return `${mode}:${id}`;
}

export function readWatermarkState(statePath) {
  try {
    const raw = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
    return raw;
  } catch {
    return {};
  }
}

export function writeWatermarkStateAtomic(statePath, state) {
  const dir = path.dirname(statePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(dir, `.${path.basename(statePath)}.tmp.${process.pid}.${Math.random().toString(16).slice(2)}`);
  fs.writeFileSync(tmpPath, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
  fs.renameSync(tmpPath, statePath);
}

function safeParseJson(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function getExistingTables(db) {
  const rows = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all();
  return new Set(rows.map((row) => String(row.name ?? '')));
}

function hasColumn(db, tableName, columnName) {
  const rows = db.prepare(`PRAGMA table_info(${tableName})`).all();
  return rows.some((row) => row.name === columnName);
}

function countQuery(db, sql, params) {
  const row = db.prepare(sql).get(...params);
  return Number(row?.cnt ?? 0);
}

function countByIds(db, tableName, idCol, timeCol, ids, since, extraWhere = '') {
  if (ids.length === 0) return 0;
  let total = 0;
  const whereExtra = extraWhere ? ` AND ${extraWhere}` : '';
  const whereSince = since ? ` AND ${timeCol} > ?` : '';
  for (let i = 0; i < ids.length; i += SQL_ID_CHUNK_SIZE) {
    const chunk = ids.slice(i, i + SQL_ID_CHUNK_SIZE);
    const placeholders = chunk.map(() => '?').join(', ');
    const sql = `SELECT COUNT(*) AS cnt FROM ${tableName} WHERE ${idCol} IN (${placeholders})${whereExtra}${whereSince}`;
    const params = since ? [...chunk, since] : chunk;
    total += countQuery(db, sql, params);
  }
  return total;
}

function isExcludedConversationMeta(metaJson) {
  const meta = safeParseJson(metaJson);
  if (!meta) return false;
  if (typeof meta.origin === 'string' && EXCLUDED_ORIGINS.has(meta.origin)) return true;
  if (meta.hidden === true || meta.ephemeral === true) return true;
  return false;
}

function isGroupExcludedByMeta(db, tables, groupId) {
  if (!tables.has('conversations') || !hasColumn(db, 'conversations', 'meta_json')) return false;
  const row = db.prepare('SELECT meta_json FROM conversations WHERE id = ?').get(groupId);
  return Boolean(row && isExcludedConversationMeta(row.meta_json));
}

function isEffectiveInboundMessage(metaJson) {
  const meta = safeParseJson(metaJson);
  if (!meta) return true;
  if (meta.sourceSynced === true) return false;
  if (typeof meta.callerKind === 'string' && EXCLUDED_ORIGINS.has(meta.callerKind)) return false;
  return true;
}

function isEffectivePartnerReply(metaJson) {
  const meta = safeParseJson(metaJson);
  if (!meta) return true;
  if (meta.sourceSynced === true) return false;
  if (typeof meta.callerKind === 'string' && EXCLUDED_ORIGINS.has(meta.callerKind)) return false;
  return true;
}

function countEffectiveInboundMessages(db, ids, since, hasMetaCol) {
  if (ids.length === 0) return 0;
  if (!hasMetaCol) {
    return countByIds(db, 'messages', 'conversation_id', 'created_at', ids, since, "sender_kind IN ('user', 'human')");
  }
  let total = 0;
  const whereSince = since ? ' AND created_at > ?' : '';
  for (let i = 0; i < ids.length; i += SQL_ID_CHUNK_SIZE) {
    const chunk = ids.slice(i, i + SQL_ID_CHUNK_SIZE);
    const placeholders = chunk.map(() => '?').join(', ');
    const sql = `SELECT meta_json FROM messages WHERE conversation_id IN (${placeholders}) AND sender_kind IN ('user', 'human')${whereSince}`;
    const params = since ? [...chunk, since] : chunk;
    for (const row of db.prepare(sql).iterate(...params)) {
      if (isEffectiveInboundMessage(row.meta_json)) total += 1;
    }
  }
  return total;
}

function countEffectivePartnerReplies(db, ids, since, hasMetaCol, partnerId) {
  if (ids.length === 0) return 0;
  const partnerClause = partnerId ? ' AND sender_id = ?' : '';
  const whereSince = since ? ' AND created_at > ?' : '';
  let total = 0;
  for (let i = 0; i < ids.length; i += SQL_ID_CHUNK_SIZE) {
    const chunk = ids.slice(i, i + SQL_ID_CHUNK_SIZE);
    const placeholders = chunk.map(() => '?').join(', ');
    const selectCol = hasMetaCol ? 'meta_json' : '1 AS ok';
    const sql = `SELECT ${selectCol} FROM messages WHERE conversation_id IN (${placeholders}) AND sender_kind = 'partner'${partnerClause}${whereSince}`;
    const params = [...chunk, ...(partnerId ? [partnerId] : []), ...(since ? [since] : [])];
    for (const row of db.prepare(sql).iterate(...params)) {
      if (!hasMetaCol || isEffectivePartnerReply(row.meta_json)) total += 1;
    }
  }
  return total;
}

function filterActivePartnerGroups(db, groupIds, partnerId, since, hasMetaCol) {
  if (groupIds.length === 0) return [];
  const active = new Set();
  const whereSince = since ? ' AND created_at > ?' : '';
  for (let i = 0; i < groupIds.length; i += SQL_ID_CHUNK_SIZE) {
    const chunk = groupIds.slice(i, i + SQL_ID_CHUNK_SIZE);
    const placeholders = chunk.map(() => '?').join(', ');
    const selectCols = hasMetaCol ? 'conversation_id AS id, meta_json' : 'conversation_id AS id';
    const sql = `SELECT ${selectCols} FROM messages WHERE conversation_id IN (${placeholders}) AND sender_kind = 'partner' AND sender_id = ?${whereSince}`;
    const params = since ? [...chunk, partnerId, since] : [...chunk, partnerId];
    for (const row of db.prepare(sql).iterate(...params)) {
      if (row.id && (!hasMetaCol || isEffectivePartnerReply(row.meta_json))) active.add(String(row.id));
    }
  }
  return [...active];
}

function listChildSourceSessionsForGroup(db, tables, groupId) {
  if (!tables.has('conversations') || !hasColumn(db, 'conversations', 'meta_json')) return [];
  const trashFilter = hasColumn(db, 'conversations', 'trashed_at') ? ' AND trashed_at IS NULL' : '';
  const rows = db.prepare(`SELECT id, meta_json FROM conversations WHERE meta_json LIKE ?${trashFilter}`).all(`%${groupId}%`);
  const childIds = [];
  for (const row of rows) {
    const meta = safeParseJson(row.meta_json);
    if (!meta || meta.sourceGroupId !== groupId || isExcludedConversationMeta(row.meta_json)) continue;
    if (row.id && String(row.id) !== groupId) childIds.push(String(row.id));
  }
  return childIds;
}

function resolveBaselineSince(db, tables, opts, lastReviewedAt, nowIso) {
  if (typeof lastReviewedAt === 'string' && lastReviewedAt && lastReviewedAt < nowIso) {
    return lastReviewedAt;
  }
  if (!tables.has('routines')) return null;
  const routineId = opts.routineId?.trim() || `rtn_mem_${opts.mode}_${opts.id}`;
  const row = db.prepare('SELECT created_at FROM routines WHERE id = ?').get(routineId);
  const createdAt = typeof row?.created_at === 'string' ? row.created_at : null;
  return createdAt && createdAt < nowIso ? createdAt : null;
}

function listPartnerConversations(db, tables, partnerId) {
  if (!tables.has('conversation_members')) return { dmIds: [], groupIds: [] };
  let rows;
  if (tables.has('conversations')) {
    const trashFilter = hasColumn(db, 'conversations', 'trashed_at') ? ' AND c.trashed_at IS NULL' : '';
    const hasMeta = hasColumn(db, 'conversations', 'meta_json');
    const metaSelect = hasMeta ? ', c.meta_json AS meta_json' : '';
    rows = db.prepare(
      `SELECT m.conversation_id AS id, c.kind AS kind${metaSelect}
       FROM conversation_members m
       JOIN conversations c ON c.id = m.conversation_id
       WHERE m.partner_id = ?${trashFilter}`,
    ).all(partnerId);
  } else {
    rows = db.prepare("SELECT conversation_id AS id, 'dm' AS kind FROM conversation_members WHERE partner_id = ?").all(partnerId);
  }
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

function collectGroupDeltaStats(db, tables, groupId, since, hasMetaCol) {
  if (isGroupExcludedByMeta(db, tables, groupId)) {
    return { newHumanMessages: 0, newPartnerReplies: 0, newDoneAffairs: 0, newDigests: 0, newEntries: 0 };
  }
  const childSourceIds = listChildSourceSessionsForGroup(db, tables, groupId);
  const scopeIds = [groupId, ...childSourceIds];
  const hasMessages = tables.has('messages');
  const newHumanMessages = hasMessages ? countEffectiveInboundMessages(db, scopeIds, since, hasMetaCol) : 0;
  const newPartnerReplies = hasMessages ? countEffectivePartnerReplies(db, scopeIds, since, hasMetaCol, null) : 0;
  const newDoneAffairs = tables.has('group_blackboard_affairs')
    ? countByIds(db, 'group_blackboard_affairs', 'conversation_id', 'updated_at', scopeIds, since, "status = 'done'") : 0;
  const newDigests = tables.has('group_blackboard_digests')
    ? countByIds(db, 'group_blackboard_digests', 'conversation_id', 'updated_at', [groupId], since) : 0;
  const newEntries = tables.has('group_blackboard_entries')
    ? countByIds(db, 'group_blackboard_entries', 'conversation_id', 'created_at', [groupId], since) : 0;
  return {
    newHumanMessages, newPartnerReplies, newDoneAffairs, newDigests, newEntries,
    ...(childSourceIds.length > 0 ? { sourceSessionIds: childSourceIds } : {}),
  };
}

function collectDeltaStats(db, tables, opts, since) {
  const hasMessages = tables.has('messages');
  const hasMetaCol = hasMessages && hasColumn(db, 'messages', 'meta_json');
  if (opts.mode === 'group') return collectGroupDeltaStats(db, tables, opts.id, since, hasMetaCol);
  const { dmIds, groupIds } = listPartnerConversations(db, tables, opts.id);
  const engagedGroupIds = hasMessages ? filterActivePartnerGroups(db, groupIds, opts.id, since, hasMetaCol) : [];
  const dmHumanMessages = hasMessages ? countEffectiveInboundMessages(db, dmIds, since, hasMetaCol) : 0;
  const groupHumanMessages = hasMessages ? countEffectiveInboundMessages(db, engagedGroupIds, since, hasMetaCol) : 0;
  const allEngagedIds = [...new Set([...dmIds, ...engagedGroupIds])];
  const newPartnerReplies = hasMessages ? countEffectivePartnerReplies(db, allEngagedIds, since, hasMetaCol, opts.id) : 0;
  const newDoneAffairs = tables.has('group_blackboard_affairs')
    ? countByIds(db, 'group_blackboard_affairs', 'conversation_id', 'updated_at', allEngagedIds, since, "status = 'done'") : 0;
  const newDigests = tables.has('group_blackboard_digests')
    ? countByIds(db, 'group_blackboard_digests', 'conversation_id', 'updated_at', allEngagedIds, since) : 0;
  const newEntries = tables.has('group_blackboard_entries')
    ? countByIds(db, 'group_blackboard_entries', 'conversation_id', 'created_at', allEngagedIds, since) : 0;
  return {
    newHumanMessages: dmHumanMessages + groupHumanMessages,
    dmHumanMessages, groupHumanMessages, newPartnerReplies, newDoneAffairs, newDigests, newEntries,
    conversationCount: dmIds.length + engagedGroupIds.length,
  };
}

function shouldTriggerCuration(stats, threshold, lastReviewedAt, nowIso) {
  if (stats.newHumanMessages >= threshold) return true;
  if (stats.newDoneAffairs >= DONE_AFFAIRS_THRESHOLD) return true;
  if (stats.newHumanMessages >= 1 && stats.newPartnerReplies >= ACTIVE_PARTNER_REPLIES_THRESHOLD) return true;
  if (stats.newDigests <= 0) return false;
  if (!lastReviewedAt) return true;
  const elapsedMs = Date.parse(nowIso) - Date.parse(lastReviewedAt);
  return Number.isFinite(elapsedMs) && elapsedMs >= DIGEST_COOLDOWN_MS;
}

export function advanceWatermark(opts) {
  const nowIso = opts.now || new Date().toISOString();
  const statePath = path.join(path.resolve(opts.stateDir), STATE_FILENAME);
  const state = readWatermarkState(statePath);
  const key = buildWatermarkKey(opts.mode, opts.id);
  const prev = state[key] && typeof state[key] === 'object' ? state[key] : {};
  state[key] = {
    lastReviewedAt: nowIso,
    lastCheckedAt: typeof prev.lastCheckedAt === 'string' ? prev.lastCheckedAt : nowIso,
    lastHumanMessageCount: typeof prev.lastHumanMessageCount === 'number' ? prev.lastHumanMessageCount : 0,
    lastDigestCount: typeof prev.lastDigestCount === 'number' ? prev.lastDigestCount : 0,
    lastEntryCount: typeof prev.lastEntryCount === 'number' ? prev.lastEntryCount : 0,
  };
  writeWatermarkStateAtomic(statePath, state);
  return { advanced: true, key, entry: state[key] };
}

export function runWatermarkCheck(opts) {
  const nowIso = opts.now || new Date().toISOString();
  const statePath = path.join(path.resolve(opts.stateDir), STATE_FILENAME);
  const state = readWatermarkState(statePath);
  const key = buildWatermarkKey(opts.mode, opts.id);
  const prev = state[key] && typeof state[key] === 'object' ? state[key] : {};
  const lastReviewedAt = typeof prev.lastReviewedAt === 'string' ? prev.lastReviewedAt : null;

  const db = new DatabaseSync(path.resolve(opts.db), { readOnly: true });
  let since = lastReviewedAt;
  let stats;
  try {
    const tables = getExistingTables(db);
    since = resolveBaselineSince(db, tables, opts, lastReviewedAt, nowIso);
    stats = collectDeltaStats(db, tables, opts, since);
  } finally {
    db.close();
  }

  state[key] = {
    lastReviewedAt,
    lastCheckedAt: nowIso,
    lastHumanMessageCount: stats.newHumanMessages,
    lastDigestCount: stats.newDigests,
    lastEntryCount: stats.newEntries,
  };
  writeWatermarkStateAtomic(statePath, state);

  const shouldCurate = shouldTriggerCuration(stats, opts.threshold, lastReviewedAt, nowIso);
  return {
    shouldCurate,
    payload: shouldCurate
      ? { shouldCurate: true, mode: opts.mode, id: opts.id, threshold: opts.threshold, since, ...stats }
      : null,
  };
}

export function main(argv = process.argv.slice(2), io = { out: (s) => process.stdout.write(s), err: (s) => process.stderr.write(s) }) {
  const opts = parseCheckArgs(argv);
  if (opts.help) {
    io.out(`${USAGE_TEXT}\n`);
    return 0;
  }
  if (opts.advance) {
    advanceWatermark(opts);
    return 0;
  }
  const result = runWatermarkCheck(opts);
  if (!result.shouldCurate) return 0;
  io.out(`${JSON.stringify(result.payload)}\n`);
  return 2;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
