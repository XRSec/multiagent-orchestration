/**
 * Purpose: Realpath-confined garbage collector for orphan MBot Claude Code artifacts under <stateDir>/engines/claude/home/projects.
 * Context: Prunes expired unreferenced tool-results/ directories by default while preserving .jsonl transcripts for Usage Analytics unless opted in.
 * Exports/Usage: Export DEFAULT_CLAUDE_ARTIFACT_MIN_AGE_MS, resolveClaudeProjectsRoot, resolveStrictlyInsideDir, cleanupOrphanClaudeArtifacts, and removeClaudeToolResultsForSessions.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), node:fs, node:path.
 */
import fs from 'node:fs';
import path from 'node:path';

export const DEFAULT_CLAUDE_ARTIFACT_MIN_AGE_MS = 7 * 86_400_000;
const MAX_WALK_DEPTH = 8;
const MAX_MTIME_DEPTH = 4;

export interface CleanupOrphanClaudeArtifactsInput {
  readonly stateDir: string;
  readonly protectedSessionIds?: Iterable<string>;
  readonly minAgeMs?: number;
  readonly includeTranscripts?: boolean;
  readonly dryRun?: boolean;
  readonly nowMs?: number;
}

export interface OrphanClaudeArtifactCandidate {
  readonly kind: 'tool-results' | 'transcript' | 'session-dir';
  readonly sessionId: string | null;
  readonly fullPath: string;
  readonly ageMs: number;
  readonly sizeBytes: number;
  readonly deleted: boolean;
}

export interface CleanupOrphanClaudeArtifactsResult {
  readonly dryRun: boolean;
  readonly includeTranscripts: boolean;
  readonly projectsRoot: string;
  readonly scannedEntries: number;
  readonly preservedEntries: number;
  readonly artifacts: readonly OrphanClaudeArtifactCandidate[];
  readonly deletedCount: number;
  readonly reclaimedBytes: number;
}

export function isSafeArtifactSegment(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed || trimmed === '.' || trimmed === '..') return false;
  return !trimmed.includes('..') && !trimmed.includes('/') && !trimmed.includes('\\') && !trimmed.includes('\0');
}

export function resolveStrictlyInsideDir(realRoot: string, candidatePath: string): string | null {
  try {
    const lstat = fs.lstatSync(candidatePath);
    if (lstat.isSymbolicLink()) return null;
    const realTarget = fs.realpathSync(candidatePath);
    if (realTarget === realRoot) return null;
    return realTarget.startsWith(`${realRoot}${path.sep}`) ? realTarget : null;
  } catch {
    return null;
  }
}

export function resolveClaudeProjectsRoot(stateDir: string): string | null {
  const candidate = path.join(path.resolve(stateDir), 'engines', 'claude', 'home', 'projects');
  try {
    const lstat = fs.lstatSync(candidate);
    if (lstat.isSymbolicLink() || !lstat.isDirectory()) return null;
    return fs.realpathSync(candidate);
  } catch {
    return null;
  }
}

function measureDirBytes(dirPath: string, depth = 0): number {
  if (depth > MAX_WALK_DEPTH) return 0;
  let total = 0;
  let entries: fs.Dirent[];
  try { entries = fs.readdirSync(dirPath, { withFileTypes: true }); } catch { return 0; }
  for (const entry of entries) {
    const full = path.join(dirPath, entry.name);
    try {
      const lstat = fs.lstatSync(full);
      if (lstat.isSymbolicLink()) continue;
      if (lstat.isDirectory()) total += measureDirBytes(full, depth + 1);
      else if (lstat.isFile()) total += lstat.size;
    } catch { /* Ignore unreadable entry. */ }
  }
  return total;
}

function readLatestMtimeMs(targetPath: string, depth = 0): number {
  let latest = 0;
  try {
    const stat = fs.lstatSync(targetPath);
    if (stat.isSymbolicLink()) return 0;
    latest = stat.mtimeMs;
    if (!stat.isDirectory() || depth >= MAX_MTIME_DEPTH) return latest;
    for (const entry of fs.readdirSync(targetPath, { withFileTypes: true })) {
      const childMtime = readLatestMtimeMs(path.join(targetPath, entry.name), depth + 1);
      if (childMtime > latest) latest = childMtime;
    }
  } catch { /* Ignore unreadable entry. */ }
  return latest;
}

interface ClaudeGcAccum {
  scannedEntries: number;
  preservedEntries: number;
  deletedCount: number;
  reclaimedBytes: number;
  readonly artifacts: OrphanClaudeArtifactCandidate[];
}

