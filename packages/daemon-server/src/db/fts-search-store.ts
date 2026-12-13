/**
 * Purpose: Lazy SQLite FTS5 & accent/CJK-aware cross-conversation/blackboard search store for @multiagent/daemon-server.
 * Context: Provides fast full-text search with title-first ranking across conversations, messages, blackboard entries, and affairs without mutating schema.ts.
 * Exports/Usage: Export foldAccentAndCase, normalizeSearchTokens, scoreTitleFirstMatch, rankSearchRows, searchDaemonDatabase, SearchHit, SearchScope, SearchDaemonOptions, SearchHitKind.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly) with built-in node:sqlite (DatabaseSync).
 */
import type { DatabaseSync, SQLOutputValue } from 'node:sqlite';

export type SearchScope = 'all' | 'conversations' | 'messages' | 'blackboard';
export type SearchHitKind = 'conversation' | 'message' | 'blackboard' | 'affair';

export interface SearchHit {
  readonly kind: SearchHitKind;
  readonly id: string;
  readonly conversationId: string;
  readonly title: string;
  readonly snippet: string;
  readonly updatedAt: string;
  readonly archived?: boolean;
  readonly routePath: string;
}

export interface SearchDaemonOptions {
  readonly query: string;
  readonly scope?: SearchScope;
  readonly limit?: number;
  readonly includeArchived?: boolean;
}

interface RawSearchRow {
  readonly kind: string;
  readonly entity_id: string;
  readonly conversation_id: string;
  readonly title: string;
  readonly body: string;
  readonly updated_at: string;
  readonly conv_title: string | null;
  readonly archived_at: string | null;
}

interface TriggerSpec {
  readonly name: string;
  readonly table: string;
  readonly keyPrefix: string;
  readonly kind: SearchHitKind;
  readonly convExpr: string;
  readonly titleExpr: string;
  readonly bodyExpr: string;
  readonly tsExpr: string;
  readonly insertWhen?: string;
}

const FTS_TABLE = 'daemon_search_fts';
const FTS_COLS = 'doc_key, kind, entity_id, conversation_id, title, body, updated_at';
const CJK_CHAR_RE = /[\u3040-\u30ff\u3400-\u9fff\uf900-\ufaff\uac00-\ud7af]/;
const EDGE_PUNCT_RE = /^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu;
const HAS_ALNUM_RE = /[\p{L}\p{N}]/u;
const WORD_RUN_RE = /[\p{L}\p{N}]+/gu;
const ftsSupportCache = new WeakMap<DatabaseSync, boolean>();

export function foldAccentAndCase(text: string): string {
  return text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
}

export function normalizeSearchTokens(query: string): string[] {
  const folded = foldAccentAndCase(query).trim();
  if (!folded) return [];
  const seen = new Set<string>();
  const tokens: string[] = [];
  for (const part of folded.split(/\s+/)) {
    const cleaned = part.replace(EDGE_PUNCT_RE, '');
    if (cleaned && HAS_ALNUM_RE.test(cleaned) && !seen.has(cleaned)) {
      seen.add(cleaned);
      tokens.push(cleaned);
    }
  }
  return tokens;
}

const asStr = (value: SQLOutputValue | undefined): string =>
  typeof value === 'string' ? value : String(value ?? '');

