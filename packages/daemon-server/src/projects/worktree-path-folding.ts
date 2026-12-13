/**
 * Purpose: Cross-platform worktree-to-base-repo path folding and project candidate path validation.
 * Context: Folds MBot, Cindy, XDT, .worktrees, and Claude Code worktrees back to their base repository root while preserving POSIX/Windows separators.
 * Exports/Usage: Export foldWorktreePath, resolveGitWorktreeMainRoot, inspectProjectCandidatePath, resolveProjectRootForConversation, and types.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), git CLI, node:child_process, node:fs, node:path, ../orchestrator/group-workspace-dir.ts.
 */
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {
  expandTildeDir,
  isHomeDirPath,
  isPrivateMbotManagedPath,
} from '../orchestrator/group-workspace-dir.ts';

export type WorktreeContainerKind =
  | 'mbot-sibling'
  | 'mbot-in-repo'
  | 'cindy'
  | 'xdt'
  | 'worktrees'
  | 'claude'
  | 'git-common-dir';

export interface FoldedWorktreePath {
  readonly baseRepoPath: string;
  readonly worktreeName: string;
  readonly containerKind: WorktreeContainerKind;
  readonly worktreePath: string;
}

export interface ProjectPathInspection {
  readonly canonicalPath: string;
  readonly isHomeDir: boolean;
  readonly isGroupWorkspace: boolean;
  readonly worktreeFold: FoldedWorktreePath | null;
  readonly gitMainRepoRoot: string | null;
  readonly suggestedBaseRepoPath: string | null;
  readonly isChildWorktree: boolean;
}

const SINGLE_SEGMENT_CONTAINERS: Readonly<Record<string, WorktreeContainerKind>> = {
  '.cindy-worktrees': 'cindy',
  '.xdt-worktrees': 'xdt',
  '.worktrees': 'worktrees',
};

const GIT_PROBE_TIMEOUT_MS = 10_000;

function isWindowsStylePath(rawPath: string): boolean {
  return rawPath.includes('\\') || /^[A-Za-z]:/.test(rawPath) || rawPath.startsWith('\\\\');
}

function splitPathWithRoot(rawPath: string): {
  readonly pathImpl: typeof path.posix | typeof path.win32;
  readonly root: string;
  readonly segments: string[];
  readonly normalized: string;
} {
  const win = isWindowsStylePath(rawPath);
  const pathImpl = win ? path.win32 : path.posix;
  const trimmed = rawPath.trim();
  const parsed = pathImpl.parse(trimmed);
  const normalized = pathImpl.normalize(trimmed).replace(/[\\/]+$/, '') || parsed.root;
  const relFromRoot = normalized.slice(parsed.root.length);
  const segments = relFromRoot.split(/[\\/]+/).filter((seg) => seg.length > 0);
  return { pathImpl, root: parsed.root, segments, normalized };
}

function joinPreservingRoot(
  pathImpl: typeof path.posix | typeof path.win32,
  root: string,
  segments: readonly string[],
): string {
  if (segments.length === 0) return root || '.';
  if (!root) return pathImpl.join(...segments);
  return pathImpl.join(root, ...segments);
}

function buildFoldResult(
  pathImpl: typeof path.posix | typeof path.win32,
  root: string,
  baseSegments: readonly string[],
  worktreePathSegments: readonly string[],
  worktreeName: string,
  containerKind: WorktreeContainerKind,
): FoldedWorktreePath {
  return {
    baseRepoPath: joinPreservingRoot(pathImpl, root, baseSegments),
    worktreeName,
    containerKind,
    worktreePath: joinPreservingRoot(pathImpl, root, worktreePathSegments),
  };
}

function matchMbotWorktreeAt(
  segments: readonly string[],
  idx: number,
  pathImpl: typeof path.posix | typeof path.win32,
  root: string,
): FoldedWorktreePath | null {
  const after = segments.slice(idx + 1);
  if (after.length === 0) return null;
  if (after.length === 1) {
    if (idx === 0 && !root) return null;
    if (idx === 0) return null;
    return buildFoldResult(pathImpl, root, segments.slice(0, idx), segments.slice(0, idx + 2), after[0], 'mbot-in-repo');
  }
  const baseSegments = [...segments.slice(0, idx), after[0]];
  return buildFoldResult(pathImpl, root, baseSegments, segments.slice(0, idx + 3), after[1], 'mbot-sibling');
}

function matchContainerAt(
  segments: readonly string[],
  idx: number,
  pathImpl: typeof path.posix | typeof path.win32,
  root: string,
  win: boolean,
): FoldedWorktreePath | null {
  const seg = win ? segments[idx].toLowerCase() : segments[idx];
  if (seg === '.mbot-worktrees') {
    return matchMbotWorktreeAt(segments, idx, pathImpl, root);
  }
  const singleKind = SINGLE_SEGMENT_CONTAINERS[seg];
  if (singleKind && idx >= 1 && idx + 1 < segments.length) {
    return buildFoldResult(pathImpl, root, segments.slice(0, idx), segments.slice(0, idx + 2), segments[idx + 1], singleKind);
  }
  const nextSeg = idx + 1 < segments.length ? (win ? segments[idx + 1].toLowerCase() : segments[idx + 1]) : '';
  if (seg === '.claude' && nextSeg === 'worktrees' && idx >= 1 && idx + 2 < segments.length) {
    return buildFoldResult(pathImpl, root, segments.slice(0, idx), segments.slice(0, idx + 3), segments[idx + 2], 'claude');
  }
  return null;
}