function recordDirRemoval(
  realTarget: string,
  kind: 'tool-results' | 'session-dir',
  sessionId: string | null,
  mtimeMs: number,
  nowMs: number,
  dryRun: boolean,
  acc: ClaudeGcAccum,
): void {
  const sizeBytes = measureDirBytes(realTarget);
  const deleted = !dryRun;
  if (deleted) {
    fs.rmSync(realTarget, { recursive: true, force: true });
    acc.deletedCount += 1;
    acc.reclaimedBytes += sizeBytes;
  }
  acc.artifacts.push({
    kind,
    sessionId,
    fullPath: realTarget,
    ageMs: Math.max(0, Math.round(nowMs - mtimeMs)),
    sizeBytes,
    deleted,
  });
}

function inspectProjectToolResultsDir(
  realRoot: string,
  toolResultsDir: string,
  protectedIds: ReadonlySet<string>,
  hasLiveOrProtectedJsonl: boolean,
  cutoffMs: number,
  nowMs: number,
  dryRun: boolean,
  acc: ClaudeGcAccum,
): void {
  const realDir = resolveStrictlyInsideDir(realRoot, toolResultsDir);
  if (!realDir) return;
  let entries: fs.Dirent[];
  try { entries = fs.readdirSync(realDir, { withFileTypes: true }); } catch { return; }
  let hasFlatFiles = false;
  for (const entry of entries) {
    if (entry.isDirectory() && isSafeArtifactSegment(entry.name)) {
      acc.scannedEntries += 1;
      const childReal = resolveStrictlyInsideDir(realRoot, path.join(realDir, entry.name));
      if (!childReal || protectedIds.has(entry.name)) { acc.preservedEntries += 1; continue; }
      const mtimeMs = readLatestMtimeMs(childReal);
      if (mtimeMs > cutoffMs) { acc.preservedEntries += 1; continue; }
      recordDirRemoval(childReal, 'tool-results', entry.name, mtimeMs, nowMs, dryRun, acc);
    } else if (entry.isFile()) {
      hasFlatFiles = true;
    }
  }
  if (!hasFlatFiles) return;
  acc.scannedEntries += 1;
  const mtimeMs = readLatestMtimeMs(realDir);
  if (hasLiveOrProtectedJsonl || mtimeMs > cutoffMs) { acc.preservedEntries += 1; return; }
  recordDirRemoval(realDir, 'tool-results', null, mtimeMs, nowMs, dryRun, acc);
}

function inspectSessionDir(
  realRoot: string,
  sessionDir: string,
  sessionId: string,
  protectedIds: ReadonlySet<string>,
  cutoffMs: number,
  nowMs: number,
  includeTranscripts: boolean,
  dryRun: boolean,
  acc: ClaudeGcAccum,
): void {
  acc.scannedEntries += 1;
  const realSessionDir = resolveStrictlyInsideDir(realRoot, sessionDir);
  if (!realSessionDir || protectedIds.has(sessionId)) { acc.preservedEntries += 1; return; }
  const toolResultsReal = resolveStrictlyInsideDir(realRoot, path.join(realSessionDir, 'tool-results'));
  if (toolResultsReal) {
    const trMtimeMs = readLatestMtimeMs(toolResultsReal);
    if (trMtimeMs <= cutoffMs) {
      recordDirRemoval(toolResultsReal, 'tool-results', sessionId, trMtimeMs, nowMs, dryRun, acc);
    } else {
      acc.preservedEntries += 1;
    }
  }
  if (!includeTranscripts) return;
  const dirMtimeMs = readLatestMtimeMs(realSessionDir);
  if (dirMtimeMs <= cutoffMs && fs.existsSync(realSessionDir)) {
    recordDirRemoval(realSessionDir, 'session-dir', sessionId, dirMtimeMs, nowMs, dryRun, acc);
  }
}

