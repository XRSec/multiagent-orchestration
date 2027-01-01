/**
 * Purpose: Opt-in, dry-run-by-default storage pruning and orphan artifact GC orchestrator for @multiagent/daemon-server.
 * Context: Safely bounds stream_events, turn_file_snapshots, managed_harness_runs buffers, prose-preserving message trajectories, AGY/Claude/Media orphans, and SQLite VACUUM.
 * Exports/Usage: Export runStoragePrune, RunStoragePruneInput, StoragePruneOptions, and StoragePruneResult from './storage-prune.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), node:sqlite, ../db/sqlite-maintenance.ts, ../engines/agy-brain-gc.ts, ./claude-orphan-gc.ts.
 */
import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import { pruneStreamEvents, withImmediateTransaction } from '../db/sqlite-maintenance.ts';
import { cleanupOrphanAgyBrainDirs, DEFAULT_AGY_BRAIN_MAX_AGE_DAYS, type CleanupOrphanAgyBrainDirsResult } from '../engines/agy-brain-gc.ts';
import type { MediaService } from '../media/media-service.ts';
import { cleanupOrphanClaudeArtifacts, DEFAULT_CLAUDE_ARTIFACT_MIN_AGE_MS, type CleanupOrphanClaudeArtifactsResult } from './claude-orphan-gc.ts';
import { collectReferencedExternalSessionIds } from './deleted-session-gc.ts';
import { inspectSqliteFileSizes } from './storage-inventory.ts';

const MS_PER_DAY = 86_400_000;
const SYNTHETIC_TOOL_ONLY_RE = /^\[Executed \d+ tool steps?\]$/i;

export interface StoragePruneOptions {
  readonly dryRun?: boolean;
  readonly nowMs?: number;
  readonly pruneStreamEvents?: boolean;
  readonly retainStreamEvents?: number;
  readonly pruneTurnFileSnapshots?: boolean;
  readonly retainSnapshotDays?: number;
  readonly pruneManagedHarnessPayloads?: boolean;
  readonly retainRunDays?: number;
  readonly pruneMessageTrajectories?: boolean;
  readonly retainTrajectoryDays?: number;
  readonly conversationId?: string;
  readonly dropTrajectoryRef?: boolean;
  readonly gcOrphanAgyBrains?: boolean;
  readonly agyBrainMaxAgeDays?: number;
  readonly gcOrphanClaudeArtifacts?: boolean;
  readonly claudeMinAgeDays?: number;
  readonly includeClaudeTranscripts?: boolean;
  readonly gcOrphanMediaBlobs?: boolean;
  readonly vacuum?: boolean;
}

export interface RunStoragePruneInput {
  readonly db: DatabaseSync;
  readonly stateDir?: string | null;
  readonly mediaService?: MediaService;
  readonly isBusy?: () => boolean;
  readonly options?: StoragePruneOptions;
}

export interface StreamEventsPruneSummary {
  readonly executed: boolean;
  readonly candidateCount: number;
  readonly deletedCount: number;
  readonly remainingCount: number;
  readonly cutoffSeq: number | null;
  readonly reclaimedBytesEstimate: number;
}

export interface TableRowPruneSummary {
  readonly executed: boolean;
  readonly candidateCount: number;
  readonly affectedCount: number;
  readonly reclaimedBytesEstimate: number;
}

export interface MessageTrajectoryPruneSummary extends TableRowPruneSummary {
  readonly skippedSyntheticCount: number;
  readonly dropTrajectoryRef: boolean;
}

export interface MediaBlobGcSummary {
  readonly supported: boolean;
  readonly executed: boolean;
  readonly candidateCount: number;
  readonly removedHashes: readonly string[];
  readonly removedFiles: number;
  readonly reclaimedBytesEstimate: number;
}

export interface VacuumPruneSummary {
  readonly requested: boolean;
  readonly executed: boolean;
  readonly status: 'completed' | 'dry_run' | 'busy' | 'skipped';
  readonly reason?: string;
  readonly sqliteBytesBefore?: number;
  readonly sqliteBytesAfter?: number;
}

export interface StoragePruneResult {
  readonly dryRun: boolean;
  readonly ranAt: string;
  readonly streamEvents?: StreamEventsPruneSummary;
  readonly turnFileSnapshots?: TableRowPruneSummary;
  readonly managedHarnessPayloads?: TableRowPruneSummary;
  readonly messageTrajectories?: MessageTrajectoryPruneSummary;
  readonly agyBrains?: CleanupOrphanAgyBrainDirsResult;
  readonly claudeArtifacts?: CleanupOrphanClaudeArtifactsResult;
  readonly mediaBlobs?: MediaBlobGcSummary;
  readonly vacuum?: VacuumPruneSummary;
}

