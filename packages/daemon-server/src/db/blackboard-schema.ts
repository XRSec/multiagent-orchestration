/**
 * Purpose: Idempotent SQLite DDL migration for the Group Blackboard tables and partner cursors.
 * Context: Split out from ./schema.ts to keep schema modules under 500 lines while sharing WAL initialization.
 * Exports/Usage: Export BLACKBOARD_SCHEMA_SQL and initializeBlackboardSchema from './blackboard-schema.ts'.
 * Prerequisites: Node >= 22.18.0 with built-in node:sqlite (DatabaseSync).
 */
import { existsSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import { ensureLaunchCommandColumn } from './launch-command-column.ts';

export const BLACKBOARD_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS group_blackboard_entries (
  id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL,
  thread_id TEXT,
  entry_seq INTEGER NOT NULL,
  actor_id TEXT NOT NULL,
  summary TEXT NOT NULL,
  cwd TEXT,
  fact TEXT,
  inferred_intent TEXT,
  raw_message_id TEXT,
  raw_bytes INTEGER NOT NULL DEFAULT 0,
  touched_files_json TEXT NOT NULL DEFAULT '[]',
  archived INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  UNIQUE(conversation_id, entry_seq)
);

CREATE INDEX IF NOT EXISTS idx_gb_entries_conv_archived_seq
  ON group_blackboard_entries(conversation_id, archived, entry_seq);

CREATE TABLE IF NOT EXISTS group_blackboard_digests (
  id TEXT PRIMARY KEY,
  scope_type TEXT NOT NULL,
  conversation_id TEXT NOT NULL DEFAULT '',
  key_id TEXT NOT NULL,
  content TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  superseded_by TEXT,
  updated_at TEXT NOT NULL,
  UNIQUE(scope_type, conversation_id, key_id)
);

CREATE INDEX IF NOT EXISTS idx_gb_digests_scope_status
  ON group_blackboard_digests(scope_type, conversation_id, status);

CREATE TABLE IF NOT EXISTS partner_group_cursors (
  conversation_id TEXT NOT NULL,
  thread_id TEXT,
  partner_id TEXT NOT NULL,
  last_seen_entry_seq INTEGER NOT NULL DEFAULT 0,
  lease_epoch INTEGER NOT NULL DEFAULT 0,
  last_turn_at_ms INTEGER NOT NULL DEFAULT 0,
  estimated_tokens INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (conversation_id, partner_id)
);

CREATE TABLE IF NOT EXISTS session_epochs (
  id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL,
  thread_id TEXT,
  partner_id TEXT NOT NULL,
  epoch_no INTEGER NOT NULL,
  external_session_id TEXT,
  harness TEXT,
  context_tokens INTEGER NOT NULL DEFAULT 0,
  start_entry_seq INTEGER NOT NULL DEFAULT 0,
  end_entry_seq INTEGER,
  handoff_packet_json TEXT,
  status TEXT NOT NULL DEFAULT 'active',
  created_at TEXT NOT NULL,
  closed_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_session_epochs_conv_partner_status
  ON session_epochs(conversation_id, partner_id, status, epoch_no DESC);

CREATE INDEX IF NOT EXISTS idx_session_epochs_external_session
  ON session_epochs(external_session_id);

CREATE TABLE IF NOT EXISTS companion_sessions (
  conversation_id TEXT PRIMARY KEY,
  daemon_session_id TEXT NOT NULL,
  external_session_id TEXT,
  harness TEXT NOT NULL,
  model TEXT,
  cumulative_tokens INTEGER NOT NULL DEFAULT 0,
  launch_command_json TEXT,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS group_blackboard_affairs (
  id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL,
  affair_key TEXT NOT NULL,
  status TEXT NOT NULL,
  title TEXT NOT NULL,
  outcome TEXT,
  owner TEXT,
  assignee TEXT,
  workflow_run_id TEXT,
  stage TEXT,
  depends_on_json TEXT NOT NULL DEFAULT '[]',
  from_entries_json TEXT NOT NULL DEFAULT '[]',
  files_json TEXT NOT NULL DEFAULT '[]',
  revision INTEGER NOT NULL DEFAULT 1,
  verdict TEXT NOT NULL DEFAULT 'pending',
  deliverables_json TEXT NOT NULL DEFAULT '[]',
  evidence_json TEXT NOT NULL DEFAULT '[]',
  updated_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE(conversation_id, affair_key)
);

CREATE INDEX IF NOT EXISTS idx_group_blackboard_affairs_conv_status
  ON group_blackboard_affairs(conversation_id, status, updated_at DESC);

CREATE TABLE IF NOT EXISTS group_workflows (
  id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  enabled INTEGER NOT NULL DEFAULT 1,
  activation_hint TEXT,
  stages_json TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS group_workflow_runs (
  run_id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL,
  workflow_id TEXT NOT NULL,
  workflow_name TEXT NOT NULL,
  status TEXT NOT NULL,
  current_stage_id TEXT,
  affair_id TEXT,
  stages_json TEXT NOT NULL,
  stage_states_json TEXT NOT NULL,
  activated_by TEXT NOT NULL,
  started_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  completed_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_group_workflow_runs_conv_updated
  ON group_workflow_runs(conversation_id, updated_at DESC);
`;

const ENTRY_MIGRATION_COLUMNS: ReadonlyArray<readonly [string, string]> = [
  ['thread_id', 'TEXT'],
  ['cwd', 'TEXT'],
  ['fact', 'TEXT'],
  ['inferred_intent', 'TEXT'],
  ['payload_json', 'TEXT'],
  ['affair_id', 'TEXT'],
  ['topic', 'TEXT'],
  ['sub_index', 'INTEGER NOT NULL DEFAULT 0'],
];

const AFFAIR_MIGRATION_COLUMNS: ReadonlyArray<readonly [string, string]> = [
  ['revision', 'INTEGER NOT NULL DEFAULT 1'],
  ['verdict', "TEXT NOT NULL DEFAULT 'pending'"],
  ['deliverables_json', "TEXT NOT NULL DEFAULT '[]'"],
  ['evidence_json', "TEXT NOT NULL DEFAULT '[]'"],
];

function ensureMissingColumns(
  db: DatabaseSync,
  tableName: string,
  columns: ReadonlyArray<readonly [string, string]>,
): void {
  const rows = db.prepare(`PRAGMA table_info(${tableName})`).all() as Array<{ name?: string }>;
  const existing = new Set(rows.map((c) => c.name));
  for (const [colName, colDef] of columns) {
    if (!existing.has(colName)) {
      db.exec(`ALTER TABLE ${tableName} ADD COLUMN ${colName} ${colDef};`);
    }
  }
}

function installBlackboardTables(db: DatabaseSync): void {
  db.exec(BLACKBOARD_SCHEMA_SQL);
  ensureMissingColumns(db, 'group_blackboard_entries', ENTRY_MIGRATION_COLUMNS);
  ensureMissingColumns(db, 'group_blackboard_affairs', AFFAIR_MIGRATION_COLUMNS);
  ensureMissingColumns(db, 'session_epochs', [['harness', 'TEXT'], ['thread_id', 'TEXT']]);
  ensureMissingColumns(db, 'partner_group_cursors', [['thread_id', 'TEXT']]);
  ensureLaunchCommandColumn(db, 'companion_sessions');
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_bb_entries_thread_seq ON group_blackboard_entries(conversation_id, thread_id, entry_seq);
    CREATE INDEX IF NOT EXISTS idx_epochs_thread_status ON session_epochs(conversation_id, partner_id, thread_id, status, epoch_no DESC);
    CREATE INDEX IF NOT EXISTS idx_cursors_thread_lease ON partner_group_cursors(conversation_id, thread_id, lease_epoch);
  `);
  db.exec(
    'CREATE INDEX IF NOT EXISTS idx_blackboard_entries_cwd_created ON group_blackboard_entries(cwd, created_at DESC);',
  );
}

function backupLegacyBlackboard(db: DatabaseSync) {
  const file = db.prepare('PRAGMA database_list').all().find((row) => row.name === 'main')?.file;
  if (typeof file !== 'string' || !file) return;
  const tables = ['session_epochs', 'group_blackboard_entries', 'partner_group_cursors'];
  const legacy = tables.some((name) => {
    const columns = db.prepare(`PRAGMA table_info(${name})`).all();
    return columns.length > 0 && !columns.some((c) => c.name === 'thread_id');
  });
  if (!legacy) return;
  const stamp = new Date().toISOString().slice(0, 19).replace(/[-:]/g, '').replace('T', '-');
  const backup = `${file}.bak.${stamp}`;
  const destination = existsSync(backup) ? `${backup}.${Date.now()}` : backup;
  db.prepare('VACUUM INTO ?').run(destination);
}

export function initializeBlackboardSchema(db: DatabaseSync): void {
  if (db.isTransaction) return installBlackboardTables(db);
  backupLegacyBlackboard(db);
  db.exec('BEGIN IMMEDIATE');
  try {
    installBlackboardTables(db);
    db.exec('COMMIT');
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw error;
  }
}
