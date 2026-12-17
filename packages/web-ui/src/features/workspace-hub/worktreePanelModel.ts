/**
 * Purpose: Pure view-model and localStorage preference helpers for Git worktree isolation and orphan cleanup UI.
 * Context: Separates persistence, worktree partitioning, branch badges, and cleanup status summaries from WorktreeCleanupDrawer.tsx.
 * Exports/Usage: Export WORKTREE_ISOLATION_STORAGE_KEY, preference read/write helpers, and pure formatting/summary helpers.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true) and ../../api/worktreeClient.ts.
 */
import type { ManagedWorktreeInfo, WorktreeListSnapshot } from '../../api/worktreeClient.ts';
import { i18n } from '../../i18n/index.ts';

export const WORKTREE_ISOLATION_STORAGE_KEY = 'mbot.workspace.autoIsolateWorktree';

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export interface PartitionedWorktrees {
  readonly main: ManagedWorktreeInfo | null;
  readonly isolated: readonly ManagedWorktreeInfo[];
  readonly dirtyCount: number;
}

export interface WorktreeCleanupStatusSummary {
  readonly totalCount: number;
  readonly isolatedCount: number;
  readonly dirtyCount: number;
  readonly orphanCount: number;
  readonly preparingCount: number;
  readonly hasOrphans: boolean;
  readonly summaryText: string;
}

function resolveStorage(storage?: StorageLike | null): StorageLike | null {
  if (storage !== undefined) return storage;
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      return window.localStorage;
    }
  } catch {
    return null;
  }
  return null;
}

export function readWorktreeIsolationPreference(storage?: StorageLike | null): boolean {
  const target = resolveStorage(storage);
  if (!target) return false;
  try {
    const raw = target.getItem(WORKTREE_ISOLATION_STORAGE_KEY);
    return raw === 'true' || raw === '1';
  } catch {
    return false;
  }
}

export function writeWorktreeIsolationPreference(enabled: boolean, storage?: StorageLike | null): boolean {
  const target = resolveStorage(storage);
  if (target) {
    try {
      target.setItem(WORKTREE_ISOLATION_STORAGE_KEY, enabled ? 'true' : 'false');
    } catch {
      // Ignore storage quota or private-mode persistence failures.
    }
  }
  return enabled;
}

export function partitionManagedWorktrees(worktrees: readonly ManagedWorktreeInfo[]): PartitionedWorktrees {
  let main: ManagedWorktreeInfo | null = null;
  const isolated: ManagedWorktreeInfo[] = [];
  let dirtyCount = 0;
  for (const entry of worktrees) {
    if (entry.isDirty) dirtyCount += 1;
    if (entry.isMain && main === null) main = entry;
    else isolated.push(entry);
  }
  return { main, isolated, dirtyCount };
}

export function formatWorktreeBranchBadge(entry: ManagedWorktreeInfo): string {
  if (entry.isBare) return 'bare';
  const branch = entry.branch?.trim();
  if (branch) return branch;
  const shortHead = entry.head.trim().slice(0, 7);
  if (entry.isDetached) return shortHead ? `detached@${shortHead}` : 'detached';
  return shortHead || 'HEAD';
}

export function formatShortWorktreePath(worktreePath: string, repoRoot?: string): string {
  const normalized = worktreePath.replace(/\\/g, '/').replace(/\/+$/, '');
  const root = repoRoot?.replace(/\\/g, '/').replace(/\/+$/, '');
  if (root && normalized === root) return normalized.split('/').pop() || normalized;
  if (root && normalized.startsWith(`${root}/`)) return normalized.slice(root.length + 1);
  const parts = normalized.split('/').filter(Boolean);
  if (parts.length <= 2) return normalized;
  return `…/${parts.slice(-2).join('/')}`;
}

export function summarizeWorktreeCleanupStatus(
  snapshot: WorktreeListSnapshot | null | undefined,
): WorktreeCleanupStatusSummary {
  if (!snapshot) {
    return {
      totalCount: 0,
      isolatedCount: 0,
      dirtyCount: 0,
      orphanCount: 0,
      preparingCount: 0,
      hasOrphans: false,
      summaryText: i18n.t('workspace:worktree.notLoaded'),
    };
  }
  const partitioned = partitionManagedWorktrees(snapshot.worktrees);
  const orphanFromList = snapshot.worktrees.filter((w) => w.isOrphanPreparing).length;
  const orphanCount = Math.max(snapshot.orphanPreparing.length, orphanFromList);
  const preparingCount = snapshot.preparingMarkers.length;
  const parts = [i18n.t('workspace:worktree.isolatedCount', { count: partitioned.isolated.length })];
  if (orphanCount > 0) parts.push(i18n.t('workspace:worktree.orphanCount', { count: orphanCount }));
  if (partitioned.dirtyCount > 0) parts.push(i18n.t('workspace:worktree.dirtyCount', { count: partitioned.dirtyCount }));
  if (orphanCount === 0 && partitioned.dirtyCount === 0) parts.push(i18n.t('workspace:worktree.healthy'));
  return {
    totalCount: snapshot.worktrees.length,
    isolatedCount: partitioned.isolated.length,
    dirtyCount: partitioned.dirtyCount,
    orphanCount,
    preparingCount,
    hasOrphans: orphanCount > 0,
    summaryText: parts.join(' · '),
  };
}