function getExistingTables(db: DatabaseSync): Set<string> {
  const rows = db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`).all() as Array<{ name?: string }>;
  return new Set(rows.map((r) => r.name).filter((n): n is string => Boolean(n)));
}

function getColumnSet(db: DatabaseSync, table: string): Set<string> {
  const rows = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name?: string }>;
  return new Set(rows.map((r) => r.name).filter((n): n is string => Boolean(n)));
}

function buildTriggerSpecs(bbCols: Set<string>): TriggerSpec[] {
  const bbTopic = bbCols.has('topic') ? `COALESCE(new.topic, '')` : `''`;
  const bbFact = bbCols.has('fact') ? `COALESCE(new.fact, '')` : `''`;
  const bbIntent = bbCols.has('inferred_intent') ? `COALESCE(new.inferred_intent, '')` : `''`;
  return [
    { name: 'conv', table: 'conversations', keyPrefix: 'conv:', kind: 'conversation', convExpr: 'new.id', titleExpr: 'new.title', bodyExpr: 'new.cwd', tsExpr: 'new.updated_at', insertWhen: 'new.trashed_at IS NULL' },
    { name: 'msg', table: 'messages', keyPrefix: 'msg:', kind: 'message', convExpr: 'new.conversation_id', titleExpr: `''`, bodyExpr: 'new.content', tsExpr: 'new.created_at' },
    { name: 'bb', table: 'group_blackboard_entries', keyPrefix: 'bb:', kind: 'blackboard', convExpr: 'new.conversation_id', titleExpr: bbTopic, bodyExpr: `trim(new.summary || ' ' || ${bbFact} || ' ' || ${bbIntent})`, tsExpr: 'new.created_at' },
    { name: 'affair', table: 'group_blackboard_affairs', keyPrefix: 'affair:', kind: 'affair', convExpr: 'new.conversation_id', titleExpr: `new.affair_key || ' ' || new.title`, bodyExpr: `trim(new.title || ' ' || COALESCE(new.outcome, '') || ' ' || COALESCE(new.stage, ''))`, tsExpr: 'new.updated_at' },
  ];
}

function installTriggersForSpec(db: DatabaseSync, s: TriggerSpec): void {
  const vals = `'${s.keyPrefix}' || new.id, '${s.kind}', new.id, ${s.convExpr}, ${s.titleExpr}, ${s.bodyExpr}, ${s.tsExpr}`;
  const whenClause = s.insertWhen ? `WHEN ${s.insertWhen}` : '';
  const whereClause = s.insertWhen ? `WHERE ${s.insertWhen}` : '';
  db.exec(`
    CREATE TRIGGER IF NOT EXISTS trg_daemon_fts_${s.name}_ai AFTER INSERT ON ${s.table} ${whenClause} BEGIN
      INSERT INTO ${FTS_TABLE}(${FTS_COLS}) VALUES (${vals});
    END;
    CREATE TRIGGER IF NOT EXISTS trg_daemon_fts_${s.name}_au AFTER UPDATE ON ${s.table} BEGIN
      DELETE FROM ${FTS_TABLE} WHERE doc_key = '${s.keyPrefix}' || old.id;
      INSERT INTO ${FTS_TABLE}(${FTS_COLS}) SELECT ${vals} ${whereClause};
    END;
    CREATE TRIGGER IF NOT EXISTS trg_daemon_fts_${s.name}_ad AFTER DELETE ON ${s.table} BEGIN
      DELETE FROM ${FTS_TABLE} WHERE doc_key = '${s.keyPrefix}' || old.id;
    END;
  `);
}

function backfillTable(db: DatabaseSync, s: TriggerSpec): void {
  const expr = (raw: string) => raw.replace(/\bnew\./g, '');
  const where = s.insertWhen ? ` WHERE ${expr(s.insertWhen)}` : '';
  db.exec(
    `INSERT INTO ${FTS_TABLE}(${FTS_COLS}) SELECT '${s.keyPrefix}' || id, '${s.kind}', id, ${expr(s.convExpr)}, ${expr(s.titleExpr)}, ${expr(s.bodyExpr)}, ${expr(s.tsExpr)} FROM ${s.table}${where};`,
  );
}

function ensureFtsIndex(db: DatabaseSync): boolean {
  const cached = ftsSupportCache.get(db);
  if (cached !== undefined) return cached;
  try {
    const tables = getExistingTables(db);
    const existed = tables.has(FTS_TABLE);
    db.exec(`CREATE VIRTUAL TABLE IF NOT EXISTS ${FTS_TABLE} USING fts5(doc_key UNINDEXED, kind UNINDEXED, entity_id UNINDEXED, conversation_id UNINDEXED, title, body, updated_at UNINDEXED, tokenize='unicode61 remove_diacritics 2');`);
    const bbCols = tables.has('group_blackboard_entries') ? getColumnSet(db, 'group_blackboard_entries') : new Set<string>();
    for (const spec of buildTriggerSpecs(bbCols)) {
      if (!tables.has(spec.table)) continue;
      if (!existed) backfillTable(db, spec);
      installTriggersForSpec(db, spec);
    }
    ftsSupportCache.set(db, true);
    return true;
  } catch {
    ftsSupportCache.set(db, false);
    return false;
  }
}

function resolveKindList(scope: SearchScope): string[] {
  if (scope === 'conversations') return ['conversation'];
  if (scope === 'messages') return ['message'];
  if (scope === 'blackboard') return ['blackboard', 'affair'];
  return ['conversation', 'message', 'blackboard', 'affair'];
}

function buildFtsMatchExpr(tokens: readonly string[]): string | null {
  const clauses: string[] = [];
  for (const token of tokens) {
    const parts = token.match(WORD_RUN_RE);
    if (!parts || parts.length === 0) return null;
    for (const part of parts) clauses.push(`"${part.replaceAll('"', '""')}"*`);
  }
  return clauses.length > 0 ? clauses.join(' AND ') : null;
}

