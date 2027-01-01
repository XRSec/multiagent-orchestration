/**
 * Purpose: Pure, DOM-free selectors for sorting conversations, computing root-scope previews, partner status, and live search filtering.
 * Context: Guarantees thread replies (threadId !== null) never reorder the main sidebar or overwrite root subtitles.
 * Exports/Usage: Import conversation/partner selectors, search filters, pin partitioning, and time/badge formatters.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true) and ../../types/index.ts.
 */
import { i18n } from '../../i18n/index.ts';
import {
  extractHistoricalTrajectory,
  resolveConversationLaunchInfo,
  toScopeKey,
  type ActivePartnerTurn,
  type ChatMessageRecord,
  type ConversationRecord,
  type ImportScanResult,
  type PermissionTicketRecord,
  type RegisteredPartnerRecord,
  type ScopeKey,
} from '../../types/index.ts';
import { getSplitVisibleConversationIds } from '../../store/splitPaneModel.ts';
import { isHiddenSourceSessionConversation } from './sidebarShortcutsModel.ts';

export interface ConversationAttention {
  isThinking: boolean;
  pendingPermissionCount: number;
  unreadCount: number;
}

export interface ConversationPreview {
  text: string;
  timestamp: string;
}

export interface PartnerLaunchHint {
  harnessBadge: 'Antigravity' | 'CC';
  agentHint: string;
  isCustomAgent: boolean;
}

export interface PartnerRosterStatus {
  isThinkingInDm: boolean;
  unreadDmCount: number;
  pendingPermissionCount: number;
  latestDmId: string | null;
}

const DEFAULT_PARTNER_ALIASES = new Set(['default', 'default-agy', 'default-claude']);
const LEGACY_DEFAULT_PARTNER_NAMES = new Set([
  'default agent',
  'agy default',
  'claude default',
  'antigravity 原生主代理', // i18n-ignore
  'antigravity 原生主代理 (main agent)', // i18n-ignore
  'antigravity 主代理', // i18n-ignore
  'claude code 主代理', // i18n-ignore
  'claude 主代理', // i18n-ignore
]);

function isDefaultPartnerAlias(partnerId: string): boolean {
  return DEFAULT_PARTNER_ALIASES.has(partnerId.trim());
}

export function getPartnerDisplayName(
  partnerId: string,
  partners: readonly RegisteredPartnerRecord[],
): string {
  const isDefault = isDefaultPartnerAlias(partnerId);
  const match =
    partners.find((p) => p.partnerId === partnerId) ??
    (isDefault ? partners.find((p) => isDefaultPartnerAlias(p.partnerId)) : undefined);
  if (isDefault) {
    const raw = match?.name?.trim() ?? '';
    if (!raw || LEGACY_DEFAULT_PARTNER_NAMES.has(raw.toLowerCase())) return 'MBot';
    return raw;
  }
  return match ? match.name : partnerId;
}

export function getPartnerInitial(name: string): string {
  const trimmed = name.trim();
  if (!trimmed) return '?';
  return Array.from(trimmed)[0]?.toUpperCase() ?? '?';
}

export function resolvePartnerLaunchHint(partner: RegisteredPartnerRecord): PartnerLaunchHint {
  const harnessBadge = partner.defaultHarness === 'claude-code' ? 'CC' : 'Antigravity';
  const isDefaultId = isDefaultPartnerAlias(partner.partnerId);
  const useDefault = partner.useDefaultAgent ?? isDefaultId;
  const slug = partner.agentSlug?.trim() || (isDefaultId ? '' : partner.partnerId);

  if (partner.defaultHarness === 'claude-code') {
    return {
      harnessBadge,
      agentHint: !useDefault && slug ? `--agent ${slug}` : 'MBot',
      isCustomAgent: Boolean(!useDefault && slug),
    };
  }
  if (useDefault || !slug) {
    return { harnessBadge, agentHint: 'MBot', isCustomAgent: false };
  }
  return { harnessBadge, agentHint: `--agent ${slug}`, isCustomAgent: true };
}

