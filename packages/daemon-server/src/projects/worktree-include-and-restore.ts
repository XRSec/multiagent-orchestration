/**
 * Purpose: Worktree untracked file inclusion (.worktreeinclude), keep protection (.worktree-keep), Git status probe, and missing-worktree restore.
 * Context: Implements T151 (A-103) worktree file propagation, deletion guard, GET /api/projects/git-status, and conversation worktree restore APIs.
 * Exports/Usage: Export copyWorktreeIncludeFiles, hasWorktreeKeepMarker, getProjectGitStatus, getConversationWorktreeStatus, restoreConversationWorktree, and types.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), git CLI, ../contracts.ts, ../http/workspace-files-roots.ts, ../orchestrator/git-worktree-manager.ts, ./worktree-path-folding.ts.
 */
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { ConversationRecord, DaemonServiceFacade } from '../contracts.ts';
import { isPathInsideRoot } from '../http/workspace-files-roots.ts';
import { listManagedWorktrees } from '../orchestrator/git-worktree-manager.ts';
import { expandTildeDir } from '../orchestrator/group-workspace-dir.ts';
import type { ProjectStore } from './project-store.ts';
import { foldWorktreePath, resolveProjectRootForConversation, toCanonicalLocalPath } from './worktree-path-folding.ts';

export const WORKTREE_INCLUDE_FILENAME = '.worktreeinclude';
export const WORKTREE_KEEP_FILENAME = '.worktree-keep';
export const MAX_WORKTREE_INCLUDE_FILE_BYTES = 5 * 1024 * 1024;
const MAX_WALKED_FILES = 25_000;
const GIT_TIMEOUT_MS = 15_000;
const GIT_MAX_BUFFER_BYTES = 8 * 1024 * 1024;
const IGNORED_WALK_DIRS = new Set(['.git', 'node_modules']);
const GLOB_TOKENS: Readonly<Record<string, string>> = { '**/': '(?:.+/)?', '/**': '/.*', '**': '.*', '*': '[^/]*', '?': '[^/]' };

export interface LinkedWorktreeStatusEntry {
  readonly path: string; readonly name: string; readonly branch: string | null;
  readonly isMain: boolean; readonly isDirty: boolean;
  readonly activeSessionCount: number; readonly sessionCount: number;
}
export interface ProjectGitStatusResult {
  readonly isGitRepo: boolean; readonly isInsideWorktree: boolean; readonly repoRoot: string | null;
  readonly currentBranch: string | null; readonly branches: readonly string[];
  readonly dirtyFileCount: number; readonly linkedWorktrees: readonly LinkedWorktreeStatusEntry[];
}
export type ConversationWorktreeStatusReason =
  | 'not_worktree' | 'exists' | 'missing_dir_branch_present' | 'missing_dir_branch_absent' | 'missing_repo';
export interface ConversationWorktreeStatusResult {
  readonly conversationId: string; readonly isWorktreeConversation: boolean; readonly exists: boolean;
  readonly canRestore: boolean; readonly worktreePath: string; readonly projectRootPath: string | null;
  readonly branch: string | null; readonly branchExists: boolean; readonly reason: ConversationWorktreeStatusReason;
}
export interface RestoreConversationWorktreeResult {
  readonly ok: true; readonly conversationId: string; readonly worktreePath: string; readonly projectRootPath: string;
  readonly branch: string; readonly restoredFromExistingBranch: boolean; readonly copiedIncludeFiles: readonly string[];
}
interface WorktreeIncludeRule { readonly negated: boolean; readonly regex: RegExp; }
interface GitCmdResult { readonly ok: boolean; readonly stdout: string; readonly stderr: string; }

function svcErr(status: number, code: string, message: string): Error {
  return Object.assign(new Error(message), { status, code });
}

function runGit(cwd: string, args: readonly string[]): Promise<GitCmdResult> {
  return new Promise((resolve) => {
    if (!cwd || !fs.existsSync(cwd)) {
      resolve({ ok: false, stdout: '', stderr: `Directory does not exist: ${cwd}` });
      return;
    }
    execFile('git', args, { cwd, encoding: 'utf8', maxBuffer: GIT_MAX_BUFFER_BYTES, timeout: GIT_TIMEOUT_MS }, (err, stdout, stderr) => {
      if (err) { resolve({ ok: false, stdout: stdout ?? '', stderr: (stderr ?? '').trim() || err.message }); return; }
      resolve({ ok: true, stdout: stdout ?? '', stderr: (stderr ?? '').trim() });
    });
  });
}

