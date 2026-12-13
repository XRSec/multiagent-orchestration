/**
 * Purpose: Idempotent SQLite DDL initialization for Track T104 media_blobs and media_refs tables.
 * Context: Called from db/schema.ts initializeDatabase to keep schema.ts within the <= 500L line budget.
 * Exports/Usage: Export ensureMediaTables from './db/media-store.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly) with built-in node:sqlite (DatabaseSync).
 */
import type { DatabaseSync } from 'node:sqlite';

export const MEDIA_LEDGER_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS media_blobs (
  hash TEXT PRIMARY KEY,
  ext TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  bytes INTEGER NOT NULL,
  width INTEGER,
  height INTEGER,
  label TEXT,
  created_at TEXT NOT NULL,
  last_accessed_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS media_refs (
  id TEXT PRIMARY KEY,
  hash TEXT NOT NULL REFERENCES media_blobs(hash) ON DELETE CASCADE,
  ref_kind TEXT NOT NULL,
  ref_id TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_media_refs_unique
  ON media_refs(hash, ref_kind, ref_id);

CREATE INDEX IF NOT EXISTS idx_media_refs_target
  ON media_refs(ref_kind, ref_id);
`;

export function ensureMediaTables(db: DatabaseSync): void {
  db.exec(MEDIA_LEDGER_SCHEMA_SQL);
}