function getLatestRootMessage(
  conversationId: string,
  messagesByScope: Record<ScopeKey, ChatMessageRecord[]>,
): ChatMessageRecord | null {
  const rootMessages = messagesByScope[toScopeKey(conversationId, null)] ?? [];
  for (let i = rootMessages.length - 1; i >= 0; i -= 1) {
    const msg = rootMessages[i];
    if (msg.threadId !== null) continue;
    if (msg.senderKind === 'partner' && msg.content.trim() === 'NO_REPLY') continue;
    return msg;
  }
  return null;
}

export function getMainActivityTimestamp(
  conv: ConversationRecord,
  messagesByScope: Record<ScopeKey, ChatMessageRecord[]>,
): string {
  const latestRoot = getLatestRootMessage(conv.id, messagesByScope);
  if (!latestRoot) return conv.updatedAt;
  return latestRoot.createdAt > conv.updatedAt ? latestRoot.createdAt : conv.updatedAt;
}

export function sortConversationsByMainActivity(
  conversations: readonly ConversationRecord[],
  messagesByScope: Record<ScopeKey, ChatMessageRecord[]>,
): ConversationRecord[] {
  return [...conversations].sort((a, b) => {
    const tsA = getMainActivityTimestamp(a, messagesByScope);
    const tsB = getMainActivityTimestamp(b, messagesByScope);
    return tsB.localeCompare(tsA);
  });
}

export function partitionPinnedConversations(
  sortedConversations: readonly ConversationRecord[],
  pinnedConversationIds: readonly string[],
): { pinned: ConversationRecord[]; regular: ConversationRecord[] } {
  if (pinnedConversationIds.length === 0) {
    return { pinned: [], regular: [...sortedConversations] };
  }
  const pinnedSet = new Set(pinnedConversationIds);
  const pinned: ConversationRecord[] = [];
  const regular: ConversationRecord[] = [];
  for (const conv of sortedConversations) {
    if (pinnedSet.has(conv.id)) pinned.push(conv);
    else regular.push(conv);
  }
  return { pinned, regular };
}

function resolveMessageSpeakerName(
  msg: ChatMessageRecord,
  partners: readonly RegisteredPartnerRecord[],
): string {
  if (msg.senderKind === 'user') return i18n.t('sidebar:selectors.speakerMe');
  if (msg.senderKind === 'system') return i18n.t('sidebar:selectors.speakerSystem');
  return getPartnerDisplayName(msg.senderId, partners);
}

function toSingleLineExcerpt(content: string): string {
  const compact = content.replace(/\s+/g, ' ').trim();
  return compact.length > 0 ? compact : i18n.t('sidebar:selectors.emptyMessage');
}

export function getConversationPreview(
  conv: ConversationRecord,
  messagesByScope: Record<ScopeKey, ChatMessageRecord[]>,
  partners: readonly RegisteredPartnerRecord[],
): ConversationPreview {
  const latestRoot = getLatestRootMessage(conv.id, messagesByScope);
  const timestamp = getMainActivityTimestamp(conv, messagesByScope);

  if (latestRoot) {
    const speakerName = resolveMessageSpeakerName(latestRoot, partners);
    const excerpt = toSingleLineExcerpt(latestRoot.content);
    if (conv.kind === 'group') {
      return { text: i18n.t('sidebar:selectors.speakerExcerpt', { speaker: speakerName, excerpt }), timestamp };
    }
    const prefix = latestRoot.senderKind === 'user' ? i18n.t('sidebar:selectors.mePrefix') : '';
    return { text: `${prefix}${excerpt}`, timestamp };
  }

  const memberNames = conv.members
    .map((m) => getPartnerDisplayName(m.partnerId, partners))
    .join(i18n.t('sidebar:selectors.listSeparator'));

  if (conv.kind === 'group') {
    const countLabel = i18n.t('sidebar:selectors.partnerCount', { count: conv.members.length });
    return {
      text: memberNames ? `${countLabel} · ${memberNames}` : countLabel,
      timestamp,
    };
  }

  const primaryPartnerId = conv.members[0]?.partnerId;
  const partner = primaryPartnerId
    ? (partners.find((p) => p.partnerId === primaryPartnerId) ??
      (isDefaultPartnerAlias(primaryPartnerId)
        ? partners.find((p) => isDefaultPartnerAlias(p.partnerId))
        : undefined))
    : undefined;
  return {
    text: partner?.description.trim() || memberNames || i18n.t('sidebar:selectors.workspaceCwd', { cwd: conv.cwd }),
    timestamp,
  };
}

