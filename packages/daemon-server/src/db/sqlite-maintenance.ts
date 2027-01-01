/**
 * Purpose: SQLite performance pragmas, WAL checkpointing, memory shrink, periodic stream_events pruning, and BEGIN IMMEDIATE transaction helpers.
 * Context: Hardens DaemonSqliteStore and shared DB stores against WAL bloat, unbounded stream_events growth, lock contention, and read-then-write races.
 * Exports/Usage: Export applySqlitePerformancePragmas, runWalCheckpoint, shrinkSqliteMemory, pruneStreamEvents, maybeRunSqliteMaintenance, withImmediateTransaction.
 * Prerequisites: Node >= 22.18.0 built-in node:sqlite (DatabaseSync).
 */
import type { DatabaseSync } from 'node:sqlite';

export type WalCheckpointMode = 'PASSIVE' | 'FULL' | 'RESTART' | 'TRUNCATE';

export interface WalCheckpointResult {
  readonly busy: number;
  readonly log: number;
  readonly checkpointed: number;
}

export interface PruneStreamEventsOptions {
  readonly keepLatest?: number;
  readonly maxDeleteBatch?: number;
}

export interface PruneStreamEventsResult {
  readonly deletedCount: number;
  readonly remainingCount: number;
  readonly cutoffSeq: number | null;
  readonly hasMore: boolean;
}

export const SQLITE_BUSY_TIMEOUT_MS = 5000;
export const SQLITE_CACHE_SIZE_KB = -16000;
export const DEFAULT_AUTO_STREAM_EVENTS_KEEP_LATEST = 10_000;
export const DEFAULT_SQLITE_MAINT_DELETE_BATCH = 5_000;

export function applySqlitePerformancePragmas(db: DatabaseSync): void {
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA synchronous = NORMAL;');
  db.exec(`PRAGMA busy_timeout = ${SQLITE_BUSY_TIMEOUT_MS};`);
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec(`PRAGMA cache_size = ${SQLITE_CACHE_SIZE_KB};`);
  db.exec('PRAGMA temp_store = MEMORY;');
}

function hasStreamEventsTable(db: DatabaseSync): boolean {
  const row = db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'stream_events'").get() as
    | { ok?: unknown }
    | undefined;
  return Boolean(row?.ok);
}

function resolveStreamCutoffSeq(db: DatabaseSync, keepLatest: number): number | null {
  if (keepLatest <= 0) {
    const row = db.prepare('SELECT MAX(seq) AS max_seq FROM stream_events').get() as { max_seq?: unknown } | undefined;
    return typeof row?.max_seq === 'number' ? row.max_seq + 1 : null;
  }
  const row = db.prepare('SELECT seq FROM stream_events ORDER BY seq DESC LIMIT 1 OFFSET ?').get(keepLatest - 1) as
    | { seq?: unknown }
    | undefined;
  return typeof row?.seq === 'number' ? row.seq : null;
}

export function pruneStreamEvents(db: DatabaseSync, options?: PruneStreamEventsOptions): PruneStreamEventsResult {
  if (!db.isOpen || !hasStreamEventsTable(db)) {
    return { deletedCount: 0, remainingCount: 0, cutoffSeq: null, hasMore: false };
  }
  const keepLatest = Math.max(0, Math.floor(options?.keepLatest ?? DEFAULT_AUTO_STREAM_EVENTS_KEEP_LATEST));
  const cutoffSeq = resolveStreamCutoffSeq(db, keepLatest);
  let deletedCount = 0;
  let hasMore = false;
  if (cutoffSeq !== null) {
    const rawBatch = options?.maxDeleteBatch;
    const maxBatch = typeof rawBatch === 'number' && Number.isFinite(rawBatch) && rawBatch > 0 ? Math.floor(rawBatch) : null;
    if (maxBatch !== null) {
      const batchRow = db
        .prepare('SELECT MAX(seq) AS batch_end FROM (SELECT seq FROM stream_events WHERE seq < ? ORDER BY seq ASC LIMIT ?)')
        .get(cutoffSeq, maxBatch) as { batch_end?: unknown } | undefined;
      if (typeof batchRow?.batch_end === 'number') {
        deletedCount = Number(db.prepare('DELETE FROM stream_events WHERE seq <= ?').run(batchRow.batch_end).changes ?? 0);
        hasMore = Boolean(db.prepare('SELECT 1 AS ok FROM stream_events WHERE seq < ? LIMIT 1').get(cutoffSeq));
      }
    } else {
      deletedCount = Number(db.prepare('DELETE FROM stream_events WHERE seq < ?').run(cutoffSeq).changes ?? 0);
    }
  }
  const countRow = db.prepare('SELECT COUNT(*) AS cnt FROM stream_events').get() as { cnt?: unknown } | undefined;
  return { deletedCount, remainingCount: Number(countRow?.cnt ?? 0), cutoffSeq, hasMore };
}

export function maybeRunSqliteMaintenance(db: DatabaseSync, options?: PruneStreamEventsOptions): PruneStreamEventsResult | null {
  if (!db.isOpen || db.isTransaction || !hasStreamEventsTable(db)) return null;
  return withImmediateTransaction(db, () =>
    pruneStreamEvents(db, {
      keepLatest: options?.keepLatest ?? DEFAULT_AUTO_STREAM_EVENTS_KEEP_LATEST,
      maxDeleteBatch: options?.maxDeleteBatch ?? DEFAULT_SQLITE_MAINT_DELETE_BATCH,
    }),
  );
}

export function runWalCheckpoint(db: DatabaseSync, mode: WalCheckpointMode = 'PASSIVE'): WalCheckpointResult | null {
  if (!db.isOpen || db.isTransaction) return null;
  const row = db.prepare(`PRAGMA wal_checkpoint(${mode});`).get() as
    | { busy?: unknown; log?: unknown; checkpointed?: unknown }
    | undefined;
  if (!row) return null;
  return {
    busy: Number(row.busy ?? 0),
    log: Number(row.log ?? 0),
    checkpointed: Number(row.checkpointed ?? 0),
  };
}

export function shrinkSqliteMemory(db: DatabaseSync): void {
  if (!db.isOpen) return;
  maybeRunSqliteMaintenance(db);
  db.exec('PRAGMA shrink_memory;');
}

export function withImmediateTransaction<T>(db: DatabaseSync, fn: () => T): T {
  if (db.isTransaction) return fn();
  db.exec('BEGIN IMMEDIATE;');
  try {
    const result = fn();
    db.exec('COMMIT;');
    return result;
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK;');
    throw error;
  }
}
