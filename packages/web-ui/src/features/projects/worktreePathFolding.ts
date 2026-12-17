/**
 * Purpose: Pure browser-safe cross-platform worktree-to-base-repo path folder and conversation project root resolver.
 * Context: Mirrors T149 backend worktree-path-folding.ts in Web UI so sidebar grouping folds all worktrees under their parent project.
 * Exports/Usage: Export foldWorktreePath, normalizeProjectPath, extractPathBasename, isGroupDedicatedWorkspacePath, resolveProjectRootForConversation.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true), zero Node built-ins (browser Vite safe).
 */
import { i18n } from '../../i18n/index.ts';
import { isPrivateMbotInternalPath } from '../home/homeWorkspacePathFilter.ts';

export type WorktreeContainerKind =
  | 'mbot-sibling'
  | 'mbot-in-repo'
  | 'cindy'
  | 'xdt'
  | 'worktrees'
  | 'claude';

export interface FoldedWorktreePath {
  readonly baseRepoPath: string;
  readonly worktreeName: string;
  readonly containerKind: WorktreeContainerKind;
  readonly worktreePath: string;
}

export interface ConversationProjectResolution {
  readonly projectRootPath: string | null;
  readonly executionPath: string | null;
  readonly folded: FoldedWorktreePath | null;
}

const SINGLE_SEGMENT_CONTAINERS: Readonly<Record<string, WorktreeContainerKind>> = {
  '.cindy-worktrees': 'cindy',
  '.xdt-worktrees': 'xdt',
  '.worktrees': 'worktrees',
};

const GROUP_WORKSPACE_SEGMENT_RE = /(?:^|[\\/])workspaces[\\/]groups(?:[\\/]|$)/i;

function isWindowsStylePath(rawPath: string): boolean {
  return rawPath.includes('\\') || /^[A-Za-z]:/.test(rawPath) || rawPath.startsWith('\\\\');
}

function parseRootPrefix(trimmed: string, win: boolean): { readonly root: string; readonly rest: string } {
  if (!win) {
    return trimmed.startsWith('/') ? { root: '/', rest: trimmed.slice(1) } : { root: '', rest: trimmed };
  }
  const uncMatch = /^(\\\\[^\\/]+[\\/][^\\/]+)(?:[\\/](.*))?$/.exec(trimmed);
  if (uncMatch) {
    return { root: `${uncMatch[1]}\\`, rest: uncMatch[2] ?? '' };
  }
  const driveMatch = /^([A-Za-z]:[\\/]?)(.*)$/.exec(trimmed);
  if (driveMatch) {
    const driveRoot = driveMatch[1].endsWith('\\') || driveMatch[1].endsWith('/')
      ? `${driveMatch[1].slice(0, 2)}\\`
      : driveMatch[1].slice(0, 2);
    return { root: driveRoot, rest: driveMatch[2] ?? '' };
  }
  if (trimmed.startsWith('\\') || trimmed.startsWith('/')) {
    return { root: '\\', rest: trimmed.slice(1) };
  }
  return { root: '', rest: trimmed };
}

function splitPathWithRoot(rawPath: string): {
  readonly win: boolean;
  readonly root: string;
  readonly segments: string[];
} {
  const trimmed = rawPath.trim();
  const win = isWindowsStylePath(trimmed);
  const { root, rest } = parseRootPrefix(trimmed, win);
  const rawSegments = rest.split(/[\\/]+/).filter((seg) => seg.length > 0 && seg !== '.');
  const segments: string[] = [];
  for (const seg of rawSegments) {
    if (seg === '..' && segments.length > 0 && segments[segments.length - 1] !== '..') {
      segments.pop();
    } else if (seg !== '..' || !root) {
      segments.push(seg);
    }
  }
  return { win, root, segments };
}

function joinPreservingRoot(win: boolean, root: string, segments: readonly string[]): string {
  const sep = win ? '\\' : '/';
  if (segments.length === 0) return root || '.';
  if (!root) return segments.join(sep);
  if (root.endsWith('\\') || root.endsWith('/')) return `${root}${segments.join(sep)}`;
  return `${root}${sep}${segments.join(sep)}`;
}

export function normalizeProjectPath(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (!trimmed) return '';
  if (trimmed === '.' || trimmed === 'default') return trimmed;
  const { win, root, segments } = splitPathWithRoot(trimmed);
  return joinPreservingRoot(win, root, segments);
}

export function extractPathBasename(rawPath: string): string {
  const trimmed = rawPath.trim();
  const fallback = i18n.t('routines:projects.worktree.defaultWorkspace');
  if (!trimmed || trimmed === '.' || trimmed === 'default') return fallback;
  const { root, segments } = splitPathWithRoot(trimmed);
  if (segments.length === 0) return root || fallback;
  return segments[segments.length - 1] ?? fallback;
}

export function isGroupDedicatedWorkspacePath(rawPath: string): boolean {
  const trimmed = rawPath.trim();
  if (!trimmed) return false;
  return GROUP_WORKSPACE_SEGMENT_RE.test(trimmed);
}

