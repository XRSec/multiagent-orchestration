/**
 * Purpose: Independent sorting modes, pure comparators, localStorage persistence, and store hook for sidebar Partners and Group Chats.
 * Context: Powers Track T91 so Partners and Group Chats maintain independent sort preferences persisted in mbot.sidebarSectionSort.v1.
 * Exports/Usage: Export PartnerSortBy, GroupChatSortBy, sortPartnerRosterItems, sortPartners, sortGroupChats, and useSidebarSectionSort.
 * Prerequisites: React 19, Node >= 22.18.0 (erasableSyntaxOnly: true), ./sidebarSelectors.ts, ./sidebarSubagentTree.ts.
 */
import { useSyncExternalStore } from 'react';
import { compareLocaleText, i18n } from '../../i18n/index.ts';
import type { ResolvedSubagentStatusEntry } from '../../store/subagentResolvedStatusStore.ts';
import {
  toScopeKey, type ActivePartnerTurn, type ChatMessageRecord, type ConversationRecord,
  type ManagedHarnessRunRecord, type PermissionTicketRecord, type RegisteredPartnerRecord, type ScopeKey,
} from '../../types/index.ts';
import {
  getConversationAttention, getMainActivityTimestamp, getPartnerDisplayName,
  getPartnerRosterStatus, matchesDedicatedPartner, type PartnerRosterStatus,
} from './sidebarSelectors.ts';
import { collectConversationSubagentTree, hasRunningSubagentNode } from './sidebarSubagentTree.ts';

export const SIDEBAR_SECTION_SORT_STORAGE_KEY = 'mbot.sidebarSectionSort.v1';

export type PartnerSortBy = 'updated' | 'name' | 'status' | 'default';
export type GroupChatSortBy = 'updated' | 'created' | 'title' | 'status';

export interface SidebarSectionSortState {
  readonly partnerSortBy: PartnerSortBy;
  readonly groupSortBy: GroupChatSortBy;
}

export const DEFAULT_PARTNER_SORT_BY: PartnerSortBy = 'updated';
export const DEFAULT_GROUP_CHAT_SORT_BY: GroupChatSortBy = 'updated';

export const PARTNER_SORT_OPTIONS: readonly { readonly value: PartnerSortBy; readonly label: string }[] = [
  { value: 'updated', get label() { return i18n.t('sidebar:sectionSort.partner.updated'); } },
  { value: 'name', get label() { return i18n.t('sidebar:sectionSort.partner.name'); } },
  { value: 'status', get label() { return i18n.t('sidebar:sectionSort.partner.status'); } },
  { value: 'default', get label() { return i18n.t('sidebar:sectionSort.partner.default'); } },
];
export const GROUP_CHAT_SORT_OPTIONS: readonly { readonly value: GroupChatSortBy; readonly label: string }[] = [
  { value: 'updated', get label() { return i18n.t('sidebar:sectionSort.group.updated'); } },
  { value: 'created', get label() { return i18n.t('sidebar:sectionSort.group.created'); } },
  { value: 'title', get label() { return i18n.t('sidebar:sectionSort.group.title'); } },
  { value: 'status', get label() { return i18n.t('sidebar:sectionSort.group.status'); } },
];

const PARTNER_SORT_SET = new Set<string>(PARTNER_SORT_OPTIONS.map((o) => o.value));
const GROUP_SORT_SET = new Set<string>(GROUP_CHAT_SORT_OPTIONS.map((o) => o.value));
const DEFAULT_STATE: SidebarSectionSortState = { partnerSortBy: DEFAULT_PARTNER_SORT_BY, groupSortBy: DEFAULT_GROUP_CHAT_SORT_BY };

export function createDefaultSidebarSectionSort(): SidebarSectionSortState { return { ...DEFAULT_STATE }; }