function hasTable(db: DatabaseSync, tableName: string): boolean {
  if (!db.isOpen) return false;
  const row = db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = ?").get(tableName) as { ok?: unknown } | undefined;
  return Boolean(row?.ok);
}

function previewStreamCutoffSeq(db: DatabaseSync, keepLatest: number): number | null {
  if (keepLatest <= 0) {
    const row = db.prepare('SELECT MAX(seq) AS max_seq FROM stream_events').get() as { max_seq?: unknown } | undefined;
    return typeof row?.max_seq === 'number' ? row.max_seq + 1 : null;
  }
  const row = db.prepare('SELECT seq FROM stream_events ORDER BY seq DESC LIMIT 1 OFFSET ?').get(keepLatest - 1) as { seq?: unknown } | undefined;
  return typeof row?.seq === 'number' ? row.seq : null;
}

function runStreamEventsScope(db: DatabaseSync, dryRun: boolean, retainRaw?: number): StreamEventsPruneSummary {
  if (!hasTable(db, 'stream_events')) {
    return { executed: !dryRun, candidateCount: 0, deletedCount: 0, remainingCount: 0, cutoffSeq: null, reclaimedBytesEstimate: 0 };
  }
  const keepLatest = Math.max(0, Math.floor(retainRaw ?? 2000));
  const cutoffSeq = previewStreamCutoffSeq(db, keepLatest);
  const stats = cutoffSeq === null
    ? { cnt: 0, bytes: 0 }
    : (db.prepare('SELECT COUNT(*) AS cnt, COALESCE(SUM(LENGTH(CAST(payload_json AS BLOB))), 0) AS bytes FROM stream_events WHERE seq < ?').get(cutoffSeq) as { cnt?: unknown; bytes?: unknown });
  const candidateCount = Number(stats.cnt ?? 0);
  const reclaimedBytesEstimate = Number(stats.bytes ?? 0);
  if (dryRun) {
    const totalRow = db.prepare('SELECT COUNT(*) AS cnt FROM stream_events').get() as { cnt?: unknown };
    return { executed: false, candidateCount, deletedCount: 0, remainingCount: Number(totalRow.cnt ?? 0), cutoffSeq, reclaimedBytesEstimate };
  }
  const res = withImmediateTransaction(db, () => pruneStreamEvents(db, { keepLatest }));
  return { executed: true, candidateCount, deletedCount: res.deletedCount, remainingCount: res.remainingCount, cutoffSeq: res.cutoffSeq, reclaimedBytesEstimate };
}

function runTurnSnapshotsScope(db: DatabaseSync, dryRun: boolean, nowMs: number, retainDaysRaw?: number): TableRowPruneSummary {
  if (!hasTable(db, 'turn_file_snapshots')) {
    return { executed: !dryRun, candidateCount: 0, affectedCount: 0, reclaimedBytesEstimate: 0 };
  }
  const cutoffIso = new Date(nowMs - Math.max(0, retainDaysRaw ?? 7) * MS_PER_DAY).toISOString();
  const stats = db.prepare('SELECT COUNT(*) AS cnt, COALESCE(SUM(LENGTH(CAST(dirty_files_json AS BLOB))), 0) AS bytes FROM turn_file_snapshots WHERE julianday(created_at) < julianday(?)').get(cutoffIso) as { cnt?: unknown; bytes?: unknown };
  const candidateCount = Number(stats.cnt ?? 0);
  const reclaimedBytesEstimate = Number(stats.bytes ?? 0);
  if (dryRun || candidateCount === 0) {
    return { executed: !dryRun, candidateCount, affectedCount: 0, reclaimedBytesEstimate };
  }
  const changes = withImmediateTransaction(db, () => Number(db.prepare('DELETE FROM turn_file_snapshots WHERE julianday(created_at) < julianday(?)').run(cutoffIso).changes ?? 0));
  return { executed: true, candidateCount, affectedCount: changes, reclaimedBytesEstimate };
}

const MANAGED_RUN_PRUNE_WHERE =
  "status IN ('completed', 'failed', 'aborted') AND (notify_on_complete = 0 OR completion_notified_at IS NOT NULL) " +
  'AND julianday(COALESCE(completed_at, updated_at, started_at)) < julianday(?) ' +
  "AND (tool_calls_json != '[]' OR segments_json IS NOT NULL OR LENGTH(thinking_buffer) > 0 OR LENGTH(text_buffer) > 0)";

