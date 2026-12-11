/**
 * Purpose: SQLite performance pragmas, WAL checkpointing, memory shrink, and BEGIN IMMEDIATE transaction helpers.
 * Context: Hardens DaemonSqliteStore and shared DB stores against WAL bloat, lock contention, and read-then-write races.
 * Exports/Usage: Export applySqlitePerformancePragmas, runWalCheckpoint, shrinkSqliteMemory, withImmediateTransaction.
 * Prerequisites: Node >= 22.18.0 built-in node:sqlite (DatabaseSync).
 */
import type { DatabaseSync } from 'node:sqlite';

export type WalCheckpointMode = 'PASSIVE' | 'FULL' | 'RESTART' | 'TRUNCATE';

export interface WalCheckpointResult {
  readonly busy: number;
  readonly log: number;
  readonly checkpointed: number;
}

export const SQLITE_BUSY_TIMEOUT_MS = 5000;
export const SQLITE_CACHE_SIZE_KB = -16000;

export function applySqlitePerformancePragmas(db: DatabaseSync): void {
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA synchronous = NORMAL;');
  db.exec(`PRAGMA busy_timeout = ${SQLITE_BUSY_TIMEOUT_MS};`);
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec(`PRAGMA cache_size = ${SQLITE_CACHE_SIZE_KB};`);
  db.exec('PRAGMA temp_store = MEMORY;');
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
