/**
 * Purpose: Pure DOM-free helpers, localStorage persistence, and launch-target resolver for NewCollaborationHome Git/Worktree UX.
 * Context: Matches workspace cwds to registered projects (including folded worktree paths), persists per-project worktree isolation, and provisions worktrees on first send.
 * Exports/Usage: Export matchProjectForWorkspaceCwd, readHeroWorktreeEnabledPref, writeHeroWorktreeEnabledPref, deriveWorktreeTaskLabel, resolveHeroWorktreeLaunchTarget, and helpers.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true), ../../api/projectsClient.ts, ../../api/worktreeClient.ts, ../projects/worktreePathFolding.ts, ../projects/projectStore.ts.
 */
import {
  createProjectWorktree,
  type CreateProjectWorktreeInput,
  type LinkedWorktreeStatusEntry,
  type ProjectGitStatusResult,
  type ProjectSummary,
  type ProjectTreeEntry,
} from '../../api/projectsClient.ts';
import {
  createWorkspaceWorktree,
  type CreateWorktreeRequest,
  type ManagedWorktreeInfo,
} from '../../api/worktreeClient.ts';
import { projectStore } from '../projects/projectStore.ts';
import {
  extractPathBasename,
  foldWorktreePath,
  normalizeProjectPath,
} from '../projects/worktreePathFolding.ts';

export const HERO_WORKTREE_PREF_STORAGE_KEY = 'mbot.home.worktreePref.v1';

export interface HeroWorktreeLaunchTarget {
  readonly cwd: string;
  readonly meta?: Record<string, unknown>;
}

export interface HeroWorktreeLaunchDeps {
  readonly createProjectWorktree?: (projectId: string, input: CreateProjectWorktreeInput) => Promise<ProjectTreeEntry>;
  readonly createWorkspaceWorktree?: (baseUrl: string, input: CreateWorktreeRequest) => Promise<ManagedWorktreeInfo>;
  readonly refreshProjects?: () => Promise<unknown>;
}

export interface ResolveHeroWorktreeLaunchInput {
  readonly baseCwd: string;
  readonly content: string;
  readonly project: ProjectSummary | null;
  readonly gitStatus: ProjectGitStatusResult | null;
  readonly isolateWithWorktree: boolean;
  readonly sourceBranch: string | null;
  readonly selectedWorktreePath: string | null;
  readonly baseUrl: string;
  readonly deps?: HeroWorktreeLaunchDeps;
}

function getBrowserLocalStorage(): Storage | null {
  try {
    return typeof window !== 'undefined' ? window.localStorage : null;
  } catch {
    return null;
  }
}

export function isGenericWorkspaceCwd(rawCwd: string): boolean {
  const trimmed = rawCwd.trim();
  return !trimmed || trimmed === '.' || trimmed === 'default';
}

export function matchProjectForWorkspaceCwd(
  cwd: string,
  projects: readonly ProjectSummary[],
): ProjectSummary | null {
  if (isGenericWorkspaceCwd(cwd) || projects.length === 0) return null;
  const normalized = normalizeProjectPath(cwd);
  const direct = projects.find((p) => normalizeProjectPath(p.rootPath) === normalized);
  if (direct) return direct;
  const folded = foldWorktreePath(normalized);
  if (folded) {
    const foldedRoot = normalizeProjectPath(folded.baseRepoPath);
    const byFold = projects.find((p) => normalizeProjectPath(p.rootPath) === foldedRoot);
    if (byFold) return byFold;
  }
  return projects.find((p) => p.trees.some((t) => normalizeProjectPath(t.path) === normalized)) ?? null;
}

export function resolveWorktreePrefKey(
  cwd: string,
  project: ProjectSummary | null,
  gitRepoRoot?: string | null,
): string | null {
  const candidate = project?.rootPath ?? gitRepoRoot ?? cwd;
  if (!candidate || isGenericWorkspaceCwd(candidate)) return null;
  const normalized = normalizeProjectPath(candidate);
  return normalized || null;
}

