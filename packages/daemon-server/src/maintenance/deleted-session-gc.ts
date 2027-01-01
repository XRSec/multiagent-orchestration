/**
 * Purpose: DB-backed external session reference collectors and exclusive orphan artifact cleanup on permanent conversation delete.
 * Context: Prevents leaked AGY brain/<id> and Claude tool-results/ dirs while preserving shared sessions and Usage Analytics logs.
 * Exports/Usage: Export collectConversationExternalSessionIds, collectReferencedExternalSessionIds, and cleanupExclusiveDeletedSessionArtifacts.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), node:sqlite, node:fs, node:path, ../blackboard/thread-scope-helpers.ts.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { matchesCompanionScopeKey } from '../blackboard/thread-scope-helpers.ts';
import {
  isSafeArtifactSegment,
  removeClaudeToolResultsForSessions,
  resolveStrictlyInsideDir,
} from './claude-orphan-gc.ts';

function listTableNames(db: DatabaseSync): Set<string> {
  const rows = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name?: unknown }>;
  return new Set(rows.map((r) => String(r.name ?? '')).filter(Boolean));
}

function addSafeSessionId(out: Set<string>, raw: unknown): void {
  if (typeof raw !== 'string') return;
  const trimmed = raw.trim();
  if (trimmed && isSafeArtifactSegment(trimmed)) out.add(trimmed);
}

function collectQuerySessionIds(db: DatabaseSync, sql: string, ...args: string[]): Set<string> {
  const out = new Set<string>();
  const rows = db.prepare(sql).all(...args) as Array<{ external_session_id?: unknown }>;
  for (const row of rows) addSafeSessionId(out, row.external_session_id);
  return out;
}

export function collectConversationExternalSessionIds(db: DatabaseSync, conversationId: string): Set<string> {
  const out = new Set<string>();
  if (!db.isOpen) return out;
  const tables = listTableNames(db);
  if (tables.has('partner_thread_sessions')) {
    for (const id of collectQuerySessionIds(db, 'SELECT external_session_id FROM partner_thread_sessions WHERE conversation_id = ? AND external_session_id IS NOT NULL', conversationId)) out.add(id);
  }
  if (tables.has('session_epochs')) {
    for (const id of collectQuerySessionIds(db, 'SELECT external_session_id FROM session_epochs WHERE conversation_id = ? AND external_session_id IS NOT NULL', conversationId)) out.add(id);
  }
  if (tables.has('managed_harness_runs')) {
    for (const id of collectQuerySessionIds(db, 'SELECT external_session_id FROM managed_harness_runs WHERE parent_conversation_id = ? AND external_session_id IS NOT NULL', conversationId)) out.add(id);
  }
  if (tables.has('companion_sessions')) {
    const rows = db.prepare('SELECT conversation_id, external_session_id FROM companion_sessions WHERE external_session_id IS NOT NULL').all() as Array<{ conversation_id?: unknown; external_session_id?: unknown }>;
    for (const row of rows) {
      if (typeof row.conversation_id === 'string' && matchesCompanionScopeKey(row.conversation_id, conversationId)) {
        addSafeSessionId(out, row.external_session_id);
      }
    }
  }
  return out;
}

export function collectReferencedExternalSessionIds(db: DatabaseSync, options?: { readonly activeOnly?: boolean }): Set<string> {
  const out = new Set<string>();
  if (!db.isOpen) return out;
  const activeOnly = options?.activeOnly ?? false;
  const tables = listTableNames(db);
  if (tables.has('partner_thread_sessions')) {
    for (const id of collectQuerySessionIds(db, 'SELECT external_session_id FROM partner_thread_sessions WHERE external_session_id IS NOT NULL')) out.add(id);
  }
  if (tables.has('session_epochs')) {
    const sql = activeOnly
      ? "SELECT external_session_id FROM session_epochs WHERE status = 'active' AND external_session_id IS NOT NULL"
      : 'SELECT external_session_id FROM session_epochs WHERE external_session_id IS NOT NULL';
    for (const id of collectQuerySessionIds(db, sql)) out.add(id);
  }
  if (tables.has('companion_sessions')) {
    for (const id of collectQuerySessionIds(db, 'SELECT external_session_id FROM companion_sessions WHERE external_session_id IS NOT NULL')) out.add(id);
  }
  if (tables.has('managed_harness_runs')) {
    const sql = activeOnly
      ? "SELECT external_session_id FROM managed_harness_runs WHERE status IN ('running', 'starting', 'queued') AND external_session_id IS NOT NULL"
      : 'SELECT external_session_id FROM managed_harness_runs WHERE external_session_id IS NOT NULL';
    for (const id of collectQuerySessionIds(db, sql)) out.add(id);
  }
  return out;
}

function listAgyBrainRoots(stateDir: string): string[] {
  const roots: string[] = [];
  const seen = new Set<string>();
  const addDir = (dirPath: string) => {
    const resolved = path.resolve(dirPath);
    if (seen.has(resolved)) return;
    try {
      if (fs.lstatSync(resolved).isSymbolicLink() || !fs.statSync(resolved).isDirectory()) return;
      seen.add(resolved);
      roots.push(fs.realpathSync(resolved));
    } catch { /* ignore */ }
  };
  const agyDir = path.join(path.resolve(stateDir), 'engines', 'antigravity');
  const accountsDir = path.join(agyDir, 'accounts');
  try {
    for (const entry of fs.readdirSync(accountsDir, { withFileTypes: true })) {
      if (entry.isDirectory() && isSafeArtifactSegment(entry.name)) {
        addDir(path.join(accountsDir, entry.name, '.gemini', 'antigravity-cli', 'brain'));
      }
    }
  } catch { /* ignore */ }
  addDir(path.join(agyDir, 'api-home', '.gemini', 'antigravity-cli', 'brain'));
  addDir(path.join(agyDir, 'home', '.gemini', 'antigravity-cli', 'brain'));
  return roots;
}

