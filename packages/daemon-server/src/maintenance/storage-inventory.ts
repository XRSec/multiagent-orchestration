/**
 * Purpose: Read-only SQLite storage, payload byte breakdown, WAL/SHM file sizes, and process memory inspector.
 * Context: Backs GET /api/maintenance/storage so operators can diagnose bloat before running dry-run/apply prune scopes.
 * Exports/Usage: Export inspectStorageInventory and StorageInventorySnapshot from './storage-inventory.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), node:sqlite, node:fs.
 */
import fs from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';

export interface SqliteFileSizeMetrics {
  readonly dbPath: string | null;
  readonly sqliteBytes: number;
  readonly walBytes: number;
  readonly shmBytes: number;
  readonly totalBytes: number;
}

export interface ProcessMemoryMetrics {
  readonly rssBytes: number;
  readonly heapTotalBytes: number;
  readonly heapUsedBytes: number;
  readonly externalBytes: number;
  readonly arrayBuffersBytes: number;
}

export interface MessagesInventory {
  readonly exists: boolean;
  readonly rowCount: number;
  readonly contentBytes: number;
  readonly metaJsonBytes: number;
  readonly trajectoryMessageCount: number;
  readonly trajectoryEstimatedBytes: number;
}

export interface StreamEventsInventory {
  readonly exists: boolean;
  readonly rowCount: number;
  readonly payloadBytes: number;
  readonly minSeq: number | null;
  readonly maxSeq: number | null;
}

export interface TurnFileSnapshotsInventory {
  readonly exists: boolean;
  readonly rowCount: number;
  readonly dirtyFilesBytes: number;
}

export interface ManagedHarnessRunsInventory {
  readonly exists: boolean;
  readonly rowCount: number;
  readonly payloadBytes: number;
  readonly compactableBufferBytes: number;
  readonly terminalCompactableCount: number;
}

export interface GroupDispatchJobsInventory {
  readonly exists: boolean;
  readonly rowCount: number;
  readonly payloadBytes: number;
}

export interface StorageInventorySnapshot {
  readonly inspectedAt: string;
  readonly stateDir: string | null;
  readonly sqliteFiles: SqliteFileSizeMetrics;
  readonly processMemory: ProcessMemoryMetrics;
  readonly tables: {
    readonly messages: MessagesInventory;
    readonly streamEvents: StreamEventsInventory;
    readonly turnFileSnapshots: TurnFileSnapshotsInventory;
    readonly managedHarnessRuns: ManagedHarnessRunsInventory;
    readonly groupDispatchJobs: GroupDispatchJobsInventory;
  };
}

function readFileSizeSafe(filePath: string): number {
  try {
    const stat = fs.statSync(filePath);
    return stat.isFile() ? stat.size : 0;
  } catch {
    return 0;
  }
}

export function inspectSqliteFileSizes(db: DatabaseSync): SqliteFileSizeMetrics {
  if (!db.isOpen) {
    return { dbPath: null, sqliteBytes: 0, walBytes: 0, shmBytes: 0, totalBytes: 0 };
  }
  const rows = db.prepare('PRAGMA database_list;').all() as Array<{ name?: unknown; file?: unknown }>;
  const mainRow = rows.find((r) => r.name === 'main');
  const rawFile = typeof mainRow?.file === 'string' ? mainRow.file.trim() : '';
  if (!rawFile) {
    return { dbPath: null, sqliteBytes: 0, walBytes: 0, shmBytes: 0, totalBytes: 0 };
  }
  const sqliteBytes = readFileSizeSafe(rawFile);
  const walBytes = readFileSizeSafe(`${rawFile}-wal`);
  const shmBytes = readFileSizeSafe(`${rawFile}-shm`);
  return {
    dbPath: rawFile,
    sqliteBytes,
    walBytes,
    shmBytes,
    totalBytes: sqliteBytes + walBytes + shmBytes,
  };
}

function listExistingTables(db: DatabaseSync): Set<string> {
  if (!db.isOpen) return new Set();
  const rows = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name?: unknown }>;
  return new Set(rows.map((r) => String(r.name ?? '')).filter(Boolean));
}

function readMessagesInventory(db: DatabaseSync, tables: ReadonlySet<string>): MessagesInventory {
  if (!tables.has('messages')) {
    return { exists: false, rowCount: 0, contentBytes: 0, metaJsonBytes: 0, trajectoryMessageCount: 0, trajectoryEstimatedBytes: 0 };
  }
  const row = db.prepare(
    `SELECT
       COUNT(*) AS cnt,
       COALESCE(SUM(LENGTH(CAST(content AS BLOB))), 0) AS content_bytes,
       COALESCE(SUM(LENGTH(CAST(meta_json AS BLOB))), 0) AS meta_bytes,
       COALESCE(SUM(CASE WHEN meta_json IS NOT NULL AND json_valid(meta_json) AND json_type(meta_json, '$.trajectory') IS NOT NULL THEN 1 ELSE 0 END), 0) AS traj_cnt,
       COALESCE(SUM(CASE WHEN meta_json IS NOT NULL AND json_valid(meta_json) AND json_type(meta_json, '$.trajectory') IS NOT NULL THEN LENGTH(CAST(json_extract(meta_json, '$.trajectory') AS BLOB)) ELSE 0 END), 0) AS traj_bytes
     FROM messages`,
  ).get() as Record<string, unknown>;
  return {
    exists: true,
    rowCount: Number(row.cnt ?? 0),
    contentBytes: Number(row.content_bytes ?? 0),
    metaJsonBytes: Number(row.meta_bytes ?? 0),
    trajectoryMessageCount: Number(row.traj_cnt ?? 0),
    trajectoryEstimatedBytes: Number(row.traj_bytes ?? 0),
  };
}

