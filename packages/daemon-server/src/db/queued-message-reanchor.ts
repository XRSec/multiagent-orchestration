/**
 * Purpose: Atomic SQLite helpers for marking, re-anchoring, updating, and deleting pending queued messages.
 * Context: Ensures queued user messages acquire fresh monotonic row_id, stream_seq, and created_at on actual session entry.
 * Exports/Usage: Export markMessageQueuedPending, reanchorMessageToLatest, updatePendingQueuedMessageContent, and deletePendingQueuedMessage.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), node:sqlite, ../contracts.ts, ./schema.ts, and ./sqlite-store.ts.
 */
import type { DatabaseSync } from 'node:sqlite';
import type { ChatMessageRecord } from '../contracts.ts';
import { mapMessageRow, type SqlRow } from './schema.ts';
import type { DaemonSqliteStore } from './sqlite-store.ts';

export interface ReanchorMessageInput {
  readonly messageId: string;
  readonly deliveredAt?: string;
  readonly updatedContent?: string;
}

function readMessageRow(db: DatabaseSync, messageId: string): ChatMessageRecord | undefined {
  const row = db.prepare('SELECT * FROM messages WHERE id = ?').get(messageId) as SqlRow | undefined;
  return row ? mapMessageRow(row) : undefined;
}

function isAlreadyDelivered(msg: ChatMessageRecord): boolean {
  return Boolean(msg.meta?.deliveredAt && msg.meta?.queuedPending !== true);
}

function buildReanchoredMeta(
  existingMeta: Record<string, unknown> | undefined,
  originalCreatedAt: string,
  deliveredAt: string,
): Record<string, unknown> {
  const nextMeta: Record<string, unknown> = { ...(existingMeta ?? {}) };
  delete nextMeta.queuedPending;
  if (typeof nextMeta.queuedAt !== 'string' || !nextMeta.queuedAt) {
    nextMeta.queuedAt = originalCreatedAt;
  }
  nextMeta.deliveredAt = deliveredAt;
  return nextMeta;
}

function relinkTurnSnapshotRowId(db: DatabaseSync, messageId: string, newRowId: number): void {
  try {
    db.prepare('UPDATE turn_file_snapshots SET message_row_id = ? WHERE user_message_id = ?').run(newRowId, messageId);
  } catch {
    // Minimal test databases may not initialize turn_file_snapshots.
  }
}

function touchScopeTimestamps(
  db: DatabaseSync,
  conversationId: string,
  threadId: string | null,
  deliveredAt: string,
): void {
  db.prepare('UPDATE conversations SET updated_at = ? WHERE id = ?').run(deliveredAt, conversationId);
  if (threadId !== null) {
    db.prepare('UPDATE threads SET updated_at = ? WHERE id = ?').run(deliveredAt, threadId);
  }
}

export function markMessageQueuedPending(
  store: DaemonSqliteStore,
  messageId: string,
  queuedAt?: string,
): ChatMessageRecord | null {
  return store.withTransaction(() => {
    const existing = readMessageRow(store.db, messageId);
    if (!existing || isAlreadyDelivered(existing)) return null;
    const resolvedQueuedAt =
      typeof existing.meta?.queuedAt === 'string' && existing.meta.queuedAt
        ? existing.meta.queuedAt
        : (queuedAt ?? existing.createdAt);
    const nextMeta: Record<string, unknown> = {
      ...(existing.meta ?? {}),
      queuedPending: true,
      queuedAt: resolvedQueuedAt,
    };
    store.db.prepare('UPDATE messages SET meta_json = ? WHERE id = ?').run(JSON.stringify(nextMeta), messageId);
    return { ...existing, meta: nextMeta };
  });
}

function insertReanchoredMessageRow(
  db: DatabaseSync,
  existing: ChatMessageRecord,
  nextStreamSeq: number,
  nextContent: string,
  nextMeta: Record<string, unknown>,
  deliveredAt: string,
): number {
  db.prepare('DELETE FROM messages WHERE id = ?').run(existing.id);
  const res = db
    .prepare(
      `INSERT INTO messages (id, stream_seq, conversation_id, thread_id, sender_kind, sender_id,
         content, mentions_json, client_msg_id, turn_id, meta_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      existing.id, nextStreamSeq, existing.conversationId, existing.threadId,
      existing.senderKind, existing.senderId, nextContent, JSON.stringify(existing.mentions),
      existing.clientMsgId ?? null, existing.turnId ?? null, JSON.stringify(nextMeta), deliveredAt,
    );
  return Number(res.lastInsertRowid);
}

export function reanchorMessageToLatest(
  db: DatabaseSync,
  store: DaemonSqliteStore,
  input: ReanchorMessageInput,
): ChatMessageRecord | null {
  return store.withTransaction(() => {
    const existing = readMessageRow(db, input.messageId);
    if (!existing || isAlreadyDelivered(existing)) return null;

    const deliveredAt = input.deliveredAt ?? new Date().toISOString();
    const nextStreamSeq = store.getLatestStreamSeq() + 1;
    const nextContent = input.updatedContent !== undefined ? input.updatedContent : existing.content;
    const nextMeta = buildReanchoredMeta(existing.meta, existing.createdAt, deliveredAt);
    const newRowId = insertReanchoredMessageRow(db, existing, nextStreamSeq, nextContent, nextMeta, deliveredAt);

    relinkTurnSnapshotRowId(db, existing.id, newRowId);
    touchScopeTimestamps(db, existing.conversationId, existing.threadId, deliveredAt);
    return {
      ...existing,
      rowId: newRowId,
      streamSeq: nextStreamSeq,
      content: nextContent,
      meta: nextMeta,
      createdAt: deliveredAt,
    };
  });
}

export function updatePendingQueuedMessageContent(
  db: DatabaseSync,
  messageId: string,
  newText: string,
): ChatMessageRecord | null {
  const existing = readMessageRow(db, messageId);
  if (!existing || existing.meta?.queuedPending !== true) return null;
  db.prepare('UPDATE messages SET content = ? WHERE id = ?').run(newText, messageId);
  return { ...existing, content: newText };
}

export function deletePendingQueuedMessage(db: DatabaseSync, messageId: string): ChatMessageRecord | null {
  const existing = readMessageRow(db, messageId);
  if (!existing || existing.meta?.queuedPending !== true) return null;
  db.prepare('DELETE FROM messages WHERE id = ?').run(messageId);
  try {
    db.prepare('DELETE FROM turn_file_snapshots WHERE user_message_id = ?').run(messageId);
  } catch {
    // Minimal test databases may not initialize turn_file_snapshots.
  }
  return existing;
}
