/**
 * Purpose: Pure, React/DOM-free multi-select state machine, Shift range calculation, batch action resolvers, and concurrency runner.
 * Context: Powers sidebar Shift multi-select mode and right-click batch operations while remaining directly testable under Node >= 22.18.
 * Exports/Usage: Export collectVisibleConversationIds, computeShiftRangeSelection, toggleConversationSelection, pruneSelectedConversationIds, selectAllTemporaryConversationIds, resolveBatchArchiveAction, resolveContextMenuIntent, findRunningConversationsInBatch, and runBatchWithConcurrency.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true), ../../types/index.ts, ../chat/runningConversationGuard.ts, ./sidebarAutomationModel.ts.
 */
import type { ConversationRecord } from '../../types/index.ts';
import {
  countRunningTasksForConversation,
  type RunningConversationGuardState,
} from '../chat/runningConversationGuard.ts';
import { isAutomationConversation, isEphemeralConversation } from './sidebarAutomationModel.ts';

export interface VisibleWorktreeBucketEntry {
  readonly expanded: boolean;
  readonly conversations: readonly ConversationRecord[];
}

export interface VisibleProjectGroupEntry {
  readonly groupKey: string;
  readonly kind?: string;
  readonly expanded?: boolean;
  readonly conversations: readonly ConversationRecord[];
  readonly worktreeBuckets?: readonly VisibleWorktreeBucketEntry[];
}

export interface CollectVisibleConversationIdsInput {
  readonly groupChats?: readonly ConversationRecord[];
  readonly groupChatsExpanded?: boolean;
  readonly pinnedConversations?: readonly ConversationRecord[];
  readonly projectGroups?: readonly VisibleProjectGroupEntry[];
  readonly automationConversations?: readonly ConversationRecord[];
  readonly automationVisible?: boolean;
  readonly automationExpanded?: boolean;
  readonly archivedConversations?: readonly ConversationRecord[];
  readonly showArchived?: boolean;
  readonly archivedExpanded?: boolean;
}

export interface MultiSelectSelectionState {
  readonly selectedIds: Set<string>;
  readonly anchorId: string | null;
}

export interface ShiftRangeSelectionInput {
  readonly visibleIds: readonly string[];
  readonly selectedIds: ReadonlySet<string>;
  readonly anchorId: string | null;
  readonly activeConversationId: string | null;
  readonly targetId: string;
}

export type BatchArchiveMode = 'archive' | 'unarchive';

export interface BatchArchiveResolution {
  readonly mode: BatchArchiveMode;
  readonly targets: readonly ConversationRecord[];
}

export type ContextMenuIntent = 'batch' | 'single';

export interface BatchConcurrencyError<T> {
  readonly item: T;
  readonly error: unknown;
}

export interface BatchConcurrencyResult<T> {
  readonly succeeded: number;
  readonly failed: number;
  readonly errors: readonly BatchConcurrencyError<T>[];
}

export interface BatchRunningConversationEntry {
  readonly conversation: ConversationRecord;
  readonly runningCount: number;
}

export interface BatchPendingConfirm {
  readonly kind: 'trash' | 'permanent-delete';
  readonly targets: readonly ConversationRecord[];
  readonly runningConvs: readonly BatchRunningConversationEntry[];
}

export interface RowClickEventLike {
  readonly shiftKey: boolean;
  readonly metaKey: boolean;
  readonly ctrlKey: boolean;
  readonly preventDefault: () => void;
  readonly stopPropagation: () => void;
}

export interface ConversationMultiSelectBinding {
  readonly active: boolean;
  readonly selectedIds: ReadonlySet<string>;
  readonly hasTemporaryVisible: boolean;
  readonly handleRowClick: (event: RowClickEventLike, conversationId: string) => boolean;
  readonly handleRowContextMenu: (conversationId: string, pointer: { readonly x: number; readonly y: number }) => boolean;
  readonly enterMultiSelect: (conversationId: string) => void;
  readonly selectAllTemporary: () => void;
}

function appendUniqueNonTrashed(
  convs: readonly ConversationRecord[] | undefined,
  seen: Set<string>,
  out: string[],
): void {
  if (!convs) return;
  for (const conv of convs) {
    if (conv.trashedAt || seen.has(conv.id)) continue;
    seen.add(conv.id);
    out.push(conv.id);
  }
}

function appendExpandedProjectGroups(
  groups: readonly VisibleProjectGroupEntry[] | undefined,
  seen: Set<string>,
  out: string[],
): void {
  if (!groups) return;
  for (const group of groups) {
    const isExpanded = group.kind === 'none' || group.expanded !== false;
    if (!isExpanded) continue;
    if (group.worktreeBuckets) {
      for (const bucket of group.worktreeBuckets) {
        if (bucket.expanded) appendUniqueNonTrashed(bucket.conversations, seen, out);
      }
    } else {
      appendUniqueNonTrashed(group.conversations, seen, out);
    }
  }
}

export function collectVisibleConversationIds(input: CollectVisibleConversationIdsInput): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  if (input.groupChatsExpanded !== false) {
    appendUniqueNonTrashed(input.groupChats, seen, out);
  }
  appendUniqueNonTrashed(input.pinnedConversations, seen, out);
  appendExpandedProjectGroups(input.projectGroups, seen, out);
  if (input.automationVisible && input.automationExpanded) {
    appendUniqueNonTrashed(input.automationConversations, seen, out);
  }
  if (input.showArchived && input.archivedExpanded) {
    appendUniqueNonTrashed(input.archivedConversations, seen, out);
  }
  return out;
}