function readSubagentDescriptorChildIds(realBrainRoot: string, realSessionDir: string): string[] {
  const subDir = resolveStrictlyInsideDir(realBrainRoot, path.join(realSessionDir, '.system_generated', 'subagents'));
  if (!subDir) return [];
  let files: fs.Dirent[];
  try { files = fs.readdirSync(subDir, { withFileTypes: true }); } catch { return []; }
  const out: string[] = [];
  for (const file of files) {
    if (!file.isFile() || !file.name.endsWith('.json')) continue;
    const full = resolveStrictlyInsideDir(realBrainRoot, path.join(subDir, file.name));
    if (!full) continue;
    try {
      const parsed = JSON.parse(fs.readFileSync(full, 'utf8')) as { conversationId?: unknown };
      if (typeof parsed.conversationId === 'string' && isSafeArtifactSegment(parsed.conversationId)) {
        out.push(parsed.conversationId.trim());
      }
    } catch { /* ignore */ }
  }
  return out;
}

function expandProtectedAgyIds(roots: readonly string[], survivingIds: ReadonlySet<string>): Set<string> {
  const protectedIds = new Set<string>(survivingIds);
  for (const realRoot of roots) {
    for (const id of survivingIds) {
      if (!isSafeArtifactSegment(id)) continue;
      const realDir = resolveStrictlyInsideDir(realRoot, path.join(realRoot, id));
      if (!realDir) continue;
      for (const childId of readSubagentDescriptorChildIds(realRoot, realDir)) protectedIds.add(childId);
    }
  }
  return protectedIds;
}

function removeExclusiveAgyBrains(stateDir: string, exclusiveIds: ReadonlySet<string>, survivingIds: ReadonlySet<string>): number {
  const roots = listAgyBrainRoots(stateDir);
  if (roots.length === 0) return 0;
  const protectedIds = expandProtectedAgyIds(roots, survivingIds);
  let removed = 0;
  for (const realRoot of roots) {
    for (const id of exclusiveIds) {
      if (protectedIds.has(id) || !isSafeArtifactSegment(id)) continue;
      const realTarget = resolveStrictlyInsideDir(realRoot, path.join(realRoot, id));
      if (!realTarget) continue;
      const childIds = readSubagentDescriptorChildIds(realRoot, realTarget);
      try { fs.rmSync(realTarget, { recursive: true, force: true }); removed += 1; } catch { /* ignore */ }
      for (const childId of childIds) {
        if (protectedIds.has(childId) || !isSafeArtifactSegment(childId)) continue;
        const childTarget = resolveStrictlyInsideDir(realRoot, path.join(realRoot, childId));
        if (!childTarget) continue;
        try { fs.rmSync(childTarget, { recursive: true, force: true }); removed += 1; } catch { /* ignore */ }
      }
    }
  }
  return removed;
}

export function cleanupExclusiveDeletedSessionArtifacts(
  db: DatabaseSync,
  stateDir: string,
  candidateSessionIds: ReadonlySet<string>,
): { readonly removedAgyBrainDirs: number; readonly removedClaudeToolResultDirs: number } {
  if (candidateSessionIds.size === 0) return { removedAgyBrainDirs: 0, removedClaudeToolResultDirs: 0 };
  try {
    const survivingIds = collectReferencedExternalSessionIds(db, { activeOnly: false });
    const exclusiveIds = new Set<string>();
    for (const id of candidateSessionIds) {
      if (isSafeArtifactSegment(id) && !survivingIds.has(id)) exclusiveIds.add(id);
    }
    if (exclusiveIds.size === 0) return { removedAgyBrainDirs: 0, removedClaudeToolResultDirs: 0 };
    const removedAgyBrainDirs = removeExclusiveAgyBrains(stateDir, exclusiveIds, survivingIds);
    const removedClaudeToolResultDirs = removeClaudeToolResultsForSessions(stateDir, exclusiveIds);
    return { removedAgyBrainDirs, removedClaudeToolResultDirs };
  } catch {
    return { removedAgyBrainDirs: 0, removedClaudeToolResultDirs: 0 };
  }
}
