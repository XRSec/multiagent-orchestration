/**
 * Purpose: Sidecar SQLite persistence for deterministic script routine configurations and latest script outputs.
 * Context: Extends routines without modifying frozen 494L sqlite-store.ts or schema.ts; cascades on routine deletion.
 * Exports/Usage: Export RoutineScriptStore and StoredRoutineScriptMeta from './db/routine-script-store.ts'.
 * Prerequisites: Node >= 22.18.0 built-in node:sqlite (DatabaseSync) and ../contracts.ts.
 */
import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import type { RoutineExecutionMode, RoutineRecord, RoutineScriptConfig } from '../contracts.ts';

type SqlRow = Record<string, SQLInputValue>;

const DEFAULT_SCRIPT_TIMEOUT_MS = 30_000;
const MIN_SCRIPT_TIMEOUT_MS = 100;
const MAX_SCRIPT_TIMEOUT_MS = 300_000;

const ROUTINE_SCRIPT_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS routine_script_configs (
  routine_id TEXT PRIMARY KEY REFERENCES routines(id) ON DELETE CASCADE,
  execution_mode TEXT NOT NULL DEFAULT 'llm',
  script_command TEXT NOT NULL DEFAULT '',
  script_timeout_ms INTEGER NOT NULL DEFAULT 30000,
  escalate_on_non_zero INTEGER NOT NULL DEFAULT 1,
  escalate_pattern TEXT,
  last_exit_code INTEGER,
  last_output_tail TEXT,
  updated_at TEXT NOT NULL
);
`;

export interface StoredRoutineScriptMeta {
  readonly routineId: string;
  readonly executionMode: RoutineExecutionMode;
  readonly scriptConfig?: RoutineScriptConfig;
  readonly lastExitCode: number | null;
  readonly lastOutputTail: string | null;
  readonly updatedAt: string;
}

function normalizeTimeoutMs(timeoutMs?: number): number {
  if (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs)) {
    return DEFAULT_SCRIPT_TIMEOUT_MS;
  }
  return Math.max(MIN_SCRIPT_TIMEOUT_MS, Math.min(MAX_SCRIPT_TIMEOUT_MS, Math.trunc(timeoutMs)));
}

function buildScriptConfigFromRow(row: SqlRow): RoutineScriptConfig | undefined {
  const command = typeof row.script_command === 'string' ? row.script_command : '';
  if (command.trim().length === 0) return undefined;
  const pattern = typeof row.escalate_pattern === 'string' ? row.escalate_pattern : '';
  const rawTimeout = typeof row.script_timeout_ms === 'number' ? row.script_timeout_ms : undefined;
  return {
    command,
    timeoutMs: normalizeTimeoutMs(rawTimeout),
    escalateOnNonZero: Number(row.escalate_on_non_zero ?? 1) === 1,
    ...(pattern ? { escalatePattern: pattern } : {}),
  };
}

function mapScriptConfigRow(row: SqlRow): StoredRoutineScriptMeta {
  const mode: RoutineExecutionMode = row.execution_mode === 'script' ? 'script' : 'llm';
  const scriptConfig = buildScriptConfigFromRow(row);
  return {
    routineId: String(row.routine_id ?? ''),
    executionMode: mode,
    ...(scriptConfig ? { scriptConfig } : {}),
    lastExitCode: typeof row.last_exit_code === 'number' ? row.last_exit_code : null,
    lastOutputTail: typeof row.last_output_tail === 'string' ? row.last_output_tail : null,
    updatedAt: String(row.updated_at ?? ''),
  };
}

function mergeRoutineMeta(routine: RoutineRecord, meta?: StoredRoutineScriptMeta): RoutineRecord {
  if (!meta) {
    return { ...routine, executionMode: routine.executionMode ?? 'llm' };
  }
  return {
    ...routine,
    executionMode: meta.executionMode,
    ...(meta.scriptConfig ? { scriptConfig: meta.scriptConfig } : {}),
    lastExitCode: meta.lastExitCode,
    lastOutputTail: meta.lastOutputTail,
  };
}

export class RoutineScriptStore {
  readonly #db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.#db = db;
    this.#db.exec(ROUTINE_SCRIPT_SCHEMA_SQL);
  }

  get(routineId: string): StoredRoutineScriptMeta | undefined {
    const row = this.#db.prepare('SELECT * FROM routine_script_configs WHERE routine_id = ?').get(routineId) as SqlRow | undefined;
    return row ? mapScriptConfigRow(row) : undefined;
  }

  listMap(): Map<string, StoredRoutineScriptMeta> {
    const rows = this.#db.prepare('SELECT * FROM routine_script_configs').all() as SqlRow[];
    const result = new Map<string, StoredRoutineScriptMeta>();
    for (const row of rows) {
      const meta = mapScriptConfigRow(row);
      if (meta.routineId) result.set(meta.routineId, meta);
    }
    return result;
  }

  upsert(
    routineId: string,
    input: { executionMode?: RoutineExecutionMode; scriptConfig?: RoutineScriptConfig; updatedAt?: string },
  ): StoredRoutineScriptMeta {
    const prev = this.get(routineId);
    const executionMode: RoutineExecutionMode = input.executionMode ?? prev?.executionMode ?? 'llm';
    const nextConfig = input.scriptConfig ?? prev?.scriptConfig;
    const command = nextConfig?.command ?? '';
    const timeoutMs = normalizeTimeoutMs(nextConfig?.timeoutMs);
    const escalateOnNonZero = nextConfig?.escalateOnNonZero !== false ? 1 : 0;
    const escalatePattern = nextConfig?.escalatePattern?.trim() ? nextConfig.escalatePattern.trim() : null;
    const updatedAt = input.updatedAt ?? new Date().toISOString();

    this.#db.prepare(
      `INSERT INTO routine_script_configs (
         routine_id, execution_mode, script_command, script_timeout_ms,
         escalate_on_non_zero, escalate_pattern, last_exit_code, last_output_tail, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, ?)
       ON CONFLICT(routine_id) DO UPDATE SET
         execution_mode = excluded.execution_mode,
         script_command = excluded.script_command,
         script_timeout_ms = excluded.script_timeout_ms,
         escalate_on_non_zero = excluded.escalate_on_non_zero,
         escalate_pattern = excluded.escalate_pattern,
         updated_at = excluded.updated_at`,
    ).run(routineId, executionMode, command, timeoutMs, escalateOnNonZero, escalatePattern, updatedAt);
    return this.get(routineId)!;
  }

  recordRunResult(
    routineId: string,
    result: { exitCode: number | null; outputTail: string; updatedAt?: string },
  ): void {
    const updatedAt = result.updatedAt ?? new Date().toISOString();
    this.#db.prepare(
      `INSERT INTO routine_script_configs (
         routine_id, execution_mode, script_command, script_timeout_ms,
         escalate_on_non_zero, escalate_pattern, last_exit_code, last_output_tail, updated_at
       ) VALUES (?, 'script', '', ?, 1, NULL, ?, ?, ?)
       ON CONFLICT(routine_id) DO UPDATE SET
         last_exit_code = excluded.last_exit_code,
         last_output_tail = excluded.last_output_tail,
         updated_at = excluded.updated_at`,
    ).run(routineId, DEFAULT_SCRIPT_TIMEOUT_MS, result.exitCode, result.outputTail, updatedAt);
  }

  hydrate(routine: RoutineRecord): RoutineRecord {
    return mergeRoutineMeta(routine, this.get(routine.id));
  }

  hydrateAll(routines: readonly RoutineRecord[]): RoutineRecord[] {
    const metaMap = this.listMap();
    return routines.map((routine) => mergeRoutineMeta(routine, metaMap.get(routine.id)));
  }
}