function inspectProjectDir(
  realRoot: string,
  realProjectDir: string,
  protectedIds: ReadonlySet<string>,
  cutoffMs: number,
  nowMs: number,
  includeTranscripts: boolean,
  dryRun: boolean,
  acc: ClaudeGcAccum,
): void {
  let entries: fs.Dirent[];
  try { entries = fs.readdirSync(realProjectDir, { withFileTypes: true }); } catch { return; }
  let hasLiveOrProtectedJsonl = false;
  const jsonlFiles: Array<{ sessionId: string; fullPath: string; mtimeMs: number; size: number }> = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.jsonl')) continue;
    const sessionId = entry.name.slice(0, -'.jsonl'.length);
    const fullPath = resolveStrictlyInsideDir(realRoot, path.join(realProjectDir, entry.name));
    if (!fullPath) continue;
    try {
      const stat = fs.statSync(fullPath);
      if (protectedIds.has(sessionId) || stat.mtimeMs > cutoffMs) hasLiveOrProtectedJsonl = true;
      jsonlFiles.push({ sessionId, fullPath, mtimeMs: stat.mtimeMs, size: stat.size });
    } catch { /* Ignore missing file. */ }
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || !isSafeArtifactSegment(entry.name) || entry.name === 'subagents') continue;
    const childPath = path.join(realProjectDir, entry.name);
    if (entry.name === 'tool-results') {
      inspectProjectToolResultsDir(realRoot, childPath, protectedIds, hasLiveOrProtectedJsonl, cutoffMs, nowMs, dryRun, acc);
    } else {
      inspectSessionDir(realRoot, childPath, entry.name, protectedIds, cutoffMs, nowMs, includeTranscripts, dryRun, acc);
    }
  }
  if (!includeTranscripts) return;
  for (const file of jsonlFiles) {
    acc.scannedEntries += 1;
    if (protectedIds.has(file.sessionId) || file.mtimeMs > cutoffMs) { acc.preservedEntries += 1; continue; }
    const deleted = !dryRun;
    if (deleted) {
      fs.unlinkSync(file.fullPath);
      acc.deletedCount += 1;
      acc.reclaimedBytes += file.size;
    }
    acc.artifacts.push({
      kind: 'transcript',
      sessionId: file.sessionId,
      fullPath: file.fullPath,
      ageMs: Math.max(0, Math.round(nowMs - file.mtimeMs)),
      sizeBytes: file.size,
      deleted,
    });
  }
}

export function cleanupOrphanClaudeArtifacts(input: CleanupOrphanClaudeArtifactsInput): CleanupOrphanClaudeArtifactsResult {
  const dryRun = input.dryRun ?? true;
  const includeTranscripts = input.includeTranscripts ?? false;
  const nowMs = input.nowMs ?? Date.now();
  const minAgeMs = Math.max(0, input.minAgeMs ?? DEFAULT_CLAUDE_ARTIFACT_MIN_AGE_MS);
  const cutoffMs = nowMs - minAgeMs;
  const realRoot = resolveClaudeProjectsRoot(input.stateDir);
  const acc: ClaudeGcAccum = { scannedEntries: 0, preservedEntries: 0, deletedCount: 0, reclaimedBytes: 0, artifacts: [] };
  if (!realRoot) {
    const fallbackRoot = path.join(path.resolve(input.stateDir), 'engines', 'claude', 'home', 'projects');
    return { dryRun, includeTranscripts, projectsRoot: fallbackRoot, ...acc };
  }
  const protectedIds = new Set<string>();
  for (const id of input.protectedSessionIds ?? []) {
    if (typeof id === 'string' && isSafeArtifactSegment(id)) protectedIds.add(id.trim());
  }
  let projectEntries: fs.Dirent[];
  try { projectEntries = fs.readdirSync(realRoot, { withFileTypes: true }); } catch { projectEntries = []; }
  for (const entry of projectEntries) {
    if (!entry.isDirectory() || !isSafeArtifactSegment(entry.name)) continue;
    const realProjectDir = resolveStrictlyInsideDir(realRoot, path.join(realRoot, entry.name));
    if (realProjectDir) inspectProjectDir(realRoot, realProjectDir, protectedIds, cutoffMs, nowMs, includeTranscripts, dryRun, acc);
  }
  return { dryRun, includeTranscripts, projectsRoot: realRoot, ...acc };
}

export function removeClaudeToolResultsForSessions(stateDir: string, sessionIds: ReadonlySet<string>): number {
  if (sessionIds.size === 0) return 0;
  const realRoot = resolveClaudeProjectsRoot(stateDir);
  if (!realRoot) return 0;
  let removed = 0;
  let projectEntries: fs.Dirent[];
  try { projectEntries = fs.readdirSync(realRoot, { withFileTypes: true }); } catch { return 0; }
  for (const projectEntry of projectEntries) {
    if (!projectEntry.isDirectory() || !isSafeArtifactSegment(projectEntry.name)) continue;
    const realProject = resolveStrictlyInsideDir(realRoot, path.join(realRoot, projectEntry.name));
    if (!realProject) continue;
    for (const sessionId of sessionIds) {
      if (!isSafeArtifactSegment(sessionId)) continue;
      for (const candidate of [
        path.join(realProject, sessionId, 'tool-results'),
        path.join(realProject, 'tool-results', sessionId),
      ]) {
        const realTarget = resolveStrictlyInsideDir(realRoot, candidate);
        if (!realTarget) continue;
        try { fs.rmSync(realTarget, { recursive: true, force: true }); removed += 1; } catch { /* ignore */ }
      }
    }
  }
  return removed;
}
