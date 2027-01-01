/**
 * Purpose: SQLite write-through persistence store for pending partner queue items (`pending_queue_items`).
 * Context: Shares the daemon DatabaseSync connection without modifying core schema.ts or sqlite-store.ts.
 * Exports/Usage: Export PendingQueueStore, PendingQueueItemRecord, PendingQueueItemState, and toQueuedPartnerMessage.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly) with built-in node:sqlite (DatabaseSync).
 */
import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import type { ImageAttachment, MessageDeliveryMode, QueuedPartnerMessage } from '@multiagent/agent-bridge/contracts';
import {
  ensurePendingQueueSchema,
  inferLegacyQueueVisibility,
  type PendingQueueVisibility,
} from './pending-queue-migration.ts';

export type { PendingQueueVisibility };
export type PendingQueueItemState = 'queued' | 'dispatching';

export interface PendingQueueItemMeta {
  readonly visibility?: PendingQueueVisibility;
  readonly displayText?: string;
}

export interface PendingQueueItemRecord {
  readonly messageId: string;
  readonly scopeKey: string;
  readonly position: number;
  readonly senderId: string;
  readonly text: string;
  readonly attachments?: readonly ImageAttachment[];
  readonly deliveryMode: MessageDeliveryMode;
  readonly state: PendingQueueItemState;
  readonly visibility: PendingQueueVisibility;
  readonly displayText?: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

type SqlRow = Record<string, unknown>;

const UPSERT_QUEUE_ITEM_SQL = `
INSERT INTO pending_queue_items (
  scope_key, message_id, position, sender_id, text,
  attachments_json, delivery_mode, state, visibility, display_text, created_at, updated_at
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT(scope_key, message_id) DO UPDATE SET
  position = excluded.position,
  sender_id = excluded.sender_id,
  text = excluded.text,
  attachments_json = excluded.attachments_json,
  delivery_mode = excluded.delivery_mode,
  state = excluded.state,
  visibility = excluded.visibility,
  display_text = COALESCE(excluded.display_text, pending_queue_items.display_text),
  updated_at = excluded.updated_at
`;

function withImmediateTx<T>(db: DatabaseSync, fn: () => T): T {
  if (db.isTransaction) return fn();
  db.exec('BEGIN IMMEDIATE;');
  try {
    const res = fn();
    db.exec('COMMIT;');
    return res;
  } catch (err) {
    if (db.isTransaction) db.exec('ROLLBACK;');
    throw err;
  }
}

function parseAttachments(raw: unknown): ImageAttachment[] | undefined {
  if (typeof raw !== 'string' || raw.length === 0) return undefined;
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) && parsed.length > 0 ? (parsed as ImageAttachment[]) : undefined;
  } catch {
    return undefined;
  }
}

function serializeAttachments(attachments?: readonly ImageAttachment[]): string | null {
  return attachments && attachments.length > 0 ? JSON.stringify(attachments) : null;
}

