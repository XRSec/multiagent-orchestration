/**
 * Purpose: Shared idempotent SQLite column migration and JSON codec helpers for HarnessLaunchCommand persistence.
 * Context: Used by schema.ts, blackboard-schema.ts, sqlite-store.ts, companion-session-store.ts, and managed-harness-store.ts.
 * Exports/Usage: Export ensureLaunchCommandColumn, parseLaunchCommandJson, and serializeLaunchCommand.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly) with built-in node:sqlite (DatabaseSync).
 */
import type { DatabaseSync } from 'node:sqlite';
import type { HarnessLaunchCommand } from '@multiagent/agent-bridge/contracts';

export type LaunchCommandTableName =
  | 'partner_thread_sessions'
  | 'companion_sessions'
  | 'managed_harness_runs';

export function ensureLaunchCommandColumn(db: DatabaseSync, tableName: LaunchCommandTableName): void {
  const cols = db.prepare(`PRAGMA table_info(${tableName})`).all() as Array<{ name?: string }>;
  if (!cols.some((c) => c.name === 'launch_command_json')) {
    db.exec(`ALTER TABLE ${tableName} ADD COLUMN launch_command_json TEXT;`);
  }
}

export function parseLaunchCommandJson(raw: unknown): HarnessLaunchCommand | null {
  if (typeof raw !== 'string' || raw.trim().length === 0) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object') return null;
    const candidate = parsed as Partial<HarnessLaunchCommand>;
    if (
      typeof candidate.command !== 'string' ||
      !Array.isArray(candidate.args) ||
      typeof candidate.displayCommand !== 'string' ||
      typeof candidate.cwd !== 'string' ||
      typeof candidate.capturedAt !== 'string'
    ) {
      return null;
    }
    return candidate as HarnessLaunchCommand;
  } catch {
    return null;
  }
}

export function serializeLaunchCommand(cmd: HarnessLaunchCommand | null | undefined): string | null {
  return cmd ? JSON.stringify(cmd) : null;
}
