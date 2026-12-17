/**
 * Purpose: Pure DOM-free visibility and selection helpers for sidebar group chats and bundled group restore dialog.
 * Context: Enables zero-group-safe restore visibility in GroupChatsSection and unit testing without React/DOM.
 * Exports/Usage: Export shouldRenderGroupChatsSection, getInitialSelectedBundledGroupIds, and restore selection/hint helpers.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true), ../../types/index.ts, ./sidebarViewOptions.ts.
 */
import { i18n } from '../../i18n/index.ts';
import type { BundledGroupTemplateSummary } from '../../types/index.ts';
import type { SidebarFilterStatus } from './sidebarViewOptions.ts';

export interface GroupChatsVisibilityInput {
  readonly groupCount: number;
  readonly filterStatus: SidebarFilterStatus;
  readonly searchQuery: string;
}

export function shouldRenderGroupChatsSection({
  groupCount,
  filterStatus,
  searchQuery,
}: GroupChatsVisibilityInput): boolean {
  if (groupCount > 0) return true;
  return filterStatus !== 'dm' && searchQuery.trim().length === 0;
}

export function getInitialSelectedBundledGroupIds(
  items: readonly BundledGroupTemplateSummary[],
): string[] {
  return items.filter((item) => !item.installed).map((item) => item.id);
}

export function resolveBundledGroupSelectionOnOverwriteToggle(
  items: readonly BundledGroupTemplateSummary[],
  currentSelectedIds: readonly string[],
  nextOverwriteExisting: boolean,
): string[] {
  if (nextOverwriteExisting && currentSelectedIds.length === 0) {
    return items.map((item) => item.id);
  }
  return [...currentSelectedIds];
}

export function resolveEligibleRestoreGroupIds(
  items: readonly BundledGroupTemplateSummary[],
  selectedIds: readonly string[],
  overwriteExisting: boolean,
): string[] {
  const selectedSet = new Set(selectedIds);
  return items
    .filter((item) => selectedSet.has(item.id) && (overwriteExisting || !item.installed))
    .map((item) => item.id);
}

export function canSubmitBundledGroupRestore(
  items: readonly BundledGroupTemplateSummary[],
  selectedIds: readonly string[],
  overwriteExisting: boolean,
): boolean {
  return resolveEligibleRestoreGroupIds(items, selectedIds, overwriteExisting).length > 0;
}

export function getBundledGroupRestoreHint(
  items: readonly BundledGroupTemplateSummary[],
  selectedIds: readonly string[],
  overwriteExisting: boolean,
): string | null {
  if (items.length === 0) return null;
  if (selectedIds.length === 0) return i18n.t('sidebar:bundledGroups.selectAtLeastOne');
  const eligible = resolveEligibleRestoreGroupIds(items, selectedIds, overwriteExisting);
  if (eligible.length === 0) {
    return i18n.t('sidebar:bundledGroups.allInstalledHint');
  }
  return null;
}
