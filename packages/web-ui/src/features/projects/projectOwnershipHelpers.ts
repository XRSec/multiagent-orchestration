/**
 * Purpose: Pure project-ownership resolver, move-to-project guard, 1-time intro eligibility, and worktree probe gate.
 * Context: Shared across ConversationHeaderBadges, ConversationRowMenu, ProjectFeatureIntroSheet, and MissingWorktreeRestoreBanner.
 * Exports/Usage: Export resolveConversationOwningProject, isProjectCurrentlyOwningConversation, shouldShowProjectFeatureIntro, markProjectFeatureIntroSeen, isPotentialWorktreeConversation.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true), ./worktreePathFolding.ts, ./ProjectWorktreeSubtree.tsx.
 */
import type { ProjectSummary, ProjectTreeEntry } from '../../api/projectsClient.ts';
import type { ConversationRecord } from '../../types/index.ts';
import { buildDiscoveredProjectSummary } from './ProjectWorktreeSubtree.tsx';
import {
  extractPathBasename,
  foldWorktreePath,
  isGroupDedicatedWorkspacePath,
  normalizeProjectPath,
  resolveProjectRootForConversation,
} from './worktreePathFolding.ts';

export const PROJECT_FEATURE_INTRO_STORAGE_KEY = 'mbot.featureIntro.project.seen';

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export interface ResolvedConversationOwnership {
  readonly project: ProjectSummary;
  readonly isChildWorktree: boolean;
  readonly worktreeBranch: string | null;
  readonly worktreeName: string | null;
  readonly canonicalProjectRoot: string;
}

export interface ProjectFeatureIntroEligibilityInput {
  readonly isMobile: boolean;
  readonly loaded: boolean;
  readonly error?: string | null;
  readonly projectCount: number;
  readonly storage?: StorageLike | null;
}

type OwnershipConversationLike = Pick<ConversationRecord, 'cwd' | 'meta' | 'updatedAt'>;

function buildKnownTreeToRepoMap(projects: readonly ProjectSummary[]): Map<string, string> {
  const map = new Map<string, string>();
  for (const proj of projects) {
    const repoRoot = normalizeProjectPath(proj.rootPath);
    if (!repoRoot) continue;
    map.set(repoRoot, repoRoot);
    for (const tree of proj.trees) {
      const treePath = normalizeProjectPath(tree.path);
      if (treePath) map.set(treePath, repoRoot);
    }
  }
  return map;
}

function readMetaString(meta: Record<string, unknown> | undefined, key: string): string | null {
  if (!meta) return null;
  const val = meta[key];
  return typeof val === 'string' && val.trim().length > 0 ? val.trim() : null;
}

function findMatchingTree(project: ProjectSummary | undefined, rawCwd: string): ProjectTreeEntry | undefined {
  if (!project || !rawCwd.trim()) return undefined;
  const normalizedCwd = normalizeProjectPath(rawCwd);
  return project.trees.find((t) => normalizeProjectPath(t.path) === normalizedCwd);
}

function isDefaultOrEmptyWorkspacePath(rawPath: string): boolean {
  const trimmed = rawPath.trim();
  return !trimmed || trimmed === '.' || trimmed === 'default';
}

function resolveNormalizedWorkCwd(rawCwd: string): string {
  if (isDefaultOrEmptyWorkspacePath(rawCwd) || isGroupDedicatedWorkspacePath(rawCwd)) {
    return '';
  }
  return normalizeProjectPath(rawCwd);
}