function runManagedRunsScope(db: DatabaseSync, dryRun: boolean, nowMs: number, retainDaysRaw?: number): TableRowPruneSummary {
  if (!hasTable(db, 'managed_harness_runs')) {
    return { executed: !dryRun, candidateCount: 0, affectedCount: 0, reclaimedBytesEstimate: 0 };
  }
  const cutoffIso = new Date(nowMs - Math.max(0, retainDaysRaw ?? 7) * MS_PER_DAY).toISOString();
  const stats = db.prepare(
    `SELECT COUNT(*) AS cnt, COALESCE(SUM(LENGTH(CAST(thinking_buffer AS BLOB)) + LENGTH(CAST(text_buffer AS BLOB)) + LENGTH(CAST(tool_calls_json AS BLOB)) + COALESCE(LENGTH(CAST(segments_json AS BLOB)), 0)), 0) AS bytes FROM managed_harness_runs WHERE ${MANAGED_RUN_PRUNE_WHERE}`,
  ).get(cutoffIso) as { cnt?: unknown; bytes?: unknown };
  const candidateCount = Number(stats.cnt ?? 0);
  const reclaimedBytesEstimate = Number(stats.bytes ?? 0);
  if (dryRun || candidateCount === 0) {
    return { executed: !dryRun, candidateCount, affectedCount: 0, reclaimedBytesEstimate };
  }
  const changes = withImmediateTransaction(db, () =>
    Number(db.prepare(`UPDATE managed_harness_runs SET tool_calls_json = '[]', segments_json = NULL, thinking_buffer = '', text_buffer = '' WHERE ${MANAGED_RUN_PRUNE_WHERE}`).run(cutoffIso).changes ?? 0),
  );
  return { executed: true, candidateCount, affectedCount: changes, reclaimedBytesEstimate };
}

function compactMessageMetaJson(rawMeta: string, dropTrajectoryRef: boolean): { nextJson: string | null; savedBytes: number } | null {
  let parsed: unknown;
  try { parsed = JSON.parse(rawMeta); } catch { return null; }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const record = parsed as Record<string, unknown>;
  const hasTrajectory = Object.prototype.hasOwnProperty.call(record, 'trajectory');
  const hasRef = dropTrajectoryRef && Object.prototype.hasOwnProperty.call(record, 'trajectoryRef');
  if (!hasTrajectory && !hasRef) return null;
  const next: Record<string, unknown> = { ...record };
  delete next.trajectory;
  if (dropTrajectoryRef) delete next.trajectoryRef;
  const nextJson = Object.keys(next).length > 0 ? JSON.stringify(next) : null;
  const savedBytes = Math.max(0, Buffer.byteLength(rawMeta, 'utf8') - (nextJson ? Buffer.byteLength(nextJson, 'utf8') : 0));
  return { nextJson, savedBytes };
}

function runMessageTrajectoriesScope(
  db: DatabaseSync,
  dryRun: boolean,
  nowMs: number,
  options: StoragePruneOptions,
): MessageTrajectoryPruneSummary {
  const dropTrajectoryRef = options.dropTrajectoryRef === true;
  if (!hasTable(db, 'messages')) {
    return { executed: !dryRun, candidateCount: 0, affectedCount: 0, skippedSyntheticCount: 0, reclaimedBytesEstimate: 0, dropTrajectoryRef };
  }
  const cutoffIso = new Date(nowMs - Math.max(0, options.retainTrajectoryDays ?? 14) * MS_PER_DAY).toISOString();
  const convId = options.conversationId?.trim();
  const sql = convId
    ? 'SELECT id, content, meta_json FROM messages WHERE meta_json IS NOT NULL AND julianday(created_at) < julianday(?) AND conversation_id = ?'
    : 'SELECT id, content, meta_json FROM messages WHERE meta_json IS NOT NULL AND julianday(created_at) < julianday(?)';
  const args: SQLInputValue[] = convId ? [cutoffIso, convId] : [cutoffIso];
  const rows = db.prepare(sql).all(...args) as Array<{ id?: unknown; content?: unknown; meta_json?: unknown }>;
  const updates: Array<{ id: string; nextJson: string | null }> = [];
  let skippedSyntheticCount = 0;
  let reclaimedBytesEstimate = 0;
  for (const row of rows) {
    if (typeof row.id !== 'string' || typeof row.content !== 'string' || typeof row.meta_json !== 'string') continue;
    if (SYNTHETIC_TOOL_ONLY_RE.test(row.content.trim())) { skippedSyntheticCount += 1; continue; }
    const compacted = compactMessageMetaJson(row.meta_json, dropTrajectoryRef);
    if (!compacted) continue;
    reclaimedBytesEstimate += compacted.savedBytes;
    updates.push({ id: row.id, nextJson: compacted.nextJson });
  }
  if (!dryRun && updates.length > 0) {
    withImmediateTransaction(db, () => {
      const stmt = db.prepare('UPDATE messages SET meta_json = ? WHERE id = ?');
      for (const u of updates) stmt.run(u.nextJson, u.id);
    });
  }
  return {
    executed: !dryRun,
    candidateCount: updates.length,
    affectedCount: dryRun ? 0 : updates.length,
    skippedSyntheticCount,
    reclaimedBytesEstimate,
    dropTrajectoryRef,
  };
}

