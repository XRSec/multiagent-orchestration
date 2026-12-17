/**
 * Purpose: Pure, DOM-free helper grouping conversations by parent workspace project with worktree folding and meta.projectDir precedence.
 * Context: Powers Column 1 project-grouped sidebar sections and deterministic Node >= 22.18 unit tests.
 * Exports/Usage: Export ProjectConversationGroup, extractProjectBasename, normalizeProjectKey, resolveConversationProjectKey, and groupConversationsByProject.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true), ../../types/index.ts, ../projects/worktreePathFolding.ts, ./sidebarSelectors.ts.
 */
import { i18n } from '../../i18n/index.ts';
import type { ProjectSummary } from '../../api/projectsClient.ts';
import type { ChatMessageRecord, ConversationRecord, ScopeKey } from '../../types/index.ts';
import {
  normalizeProjectPath,
  resolveProjectRootForConversation,
} from '../projects/worktreePathFolding.ts';
import { getMainActivityTimestamp } from './sidebarSelectors.ts';

export interface ProjectConversationGroup {
  readonly projectKey: string;
  readonly projectLabel: string;
  readonly cwd: string;
  readonly latestUpdatedAt: string;
  readonly conversations: ConversationRecord[];
}

export interface GroupConversationsOptions {
  readonly knownTreeToRepo?: ReadonlyMap<string, string>;
}

export function extractProjectBasename(cwd: string): string {
  const trimmed = cwd.trim();
  if (!trimmed || trimmed === '.' || trimmed === 'default') return i18n.t('sidebar:projectGroups.defaultWorkspace');
  const normalized = trimmed.replace(/\\/g, '/').replace(/\/+$/, '');
  if (!normalized || normalized === '.') return i18n.t('sidebar:projectGroups.defaultWorkspace');
  if (normalized === '/') return '/';
  const idx = normalized.lastIndexOf('/');
  const base = idx >= 0 ? normalized.slice(idx + 1) : normalized;
  return base || i18n.t('sidebar:projectGroups.defaultWorkspace');
}

export function normalizeProjectKey(cwd: string): { projectKey: string; normalizedCwd: string } {
  const trimmed = cwd.trim();
  if (!trimmed || trimmed === '.' || trimmed === 'default') {
    return { projectKey: 'default', normalizedCwd: trimmed === '.' || trimmed === 'default' ? trimmed : '' };
  }
  const stripped = normalizeProjectPath(trimmed);
  if (!stripped) return { projectKey: trimmed, normalizedCwd: trimmed };
  return { projectKey: stripped, normalizedCwd: stripped };
}

export function buildTreeToRepoMap(projects?: readonly ProjectSummary[]): Map<string, string> {
  const map = new Map<string, string>();
  if (!projects) return map;
  for (const proj of projects) {
    const repoKey = normalizeProjectKey(proj.rootPath).projectKey;
    map.set(repoKey, repoKey);
    for (const tree of proj.trees) {
      const treeKey = normalizeProjectKey(tree.path).projectKey;
      if (treeKey) map.set(treeKey, repoKey);
    }
  }
  return map;
}

export function resolveConversationProjectKey(
  conv: Pick<ConversationRecord, 'cwd' | 'meta'>,
  knownTreeToRepo?: ReadonlyMap<string, string>,
): { readonly projectKey: string; readonly normalizedCwd: string } {
  const resolved = resolveProjectRootForConversation(conv, knownTreeToRepo);
  if (resolved.projectRootPath) {
    return normalizeProjectKey(resolved.projectRootPath);
  }
  return normalizeProjectKey(conv.cwd);
}

export function groupConversationsByProject(
  conversations: readonly ConversationRecord[],
  messagesByScope?: Record<ScopeKey, ChatMessageRecord[]>,
  options?: GroupConversationsOptions,
): ProjectConversationGroup[] {
  const buckets = new Map<
    string,
    { projectKey: string; projectLabel: string; cwd: string; latestUpdatedAt: string; conversations: ConversationRecord[] }
  >();

  for (const conv of conversations) {
    const { projectKey, normalizedCwd } = resolveConversationProjectKey(conv, options?.knownTreeToRepo);
    const activityTs = messagesByScope ? getMainActivityTimestamp(conv, messagesByScope) : conv.updatedAt;
    const existing = buckets.get(projectKey);
    if (!existing) {
      buckets.set(projectKey, {
        projectKey,
        projectLabel: extractProjectBasename(normalizedCwd),
        cwd: normalizedCwd,
        latestUpdatedAt: activityTs,
        conversations: [conv],
      });
    } else {
      existing.conversations.push(conv);
      if (activityTs > existing.latestUpdatedAt) {
        existing.latestUpdatedAt = activityTs;
      }
    }
  }

  const groups = Array.from(buckets.values());
  for (const group of groups) {
    group.conversations.sort((a, b) => {
      const tsA = messagesByScope ? getMainActivityTimestamp(a, messagesByScope) : a.updatedAt;
      const tsB = messagesByScope ? getMainActivityTimestamp(b, messagesByScope) : b.updatedAt;
      return tsB.localeCompare(tsA);
    });
  }
  groups.sort((a, b) => b.latestUpdatedAt.localeCompare(a.latestUpdatedAt));
  return groups;
}
