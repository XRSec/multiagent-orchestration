/**
 * Purpose: Pure, DOM-free filtering, sorting, status-bucket resolution, and 5-mode grouping for SidebarPane conversations.
 * Context: Powers Track T15 view options and T150 1-project-to-N-worktrees aggregation with 0-conversation registered project visibility.
 * Exports/Usage: Export SidebarConversationGroup, DiscoveredSidebarProject, resolveConversationStatusBucket, filterSortAndGroupConversations, discoverSidebarProjects, mergeSidebarGroupsWithProjects.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true), ../../types/index.ts, ./sidebarProjectGroups.ts, ./sidebarSelectors.ts, ./sidebarSubagentTree.ts.
 */
import { compareLocaleText, i18n } from '../../i18n/index.ts';
import type { ProjectSummary } from '../../api/projectsClient.ts';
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
import {
  buildTreeToRepoMap,
  extractProjectBasename,
  groupConversationsByProject,
  normalizeProjectKey,
  resolveConversationProjectKey,
} from './sidebarProjectGroups.ts';
import {
  getConversationAttention,
  getMainActivityTimestamp,
  getPartnerDisplayName,
  type ConversationAttention,
} from './sidebarSelectors.ts';
import {
  classifyConversationOrigin,
  isAiConversation,
  isAutomationConversation,
} from './sidebarAutomationModel.ts';
import { collectConversationSubagentTree, hasRunningSubagentNode } from './sidebarSubagentTree.ts';
import type {
  SidebarFilterStatus,
  SidebarGroupBy,
  SidebarOriginFilter,
  SidebarSortBy,
  SidebarViewOptions,
} from './sidebarViewOptions.ts';

export type ConversationStatusBucket = 'awaiting' | 'running' | 'unread' | 'idle';

export interface SidebarConversationGroup {
  readonly groupKey: string;
  readonly groupLabel: string;
  readonly kind: SidebarGroupBy;
  readonly cwd?: string;
  readonly project?: ProjectSummary;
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
  projects?: readonly ProjectSummary[];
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
  project?: ProjectSummary;
  statusBucket?: ConversationStatusBucket;
  fixedOrder?: number;
}

function resolveStatusLabel(bucket: ConversationStatusBucket): string {
  return i18n.t(`sidebar:grouping.status.${bucket}`);
}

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
  if (conv.meta?.background === true) return true;
  return isAiConversation(conv) || isAutomationConversation(conv);
}

function matchesOriginFilter(conv: ConversationRecord, originFilter: SidebarOriginFilter | undefined): boolean {
  if (!originFilter || originFilter === 'all') return true;
  return classifyConversationOrigin(conv) === originFilter;
}

export function resolveConversationMcpBadge(
  conv: ConversationRecord,
): { readonly label: 'API' | 'MCP'; readonly title: string } | null {
  const origin = conv.meta?.origin;
  if (origin !== 'mcp' && origin !== 'api') return null;
  const label = origin === 'mcp' ? 'MCP' : 'API';
  const rawId = conv.meta?.initiatorId;
  const initiatorId = typeof rawId === 'string' && rawId.trim().length > 0 ? rawId.trim() : null;
  return { label, title: initiatorId ? `${label} · ${initiatorId}` : label };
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
    case 'all': return true;
    case 'active': return attention.pendingPermissionCount > 0 || attention.isThinking || hasRunningSubagents;
    case 'unread': return attention.unreadCount > 0;
    case 'group': return conv.kind === 'group';
    case 'dm': return conv.kind === 'dm';
  }
}

function getConversationSortTimestamp(
  conv: ConversationRecord,
  sortBy: SidebarSortBy,
  messagesByScope: Record<ScopeKey, ChatMessageRecord[]>,
): string {
  return sortBy === 'created' ? conv.createdAt : getMainActivityTimestamp(conv, messagesByScope);
}

function compareRuntimeInfo(a: ConvRuntimeInfo, b: ConvRuntimeInfo, sortBy: SidebarSortBy): number {
  if (sortBy === 'title') {
    const cmp = compareLocaleText(a.conv.title, b.conv.title);
    if (cmp !== 0) return cmp;
  }
  return b.sortTimestamp.localeCompare(a.sortTimestamp);
}

function resolvePartnerGroupMeta(conv: ConversationRecord, partners: readonly RegisteredPartnerRecord[]): GroupMeta {
  if (conv.members.length === 0) return { groupKey: 'partner:__none__', groupLabel: i18n.t('sidebar:grouping.partnerNone') };
  if (conv.members.length === 1) {
    const pid = conv.members[0].partnerId;
    return { groupKey: `partner:${pid}`, groupLabel: getPartnerDisplayName(pid, partners) };
  }
  const leads = conv.members.filter((m) => m.role === 'lead');
  if (leads.length === 1) {
    const pid = leads[0].partnerId;
    return { groupKey: `partner:${pid}`, groupLabel: getPartnerDisplayName(pid, partners) };
  }
  return { groupKey: 'partner:__multi__', groupLabel: i18n.t('sidebar:grouping.partnerMulti') };
}