async function safeRealpath(targetPath: string): Promise<string> {
  try { return await fs.promises.realpath(targetPath); } catch { return path.resolve(targetPath); }
}

function canonicalizeWithExistingParent(rawPath: string): string {
  const resolved = path.resolve(expandTildeDir(rawPath));
  const missingTail: string[] = [];
  let cursor = resolved;
  while (!fs.existsSync(cursor)) {
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    missingTail.unshift(path.basename(cursor));
    cursor = parent;
  }
  try {
    const realBase = fs.realpathSync(cursor);
    return missingTail.length > 0 ? path.join(realBase, ...missingTail) : realBase;
  } catch { return resolved; }
}

function isExistingDirSync(targetPath: string): boolean {
  try { return fs.statSync(targetPath).isDirectory(); } catch { return false; }
}

export function hasWorktreeKeepMarker(worktreePath: string): boolean {
  return Boolean(worktreePath && fs.existsSync(path.join(worktreePath, WORKTREE_KEEP_FILENAME)));
}

function globToRegexBody(glob: string): string {
  return glob.replace(/\*\*\/|\/\*\*|\*\*|\*|\?|[.+^${}()|[\]\\]/g, (tok) => GLOB_TOKENS[tok] ?? `\\${tok}`);
}

function parseIncludeRule(rawLine: string): WorktreeIncludeRule | null {
  const trimmed = rawLine.replace(/\r$/, '').trim();
  if (!trimmed || trimmed.startsWith('#')) return null;
  const negated = trimmed.startsWith('!');
  const body = (negated ? trimmed.slice(1) : trimmed).replace(/^\\([#!])/, '$1');
  if (!body) return null;
  const dirOnly = body.endsWith('/');
  const withoutTrailing = dirOnly ? body.slice(0, -1) : body;
  const anchored = withoutTrailing.startsWith('/') || withoutTrailing.includes('/');
  const cleanPattern = withoutTrailing.replace(/^\/+/, '');
  if (!cleanPattern) return null;
  const regexBody = globToRegexBody(cleanPattern);
  const full = anchored
    ? (dirOnly ? `^${regexBody}/.+` : `^${regexBody}(?:/.*)?$`)
    : (dirOnly ? `(?:^|/)${regexBody}/.+` : `(?:^|/)${regexBody}(?:/.*)?$`);
  return { negated, regex: new RegExp(full) };
}

function matchesIncludeRules(relPosix: string, rules: readonly WorktreeIncludeRule[]): boolean {
  let matched = false;
  for (const rule of rules) {
    if (rule.regex.test(relPosix)) matched = !rule.negated;
  }
  return matched;
}

async function readWorktreeIncludeRules(canonicalRepo: string): Promise<WorktreeIncludeRule[]> {
  const includePath = path.join(canonicalRepo, WORKTREE_INCLUDE_FILENAME);
  try { await fs.promises.lstat(includePath); } catch { return []; }
  const realInclude = await safeRealpath(includePath);
  if (!isPathInsideRoot(canonicalRepo, realInclude)) return [];
  try {
    const stat = await fs.promises.stat(realInclude);
    if (!stat.isFile() || stat.size > 256 * 1024) return [];
    const raw = await fs.promises.readFile(realInclude, 'utf8');
    return raw.split(/\r?\n/).map(parseIncludeRule).filter((r): r is WorktreeIncludeRule => r !== null);
  } catch { return []; }
}

async function collectTrackedFilesSet(canonicalRepo: string): Promise<Set<string>> {
  const res = await runGit(canonicalRepo, ['ls-files', '-z']);
  const tracked = new Set<string>();
  if (!res.ok || !res.stdout) return tracked;
  for (const entry of res.stdout.split('\0')) { if (entry) tracked.add(entry.split(path.sep).join('/')); }
  return tracked;
}

async function walkUntrackedMatches(
  canonicalRepo: string,
  trackedSet: ReadonlySet<string>,
  rules: readonly WorktreeIncludeRule[],
): Promise<Array<{ relPosix: string; sourcePath: string }>> {
  const matches: Array<{ relPosix: string; sourcePath: string }> = [];
  const visitedDirs = new Set<string>([canonicalRepo]);
  const queue: Array<{ absDir: string; relPrefix: string }> = [{ absDir: canonicalRepo, relPrefix: '' }];
  let seenEntries = 0;

  while (queue.length > 0 && seenEntries < MAX_WALKED_FILES) {
    const current = queue.shift()!;
    let dirents: fs.Dirent[];
    try { dirents = await fs.promises.readdir(current.absDir, { withFileTypes: true }); } catch { continue; }
    for (const dirent of dirents) {
      if (seenEntries >= MAX_WALKED_FILES) break;
      seenEntries += 1;
      if (IGNORED_WALK_DIRS.has(dirent.name) || dirent.name === '..') continue;
      const absEntry = path.join(current.absDir, dirent.name);
      const realEntry = await safeRealpath(absEntry);
      if (!isPathInsideRoot(canonicalRepo, realEntry)) continue;
      const relPosix = current.relPrefix ? `${current.relPrefix}/${dirent.name}` : dirent.name;
      let stat: fs.Stats;
      try { stat = await fs.promises.stat(realEntry); } catch { continue; }
      if (stat.isDirectory()) {
        if (!visitedDirs.has(realEntry)) {
          visitedDirs.add(realEntry);
          queue.push({ absDir: realEntry, relPrefix: relPosix });
        }
        continue;
      }
      if (!stat.isFile() || stat.size > MAX_WORKTREE_INCLUDE_FILE_BYTES) continue;
      if (trackedSet.has(relPosix) || !matchesIncludeRules(relPosix, rules)) continue;
      matches.push({ relPosix, sourcePath: realEntry });
    }
  }
  return matches;
}

export async function copyWorktreeIncludeFiles(repoRoot: string, worktreePath: string): Promise<string[]> {
  const canonicalRepo = await safeRealpath(repoRoot);
  const canonicalWt = await safeRealpath(worktreePath);
  if (!isExistingDirSync(canonicalRepo) || !isExistingDirSync(canonicalWt)) return [];
  const rules = await readWorktreeIncludeRules(canonicalRepo);
  if (rules.length === 0) return [];
  const trackedSet = await collectTrackedFilesSet(canonicalRepo);
  const candidates = await walkUntrackedMatches(canonicalRepo, trackedSet, rules);
  const copied: string[] = [];
  for (const item of candidates) {
    const destPath = path.join(canonicalWt, ...item.relPosix.split('/'));
    if (!isPathInsideRoot(canonicalWt, destPath) || fs.existsSync(destPath)) continue;
    await fs.promises.mkdir(path.dirname(destPath), { recursive: true });
    const realParent = await safeRealpath(path.dirname(destPath));
    if (realParent !== canonicalWt && !isPathInsideRoot(canonicalWt, realParent)) continue;
    await fs.promises.copyFile(item.sourcePath, destPath);
    copied.push(item.relPosix);
  }
  return copied.sort();
}

function emptyGitStatus(): ProjectGitStatusResult {
  return { isGitRepo: false, isInsideWorktree: false, repoRoot: null, currentBranch: null, branches: [], dirtyFileCount: 0, linkedWorktrees: [] };
}

function collectSessionCountsByWorktree(facade: DaemonServiceFacade, stateDir?: string) {
  const sessionCounts = new Map<string, number>();
  const activeSessionCounts = new Map<string, number>();
  const activeConvIds = new Set((facade.listActiveTurns?.() ?? []).map((t) => t.conversationId));
  const activeConvs: ConversationRecord[] = facade.listConversations().filter((c) => c.trashedAt === null && c.archivedAt === null);
  for (const conv of activeConvs) {
    const execPath = resolveProjectRootForConversation(conv, stateDir).executionPath ?? toCanonicalLocalPath(conv.cwd);
    sessionCounts.set(execPath, (sessionCounts.get(execPath) ?? 0) + 1);
    if (activeConvIds.has(conv.id)) activeSessionCounts.set(execPath, (activeSessionCounts.get(execPath) ?? 0) + 1);
  }
  return { sessionCounts, activeSessionCounts };
}

async function resolveGitRootsForCwd(targetCwd: string): Promise<{ currentTopLevel: string; repoRoot: string } | null> {
  const [top, bare, common] = await Promise.all([
    runGit(targetCwd, ['rev-parse', '--show-toplevel']),
    runGit(targetCwd, ['rev-parse', '--is-bare-repository']),
    runGit(targetCwd, ['rev-parse', '--git-common-dir']),
  ]);
  if (!top.ok || !top.stdout.trim() || bare.stdout.trim() === 'true') return null;
  const currentTopLevel = await safeRealpath(top.stdout.trim());
  const rawCommon = common.stdout.trim();
  if (!common.ok || !rawCommon) return { currentTopLevel, repoRoot: currentTopLevel };
  const absCommon = path.isAbsolute(rawCommon) ? rawCommon : path.resolve(targetCwd, rawCommon);
  const resolvedCommon = await safeRealpath(absCommon);
  const repoRoot = path.basename(resolvedCommon) === '.git' ? await safeRealpath(path.dirname(resolvedCommon)) : currentTopLevel;
  return { currentTopLevel, repoRoot };
}

async function readCurrentBranch(cwd: string): Promise<string | null> {
  const sym = await runGit(cwd, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
  if (sym.ok && sym.stdout.trim()) return sym.stdout.trim();
  const rev = await runGit(cwd, ['rev-parse', '--abbrev-ref', 'HEAD']);
  const branch = rev.ok ? rev.stdout.trim() : '';
  return branch && branch !== 'HEAD' ? branch : null;
}

export async function getProjectGitStatus(
  facade: DaemonServiceFacade, rawCwd: string | null | undefined, stateDir?: string,
): Promise<ProjectGitStatusResult> {
  const trimmed = rawCwd?.trim() ?? '';
  if (!trimmed) throw svcErr(400, 'VALIDATION_ERROR', 'Query parameter "cwd" is required.');
  if (trimmed.includes('\0')) throw svcErr(400, 'VALIDATION_ERROR', 'Query parameter "cwd" contains invalid null byte.');
  const targetCwd = path.resolve(expandTildeDir(trimmed));
  if (!isExistingDirSync(targetCwd)) return emptyGitStatus();
  const roots = await resolveGitRootsForCwd(targetCwd);
  if (!roots) return emptyGitStatus();

  const [currentBranch, branchListRes, statusRes, managed] = await Promise.all([
    readCurrentBranch(roots.currentTopLevel),
    runGit(roots.repoRoot, ['for-each-ref', '--format=%(refname:short)', 'refs/heads']),
    runGit(roots.currentTopLevel, ['status', '--porcelain']),
    listManagedWorktrees(roots.repoRoot).catch(() => []),
  ]);
  const branches = branchListRes.ok ? branchListRes.stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean) : [];
  const dirtyFileCount = statusRes.ok ? statusRes.stdout.split(/\r?\n/).filter((l) => l.trim().length > 0).length : 0;
  const { sessionCounts, activeSessionCounts } = collectSessionCountsByWorktree(facade, stateDir);
  const linkedWorktrees: LinkedWorktreeStatusEntry[] = managed.map((wt) => {
    const wtCanonical = toCanonicalLocalPath(wt.path);
    return {
      path: wtCanonical, name: wt.isMain ? 'main' : path.basename(wtCanonical), branch: wt.branch,
      isMain: wt.isMain, isDirty: wt.isDirty,
      activeSessionCount: activeSessionCounts.get(wtCanonical) ?? 0,
      sessionCount: sessionCounts.get(wtCanonical) ?? 0,
    };
  });
  return {
    isGitRepo: true, isInsideWorktree: roots.currentTopLevel !== roots.repoRoot,
    repoRoot: roots.repoRoot, currentBranch, branches, dirtyFileCount, linkedWorktrees,
  };
}

async function isGitRepoDir(dirPath: string): Promise<boolean> { return (await runGit(dirPath, ['rev-parse', '--git-dir'])).ok; }
async function gitBranchExists(repoRoot: string, branch: string): Promise<boolean> { return (await runGit(repoRoot, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`])).ok; }
async function gitHasHeadCommit(repoRoot: string): Promise<boolean> { return (await runGit(repoRoot, ['rev-parse', '--verify', 'HEAD'])).ok; }

export async function getConversationWorktreeStatus(
  facade: DaemonServiceFacade, conversationId: string,
): Promise<ConversationWorktreeStatusResult> {
  const conv = facade.getConversation(conversationId);
  if (!conv) throw svcErr(404, 'NOT_FOUND', `Conversation not found: ${conversationId}`);
  const folded = foldWorktreePath(conv.cwd);
  const metaBranch = typeof conv.meta?.worktreeBranch === 'string' ? conv.meta.worktreeBranch.trim() : '';
  const isWorktreeConversation = Boolean(metaBranch || folded);
  const worktreePath = canonicalizeWithExistingParent(conv.cwd);
  const exists = isExistingDirSync(worktreePath);
  if (!isWorktreeConversation) {
    return {
      conversationId: conv.id, isWorktreeConversation: false, exists, canRestore: false,
      worktreePath, projectRootPath: null, branch: null, branchExists: false, reason: 'not_worktree',
    };
  }
  const metaProjectDir = typeof conv.meta?.projectDir === 'string' ? conv.meta.projectDir.trim() : '';
  const rawRoot = metaProjectDir || folded?.baseRepoPath || '';
  const projectRootPath = rawRoot ? canonicalizeWithExistingParent(rawRoot) : null;
  const projectRepoExists = Boolean(projectRootPath && isExistingDirSync(projectRootPath) && (await isGitRepoDir(projectRootPath)));
  const branch = metaBranch || (exists ? await readCurrentBranch(worktreePath) : null) || folded?.worktreeName || null;
  const branchExists = projectRepoExists && branch ? await gitBranchExists(projectRootPath!, branch) : false;
  const baseHasCommit = projectRepoExists ? await gitHasHeadCommit(projectRootPath!) : false;
  const reason: ConversationWorktreeStatusReason = exists
    ? 'exists'
    : !projectRepoExists ? 'missing_repo' : branchExists ? 'missing_dir_branch_present' : 'missing_dir_branch_absent';
  const canRestore = !exists && projectRepoExists && (branchExists || (Boolean(branch) && baseHasCommit));
  return { conversationId: conv.id, isWorktreeConversation: true, exists, canRestore, worktreePath, projectRootPath, branch, branchExists, reason };
}

export async function restoreConversationWorktree(
  facade: DaemonServiceFacade, store: ProjectStore, conversationId: string,
): Promise<RestoreConversationWorktreeResult> {
  const status = await getConversationWorktreeStatus(facade, conversationId);
  if (!status.isWorktreeConversation) throw svcErr(400, 'NOT_WORKTREE_CONVERSATION', `Conversation ${conversationId} is not a worktree conversation.`);
  if (!status.projectRootPath || status.reason === 'missing_repo') throw svcErr(404, 'PROJECT_REPO_NOT_FOUND', 'Base project git repository was not found on disk.');
  if (!status.branch) throw svcErr(400, 'VALIDATION_ERROR', 'Worktree branch name is missing and cannot be restored.');
  if (status.exists) {
    return {
      ok: true, conversationId: status.conversationId, worktreePath: status.worktreePath, projectRootPath: status.projectRootPath,
      branch: status.branch, restoredFromExistingBranch: true, copiedIncludeFiles: [],
    };
  }
  await runGit(status.projectRootPath, ['worktree', 'prune']);
  await fs.promises.mkdir(path.dirname(status.worktreePath), { recursive: true });
  const baseBranch = store.getProjectByRootPath(status.projectRootPath)?.defaultBaseBranch?.trim() || 'HEAD';
  const addArgs = status.branchExists
    ? ['worktree', 'add', status.worktreePath, status.branch]
    : ['worktree', 'add', '-b', status.branch, status.worktreePath, baseBranch];
  const added = await runGit(status.projectRootPath, addArgs);
  if (!added.ok) throw svcErr(409, 'WORKTREE_RESTORE_FAILED', added.stderr || 'Failed to restore worktree.');
  const realWtPath = await safeRealpath(status.worktreePath);
  const copiedIncludeFiles = await copyWorktreeIncludeFiles(status.projectRootPath, realWtPath);
  return {
    ok: true, conversationId: status.conversationId, worktreePath: realWtPath,
    projectRootPath: status.projectRootPath, branch: status.branch,
    restoredFromExistingBranch: status.branchExists, copiedIncludeFiles,
  };
}
