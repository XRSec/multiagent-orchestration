/**
 * Purpose: Atomic, idempotent SQLite schema bootstrap and legacy migration for `pending_queue_items`.
 * Context: Upgrades legacy `message_id` single-PK tables to `(scope_key, message_id)` while preserving rows and indexes.
 * Exports/Usage: Export PendingQueueVisibility, ensurePendingQueueSchema, and inferLegacyQueueVisibility.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly) with built-in node:sqlite (DatabaseSync).
 */
import type { DatabaseSync } from 'node:sqlite';

export type PendingQueueVisibility = 'user' | 'internal';

type SqlRow = Record<string, unknown>;

interface TableColInfo {
  readonly name: string;
  readonly pk: number;
}

const INTERNAL_ENVELOPE_PREFIXES = [
  '<peer_message',
  '<cross_domain_dispatch',
  '<managed_harness_completed',
  '<dispatch_job',
  '[Task Handoff ',
  '[Group Blackboard Catch-Up]',
  '[Group @mention from ',
] as const;

const PENDING_QUEUE_COLUMNS_DDL = `
  scope_key TEXT NOT NULL,
  message_id TEXT NOT NULL,
  position INTEGER NOT NULL,
  sender_id TEXT NOT NULL,
  text TEXT NOT NULL,
  attachments_json TEXT,
  delivery_mode TEXT NOT NULL DEFAULT 'queue',
  state TEXT NOT NULL DEFAULT 'queued',
  visibility TEXT NOT NULL DEFAULT 'user',
  display_text TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (scope_key, message_id)
`;