function resolveTimeGroupMeta(isoTimestamp: string, nowMs: number): GroupMeta {
  const tsMs = Date.parse(isoTimestamp);
  if (Number.isNaN(tsMs)) return { groupKey: 'time:earlier', groupLabel: i18n.t('sidebar:grouping.timeEarlier'), fixedOrder: 2 };
  const now = new Date(nowMs);
  const startOfTodayMs = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  if (tsMs >= startOfTodayMs) return { groupKey: 'time:today', groupLabel: i18n.t('sidebar:grouping.timeToday'), fixedOrder: 0 };
  if (tsMs >= startOfTodayMs - 6 * DAY_MS) return { groupKey: 'time:week', groupLabel: i18n.t('sidebar:grouping.timeWeek'), fixedOrder: 1 };
  return { groupKey: 'time:earlier', groupLabel: i18n.t('sidebar:grouping.timeEarlier'), fixedOrder: 2 };
}

function resolveGroupMeta(
  item: ConvRuntimeInfo,
  groupBy: SidebarGroupBy,
  partners: readonly RegisteredPartnerRecord[],
  nowMs: number,
  knownTreeToRepo: ReadonlyMap<string, string>,
  projectByRoot: ReadonlyMap<string, ProjectSummary>,
): GroupMeta {
  switch (groupBy) {
    case 'project': {
      const { projectKey, normalizedCwd } = resolveConversationProjectKey(item.conv, knownTreeToRepo);
      const matched = projectByRoot.get(projectKey);
      return {
        groupKey: projectKey,
        groupLabel: matched?.name || extractProjectBasename(normalizedCwd),
        cwd: matched?.rootPath || normalizedCwd,
        ...(matched ? { project: matched } : {}),
      };
    }
    case 'status':
      return {
        groupKey: `status:${item.statusBucket}`,
        groupLabel: resolveStatusLabel(item.statusBucket),
        statusBucket: item.statusBucket,
        fixedOrder: STATUS_ORDER[item.statusBucket],
      };
    case 'partner': return resolvePartnerGroupMeta(item.conv, partners);
    case 'time': return resolveTimeGroupMeta(item.sortTimestamp, nowMs);
    case 'none': return { groupKey: 'all', groupLabel: '' };
  }
}

export function discoverSidebarProjects(
  conversations: readonly ConversationRecord[],
  messagesByScope?: Record<ScopeKey, ChatMessageRecord[]>,
  projects?: readonly ProjectSummary[],
): DiscoveredSidebarProject[] {
  const knownTreeToRepo = buildTreeToRepoMap(projects);
  const projectByRoot = new Map<string, ProjectSummary>(
    (projects ?? []).map((p) => [normalizeProjectKey(p.rootPath).projectKey, p]),
  );
  const groups = groupConversationsByProject(conversations, messagesByScope, { knownTreeToRepo });
  const seen = new Set<string>();
  const out: DiscoveredSidebarProject[] = groups.map((group) => {
    seen.add(group.projectKey);
    const matched = projectByRoot.get(group.projectKey);
    return {
      projectKey: group.projectKey,
      projectLabel: matched?.name || group.projectLabel,
      cwd: matched?.rootPath || group.cwd,
      count: group.conversations.length,
    };
  });
  for (const proj of projects ?? []) {
    if (!proj.registered) continue;
    const key = normalizeProjectKey(proj.rootPath).projectKey;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ projectKey: key, projectLabel: proj.name, cwd: proj.rootPath, count: 0 });
  }
  return out;
}

