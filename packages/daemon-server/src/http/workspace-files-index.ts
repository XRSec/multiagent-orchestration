/**
 * Purpose: Bounded workspace directory walker and short-TTL (15s) lazy in-memory filename index for ENOENT fallback.
 * Context: Shared by GET /api/files/search, GET /api/files/read, and GET /api/files/raw in workspace-files-routes.ts.
 * Exports/Usage: Export walkWorkspaceFiles, resolveLazyWorkspaceFile, clearWorkspaceFileIndexCache, toRelativePath, and types.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly) with node:fs and node:path.
 */
import fs from 'node:fs';
import path from 'node:path';

export interface WorkspaceFileSearchItem {
  path: string;
  relativePath: string;
  name: string;
  ext: string;
  sizeBytes: number;
  mtimeMs: number;
}

export type LazyFileResolveResult =
  | { kind: 'unique'; match: WorkspaceFileSearchItem; matchedBy: 'suffix' | 'basename' }
  | { kind: 'ambiguous'; candidates: WorkspaceFileSearchItem[] }
  | { kind: 'none' };

interface CachedWorkspaceIndex {
  builtAtMs: number;
  entries: WorkspaceFileSearchItem[];
}

interface WalkQueueItem {
  dirPath: string;
  depth: number;
}

const INDEX_TTL_MS = 15_000;
const MAX_AMBIGUOUS_CANDIDATES = 20;
const MAX_SEARCH_DEPTH = 8;
const MAX_SEARCH_SCAN_FILES = 4000;
const ALLOWED_MBOT_SUBDIRS = ['dev-blackboard', 'partners'] as const;
const IGNORED_SEARCH_DIRS = new Set([
  '.git', 'node_modules', 'dist', 'build', '.next', 'archive', 'extensions', '.mbot', '.turbo', 'coverage', '.cache',
]);

const workspaceIndexCache = new Map<string, CachedWorkspaceIndex>();

export function clearWorkspaceFileIndexCache(): void {
  workspaceIndexCache.clear();
}

export function toRelativePath(baseCwd: string, targetPath: string): string {
  const rel = path.relative(baseCwd, targetPath);
  const escapesBase = rel === '..' || rel.startsWith(`..${path.sep}`) || rel.startsWith('../');
  if (rel.length === 0 || escapesBase || path.isAbsolute(rel)) return targetPath;
  return rel.split(path.sep).join('/');
}

async function appendSearchFile(
  fullPath: string,
  baseCwd: string,
  name: string,
  files: WorkspaceFileSearchItem[],
): Promise<void> {
  try {
    const stat = await fs.promises.stat(fullPath);
    if (!stat.isFile()) return;
    files.push({
      path: fullPath,
      relativePath: toRelativePath(baseCwd, fullPath),
      name,
      ext: path.extname(name).toLowerCase(),
      sizeBytes: stat.size,
      mtimeMs: stat.mtimeMs,
    });
  } catch {
    // Ignore files that disappear or cannot be stat'd mid-walk.
  }
}

async function scanDirectoryStep(
  item: WalkQueueItem,
  baseCwd: string,
  queue: WalkQueueItem[],
  files: WorkspaceFileSearchItem[],
): Promise<void> {
  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(item.dirPath, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (files.length >= MAX_SEARCH_SCAN_FILES) break;
    if (entry.isSymbolicLink()) continue;
    const fullPath = path.join(item.dirPath, entry.name);
    if (entry.isDirectory()) {
      if (item.depth < MAX_SEARCH_DEPTH && !IGNORED_SEARCH_DIRS.has(entry.name)) {
        queue.push({ dirPath: fullPath, depth: item.depth + 1 });
      }
      continue;
    }
    if (!entry.isFile()) continue;
    await appendSearchFile(fullPath, baseCwd, entry.name, files);
  }
}

async function seedMbotSubdirs(baseCwd: string, queue: WalkQueueItem[]): Promise<void> {
  const mbotDir = path.join(baseCwd, '.mbot');
  try {
    const mbotStat = await fs.promises.lstat(mbotDir);
    if (mbotStat.isSymbolicLink() || !mbotStat.isDirectory()) return;
  } catch {
    return;
  }
  for (const sub of ALLOWED_MBOT_SUBDIRS) {
    const dirPath = path.join(mbotDir, sub);
    try {
      const stat = await fs.promises.lstat(dirPath);
      if (!stat.isSymbolicLink() && stat.isDirectory()) {
        queue.push({ dirPath, depth: 2 });
      }
    } catch {
      // Ignore missing or unreadable .mbot subdirectories.
    }
  }
}

