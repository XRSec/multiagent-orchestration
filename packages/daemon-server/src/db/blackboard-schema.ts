/**
 * Purpose: Idempotent SQLite DDL migration for the Group Blackboard tables and partner cursors.
 * Context: Split out from ./schema.ts to keep schema modules under 500 lines while sharing WAL initialization.
 * Exports/Usage: Export BLACKBOARD_SCHEMA_SQL and initializeBlackboardSchema from './blackboard-schema.ts'.
 * Prerequisites: Node >= 22.18.0 with built-in node:sqlite (DatabaseSync).
 */
import type { DatabaseSync } from 'node:sqlite';
import { ensureLaunchCommandColumn } from './launch-command-column.ts';

export const BLACKBOARD_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS group_blackboard_entries (
  id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL,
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
`;

export function initializeBlackboardSchema(db: DatabaseSync): void {
  db.exec(BLACKBOARD_SCHEMA_SQL);
  const entryCols = db
    .prepare('PRAGMA table_info(group_blackboard_entries)')
    .all() as Array<{ name?: string }>;
  const existingNames = new Set(entryCols.map((c) => c.name));
  if (!existingNames.has('cwd')) {
    db.exec('ALTER TABLE group_blackboard_entries ADD COLUMN cwd TEXT;');
  }
  if (!existingNames.has('fact')) {
    db.exec('ALTER TABLE group_blackboard_entries ADD COLUMN fact TEXT;');
  }
  if (!existingNames.has('inferred_intent')) {
    db.exec('ALTER TABLE group_blackboard_entries ADD COLUMN inferred_intent TEXT;');
  }
  const epochCols = db
    .prepare('PRAGMA table_info(session_epochs)')
    .all() as Array<{ name?: string }>;
  const existingEpochNames = new Set(epochCols.map((c) => c.name));
  if (!existingEpochNames.has('harness')) {
    db.exec('ALTER TABLE session_epochs ADD COLUMN harness TEXT;');
  }
  ensureLaunchCommandColumn(db, 'companion_sessions');
  db.exec(
    'CREATE INDEX IF NOT EXISTS idx_blackboard_entries_cwd_created ON group_blackboard_entries(cwd, created_at DESC);',
  );
}