function readStreamEventsInventory(db: DatabaseSync, tables: ReadonlySet<string>): StreamEventsInventory {
  if (!tables.has('stream_events')) {
    return { exists: false, rowCount: 0, payloadBytes: 0, minSeq: null, maxSeq: null };
  }
  const row = db.prepare(
    'SELECT COUNT(*) AS cnt, COALESCE(SUM(LENGTH(CAST(payload_json AS BLOB))), 0) AS payload_bytes, MIN(seq) AS min_seq, MAX(seq) AS max_seq FROM stream_events',
  ).get() as Record<string, unknown>;
  return {
    exists: true,
    rowCount: Number(row.cnt ?? 0),
    payloadBytes: Number(row.payload_bytes ?? 0),
    minSeq: typeof row.min_seq === 'number' ? row.min_seq : null,
    maxSeq: typeof row.max_seq === 'number' ? row.max_seq : null,
  };
}

function readTurnSnapshotsInventory(db: DatabaseSync, tables: ReadonlySet<string>): TurnFileSnapshotsInventory {
  if (!tables.has('turn_file_snapshots')) {
    return { exists: false, rowCount: 0, dirtyFilesBytes: 0 };
  }
  const row = db.prepare(
    'SELECT COUNT(*) AS cnt, COALESCE(SUM(LENGTH(CAST(dirty_files_json AS BLOB))), 0) AS dirty_bytes FROM turn_file_snapshots',
  ).get() as Record<string, unknown>;
  return { exists: true, rowCount: Number(row.cnt ?? 0), dirtyFilesBytes: Number(row.dirty_bytes ?? 0) };
}

function readManagedRunsInventory(db: DatabaseSync, tables: ReadonlySet<string>): ManagedHarnessRunsInventory {
  if (!tables.has('managed_harness_runs')) {
    return { exists: false, rowCount: 0, payloadBytes: 0, compactableBufferBytes: 0, terminalCompactableCount: 0 };
  }
  const row = db.prepare(
    `SELECT
       COUNT(*) AS cnt,
       COALESCE(SUM(
         LENGTH(CAST(prompt AS BLOB)) + LENGTH(CAST(thinking_buffer AS BLOB)) + LENGTH(CAST(text_buffer AS BLOB)) +
         LENGTH(CAST(tool_calls_json AS BLOB)) + COALESCE(LENGTH(CAST(segments_json AS BLOB)), 0) + COALESCE(LENGTH(CAST(final_output AS BLOB)), 0)
       ), 0) AS payload_bytes,
       COALESCE(SUM(
         LENGTH(CAST(thinking_buffer AS BLOB)) + LENGTH(CAST(text_buffer AS BLOB)) +
         LENGTH(CAST(tool_calls_json AS BLOB)) + COALESCE(LENGTH(CAST(segments_json AS BLOB)), 0)
       ), 0) AS buffer_bytes,
       COALESCE(SUM(
         CASE WHEN status IN ('completed', 'failed', 'aborted')
           AND (notify_on_complete = 0 OR completion_notified_at IS NOT NULL)
           AND (tool_calls_json != '[]' OR segments_json IS NOT NULL OR LENGTH(thinking_buffer) > 0 OR LENGTH(text_buffer) > 0)
         THEN 1 ELSE 0 END
       ), 0) AS prunable_cnt
     FROM managed_harness_runs`,
  ).get() as Record<string, unknown>;
  return {
    exists: true,
    rowCount: Number(row.cnt ?? 0),
    payloadBytes: Number(row.payload_bytes ?? 0),
    compactableBufferBytes: Number(row.buffer_bytes ?? 0),
    terminalCompactableCount: Number(row.prunable_cnt ?? 0),
  };
}

function readDispatchJobsInventory(db: DatabaseSync, tables: ReadonlySet<string>): GroupDispatchJobsInventory {
  if (!tables.has('group_dispatch_jobs')) {
    return { exists: false, rowCount: 0, payloadBytes: 0 };
  }
  const row = db.prepare(
    'SELECT COUNT(*) AS cnt, COALESCE(SUM(LENGTH(CAST(brief AS BLOB)) + COALESCE(LENGTH(CAST(result_summary AS BLOB)), 0)), 0) AS payload_bytes FROM group_dispatch_jobs',
  ).get() as Record<string, unknown>;
  return { exists: true, rowCount: Number(row.cnt ?? 0), payloadBytes: Number(row.payload_bytes ?? 0) };
}

export function inspectStorageInventory(db: DatabaseSync, stateDir?: string | null): StorageInventorySnapshot {
  const tables = listExistingTables(db);
  const mem = process.memoryUsage();
  return {
    inspectedAt: new Date().toISOString(),
    stateDir: stateDir?.trim() || null,
    sqliteFiles: inspectSqliteFileSizes(db),
    processMemory: {
      rssBytes: mem.rss,
      heapTotalBytes: mem.heapTotal,
      heapUsedBytes: mem.heapUsed,
      externalBytes: mem.external,
      arrayBuffersBytes: mem.arrayBuffers,
    },
    tables: {
      messages: readMessagesInventory(db, tables),
      streamEvents: readStreamEventsInventory(db, tables),
      turnFileSnapshots: readTurnSnapshotsInventory(db, tables),
      managedHarnessRuns: readManagedRunsInventory(db, tables),
      groupDispatchJobs: readDispatchJobsInventory(db, tables),
    },
  };
}