function buildFoldResult(
  win: boolean,
  root: string,
  baseSegments: readonly string[],
  wtSegments: readonly string[],
  worktreeName: string,
  containerKind: WorktreeContainerKind,
): FoldedWorktreePath {
  return {
    baseRepoPath: joinPreservingRoot(win, root, baseSegments),
    worktreeName,
    containerKind,
    worktreePath: joinPreservingRoot(win, root, wtSegments),
  };
}

function matchMbotWorktreeAt(
  segments: readonly string[],
  idx: number,
  win: boolean,
  root: string,
): FoldedWorktreePath | null {
  const after = segments.slice(idx + 1);
  if (after.length === 0) return null;
  if (after.length === 1) {
    if (idx === 0) return null;
    return buildFoldResult(win, root, segments.slice(0, idx), segments.slice(0, idx + 2), after[0], 'mbot-in-repo');
  }
  return buildFoldResult(
    win,
    root,
    [...segments.slice(0, idx), after[0]],
    segments.slice(0, idx + 3),
    after[1],
    'mbot-sibling',
  );
}

function matchContainerAt(
  segments: readonly string[],
  idx: number,
  win: boolean,
  root: string,
): FoldedWorktreePath | null {
  const seg = win ? segments[idx].toLowerCase() : segments[idx];
  if (seg === '.mbot-worktrees') return matchMbotWorktreeAt(segments, idx, win, root);
  const singleKind = SINGLE_SEGMENT_CONTAINERS[seg];
  if (singleKind && idx >= 1 && idx + 1 < segments.length) {
    return buildFoldResult(win, root, segments.slice(0, idx), segments.slice(0, idx + 2), segments[idx + 1], singleKind);
  }
  const nextSeg = idx + 1 < segments.length ? (win ? segments[idx + 1].toLowerCase() : segments[idx + 1]) : '';
  if (seg === '.claude' && nextSeg === 'worktrees' && idx >= 1 && idx + 2 < segments.length) {
    return buildFoldResult(win, root, segments.slice(0, idx), segments.slice(0, idx + 3), segments[idx + 2], 'claude');
  }
  return null;
}

export function foldWorktreePath(rawPath: string): FoldedWorktreePath | null {
  if (!rawPath || !rawPath.trim()) return null;
  const { win, root, segments } = splitPathWithRoot(rawPath);
  for (let i = 0; i < segments.length; i += 1) {
    const matched = matchContainerAt(segments, i, win, root);
    if (matched) return matched;
  }
  return null;
}

function pickFirstNonPrivateExtraDir(meta: Record<string, unknown> | undefined): string {
  if (!Array.isArray(meta?.extraDirs)) return '';
  for (const item of meta.extraDirs) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed || trimmed === '.' || trimmed === 'default') continue;
    if (!isPrivateMbotInternalPath(trimmed)) return trimmed;
  }
  return '';
}

function isPrivateOrGroupPath(rawPath: string): boolean {
  return isGroupDedicatedWorkspacePath(rawPath) || isPrivateMbotInternalPath(rawPath);
}

function isUnresolvableRootCandidate(rawCandidate: string): boolean {
  if (!rawCandidate || rawCandidate === '.' || rawCandidate === 'default') return true;
  return isPrivateOrGroupPath(rawCandidate);
}

function resolveCleanProjectDir(meta: Record<string, unknown> | undefined): string {
  const raw = typeof meta?.projectDir === 'string' ? meta.projectDir.trim() : '';
  return raw && !isPrivateOrGroupPath(raw) ? raw : '';
}

function resolveNormalizedExecutionPath(rawCwd: string, isPrivateCwd: boolean, fallback: string): string {
  if (isPrivateCwd || !rawCwd || rawCwd === '.' || rawCwd === 'default') return fallback;
  return normalizeProjectPath(rawCwd);
}

export function resolveProjectRootForConversation(
  conv: { readonly cwd: string; readonly meta?: Record<string, unknown> },
  knownTreeToRepo?: ReadonlyMap<string, string>,
): ConversationProjectResolution {
  const cleanProjectDir = resolveCleanProjectDir(conv.meta);
  const rawCwd = conv.cwd.trim();
  const isPrivateCwd = rawCwd.length > 0 && isPrivateOrGroupPath(rawCwd);
  const fallbackCandidate = isPrivateCwd ? pickFirstNonPrivateExtraDir(conv.meta) : rawCwd;
  const rootCandidate = cleanProjectDir || fallbackCandidate;
  if (isUnresolvableRootCandidate(rootCandidate)) {
    return { projectRootPath: null, executionPath: null, folded: null };
  }
  const normalizedCandidate = normalizeProjectPath(rootCandidate);
  const normalizedCwd = resolveNormalizedExecutionPath(rawCwd, isPrivateCwd, normalizedCandidate);
  const mappedRepo = knownTreeToRepo?.get(normalizedCwd) ?? knownTreeToRepo?.get(normalizedCandidate);
  if (mappedRepo && !cleanProjectDir) {
    return { projectRootPath: normalizeProjectPath(mappedRepo), executionPath: normalizedCwd, folded: foldWorktreePath(normalizedCwd) };
  }
  const folded = foldWorktreePath(normalizedCandidate);
  const projectRootPath = folded ? normalizeProjectPath(folded.baseRepoPath) : normalizedCandidate;
  return { projectRootPath, executionPath: normalizedCwd, folded };
}