function buildFilteredRuntimeItems(
  input: FilterSortGroupInput,
  knownTreeToRepo: ReadonlyMap<string, string>,
): ConvRuntimeInfo[] {
  const { options } = input;
  const hiddenSet = new Set(options.hiddenProjectKeys);
  const items: ConvRuntimeInfo[] = [];

  for (const conv of input.conversations) {
    if (!options.showBackgroundWorkspaces && isBackgroundConversation(conv)) continue;
    if (!matchesOriginFilter(conv, options.originFilter)) continue;
    if (hiddenSet.size > 0) {
      const rawKey = normalizeProjectKey(conv.cwd).projectKey;
      const foldedKey = resolveConversationProjectKey(conv, knownTreeToRepo).projectKey;
      if (hiddenSet.has(rawKey) || hiddenSet.has(foldedKey)) continue;
    }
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
  readonly project?: ProjectSummary;
  readonly statusBucket?: ConversationStatusBucket;
  readonly fixedOrder?: number;
  latestUpdatedAt: string;
  readonly conversations: ConversationRecord[];
}

function appendEmptyRegisteredProjects(
  buckets: Map<string, MutableGroupBucket>,
  projects: readonly ProjectSummary[] | undefined,
  options: SidebarViewOptions,
): void {
  if (!projects || options.groupBy !== 'project' || options.filterStatus !== 'all' || options.originFilter === 'automation') return;
  const hiddenSet = new Set(options.hiddenProjectKeys);
  for (const proj of projects) {
    if (!proj.registered) continue;
    const key = normalizeProjectKey(proj.rootPath).projectKey;
    if (hiddenSet.has(key) || buckets.has(key)) continue;
    buckets.set(key, {
      groupKey: key,
      groupLabel: proj.name,
      kind: 'project',
      cwd: proj.rootPath,
      project: proj,
      latestUpdatedAt: proj.updatedAt,
      conversations: [],
    });
  }
}

function addItemToBuckets(
  buckets: Map<string, MutableGroupBucket>,
  item: ConvRuntimeInfo,
  meta: GroupMeta,
  groupBy: SidebarGroupBy,
): void {
  const existing = buckets.get(meta.groupKey);
  if (!existing) {
    buckets.set(meta.groupKey, {
      groupKey: meta.groupKey, groupLabel: meta.groupLabel, kind: groupBy,
      ...(meta.cwd !== undefined ? { cwd: meta.cwd } : {}),
      ...(meta.project !== undefined ? { project: meta.project } : {}),
      ...(meta.statusBucket !== undefined ? { statusBucket: meta.statusBucket } : {}),
      ...(meta.fixedOrder !== undefined ? { fixedOrder: meta.fixedOrder } : {}),
      latestUpdatedAt: item.sortTimestamp, conversations: [item.conv],
    });
    return;
  }
  existing.conversations.push(item.conv);
  if (item.sortTimestamp > existing.latestUpdatedAt) existing.latestUpdatedAt = item.sortTimestamp;
}

export function filterSortAndGroupConversations(input: FilterSortGroupInput): SidebarConversationGroup[] {
  const knownTreeToRepo = buildTreeToRepoMap(input.projects);
  const projectByRoot = new Map<string, ProjectSummary>(
    (input.projects ?? []).map((p) => [normalizeProjectKey(p.rootPath).projectKey, p]),
  );
  const items = buildFilteredRuntimeItems(input, knownTreeToRepo);
  const { groupBy } = input.options;
  const nowMs = input.nowMs ?? Date.now();
  const buckets = new Map<string, MutableGroupBucket>();

  for (const item of items) {
    const meta = resolveGroupMeta(item, groupBy, input.partners, nowMs, knownTreeToRepo, projectByRoot);
    addItemToBuckets(buckets, item, meta, groupBy);
  }
  appendEmptyRegisteredProjects(buckets, input.projects, input.options);
  if (buckets.size === 0) return [];

  const groups = Array.from(buckets.values());
  groups.sort((a, b) => {
    if (a.fixedOrder !== undefined && b.fixedOrder !== undefined) return a.fixedOrder - b.fixedOrder;
    const pinDiff = Number(b.project?.pinned ?? false) - Number(a.project?.pinned ?? false);
    if (pinDiff !== 0) return pinDiff;
    return b.latestUpdatedAt.localeCompare(a.latestUpdatedAt);
  });
  return groups.map(({ fixedOrder: _ignored, ...group }) => group);
}

function mergeProjectGroupIntoBuckets(
  buckets: Map<string, MutableGroupBucket>,
  group: SidebarConversationGroup,
  resolvedKey: string,
  matched: ProjectSummary | undefined,
): void {
  const existing = buckets.get(resolvedKey);
  if (!existing) {
    buckets.set(resolvedKey, {
      groupKey: resolvedKey,
      groupLabel: matched?.name || group.groupLabel,
      kind: 'project',
      cwd: matched?.rootPath || group.cwd,
      ...(matched ? { project: matched } : {}),
      latestUpdatedAt: group.latestUpdatedAt,
      conversations: [...group.conversations],
    });
    return;
  }
  existing.conversations.push(...group.conversations);
  if (group.latestUpdatedAt > existing.latestUpdatedAt) existing.latestUpdatedAt = group.latestUpdatedAt;
}

export function mergeSidebarGroupsWithProjects(
  groups: readonly SidebarConversationGroup[],
  projects: readonly ProjectSummary[],
  options: SidebarViewOptions,
  searchQuery = '',
): SidebarConversationGroup[] {
  if (options.groupBy !== 'project' || projects.length === 0) return [...groups];
  const knownTreeToRepo = buildTreeToRepoMap(projects);
  const projectByRoot = new Map<string, ProjectSummary>(
    projects.map((p) => [normalizeProjectKey(p.rootPath).projectKey, p]),
  );
  const hiddenSet = new Set(options.hiddenProjectKeys);
  const buckets = new Map<string, MutableGroupBucket>();

  for (const group of groups) {
    const resolvedKey = group.cwd ? (knownTreeToRepo.get(normalizeProjectKey(group.cwd).projectKey) ?? group.groupKey) : group.groupKey;
    if (hiddenSet.has(resolvedKey)) continue;
    mergeProjectGroupIntoBuckets(buckets, group, resolvedKey, projectByRoot.get(resolvedKey));
  }

  if (!searchQuery.trim()) {
    appendEmptyRegisteredProjects(buckets, projects, options);
  }
  const merged = Array.from(buckets.values());
  merged.sort((a, b) => {
    const pinDiff = Number(b.project?.pinned ?? false) - Number(a.project?.pinned ?? false);
    if (pinDiff !== 0) return pinDiff;
    return b.latestUpdatedAt.localeCompare(a.latestUpdatedAt);
  });
  return merged;
}
