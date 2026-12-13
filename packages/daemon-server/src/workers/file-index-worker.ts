/**
 * Purpose: Off-thread workspace file walker, git ls-files indexer, atomic staged-git swapper, and fuzzy path search worker.
 * Context: Offloads directory scanning and path search from the daemon event loop via Node worker_threads.
 * Exports/Usage: Export FileIndexStore, walkRootFiles, rankFileIndexEntries, and worker protocol types.
 * Prerequisites: Node >= 22.18.0 ESM (erasableSyntaxOnly) with node:child_process, node:fs, node:path, node:worker_threads.
 */
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { isMainThread, parentPort, type MessagePort } from 'node:worker_threads';

const execFileAsync = promisify(execFile);

export interface FileIndexEntry {
  readonly path: string;
  readonly relativePath: string;
  readonly name: string;
  readonly ext: string;
  readonly sizeBytes: number;
  readonly mtimeMs: number;
}

export type FileIndexRootSource = 'walk' | 'git' | 'staged-git';

export interface FileIndexStageInput {
  readonly root: string;
  readonly entries?: readonly FileIndexEntry[];
  readonly paths?: readonly string[];
  readonly allowWalkFallback?: boolean;
  readonly maxFiles?: number;
}

export interface FileIndexSearchHit extends FileIndexEntry {
  readonly root: string;
  readonly score: number;
}

export interface FileIndexRootStats {
  readonly liveCount: number;
  readonly stagedCount: number;
  readonly builtAtMs: number;
  readonly source: FileIndexRootSource;
}

export interface FileIndexStats {
  readonly liveRoots: number;
  readonly stagedRoots: number;
  readonly totalLiveEntries: number;
  readonly totalStagedEntries: number;
  readonly roots: Record<string, FileIndexRootStats>;
}

export type FileIndexRequest =
  | { readonly id: string; readonly op: 'index-root' | 'refresh-root'; readonly root: string; readonly maxFiles?: number; readonly preferGit?: boolean }
  | { readonly id: string; readonly op: 'get-root-entries'; readonly root: string; readonly maxFiles?: number }
  | { readonly id: string; readonly op: 'stage-git-listing'; readonly root: string; readonly entries?: readonly FileIndexEntry[]; readonly paths?: readonly string[]; readonly allowWalkFallback?: boolean; readonly maxFiles?: number }
  | { readonly id: string; readonly op: 'commit-staged-git'; readonly root: string }
  | { readonly id: string; readonly op: 'discard-staged-git'; readonly root: string }
  | { readonly id: string; readonly op: 'search'; readonly query: string; readonly roots?: readonly string[]; readonly limit?: number }
  | { readonly id: string; readonly op: 'clear-root'; readonly root?: string }
  | { readonly id: string; readonly op: 'stats' }
  | { readonly id: string; readonly op: 'shutdown' };

export type FileIndexResponse =
  | { readonly id: string; readonly ok: true; readonly data: unknown }
  | { readonly id: string; readonly ok: false; readonly error: string };

interface IndexedRootBucket {
  readonly entries: FileIndexEntry[];
  readonly builtAtMs: number;
  readonly source: FileIndexRootSource;
}

interface StagedRootBucket {
  readonly entries: FileIndexEntry[];
  readonly stagedAtMs: number;
}

interface WalkQueueItem {
  readonly dirPath: string;
  readonly depth: number;
}

export const DEFAULT_MAX_INDEX_FILES = 4000;
const MAX_SEARCH_DEPTH = 8;
const DEFAULT_SEARCH_LIMIT = 50;
const GIT_TIMEOUT_MS = 10_000;
const STAT_BATCH_SIZE = 32;
const ALLOWED_MBOT_SUBDIRS = ['dev-blackboard', 'partners'] as const;
const IGNORED_SEARCH_DIRS = new Set([
  '.git', 'node_modules', 'dist', 'build', '.next', 'archive', 'extensions', '.mbot', '.turbo', 'coverage', '.cache',
]);

export function toRelativePathPosix(baseCwd: string, targetPath: string): string {
  const rel = path.relative(baseCwd, targetPath);
  const escapesBase = rel === '..' || rel.startsWith(`..${path.sep}`) || rel.startsWith('../');
  if (rel.length === 0 || escapesBase || path.isAbsolute(rel)) return targetPath;
  return rel.split(path.sep).join('/');
}

async function statToEntry(fullPath: string, baseCwd: string, name = path.basename(fullPath)): Promise<FileIndexEntry | null> {
  try {
    const stat = await fs.promises.stat(fullPath);
    if (!stat.isFile()) return null;
    return {
      path: fullPath,
      relativePath: toRelativePathPosix(baseCwd, fullPath),
      name,
      ext: path.extname(name).toLowerCase(),
      sizeBytes: stat.size,
      mtimeMs: stat.mtimeMs,
    };
  } catch {
    return null;
  }
}

