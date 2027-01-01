/**
 * Purpose: Git worktree isolation manager with atomic staging markers and dead-PID orphan garbage collection.
 * Context: Provides safe worktree listing, creation, dirty/main removal guards, and crash-safe .mbot-preparing cleanup (Cindy #15134, Orca #65383).
 * Exports/Usage: Export listManagedWorktrees, createIsolatedWorktree, verifyWorktreeBindingConsistency, assertWorktreeBindingConsistency, reclaimOrphanPreparingWorktrees, removeManagedWorktree, listPreparingMarkers, and types.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), git CLI, node:child_process, node:crypto, node:fs, node:path.
 */
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { copyWorktreeIncludeFiles, hasWorktreeKeepMarker } from '../projects/worktree-include-and-restore.ts';

export const PREPARING_MARKER_SUFFIX = '.mbot-preparing';
const GIT_MAX_BUFFER_BYTES = 8 * 1024 * 1024;
const GIT_TIMEOUT_MS = 20_000;

export interface PreparingMarkerPayload { readonly pid: number; readonly createdAt: string; readonly branchName?: string; readonly worktreePath?: string; }
export interface PreparingMarkerInfo { readonly markerPath: string; readonly worktreePath: string; readonly ownerPid: number | null; readonly createdAt: string | null; readonly ownerAlive: boolean; readonly isOrphan: boolean; }
export interface ManagedWorktreeInfo {
  readonly path: string; readonly head: string; readonly branch: string | null;
  readonly isMain: boolean; readonly isBare: boolean; readonly isDetached: boolean;
  readonly isDirty: boolean; readonly isOrphanPreparing: boolean;
  readonly ownerPid?: number; readonly ownerAlive?: boolean;
}
export interface ListWorktreesOptions { readonly worktreeRootDir?: string; readonly isPidAlive?: (pid: number) => boolean; }
export interface CreateIsolatedWorktreeInput { readonly repoRoot: string; readonly baseRef?: string; readonly branchName?: string; readonly taskLabel: string; readonly worktreeRootDir?: string; }
export interface ReclaimOrphansOptions { readonly worktreeRootDir?: string; readonly isPidAlive?: (pid: number) => boolean; }
export interface ReclaimOrphansResult { readonly ok: true; readonly repoRoot: string; readonly reclaimed: readonly string[]; readonly preserved: readonly string[]; readonly pruned: boolean; }
export interface RemoveWorktreeInput { readonly repoRoot: string; readonly worktreePath: string; readonly force?: boolean; }
export type RemoveWorktreeFailureReason = 'main_worktree' | 'dirty_worktree' | 'not_found' | 'kept_by_marker';
export interface RemoveWorktreeResult { readonly ok: boolean; readonly path?: string; readonly error?: string; readonly reason?: RemoveWorktreeFailureReason; }
export type WorktreeBindingMismatchReason = 'missing_worktree' | 'repo_mismatch' | 'branch_mismatch' | 'base_ref_mismatch';
export interface WorktreeBindingExpectation { readonly repoDir: string; readonly worktreePath: string; readonly baseRef?: string; readonly branchName?: string; }
export interface WorktreeBindingConsistencyResult {
  readonly ok: boolean; readonly repoRoot: string; readonly worktreePath: string;
  readonly actualRepoRoot: string | null; readonly branch: string | null; readonly head: string | null;
  readonly baseRef?: string; readonly reason?: WorktreeBindingMismatchReason; readonly message?: string;
}
interface GitCmdResult { readonly ok: boolean; readonly stdout: string; readonly stderr: string; }
interface RawPorcelainEntry { path: string; head: string; branch: string | null; isBare: boolean; isDetached: boolean; isPrunable: boolean; }

function worktreeError(status: number, code: string, message: string): Error {
  return Object.assign(new Error(message), { status, code });
}

function runGit(cwd: string, args: readonly string[]): Promise<GitCmdResult> {
  return new Promise((resolve) => {
    if (!cwd || !fs.existsSync(cwd)) {
      resolve({ ok: false, stdout: '', stderr: `Directory does not exist: ${cwd}` });
      return;
    }
    execFile('git', args, { cwd, encoding: 'utf8', maxBuffer: GIT_MAX_BUFFER_BYTES, timeout: GIT_TIMEOUT_MS }, (err, stdout, stderr) => {
      const errText = (stderr ?? '').trim();
      if (err) {
        resolve({ ok: false, stdout: stdout ?? '', stderr: errText || err.message });
        return;
      }
      resolve({ ok: true, stdout: stdout ?? '', stderr: errText });
    });
  });
}

