/**
 * Purpose: Pure, DOM-free selectors, sorting, collapsed attention summary, and persistence for sidebar independent group chats.
 * Context: Separates multi-member non-dedicated group chats into a top-level collapsible 「群聊」 section above pinned/project sessions.
 * Exports/Usage: Export isSidebarGroupChat, partitionGroupChatsAndSessions, filterAndSortGroupChats, summarizeCollapsedGroupAttention, deriveSidebarGroupChats, and storage helpers.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true), ../../types/index.ts, ./sidebarSelectors.ts, ./sidebarSubagentTree.ts, ./sidebarViewGrouping.ts.
 */
import type { ResolvedSubagentStatusEntry } from '../../store/subagentResolvedStatusStore.ts';
import {
  toScopeKey,
  type ActivePartnerTurn,
  type ChatMessageRecord,
  type ConversationRecord,
  type ManagedHarnessRunRecord,
  type PermissionTicketRecord,
  type ScopeKey,
} from '../../types/index.ts';
import { getConversationAttention, getMainActivityTimestamp, isDedicatedPartnerChat } from './sidebarSelectors.ts';
import { collectConversationSubagentTree, hasRunningSubagentNode } from './sidebarSubagentTree.ts';
import { isBackgroundConversation } from './sidebarViewGrouping.ts';
import type { SidebarFilterStatus, SidebarSortBy, SidebarViewOptions } from './sidebarViewOptions.ts';

export const GROUP_CHATS_COLLAPSED_STORAGE_KEY = 'mbot.sidebarGroupChatsCollapsed.v1';

export interface GroupChatsPartition {
  readonly groupChats: ConversationRecord[];
  readonly sessionConvs: ConversationRecord[];
}

export interface GroupAttentionInput {
  activeConversationId: string | null;
  activeTurnsByScope: Readonly<Record<ScopeKey, Readonly<Record<string, ActivePartnerTurn>>>>;
  managedHarnessesByConv?: Readonly<Record<string, readonly ManagedHarnessRunRecord[]>>;
  permissionsByConv: Readonly<Record<string, readonly PermissionTicketRecord[]>>;
  messagesByScope: Readonly<Record<ScopeKey, readonly ChatMessageRecord[]>>;
  lastReadSeqByConv: Readonly<Record<string, number>>;
  resolvedStatuses?: ReadonlyMap<string, ResolvedSubagentStatusEntry>;
}

export interface FilterAndSortGroupChatsInput extends GroupAttentionInput {
  conversations: readonly ConversationRecord[];
  options: SidebarViewOptions;
  pinnedIds: ReadonlySet<string>;
}

export interface CollapsedGroupAttentionSummary {
  readonly unreadCount: number;
  readonly runningCount: number;
  readonly awaitingCount: number;
}

export interface DeriveSidebarGroupChatsInput extends GroupAttentionInput {
  activeConvs: readonly ConversationRecord[];
  options: SidebarViewOptions;
  pinnedIds: ReadonlySet<string>;
}

export interface DeriveSidebarGroupChatsResult {
  readonly groupChats: ConversationRecord[];
  readonly sessionConvs: ConversationRecord[];
  readonly attention: CollapsedGroupAttentionSummary;
}

export function isSidebarGroupChat(conv: ConversationRecord): boolean {
  return !isDedicatedPartnerChat(conv) && conv.kind === 'group' && conv.members.length > 1;
}

export function partitionGroupChatsAndSessions(convs: readonly ConversationRecord[]): GroupChatsPartition {
  const groupChats: ConversationRecord[] = [];
  const sessionConvs: ConversationRecord[] = [];
  for (const conv of convs) {
    if (isSidebarGroupChat(conv)) groupChats.push(conv);
    else sessionConvs.push(conv);
  }
  return { groupChats, sessionConvs };
}

function hasRunningGroupSubagents(convId: string, input: GroupAttentionInput): boolean {
  const scopeKey = toScopeKey(convId, null);
  const nodes = collectConversationSubagentTree({
    conversationId: convId,
    activeTurns: input.activeTurnsByScope[scopeKey] as Record<string, ActivePartnerTurn> | undefined,
    messages: input.messagesByScope[scopeKey],
    managedRuns: input.managedHarnessesByConv?.[convId],
    resolvedStatuses: input.resolvedStatuses,
  });
  return hasRunningSubagentNode(nodes);
}

