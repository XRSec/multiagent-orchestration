/**
 * Purpose: Pure view-model helpers for ScopeMessageStream (active turn sorting, DM vs group inspect gating, unread counts).
 * Context: Keeps ScopeMessageStream.tsx <= 500 lines and enables deterministic Node unit tests.
 * Exports/Usage: Export filterScopeActiveTurns, shouldExposeInspectProcess, findFallbackPermissions, resolveSenderLabelFromMap, computeThreadReplyCounts, areReplyCountsEqual.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true, verbatimModuleSyntax: true), ../../types/index.ts, ./trajectoryModel.ts.
 */
import { i18n } from '../../i18n/index.ts';
import {
  isTrueMultiMemberGroupChat,
  toScopeKey,
  type ActivePartnerTurn,
  type ChatMessageRecord,
  type ConversationRecord,
  type PermissionTicketRecord,
  type TopicThreadRecord,
} from '../../types/index.ts';
import { isSuppressedPartnerMessage } from './trajectoryModel.ts';

export function filterScopeActiveTurns(
  activeTurnsMap: Readonly<Record<string, ActivePartnerTurn>>,
): ActivePartnerTurn[] {
  return Object.values(activeTurnsMap).sort((a, b) => a.startedAt.localeCompare(b.startedAt));
}

export function findConversationById(
  conversations: readonly ConversationRecord[],
  conversationId: string,
): ConversationRecord | undefined {
  for (let i = 0; i < conversations.length; i += 1) {
    if (conversations[i].id === conversationId) return conversations[i];
  }
  return undefined;
}

export function shouldExposeInspectProcess(
  conversation: ConversationRecord | null | undefined,
): boolean {
  return isTrueMultiMemberGroupChat(conversation);
}

export function findFallbackPermissions(
  tickets: readonly PermissionTicketRecord[],
  activeTurns: readonly ActivePartnerTurn[],
): PermissionTicketRecord[] {
  const partnerIds = new Set(activeTurns.map((t) => t.partnerId));
  const sessionIds = new Set(activeTurns.map((t) => t.daemonSessionId));
  return tickets.filter(
    (t) => t.status === 'pending' && !partnerIds.has(t.partnerId) && !sessionIds.has(t.daemonSessionId),
  );
}

export function resolveSenderLabelFromMap(
  msg: ChatMessageRecord,
  partnerNames: Readonly<Record<string, string>>,
): string {
  if (msg.senderKind === 'user') return msg.senderId && msg.senderId !== 'user' ? msg.senderId : i18n.t('chat:timeline.senderYou');
  if (msg.senderKind === 'system') return i18n.t('chat:timeline.senderSystem');
  return partnerNames[msg.senderId] ?? msg.senderId;
}

export function computeThreadReplyCounts(
  conversationId: string,
  threads: readonly TopicThreadRecord[] | undefined,
  messagesByScope: Record<string, ChatMessageRecord[]>,
): Record<string, number> {
  if (!threads || threads.length === 0) return {};
  const next: Record<string, number> = {};
  for (const thread of threads) {
    const msgs = messagesByScope[toScopeKey(conversationId, thread.id)];
    if (!msgs || msgs.length === 0) continue;
    let count = 0;
    for (const m of msgs) {
      if (!isSuppressedPartnerMessage(m)) count += 1;
    }
    if (count > 0) next[thread.id] = count;
  }
  return next;
}

export function areReplyCountsEqual(
  a: Readonly<Record<string, number>>,
  b: Readonly<Record<string, number>>,
): boolean {
  const keysA = Object.keys(a);
  if (keysA.length !== Object.keys(b).length) return false;
  for (const key of keysA) {
    if (a[key] !== b[key]) return false;
  }
  return true;
}
