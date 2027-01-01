/**
 * Purpose: Safe orphan Antigravity brain directory garbage collector confined via realpathSync.
 * Context: Preserves SQLite-referenced sessions and their subagent descriptors while pruning expired orphan dirs via fs.rmSync.
 * Exports/Usage: Export DEFAULT_AGY_BRAIN_MAX_AGE_DAYS and cleanupOrphanAgyBrainDirs from './agy-brain-gc.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly).
 */
import fs from 'node:fs';
import path from 'node:path';

export const DEFAULT_AGY_BRAIN_MAX_AGE_DAYS = 7;
const MS_PER_DAY = 86_400_000;
const MAX_SIZE_WALK_DEPTH = 8;

export interface CleanupOrphanAgyBrainDirsInput {
  readonly stateDir: string;
  readonly activeExternalSessionIds?: Iterable<string>;
  readonly maxAgeDays?: number;
  readonly dryRun?: boolean;
  readonly nowMs?: number;
  readonly agyRoots?: readonly string[];
}

export interface OrphanAgyBrainCandidate {
  readonly rootDir: string;
  readonly brainId: string;
  readonly fullPath: string;
  readonly ageDays: number;
  readonly sizeBytes: number;
  readonly deleted: boolean;
}

export interface CleanupOrphanAgyBrainDirsResult {
  readonly dryRun: boolean;
  readonly scannedDirs: number;
  readonly preservedDirs: number;
  readonly orphanDirs: readonly OrphanAgyBrainCandidate[];
  readonly deletedCount: number;
  readonly reclaimedBytes: number;
}

function isSafeSegment(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed) return false;
  return !trimmed.includes('..') && !trimmed.includes('/') && !trimmed.includes('\\') && !trimmed.includes('\0');
}

function resolveStrictlyInside(realRoot: string, candidatePath: string): string | null {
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

function addBrainRoot(out: string[], seen: Set<string>, dirPath: string): void {
  const resolved = path.resolve(dirPath);
  if (seen.has(resolved)) return;
  try {
    if (!fs.statSync(resolved).isDirectory()) return;
  } catch {
    return;
  }
  seen.add(resolved);
  out.push(resolved);
}

function listBrainRoots(input: CleanupOrphanAgyBrainDirsInput): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  if (input.agyRoots && input.agyRoots.length > 0) {
    for (const root of input.agyRoots) addBrainRoot(out, seen, root);
    return out;
  }
  const antigravityDir = path.join(path.resolve(input.stateDir), 'engines', 'antigravity');
  const accountsDir = path.join(antigravityDir, 'accounts');
  try {
    for (const entry of fs.readdirSync(accountsDir, { withFileTypes: true })) {
      if (entry.isDirectory() && isSafeSegment(entry.name)) {
        addBrainRoot(out, seen, path.join(accountsDir, entry.name, '.gemini', 'antigravity-cli', 'brain'));
      }
    }
  } catch { /* Ignore missing/unreadable accounts dir. */ }
  addBrainRoot(out, seen, path.join(antigravityDir, 'api-home', '.gemini', 'antigravity-cli', 'brain'));
  addBrainRoot(out, seen, path.join(antigravityDir, 'home', '.gemini', 'antigravity-cli', 'brain'));
  return out;
}

function collectDescriptorChildIds(parentDir: string, realRoot: string): string[] {
  const subDir = path.join(parentDir, '.system_generated', 'subagents');
  if (!resolveStrictlyInside(realRoot, subDir)) return [];
  let files: fs.Dirent[];
  try { files = fs.readdirSync(subDir, { withFileTypes: true }); } catch { return []; }
  const out: string[] = [];
  for (const file of files) {
    if (!file.isFile() || !file.name.endsWith('.json')) continue;
    const full = path.join(subDir, file.name);
    if (!resolveStrictlyInside(realRoot, full)) continue;
    try {
      const parsed = JSON.parse(fs.readFileSync(full, 'utf8')) as { conversationId?: unknown };
      if (typeof parsed.conversationId === 'string' && isSafeSegment(parsed.conversationId)) {
        out.push(parsed.conversationId.trim());
      }
    } catch { /* Ignore malformed descriptor JSON. */ }
  }
  return out;
}

function readRootDirEntries(rootDir: string): { realRoot: string; entries: fs.Dirent[] } | undefined {
  try {
    return { realRoot: fs.realpathSync(rootDir), entries: fs.readdirSync(rootDir, { withFileTypes: true }) };
  } catch {
    return undefined;
  }
}