async function safeRealpath(targetPath: string): Promise<string> {
  try {
    return await fs.promises.realpath(targetPath);
  } catch {
    return path.resolve(targetPath);
  }
}

export function defaultIsPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === 'EPERM';
  }
}

export function resolveDefaultWorktreeRoot(repoRoot: string): string {
  const resolved = path.resolve(repoRoot);
  return path.join(path.dirname(resolved), '.mbot-worktrees', path.basename(resolved));
}

async function resolveGitRepoRoot(cwd: string): Promise<string> {
  const resolvedInput = path.resolve(cwd);
  const top = await runGit(resolvedInput, ['rev-parse', '--show-toplevel']);
  if (!top.ok || !top.stdout.trim()) {
    throw worktreeError(400, 'NOT_GIT_REPO', `Path is not a git repository: ${resolvedInput}`);
  }
  return safeRealpath(top.stdout.trim());
}

function parsePorcelainBlock(block: string): RawPorcelainEntry | null {
  const entry: RawPorcelainEntry = { path: '', head: '', branch: null, isBare: false, isDetached: false, isPrunable: false };
  for (const line of block.split(/\r?\n/)) {
    if (line.startsWith('worktree ')) entry.path = line.slice('worktree '.length).trim();
    else if (line.startsWith('HEAD ')) entry.head = line.slice('HEAD '.length).trim();
    else if (line.startsWith('branch ')) {
      const rawRef = line.slice('branch '.length).trim();
      entry.branch = rawRef.startsWith('refs/heads/') ? rawRef.slice('refs/heads/'.length) : rawRef;
    } else if (line === 'bare') entry.isBare = true;
    else if (line === 'detached') entry.isDetached = true;
    else if (line === 'prunable' || line.startsWith('prunable ')) entry.isPrunable = true;
  }
  return entry.path ? entry : null;
}

export function parseWorktreePorcelain(stdout: string): RawPorcelainEntry[] {
  const entries: RawPorcelainEntry[] = [];
  for (const block of stdout.trim().split(/\r?\n\r?\n+/)) {
    if (!block.trim()) continue;
    const parsed = parsePorcelainBlock(block);
    if (parsed) entries.push(parsed);
  }
  return entries;
}

async function isWorktreeDirty(worktreePath: string): Promise<boolean> {
  if (!fs.existsSync(worktreePath)) return false;
  const status = await runGit(worktreePath, ['status', '--porcelain']);
  return status.ok && status.stdout.trim().length > 0;
}

async function readPreparingMarkerFile(
  markerPath: string,
  isPidAlive: (pid: number) => boolean,
): Promise<PreparingMarkerInfo | null> {
  if (!fs.existsSync(markerPath)) return null;
  const worktreePath = markerPath.slice(0, -PREPARING_MARKER_SUFFIX.length);
  try {
    const parsed = JSON.parse(await fs.promises.readFile(markerPath, 'utf8')) as Partial<PreparingMarkerPayload>;
    const ownerPid = typeof parsed.pid === 'number' && Number.isInteger(parsed.pid) && parsed.pid > 0 ? parsed.pid : null;
    const createdAt = typeof parsed.createdAt === 'string' ? parsed.createdAt : null;
    const ownerAlive = ownerPid !== null ? isPidAlive(ownerPid) : false;
    return { markerPath, worktreePath, ownerPid, createdAt, ownerAlive, isOrphan: !ownerAlive };
  } catch {
    return { markerPath, worktreePath, ownerPid: null, createdAt: null, ownerAlive: false, isOrphan: true };
  }
}

async function collectMarkerScanDirs(resolvedRepoRoot: string, rawEntries: readonly RawPorcelainEntry[], worktreeRootDir?: string): Promise<string[]> {
  const dirs = new Set<string>();
  dirs.add(path.resolve(worktreeRootDir?.trim() || resolveDefaultWorktreeRoot(resolvedRepoRoot)));
  for (const entry of rawEntries) {
    dirs.add(path.dirname(await safeRealpath(entry.path)));
  }
  return [...dirs];
}

