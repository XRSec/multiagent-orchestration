/** Purpose: Centralize thread identity, shared-background reads and independent lease cursors.
 * Context: Keep the legacy main partner key and conversation-wide entry sequence intact.
 * Usage: Bind normalized scope parameters before ordering, pagination and aggregation. */
import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import { asNumber, asString, type SqlRow } from '../db/schema.ts';
import type { PartnerGroupCursorRecord } from './types.ts';

export const VISIBLE_ENTRIES = '(thread_id IS NULL OR thread_id = ?)';
export const normalizeThreadId = (value?: string | null) => value?.trim() || null;
export function threadScopeKey(conversationId: string, threadId?: string | null) {
  const id = normalizeThreadId(threadId);
  return id ? `topic_${Buffer.from(JSON.stringify([conversationId, id])).toString('base64url')}` : conversationId;
}

export function matchesCompanionScopeKey(key: string, conversationId: string): boolean {
  if (key === conversationId || key.startsWith(`${conversationId}::`)) return true;
  if (!key.startsWith('topic_')) return false;
  try {
    const decoded = JSON.parse(Buffer.from(key.slice('topic_'.length), 'base64url').toString('utf8')) as unknown;
    return Array.isArray(decoded) && decoded[0] === conversationId;
  } catch {
    return false;
  }
}

export function addEntryScope(clauses: string[], args: SQLInputValue[], scope?: { threadId?: string | null; ownOnly?: boolean }) {
  const threadId = normalizeThreadId(scope?.threadId);
  if (!threadId) { clauses.push('thread_id IS NULL'); return; }
  clauses.push(scope?.ownOnly ? 'thread_id = ?' : VISIBLE_ENTRIES);
  args.push(threadId);
}

// The original primary key is (conversation_id, partner_id). Prefix only topic rows.
function cursorPrefix(threadId?: string | null) {
  const id = normalizeThreadId(threadId);
  return id ? `@thread:${JSON.stringify(id)}:` : '';
}

const GROUP_EPOCH_SENTINEL_PARTNER_ID = '__group_epoch__';
const pickNum = (a: number | undefined, b: number | undefined, fallback: number): number => a ?? b ?? fallback;

function mapCursorRow(row: SqlRow): PartnerGroupCursorRecord {
  return {
    conversationId: asString(row.conversation_id), partnerId: asString(row.partner_id).slice(cursorPrefix(asString(row.thread_id)).length),
    lastSeenEntrySeq: asNumber(row.last_seen_entry_seq), leaseEpoch: asNumber(row.lease_epoch),
    lastTurnAtMs: asNumber(row.last_turn_at_ms), estimatedTokens: asNumber(row.estimated_tokens),
  };
}

export abstract class ScopedCursorStore {
  abstract readonly db: DatabaseSync;
  abstract projectBlackboardJson(conversationId: string): string | undefined;

  getCursor(conversationId: string, partnerId: string, threadId?: string | null): PartnerGroupCursorRecord | undefined {
    const row = this.db
      .prepare('SELECT * FROM partner_group_cursors WHERE conversation_id = ? AND thread_id IS ? AND partner_id = ?')
      .get(conversationId, normalizeThreadId(threadId), cursorPrefix(threadId) + partnerId) as SqlRow | undefined;
    return row ? mapCursorRow(row) : undefined;
  }