function collectRootProtectedChildren(rootDir: string, protectedIds: Set<string>): void {
  const dir = readRootDirEntries(rootDir);
  if (!dir) return;
  for (const entry of dir.entries) {
    if (!entry.isDirectory() || !protectedIds.has(entry.name)) continue;
    const full = resolveStrictlyInside(dir.realRoot, path.join(rootDir, entry.name));
    if (!full) continue;
    for (const childId of collectDescriptorChildIds(full, dir.realRoot)) protectedIds.add(childId);
  }
}

function buildProtectedSessionSet(roots: readonly string[], activeIds?: Iterable<string>): Set<string> {
  const protectedIds = new Set<string>();
  for (const id of activeIds ?? []) {
    if (typeof id === 'string' && isSafeSegment(id)) protectedIds.add(id.trim());
  }
  for (const rootDir of roots) collectRootProtectedChildren(rootDir, protectedIds);
  return protectedIds;
}

function measureDirSize(dirPath: string, depth = 0): number {
  if (depth > MAX_SIZE_WALK_DEPTH) return 0;
  let total = 0;
  let entries: fs.Dirent[];
  try { entries = fs.readdirSync(dirPath, { withFileTypes: true }); } catch { return 0; }
  for (const entry of entries) {
    const full = path.join(dirPath, entry.name);
    try {
      const lstat = fs.lstatSync(full);
      if (lstat.isSymbolicLink()) continue;
      if (lstat.isDirectory()) total += measureDirSize(full, depth + 1);
      else if (lstat.isFile()) total += lstat.size;
    } catch { /* Ignore unreadable entry. */ }
  }
  return total;
}

function readEffectiveMtimeMs(brainDir: string): number {
  let latest = 0;
  try { latest = fs.statSync(brainDir).mtimeMs; } catch { /* ignore */ }
  for (const file of ['transcript.jsonl', 'transcript_full.jsonl']) {
    try {
      const stat = fs.statSync(path.join(brainDir, '.system_generated', 'logs', file));
      if (stat.mtimeMs > latest) latest = stat.mtimeMs;
    } catch { /* ignore */ }
  }
  return latest;
}

interface GcAccum {
  scannedDirs: number;
  preservedDirs: number;
  deletedCount: number;
  reclaimedBytes: number;
  readonly orphanDirs: OrphanAgyBrainCandidate[];
}

function evaluateBrainDirEntry(
  rootDir: string,
  realRoot: string,
  name: string,
  protectedIds: ReadonlySet<string>,
  cutoffMs: number,
  nowMs: number,
  dryRun: boolean,
  acc: GcAccum,
): void {
  acc.scannedDirs += 1;
  const realTarget = resolveStrictlyInside(realRoot, path.join(rootDir, name));
  if (!realTarget || protectedIds.has(name)) {
    acc.preservedDirs += 1;
    return;
  }
  const mtimeMs = readEffectiveMtimeMs(realTarget);
  if (mtimeMs > cutoffMs) {
    acc.preservedDirs += 1;
    return;
  }
  const sizeBytes = measureDirSize(realTarget);
  const deleted = !dryRun;
  if (deleted) {
    fs.rmSync(realTarget, { recursive: true, force: true });
    acc.deletedCount += 1;
    acc.reclaimedBytes += sizeBytes;
  }
  const ageDays = +Math.max(0, (nowMs - mtimeMs) / MS_PER_DAY).toFixed(2);
  acc.orphanDirs.push({ rootDir: realRoot, brainId: name, fullPath: realTarget, ageDays, sizeBytes, deleted });
}

export function cleanupOrphanAgyBrainDirs(input: CleanupOrphanAgyBrainDirsInput): CleanupOrphanAgyBrainDirsResult {
  const dryRun = input.dryRun ?? true;
  const nowMs = input.nowMs ?? Date.now();
  const maxAgeDays = Math.max(0, input.maxAgeDays ?? DEFAULT_AGY_BRAIN_MAX_AGE_DAYS);
  const cutoffMs = nowMs - maxAgeDays * MS_PER_DAY;
  const roots = listBrainRoots(input);
  const protectedIds = buildProtectedSessionSet(roots, input.activeExternalSessionIds);
  const acc: GcAccum = { scannedDirs: 0, preservedDirs: 0, deletedCount: 0, reclaimedBytes: 0, orphanDirs: [] };

  for (const rootDir of roots) {
    const dir = readRootDirEntries(rootDir);
    if (!dir) continue;
    for (const entry of dir.entries) {
      if (!entry.isDirectory() || !isSafeSegment(entry.name)) continue;
      evaluateBrainDirEntry(rootDir, dir.realRoot, entry.name, protectedIds, cutoffMs, nowMs, dryRun, acc);
    }
  }
  return { dryRun, ...acc };
}
