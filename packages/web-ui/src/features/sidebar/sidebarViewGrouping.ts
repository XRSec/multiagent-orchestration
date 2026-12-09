/**
 * Purpose: Pure, DOM-free filtering, sorting, status-bucket resolution, and 5-mode grouping for SidebarPane conversations.
 * Context: Powers Track T15 view options (project | status | partner | time | none) and deterministic Node >= 22.18 unit tests.
 * Exports/Usage: Export SidebarConversationGroup, DiscoveredSidebarProject, resolveConversationStatusBucket, filterSortAndGroupConversations, and discoverSidebarProjects.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true), ../../types/index.ts, ./sidebarProjectGroups.ts, ./sidebarSelectors.ts, ./sidebarSubagentTree.ts.
 */
import type { ResolvedSubagentStatusEntry } from '../../store/subagentResolvedStatusStore.ts';
import {
  toScopeKey,
  type ActivePartnerTurn,
  type ChatMessageRecord,
  type ConversationRecord,
  type ManagedHarnessRunRecord,
  type PermissionTicketRecord,
  type RegisteredPartnerRecord,
  type ScopeKey,
} from '../../types/index.ts';
import { extractProjectBasename, groupConversationsByProject, normalizeProjectKey } from './sidebarProjectGroups.ts';
import {
  getConversationAttention,
  getMainActivityTimestamp,
  getPartnerDisplayName,
  type ConversationAttention,
} from './sidebarSelectors.ts';
import { collectConversationSubagentTree, hasRunningSubagentNode } from './sidebarSubagentTree.ts';
import type { SidebarFilterStatus, SidebarGroupBy, SidebarSortBy, SidebarViewOptions } from './sidebarViewOptions.ts';

export type ConversationStatusBucket = 'awaiting' | 'running' | 'unread' | 'idle';

export interface SidebarConversationGroup {
  readonly groupKey: string;
  readonly groupLabel: string;
  readonly kind: SidebarGroupBy;
  readonly cwd?: string;
  readonly statusBucket?: ConversationStatusBucket;
  readonly latestUpdatedAt: string;
  readonly conversations: ConversationRecord[];
}

export interface DiscoveredSidebarProject {
  readonly projectKey: string;
  readonly projectLabel: string;
  readonly cwd: string;
  readonly count: number;
}

export interface FilterSortGroupInput {
  conversations: readonly ConversationRecord[];
  options: SidebarViewOptions;
  partners: readonly RegisteredPartnerRecord[];
  messagesByScope: Record<ScopeKey, ChatMessageRecord[]>;
  activeTurnsByScope: Record<ScopeKey, Record<string, ActivePartnerTurn>>;
  managedHarnessesByConv?: Record<string, ManagedHarnessRunRecord[]>;
  permissionsByConv: Record<string, PermissionTicketRecord[]>;
  effectiveReadSeqByConv: Record<string, number>;
  activeConversationId: string | null;
  nowMs?: number;
  resolvedStatuses?: ReadonlyMap<string, ResolvedSubagentStatusEntry>;
}

interface ConvRuntimeInfo {
  conv: ConversationRecord;
  attention: ConversationAttention;
  hasRunningSubagents: boolean;
  statusBucket: ConversationStatusBucket;
  sortTimestamp: string;
}

interface GroupMeta {
  groupKey: string;
  groupLabel: string;
  cwd?: string;
  statusBucket?: ConversationStatusBucket;
  fixedOrder?: number;
}

const STATUS_LABELS: Record<ConversationStatusBucket, string> = {
  awaiting: '待审批',
  running: '运行中',
  unread: '未读',
  idle: '空闲',
};

const STATUS_ORDER: Record<ConversationStatusBucket, number> = {
  awaiting: 0,
  running: 1,
  unread: 2,
  idle: 3,
};

const DAY_MS = 86_400_000;

export function resolveConversationStatusBucket(input: {
  attention: Pick<ConversationAttention, 'pendingPermissionCount' | 'isThinking' | 'unreadCount'>;
  hasRunningSubagents?: boolean;
}): ConversationStatusBucket {
  if (input.attention.pendingPermissionCount > 0) return 'awaiting';
  if (input.attention.isThinking || input.hasRunningSubagents) return 'running';
  if (input.attention.unreadCount > 0) return 'unread';
  return 'idle';
}

export function isBackgroundConversation(conv: ConversationRecord): boolean {
  if (conv.meta) {
    if (Boolean(conv.meta.routineId) || conv.meta.background === true) {
      return true;
    }
    if (
      conv.meta.origin === 'api' ||
      conv.meta.origin === 'mcp' ||
      conv.meta.origin === 'routine' ||
      conv.meta.origin === 'system'
    ) {
      return true;
    }
  }
  return conv.title.trim().startsWith('[Routine]');
}

