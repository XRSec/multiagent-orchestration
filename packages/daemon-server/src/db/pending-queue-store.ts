/**
 * Purpose: SQLite write-through persistence store for pending partner queue items (`pending_queue_items`).
 * Context: Shares the daemon DatabaseSync connection without modifying core schema.ts or sqlite-store.ts.
 * Exports/Usage: Export PendingQueueStore, PendingQueueItemRecord, PendingQueueItemState, and toQueuedPartnerMessage.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly) with built-in node:sqlite (DatabaseSync).
 */
import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import type { ImageAttachment, MessageDeliveryMode, QueuedPartnerMessage } from '@multiagent/agent-bridge/contracts';

export type PendingQueueItemState = 'queued' | 'dispatching';

export interface PendingQueueItemRecord {
  readonly messageId: string;
  readonly scopeKey: string;
  readonly position: number;
  readonly senderId: string;
  readonly text: string;
  readonly attachments?: readonly ImageAttachment[];
  readonly deliveryMode: MessageDeliveryMode;
  readonly state: PendingQueueItemState;
  readonly createdAt: string;
  readonly updatedAt: string;
}

type SqlRow = Record<string, unknown>;

const PENDING_QUEUE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS pending_queue_items (
  message_id TEXT PRIMARY KEY,
  scope_key TEXT NOT NULL,
  position INTEGER NOT NULL,
  sender_id TEXT NOT NULL,
  text TEXT NOT NULL,
  attachments_json TEXT,
  delivery_mode TEXT NOT NULL DEFAULT 'queue',
  state TEXT NOT NULL DEFAULT 'queued',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_pending_queue_scope_pos
  ON pending_queue_items(scope_key, position ASC);
`;

const UPSERT_QUEUE_ITEM_SQL = `
INSERT INTO pending_queue_items (
  message_id, scope_key, position, sender_id, text,
  attachments_json, delivery_mode, state, created_at, updated_at
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT(message_id) DO UPDATE SET
  scope_key = excluded.scope_key,
  position = excluded.position,
  sender_id = excluded.sender_id,
  text = excluded.text,
  attachments_json = excluded.attachments_json,
  delivery_mode = excluded.delivery_mode,
  state = excluded.state,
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
  return {
    messageId: String(row.message_id),
    scopeKey: String(row.scope_key),
    position: typeof row.position === 'number' && Number.isFinite(row.position) ? row.position : 0,
    senderId: String(row.sender_id),
    text: String(row.text),
    ...(attachments ? { attachments } : {}),
    deliveryMode,
    state,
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

export class PendingQueueStore {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
    this.db.exec(PENDING_QUEUE_SCHEMA_SQL);
  }

  replaceScopeQueue(scopeKey: string, items: readonly QueuedPartnerMessage[]): void {
    withImmediateTx(this.db, () => {
      this.db.prepare("DELETE FROM pending_queue_items WHERE scope_key = ? AND state = 'queued'").run(scopeKey);
      const stmt = this.db.prepare(UPSERT_QUEUE_ITEM_SQL);
      for (let position = 0; position < items.length; position += 1) {
        const item = items[position];
        const params: SQLInputValue[] = [
          item.messageId,
          scopeKey,
          position,
          item.senderId,
          item.text,
          serializeAttachments(item.attachments),
          item.deliveryMode,
          'queued',
          item.createdAt,
          item.updatedAt,
        ];
        stmt.run(...params);
      }
    });
  }

  markDispatching(scopeKey: string, item: QueuedPartnerMessage): void {
    const now = new Date().toISOString();
    const params: SQLInputValue[] = [
      item.messageId,
      scopeKey,
      -1,
      item.senderId,
      item.text,
      serializeAttachments(item.attachments),
      item.deliveryMode,
      'dispatching',
      item.createdAt,
      now,
    ];
    this.db.prepare(UPSERT_QUEUE_ITEM_SQL).run(...params);
  }

  deleteMessage(messageId: string): void {
    this.db.prepare('DELETE FROM pending_queue_items WHERE message_id = ?').run(messageId);
  }

  clearScope(scopeKey: string): void {
    this.db.prepare('DELETE FROM pending_queue_items WHERE scope_key = ?').run(scopeKey);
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
}