  listCursors(conversationId: string, threadId?: string | null): PartnerGroupCursorRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM partner_group_cursors WHERE conversation_id = ? AND thread_id IS ? AND partner_id != ? ORDER BY partner_id ASC')
      .all(conversationId, normalizeThreadId(threadId), cursorPrefix(threadId) + GROUP_EPOCH_SENTINEL_PARTNER_ID) as SqlRow[];
    return rows.map(mapCursorRow);
  }

  getGroupLeaseEpoch(conversationId: string, threadId?: string | null): number {
    const row = this.db
      .prepare('SELECT COALESCE(MAX(lease_epoch), 0) AS epoch FROM partner_group_cursors WHERE conversation_id = ? AND thread_id IS ?')
      .get(conversationId, normalizeThreadId(threadId)) as { epoch?: number } | undefined;
    return row?.epoch ?? 0;
  }

  upsertCursor(input: {
    conversationId: string; threadId?: string | null; partnerId: string; lastSeenEntrySeq?: number;
    leaseEpoch?: number; lastTurnAtMs?: number; estimatedTokens?: number;
  }): PartnerGroupCursorRecord {
    const existing = this.getCursor(input.conversationId, input.partnerId, input.threadId);
    const next: PartnerGroupCursorRecord = {
      conversationId: input.conversationId,
      partnerId: input.partnerId,
      lastSeenEntrySeq: pickNum(input.lastSeenEntrySeq, existing?.lastSeenEntrySeq, 0),
      leaseEpoch: pickNum(input.leaseEpoch, existing?.leaseEpoch, this.getGroupLeaseEpoch(input.conversationId, input.threadId)),
      lastTurnAtMs: pickNum(input.lastTurnAtMs, existing?.lastTurnAtMs, Date.now()),
      estimatedTokens: pickNum(input.estimatedTokens, existing?.estimatedTokens, 0),
    };
    this.db
      .prepare(
        `INSERT INTO partner_group_cursors (conversation_id, thread_id, partner_id, last_seen_entry_seq, lease_epoch, last_turn_at_ms, estimated_tokens)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(conversation_id, partner_id) DO UPDATE SET
           last_seen_entry_seq = excluded.last_seen_entry_seq, lease_epoch = excluded.lease_epoch,
           last_turn_at_ms = excluded.last_turn_at_ms, estimated_tokens = excluded.estimated_tokens`,
      )
      .run(next.conversationId, normalizeThreadId(input.threadId), cursorPrefix(input.threadId) + next.partnerId, next.lastSeenEntrySeq, next.leaseEpoch, next.lastTurnAtMs, next.estimatedTokens);
    this.projectBlackboardJson(input.conversationId);
    return next;
  }

  deleteCursor(conversationId: string, partnerId: string, threadId?: string | null): boolean {
    if (!partnerId || partnerId === GROUP_EPOCH_SENTINEL_PARTNER_ID) return false;
    const info = this.db
      .prepare('DELETE FROM partner_group_cursors WHERE conversation_id = ? AND thread_id IS ? AND partner_id = ?')
      .run(conversationId, normalizeThreadId(threadId), cursorPrefix(threadId) + partnerId);
    if (Number(info.changes ?? 0) === 0) return false;
    this.projectBlackboardJson(conversationId);
    return true;
  }

  pruneOrphanCursors(conversationId: string, activeMemberIds?: readonly string[], threadId?: string | null): string[] {
    let activeSet: Set<string>;
    if (activeMemberIds !== undefined) {
      activeSet = new Set(activeMemberIds);
    } else {
      try {
        const rows = this.db
          .prepare('SELECT partner_id FROM conversation_members WHERE conversation_id = ?')
          .all(conversationId) as Array<{ partner_id?: string }>;
        if (rows.length === 0) return [];
        activeSet = new Set(rows.map((r) => asString(r.partner_id)));
      } catch {
        return [];
      }
    }
    const pruned: string[] = [];
    for (const cursor of this.listCursors(conversationId, threadId)) {
      if (!activeSet.has(cursor.partnerId) && this.deleteCursor(conversationId, cursor.partnerId, threadId)) {
        pruned.push(cursor.partnerId);
      }
    }
    return pruned;
  }

  incrementGroupLeaseEpoch(conversationId: string, threadId?: string | null): number {
    const nextEpoch = this.getGroupLeaseEpoch(conversationId, threadId) + 1;
    this.db
      .prepare(
        `INSERT INTO partner_group_cursors (conversation_id, thread_id, partner_id, last_seen_entry_seq, lease_epoch, last_turn_at_ms, estimated_tokens)
         VALUES (?, ?, ?, 0, ?, 0, 0)
         ON CONFLICT(conversation_id, partner_id) DO UPDATE SET lease_epoch = excluded.lease_epoch`,
      )
      .run(conversationId, normalizeThreadId(threadId), cursorPrefix(threadId) + GROUP_EPOCH_SENTINEL_PARTNER_ID, nextEpoch);
    this.projectBlackboardJson(conversationId);
    return nextEpoch;
  }
}