function buildSnippet(title: string, body: string, tokens: readonly string[]): string {
  const source = (body.trim() || title.trim()).replace(/\s+/g, ' ');
  if (source.length <= 160) return source;
  const folded = foldAccentAndCase(source);
  let matchIdx = -1;
  for (const tok of tokens) {
    const idx = folded.indexOf(tok);
    if (idx >= 0 && (matchIdx < 0 || idx < matchIdx)) matchIdx = idx;
  }
  const start = matchIdx > 40 ? Math.max(0, matchIdx - 32) : 0;
  const slice = source.slice(start, start + 150).trim();
  return `${start > 0 ? '…' : ''}${slice}${start + 150 < source.length ? '…' : ''}`;
}

function toSearchHit(row: RawSearchRow, tokens: readonly string[]): SearchHit {
  const kind = (row.kind as SearchHitKind) || 'message';
  const convTitle = row.conv_title?.trim() ?? '';
  const title = kind === 'conversation' ? (row.title || convTitle || 'Untitled')
    : kind === 'message' ? (convTitle || 'Conversation message')
      : (row.title || convTitle || 'Blackboard');
  return {
    kind, id: row.entity_id, conversationId: row.conversation_id, title,
    snippet: buildSnippet(row.title, row.body, tokens), updatedAt: row.updated_at,
    ...(row.archived_at ? { archived: true } : {}), routePath: `/chat/${encodeURIComponent(row.conversation_id)}`,
  };
}

export interface SearchRankableRow {
  readonly kind: string;
  readonly title: string;
  readonly updated_at: string;
  readonly conv_title?: string | null;
}

const KIND_SCORE_BONUS: Record<SearchHitKind, number> = {
  conversation: 40,
  affair: 25,
  blackboard: 15,
  message: 0,
};

const normalizeFoldedTitle = (text: string | null | undefined): string =>
  text ? foldAccentAndCase(text).trim().replace(/\s+/g, ' ') : '';

function resolveHitKind(kind: string): SearchHitKind {
  if (kind === 'conversation' || kind === 'affair' || kind === 'blackboard') return kind;
  return 'message';
}

export function scoreTitleFirstMatch(
  title: string,
  convTitle: string | null | undefined,
  kind: SearchHitKind,
  tokens: readonly string[],
): number {
  const foldedTokens = tokens.map((t) => foldAccentAndCase(t).trim()).filter(Boolean);
  if (foldedTokens.length === 0) return 0;
  const foldedTitle = normalizeFoldedTitle(title);
  const foldedConv = normalizeFoldedTitle(convTitle);
  const joinedQuery = foldedTokens.join(' ');
  let score = KIND_SCORE_BONUS[kind] ?? 0;
  if (foldedTitle.length > 0) {
    if (foldedTitle === joinedQuery) score += 1000;
    if (foldedTitle.startsWith(joinedQuery) || foldedTitle.startsWith(foldedTokens[0])) score += 500;
    for (const token of foldedTokens) {
      if (foldedTitle.includes(token)) score += 80;
    }
  }
  const allInTitle = foldedTitle.length > 0 && foldedTokens.every((t) => foldedTitle.includes(t));
  const allInConv = foldedConv.length > 0 && foldedTokens.every((t) => foldedConv.includes(t));
  if (allInTitle || allInConv) score += 250;
  return score;
}

