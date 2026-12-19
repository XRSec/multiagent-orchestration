/**
 * Purpose: Scoped literal and CJK full-history message lookup for a single conversation or topic thread.
 * Context: Powers GET /api/conversations/:id/messages?q=... while preserving chat/topic isolation and scoped guest invite authorization.
 * Exports/Usage: Export ScopedMessageSearchMatch, ScopedMessageSearchResult, searchScopedMessagesInDb, searchScopedMessagesInList, and handleScopedMessagesSearch.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true), node:sqlite, ../contracts.ts.
 */
import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import type { ChatMessageRecord, DaemonServiceFacade } from '../contracts.ts';

export interface ScopedMessageSearchMatch {
  readonly messageId: string;
  readonly rowId: number;
  readonly streamSeq: number;
  readonly occurrenceCount: number;
}

export interface ScopedMessageSearchResult {
  readonly query: string;
  readonly conversationId: string;
  readonly threadId: string | null;
  readonly matches: readonly ScopedMessageSearchMatch[];
  readonly totalOccurrences: number;
}

interface SqlScopedMessageRow {
  readonly id: string;
  readonly row_id: number;
  readonly stream_seq: number;
  readonly sender_kind: string;
  readonly content: string;
  readonly sparse_meta_json: string | null;
}

interface FacadeWithStoreDb extends DaemonServiceFacade {
  readonly store?: { readonly db?: DatabaseSync };
}

function countLiteralOccurrences(haystackLower: string, needleLower: string): number {
  let count = 0;
  let pos = 0;
  while (pos <= haystackLower.length - needleLower.length) {
    const idx = haystackLower.indexOf(needleLower, pos);
    if (idx === -1) break;
    count += 1;
    pos = idx + needleLower.length;
  }
  return count;
}

function parseSparseMeta(raw: string | null): Record<string, unknown> | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function isHiddenSearchMessage(
  senderKind: string,
  content: string,
  meta: Record<string, unknown> | null,
): boolean {
  if (meta?.queuedPending === true) return true;
  if (meta?.kind === 'turn_error') return false;
  if (senderKind !== 'partner') return false;
  const trimmed = content.trim();
  if (trimmed === 'NO_REPLY') {
    const traj = meta?.trajectory as { readonly toolCalls?: unknown[] } | undefined;
    return !Array.isArray(traj?.toolCalls) || traj.toolCalls.length === 0;
  }
  return trimmed.length === 0;
}

export function searchScopedMessagesInDb(
  db: DatabaseSync,
  input: { readonly conversationId: string; readonly threadId?: string | null; readonly query: string },
): ScopedMessageSearchResult {
  const threadId = input.threadId ?? null;
  const query = input.query.trim();
  if (!query) {
    return { query: '', conversationId: input.conversationId, threadId, matches: [], totalOccurrences: 0 };
  }
  const needleLower = query.toLowerCase();
  const sql = `
    SELECT id, row_id, stream_seq, sender_kind, content,
           CASE
             WHEN (sender_kind = 'partner' AND (trim(content) = '' OR trim(content) = 'NO_REPLY'))
               OR instr(COALESCE(meta_json, ''), 'queuedPending') > 0
             THEN meta_json
             ELSE NULL
           END AS sparse_meta_json
    FROM messages
    WHERE conversation_id = ? AND ${threadId === null ? 'thread_id IS NULL' : 'thread_id = ?'}
    ORDER BY row_id ASC
  `;
  const args: SQLInputValue[] = threadId === null ? [input.conversationId] : [input.conversationId, threadId];
  const rows = db.prepare(sql).all(...args) as unknown as SqlScopedMessageRow[];
  return buildResultFromRows(input.conversationId, threadId, query, needleLower, rows);
}

function buildResultFromRows(
  conversationId: string,
  threadId: string | null,
  query: string,
  needleLower: string,
  rows: readonly SqlScopedMessageRow[],
): ScopedMessageSearchResult {
  const matches: ScopedMessageSearchMatch[] = [];
  let totalOccurrences = 0;
  for (const row of rows) {
    const content = typeof row.content === 'string' ? row.content : '';
    if (!content) continue;
    const meta = parseSparseMeta(row.sparse_meta_json);
    if (isHiddenSearchMessage(row.sender_kind, content, meta)) continue;
    const occurrenceCount = countLiteralOccurrences(content.toLowerCase(), needleLower);
    if (occurrenceCount > 0) {
      matches.push({
        messageId: row.id,
        rowId: Number(row.row_id),
        streamSeq: Number(row.stream_seq),
        occurrenceCount,
      });
      totalOccurrences += occurrenceCount;
    }
  }
  return { query, conversationId, threadId, matches, totalOccurrences };
}

export function searchScopedMessagesInList(
  messages: readonly ChatMessageRecord[],
  input: { readonly conversationId: string; readonly threadId?: string | null; readonly query: string },
): ScopedMessageSearchResult {
  const threadId = input.threadId ?? null;
  const query = input.query.trim();
  if (!query) {
    return { query: '', conversationId: input.conversationId, threadId, matches: [], totalOccurrences: 0 };
  }
  const needleLower = query.toLowerCase();
  const matches: ScopedMessageSearchMatch[] = [];
  let totalOccurrences = 0;
  for (const msg of messages) {
    if (msg.conversationId !== input.conversationId || (msg.threadId ?? null) !== threadId) continue;
    const content = typeof msg.content === 'string' ? msg.content : '';
    if (!content || isHiddenSearchMessage(msg.senderKind, content, msg.meta ?? null)) continue;
    const occurrenceCount = countLiteralOccurrences(content.toLowerCase(), needleLower);
    if (occurrenceCount > 0) {
      matches.push({ messageId: msg.id, rowId: msg.rowId, streamSeq: msg.streamSeq, occurrenceCount });
      totalOccurrences += occurrenceCount;
    }
  }
  return { query, conversationId: input.conversationId, threadId, matches, totalOccurrences };
}

export function handleScopedMessagesSearch(
  facade: DaemonServiceFacade,
  conversationId: string,
  threadId: string | null,
  rawQuery: string,
): ScopedMessageSearchResult {
  const db = (facade as FacadeWithStoreDb).store?.db;
  if (db) return searchScopedMessagesInDb(db, { conversationId, threadId, query: rawQuery });
  const list = facade.listMessages({ conversationId, threadId });
  return searchScopedMessagesInList(list, { conversationId, threadId, query: rawQuery });
}
