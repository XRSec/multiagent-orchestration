/**
 * Purpose: Three-mode subagent launch helpers (Right Split vs Full Page vs Parent) and split URL route sync utilities.
 * Context: Routes subagent anchor/hub clicks based on modifier keys, middle-click, and viewport width (>=900px desktop split).
 * Exports/Usage: Export resolveSubagentOpenTarget, openSubagentRespectingSplit, openSubagentFullPage, and split URL sync helpers.
 * Prerequisites: Node >= 22.18 ESM (erasableSyntaxOnly: true), ../../store/splitPaneStore.ts, ../../store/daemonStore.ts.
 */
import { daemonStore, type DaemonStore } from '../../store/daemonStore.ts';
import { buildManagedHarnessPaneEntry } from '../../store/daemonStoreManagedHarness.ts';
import {
  SPLIT_PANE_MIN_VIEWPORT_WIDTH,
  isSplitActive,
  isSubagentOpenInRightSplit,
  type SplitPaneState,
} from '../../store/splitPaneModel.ts';
import { splitPaneStore, type SplitPaneStore } from '../../store/splitPaneStore.ts';
import type { ManagedHarnessRunRecord, SubagentPaneEntry } from '../../types/index.ts';
import { setRightSidebarMaximized } from '../workspace-hub/workspaceHubStore.ts';

export type SubagentOpenTarget = 'right-split' | 'full-page';

export interface SubagentClickEventLike {
  readonly metaKey?: boolean;
  readonly ctrlKey?: boolean;
  readonly button?: number;
}

export interface SubagentOpenActionDeps {
  readonly splitStore?: Pick<SplitPaneStore, 'getState' | 'openSubagentInRightSplit' | 'closeSlot'>;
  readonly daemon?: Pick<DaemonStore, 'openSubagentPane'>;
  readonly onUnmaximizeHub?: () => void;
  readonly viewportWidth?: number;
}

function resolveViewportWidth(overrideWidth?: number): number {
  if (typeof overrideWidth === 'number' && Number.isFinite(overrideWidth)) return overrideWidth;
  if (typeof window !== 'undefined' && typeof window.innerWidth === 'number' && Number.isFinite(window.innerWidth)) {
    return window.innerWidth;
  }
  return SPLIT_PANE_MIN_VIEWPORT_WIDTH;
}

export function resolveSubagentOpenTarget(
  event?: SubagentClickEventLike | null,
  viewportWidth?: number,
): SubagentOpenTarget {
  if (resolveViewportWidth(viewportWidth) < SPLIT_PANE_MIN_VIEWPORT_WIDTH) return 'full-page';
  if (event?.metaKey || event?.ctrlKey || event?.button === 1) return 'full-page';
  return 'right-split';
}

function resolveSubagentEntryKey(entry: SubagentPaneEntry): string {
  return entry.managedRunId ?? entry.pathToolCallIds[entry.pathToolCallIds.length - 1] ?? entry.rootToolCallId;
}

export function openSubagentFullPage(
  parentConvId: string,
  entry: SubagentPaneEntry,
  deps?: SubagentOpenActionDeps,
): void {
  const split = deps?.splitStore ?? splitPaneStore;
  const ds = deps?.daemon ?? daemonStore;
  (deps?.onUnmaximizeHub ?? (() => setRightSidebarMaximized(false)))();
  if (isSubagentOpenInRightSplit(split.getState(), parentConvId, resolveSubagentEntryKey(entry))) {
    void split.closeSlot('right');
  }
  ds.openSubagentPane(entry);
}

export function openSubagentRespectingSplit(
  parentConvId: string,
  entry: SubagentPaneEntry,
  event?: SubagentClickEventLike | null,
  deps?: SubagentOpenActionDeps,
): SubagentOpenTarget {
  const target = resolveSubagentOpenTarget(event, deps?.viewportWidth);
  if (target === 'right-split') {
    (deps?.onUnmaximizeHub ?? (() => setRightSidebarMaximized(false)))();
    const split = deps?.splitStore ?? splitPaneStore;
    split.openSubagentInRightSplit(parentConvId, entry);
    return target;
  }
  openSubagentFullPage(parentConvId, entry, deps);
  return target;
}

export function openManagedSubagentRespectingSplit(
  run: ManagedHarnessRunRecord,
  event?: SubagentClickEventLike | null,
  deps?: SubagentOpenActionDeps,
): SubagentOpenTarget {
  return openSubagentRespectingSplit(run.parentConversationId, buildManagedHarnessPaneEntry(run), event, deps);
}

export function openManagedSubagentFullPage(
  run: ManagedHarnessRunRecord,
  deps?: SubagentOpenActionDeps,
): void {
  openSubagentFullPage(run.parentConversationId, buildManagedHarnessPaneEntry(run), deps);
}

function isSameConvSplitOpen(cur: SplitPaneState, leftId: string, rightId: string): boolean {
  return (
    isSplitActive(cur) &&
    cur.leftConversationId === leftId &&
    cur.rightPane?.kind === 'conversation' &&
    cur.rightPane.conversationId === rightId
  );
}

export function syncSplitStoreWithChatRoute(
  route: { readonly convId: string; readonly splitConvId?: string | null },
  conversations: ReadonlyArray<{ readonly id: string }>,
  split: Pick<SplitPaneStore, 'getState' | 'openConversationInSplit' | 'closeSlot'> = splitPaneStore,
): void {
  const targetSplitId = route.splitConvId?.trim() || null;
  const cur = split.getState();
  if (!targetSplitId) {
    if (isSplitActive(cur) && cur.rightPane?.kind === 'conversation') void split.closeSlot('right');
    return;
  }
  if (targetSplitId === route.convId || !conversations.some((c) => c.id === targetSplitId)) return;
  if (!isSameConvSplitOpen(cur, route.convId, targetSplitId)) {
    void split.openConversationInSplit(targetSplitId, 'right');
  }
}

export function resolveSplitRouteConvPair(
  activeConversationId: string | null,
  splitState?: SplitPaneState,
): { readonly convId: string | null; readonly splitConvId?: string } {
  if (!splitState || !isSplitActive(splitState) || splitState.rightPane?.kind !== 'conversation') {
    return { convId: activeConversationId };
  }
  const convId = splitState.leftConversationId || activeConversationId;
  const rightId = splitState.rightPane.conversationId;
  return convId && rightId && rightId !== convId ? { convId, splitConvId: rightId } : { convId };
}