export function foldWorktreePath(rawPath: string): FoldedWorktreePath | null {
  if (!rawPath || !rawPath.trim()) return null;
  const win = isWindowsStylePath(rawPath);
  const { pathImpl, root, segments } = splitPathWithRoot(rawPath);
  for (let i = 0; i < segments.length; i += 1) {
    const matched = matchContainerAt(segments, i, pathImpl, root, win);
    if (matched) return matched;
  }
  return null;
}

function runGitProbe(cwd: string, args: readonly string[]): Promise<string | null> {
  return new Promise((resolve) => {
    execFile('git', args, { cwd, encoding: 'utf8', timeout: GIT_PROBE_TIMEOUT_MS }, (err, stdout) => {
      if (err) {
        resolve(null);
        return;
      }
      const trimmed = (stdout ?? '').trim();
      resolve(trimmed.length > 0 ? trimmed : null);
    });
  });
}

function safeRealpathSync(targetPath: string): string {
  try {
    return fs.realpathSync(targetPath);
  } catch {
    return path.resolve(targetPath);
  }
}

export function toCanonicalLocalPath(rawPath: string): string {
  const expanded = expandTildeDir(rawPath);
  return safeRealpathSync(path.resolve(expanded));
}

export async function resolveGitWorktreeMainRoot(dirPath: string): Promise<string | null> {
  if (!dirPath || !fs.existsSync(dirPath)) return null;
  const [topLevel, commonDir, isBare] = await Promise.all([
    runGitProbe(dirPath, ['rev-parse', '--show-toplevel']),
    runGitProbe(dirPath, ['rev-parse', '--git-common-dir']),
    runGitProbe(dirPath, ['rev-parse', '--is-bare-repository']),
  ]);
  if (!topLevel || !commonDir || isBare === 'true') return null;
  const resolvedTop = safeRealpathSync(topLevel);
  const absCommon = path.isAbsolute(commonDir) ? commonDir : path.resolve(dirPath, commonDir);
  const resolvedCommon = safeRealpathSync(absCommon);
  if (path.basename(resolvedCommon) !== '.git') return null;
  const mainRepoRoot = safeRealpathSync(path.dirname(resolvedCommon));
  return mainRepoRoot !== resolvedTop ? mainRepoRoot : null;
}

export async function inspectProjectCandidatePath(
  rawPath: string,
  options?: { readonly stateDir?: string },
): Promise<ProjectPathInspection> {
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed.includes('\0')) {
    throw Object.assign(new Error('Project path is empty or contains invalid null byte.'), { status: 400, code: 'INVALID_PATH' });
  }
  const canonicalPath = toCanonicalLocalPath(trimmed);
  const isHomeDir = isHomeDirPath(canonicalPath);
  const isGroupWorkspace = isPrivateMbotManagedPath(canonicalPath, options?.stateDir);
  const worktreeFold = foldWorktreePath(canonicalPath);
  const gitMainRepoRoot = await resolveGitWorktreeMainRoot(canonicalPath);
  const suggestedBaseRepoPath = gitMainRepoRoot ?? (worktreeFold ? toCanonicalLocalPath(worktreeFold.baseRepoPath) : null);
  const isChildWorktree = Boolean(
    gitMainRepoRoot || (worktreeFold && toCanonicalLocalPath(worktreeFold.worktreePath) === canonicalPath),
  );
  return { canonicalPath, isHomeDir, isGroupWorkspace, worktreeFold, gitMainRepoRoot, suggestedBaseRepoPath, isChildWorktree };
}

function pickFirstNonPrivateExtraDir(meta: Record<string, unknown> | undefined, stateDir?: string): string {
  if (!Array.isArray(meta?.extraDirs)) return '';
  for (const raw of meta.extraDirs) {
    if (typeof raw !== 'string') continue;
    const trimmed = raw.trim();
    if (!trimmed || trimmed === '.' || trimmed === 'default' || isHomeDirPath(trimmed)) continue;
    if (!isPrivateMbotManagedPath(trimmed, stateDir)) return trimmed;
  }
  return '';
}

function resolveCleanProjectDir(meta: Record<string, unknown> | undefined, stateDir?: string): string {
  const raw = typeof meta?.projectDir === 'string' ? meta.projectDir.trim() : '';
  return raw && !isHomeDirPath(raw) && !isPrivateMbotManagedPath(raw, stateDir) ? raw : '';
}

function isUnresolvableRoot(rawCandidate: string, stateDir?: string): boolean {
  if (!rawCandidate || rawCandidate === '.' || rawCandidate === 'default') return true;
  return isHomeDirPath(rawCandidate) || isPrivateMbotManagedPath(rawCandidate, stateDir);
}

export function resolveProjectRootForConversation(
  conv: { readonly cwd: string; readonly meta?: Record<string, unknown> },
  stateDir?: string,
): { readonly projectRootPath: string | null; readonly executionPath: string | null } {
  const cleanProjectDir = resolveCleanProjectDir(conv.meta, stateDir);
  const rawCwd = conv.cwd.trim();
  const isPrivateCwd = rawCwd.length > 0 && isPrivateMbotManagedPath(rawCwd, stateDir);
  const fallbackCandidate = isPrivateCwd ? pickFirstNonPrivateExtraDir(conv.meta, stateDir) : rawCwd;
  const rootCandidate = cleanProjectDir || fallbackCandidate;
  if (isUnresolvableRoot(rootCandidate, stateDir)) {
    return { projectRootPath: null, executionPath: null };
  }
  const canonicalCandidate = toCanonicalLocalPath(rootCandidate);
  const folded = foldWorktreePath(canonicalCandidate);
  const projectRootPath = folded ? toCanonicalLocalPath(folded.baseRepoPath) : canonicalCandidate;
  const executionPath = !isPrivateCwd && rawCwd ? toCanonicalLocalPath(rawCwd) : projectRootPath;
  return { projectRootPath, executionPath };
}