export function resolveConversationMcpBadge(
  conv: ConversationRecord,
): { readonly label: 'API' | 'MCP'; readonly title: string } | null {
  const origin = conv.meta?.origin;
  if (origin !== 'mcp' && origin !== 'api') return null;
  const label = origin === 'mcp' ? 'MCP' : 'API';
  const rawId = conv.meta?.initiatorId;
  const initiatorId = typeof rawId === 'string' && rawId.trim().length > 0 ? rawId.trim() : null;
  return {
    label,
    title: initiatorId ? `${label} · ${initiatorId}` : label,
  };
}

function hasConvRunningSubagents(convId: string, input: FilterSortGroupInput): boolean {
  const scopeKey = toScopeKey(convId, null);
  const nodes = collectConversationSubagentTree({
    conversationId: convId,
    activeTurns: input.activeTurnsByScope[scopeKey],
    messages: input.messagesByScope[scopeKey],
    managedRuns: input.managedHarnessesByConv?.[convId],
    resolvedStatuses: input.resolvedStatuses,
  });
  return hasRunningSubagentNode(nodes);
}

function matchesFilterStatus(
  conv: ConversationRecord,
  filterStatus: SidebarFilterStatus,
  attention: ConversationAttention,
  hasRunningSubagents: boolean,
): boolean {
  switch (filterStatus) {
    case 'all':
      return true;
    case 'active':
      return attention.pendingPermissionCount > 0 || attention.isThinking || hasRunningSubagents;
    case 'unread':
      return attention.unreadCount > 0;
    case 'group':
      return conv.kind === 'group';
    case 'dm':
      return conv.kind === 'dm';
  }
}

function getConversationSortTimestamp(
  conv: ConversationRecord,
  sortBy: SidebarSortBy,
  messagesByScope: Record<ScopeKey, ChatMessageRecord[]>,
): string {
  if (sortBy === 'created') return conv.createdAt;
  return getMainActivityTimestamp(conv, messagesByScope);
}

function compareRuntimeInfo(a: ConvRuntimeInfo, b: ConvRuntimeInfo, sortBy: SidebarSortBy): number {
  if (sortBy === 'title') {
    const cmp = a.conv.title.localeCompare(b.conv.title, 'zh-CN');
    if (cmp !== 0) return cmp;
  }
  return b.sortTimestamp.localeCompare(a.sortTimestamp);
}

function resolvePartnerGroupMeta(
  conv: ConversationRecord,
  partners: readonly RegisteredPartnerRecord[],
): GroupMeta {
  if (conv.members.length === 0) {
    return { groupKey: 'partner:__none__', groupLabel: '未指定伙伴' };
  }
  if (conv.members.length === 1) {
    const pid = conv.members[0].partnerId;
    return { groupKey: `partner:${pid}`, groupLabel: getPartnerDisplayName(pid, partners) };
  }
  const leads = conv.members.filter((m) => m.role === 'lead');
  if (leads.length === 1) {
    const pid = leads[0].partnerId;
    return { groupKey: `partner:${pid}`, groupLabel: getPartnerDisplayName(pid, partners) };
  }
  return { groupKey: 'partner:__multi__', groupLabel: '多伙伴群聊' };
}

function resolveTimeGroupMeta(isoTimestamp: string, nowMs: number): GroupMeta {
  const tsMs = Date.parse(isoTimestamp);
  if (Number.isNaN(tsMs)) {
    return { groupKey: 'time:earlier', groupLabel: '更早', fixedOrder: 2 };
  }
  const now = new Date(nowMs);
  const startOfTodayMs = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  if (tsMs >= startOfTodayMs) {
    return { groupKey: 'time:today', groupLabel: '今天', fixedOrder: 0 };
  }
  if (tsMs >= startOfTodayMs - 6 * DAY_MS) {
    return { groupKey: 'time:week', groupLabel: '近 7 天', fixedOrder: 1 };
  }
  return { groupKey: 'time:earlier', groupLabel: '更早', fixedOrder: 2 };
}

