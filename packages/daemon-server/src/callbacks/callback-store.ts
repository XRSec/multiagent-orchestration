/**
 * Purpose: SQLite persistence store for task_callbacks and task_callback_deliveries tables.
 * Context: Shares DaemonSqliteStore DatabaseSync connection with atomic CAS claim to prevent double-firing.
 * Exports/Usage: Export CallbackStore and CreateTaskCallbackInput from './callback-store.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly & verbatimModuleSyntax) with node:sqlite.
 */
import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { withImmediateTransaction } from '../db/sqlite-maintenance.ts';
import type {
  CallbackDeliveryRecord,
  CallbackDeliveryStatus,
  TaskCallbackRecord,
  TaskCallbackRequest,
  TaskCallbackStatus,
  TaskCallbackTargetKind,
} from '../contracts-callbacks.ts';

type SqlRow = Record<string, unknown>;

const CALLBACK_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS task_callbacks (
  id TEXT PRIMARY KEY,
  target_kind TEXT NOT NULL,
  conversation_id TEXT,
  thread_id TEXT,
  run_id TEXT,
  trigger_message_id TEXT,
  partner_ids_json TEXT,
  channel_id TEXT NOT NULL,
  channel_kind TEXT NOT NULL,
  options_json TEXT NOT NULL,
  label TEXT,
  affair_key TEXT,
  wave_id TEXT,
  status TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  created_at TEXT NOT NULL,
  fired_at TEXT,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_task_callbacks_conv_status
  ON task_callbacks(conversation_id, status);

CREATE INDEX IF NOT EXISTS idx_task_callbacks_run_status
  ON task_callbacks(run_id, status);

CREATE TABLE IF NOT EXISTS task_callback_deliveries (
  id TEXT PRIMARY KEY,
  callback_id TEXT,
  channel_id TEXT NOT NULL,
  channel_kind TEXT NOT NULL,
  target_summary TEXT NOT NULL,
  label TEXT,
  status TEXT NOT NULL,
  response_preview TEXT,
  error_message TEXT,
  attempts INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS task_callback_delivery_members (
  delivery_id TEXT NOT NULL REFERENCES task_callback_deliveries(id) ON DELETE CASCADE,
  callback_id TEXT NOT NULL REFERENCES task_callbacks(id) ON DELETE CASCADE,
  PRIMARY KEY (delivery_id, callback_id)
);

CREATE INDEX IF NOT EXISTS idx_task_callback_deliveries_created
  ON task_callback_deliveries(created_at DESC);
`;

export interface CreateTaskCallbackInput {
  readonly targetKind: TaskCallbackTargetKind;
  readonly conversationId: string | null;
  readonly threadId: string | null;
  readonly runId: string | null;
  readonly triggerMessageId: string | null;
  readonly partnerIds: readonly string[];
  readonly channelId: string;
  readonly channelKind: string;
  readonly options: TaskCallbackRequest;
  readonly label: string | null;
  readonly affairKey?: string | null;
  readonly waveId?: string | null;
  readonly status?: TaskCallbackStatus;
  readonly lastError?: string | null;
}

export interface RecordCallbackDeliveryInput {
  readonly callbackId: string | null;
  readonly channelId: string;
  readonly channelKind: string;
  readonly targetSummary: string;
  readonly label: string | null;
  readonly status: CallbackDeliveryStatus;
  readonly responsePreview: string | null;
  readonly errorMessage: string | null;
  readonly attempts: number;
}

function parseJsonObject<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== 'string' || !raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function optString(val: unknown): string | null {
  return typeof val === 'string' && val.length > 0 ? val : null;
}

function optTrimmedString(val: unknown): string | null {
  if (typeof val !== 'string') return null;
  const trimmed = val.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function asInt(val: unknown, fallback = 0): number {
  return typeof val === 'number' && Number.isFinite(val) ? Math.trunc(val) : fallback;
}

function mapCallbackRow(row: SqlRow): TaskCallbackRecord {
  const partnerIds = parseJsonObject<string[]>(row.partner_ids_json, []);
  const options = parseJsonObject<TaskCallbackRequest>(row.options_json, { channel: String(row.channel_id) });
  return {
    id: String(row.id),
    targetKind: row.target_kind === 'managed_harness' ? 'managed_harness' : 'conversation',
    conversationId: optString(row.conversation_id),
    threadId: optString(row.thread_id),
    runId: optString(row.run_id),
    triggerMessageId: optString(row.trigger_message_id),
    partnerIds: Array.isArray(partnerIds) ? partnerIds.map(String) : [],
    channelId: String(row.channel_id),
    channelKind: String(row.channel_kind),
    options,
    label: optString(row.label),
    affairKey: optString(row.affair_key),
    waveId: optString(row.wave_id),
    status: String(row.status) as TaskCallbackStatus,
    attempts: asInt(row.attempts, 0),
    lastError: optString(row.last_error),
    createdAt: String(row.created_at),
    firedAt: optString(row.fired_at),
    updatedAt: String(row.updated_at),
  };
}

function mapDeliveryRow(row: SqlRow): CallbackDeliveryRecord {
  return {
    id: String(row.id),
    callbackId: optString(row.callback_id),
    channelId: String(row.channel_id),
    channelKind: String(row.channel_kind),
    targetSummary: String(row.target_summary),
    label: optString(row.label),
    status: String(row.status) as CallbackDeliveryStatus,
    responsePreview: optString(row.response_preview),
    errorMessage: optString(row.error_message),
    attempts: asInt(row.attempts, 1),
    createdAt: String(row.created_at),
  };
}

function ensureDeliveryLabelColumn(db: DatabaseSync): void {
  const cols = db.prepare('PRAGMA table_info(task_callback_deliveries)').all() as Array<{ name?: unknown }>;
  if (!cols.some((c) => c.name === 'label')) {
    db.exec('ALTER TABLE task_callback_deliveries ADD COLUMN label TEXT');
  }
}

function ensureCallbackScopeColumns(db: DatabaseSync): void {
  const cols = db.prepare('PRAGMA table_info(task_callbacks)').all() as Array<{ name?: unknown }>;
  const colNames = new Set(cols.map((c) => c.name));
  if (!colNames.has('affair_key')) {
    db.exec('ALTER TABLE task_callbacks ADD COLUMN affair_key TEXT');
  }
  if (!colNames.has('wave_id')) {
    db.exec('ALTER TABLE task_callbacks ADD COLUMN wave_id TEXT');
  }
}

export class CallbackStore {
  readonly #db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.#db = db;
    withImmediateTransaction(db, () => {
      db.exec(CALLBACK_SCHEMA_SQL);
      ensureDeliveryLabelColumn(db);
      ensureCallbackScopeColumns(db);
    });
  }

  createCallback(input: CreateTaskCallbackInput): TaskCallbackRecord {
    const id = `cb_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
    const now = new Date().toISOString();
    const status: TaskCallbackStatus = input.status ?? 'pending';
    const affairKey = optTrimmedString(input.affairKey ?? input.options.affairKey);
    const waveId = optTrimmedString(input.waveId ?? input.options.waveId);
    this.#db.prepare(
      `INSERT INTO task_callbacks (
         id, target_kind, conversation_id, thread_id, run_id, trigger_message_id,
         partner_ids_json, channel_id, channel_kind, options_json, label, affair_key, wave_id,
         status, attempts, last_error, created_at, fired_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, NULL, ?)`,
    ).run(
      id, input.targetKind, input.conversationId, input.threadId, input.runId, input.triggerMessageId,
      JSON.stringify(input.partnerIds), input.channelId, input.channelKind, JSON.stringify(input.options),
      input.label, affairKey, waveId, status, input.lastError ?? null, now, now,
    );
    return this.getCallback(id)!;
  }

  getCallback(id: string): TaskCallbackRecord | undefined {
    const row = this.#db.prepare('SELECT * FROM task_callbacks WHERE id = ?').get(id) as SqlRow | undefined;
    return row ? mapCallbackRow(row) : undefined;
  }

  getByTriggerMessageId(triggerMessageId: string): TaskCallbackRecord | undefined {
    const row = this.#db
      .prepare('SELECT * FROM task_callbacks WHERE trigger_message_id = ? ORDER BY created_at DESC LIMIT 1')
      .get(triggerMessageId) as SqlRow | undefined;
    return row ? mapCallbackRow(row) : undefined;
  }

  getLatestByRunId(runId: string): TaskCallbackRecord | undefined {
    const row = this.#db
      .prepare('SELECT * FROM task_callbacks WHERE run_id = ? ORDER BY created_at DESC LIMIT 1')
      .get(runId) as SqlRow | undefined;
    return row ? mapCallbackRow(row) : undefined;
  }

  listPendingConversationScopes(): Array<{ conversationId: string; threadId: string | null }> {
    return this.#db.prepare(
      `SELECT DISTINCT conversation_id AS conversationId, thread_id AS threadId FROM task_callbacks
       WHERE target_kind = 'conversation' AND status = 'pending' AND conversation_id IS NOT NULL`,
    ).all() as Array<{ conversationId: string; threadId: string | null }>;
  }

  listPendingByConversation(conversationId: string): TaskCallbackRecord[] {
    const rows = this.#db
      .prepare("SELECT * FROM task_callbacks WHERE conversation_id = ? AND status = 'pending' ORDER BY created_at ASC, rowid ASC")
      .all(conversationId) as SqlRow[];
    return rows.map(mapCallbackRow);
  }

  listPendingByRunId(runId: string): TaskCallbackRecord[] {
    const rows = this.#db
      .prepare("SELECT * FROM task_callbacks WHERE run_id = ? AND status = 'pending' ORDER BY created_at ASC")
      .all(runId) as SqlRow[];
    return rows.map(mapCallbackRow);
  }

  claimReadyCallbacks(ready: readonly TaskCallbackRecord[]): TaskCallbackRecord[] {
    return withImmediateTransaction(this.#db, () => ready.filter((cb) => this.claimPendingCallback(cb.id)));
  }

  claimPendingCallback(id: string): boolean {
    const now = new Date().toISOString();
    const res = this.#db
      .prepare("UPDATE task_callbacks SET status = 'delivering', updated_at = ? WHERE id = ? AND status = 'pending'")
      .run(now, id);
    return Number(res.changes) === 1;
  }

  markCallbackSettled(
    id: string,
    status: 'delivered' | 'failed' | 'skipped',
    attempts: number,
    lastError: string | null,
  ): void {
    const now = new Date().toISOString();
    const firedAt = status === 'delivered' ? now : null;
    this.#db.prepare(
      `UPDATE task_callbacks
       SET status = ?, attempts = ?, last_error = ?, fired_at = COALESCE(?, fired_at), updated_at = ?
       WHERE id = ?`,
    ).run(status, attempts, lastError, firedAt, now, id);
  }

  recordDelivery(input: RecordCallbackDeliveryInput): CallbackDeliveryRecord {
    const id = `del_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
    const createdAt = new Date().toISOString();
    this.#db.prepare(
      `INSERT INTO task_callback_deliveries (
         id, callback_id, channel_id, channel_kind, target_summary, label,
         status, response_preview, error_message, attempts, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id, input.callbackId, input.channelId, input.channelKind, input.targetSummary, input.label,
      input.status, input.responsePreview, input.errorMessage, input.attempts, createdAt,
    );
    return this.getDelivery(id)!;
  }

  recordGroupDelivery(input: RecordCallbackDeliveryInput, ids: readonly string[]): CallbackDeliveryRecord {
    return withImmediateTransaction(this.#db, () => {
      const delivery = this.recordDelivery(input);
      if (ids.length > 1) {
        const insert = this.#db.prepare('INSERT INTO task_callback_delivery_members (delivery_id, callback_id) VALUES (?, ?)');
        for (const id of ids) insert.run(delivery.id, id);
      }
      return delivery;
    });
  }

  listDeliveryMembers(delivery: CallbackDeliveryRecord): string[] {
    if (!delivery.callbackId) return [];
    const rows = this.#db.prepare(
      'SELECT callback_id FROM task_callback_delivery_members WHERE delivery_id = ? ORDER BY rowid',
    ).all(delivery.id);
    return rows.length ? rows.map((row) => String(row.callback_id)) : [delivery.callbackId];
  }

  settleDelivery(deliveryId: string, ids: readonly string[], outcome: {
    ok: boolean; attempts: number; responsePreview: string | null; errorMessage: string | null;
  }): CallbackDeliveryRecord {
    return withImmediateTransaction(this.#db, () => {
      const status = outcome.ok ? 'delivered' : 'failed';
      const { attempts, responsePreview, errorMessage } = outcome;
      for (const id of ids) this.markCallbackSettled(id, status, attempts, errorMessage);
      return this.updateDelivery(deliveryId, { status, attempts, responsePreview, errorMessage });
    });
  }

  updateDelivery(
    id: string,
    patch: {
      status: CallbackDeliveryStatus;
      responsePreview: string | null;
      errorMessage: string | null;
      attempts: number;
    },
  ): CallbackDeliveryRecord {
    this.#db.prepare(
      `UPDATE task_callback_deliveries
       SET status = ?, response_preview = ?, error_message = ?, attempts = ?
       WHERE id = ?`,
    ).run(patch.status, patch.responsePreview, patch.errorMessage, patch.attempts, id);
    return this.getDelivery(id)!;
  }

  getDelivery(id: string): CallbackDeliveryRecord | undefined {
    const row = this.#db.prepare('SELECT * FROM task_callback_deliveries WHERE id = ?').get(id) as SqlRow | undefined;
    return row ? mapDeliveryRow(row) : undefined;
  }

  listDeliveries(limit = 10): CallbackDeliveryRecord[] {
    const bounded = Math.max(1, Math.min(Math.trunc(limit), 100));
    const rows = this.#db
      .prepare('SELECT * FROM task_callback_deliveries ORDER BY created_at DESC, rowid DESC LIMIT ?')
      .all(bounded) as SqlRow[];
    return rows.map(mapDeliveryRow);
  }
}