export function loadHeroWorktreePrefs(
  storage: Pick<Storage, 'getItem'> | null = getBrowserLocalStorage(),
): Record<string, boolean> {
  if (!storage) return {};
  try {
    const raw = storage.getItem(HERO_WORKTREE_PREF_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Record<string, unknown> | null;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: Record<string, boolean> = {};
    for (const [k, v] of Object.entries(parsed)) {
      const normalized = normalizeProjectPath(k);
      if (normalized && typeof v === 'boolean') out[normalized] = v;
    }
    return out;
  } catch {
    return {};
  }
}

export function readHeroWorktreeEnabledPref(
  repoKey: string | null | undefined,
  projectDefault: boolean,
  storage: Pick<Storage, 'getItem'> | null = getBrowserLocalStorage(),
): boolean {
  if (!repoKey || isGenericWorkspaceCwd(repoKey)) return Boolean(projectDefault);
  const normalized = normalizeProjectPath(repoKey);
  if (!normalized) return Boolean(projectDefault);
  const prefs = loadHeroWorktreePrefs(storage);
  return normalized in prefs ? Boolean(prefs[normalized]) : Boolean(projectDefault);
}

export function writeHeroWorktreeEnabledPref(
  repoKey: string | null | undefined,
  enabled: boolean,
  storage: Pick<Storage, 'getItem' | 'setItem'> | null = getBrowserLocalStorage(),
): void {
  if (!storage || !repoKey || isGenericWorkspaceCwd(repoKey)) return;
  const normalized = normalizeProjectPath(repoKey);
  if (!normalized) return;
  try {
    const prefs = loadHeroWorktreePrefs(storage);
    prefs[normalized] = Boolean(enabled);
    storage.setItem(HERO_WORKTREE_PREF_STORAGE_KEY, JSON.stringify(prefs));
  } catch {
    // Ignore storage quota or private-mode security errors.
  }
}

export function resolveDefaultSourceBranch(
  gitStatus: ProjectGitStatusResult | null,
  project: ProjectSummary | null,
): string | null {
  if (!gitStatus?.isGitRepo) return null;
  const defaultBranch = project?.defaultBaseBranch?.trim() ?? '';
  if (defaultBranch && (gitStatus.branches.length === 0 || gitStatus.branches.includes(defaultBranch))) {
    return defaultBranch;
  }
  return gitStatus.currentBranch?.trim() || gitStatus.branches[0] || null;
}

export function deriveWorktreeTaskLabel(content: string): string {
  const tokens = content
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  let slug = '';
  for (const token of tokens) {
    const candidate = slug ? `${slug}-${token}` : token;
    if (candidate.length > 26) break;
    slug = candidate;
  }
  if (!slug && tokens[0]) slug = tokens[0].slice(0, 26);
  if (!slug) return 'task';
  return slug.startsWith('task-') ? slug : `task-${slug}`;
}

export function listSelectableExistingWorktrees(
  gitStatus: ProjectGitStatusResult | null,
): LinkedWorktreeStatusEntry[] {
  if (!gitStatus?.isGitRepo) return [];
  return gitStatus.linkedWorktrees.filter((w) => !w.isMain);
}

export function buildWorktreeConversationMeta(
  projectDir: string,
  branch: string | null | undefined,
  worktreeName: string,
): Record<string, unknown> {
  return {
    projectDir,
    ...(branch ? { worktreeBranch: branch } : {}),
    worktreeName,
  };
}

export async function resolveHeroWorktreeLaunchTarget(
  input: ResolveHeroWorktreeLaunchInput,
): Promise<HeroWorktreeLaunchTarget> {
  const { baseCwd, content, project, gitStatus, isolateWithWorktree, sourceBranch, selectedWorktreePath, baseUrl, deps } = input;
  if (gitStatus?.isGitRepo && selectedWorktreePath) {
    const normSelected = normalizeProjectPath(selectedWorktreePath);
    const existing = listSelectableExistingWorktrees(gitStatus).find((w) => normalizeProjectPath(w.path) === normSelected);
    if (existing) {
      const repoRoot = project?.rootPath ?? gitStatus.repoRoot ?? baseCwd;
      return { cwd: existing.path, meta: buildWorktreeConversationMeta(repoRoot, existing.branch, existing.name) };
    }
  }
  if (gitStatus?.isGitRepo && isolateWithWorktree) {
    return provisionNewHeroWorktree({ baseCwd, content, project, gitStatus, sourceBranch, baseUrl, deps });
  }
  return {
    cwd: baseCwd,
    ...(project ? { meta: { projectDir: project.rootPath } } : {}),
  };
}

async function provisionRegisteredProjectWorktree(
  project: ProjectSummary,
  baseRepoPath: string,
  taskLabel: string,
  baseRef: string | undefined,
  deps?: HeroWorktreeLaunchDeps,
): Promise<HeroWorktreeLaunchTarget> {
  const createFn = deps?.createProjectWorktree ?? createProjectWorktree;
  const refreshFn = deps?.refreshProjects ?? (() => projectStore.refreshProjects());
  const created = await createFn(project.id, { taskLabel, ...(baseRef ? { baseRef } : {}) });
  await refreshFn().catch(() => undefined);
  return { cwd: created.path, meta: buildWorktreeConversationMeta(baseRepoPath, created.branch, created.name) };
}

async function provisionNewHeroWorktree(params: {
  readonly baseCwd: string;
  readonly content: string;
  readonly project: ProjectSummary | null;
  readonly gitStatus: ProjectGitStatusResult;
  readonly sourceBranch: string | null;
  readonly baseUrl: string;
  readonly deps?: HeroWorktreeLaunchDeps;
}): Promise<HeroWorktreeLaunchTarget> {
  const { baseCwd, content, project, gitStatus, sourceBranch, baseUrl, deps } = params;
  const baseRepoPath = project?.rootPath ?? gitStatus.repoRoot ?? baseCwd;
  const baseRef = sourceBranch?.trim() || resolveDefaultSourceBranch(gitStatus, project) || undefined;
  const taskLabel = deriveWorktreeTaskLabel(content);
  if (project) {
    return provisionRegisteredProjectWorktree(project, baseRepoPath, taskLabel, baseRef, deps);
  }
  const createWsFn = deps?.createWorkspaceWorktree ?? createWorkspaceWorktree;
  const created = await createWsFn(baseUrl, {
    repoRoot: baseRepoPath,
    cwd: baseRepoPath,
    taskLabel,
    ...(baseRef ? { baseRef } : {}),
  });
  return {
    cwd: created.path,
    meta: buildWorktreeConversationMeta(baseRepoPath, created.branch, extractPathBasename(created.path)),
  };
}