function resolveGroupMeta(
  item: ConvRuntimeInfo,
  groupBy: SidebarGroupBy,
  partners: readonly RegisteredPartnerRecord[],
  nowMs: number,
): GroupMeta {
  switch (groupBy) {
    case 'project': {
      const { projectKey, normalizedCwd } = normalizeProjectKey(item.conv.cwd);
      return { groupKey: projectKey, groupLabel: extractProjectBasename(normalizedCwd), cwd: normalizedCwd };
    }
    case 'status':
      return {
        groupKey: `status:${item.statusBucket}`,
        groupLabel: STATUS_LABELS[item.statusBucket],
        statusBucket: item.statusBucket,
        fixedOrder: STATUS_ORDER[item.statusBucket],
      };
    case 'partner':
      return resolvePartnerGroupMeta(item.conv, partners);
    case 'time':
      return resolveTimeGroupMeta(item.sortTimestamp, nowMs);
    case 'none':
      return { groupKey: 'all', groupLabel: '' };
  }
}

export function discoverSidebarProjects(
  conversations: readonly ConversationRecord[],
  messagesByScope?: Record<ScopeKey, ChatMessageRecord[]>,
): DiscoveredSidebarProject[] {
  return groupConversationsByProject(conversations, messagesByScope).map((group) => ({
    projectKey: group.projectKey,
    projectLabel: group.projectLabel,
    cwd: group.cwd,
    count: group.conversations.length,
  }));
}

function buildFilteredRuntimeItems(input: FilterSortGroupInput): ConvRuntimeInfo[] {
  const { options } = input;
  const hiddenSet = new Set(options.hiddenProjectKeys);
  const items: ConvRuntimeInfo[] = [];

  for (const conv of input.conversations) {
    if (!options.showBackgroundWorkspaces && isBackgroundConversation(conv)) continue;
    if (hiddenSet.size > 0 && hiddenSet.has(normalizeProjectKey(conv.cwd).projectKey)) continue;

    const attention = getConversationAttention({
      conversationId: conv.id,
      activeConversationId: input.activeConversationId,
      activeTurnsByScope: input.activeTurnsByScope,
      permissionsByConv: input.permissionsByConv,
      messagesByScope: input.messagesByScope,
      lastReadSeqByConv: input.effectiveReadSeqByConv,
    });
    const hasRunningSubagents = hasConvRunningSubagents(conv.id, input);
    if (!matchesFilterStatus(conv, options.filterStatus, attention, hasRunningSubagents)) continue;

    items.push({
      conv,
      attention,
      hasRunningSubagents,
      statusBucket: resolveConversationStatusBucket({ attention, hasRunningSubagents }),
      sortTimestamp: getConversationSortTimestamp(conv, options.sortBy, input.messagesByScope),
    });
  }

  items.sort((a, b) => compareRuntimeInfo(a, b, options.sortBy));
  return items;
}

interface MutableGroupBucket {
  readonly groupKey: string;
  readonly groupLabel: string;
  readonly kind: SidebarGroupBy;
  readonly cwd?: string;
  readonly statusBucket?: ConversationStatusBucket;
  readonly fixedOrder?: number;
  latestUpdatedAt: string;
  readonly conversations: ConversationRecord[];
}

export function filterSortAndGroupConversations(input: FilterSortGroupInput): SidebarConversationGroup[] {
  const items = buildFilteredRuntimeItems(input);
  if (items.length === 0) return [];

  const { groupBy } = input.options;
  const nowMs = input.nowMs ?? Date.now();
  const buckets = new Map<string, MutableGroupBucket>();

  for (const item of items) {
    const meta = resolveGroupMeta(item, groupBy, input.partners, nowMs);
    const existing = buckets.get(meta.groupKey);
    if (!existing) {
      buckets.set(meta.groupKey, {
        groupKey: meta.groupKey,
        groupLabel: meta.groupLabel,
        kind: groupBy,
        ...(meta.cwd !== undefined ? { cwd: meta.cwd } : {}),
        ...(meta.statusBucket !== undefined ? { statusBucket: meta.statusBucket } : {}),
        ...(meta.fixedOrder !== undefined ? { fixedOrder: meta.fixedOrder } : {}),
        latestUpdatedAt: item.sortTimestamp,
        conversations: [item.conv],
      });
    } else {
      existing.conversations.push(item.conv);
      if (item.sortTimestamp > existing.latestUpdatedAt) {
        existing.latestUpdatedAt = item.sortTimestamp;
      }
    }
  }

  const groups = Array.from(buckets.values());
  groups.sort((a, b) => {
    if (a.fixedOrder !== undefined && b.fixedOrder !== undefined) {
      return a.fixedOrder - b.fixedOrder;
    }
    return b.latestUpdatedAt.localeCompare(a.latestUpdatedAt);
  });

  return groups.map(({ fixedOrder: _ignored, ...group }) => group);
}
