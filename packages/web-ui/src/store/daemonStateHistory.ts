/**
 * Purpose: Pure reducers for Track T12 queue/rewind SSE payloads and queue panel ordering/formatting helpers.
 * Context: Keeps daemonState.ts <= 500 lines and enables DOM-free unit testing under Node >= 22.18.
 * Exports/Usage: Export setConversationQueueItems, applyQueueUpdatedEnvelope, applyMessagesRewoundEnvelope, applyCommitRewindResult, and queue helpers.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true, verbatimModuleSyntax: true), ../types/index.ts.
 */
import { compareLocaleText, i18n } from '../i18n/index.ts';
import {
  toScopeKey,
  type ConversationQueueItem,
  type MessagesRewoundStreamPayload,
  type QueueUpdatedStreamPayload,
  type RegisteredPartnerRecord,
  type RewindCommitResult,
} from '../types/index.ts';
import type { DaemonState } from './daemonState.ts';
import { touchScopeLruOrder } from './scopeMemoryLru.ts';

export function sortQueueItems(items: readonly ConversationQueueItem[]): ConversationQueueItem[] {
  return [...items].sort((a, b) => {
    if (a.position !== b.position) return a.position - b.position;
    if (a.createdAt !== b.createdAt) return compareLocaleText(a.createdAt, b.createdAt);
    return compareLocaleText(a.messageId, b.messageId);
  });
}

export function setConversationQueueItems(
  state: DaemonState,
  conversationId: string,
  threadId: string | null,
  items: readonly ConversationQueueItem[],
): DaemonState {
  const scopeKey = toScopeKey(conversationId, threadId);
  const sorted = sortQueueItems(items);
  return {
    ...state,
    queuedItemsByScope: {
      ...state.queuedItemsByScope,
      [scopeKey]: sorted,
    },
  };
}

export function applyQueueUpdatedEnvelope(
  state: DaemonState,
  payload: QueueUpdatedStreamPayload,
): DaemonState {
  return setConversationQueueItems(state, payload.conversationId, payload.threadId ?? null, payload.items);
}

function applyRewindScopeRemoval(
  state: DaemonState,
  input: { conversationId: string; threadId: string | null; removedMessageIds: readonly string[] },
): DaemonState {
  const scopeKey = toScopeKey(input.conversationId, input.threadId);
  const removedSet = new Set(input.removedMessageIds);
  const existing = state.messagesByScope[scopeKey];
  const nextMessages = existing ? existing.filter((m) => !removedSet.has(m.id)) : undefined;
  const nextMessagesByScope = nextMessages
    ? { ...state.messagesByScope, [scopeKey]: nextMessages }
    : state.messagesByScope;
  const nextOldestRowIdByScope = nextMessages
    ? { ...state.oldestRowIdByScope, [scopeKey]: nextMessages[0]?.rowId ?? null }
    : state.oldestRowIdByScope;

  let nextTurns = state.activeTurnsByScope;
  if (scopeKey in nextTurns) {
    nextTurns = { ...nextTurns };
    delete nextTurns[scopeKey];
  }
  let nextDispatches = state.lastDispatchesByScope;
  if (scopeKey in nextDispatches) {
    nextDispatches = { ...nextDispatches };
    delete nextDispatches[scopeKey];
  }
  const currentReply = state.replyTargetByScope[scopeKey];
  const nextReplyTargetByScope =
    currentReply && removedSet.has(currentReply.messageId)
      ? { ...state.replyTargetByScope, [scopeKey]: null }
      : state.replyTargetByScope;

  return {
    ...state,
    messagesByScope: nextMessagesByScope,
    scopeLruOrder: nextMessages ? touchScopeLruOrder(state.scopeLruOrder, scopeKey) : state.scopeLruOrder,
    oldestRowIdByScope: nextOldestRowIdByScope,
    activeTurnsByScope: nextTurns,
    lastDispatchesByScope: nextDispatches,
    replyTargetByScope: nextReplyTargetByScope,
  };
}

export function applyMessagesRewoundEnvelope(
  state: DaemonState,
  payload: MessagesRewoundStreamPayload,
): DaemonState {
  return applyRewindScopeRemoval(state, {
    conversationId: payload.conversationId,
    threadId: payload.threadId ?? null,
    removedMessageIds: payload.removedMessageIds,
  });
}

export function applyCommitRewindResult(
  state: DaemonState,
  result: RewindCommitResult,
  refillDraft = true,
): DaemonState {
  const nextState = applyRewindScopeRemoval(state, {
    conversationId: result.conversationId,
    threadId: result.threadId ?? null,
    removedMessageIds: result.removedMessageIds,
  });
  const shouldRefillDraft = refillDraft && result.draftText.trim().length > 0;
  if (!shouldRefillDraft) return nextState;
  const scopeKey = toScopeKey(result.conversationId, result.threadId ?? null);
  return {
    ...nextState,
    draftsByScope: { ...nextState.draftsByScope, [scopeKey]: result.draftText },
  };
}

export function formatQueuePreviewText(text: string, maxLength = 140): string {
  const collapsed = text.replace(/\s+/g, ' ').trim();
  if (!collapsed) return i18n.t('workspace:store.emptyQueueMessage');
  if (collapsed.length <= maxLength) return collapsed;
  return `${collapsed.slice(0, Math.max(1, maxLength - 1)).trimEnd()}…`;
}

export function getQueueMoveBounds(
  items: readonly ConversationQueueItem[],
  messageId: string,
  recipientId: string,
): { canMoveUp: boolean; canMoveDown: boolean; recipientIndex: number; recipientCount: number } {
  const recipientItems = sortQueueItems(items.filter((item) => item.recipientId === recipientId));
  const idx = recipientItems.findIndex((item) => item.messageId === messageId);
  if (idx === -1) {
    return { canMoveUp: false, canMoveDown: false, recipientIndex: -1, recipientCount: recipientItems.length };
  }
  return {
    canMoveUp: idx > 0,
    canMoveDown: idx < recipientItems.length - 1,
    recipientIndex: idx,
    recipientCount: recipientItems.length,
  };
}

export function computeQueueMoveTargetIndex(
  items: readonly ConversationQueueItem[],
  messageId: string,
  recipientId: string,
  direction: 'up' | 'down',
): number | null {
  const bounds = getQueueMoveBounds(items, messageId, recipientId);
  if (bounds.recipientIndex === -1) return null;
  if (direction === 'up' && bounds.canMoveUp) return bounds.recipientIndex - 1;
  if (direction === 'down' && bounds.canMoveDown) return bounds.recipientIndex + 1;
  return null;
}

export function mergePulledQueueTextIntoDraft(currentDraft: string, queuedText: string): string {
  const trimmedQueued = queuedText.trim();
  if (!trimmedQueued) return currentDraft;
  if (!currentDraft.trim()) return queuedText;
  return `${currentDraft.trimEnd()}\n\n${queuedText}`;
}

export function resolveQueuePartnerLabel(
  recipientId: string,
  partners: readonly RegisteredPartnerRecord[],
): string {
  const matched = partners.find((p) => p.partnerId === recipientId);
  return matched?.name?.trim() || recipientId;
}