async function runMediaBlobsScope(mediaService: MediaService | undefined, dryRun: boolean): Promise<MediaBlobGcSummary> {
  if (!mediaService) {
    return { supported: false, executed: false, candidateCount: 0, removedHashes: [], removedFiles: 0, reclaimedBytesEstimate: 0 };
  }
  const unrefBlobs = mediaService.ledger.listBlobs().filter((b) => b.refCount === 0);
  const knownHashes = mediaService.ledger.listAllBlobHashes();
  const orphanFiles = (await mediaService.blobStore.listDiskBlobFiles()).filter((f) => !knownHashes.has(f.slice(0, 64)));
  const reclaimedBytesEstimate = unrefBlobs.reduce((sum, b) => sum + b.bytes, 0);
  const candidateCount = unrefBlobs.length + orphanFiles.length;
  if (dryRun) {
    return { supported: true, executed: false, candidateCount, removedHashes: [], removedFiles: 0, reclaimedBytesEstimate };
  }
  const res = await mediaService.cleanupOrphanBlobs();
  return { supported: true, executed: true, candidateCount, removedHashes: res.removedHashes, removedFiles: res.removedFiles, reclaimedBytesEstimate };
}

function runVacuumScope(db: DatabaseSync, dryRun: boolean, isBusy?: () => boolean): VacuumPruneSummary {
  if (isBusy?.()) {
    return { requested: true, executed: false, status: 'busy', reason: 'Daemon has active turns, managed runs, or dispatch jobs.' };
  }
  if (dryRun) return { requested: true, executed: false, status: 'dry_run' };
  if (!db.isOpen || db.isTransaction) {
    return { requested: true, executed: false, status: 'busy', reason: 'Database is closed or inside an active transaction.' };
  }
  const sqliteBytesBefore = inspectSqliteFileSizes(db).sqliteBytes;
  db.exec('PRAGMA wal_checkpoint(TRUNCATE); VACUUM; PRAGMA shrink_memory;');
  const sqliteBytesAfter = inspectSqliteFileSizes(db).sqliteBytes;
  return { requested: true, executed: true, status: 'completed', sqliteBytesBefore, sqliteBytesAfter };
}

export async function runStoragePrune(input: RunStoragePruneInput): Promise<StoragePruneResult> {
  const options = input.options ?? {};
  const dryRun = options.dryRun ?? true;
  const nowMs = options.nowMs ?? Date.now();
  const stateDir = input.stateDir?.trim() || null;
  const activeSessionIds =
    (options.gcOrphanAgyBrains || options.gcOrphanClaudeArtifacts)
      ? collectReferencedExternalSessionIds(input.db, { activeOnly: true })
      : undefined;

  return {
    dryRun,
    ranAt: new Date(nowMs).toISOString(),
    ...(options.pruneStreamEvents ? { streamEvents: runStreamEventsScope(input.db, dryRun, options.retainStreamEvents) } : {}),
    ...(options.pruneTurnFileSnapshots ? { turnFileSnapshots: runTurnSnapshotsScope(input.db, dryRun, nowMs, options.retainSnapshotDays) } : {}),
    ...(options.pruneManagedHarnessPayloads ? { managedHarnessPayloads: runManagedRunsScope(input.db, dryRun, nowMs, options.retainRunDays) } : {}),
    ...(options.pruneMessageTrajectories ? { messageTrajectories: runMessageTrajectoriesScope(input.db, dryRun, nowMs, options) } : {}),
    ...(options.gcOrphanAgyBrains && stateDir
      ? {
          agyBrains: cleanupOrphanAgyBrainDirs({
            stateDir,
            activeExternalSessionIds: activeSessionIds,
            maxAgeDays: options.agyBrainMaxAgeDays ?? DEFAULT_AGY_BRAIN_MAX_AGE_DAYS,
            dryRun,
            nowMs,
          }),
        }
      : {}),
    ...(options.gcOrphanClaudeArtifacts && stateDir
      ? {
          claudeArtifacts: cleanupOrphanClaudeArtifacts({
            stateDir,
            protectedSessionIds: activeSessionIds,
            minAgeMs: options.claudeMinAgeDays !== undefined ? Math.max(0, options.claudeMinAgeDays) * MS_PER_DAY : DEFAULT_CLAUDE_ARTIFACT_MIN_AGE_MS,
            includeTranscripts: options.includeClaudeTranscripts ?? false,
            dryRun,
            nowMs,
          }),
        }
      : {}),
    ...(options.gcOrphanMediaBlobs ? { mediaBlobs: await runMediaBlobsScope(input.mediaService, dryRun) } : {}),
    ...(options.vacuum ? { vacuum: runVacuumScope(input.db, dryRun, input.isBusy) } : {}),
  };
}