export function getConversationRunningSummary(
  conversationId: string,
  activeTurnsByScope: Record<ScopeKey, Record<string, ActivePartnerTurn>>,
  partners: readonly RegisteredPartnerRecord[],
): string | null {
  for (const scopeTurns of Object.values(activeTurnsByScope)) {
    for (const turn of Object.values(scopeTurns)) {
      if (turn.conversationId !== conversationId || turn.status !== 'running') continue;
      const lastCallId = turn.toolCallOrder[turn.toolCallOrder.length - 1];
      const activeCall = lastCallId ? turn.toolCalls[lastCallId] : undefined;
      if (activeCall && (activeCall.status === 'running' || activeCall.status === 'pending')) {
        return i18n.t('sidebar:selectors.runningTool', { toolName: activeCall.toolName });
      }
      const name = getPartnerDisplayName(turn.partnerId, partners);
      return i18n.t('sidebar:selectors.partnerThinking', { name });
    }
  }
  return null;
}

export function getConversationAttention(input: {
  conversationId: string;
  activeConversationId: string | null;
  activeTurnsByScope: Record<ScopeKey, Record<string, ActivePartnerTurn>>;
  permissionsByConv: Record<string, PermissionTicketRecord[]>;
  messagesByScope: Record<ScopeKey, ChatMessageRecord[]>;
  lastReadSeqByConv: Record<string, number>;
}): ConversationAttention {
  const { conversationId, activeConversationId, activeTurnsByScope, permissionsByConv, messagesByScope, lastReadSeqByConv } = input;

  let isThinking = false;
  for (const scopeTurns of Object.values(activeTurnsByScope)) {
    for (const turn of Object.values(scopeTurns)) {
      if (turn.conversationId === conversationId && turn.status === 'running') {
        isThinking = true;
        break;
      }
    }
    if (isThinking) break;
  }

  const pendingPermissionCount = (permissionsByConv[conversationId] ?? []).filter(
    (ticket) => ticket.status === 'pending',
  ).length;

  let unreadCount = 0;
  if (conversationId !== activeConversationId && !getSplitVisibleConversationIds(activeConversationId).includes(conversationId)) {
    const lastReadSeq = lastReadSeqByConv[conversationId] ?? 0;
    const rootMessages = messagesByScope[toScopeKey(conversationId, null)] ?? [];
    for (const msg of rootMessages) {
      if (msg.threadId !== null) continue;
      if (msg.senderKind === 'user') continue;
      if (msg.streamSeq > lastReadSeq) unreadCount += 1;
    }
  }

  return { isThinking, pendingPermissionCount, unreadCount };
}

export function isDedicatedPartnerChat(conv: ConversationRecord): boolean {
  return Boolean(conv.dedicatedPartnerId && conv.dedicatedPartnerId.trim().length > 0);
}

export function isNonDedicatedGroupChat(conv: ConversationRecord): boolean {
  return !isDedicatedPartnerChat(conv) && conv.kind === 'group';
}

export function isProtectedGroupOrPartnerChat(conv: ConversationRecord): boolean {
  return isDedicatedPartnerChat(conv) || conv.kind === 'group';
}

export function excludeDedicatedPartnerChats(conversations: readonly ConversationRecord[]): ConversationRecord[] {
  return conversations.filter((conv) => !isDedicatedPartnerChat(conv));
}

export function getBoundPartnerConversationIds(
  partners: readonly RegisteredPartnerRecord[],
  sortedConversations: readonly ConversationRecord[],
): Set<string> {
  const boundIds = new Set<string>();
  const nonTrashed = sortedConversations.filter((c) => !c.trashedAt);
  for (const partner of partners) {
    const status = getPartnerRosterStatus({
      partnerId: partner.partnerId,
      sortedConversations: nonTrashed,
      activeConversationId: null,
      activeTurnsByScope: {},
      permissionsByConv: {},
      messagesByScope: {},
      lastReadSeqByConv: {},
    });
    if (status.latestDmId) boundIds.add(status.latestDmId);
  }
  return boundIds;
}

export function matchesDedicatedPartner(conv: ConversationRecord, partnerId: string): boolean {
  if (isHiddenSourceSessionConversation(conv)) return false;
  const dedicated = conv.dedicatedPartnerId?.trim();
  if (!dedicated) return false;
  if (dedicated === partnerId) return true;
  return isDefaultPartnerAlias(partnerId) && isDefaultPartnerAlias(dedicated);
}