export const PENDING_QUEUE_INDEX_SQL = `
CREATE INDEX IF NOT EXISTS idx_pending_queue_scope_pos
  ON pending_queue_items(scope_key, position ASC);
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

export function inferLegacyQueueVisibility(senderId: string, text: string): PendingQueueVisibility {
  if (senderId !== 'user') return 'internal';
  const trimmed = text.trimStart();
  for (const prefix of INTERNAL_ENVELOPE_PREFIXES) {
    if (trimmed.startsWith(prefix)) return 'internal';
  }
  return 'user';
}

function tableExists(db: DatabaseSync, tableName: string): boolean {
  const row = db
    .prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(tableName) as { ok?: number } | undefined;
  return Boolean(row?.ok);
}

function readTableInfo(db: DatabaseSync, tableName: string): TableColInfo[] {
  const rows = db.prepare(`PRAGMA table_info(${tableName})`).all() as SqlRow[];
  return rows.map((r) => ({ name: String(r.name ?? ''), pk: Number(r.pk ?? 0) }));
}

function hasCompositeScopeMessagePk(cols: readonly TableColInfo[]): boolean {
  const pkCols = cols
    .filter((c) => c.pk > 0)
    .sort((a, b) => a.pk - b.pk)
    .map((c) => c.name);
  return pkCols.length === 2 && pkCols[0] === 'scope_key' && pkCols[1] === 'message_id';
}

function readPreservedIndexSqls(db: DatabaseSync): string[] {
  const rows = db
    .prepare("SELECT name, sql FROM sqlite_master WHERE type = 'index' AND tbl_name = 'pending_queue_items' AND sql IS NOT NULL")
    .all() as Array<{ name?: unknown; sql?: unknown }>;
  return rows
    .filter((r) => typeof r.sql === 'string' && r.name !== 'idx_pending_queue_scope_pos')
    .map((r) => String(r.sql));
}

function parseMetaCallerKind(rawMeta: unknown): string | undefined {
  if (typeof rawMeta !== 'string' || rawMeta.length === 0) return undefined;
  try {
    const parsed = JSON.parse(rawMeta) as Record<string, unknown>;
    return typeof parsed.callerKind === 'string' ? parsed.callerKind : undefined;
  } catch {
    return undefined;
  }
}

function resolveMigratedRowMeta(
  row: SqlRow,
  hasMessagesTable: boolean,
  lookupMsg: ReturnType<DatabaseSync['prepare']> | undefined,
): { visibility: PendingQueueVisibility; displayText: string | null } {
  const existingVis = row.visibility === 'user' || row.visibility === 'internal' ? row.visibility : undefined;
  const existingDisplay = typeof row.display_text === 'string' ? row.display_text : null;
  if (hasMessagesTable && lookupMsg) {
    const msgRow = lookupMsg.get(String(row.message_id)) as SqlRow | undefined;
    if (msgRow) {
      const callerKind = parseMetaCallerKind(msgRow.meta_json);
      const isUserMsg = msgRow.sender_kind === 'user' && callerKind !== 'system' && callerKind !== 'routine';
      return {
        visibility: existingVis ?? (isUserMsg ? 'user' : 'internal'),
        displayText: existingDisplay ?? (isUserMsg && typeof msgRow.content === 'string' ? msgRow.content : null),
      };
    }
  }
  return {
    visibility: existingVis ?? inferLegacyQueueVisibility(String(row.sender_id), String(row.text)),
    displayText: existingDisplay,
  };
}

function migrateLegacyTable(db: DatabaseSync): void {
  const extraIndexes = readPreservedIndexSqls(db);
  const hasMessages = tableExists(db, 'messages');
  const lookupMsg = hasMessages
    ? db.prepare('SELECT sender_kind, content, meta_json FROM messages WHERE id = ?')
    : undefined;
  const legacyRows = db
    .prepare('SELECT * FROM pending_queue_items ORDER BY scope_key ASC, position ASC, created_at ASC')
    .all() as SqlRow[];

  db.exec('DROP TABLE IF EXISTS pending_queue_items_v2_migrating;');
  db.exec(`CREATE TABLE pending_queue_items_v2_migrating (${PENDING_QUEUE_COLUMNS_DDL});`);
  const insertStmt = db.prepare(`
    INSERT INTO pending_queue_items_v2_migrating (
      scope_key, message_id, position, sender_id, text,
      attachments_json, delivery_mode, state, visibility, display_text, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  for (const row of legacyRows) {
    const resolved = resolveMigratedRowMeta(row, hasMessages, lookupMsg);
    insertStmt.run(
      String(row.scope_key),
      String(row.message_id),
      typeof row.position === 'number' && Number.isFinite(row.position) ? row.position : 0,
      String(row.sender_id),
      String(row.text),
      typeof row.attachments_json === 'string' ? row.attachments_json : null,
      row.delivery_mode === 'steer' ? 'steer' : 'queue',
      row.state === 'dispatching' ? 'dispatching' : 'queued',
      resolved.visibility,
      resolved.displayText,
      String(row.created_at),
      String(row.updated_at),
    );
  }
  db.exec('DROP TABLE pending_queue_items;');
  db.exec('ALTER TABLE pending_queue_items_v2_migrating RENAME TO pending_queue_items;');
  db.exec(PENDING_QUEUE_INDEX_SQL);
  for (const idxSql of extraIndexes) {
    db.exec(idxSql);
  }
}

export function ensurePendingQueueSchema(db: DatabaseSync): void {
  if (!tableExists(db, 'pending_queue_items')) {
    db.exec(`CREATE TABLE IF NOT EXISTS pending_queue_items (${PENDING_QUEUE_COLUMNS_DDL});`);
    db.exec(PENDING_QUEUE_INDEX_SQL);
    return;
  }
  const cols = readTableInfo(db, 'pending_queue_items');
  const hasCompositePk = hasCompositeScopeMessagePk(cols);
  const hasVisibility = cols.some((c) => c.name === 'visibility');
  const hasDisplayText = cols.some((c) => c.name === 'display_text');

  if (hasCompositePk && hasVisibility && hasDisplayText) {
    db.exec(PENDING_QUEUE_INDEX_SQL);
    return;
  }
  withImmediateTx(db, () => {
    const currentCols = readTableInfo(db, 'pending_queue_items');
    if (hasCompositeScopeMessagePk(currentCols)) {
      if (!currentCols.some((c) => c.name === 'visibility')) {
        db.exec("ALTER TABLE pending_queue_items ADD COLUMN visibility TEXT NOT NULL DEFAULT 'user';");
      }
      if (!currentCols.some((c) => c.name === 'display_text')) {
        db.exec('ALTER TABLE pending_queue_items ADD COLUMN display_text TEXT;');
      }
      db.exec(PENDING_QUEUE_INDEX_SQL);
      return;
    }
    migrateLegacyTable(db);
  });
}