function readGroupConvStatus(convId: string, input: GroupAttentionInput) {
  const attention = getConversationAttention({
    conversationId: convId,
    activeConversationId: input.activeConversationId,
    activeTurnsByScope: input.activeTurnsByScope as Record<ScopeKey, Record<string, ActivePartnerTurn>>,
    permissionsByConv: input.permissionsByConv as Record<string, PermissionTicketRecord[]>,
    messagesByScope: input.messagesByScope as Record<ScopeKey, ChatMessageRecord[]>,
    lastReadSeqByConv: input.lastReadSeqByConv as Record<string, number>,
  });
  return { attention, hasRunningSubagents: hasRunningGroupSubagents(convId, input) };
}

function matchesGroupFilterStatus(
  status: SidebarFilterStatus,
  attention: ReturnType<typeof getConversationAttention>,
  hasRunningSubagents: boolean,
): boolean {
  if (status === 'dm') return false;
  if (status === 'active') {
    return attention.pendingPermissionCount > 0 || attention.isThinking || hasRunningSubagents;
  }
  if (status === 'unread') return attention.unreadCount > 0;
  return true;
}

function compareGroupChats(
  a: ConversationRecord,
  b: ConversationRecord,
  sortBy: SidebarSortBy,
  pinnedIds: ReadonlySet<string>,
  messagesByScope: Record<ScopeKey, ChatMessageRecord[]>,
): number {
  const aPinned = pinnedIds.has(a.id);
  const bPinned = pinnedIds.has(b.id);
  if (aPinned !== bPinned) return aPinned ? -1 : 1;
  if (sortBy === 'title') {
    const titleCmp = a.title.localeCompare(b.title, 'zh-CN');
    if (titleCmp !== 0) return titleCmp;
  }
  const tsA = sortBy === 'created' ? a.createdAt : getMainActivityTimestamp(a, messagesByScope);
  const tsB = sortBy === 'created' ? b.createdAt : getMainActivityTimestamp(b, messagesByScope);
  return tsB.localeCompare(tsA);
}

export function filterAndSortGroupChats(input: FilterAndSortGroupChatsInput): ConversationRecord[] {
  if (input.options.filterStatus === 'dm') return [];
  const filtered: ConversationRecord[] = [];
  for (const conv of input.conversations) {
    if (!input.options.showBackgroundWorkspaces && isBackgroundConversation(conv)) continue;
    const { attention, hasRunningSubagents } = readGroupConvStatus(conv.id, input);
    if (!matchesGroupFilterStatus(input.options.filterStatus, attention, hasRunningSubagents)) continue;
    filtered.push(conv);
  }
  const messages = input.messagesByScope as Record<ScopeKey, ChatMessageRecord[]>;
  return filtered.sort((a, b) => compareGroupChats(a, b, input.options.sortBy, input.pinnedIds, messages));
}

export function summarizeCollapsedGroupAttention(
  groupChats: readonly ConversationRecord[],
  input: GroupAttentionInput,
): CollapsedGroupAttentionSummary {
  let unreadCount = 0;
  let runningCount = 0;
  let awaitingCount = 0;
  for (const conv of groupChats) {
    const { attention, hasRunningSubagents } = readGroupConvStatus(conv.id, input);
    unreadCount += attention.unreadCount;
    if (attention.isThinking || hasRunningSubagents) runningCount += 1;
    awaitingCount += attention.pendingPermissionCount;
  }
  return { unreadCount, runningCount, awaitingCount };
}

export function deriveSidebarGroupChats(input: DeriveSidebarGroupChatsInput): DeriveSidebarGroupChatsResult {
  const { groupChats: rawGroupChats, sessionConvs } = partitionGroupChatsAndSessions(input.activeConvs);
  const groupChats = filterAndSortGroupChats({ ...input, conversations: rawGroupChats });
  const attention = summarizeCollapsedGroupAttention(groupChats, input);
  return { groupChats, sessionConvs, attention };
}

function resolveSafeStorage(): Storage | null {
  if (typeof globalThis.window === 'undefined') {
    const desc = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
    if (!desc || !('value' in desc)) return null;
  }
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

export function readGroupChatsCollapsed(storage?: Pick<Storage, 'getItem'> | null): boolean {
  const target = storage === undefined ? resolveSafeStorage() : storage;
  if (!target) return false;
  try {
    return target.getItem(GROUP_CHATS_COLLAPSED_STORAGE_KEY) === '1';
  } catch {
    return false;
  }
}

export function writeGroupChatsCollapsed(collapsed: boolean, storage?: Pick<Storage, 'setItem'> | null): void {
  const target = storage === undefined ? resolveSafeStorage() : storage;
  if (!target) return;
  try {
    target.setItem(GROUP_CHATS_COLLAPSED_STORAGE_KEY, collapsed ? '1' : '0');
  } catch {
    // Ignore storage quota or private-mode errors gracefully.
  }
}
