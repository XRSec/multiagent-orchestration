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
  | { kind: 'unique'; match: WorkspaceFileSearchItem; matchedBy: 'suffix' | 'basename'; matchedRoot?: string }
  | { kind: 'ambiguous'; candidates: WorkspaceFileSearchItem[] }
  | { kind: 'none' };

interface TaggedMatch {
  item: WorkspaceFileSearchItem;
  root: string;
}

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
  maxFiles: number,
): Promise<void> {
  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(item.dirPath, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (files.length >= maxFiles) break;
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

export async function walkWorkspaceFiles(
  baseCwd: string,
  maxFiles = MAX_SEARCH_SCAN_FILES,
): Promise<WorkspaceFileSearchItem[]> {
  if (maxFiles <= 0) return [];
  const files: WorkspaceFileSearchItem[] = [];
  const queue: WalkQueueItem[] = [{ dirPath: baseCwd, depth: 0 }];
  await seedMbotSubdirs(baseCwd, queue);
  while (queue.length > 0 && files.length < maxFiles) {
    const current = queue.shift()!;
    await scanDirectoryStep(current, baseCwd, queue, files, maxFiles);
  }
  return files;
}

export async function walkWorkspaceFilesAcrossRoots(
  roots: readonly string[],
  maxFiles = MAX_SEARCH_SCAN_FILES,
): Promise<WorkspaceFileSearchItem[]> {
  if (roots.length === 0 || maxFiles <= 0) return [];
  if (roots.length === 1) return walkWorkspaceFiles(roots[0], maxFiles);

  const seenPaths = new Set<string>();
  const collected: WorkspaceFileSearchItem[] = [];
  const minReserve = Math.min(500, Math.floor(maxFiles / roots.length));

  for (let i = 0; i < roots.length && collected.length < maxFiles; i += 1) {
    const remainingRoots = roots.length - 1 - i;
    const stepBudget = Math.max(0, maxFiles - remainingRoots * minReserve - collected.length);
    if (stepBudget <= 0) continue;
    const scanned = await walkWorkspaceFiles(roots[i], stepBudget);
    for (const item of scanned) {
      const resolved = path.resolve(item.path);
      if (seenPaths.has(resolved)) continue;
      seenPaths.add(resolved);
      collected.push(item);
      if (collected.length >= maxFiles) break;
    }
  }
  return collected;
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

function collectDeduplicatedMatches(
  roots: readonly string[],
  rootEntries: readonly (readonly WorkspaceFileSearchItem[])[],
  matcher: (entries: readonly WorkspaceFileSearchItem[]) => WorkspaceFileSearchItem[],
): TaggedMatch[] {
  const seen = new Set<string>();
  const matches: TaggedMatch[] = [];
  for (let i = 0; i < roots.length; i += 1) {
    for (const item of matcher(rootEntries[i])) {
      const resolved = path.resolve(item.path);
      if (seen.has(resolved)) continue;
      seen.add(resolved);
      matches.push({ item, root: roots[i] });
    }
  }
  return matches;
}

function disambiguateCandidateLabels(
  matches: readonly TaggedMatch[],
  roots: readonly string[],
): WorkspaceFileSearchItem[] {
  if (roots.length <= 1) return matches.map((m) => m.item);
  const relCounts = new Map<string, number>();
  for (const m of matches) {
    relCounts.set(m.item.relativePath, (relCounts.get(m.item.relativePath) ?? 0) + 1);
  }
  const baseNames = roots.map((r) => path.basename(r) || r);
  const baseCounts = new Map<string, number>();
  for (const b of baseNames) baseCounts.set(b, (baseCounts.get(b) ?? 0) + 1);

  return matches.map(({ item, root }) => {
    if ((relCounts.get(item.relativePath) ?? 0) <= 1) return item;
    const base = path.basename(root) || root;
    const label = (baseCounts.get(base) ?? 0) <= 1 ? base : root;
    return { ...item, relativePath: `${label}/${item.relativePath}` };
  });
}

export async function resolveLazyWorkspaceFileAcrossRoots(
  roots: readonly string[],
  rawPath: string,
): Promise<LazyFileResolveResult> {
  const normalized = normalizeLazyQueryPath(rawPath);
  if (!normalized || normalized.endsWith('/') || roots.length === 0) return { kind: 'none' };

  const rootEntries = await Promise.all(roots.map((root) => getOrBuildWorkspaceIndex(root)));
  const normalizedLower = normalized.toLowerCase();
  let matchedBy: 'suffix' | 'basename' = 'basename';
  let matches: TaggedMatch[] = [];

  if (normalizedLower.includes('/')) {
    matches = collectDeduplicatedMatches(roots, rootEntries, (e) => findSuffixMatches(e, normalizedLower));
    if (matches.length > 0) matchedBy = 'suffix';
  }
  if (matches.length === 0) {
    const targetBase = path.posix.basename(normalizedLower);
    if (!targetBase) return { kind: 'none' };
    matches = collectDeduplicatedMatches(roots, rootEntries, (e) => findBasenameMatches(e, targetBase));
    matchedBy = 'basename';
  }

  if (matches.length === 0) return { kind: 'none' };
  const sorted = [...matches].sort((a, b) => compareSearchItems(a.item, b.item));
  if (sorted.length === 1) {
    return { kind: 'unique', match: sorted[0].item, matchedBy, matchedRoot: sorted[0].root };
  }
  const top = sorted.slice(0, MAX_AMBIGUOUS_CANDIDATES);
  return { kind: 'ambiguous', candidates: disambiguateCandidateLabels(top, roots) };
}

export async function resolveLazyWorkspaceFile(
  baseCwd: string,
  rawPath: string,
): Promise<LazyFileResolveResult> {
  return resolveLazyWorkspaceFileAcrossRoots([baseCwd], rawPath);
}
