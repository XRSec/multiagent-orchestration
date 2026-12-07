/**
 * Purpose: Pure, DOM-free helper grouping conversations by workspace project cwd with basename labels and latest activity sort.
 * Context: Powers Column 1 project-grouped sidebar sections and deterministic Node >= 22.18 unit tests.
 * Exports/Usage: Export ProjectConversationGroup, extractProjectBasename, and groupConversationsByProject.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true), ../../types/index.ts, ./sidebarSelectors.ts.
 */
import type { ChatMessageRecord, ConversationRecord, ScopeKey } from '../../types/index.ts';
import { getMainActivityTimestamp } from './sidebarSelectors.ts';

export interface ProjectConversationGroup {
  readonly projectKey: string;
  readonly projectLabel: string;
  readonly cwd: string;
  readonly latestUpdatedAt: string;
  readonly conversations: ConversationRecord[];
}

export function extractProjectBasename(cwd: string): string {
  const trimmed = cwd.trim();
  if (!trimmed || trimmed === '.' || trimmed === 'default') return '默认工作区';
  const normalized = trimmed.replace(/\\/g, '/').replace(/\/+$/, '');
  if (!normalized || normalized === '.') return '默认工作区';
  if (normalized === '/') return '/';
  const idx = normalized.lastIndexOf('/');
  const base = idx >= 0 ? normalized.slice(idx + 1) : normalized;
  return base || '默认工作区';
}

export function normalizeProjectKey(cwd: string): { projectKey: string; normalizedCwd: string } {
  const trimmed = cwd.trim();
  if (!trimmed) return { projectKey: 'default', normalizedCwd: '' };
  const stripped = trimmed.replace(/[\\/]+$/, '');
  if (!stripped) return { projectKey: trimmed, normalizedCwd: trimmed };
  return { projectKey: stripped, normalizedCwd: stripped };
}

export function groupConversationsByProject(
  conversations: readonly ConversationRecord[],
  messagesByScope?: Record<ScopeKey, ChatMessageRecord[]>,
): ProjectConversationGroup[] {
  const buckets = new Map<
    string,
    { projectKey: string; projectLabel: string; cwd: string; latestUpdatedAt: string; conversations: ConversationRecord[] }
  >();

  for (const conv of conversations) {
    const { projectKey, normalizedCwd } = normalizeProjectKey(conv.cwd);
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