export async function listPreparingMarkers(repoRoot: string, options: ListWorktreesOptions = {}): Promise<PreparingMarkerInfo[]> {
  const resolvedRepoRoot = await resolveGitRepoRoot(repoRoot);
  const checkAlive = options.isPidAlive ?? defaultIsPidAlive;
  const porcelain = await runGit(resolvedRepoRoot, ['worktree', 'list', '--porcelain']);
  const rawEntries = porcelain.ok ? parseWorktreePorcelain(porcelain.stdout) : [];
  const scanDirs = await collectMarkerScanDirs(resolvedRepoRoot, rawEntries, options.worktreeRootDir);
  const seen = new Set<string>();
  const markers: PreparingMarkerInfo[] = [];
  for (const dir of scanDirs) {
    if (!fs.existsSync(dir)) continue;
    for (const dirent of await fs.promises.readdir(dir, { withFileTypes: true })) {
      if (!dirent.isFile() || !dirent.name.endsWith(PREPARING_MARKER_SUFFIX)) continue;
      const markerPath = await safeRealpath(path.join(dir, dirent.name));
      if (seen.has(markerPath)) continue;
      seen.add(markerPath);
      const info = await readPreparingMarkerFile(markerPath, checkAlive);
      if (info) markers.push(info);
    }
  }
  return markers;
}

export async function listManagedWorktrees(repoRoot: string, options: ListWorktreesOptions = {}): Promise<ManagedWorktreeInfo[]> {
  const resolvedRepoRoot = await resolveGitRepoRoot(repoRoot);
  const checkAlive = options.isPidAlive ?? defaultIsPidAlive;
  const listed = await runGit(resolvedRepoRoot, ['worktree', 'list', '--porcelain']);
  if (!listed.ok) throw worktreeError(500, 'GIT_WORKTREE_LIST_FAILED', listed.stderr || 'git worktree list failed.');
  const rawEntries = parseWorktreePorcelain(listed.stdout);
  const results: ManagedWorktreeInfo[] = [];
  for (let i = 0; i < rawEntries.length; i += 1) {
    const raw = rawEntries[i];
    const wtPath = await safeRealpath(raw.path);
    const marker = await readPreparingMarkerFile(`${wtPath}${PREPARING_MARKER_SUFFIX}`, checkAlive);
    const dirty = !raw.isBare && !raw.isPrunable ? await isWorktreeDirty(wtPath) : false;
    results.push({
      path: wtPath,
      head: raw.head,
      branch: raw.branch,
      isMain: i === 0,
      isBare: raw.isBare,
      isDetached: raw.isDetached,
      isDirty: dirty,
      isOrphanPreparing: marker ? marker.isOrphan : false,
      ...(marker?.ownerPid !== undefined && marker.ownerPid !== null ? { ownerPid: marker.ownerPid } : {}),
      ...(marker ? { ownerAlive: marker.ownerAlive } : {}),
    });
  }
  return results;
}

function sanitizeSegment(raw: string, allowSlash = false): string {
  const pattern = allowSlash ? /[^A-Za-z0-9._/-]+/g : /[^A-Za-z0-9._-]+/g;
  const cleaned = raw.trim().replace(pattern, '-').replace(/^-+|-+$/g, '').replace(/\/+/g, '/').replace(/^\/+|\/+$/g, '');
  return cleaned || 'task';
}

async function resolveBranchAndDirName(repoRoot: string, taskLabel: string, explicitBranch?: string): Promise<{ branchName: string; dirName: string }> {
  const trimmedBranch = explicitBranch?.trim() ?? '';
  if (trimmedBranch.length > 0) {
    const check = await runGit(repoRoot, ['check-ref-format', '--branch', trimmedBranch]);
    if (!check.ok) throw worktreeError(400, 'INVALID_BRANCH_NAME', `Invalid git branch name: ${trimmedBranch}`);
    const baseDir = sanitizeSegment(taskLabel || trimmedBranch);
    return { branchName: trimmedBranch, dirName: baseDir };
  }
  const slug = sanitizeSegment(taskLabel);
  const generatedBranch = `${slug}-${randomBytes(3).toString('hex')}`;
  return { branchName: generatedBranch, dirName: generatedBranch };
}

async function resolveUniqueWorktreePath(worktreeRootDir: string, dirName: string): Promise<string> {
  const base = path.join(worktreeRootDir, dirName);
  if (!fs.existsSync(base) && !fs.existsSync(`${base}${PREPARING_MARKER_SUFFIX}`)) return base;
  return path.join(worktreeRootDir, `${dirName}-${randomBytes(2).toString('hex')}`);
}

