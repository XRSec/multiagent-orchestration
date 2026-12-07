/**
 * Purpose: Store actions for Track T12 interactive queue management, dual-option rewind, and conversation fork.
 * Context: Keeps daemonStore.ts <= 500 lines while exposing frozen HistoryAndQueueStoreActions for ComposerQueuePanel and Lane 3.
 * Exports/Usage: Export HistoryAndQueueStoreActions, buildHistoryAndQueueActions, and loadConversationQueueNonFatal.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true, verbatimModuleSyntax: true), ../api/historyAndQueueClient.ts.
 */
import {
  cancelQueuedMessage,
  commitConversationRewind,
  forkConversationAtMessage,
  listConversationQueue,
  moveQueuedMessage,
  previewConversationRewind,
  promoteQueuedMessage,
  updateQueuedMessage,
} from '../api/historyAndQueueClient.ts';
import {
  toScopeKey,
  type CancelQueuedMessageResult,
  type ConversationQueueItem,
  type ConversationRecord,
  type ForkConversationInput,
  type MoveQueuedMessageInput,
  type MoveQueuedMessageResult,
  type PromoteQueuedMessageInput,
  type PromoteQueuedMessageResult,
  type RewindCommitInput,
  type RewindCommitResult,
  type RewindPreviewInput,
  type RewindPreviewResult,
  type UpdateQueuedMessageInput,
  type UpdateQueuedMessageResult,
} from '../types/index.ts';
import { mergeConversationMessages, sortConversationsDescending, type DaemonState } from './daemonState.ts';
import { applyCommitRewindResult, setConversationQueueItems } from './daemonStateHistory.ts';
import type { StoreRuntime } from './daemonSse.ts';

export interface HistoryAndQueueStoreActions {
  loadConversationQueue(conversationId: string, threadId?: string | null): Promise<ConversationQueueItem[]>;
  updateQueuedMessage(
    conversationId: string,
    messageId: string,
    input: UpdateQueuedMessageInput,
  ): Promise<UpdateQueuedMessageResult>;
  cancelQueuedMessage(
    conversationId: string,
    messageId: string,
    params: { recipientId: string; threadId?: string | null },
  ): Promise<CancelQueuedMessageResult>;
  promoteQueuedMessage(
    conversationId: string,
    messageId: string,
    input: PromoteQueuedMessageInput,
  ): Promise<PromoteQueuedMessageResult>;
  moveQueuedMessage(
    conversationId: string,
    messageId: string,
    input: MoveQueuedMessageInput,
  ): Promise<MoveQueuedMessageResult>;
  previewRewind(conversationId: string, input: RewindPreviewInput): Promise<RewindPreviewResult>;
  commitRewind(conversationId: string, input: RewindCommitInput): Promise<RewindCommitResult>;
  forkConversation(conversationId: string, input: ForkConversationInput): Promise<ConversationRecord>;
}

function resolveBaseUrl(rt: StoreRuntime): string {
  return rt.getState().daemonBaseUrl || rt.getClient().baseUrl || '';
}

export async function loadConversationQueueNonFatal(
  baseUrl: string,
  setState: (updater: (prev: DaemonState) => DaemonState) => void,
  conversationId: string,
  threadId: string | null = null,
  fetchFn?: typeof globalThis.fetch,
): Promise<void> {
  try {
    const res = await listConversationQueue(baseUrl, conversationId, threadId, fetchFn);
    if (!Array.isArray(res.items)) return;
    setState((prev) => setConversationQueueItems(prev, conversationId, threadId, res.items));
  } catch {
    // Non-fatal: older daemons or offline mocks may not expose /queue.
  }
}

async function reloadScopeAfterRewindNonFatal(
  rt: StoreRuntime,
  conversationId: string,
  threadId: string | null,
): Promise<void> {
  try {
    const client = rt.getClient();
    const query = { conversationId, threadId, latest: true, limit: 30 };
    const page = client.listMessagesPage
      ? await client.listMessagesPage(query)
      : { messages: await client.listMessages(query), hasMore: false, oldestRowId: null, newestRowId: null };
    if (!Array.isArray(page.messages) || page.messages.length === 0) return;
    const scopeKey = toScopeKey(conversationId, threadId);
    rt.setState((prev) => {
      const merged = mergeConversationMessages(prev.messagesByScope[scopeKey] ?? [], page.messages);
      return {
        ...prev,
        messagesByScope: { ...prev.messagesByScope, [scopeKey]: merged },
        oldestRowIdByScope: { ...prev.oldestRowIdByScope, [scopeKey]: merged[0]?.rowId ?? page.oldestRowId ?? null },
      };
    });
  } catch {
    // Non-fatal: state was already updated via applyCommitRewindResult and SSE messages_rewound.
  }
}