async function scanDirectoryStep(
  item: WalkQueueItem,
  baseCwd: string,
  queue: WalkQueueItem[],
  files: FileIndexEntry[],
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
    const fileItem = await statToEntry(fullPath, baseCwd, entry.name);
    if (fileItem) files.push(fileItem);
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
      if (!stat.isSymbolicLink() && stat.isDirectory()) queue.push({ dirPath, depth: 2 });
    } catch {
      // Ignore missing or unreadable .mbot subdirectories.
    }
  }
}

async function drainWalkQueue(
  queue: WalkQueueItem[],
  baseCwd: string,
  maxFiles: number,
): Promise<FileIndexEntry[]> {
  const files: FileIndexEntry[] = [];
  while (queue.length > 0 && files.length < maxFiles) {
    await scanDirectoryStep(queue.shift()!, baseCwd, queue, files, maxFiles);
  }
  return files;
}

export async function walkRootFiles(baseCwd: string, maxFiles = DEFAULT_MAX_INDEX_FILES): Promise<FileIndexEntry[]> {
  if (maxFiles <= 0) return [];
  const queue: WalkQueueItem[] = [{ dirPath: baseCwd, depth: 0 }];
  await seedMbotSubdirs(baseCwd, queue);
  return drainWalkQueue(queue, baseCwd, maxFiles);
}

async function walkAllowedMbotOnly(baseCwd: string, maxFiles: number): Promise<FileIndexEntry[]> {
  if (maxFiles <= 0) return [];
  const queue: WalkQueueItem[] = [];
  await seedMbotSubdirs(baseCwd, queue);
  return drainWalkQueue(queue, baseCwd, maxFiles);
}

async function hasGitMarker(root: string): Promise<boolean> {
  try {
    await fs.promises.lstat(path.join(root, '.git'));
    return true;
  } catch {
    return false;
  }
}

function buildSyntheticEntry(root: string, absPath: string): FileIndexEntry {
  const name = path.basename(absPath);
  return { path: absPath, relativePath: toRelativePathPosix(root, absPath), name, ext: path.extname(name).toLowerCase(), sizeBytes: 0, mtimeMs: 0 };
}

async function resolvePathsBatch(
  root: string,
  rawPaths: readonly string[],
  allowSynthetic: boolean,
  maxFiles: number,
): Promise<FileIndexEntry[]> {
  const capped = rawPaths.slice(0, maxFiles);
  const results: FileIndexEntry[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < capped.length; i += STAT_BATCH_SIZE) {
    const items = await Promise.all(
      capped.slice(i, i + STAT_BATCH_SIZE).map(async (rawPath) => {
        const absPath = path.isAbsolute(rawPath) ? path.resolve(rawPath) : path.resolve(root, rawPath);
        return (await statToEntry(absPath, root)) ?? (allowSynthetic ? buildSyntheticEntry(root, absPath) : null);
      }),
    );
    for (const item of items) {
      if (item && !seen.has(item.path)) {
        seen.add(item.path);
        results.push(item);
      }
    }
  }
  return results;
}

export async function listGitFilesForRoot(
  root: string,
  maxFiles = DEFAULT_MAX_INDEX_FILES,
): Promise<FileIndexEntry[] | null> {
  if (!(await hasGitMarker(root))) return null;
  try {
    const { stdout } = await execFileAsync(
      'git',
      ['ls-files', '-z', '--cached', '--others', '--exclude-standard'],
      { cwd: root, maxBuffer: 8 * 1024 * 1024, timeout: GIT_TIMEOUT_MS },
    );
    const relPaths = stdout.split('\0').filter((line) => line.length > 0);
    const gitEntries = await resolvePathsBatch(root, relPaths, false, maxFiles);
    if (gitEntries.length >= maxFiles) return gitEntries;
    const mbotEntries = await walkAllowedMbotOnly(root, maxFiles - gitEntries.length);
    if (mbotEntries.length === 0) return gitEntries;
    const seen = new Set(gitEntries.map((item) => item.path));
    for (const extra of mbotEntries) {
      if (!seen.has(extra.path)) gitEntries.push(extra);
    }
    return gitEntries;
  } catch {
    return null;
  }
}

function countPathDepth(relPath: string): number {
  let depth = 0;
  for (let i = 0; i < relPath.length; i += 1) {
    if (relPath[i] === '/') depth += 1;
  }
  return depth;
}