export function getPartnerRosterStatus(input: {
  partnerId: string;
  sortedConversations: readonly ConversationRecord[];
  activeConversationId: string | null;
  activeTurnsByScope: Record<ScopeKey, Record<string, ActivePartnerTurn>>;
  permissionsByConv: Record<string, PermissionTicketRecord[]>;
  messagesByScope: Record<ScopeKey, ChatMessageRecord[]>;
  lastReadSeqByConv: Record<string, number>;
}): PartnerRosterStatus {
  const dmConvs = input.sortedConversations.filter((c) => matchesDedicatedPartner(c, input.partnerId));
  const dedicatedActive = dmConvs.find((c) => !c.archivedAt && !c.trashedAt);
  const latestDmId = dedicatedActive?.id ?? dmConvs[0]?.id ?? null;

  let isThinkingInDm = false;
  let unreadDmCount = 0;
  let pendingPermissionCount = 0;

  for (const dm of dmConvs) {
    const attn = getConversationAttention({
      conversationId: dm.id,
      activeConversationId: input.activeConversationId,
      activeTurnsByScope: input.activeTurnsByScope,
      permissionsByConv: input.permissionsByConv,
      messagesByScope: input.messagesByScope,
      lastReadSeqByConv: input.lastReadSeqByConv,
    });
    if (attn.isThinking) isThinkingInDm = true;
    unreadDmCount += attn.unreadCount;
    pendingPermissionCount += attn.pendingPermissionCount;
  }

  return { isThinkingInDm, unreadDmCount, pendingPermissionCount, latestDmId };
}

export function filterPartnersByQuery(partners: readonly RegisteredPartnerRecord[], query: string): RegisteredPartnerRecord[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return [...partners];
  return partners.filter((partner) => {
    const hint = resolvePartnerLaunchHint(partner);
    const haystack = [partner.name, partner.partnerId, partner.description, partner.defaultHarness, hint.agentHint, partner.model ?? '']
      .join(' ')
      .toLowerCase();
    return haystack.includes(needle);
  });
}

export function filterConversationsByQuery(
  conversations: readonly ConversationRecord[],
  partners: readonly RegisteredPartnerRecord[],
  messagesByScope: Record<ScopeKey, ChatMessageRecord[]>,
  query: string,
): ConversationRecord[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return [...conversations];
  return conversations.filter((conv) => {
    const rootMsgs = messagesByScope[toScopeKey(conv.id, null)] ?? [];
    const launch = resolveConversationLaunchInfo(conv, partners, rootMsgs);
    const preview = getConversationPreview(conv, messagesByScope, partners);
    const memberNames = conv.members.map((m) => getPartnerDisplayName(m.partnerId, partners)).join(' ');
    const haystack = [conv.title, conv.cwd, memberNames, preview.text, launch.importSourceLabel ?? '', launch.agentFlagLabel, launch.externalId ?? '']
      .join(' ')
      .toLowerCase();
    return haystack.includes(needle);
  });
}

export function countUnimportedCandidates(importScan: ImportScanResult | null): number {
  if (!importScan) return 0;
  let count = 0;
  for (const item of importScan.candidates) {
    if (!item.alreadyImported) count += 1;
  }
  return count;
}

export function formatImportMicroBadge(importSourceLabel: string | null): string | null {
  if (!importSourceLabel) return null;
  const lower = importSourceLabel.toLowerCase();
  if (lower.includes('claude')) return 'CC';
  if (lower.includes('antigravity') || lower.includes('agy') || lower.includes('cli')) return 'Antigravity';
  return importSourceLabel;
}

export function getMaxConversationSeq(
  conversationId: string,
  latestSeq: number,
  messagesByScope: Record<ScopeKey, ChatMessageRecord[]>,
): number {
  const rootMsgs = messagesByScope[toScopeKey(conversationId, null)] ?? [];
  let maxSeq = latestSeq;
  for (const msg of rootMsgs) {
    if (msg.streamSeq > maxSeq) maxSeq = msg.streamSeq;
  }
  return maxSeq;
}