export async function walkWorkspaceFiles(baseCwd: string): Promise<WorkspaceFileSearchItem[]> {
  const files: WorkspaceFileSearchItem[] = [];
  const queue: WalkQueueItem[] = [{ dirPath: baseCwd, depth: 0 }];
  await seedMbotSubdirs(baseCwd, queue);
  while (queue.length > 0 && files.length < MAX_SEARCH_SCAN_FILES) {
    const current = queue.shift()!;
    await scanDirectoryStep(current, baseCwd, queue, files);
  }
  return files;
}

async function getOrBuildWorkspaceIndex(baseCwd: string): Promise<WorkspaceFileSearchItem[]> {
  const cacheKey = path.resolve(baseCwd);
  const now = Date.now();
  const cached = workspaceIndexCache.get(cacheKey);
  if (cached && now - cached.builtAtMs < INDEX_TTL_MS) {
    return cached.entries;
  }
  const entries = await walkWorkspaceFiles(cacheKey);
  workspaceIndexCache.set(cacheKey, { builtAtMs: Date.now(), entries });
  return entries;
}

function normalizeLazyQueryPath(rawPath: string): string {
  let norm = rawPath.trim().replaceAll('\\', '/');
  while (norm.startsWith('./') || norm.startsWith('/')) {
    norm = norm.startsWith('./') ? norm.slice(2) : norm.slice(1);
  }
  return norm;
}

function countPathDepth(relPath: string): number {
  let count = 0;
  for (let i = 0; i < relPath.length; i += 1) {
    if (relPath[i] === '/') count += 1;
  }
  return count;
}

function compareSearchItems(a: WorkspaceFileSearchItem, b: WorkspaceFileSearchItem): number {
  const depthDiff = countPathDepth(a.relativePath) - countPathDepth(b.relativePath);
  if (depthDiff !== 0) return depthDiff;
  const lowerA = a.relativePath.toLowerCase();
  const lowerB = b.relativePath.toLowerCase();
  if (lowerA !== lowerB) return lowerA < lowerB ? -1 : 1;
  if (a.relativePath !== b.relativePath) return a.relativePath < b.relativePath ? -1 : 1;
  return 0;
}

function findSuffixMatches(
  entries: readonly WorkspaceFileSearchItem[],
  normalizedLower: string,
): WorkspaceFileSearchItem[] {
  const suffix = `/${normalizedLower}`;
  return entries.filter((entry) => {
    const relLower = entry.relativePath.toLowerCase();
    return relLower === normalizedLower || relLower.endsWith(suffix);
  });
}

function findBasenameMatches(
  entries: readonly WorkspaceFileSearchItem[],
  targetBaseLower: string,
): WorkspaceFileSearchItem[] {
  return entries.filter((entry) => entry.name.toLowerCase() === targetBaseLower);
}

export async function resolveLazyWorkspaceFile(
  baseCwd: string,
  rawPath: string,
): Promise<LazyFileResolveResult> {
  const normalized = normalizeLazyQueryPath(rawPath);
  if (!normalized || normalized.endsWith('/')) return { kind: 'none' };

  const entries = await getOrBuildWorkspaceIndex(baseCwd);
  const normalizedLower = normalized.toLowerCase();
  let matchedBy: 'suffix' | 'basename' = 'basename';
  let matches: WorkspaceFileSearchItem[] = [];

  if (normalizedLower.includes('/')) {
    matches = findSuffixMatches(entries, normalizedLower);
    if (matches.length > 0) matchedBy = 'suffix';
  }
  if (matches.length === 0) {
    const targetBase = path.posix.basename(normalizedLower);
    if (!targetBase) return { kind: 'none' };
    matches = findBasenameMatches(entries, targetBase);
    matchedBy = 'basename';
  }

  if (matches.length === 0) return { kind: 'none' };
  const sorted = [...matches].sort(compareSearchItems);
  if (sorted.length === 1) return { kind: 'unique', match: sorted[0], matchedBy };
  return { kind: 'ambiguous', candidates: sorted.slice(0, MAX_AMBIGUOUS_CANDIDATES) };
}
