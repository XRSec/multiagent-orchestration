/**
 * Purpose: Atomic SQLite helpers for marking, re-anchoring, updating, and deleting pending queued messages.
 * Context: Ensures queued user messages acquire fresh monotonic row_id, stream_seq, and created_at on actual session entry.
 * Exports/Usage: Export markMessageQueuedPending, reanchorMessageToLatest, repositionMessageAfterRow, appendOrderedChatMessage, updatePendingQueuedMessageContent, and deletePendingQueuedMessage.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), node:sqlite, ../contracts.ts, ./schema.ts, and ./sqlite-store.ts.
 */
import type { DatabaseSync } from 'node:sqlite';
import type { ChatMessageRecord, DaemonStreamEnvelope, SenderKind } from '../contracts.ts';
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
  nextMeta: Record<string, unknown> | undefined,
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
      existing.clientMsgId ?? null, existing.turnId ?? null, nextMeta ? JSON.stringify(nextMeta) : null, deliveredAt,
    );
  return Number(res.lastInsertRowid);
}

export function repositionMessageAfterRow(
  db: DatabaseSync,
  input: {
    readonly messageId: string;
    readonly conversationId: string;
    readonly threadId: string | null;
    readonly afterRowId: number;
    readonly nextStreamSeq: number;
  },
): ChatMessageRecord | null {
  const existing = readMessageRow(db, input.messageId);
  if (!existing) return null;
  if (existing.conversationId !== input.conversationId || existing.threadId !== input.threadId) return null;
  if (existing.rowId >= input.afterRowId) return null;
  const threadClause = input.threadId === null ? 'thread_id IS NULL' : 'thread_id = ?';
  const args = input.threadId === null
    ? [input.conversationId, existing.rowId, input.afterRowId]
    : [input.conversationId, input.threadId, existing.rowId, input.afterRowId];
  const intervening = db
    .prepare(
      `SELECT 1 FROM messages WHERE conversation_id = ? AND ${threadClause} AND row_id > ? AND row_id < ? LIMIT 1`,
    )
    .get(...args);
  if (intervening) return null;
  const newRowId = insertReanchoredMessageRow(
    db, existing, input.nextStreamSeq, existing.content, existing.meta, existing.createdAt,
  );
  relinkTurnSnapshotRowId(db, existing.id, newRowId);
  return { ...existing, rowId: newRowId, streamSeq: input.nextStreamSeq };
}

export interface AppendOrderedChatMessageInput {
  readonly conversationId: string;
  readonly threadId?: string | null;
  readonly senderKind: SenderKind;
  readonly senderId: string;
  readonly content: string;
  readonly mentions?: string[];
  readonly clientMsgId?: string;
  readonly turnId?: string;
  readonly meta?: Record<string, unknown>;
  readonly deferBroadcast?: boolean;
  readonly beforeMessageId?: string;
}

export function appendOrderedChatMessage(
  store: DaemonSqliteStore,
  input: AppendOrderedChatMessageInput,
): { appended: { message: ChatMessageRecord; deduplicated: boolean }; envelopes: DaemonStreamEnvelope[] } {
  return store.withTransaction(() => {
    const baseStreamSeq = store.getLatestStreamSeq() + 1;
    const appended = store.appendMessage({ ...input, streamSeq: baseStreamSeq });
    if (appended.deduplicated) return { appended, envelopes: [] };
    const repositioned = input.beforeMessageId
      ? repositionMessageAfterRow(store.db, {
          messageId: input.beforeMessageId,
          conversationId: appended.message.conversationId,
          threadId: appended.message.threadId,
          afterRowId: appended.message.rowId,
          nextStreamSeq: baseStreamSeq + 1,
        })
      : null;
    if (input.deferBroadcast) return { appended, envelopes: [] };
    const envelopes: DaemonStreamEnvelope[] = [];
    // Broadcast repositioned trigger message before the notice so live clients advance its rowId first without a visual jump.
    if (repositioned) {
      envelopes.push(store.appendStreamEvent({
        conversationId: repositioned.conversationId,
        threadId: repositioned.threadId,
        timestamp: repositioned.createdAt,
        payload: { type: 'message_created', message: repositioned },
      }));
    }
    envelopes.push(store.appendStreamEvent({
      conversationId: appended.message.conversationId,
      threadId: appended.message.threadId,
      timestamp: appended.message.createdAt,
      payload: { type: 'message_created', message: appended.message },
    }));
    return { appended, envelopes };
  });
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