export function rankSearchRows<T extends SearchRankableRow>(
  rows: readonly T[],
  tokens: readonly string[],
  limit: number,
): T[] {
  const safeLimit = Math.max(0, Math.trunc(limit));
  if (safeLimit === 0 || rows.length === 0) return [];
  const scored = rows.map((row, idx) => ({
    row,
    idx,
    score: scoreTitleFirstMatch(row.title, row.conv_title, resolveHitKind(row.kind), tokens),
  }));
  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    const tsCmp = asStr(b.row.updated_at).localeCompare(asStr(a.row.updated_at));
    return tsCmp !== 0 ? tsCmp : a.idx - b.idx;
  });
  return scored.slice(0, safeLimit).map((entry) => entry.row);
}

const matchesAllTokens = (row: RawSearchRow, tokens: readonly string[]): boolean => {
  const hay = foldAccentAndCase(`${row.title} ${row.body}`);
  return tokens.every((tok) => hay.includes(tok));
};

const escapeLike = (value: string): string => value.replace(/[\\%_]/g, '\\$&');

function queryFtsDirect(db: DatabaseSync, matchExpr: string, kinds: readonly string[], includeArchived: boolean, candidateLimit: number): RawSearchRow[] {
  const placeholders = kinds.map(() => '?').join(', ');
  const sql = `
    SELECT f.kind, f.entity_id, f.conversation_id, f.title, f.body, f.updated_at, c.title AS conv_title, c.archived_at AS archived_at
    FROM ${FTS_TABLE} f LEFT JOIN conversations c ON f.conversation_id = c.id
    WHERE ${FTS_TABLE} MATCH ? AND f.kind IN (${placeholders}) AND (c.id IS NULL OR (c.trashed_at IS NULL AND (? = 1 OR c.archived_at IS NULL)))
    ORDER BY bm25(${FTS_TABLE}) ASC, f.updated_at DESC LIMIT ?`;
  return db.prepare(sql).all(matchExpr, ...kinds, includeArchived ? 1 : 0, candidateLimit) as unknown as RawSearchRow[];
}

function queryFtsLikeHybrid(db: DatabaseSync, tokens: readonly string[], kinds: readonly string[], includeArchived: boolean, candidateLimit: number): RawSearchRow[] {
  const placeholders = kinds.map(() => '?').join(', ');
  const cjkTokens = tokens.filter((t) => CJK_CHAR_RE.test(t));
  const likeSql = cjkTokens.map(() => `(f.title LIKE ? ESCAPE '\\' OR f.body LIKE ? ESCAPE '\\')`).join(' AND ');
  const likeParams = cjkTokens.flatMap((t) => { const p = `%${escapeLike(t)}%`; return [p, p]; });
  const sql = `
    SELECT f.kind, f.entity_id, f.conversation_id, f.title, f.body, f.updated_at, c.title AS conv_title, c.archived_at AS archived_at
    FROM ${FTS_TABLE} f LEFT JOIN conversations c ON f.conversation_id = c.id
    WHERE f.kind IN (${placeholders}) ${likeSql ? `AND ${likeSql}` : ''} AND (c.id IS NULL OR (c.trashed_at IS NULL AND (? = 1 OR c.archived_at IS NULL)))
    ORDER BY f.updated_at DESC LIMIT ?`;
  const rows = db.prepare(sql).all(...kinds, ...likeParams, includeArchived ? 1 : 0, Math.max(candidateLimit, 200)) as unknown as RawSearchRow[];
  return rows.filter((r) => matchesAllTokens(r, tokens));
}

