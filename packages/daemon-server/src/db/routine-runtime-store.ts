/**
 * Purpose: Sidecar SQLite persistence for routine destination modes, cwd, model/effort overrides, and auto-created conversation pointers.
 * Context: Rebuilds legacy routines FK constraints idempotently so fresh/persistent routines store empty conversation_id cleanly.
 * Exports/Usage: Export RoutineRuntimeStore and StoredRoutineRuntimeMeta from './db/routine-runtime-store.ts'.
 * Prerequisites: Node >= 22.18.0 built-in node:sqlite (DatabaseSync), @multiagent/agent-bridge/contracts, and ../contracts.ts.
 */
import type { DatabaseSync, SQLOutputValue } from 'node:sqlite';
import type { EffortLevel } from '@multiagent/agent-bridge/contracts';
import type { RoutineRecord, RoutineRunMode } from '../contracts.ts';

type SqlRow = Record<string, SQLOutputValue>;

const ROUTINE_RUNTIME_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS routine_runtime_configs (
  routine_id TEXT PRIMARY KEY REFERENCES routines(id) ON DELETE CASCADE,
  run_mode TEXT NOT NULL DEFAULT 'bound',
  cwd TEXT,
  model_override TEXT,
  effort_level TEXT,
  auto_conversation_id TEXT,
  updated_at TEXT NOT NULL
);
`;

const REBUILD_ROUTINES_WITHOUT_FK_SQL = `
BEGIN IMMEDIATE;
DROP TABLE IF EXISTS routines_v2;
CREATE TABLE routines_v2 (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  partner_id TEXT NOT NULL,
  harness TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  thread_id TEXT,
  prompt TEXT NOT NULL,
  schedule_kind TEXT NOT NULL,
  interval_ms INTEGER,
  cron_expr TEXT,
  enabled INTEGER NOT NULL DEFAULT 1,
  persistent_session INTEGER NOT NULL DEFAULT 0,
  silent_when_idle INTEGER NOT NULL DEFAULT 1,
  last_run_at TEXT,
  next_run_at TEXT,
  last_status TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
INSERT INTO routines_v2 (
  id, name, partner_id, harness, conversation_id, thread_id, prompt,
  schedule_kind, interval_ms, cron_expr, enabled, persistent_session,
  silent_when_idle, last_run_at, next_run_at, last_status, created_at, updated_at
)
SELECT
  id, name, partner_id, harness, conversation_id, thread_id, prompt,
  schedule_kind, interval_ms, cron_expr, enabled, persistent_session,
  silent_when_idle, last_run_at, next_run_at, last_status, created_at, updated_at
FROM routines;
DROP TABLE routines;
ALTER TABLE routines_v2 RENAME TO routines;
COMMIT;
`;

export interface StoredRoutineRuntimeMeta {
  readonly routineId: string;
  readonly runMode: RoutineRunMode;
  readonly cwd: string | null;
  readonly modelOverride: string | null;
  readonly effortLevel: EffortLevel | null;
  readonly autoConversationId: string | null;
  readonly updatedAt: string;
}

export interface UpsertRoutineRuntimeInput {
  readonly runMode?: RoutineRunMode;
  readonly cwd?: string | null;
  readonly modelOverride?: string | null;
  readonly effortLevel?: EffortLevel | null;
  readonly autoConversationId?: string | null;
  readonly updatedAt?: string;
}

function migrateRoutinesForeignKeysIfNeeded(db: DatabaseSync): void {
  const fkRows = db.prepare('PRAGMA foreign_key_list(routines)').all() as Array<{ from?: string }>;
  const hasConvFk = fkRows.some((r) => r.from === 'conversation_id' || r.from === 'thread_id');
  if (!hasConvFk) return;
  db.exec('PRAGMA foreign_keys = OFF;');
  try {
    db.exec(REBUILD_ROUTINES_WITHOUT_FK_SQL);
  } catch (error) {
    try {
      db.exec('ROLLBACK;');
    } catch {
      // Ignore rollback errors if transaction already aborted.
    }
    throw error;
  } finally {
    db.exec('PRAGMA foreign_keys = ON;');
  }
}

function parseRunMode(raw: SQLOutputValue | undefined): RoutineRunMode {
  if (raw === 'persistent' || raw === 'fresh') return raw;
  return 'bound';
}

function asNullableText(raw: SQLOutputValue | undefined): string | null {
  return typeof raw === 'string' && raw.length > 0 ? raw : null;
}

function mergeNullableText(incoming: string | null | undefined, previous: string | null | undefined): string | null {
  if (incoming === undefined) return previous ?? null;
  if (incoming === null) return null;
  const trimmed = incoming.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function mapRuntimeRow(row: SqlRow): StoredRoutineRuntimeMeta {
  return {
    routineId: String(row.routine_id ?? ''),
    runMode: parseRunMode(row.run_mode),
    cwd: asNullableText(row.cwd),
    modelOverride: asNullableText(row.model_override),
    effortLevel: asNullableText(row.effort_level) as EffortLevel | null,
    autoConversationId: asNullableText(row.auto_conversation_id),
    updatedAt: String(row.updated_at ?? ''),
  };
}

function mergeRuntimeMeta(routine: RoutineRecord, meta?: StoredRoutineRuntimeMeta): RoutineRecord {
  if (!meta) {
    return { ...routine, runMode: routine.runMode ?? 'bound' };
  }
  return {
    ...routine,
    runMode: meta.runMode,
    cwd: meta.cwd,
    modelOverride: meta.modelOverride,
    effortLevel: meta.effortLevel,
    autoConversationId: meta.autoConversationId,
  };
}

export class RoutineRuntimeStore {
  readonly #db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.#db = db;
    migrateRoutinesForeignKeysIfNeeded(db);
    this.#db.exec(ROUTINE_RUNTIME_SCHEMA_SQL);
  }

  get(routineId: string): StoredRoutineRuntimeMeta | undefined {
    const row = this.#db
      .prepare('SELECT * FROM routine_runtime_configs WHERE routine_id = ?')
      .get(routineId) as SqlRow | undefined;
    return row ? mapRuntimeRow(row) : undefined;
  }

  listMap(): Map<string, StoredRoutineRuntimeMeta> {
    const rows = this.#db.prepare('SELECT * FROM routine_runtime_configs').all() as SqlRow[];
    const result = new Map<string, StoredRoutineRuntimeMeta>();
    for (const row of rows) {
      const meta = mapRuntimeRow(row);
      if (meta.routineId) result.set(meta.routineId, meta);
    }
    return result;
  }

  upsert(routineId: string, input: UpsertRoutineRuntimeInput): StoredRoutineRuntimeMeta {
    const prev = this.get(routineId);
    const runMode: RoutineRunMode = input.runMode ?? prev?.runMode ?? 'bound';
    const cwd = mergeNullableText(input.cwd, prev?.cwd);
    const modelOverride = mergeNullableText(input.modelOverride, prev?.modelOverride);
    const effortLevel = mergeNullableText(input.effortLevel, prev?.effortLevel);
    const autoConversationId = mergeNullableText(input.autoConversationId, prev?.autoConversationId);
    const updatedAt = input.updatedAt ?? new Date().toISOString();

    this.#db.prepare(
      `INSERT INTO routine_runtime_configs (
         routine_id, run_mode, cwd, model_override, effort_level, auto_conversation_id, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(routine_id) DO UPDATE SET
         run_mode = excluded.run_mode,
         cwd = excluded.cwd,
         model_override = excluded.model_override,
         effort_level = excluded.effort_level,
         auto_conversation_id = excluded.auto_conversation_id,
         updated_at = excluded.updated_at`,
    ).run(routineId, runMode, cwd, modelOverride, effortLevel, autoConversationId, updatedAt);
    return this.get(routineId)!;
  }

  hydrate(routine: RoutineRecord): RoutineRecord {
    return mergeRuntimeMeta(routine, this.get(routine.id));
  }

  hydrateAll(routines: readonly RoutineRecord[]): RoutineRecord[] {
    const metaMap = this.listMap();
    return routines.map((routine) => mergeRuntimeMeta(routine, metaMap.get(routine.id)));
  }
}