function scoreSubsequence(text: string, query: string): number {
  let qi = 0;
  let score = 0;
  let lastMatch = -2;
  for (let ti = 0; ti < text.length && qi < query.length; ti += 1) {
    if (text[ti] !== query[qi]) continue;
    score += 10;
    if (ti === lastMatch + 1) score += 12;
    const prev = ti > 0 ? text[ti - 1] : '/';
    if (prev === '/' || prev === '-' || prev === '_' || prev === '.') score += 14;
    lastMatch = ti;
    qi += 1;
  }
  if (qi < query.length) return 0;
  return Math.max(1, 200 + score - (text.length - query.length));
}

function scoreFileEntry(entry: FileIndexEntry, queryLower: string): number {
  const nameLower = entry.name.toLowerCase();
  const relLower = entry.relativePath.toLowerCase();
  if (nameLower === queryLower) return 1000;
  if (relLower === queryLower) return 950;
  if (nameLower.startsWith(queryLower)) return 820 - Math.min(80, nameLower.length - queryLower.length);
  const nameIdx = nameLower.indexOf(queryLower);
  if (nameIdx >= 0) return 700 - Math.min(80, nameIdx * 4);
  const relIdx = relLower.indexOf(queryLower);
  if (relIdx >= 0) return 560 - Math.min(120, relIdx * 2);
  const fuzzyName = scoreSubsequence(nameLower, queryLower);
  if (fuzzyName > 0) return 320 + fuzzyName;
  const fuzzyRel = scoreSubsequence(relLower, queryLower);
  return fuzzyRel > 0 ? 120 + fuzzyRel : 0;
}

function compareEmptyQuery(a: FileIndexSearchHit, b: FileIndexSearchHit): number {
  const depthDiff = countPathDepth(a.relativePath) - countPathDepth(b.relativePath);
  if (depthDiff !== 0) return depthDiff;
  return a.relativePath.localeCompare(b.relativePath);
}

export function rankFileIndexEntries(
  candidates: readonly { readonly entry: FileIndexEntry; readonly root: string }[],
  query: string,
  limit = DEFAULT_SEARCH_LIMIT,
): FileIndexSearchHit[] {
  const cappedLimit = Math.max(1, Math.min(500, Math.round(limit)));
  const trimmed = query.trim().toLowerCase();
  if (!trimmed) {
    return candidates
      .map(({ entry, root }) => ({ ...entry, root, score: 0 }))
      .sort(compareEmptyQuery)
      .slice(0, cappedLimit);
  }
  const scored: FileIndexSearchHit[] = [];
  for (const { entry, root } of candidates) {
    const score = scoreFileEntry(entry, trimmed);
    if (score > 0) scored.push({ ...entry, root, score });
  }
  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return compareEmptyQuery(a, b);
  });
  return scored.slice(0, cappedLimit);
}

function normalizeEntry(root: string, entry: FileIndexEntry): FileIndexEntry {
  const resolved = path.isAbsolute(entry.path) ? entry.path : path.resolve(root, entry.relativePath || entry.path);
  const name = entry.name || path.basename(resolved);
  return {
    path: resolved,
    relativePath: entry.relativePath || toRelativePathPosix(root, resolved),
    name,
    ext: entry.ext ?? path.extname(name).toLowerCase(),
    sizeBytes: entry.sizeBytes ?? 0,
    mtimeMs: entry.mtimeMs ?? 0,
  };
}

export class FileIndexStore {
  private readonly liveRoots = new Map<string, IndexedRootBucket>();
  private readonly stagedRoots = new Map<string, StagedRootBucket>();

  async indexRoot(
    root: string,
    options: { readonly maxFiles?: number; readonly preferGit?: boolean } = {},
  ): Promise<FileIndexEntry[]> {
    const key = path.resolve(root);
    const maxFiles = options.maxFiles ?? DEFAULT_MAX_INDEX_FILES;
    let source: FileIndexRootSource = 'walk';
    let entries: FileIndexEntry[] | null = null;
    if (options.preferGit) {
      entries = await listGitFilesForRoot(key, maxFiles);
      if (entries) source = 'git';
    }
    if (!entries) {
      entries = await walkRootFiles(key, maxFiles);
    }
    this.liveRoots.set(key, { entries, builtAtMs: Date.now(), source });
    return entries;
  }

  async getRootEntries(root: string, maxFiles = DEFAULT_MAX_INDEX_FILES): Promise<FileIndexEntry[]> {
    const key = path.resolve(root);
    const existing = this.liveRoots.get(key);
    if (existing) return existing.entries;
    return this.indexRoot(key, { maxFiles });
  }