function buildQueueActions(
  rt: StoreRuntime,
  fetchFn?: typeof globalThis.fetch,
): Pick<
  HistoryAndQueueStoreActions,
  'loadConversationQueue' | 'updateQueuedMessage' | 'cancelQueuedMessage' | 'promoteQueuedMessage' | 'moveQueuedMessage'
> {
  return {
    async loadConversationQueue(conversationId, threadId = null) {
      const res = await listConversationQueue(resolveBaseUrl(rt), conversationId, threadId, fetchFn);
      const items = Array.isArray(res.items) ? res.items : [];
      rt.setState((prev) => setConversationQueueItems(prev, conversationId, threadId ?? null, items));
      return items;
    },
    async updateQueuedMessage(conversationId, messageId, input) {
      const res = await updateQueuedMessage(resolveBaseUrl(rt), conversationId, messageId, input, fetchFn);
      rt.setState((prev) => setConversationQueueItems(prev, conversationId, input.threadId ?? null, res.items));
      return res;
    },
    async cancelQueuedMessage(conversationId, messageId, params) {
      const res = await cancelQueuedMessage(resolveBaseUrl(rt), conversationId, messageId, params, fetchFn);
      rt.setState((prev) => setConversationQueueItems(prev, conversationId, params.threadId ?? null, res.items));
      return res;
    },
    async promoteQueuedMessage(conversationId, messageId, input) {
      const res = await promoteQueuedMessage(resolveBaseUrl(rt), conversationId, messageId, input, fetchFn);
      rt.setState((prev) => setConversationQueueItems(prev, conversationId, input.threadId ?? null, res.items));
      return res;
    },
    async moveQueuedMessage(conversationId, messageId, input) {
      const res = await moveQueuedMessage(resolveBaseUrl(rt), conversationId, messageId, input, fetchFn);
      rt.setState((prev) => setConversationQueueItems(prev, conversationId, input.threadId ?? null, res.items));
      return res;
    },
  };
}

function buildRewindAndForkActions(
  rt: StoreRuntime,
  fetchFn?: typeof globalThis.fetch,
): Pick<HistoryAndQueueStoreActions, 'previewRewind' | 'commitRewind' | 'forkConversation'> {
  return {
    previewRewind: (conversationId, input) =>
      previewConversationRewind(resolveBaseUrl(rt), conversationId, input, fetchFn),
    async commitRewind(conversationId, input) {
      const baseUrl = resolveBaseUrl(rt);
      const result = await commitConversationRewind(baseUrl, conversationId, input, fetchFn);
      const threadId = input.threadId ?? result.threadId ?? null;
      rt.setState((prev) => applyCommitRewindResult(prev, result, Boolean(input.includeTarget)));
      await reloadScopeAfterRewindNonFatal(rt, conversationId, threadId);
      void loadConversationQueueNonFatal(baseUrl, rt.setState, conversationId, threadId, fetchFn);
      return result;
    },
    async forkConversation(conversationId, input) {
      const res = await forkConversationAtMessage(resolveBaseUrl(rt), conversationId, input, fetchFn);
      const forked = res.conversation;
      rt.setState((prev) => ({
        ...prev,
        conversations: sortConversationsDescending([forked, ...prev.conversations.filter((c) => c.id !== forked.id)]),
        activeNav: 'chat',
        activeConversationId: forked.id,
        activeThreadId: null,
        openSubagentPanes: [],
      }));
      await rt.loadConversationScope(forked.id);
      return forked;
    },
  };
}

export function buildHistoryAndQueueActions(
  rt: StoreRuntime,
  fetchFn?: typeof globalThis.fetch,
): HistoryAndQueueStoreActions {
  return {
    ...buildQueueActions(rt, fetchFn),
    ...buildRewindAndForkActions(rt, fetchFn),
  };
}