function resolveChildWorktreeDetails(
  conversation: OwnershipConversationLike,
  matched: ProjectSummary | undefined,
  canonicalProjectRoot: string,
): { readonly isChildWorktree: boolean; readonly worktreeBranch: string | null; readonly worktreeName: string | null } {
  const foldedCwd = conversation.cwd ? foldWorktreePath(conversation.cwd) : null;
  const matchedTree = findMatchingTree(matched, conversation.cwd);
  const metaBranch = readMetaString(conversation.meta, 'worktreeBranch');
  const metaName = readMetaString(conversation.meta, 'worktreeName');
  const normalizedCwd = resolveNormalizedWorkCwd(conversation.cwd);
  const differsFromRoot = normalizedCwd.length > 0 && normalizedCwd !== canonicalProjectRoot;

  const isChildWorktree = Boolean(metaBranch || foldedCwd || (matchedTree && !matchedTree.isMain) || differsFromRoot);
  if (!isChildWorktree) {
    return { isChildWorktree: false, worktreeBranch: null, worktreeName: null };
  }
  return {
    isChildWorktree: true,
    worktreeBranch: metaBranch ?? matchedTree?.branch ?? foldedCwd?.worktreeName ?? null,
    worktreeName: metaName ?? matchedTree?.name ?? foldedCwd?.worktreeName ?? null,
  };
}

export function resolveConversationOwningProject(
  conversation: OwnershipConversationLike | null | undefined,
  projects: readonly ProjectSummary[] = [],
): ResolvedConversationOwnership | null {
  if (!conversation || conversation.meta?.workspaceKind === 'dialogue') return null;

  const knownTreeToRepo = buildKnownTreeToRepoMap(projects);
  const resolved = resolveProjectRootForConversation(conversation, knownTreeToRepo);
  if (!resolved.projectRootPath) return null;

  const canonicalProjectRoot = normalizeProjectPath(resolved.projectRootPath);
  const matched = projects.find((p) => normalizeProjectPath(p.rootPath) === canonicalProjectRoot);
  const project = matched ?? buildDiscoveredProjectSummary({
    rootPath: canonicalProjectRoot,
    name: extractPathBasename(canonicalProjectRoot),
    updatedAt: conversation.updatedAt || '',
    conversationCount: 1,
  });
  const worktreeDetails = resolveChildWorktreeDetails(conversation, matched, canonicalProjectRoot);

  return { project, ...worktreeDetails, canonicalProjectRoot };
}

export function isProjectCurrentlyOwningConversation(
  candidateRootPath: string,
  conversation: OwnershipConversationLike | null | undefined,
  projects: readonly ProjectSummary[] = [],
): boolean {
  if (!conversation || conversation.meta?.workspaceKind === 'dialogue') return false;
  const normalizedCandidate = normalizeProjectPath(candidateRootPath);
  if (!normalizedCandidate) return false;

  const ownership = resolveConversationOwningProject(conversation, projects);
  if (ownership) {
    return normalizeProjectPath(ownership.canonicalProjectRoot) === normalizedCandidate;
  }
  return isDefaultOrEmptyWorkspacePath(normalizedCandidate) && isDefaultOrEmptyWorkspacePath(conversation.cwd);
}

function resolveSafeStorage(storage?: StorageLike | null): StorageLike | null {
  if (storage !== undefined) return storage;
  try {
    const desc = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
    if (!desc) return null;
    const ls = globalThis.localStorage;
    return ls && typeof ls.getItem === 'function' && typeof ls.setItem === 'function' ? ls : null;
  } catch {
    return null;
  }
}

export function shouldShowProjectFeatureIntro(input: ProjectFeatureIntroEligibilityInput): boolean {
  if (input.isMobile || !input.loaded || Boolean(input.error) || input.projectCount > 0) {
    return false;
  }
  try {
    return resolveSafeStorage(input.storage)?.getItem(PROJECT_FEATURE_INTRO_STORAGE_KEY) !== '1';
  } catch {
    return true;
  }
}

export function markProjectFeatureIntroSeen(storage?: StorageLike | null): void {
  try {
    resolveSafeStorage(storage)?.setItem(PROJECT_FEATURE_INTRO_STORAGE_KEY, '1');
  } catch {
    // Ignore restricted/quota localStorage environments.
  }
}

export function isPotentialWorktreeConversation(
  conversation: Pick<ConversationRecord, 'cwd' | 'meta'> | null | undefined,
): boolean {
  if (!conversation) return false;
  if (readMetaString(conversation.meta, 'worktreeBranch')) return true;
  return Boolean(foldWorktreePath(conversation.cwd));
}
