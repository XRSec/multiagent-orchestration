/**
 * Purpose: Idempotent SQLite column migration and upsert helpers for sticky AGY account binding.
 * Context: Used by schema.ts and sqlite-store.ts for partner_thread_sessions.agy_account_id persistence.
 * Exports/Usage: Export ensureAgyAccountColumn, resolveScopeAgyAccountId, and UPSERT_PARTNER_SCOPE_SESSION_SQL.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly) with built-in node:sqlite (DatabaseSync).
 */
import type { DatabaseSync } from 'node:sqlite';
import type { HarnessId } from '@multiagent/agent-bridge/contracts';

export function ensureAgyAccountColumn(db: DatabaseSync, tableName: string): void {
  const cols = db.prepare(`PRAGMA table_info(${tableName})`).all() as Array<{ name?: string }>;
  if (!cols.some((c) => c.name === 'agy_account_id')) {
    db.exec(`ALTER TABLE ${tableName} ADD COLUMN agy_account_id TEXT;`);
  }
}

export function resolveScopeAgyAccountId(
  harness: HarnessId,
  agyAccountId: string | null | undefined,
): string | null {
  return harness === 'agy' ? (agyAccountId ?? null) : null;
}

export const UPSERT_PARTNER_SCOPE_SESSION_SQL = `INSERT INTO partner_thread_sessions (
  scope_key, conversation_id, thread_id, partner_id, harness,
  daemon_session_id, external_session_id, agy_account_id,
  runtime_epoch_sha256, launch_command_json, updated_at
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT(scope_key) DO UPDATE SET
  harness = excluded.harness,
  daemon_session_id = excluded.daemon_session_id,
  external_session_id = COALESCE(excluded.external_session_id, partner_thread_sessions.external_session_id),
  agy_account_id = CASE
    WHEN excluded.harness <> 'agy' THEN NULL
    ELSE COALESCE(excluded.agy_account_id, partner_thread_sessions.agy_account_id)
  END,
  runtime_epoch_sha256 = excluded.runtime_epoch_sha256,
  launch_command_json = COALESCE(excluded.launch_command_json, partner_thread_sessions.launch_command_json),
  updated_at = excluded.updated_at`;