export async function createIsolatedWorktree(input: CreateIsolatedWorktreeInput): Promise<ManagedWorktreeInfo> {
  const resolvedRepoRoot = await resolveGitRepoRoot(input.repoRoot);
  const baseRef = input.baseRef?.trim() || 'HEAD';
  const rootDirRaw = input.worktreeRootDir?.trim() || resolveDefaultWorktreeRoot(resolvedRepoRoot);
  await fs.promises.mkdir(rootDirRaw, { recursive: true });
  const worktreeRootDir = await safeRealpath(rootDirRaw);
  const { branchName, dirName } = await resolveBranchAndDirName(resolvedRepoRoot, input.taskLabel, input.branchName);
  const worktreePath = await resolveUniqueWorktreePath(worktreeRootDir, dirName);
  const markerPath = `${worktreePath}${PREPARING_MARKER_SUFFIX}`;
  const markerPayload: PreparingMarkerPayload = { pid: process.pid, createdAt: new Date().toISOString(), branchName, worktreePath };

  await fs.promises.writeFile(markerPath, `${JSON.stringify(markerPayload)}\n`, { flag: 'wx', mode: 0o600 });
  try {
    const added = await runGit(resolvedRepoRoot, ['worktree', 'add', '-b', branchName, worktreePath, baseRef]);
    if (!added.ok) throw worktreeError(409, 'WORKTREE_CREATE_FAILED', added.stderr || 'git worktree add failed.');
    await fs.promises.rm(markerPath, { force: true });
    const realWtPath = await safeRealpath(worktreePath);
    await copyWorktreeIncludeFiles(resolvedRepoRoot, realWtPath).catch(() => []);
    const all = await listManagedWorktrees(resolvedRepoRoot, { worktreeRootDir });
    const created = all.find((wt) => wt.path === realWtPath);
    if (!created) throw worktreeError(500, 'WORKTREE_NOT_FOUND_AFTER_CREATE', `Created worktree missing from list: ${realWtPath}`);
    return created;
  } catch (err) {
    await fs.promises.rm(worktreePath, { recursive: true, force: true }).catch(() => undefined);
    await runGit(resolvedRepoRoot, ['worktree', 'prune']);
    await fs.promises.rm(markerPath, { force: true }).catch(() => undefined);
    throw err;
  }
}

export async function reclaimOrphanPreparingWorktrees(
  repoRoot: string,
  options: ReclaimOrphansOptions = {},
): Promise<ReclaimOrphansResult> {
  const resolvedRepoRoot = await resolveGitRepoRoot(repoRoot);
  const markers = await listPreparingMarkers(resolvedRepoRoot, options);
  const reclaimed: string[] = [];
  const preserved: string[] = [];
  for (const marker of markers) {
    if (marker.ownerAlive) {
      preserved.push(marker.worktreePath);
      continue;
    }
    const resolvedTarget = await safeRealpath(marker.worktreePath);
    if (resolvedTarget !== resolvedRepoRoot && marker.worktreePath.length > 0) {
      await fs.promises.rm(marker.worktreePath, { recursive: true, force: true });
    }
    await fs.promises.rm(marker.markerPath, { force: true });
    reclaimed.push(marker.worktreePath);
  }
  const pruned = await runGit(resolvedRepoRoot, ['worktree', 'prune']);
  return { ok: true, repoRoot: resolvedRepoRoot, reclaimed, preserved, pruned: pruned.ok };
}

export async function removeManagedWorktree(input: RemoveWorktreeInput): Promise<RemoveWorktreeResult> {
  const resolvedRepoRoot = await resolveGitRepoRoot(input.repoRoot);
  const targetPath = await safeRealpath(input.worktreePath);
  const worktrees = await listManagedWorktrees(resolvedRepoRoot);
  const match = worktrees.find((wt) => wt.path === targetPath);
  if (!match) return { ok: false, reason: 'not_found', error: `Worktree not found: ${targetPath}` };
  if (match.isMain) return { ok: false, reason: 'main_worktree', error: 'Refusing to remove the main git worktree.' };
  if (!input.force && hasWorktreeKeepMarker(targetPath)) {
    return { ok: false, reason: 'kept_by_marker', error: 'Refusing to remove worktree protected by .worktree-keep marker.' };
  }
  if (match.isDirty && !input.force) {
    return { ok: false, reason: 'dirty_worktree', error: `Refusing to remove dirty worktree without force: ${targetPath}` };
  }
  const args = input.force ? ['worktree', 'remove', '--force', targetPath] : ['worktree', 'remove', targetPath];
  const removed = await runGit(resolvedRepoRoot, args);
  if (!removed.ok) {
    await runGit(resolvedRepoRoot, ['worktree', 'prune']);
    if (fs.existsSync(targetPath)) return { ok: false, error: removed.stderr || 'Failed to remove worktree.' };
  }
  await fs.promises.rm(`${targetPath}${PREPARING_MARKER_SUFFIX}`, { force: true }).catch(() => undefined);
  return { ok: true, path: targetPath };
}

