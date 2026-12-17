/**
 * Purpose: Pure DOM-free priority queue model, counts, filters, and round-robin picker for Global Attention Inbox.
 * Context: Delegates tier collection to attentionInboxCollectors.ts and exposes sorting, counting, filtering, and shortcut matching.
 * Exports/Usage: Export collectAttentionItems, blockingCount, totalCount, pickNextAttentionItem, filterAttentionItems, and attention types.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true), ./attentionInboxCollectors.ts.
 */
import { compareLocaleText, i18n } from '../../i18n/index.ts';
import type { ConversationRecord } from '../../types/index.ts';
import {
  ATTENTION_PRIORITY,
  collectPermissionItems,
  collectTurnErrorItems,
  collectUnreadReplyItems,
  collectWaitingDecisionItems,
  type AttentionDispatchJobLike,
  type AttentionItem,
  type AttentionItemKind,
  type AttentionPendingQuestionLike,
  type AttentionPriority,
  type AttentionSourceState,
} from './attentionInboxCollectors.ts';

export {
  ATTENTION_PRIORITY,
  type AttentionDispatchJobLike,
  type AttentionItem,
  type AttentionItemKind,
  type AttentionPendingQuestionLike,
  type AttentionPriority,
  type AttentionSourceState,
};

export type AttentionFilterMode = 'all' | 'pending_permission' | 'alerts_unread';

export interface AttentionFilterTab {
  readonly id: AttentionFilterMode;
  readonly label: string;
}

function createFilterTab(
  id: AttentionFilterMode,
  key: 'all' | 'pendingPermission' | 'alertsUnread',
): AttentionFilterTab {
  return {
    id,
    get label() {
      return i18n.t(`partners:attention.filters.${key}`);
    },
  };
}

export const ATTENTION_FILTER_TABS: readonly AttentionFilterTab[] = [
  createFilterTab('all', 'all'),
  createFilterTab('pending_permission', 'pendingPermission'),
  createFilterTab('alerts_unread', 'alertsUnread'),
];

export interface AttentionInboxSummary {
  readonly items: AttentionItem[];
  readonly blockingCount: number;
  readonly totalCount: number;
  readonly pendingPermissionCount: number;
}

function buildConvMap(conversations: readonly ConversationRecord[]): Map<string, ConversationRecord> {
  const map = new Map<string, ConversationRecord>();
  for (const conv of conversations) map.set(conv.id, conv);
  return map;
}

export function collectAttentionItems(state: AttentionSourceState): AttentionItem[] {
  const convMap = buildConvMap(state.conversations);
  const items = [
    ...collectPermissionItems(state, convMap),
    ...collectWaitingDecisionItems(state, convMap),
    ...collectTurnErrorItems(state, convMap),
    ...collectUnreadReplyItems(state, convMap),
  ];
  return items.sort((a, b) => {
    if (a.priority !== b.priority) return a.priority - b.priority;
    if (a.timestampMs !== b.timestampMs) return b.timestampMs - a.timestampMs;
    return compareLocaleText(a.id, b.id);
  });
}

export function filterAttentionItems(
  items: readonly AttentionItem[],
  filter: AttentionFilterMode,
): AttentionItem[] {
  if (filter === 'pending_permission') return items.filter((item) => item.kind === 'pending_permission');
  if (filter === 'alerts_unread') return items.filter((item) => item.kind !== 'pending_permission');
  return [...items];
}

export function blockingCount(input: readonly AttentionItem[] | AttentionSourceState): number {
  const items = Array.isArray(input) ? input : collectAttentionItems(input as AttentionSourceState);
  let count = 0;
  for (const item of items) if (item.blocking) count += 1;
  return count;
}

export function totalCount(input: readonly AttentionItem[] | AttentionSourceState): number {
  const items = Array.isArray(input) ? input : collectAttentionItems(input as AttentionSourceState);
  return items.length;
}

export function summarizeAttentionInbox(state: AttentionSourceState): AttentionInboxSummary {
  const items = collectAttentionItems(state);
  let blocking = 0;
  let pendingPermissions = 0;
  for (const item of items) {
    if (item.blocking) blocking += 1;
    if (item.kind === 'pending_permission') pendingPermissions += 1;
  }
  return {
    items,
    blockingCount: blocking,
    totalCount: items.length,
    pendingPermissionCount: pendingPermissions,
  };
}

export function pickNextAttentionItem(
  items: readonly AttentionItem[],
  currentConvId?: string | null,
): AttentionItem | null {
  if (items.length === 0) return null;
  if (!currentConvId) return items[0];
  const currentIdx = items.findIndex((item) => item.conversationId === currentConvId);
  if (currentIdx === -1) return items[0];
  for (let offset = 1; offset < items.length; offset += 1) {
    const candidate = items[(currentIdx + offset) % items.length];
    if (candidate.conversationId !== currentConvId) return candidate;
  }
  return items[0];
}

export function isFocusNextAttentionShortcut(event: {
  metaKey?: boolean;
  ctrlKey?: boolean;
  shiftKey?: boolean;
  altKey?: boolean;
  key?: string;
  code?: string;
  defaultPrevented?: boolean;
  isComposing?: boolean;
}): boolean {
  if (event.defaultPrevented || event.isComposing || event.altKey) return false;
  if (!(event.metaKey || event.ctrlKey) || !event.shiftKey) return false;
  return event.code === 'Period' || event.key === '.' || event.key === '>';
}