function mapQueueRow(row: SqlRow): PendingQueueItemRecord {
  const attachments = parseAttachments(row.attachments_json);
  const deliveryMode: MessageDeliveryMode = row.delivery_mode === 'steer' ? 'steer' : 'queue';
  const state: PendingQueueItemState = row.state === 'dispatching' ? 'dispatching' : 'queued';
  const senderId = String(row.sender_id);
  const text = String(row.text);
  const visibility: PendingQueueVisibility =
    row.visibility === 'internal' || row.visibility === 'user'
      ? row.visibility
      : inferLegacyQueueVisibility(senderId, text);
  const displayText = typeof row.display_text === 'string' ? row.display_text : undefined;
  return {
    messageId: String(row.message_id),
    scopeKey: String(row.scope_key),
    position: typeof row.position === 'number' && Number.isFinite(row.position) ? row.position : 0,
    senderId,
    text,
    ...(attachments ? { attachments } : {}),
    deliveryMode,
    state,
    visibility,
    ...(displayText !== undefined ? { displayText } : {}),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

export function toQueuedPartnerMessage(rec: PendingQueueItemRecord): QueuedPartnerMessage {
  return {
    messageId: rec.messageId,
    senderId: rec.senderId,
    recipientId: rec.scopeKey,
    text: rec.text,
    ...(rec.attachments && rec.attachments.length > 0 ? { attachments: rec.attachments } : {}),
    deliveryMode: rec.deliveryMode,
    createdAt: rec.createdAt,
    updatedAt: rec.updatedAt,
  };
}

function buildUpsertParams(
  scopeKey: string,
  position: number,
  item: QueuedPartnerMessage,
  state: PendingQueueItemState,
  updatedAt: string,
  meta?: PendingQueueItemMeta,
): SQLInputValue[] {
  const visibility: PendingQueueVisibility = meta?.visibility ?? inferLegacyQueueVisibility(item.senderId, item.text);
  const displayText = meta?.displayText ?? null;
  return [
    scopeKey,
    item.messageId,
    position,
    item.senderId,
    item.text,
    serializeAttachments(item.attachments),
    item.deliveryMode,
    state,
    visibility,
    displayText,
    item.createdAt,
    updatedAt,
  ];
}

export class PendingQueueStore {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
    ensurePendingQueueSchema(this.db);
  }

  replaceScopeQueue(
    scopeKey: string,
    items: readonly QueuedPartnerMessage[],
    resolveMeta?: (item: QueuedPartnerMessage) => PendingQueueItemMeta | undefined,
  ): void {
    withImmediateTx(this.db, () => {
      this.db.prepare("DELETE FROM pending_queue_items WHERE scope_key = ? AND state = 'queued'").run(scopeKey);
      const stmt = this.db.prepare(UPSERT_QUEUE_ITEM_SQL);
      for (let position = 0; position < items.length; position += 1) {
        const item = items[position];
        const params = buildUpsertParams(scopeKey, position, item, 'queued', item.updatedAt, resolveMeta?.(item));
        stmt.run(...params);
      }
    });
  }

  markDispatching(scopeKey: string, item: QueuedPartnerMessage, meta?: PendingQueueItemMeta): void {
    const now = new Date().toISOString();
    const params = buildUpsertParams(scopeKey, -1, item, 'dispatching', now, meta);
    this.db.prepare(UPSERT_QUEUE_ITEM_SQL).run(...params);
  }

  deleteScopeMessage(scopeKey: string, messageId: string): void {
    this.db.prepare('DELETE FROM pending_queue_items WHERE scope_key = ? AND message_id = ?').run(scopeKey, messageId);
  }

  clearScope(scopeKey: string): void {
    this.db.prepare('DELETE FROM pending_queue_items WHERE scope_key = ?').run(scopeKey);
  }

  clearConversation(conversationId: string): string[] {
    const prefix = `${conversationId}::`;
    const rows = this.db
      .prepare('SELECT DISTINCT scope_key FROM pending_queue_items WHERE substr(scope_key, 1, ?) = ?')
      .all(prefix.length, prefix) as Array<{ scope_key?: string }>;
    this.db.prepare('DELETE FROM pending_queue_items WHERE substr(scope_key, 1, ?) = ?').run(prefix.length, prefix);
    return rows.map((r) => String(r.scope_key ?? '')).filter(Boolean);
  }

  listAll(): PendingQueueItemRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM pending_queue_items ORDER BY scope_key ASC, position ASC, created_at ASC')
      .all() as SqlRow[];
    return rows.map(mapQueueRow);
  }

  listScope(scopeKey: string): PendingQueueItemRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM pending_queue_items WHERE scope_key = ? ORDER BY position ASC, created_at ASC')
      .all(scopeKey) as SqlRow[];
    return rows.map(mapQueueRow);
  }

  listMessageScopes(messageId: string): PendingQueueItemRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM pending_queue_items WHERE message_id = ? ORDER BY scope_key ASC, position ASC')
      .all(messageId) as SqlRow[];
    return rows.map(mapQueueRow);
  }
}