  async stageGitListing(input: FileIndexStageInput): Promise<{ readonly root: string; readonly stagedCount: number }> {
    const key = path.resolve(input.root);
    const maxFiles = input.maxFiles ?? DEFAULT_MAX_INDEX_FILES;
    let entries: FileIndexEntry[];
    if (input.entries) {
      entries = input.entries.slice(0, maxFiles).map((item) => normalizeEntry(key, item));
    } else if (input.paths) {
      entries = await resolvePathsBatch(key, input.paths, true, maxFiles);
    } else {
      const gitEntries = await listGitFilesForRoot(key, maxFiles);
      entries = gitEntries ?? (input.allowWalkFallback !== false ? await walkRootFiles(key, maxFiles) : []);
    }
    this.stagedRoots.set(key, { entries, stagedAtMs: Date.now() });
    return { root: key, stagedCount: entries.length };
  }

  commitStagedGit(root: string): { readonly root: string; readonly committed: boolean; readonly count: number } {
    const key = path.resolve(root);
    const staged = this.stagedRoots.get(key);
    if (!staged) return { root: key, committed: false, count: 0 };
    this.stagedRoots.delete(key);
    this.liveRoots.set(key, { entries: staged.entries, builtAtMs: Date.now(), source: 'staged-git' });
    return { root: key, committed: true, count: staged.entries.length };
  }

  discardStagedGit(root: string): { readonly root: string; readonly discarded: boolean } {
    const key = path.resolve(root);
    return { root: key, discarded: this.stagedRoots.delete(key) };
  }

  search(query: string, roots?: readonly string[], limit = DEFAULT_SEARCH_LIMIT): FileIndexSearchHit[] {
    const targetKeys = roots && roots.length > 0 ? roots.map((r) => path.resolve(r)) : [...this.liveRoots.keys()];
    const seen = new Set<string>();
    const candidates: { entry: FileIndexEntry; root: string }[] = [];
    for (const key of targetKeys) {
      const bucket = this.liveRoots.get(key);
      if (!bucket) continue;
      for (const entry of bucket.entries) {
        const resolved = path.resolve(entry.path);
        if (seen.has(resolved)) continue;
        seen.add(resolved);
        candidates.push({ entry, root: key });
      }
    }
    return rankFileIndexEntries(candidates, query, limit);
  }

  clearRoot(root?: string): void {
    if (!root) {
      this.liveRoots.clear();
      this.stagedRoots.clear();
      return;
    }
    const key = path.resolve(root);
    this.liveRoots.delete(key);
    this.stagedRoots.delete(key);
  }

  getStats(): FileIndexStats {
    const allKeys = new Set([...this.liveRoots.keys(), ...this.stagedRoots.keys()]);
    const roots: Record<string, FileIndexRootStats> = {};
    let totalLiveEntries = 0;
    let totalStagedEntries = 0;
    for (const key of allKeys) {
      const live = this.liveRoots.get(key);
      const staged = this.stagedRoots.get(key);
      const liveCount = live?.entries.length ?? 0;
      const stagedCount = staged?.entries.length ?? 0;
      totalLiveEntries += liveCount;
      totalStagedEntries += stagedCount;
      roots[key] = { liveCount, stagedCount, builtAtMs: live?.builtAtMs ?? 0, source: live?.source ?? 'staged-git' };
    }
    return { liveRoots: this.liveRoots.size, stagedRoots: this.stagedRoots.size, totalLiveEntries, totalStagedEntries, roots };
  }

  async handleRequest(req: FileIndexRequest): Promise<unknown> {
    switch (req.op) {
      case 'index-root':
      case 'refresh-root':
        return this.indexRoot(req.root, { maxFiles: req.maxFiles, preferGit: req.preferGit });
      case 'get-root-entries':
        return this.getRootEntries(req.root, req.maxFiles);
      case 'stage-git-listing':
        return this.stageGitListing(req);
      case 'commit-staged-git':
        return this.commitStagedGit(req.root);
      case 'discard-staged-git':
        return this.discardStagedGit(req.root);
      case 'search':
        return this.search(req.query, req.roots, req.limit);
      case 'clear-root':
        this.clearRoot(req.root);
        return { cleared: true };
      case 'stats':
        return this.getStats();
      case 'shutdown':
        this.clearRoot();
        return { shutdown: true };
    }
  }
}

export function attachFileIndexWorker(port: MessagePort): void {
  const store = new FileIndexStore();
  const onMessage = async (req: FileIndexRequest): Promise<void> => {
    try {
      const data = await store.handleRequest(req);
      port.postMessage({ id: req.id, ok: true, data } satisfies FileIndexResponse);
      if (req.op === 'shutdown') {
        port.off('message', onMessage);
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      port.postMessage({ id: req.id, ok: false, error: message } satisfies FileIndexResponse);
    }
  };
  port.on('message', onMessage);
}

if (!isMainThread && parentPort) {
  attachFileIndexWorker(parentPort);
}