export function formatSidebarTime(isoTimestamp: string): string {
  const date = new Date(isoTimestamp);
  if (Number.isNaN(date.getTime())) return '';
  const now = new Date();
  const sameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate();

  if (sameDay) {
    const hh = String(date.getHours()).padStart(2, '0');
    const mm = String(date.getMinutes()).padStart(2, '0');
    return `${hh}:${mm}`;
  }

  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${month}/${day}`;
}

const PROCESS_READ_TOOLS = new Set(['read_file', 'view_file', 'read', 'cat', 'open_file', 'read_resource']);
const PROCESS_CMD_TOOLS = new Set(['run_command', 'command', 'bash', 'sh', 'shell', 'exec', 'execute_command', 'terminal']);

function formatProcessDurationLabel(durationMs: number): string {
  if (!Number.isFinite(durationMs) || durationMs <= 0) return '';
  if (durationMs < 60_000) return `${(durationMs / 1000).toFixed(1)}s`;
  return `${Math.floor(durationMs / 60_000)}m ${Math.floor((durationMs % 60_000) / 1000)}s`;
}

function buildProcessSummaryFromCounts(counts: {
  filesRead: number;
  commandsRun: number;
  failedTools: number;
  toolCount: number;
  durationMs: number;
}): string {
  const parts: string[] = [];
  if (counts.filesRead > 0) parts.push(i18n.t('sidebar:selectors.processFilesRead', { count: counts.filesRead }));
  if (counts.commandsRun > 0) parts.push(i18n.t('sidebar:selectors.processCommandsRun', { count: counts.commandsRun }));
  if (counts.failedTools > 0) parts.push(i18n.t('sidebar:selectors.processFailedTools', { count: counts.failedTools }));
  const otherTools = Math.max(0, counts.toolCount - counts.filesRead - counts.commandsRun);
  if (parts.length === 0 && otherTools > 0) parts.push(i18n.t('sidebar:selectors.processOtherTools', { count: otherTools }));
  const dur = formatProcessDurationLabel(counts.durationMs);
  if (parts.length === 0) {
    return dur ? i18n.t('sidebar:selectors.processWorkedFor', { duration: dur }) : i18n.t('sidebar:selectors.processWorked');
  }
  return dur ? `${parts.join(' · ')} · ${dur}` : parts.join(' · ');
}

export function formatProcessSummaryLine(message: ChatMessageRecord): string | null {
  const meta = message.meta;
  const rawPs = meta?.processSummary;
  if (rawPs && typeof rawPs === 'object' && !Array.isArray(rawPs)) {
    const ps = rawPs as Record<string, unknown>;
    const durationMs = typeof ps.durationMs === 'number' && Number.isFinite(ps.durationMs) ? ps.durationMs : 0;
    const label = typeof ps.label === 'string' ? ps.label.trim() : '';
    if (label) {
      const dur = formatProcessDurationLabel(durationMs);
      return dur && !/\d+(?:\.\d+)?\s*(?:ms|s|m)\b/i.test(label) ? `${label} · ${dur}` : label;
    }
    return buildProcessSummaryFromCounts({
      filesRead: typeof ps.filesRead === 'number' ? ps.filesRead : 0,
      commandsRun: typeof ps.commandsRun === 'number' ? ps.commandsRun : 0,
      failedTools: typeof ps.failedTools === 'number' ? ps.failedTools : 0,
      toolCount: typeof ps.toolCount === 'number' ? ps.toolCount : 0,
      durationMs,
    });
  }
  const traj = extractHistoricalTrajectory(message);
  if (!traj) return meta?.trajectoryRef && typeof meta.trajectoryRef === 'object' ? i18n.t('sidebar:selectors.viewExecutionProcess') : null;
  let filesRead = 0;
  let commandsRun = 0;
  let failedTools = 0;
  for (const call of traj.toolCalls) {
    const key = (call.toolName || call.canonicalName || '').trim().toLowerCase();
    if (PROCESS_READ_TOOLS.has(key)) filesRead += 1;
    else if (PROCESS_CMD_TOOLS.has(key)) commandsRun += 1;
    if (call.status === 'failed') failedTools += 1;
  }
  return buildProcessSummaryFromCounts({
    filesRead, commandsRun, failedTools, toolCount: traj.toolCalls.length, durationMs: traj.durationMs ?? 0,
  });
}