export function normalizeSidebarSectionSort(raw: unknown): SidebarSectionSortState {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return createDefaultSidebarSectionSort();
  const rec = raw as Record<string, unknown>;
  return {
    partnerSortBy: typeof rec.partnerSortBy === 'string' && PARTNER_SORT_SET.has(rec.partnerSortBy)
      ? (rec.partnerSortBy as PartnerSortBy)
      : DEFAULT_PARTNER_SORT_BY,
    groupSortBy: typeof rec.groupSortBy === 'string' && GROUP_SORT_SET.has(rec.groupSortBy)
      ? (rec.groupSortBy as GroupChatSortBy)
      : DEFAULT_GROUP_CHAT_SORT_BY,
  };
}

function getStorage(): Storage | null {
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

export function readStoredSidebarSectionSort(): SidebarSectionSortState {
  const storage = getStorage();
  const raw = storage?.getItem(SIDEBAR_SECTION_SORT_STORAGE_KEY);
  if (!raw) return createDefaultSidebarSectionSort();
  try {
    return normalizeSidebarSectionSort(JSON.parse(raw));
  } catch {
    return createDefaultSidebarSectionSort();
  }
}

export function writeStoredSidebarSectionSort(state: SidebarSectionSortState): void {
  const storage = getStorage();
  if (!storage) return;
  try {
    storage.setItem(SIDEBAR_SECTION_SORT_STORAGE_KEY, JSON.stringify(state));
  } catch {
    // Ignore storage quota / private mode failures gracefully.
  }
}

let cachedState: SidebarSectionSortState | null = null;
let cachedStorage: Storage | null | undefined;
const listeners = new Set<() => void>();

export function getSidebarSectionSort(): SidebarSectionSortState {
  const storage = getStorage();
  if (cachedState === null || storage !== cachedStorage) {
    cachedStorage = storage;
    cachedState = readStoredSidebarSectionSort();
  }
  return cachedState;
}

function commitSidebarSectionSort(next: SidebarSectionSortState): SidebarSectionSortState {
  cachedStorage = getStorage();
  cachedState = next;
  writeStoredSidebarSectionSort(next);
  for (const listener of listeners) listener();
  return next;
}

export function updateSidebarSectionSort(patch: Partial<SidebarSectionSortState>): SidebarSectionSortState {
  return commitSidebarSectionSort(normalizeSidebarSectionSort({ ...getSidebarSectionSort(), ...patch }));
}

export function setPartnerSortBy(partnerSortBy: PartnerSortBy): SidebarSectionSortState { return updateSidebarSectionSort({ partnerSortBy }); }
export function setGroupSortBy(groupSortBy: GroupChatSortBy): SidebarSectionSortState { return updateSidebarSectionSort({ groupSortBy }); }
export function resetSidebarSectionSort(): SidebarSectionSortState { return commitSidebarSectionSort(createDefaultSidebarSectionSort()); }
export function subscribeSidebarSectionSort(listener: () => void): () => void { listeners.add(listener); return () => { listeners.delete(listener); }; }
export function useSidebarSectionSort(): SidebarSectionSortState { return useSyncExternalStore(subscribeSidebarSectionSort, getSidebarSectionSort, () => DEFAULT_STATE); }

function resolveStatusRank(pendingPermissionCount: number, isRunning: boolean, unreadCount: number): number {
  if (pendingPermissionCount > 0) return 0;
  if (isRunning) return 1;
  if (unreadCount > 0) return 2;
  return 3;
}

function pickLatestPartnerDmTimestamp(
  partner: RegisteredPartnerRecord,
  sortedConversations: readonly ConversationRecord[],
  messagesByScope: Record<ScopeKey, ChatMessageRecord[]>,
): string {
  const nonTrashed = sortedConversations.filter((c) => !c.trashedAt && matchesDedicatedPartner(c, partner.partnerId));
  const active = nonTrashed.filter((c) => !c.archivedAt);
  let latest = '';
  for (const dm of active.length > 0 ? active : nonTrashed) {
    const ts = getMainActivityTimestamp(dm, messagesByScope);
    if (ts > latest) latest = ts;
  }
  return latest || partner.updatedAt;
}

interface PartnerSortMeta<T> {
  readonly item: T;
  readonly partnerId: string;
  readonly displayName: string;
  readonly activityTs: string;
  readonly statusRank: number;
  readonly unreadCount: number;
}

function comparePartnersByStatus<T>(a: PartnerSortMeta<T>, b: PartnerSortMeta<T>): number {
  if (a.statusRank !== b.statusRank) return a.statusRank - b.statusRank;
  if (a.unreadCount !== b.unreadCount) return b.unreadCount - a.unreadCount;
  const tsCmp = b.activityTs.localeCompare(a.activityTs);
  return tsCmp !== 0 ? tsCmp : compareLocaleText(a.displayName, b.displayName);
}

function comparePartnerMeta<T>(sortBy: PartnerSortBy, a: PartnerSortMeta<T>, b: PartnerSortMeta<T>): number {
  if (sortBy === 'status') return comparePartnersByStatus(a, b);
  if (sortBy === 'name') {
    const nameCmp = compareLocaleText(a.displayName, b.displayName);
    return nameCmp !== 0 ? nameCmp : a.partnerId.localeCompare(b.partnerId);
  }
  const tsCmp = b.activityTs.localeCompare(a.activityTs);
  return tsCmp !== 0 ? tsCmp : compareLocaleText(a.displayName, b.displayName);
}

export interface SortPartnerRosterItemsInput<T extends { readonly partner: RegisteredPartnerRecord; readonly status: PartnerRosterStatus }> {
  readonly items: readonly T[]; readonly sortBy: PartnerSortBy; readonly allPartners?: readonly RegisteredPartnerRecord[];
  readonly sortedConversations: readonly ConversationRecord[]; readonly messagesByScope: Record<ScopeKey, ChatMessageRecord[]>;
}

export function sortPartnerRosterItems<T extends { readonly partner: RegisteredPartnerRecord; readonly status: PartnerRosterStatus }>(
  input: SortPartnerRosterItemsInput<T>,
): T[] {
  if (input.sortBy === 'default') return [...input.items];
  const partnerLookup = input.allPartners ?? input.items.map((entry) => entry.partner);
  const metas: PartnerSortMeta<T>[] = input.items.map((item) => ({
    item,
    partnerId: item.partner.partnerId,
    displayName: getPartnerDisplayName(item.partner.partnerId, partnerLookup),
    activityTs: pickLatestPartnerDmTimestamp(item.partner, input.sortedConversations, input.messagesByScope),
    statusRank: resolveStatusRank(item.status.pendingPermissionCount, item.status.isThinkingInDm, item.status.unreadDmCount),
    unreadCount: item.status.unreadDmCount,
  }));
  metas.sort((a, b) => comparePartnerMeta(input.sortBy, a, b));
  return metas.map((meta) => meta.item);
}

export interface SortPartnersInput {
  readonly partners: readonly RegisteredPartnerRecord[]; readonly sortBy: PartnerSortBy;
  readonly sortedConversations: readonly ConversationRecord[]; readonly activeConversationId: string | null;
  readonly activeTurnsByScope: Record<ScopeKey, Record<string, ActivePartnerTurn>>;
  readonly permissionsByConv: Record<string, PermissionTicketRecord[]>;
  readonly messagesByScope: Record<ScopeKey, ChatMessageRecord[]>; readonly lastReadSeqByConv: Record<string, number>;
}

export function sortPartners(input: SortPartnersInput): RegisteredPartnerRecord[] {
  if (input.sortBy === 'default') return [...input.partners];
  const items = input.partners.map((partner) => ({
    partner,
    status: getPartnerRosterStatus({
      partnerId: partner.partnerId, sortedConversations: input.sortedConversations,
      activeConversationId: input.activeConversationId, activeTurnsByScope: input.activeTurnsByScope,
      permissionsByConv: input.permissionsByConv, messagesByScope: input.messagesByScope, lastReadSeqByConv: input.lastReadSeqByConv,
    }),
  }));
  return sortPartnerRosterItems({
    items, sortBy: input.sortBy, allPartners: input.partners,
    sortedConversations: input.sortedConversations, messagesByScope: input.messagesByScope,
  }).map((entry) => entry.partner);
}

export interface GroupChatSortContext {
  readonly pinnedIds: ReadonlySet<string>; readonly activeConversationId: string | null;
  readonly activeTurnsByScope: Readonly<Record<ScopeKey, Readonly<Record<string, ActivePartnerTurn>>>>;
  readonly managedHarnessesByConv?: Readonly<Record<string, readonly ManagedHarnessRunRecord[]>>;
  readonly permissionsByConv: Readonly<Record<string, readonly PermissionTicketRecord[]>>;
  readonly messagesByScope: Readonly<Record<ScopeKey, readonly ChatMessageRecord[]>>;
  readonly lastReadSeqByConv: Readonly<Record<string, number>>; readonly resolvedStatuses?: ReadonlyMap<string, ResolvedSubagentStatusEntry>;
}

interface GroupSortMeta {
  readonly conv: ConversationRecord;
  readonly pinned: boolean;
  readonly activityTs: string;
  readonly statusRank: number;
  readonly unreadCount: number;
}

function buildGroupSortMeta(conv: ConversationRecord, ctx: GroupChatSortContext): GroupSortMeta {
  const messages = ctx.messagesByScope as Record<ScopeKey, ChatMessageRecord[]>;
  const scopeKey = toScopeKey(conv.id, null);
  const attention = getConversationAttention({
    conversationId: conv.id, activeConversationId: ctx.activeConversationId,
    activeTurnsByScope: ctx.activeTurnsByScope as Record<ScopeKey, Record<string, ActivePartnerTurn>>,
    permissionsByConv: ctx.permissionsByConv as Record<string, PermissionTicketRecord[]>,
    messagesByScope: messages, lastReadSeqByConv: ctx.lastReadSeqByConv as Record<string, number>,
  });
  const nodes = collectConversationSubagentTree({
    conversationId: conv.id, activeTurns: ctx.activeTurnsByScope[scopeKey] as Record<string, ActivePartnerTurn> | undefined,
    messages: ctx.messagesByScope[scopeKey], managedRuns: ctx.managedHarnessesByConv?.[conv.id], resolvedStatuses: ctx.resolvedStatuses,
  });
  return {
    conv, pinned: ctx.pinnedIds.has(conv.id), activityTs: getMainActivityTimestamp(conv, messages),
    statusRank: resolveStatusRank(attention.pendingPermissionCount, attention.isThinking || hasRunningSubagentNode(nodes), attention.unreadCount),
    unreadCount: attention.unreadCount,
  };
}

function compareGroupMetaByStatus(a: GroupSortMeta, b: GroupSortMeta): number {
  if (a.statusRank !== b.statusRank) return a.statusRank - b.statusRank;
  if (a.unreadCount !== b.unreadCount) return b.unreadCount - a.unreadCount;
  const tsCmp = b.activityTs.localeCompare(a.activityTs);
  return tsCmp !== 0 ? tsCmp : compareLocaleText(a.conv.title, b.conv.title);
}

function compareGroupMeta(sortBy: GroupChatSortBy, a: GroupSortMeta, b: GroupSortMeta): number {
  if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
  if (sortBy === 'status') return compareGroupMetaByStatus(a, b);
  if (sortBy === 'title') {
    const titleCmp = compareLocaleText(a.conv.title, b.conv.title);
    return titleCmp !== 0 ? titleCmp : b.activityTs.localeCompare(a.activityTs);
  }
  if (sortBy === 'created') {
    const createdCmp = b.conv.createdAt.localeCompare(a.conv.createdAt);
    if (createdCmp !== 0) return createdCmp;
  }
  const tsCmp = b.activityTs.localeCompare(a.activityTs);
  return tsCmp !== 0 ? tsCmp : compareLocaleText(a.conv.title, b.conv.title);
}

export function sortGroupChats(conversations: readonly ConversationRecord[], sortBy: GroupChatSortBy, ctx: GroupChatSortContext): ConversationRecord[] {
  const metas = conversations.map((conv) => buildGroupSortMeta(conv, ctx));
  metas.sort((a, b) => compareGroupMeta(sortBy, a, b));
  return metas.map((meta) => meta.conv);
}