async function resolveWorktreeActualRepoRoot(worktreePath: string): Promise<string | null> {
  const common = await runGit(worktreePath, ['rev-parse', '--git-common-dir']);
  const rawCommon = common.stdout.trim();
  if (!common.ok || !rawCommon) return null;
  const absCommon = path.isAbsolute(rawCommon) ? rawCommon : path.resolve(worktreePath, rawCommon);
  const realCommon = await safeRealpath(absCommon);
  return path.basename(realCommon) === '.git' ? safeRealpath(path.dirname(realCommon)) : realCommon;
}

async function checkWorktreeBaseRef(
  repoRoot: string,
  headSha: string,
  baseRef: string,
): Promise<{ ok: boolean; message?: string }> {
  const baseCommit = await runGit(repoRoot, ['rev-parse', '--verify', `${baseRef}^{commit}`]);
  const baseSha = baseCommit.stdout.trim();
  if (!baseCommit.ok || !baseSha) {
    return { ok: false, message: `Expected baseRef "${baseRef}" does not resolve in repository "${repoRoot}".` };
  }
  const ancestor = await runGit(repoRoot, ['merge-base', '--is-ancestor', baseSha, headSha]);
  if (!ancestor.ok) {
    return { ok: false, message: `Worktree HEAD "${headSha}" does not descend from baseRef "${baseRef}" (${baseSha}).` };
  }
  return { ok: true };
}

function bindingMismatch(
  base: { repoRoot: string; worktreePath: string; actualRepoRoot: string | null; branch: string | null; head: string | null; baseRef?: string },
  reason: WorktreeBindingMismatchReason,
  message: string,
): WorktreeBindingConsistencyResult {
  return { ok: false, ...base, reason, message };
}

export async function verifyWorktreeBindingConsistency(
  expected: WorktreeBindingExpectation,
): Promise<WorktreeBindingConsistencyResult> {
  const repoRoot = await resolveGitRepoRoot(expected.repoDir);
  const worktreePath = await safeRealpath(expected.worktreePath);
  const baseRef = expected.baseRef?.trim() || undefined;
  const empty = { repoRoot, worktreePath, actualRepoRoot: null, branch: null, head: null, ...(baseRef ? { baseRef } : {}) };
  if (!fs.existsSync(worktreePath)) {
    return bindingMismatch(empty, 'missing_worktree', `Worktree path does not exist: ${worktreePath}`);
  }
  const actualRepoRoot = await resolveWorktreeActualRepoRoot(worktreePath);
  const matched = (await listManagedWorktrees(repoRoot)).find((wt) => wt.path === worktreePath);
  const ctx = { repoRoot, worktreePath, actualRepoRoot, branch: matched?.branch ?? null, head: matched?.head ?? null, ...(baseRef ? { baseRef } : {}) };
  if (!actualRepoRoot || actualRepoRoot !== repoRoot || !matched) {
    return bindingMismatch(ctx, 'repo_mismatch', `Worktree "${worktreePath}" belongs to "${actualRepoRoot ?? 'unknown'}" instead of "${repoRoot}".`);
  }
  const expectedBranch = expected.branchName?.trim();
  if (expectedBranch && matched.branch !== expectedBranch) {
    return bindingMismatch(ctx, 'branch_mismatch', `Worktree branch "${matched.branch ?? 'detached'}" does not match expected "${expectedBranch}".`);
  }
  if (baseRef) {
    const baseCheck = await checkWorktreeBaseRef(repoRoot, matched.head, baseRef);
    if (!baseCheck.ok) return bindingMismatch(ctx, 'base_ref_mismatch', baseCheck.message!);
  }
  return { ok: true, ...ctx };
}

export async function assertWorktreeBindingConsistency(
  expected: WorktreeBindingExpectation,
): Promise<WorktreeBindingConsistencyResult> {
  const res = await verifyWorktreeBindingConsistency(expected);
  if (!res.ok) {
    throw Object.assign(
      worktreeError(409, 'WORKTREE_BINDING_MISMATCH', res.message ?? 'Worktree binding mismatch.'),
      { reason: res.reason },
    );
  }
  return res;
}
