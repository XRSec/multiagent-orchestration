/**
 * Purpose: Off-thread workspace file index facade with short-TTL (15s) cache, staged-git hooks, and ENOENT lazy resolution.
 * Context: Shared by GET /api/files/search, GET /api/files/read, and GET /api/files/raw in workspace-files-routes.ts.
 * Exports/Usage: Export walkWorkspaceFiles*, resolveLazyWorkspaceFile*, clearWorkspaceFileIndexCache, searchWorkspaceFileIndex, and worker controls.
 * Prerequisites: Node >= 22.18.0 ESM (erasableSyntaxOnly), node:path, and ../workers/index.ts.
 */
import path from 'node:path';
import {
  FileIndexClient,
  toRelativePathPosix,
  type FileIndexEntry,
  type FileIndexSearchHit,
  type FileIndexStageInput,
} from '../workers/index.ts';

export type WorkspaceFileSearchItem = FileIndexEntry;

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

const INDEX_TTL_MS = 15_000;
const MAX_AMBIGUOUS_CANDIDATES = 20;
const MAX_SEARCH_SCAN_FILES = 4000;

const workspaceIndexCache = new Map<string, CachedWorkspaceIndex>();
let sharedFileIndexClient: FileIndexClient | null = null;

export function getSharedFileIndexClient(): FileIndexClient {
  if (!sharedFileIndexClient) {
    sharedFileIndexClient = new FileIndexClient({ unref: true });
  }
  return sharedFileIndexClient;
}

export async function shutdownWorkspaceFileIndexWorker(): Promise<void> {
  workspaceIndexCache.clear();
  const client = sharedFileIndexClient;
  sharedFileIndexClient = null;
  if (client) {
    await client.close();
  }
}

export function clearWorkspaceFileIndexCache(): void {
  workspaceIndexCache.clear();
  if (sharedFileIndexClient) {
    void sharedFileIndexClient.clearRoot().catch(() => {});
  }
}

export function toRelativePath(baseCwd: string, targetPath: string): string {
  return toRelativePathPosix(baseCwd, targetPath);
}

export async function walkWorkspaceFiles(
  baseCwd: string,
  maxFiles = MAX_SEARCH_SCAN_FILES,
): Promise<WorkspaceFileSearchItem[]> {
  if (maxFiles <= 0) return [];
  return getSharedFileIndexClient().indexRoot(path.resolve(baseCwd), { maxFiles });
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
  const entries = await getSharedFileIndexClient().indexRoot(cacheKey, {
    maxFiles: MAX_SEARCH_SCAN_FILES,
  });
  workspaceIndexCache.set(cacheKey, { builtAtMs: Date.now(), entries });
  return entries;
}

export async function searchWorkspaceFileIndex(
  roots: readonly string[],
  query: string,
  limit = 50,
): Promise<FileIndexSearchHit[]> {
  if (roots.length === 0) return [];
  await Promise.all(roots.map((root) => getOrBuildWorkspaceIndex(root)));
  return getSharedFileIndexClient().search(query, {
    roots: roots.map((r) => path.resolve(r)),
    limit,
  });
}

export async function stageWorkspaceGitIndex(input: FileIndexStageInput): Promise<{ root: string; stagedCount: number }> {
  return getSharedFileIndexClient().stageGitListing(input);
}

export async function commitStagedWorkspaceGitIndex(
  root: string,
): Promise<{ root: string; committed: boolean; count: number }> {
  const cacheKey = path.resolve(root);
  const result = await getSharedFileIndexClient().commitStagedGit(cacheKey);
  if (result.committed) {
    const entries = await getSharedFileIndexClient().getRootEntries(cacheKey);
    workspaceIndexCache.set(cacheKey, { builtAtMs: Date.now(), entries });
  }
  return result;
}

export async function discardStagedWorkspaceGitIndex(root: string): Promise<{ root: string; discarded: boolean }> {
  return getSharedFileIndexClient().discardStagedGit(path.resolve(root));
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
