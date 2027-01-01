/**
 * Purpose: Pure, DOM-free 3-way conversation origin classification (user / ai / automation), row tag badges, and AutomationTasksSection persistence.
 * Context: Powers Track T182 Lane C so automated tasks route to 「自动化任务」 while AI (API/MCP) and User chats stay cleanly separated.
 * Exports/Usage: Export origin predicates, partitionAutomationConversations, badge descriptors, attention summary, and collapse storage helpers.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true), ../../types/index.ts, ./sidebarSelectors.ts, ./sidebarSubagentTree.ts.
 */
import { i18n } from '../../i18n/index.ts';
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
import { getConversationAttention } from './sidebarSelectors.ts';
import { collectConversationSubagentTree, hasRunningSubagentNode } from './sidebarSubagentTree.ts';

export const SIDEBAR_AUTOMATION_COLLAPSED_STORAGE_KEY = 'mbot.sidebarAutomationCollapsed.v1';

export type ConversationOriginKind = 'user' | 'ai' | 'automation';

export interface AutomationConversationsPartition {
  readonly primary: ConversationRecord[];
  readonly automation: ConversationRecord[];
}

export interface ConversationRowTagBadge {
  readonly kind: 'automation' | 'ephemeral';
  readonly label: string;
  readonly title: string;
}

export interface AutomationAttentionInput {
  readonly activeConversationId: string | null;
  readonly activeTurnsByScope: Readonly<Record<ScopeKey, Readonly<Record<string, ActivePartnerTurn>>>>;
  readonly managedHarnessesByConv?: Readonly<Record<string, readonly ManagedHarnessRunRecord[]>>;
  readonly permissionsByConv: Readonly<Record<string, readonly PermissionTicketRecord[]>>;
  readonly messagesByScope: Readonly<Record<ScopeKey, readonly ChatMessageRecord[]>>;
  readonly lastReadSeqByConv: Readonly<Record<string, number>>;
  readonly resolvedStatuses?: ReadonlyMap<string, ResolvedSubagentStatusEntry>;
}

export interface AutomationAttentionSummary {
  readonly runningCount: number;
  readonly awaitingCount: number;
  readonly unreadCount: number;
}

export function isAutomationConversation(conv: ConversationRecord): boolean {
  const origin = conv.meta?.origin;
  if (origin === 'routine' || origin === 'system' || Boolean(conv.meta?.routineId)) {
    return true;
  }
  const title = conv.title.trim();
  return title.startsWith('[定时]') || title.startsWith('[Routine]'); // i18n-ignore
}

export function isAiConversation(conv: ConversationRecord): boolean {
  if (isAutomationConversation(conv)) return false;
  const origin = conv.meta?.origin;
  return origin === 'api' || origin === 'mcp';
}

export function isEphemeralConversation(conv: ConversationRecord): boolean {
  return conv.meta?.ephemeral === true;
}

export function classifyConversationOrigin(conv: ConversationRecord): ConversationOriginKind {
  if (isAutomationConversation(conv)) return 'automation';
  if (isAiConversation(conv)) return 'ai';
  return 'user';
}

export function partitionAutomationConversations(
  convs: readonly ConversationRecord[],
): AutomationConversationsPartition {
  const primary: ConversationRecord[] = [];
  const automation: ConversationRecord[] = [];
  for (const conv of convs) {
    if (isAutomationConversation(conv)) automation.push(conv);
    else primary.push(conv);
  }
  return { primary, automation };
}

export function getConversationRowTagBadges(conv: ConversationRecord): readonly ConversationRowTagBadge[] {
  const badges: ConversationRowTagBadge[] = [];
  if (isAutomationConversation(conv)) {
    badges.push({ kind: 'automation', label: i18n.t('sidebar:automation.badgeLabel'), title: i18n.t('sidebar:automation.badgeTitle') });
  }
  if (isEphemeralConversation(conv)) {
    badges.push({
      kind: 'ephemeral',
      label: i18n.t('sidebar:automation.ephemeralBadgeLabel'),
      title: i18n.t('sidebar:automation.ephemeralBadgeTitle'),
    });
  }
  return badges;
}

export function getConversationRowTagBadge(conv: ConversationRecord): ConversationRowTagBadge | null {
  return getConversationRowTagBadges(conv)[0] ?? null;
}

function hasRunningAutomationSubagents(conv: ConversationRecord, input: AutomationAttentionInput): boolean {
  const scopeKey = toScopeKey(conv.id, null);
  const nodes = collectConversationSubagentTree({
    conversationId: conv.id,
    activeTurns: input.activeTurnsByScope[scopeKey] as Record<string, ActivePartnerTurn> | undefined,
    messages: input.messagesByScope[scopeKey],
    managedRuns: input.managedHarnessesByConv?.[conv.id],
    conversation: conv,
    resolvedStatuses: input.resolvedStatuses,
  });
  return hasRunningSubagentNode(nodes);
}

export function summarizeAutomationAttention(
  convs: readonly ConversationRecord[],
  input: AutomationAttentionInput,
): AutomationAttentionSummary {
  let runningCount = 0;
  let awaitingCount = 0;
  let unreadCount = 0;
  for (const conv of convs) {
    const attention = getConversationAttention({
      conversationId: conv.id,
      activeConversationId: input.activeConversationId,
      activeTurnsByScope: input.activeTurnsByScope as Record<ScopeKey, Record<string, ActivePartnerTurn>>,
      permissionsByConv: input.permissionsByConv as Record<string, PermissionTicketRecord[]>,
      messagesByScope: input.messagesByScope as Record<ScopeKey, ChatMessageRecord[]>,
      lastReadSeqByConv: input.lastReadSeqByConv as Record<string, number>,
    });
    const hasSubagents = hasRunningAutomationSubagents(conv, input);
    if (attention.isThinking || hasSubagents) runningCount += 1;
    awaitingCount += attention.pendingPermissionCount;
    unreadCount += attention.unreadCount;
  }
  return { runningCount, awaitingCount, unreadCount };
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

export function readSidebarAutomationCollapsed(storage?: Pick<Storage, 'getItem'> | null): boolean {
  const target = storage === undefined ? resolveSafeStorage() : storage;
  if (!target) return true;
  try {
    const raw = target.getItem(SIDEBAR_AUTOMATION_COLLAPSED_STORAGE_KEY);
    if (raw === null) return true;
    return raw !== '0' && raw !== 'false';
  } catch {
    return true;
  }
}

export function writeSidebarAutomationCollapsed(
  collapsed: boolean,
  storage?: Pick<Storage, 'setItem'> | null,
): void {
  const target = storage === undefined ? resolveSafeStorage() : storage;
  if (!target) return;
  try {
    target.setItem(SIDEBAR_AUTOMATION_COLLAPSED_STORAGE_KEY, collapsed ? '1' : '0');
  } catch {
    // Ignore storage quota or private-mode errors gracefully.
  }
}