function querySourceTableFallback(db: DatabaseSync, kinds: readonly string[], includeArchived: boolean, candidateLimit: number): RawSearchRow[] {
  const tables = getExistingTables(db);
  const archFlag = includeArchived ? 1 : 0;
  const rows: RawSearchRow[] = [];
  if (kinds.includes('conversation') && tables.has('conversations')) {
    rows.push(...(db.prepare(`SELECT 'conversation' AS kind, id AS entity_id, id AS conversation_id, title, cwd AS body, updated_at, title AS conv_title, archived_at FROM conversations WHERE trashed_at IS NULL AND (? = 1 OR archived_at IS NULL) ORDER BY updated_at DESC LIMIT ?`).all(archFlag, Math.max(candidateLimit, 300)) as unknown as RawSearchRow[]));
  }
  if (kinds.includes('message') && tables.has('messages')) {
    rows.push(...(db.prepare(`SELECT 'message' AS kind, m.id AS entity_id, m.conversation_id, '' AS title, m.content AS body, m.created_at AS updated_at, c.title AS conv_title, c.archived_at FROM messages m LEFT JOIN conversations c ON m.conversation_id = c.id WHERE (c.id IS NULL OR (c.trashed_at IS NULL AND (? = 1 OR c.archived_at IS NULL))) ORDER BY m.created_at DESC LIMIT ?`).all(archFlag, Math.max(candidateLimit, 500)) as unknown as RawSearchRow[]));
  }
  if (kinds.includes('blackboard') && tables.has('group_blackboard_entries')) {
    const cols = getColumnSet(db, 'group_blackboard_entries');
    const [topic, fact, intent] = [cols.has('topic') ? `COALESCE(b.topic, '')` : `''`, cols.has('fact') ? `COALESCE(b.fact, '')` : `''`, cols.has('inferred_intent') ? `COALESCE(b.inferred_intent, '')` : `''`];
    rows.push(...(db.prepare(`SELECT 'blackboard' AS kind, b.id AS entity_id, b.conversation_id, ${topic} AS title, trim(b.summary || ' ' || ${fact} || ' ' || ${intent}) AS body, b.created_at AS updated_at, c.title AS conv_title, c.archived_at FROM group_blackboard_entries b LEFT JOIN conversations c ON b.conversation_id = c.id WHERE (c.id IS NULL OR (c.trashed_at IS NULL AND (? = 1 OR c.archived_at IS NULL))) ORDER BY b.created_at DESC LIMIT ?`).all(archFlag, Math.max(candidateLimit, 300)) as unknown as RawSearchRow[]));
  }
  if (kinds.includes('affair') && tables.has('group_blackboard_affairs')) {
    rows.push(...(db.prepare(`SELECT 'affair' AS kind, a.id AS entity_id, a.conversation_id, a.affair_key || ' ' || a.title AS title, trim(a.title || ' ' || COALESCE(a.outcome, '') || ' ' || COALESCE(a.stage, '')) AS body, a.updated_at, c.title AS conv_title, c.archived_at FROM group_blackboard_affairs a LEFT JOIN conversations c ON a.conversation_id = c.id WHERE (c.id IS NULL OR (c.trashed_at IS NULL AND (? = 1 OR c.archived_at IS NULL))) ORDER BY a.updated_at DESC LIMIT ?`).all(archFlag, Math.max(candidateLimit, 300)) as unknown as RawSearchRow[]));
  }
  return rows;
}

export function searchDaemonDatabase(db: DatabaseSync, options: SearchDaemonOptions): SearchHit[] {
  const tokens = normalizeSearchTokens(options.query);
  if (tokens.length === 0) return [];
  const scope = options.scope ?? 'all';
  const limit = Math.min(100, Math.max(1, Math.trunc(options.limit ?? 20)));
  const candidateLimit = Math.max(limit * 5, 100);
  const includeArchived = Boolean(options.includeArchived);
  const kinds = resolveKindList(scope);
  const hasCjk = tokens.some((t) => CJK_CHAR_RE.test(t));
  const ftsReady = ensureFtsIndex(db);
  const matchExpr = ftsReady && !hasCjk ? buildFtsMatchExpr(tokens) : null;
  const candidates = matchExpr
    ? queryFtsDirect(db, matchExpr, kinds, includeArchived, candidateLimit)
    : ftsReady
      ? queryFtsLikeHybrid(db, tokens, kinds, includeArchived, candidateLimit)
      : querySourceTableFallback(db, kinds, includeArchived, candidateLimit).filter((r) => matchesAllTokens(r, tokens));
  return rankSearchRows(candidates, tokens, limit).map((row) => toSearchHit(row, tokens));
}