function resolveRangeAnchor(input: ShiftRangeSelectionInput, visibleSet: ReadonlySet<string>): string {
  if (input.anchorId && visibleSet.has(input.anchorId)) return input.anchorId;
  if (input.selectedIds.size === 0 && input.activeConversationId && visibleSet.has(input.activeConversationId)) {
    return input.activeConversationId;
  }
  return input.targetId;
}

export function computeShiftRangeSelection(input: ShiftRangeSelectionInput): MultiSelectSelectionState {
  const visibleSet = new Set(input.visibleIds);
  const resolvedAnchor = resolveRangeAnchor(input, visibleSet);
  const targetIdx = input.visibleIds.indexOf(input.targetId);
  const anchorIdx = input.visibleIds.indexOf(resolvedAnchor);
  if (targetIdx < 0 || anchorIdx < 0) {
    if (!visibleSet.has(input.targetId)) {
      return { selectedIds: new Set(input.selectedIds), anchorId: visibleSet.has(resolvedAnchor) ? resolvedAnchor : null };
    }
    return { selectedIds: new Set([input.targetId]), anchorId: input.targetId };
  }
  const start = Math.min(anchorIdx, targetIdx);
  const end = Math.max(anchorIdx, targetIdx);
  return {
    selectedIds: new Set(input.visibleIds.slice(start, end + 1)),
    anchorId: resolvedAnchor,
  };
}

export function toggleConversationSelection(
  selectedIds: ReadonlySet<string>,
  targetId: string,
): MultiSelectSelectionState {
  const next = new Set(selectedIds);
  if (next.has(targetId)) next.delete(targetId);
  else next.add(targetId);
  return {
    selectedIds: next,
    anchorId: next.size > 0 ? targetId : null,
  };
}

export function pruneSelectedConversationIds(
  selectedIds: ReadonlySet<string>,
  anchorId: string | null,
  visibleIds: readonly string[],
): MultiSelectSelectionState {
  const visibleSet = new Set(visibleIds);
  const next = new Set<string>();
  for (const id of selectedIds) {
    if (visibleSet.has(id)) next.add(id);
  }
  const nextAnchor = next.size === 0 ? null : (anchorId && visibleSet.has(anchorId) ? anchorId : null);
  return { selectedIds: next, anchorId: nextAnchor };
}

function lookupConversation(
  conversationsById: ReadonlyMap<string, ConversationRecord> | Readonly<Record<string, ConversationRecord>>,
  id: string,
): ConversationRecord | undefined {
  if (conversationsById instanceof Map) return conversationsById.get(id);
  return (conversationsById as Readonly<Record<string, ConversationRecord>>)[id];
}

export function isTemporaryOrAutomationConversation(conv: ConversationRecord): boolean {
  return isEphemeralConversation(conv) || isAutomationConversation(conv);
}

export function selectAllTemporaryConversationIds(
  visibleIds: readonly string[],
  conversationsById: ReadonlyMap<string, ConversationRecord> | Readonly<Record<string, ConversationRecord>>,
): Set<string> {
  const selected = new Set<string>();
  for (const id of visibleIds) {
    const conv = lookupConversation(conversationsById, id);
    if (conv && isTemporaryOrAutomationConversation(conv)) {
      selected.add(id);
    }
  }
  return selected;
}

export function resolveBatchArchiveAction(
  selectedConversations: readonly ConversationRecord[],
): BatchArchiveResolution {
  if (selectedConversations.length === 0) {
    return { mode: 'archive', targets: [] };
  }
  const allArchived = selectedConversations.every((conv) => Boolean(conv.archivedAt));
  if (allArchived) {
    return { mode: 'unarchive', targets: [...selectedConversations] };
  }
  return {
    mode: 'archive',
    targets: selectedConversations.filter((conv) => !conv.archivedAt),
  };
}

export function resolveContextMenuIntent(
  selectedIds: ReadonlySet<string>,
  clickedId: string,
): ContextMenuIntent {
  return selectedIds.size > 0 && selectedIds.has(clickedId) ? 'batch' : 'single';
}

export function findRunningConversationsInBatch(
  targets: readonly ConversationRecord[],
  guardState: RunningConversationGuardState,
): BatchRunningConversationEntry[] {
  const running: BatchRunningConversationEntry[] = [];
  for (const conversation of targets) {
    const runningCount = countRunningTasksForConversation(guardState, conversation.id);
    if (runningCount > 0) {
      running.push({ conversation, runningCount });
    }
  }
  return running;
}

export function areSelectionSetsEqual(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a.size !== b.size) return false;
  for (const id of a) {
    if (!b.has(id)) return false;
  }
  return true;
}

export async function runBatchWithConcurrency<T>(
  items: readonly T[],
  concurrency = 4,
  worker: (item: T, index: number) => Promise<unknown>,
): Promise<BatchConcurrencyResult<T>> {
  if (items.length === 0) {
    return { succeeded: 0, failed: 0, errors: [] };
  }
  const limit = Math.max(1, Math.min(Math.floor(concurrency) || 4, items.length));
  let cursor = 0;
  let succeeded = 0;
  let failed = 0;
  const errors: BatchConcurrencyError<T>[] = [];

  const runWorker = async (): Promise<void> => {
    while (cursor < items.length) {
      const idx = cursor;
      cursor += 1;
      const item = items[idx]!;
      try {
        await worker(item, idx);
        succeeded += 1;
      } catch (error) {
        failed += 1;
        errors.push({ item, error });
      }
    }
  };

  await Promise.all(Array.from({ length: limit }, () => runWorker()));
  return { succeeded, failed, errors };
}
