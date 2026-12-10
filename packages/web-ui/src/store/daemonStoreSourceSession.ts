/**
 * Purpose: Store action slice for Track T87 native source-session opening and navigation.
 * Context: Keeps daemonStore.ts <= 500 lines while upserting the opened 1:1 conversation, setting deep-link highlight, and switching into native chat view.
 * Exports/Usage: Export SourceSessionStoreActions and buildSourceSessionActions for daemonStorePhase7.ts.
 * Prerequisites: ../api/sourceSessionClient.ts, ../types/index.ts, ../utils/deepLinks.ts, ./daemonSse.ts.
 */
import {
  openSourceSession as requestOpenSourceSession,
  type OpenSourceSessionInput,
  type OpenSourceSessionResult,
} from '../api/sourceSessionClient.ts';
import type { ConversationRecord } from '../types/index.ts';
import { setPendingDeepLinkTarget } from '../utils/deepLinks.ts';
import type { StoreRuntime } from './daemonSse.ts';

export interface SourceSessionStoreActions {
  openSourceSession(
    groupId: string,
    input: OpenSourceSessionInput,
    fetchFn?: typeof globalThis.fetch,
  ): Promise<OpenSourceSessionResult>;
}

function upsertConversationPreservingOrder(
  conversations: readonly ConversationRecord[],
  nextConv: ConversationRecord,
): ConversationRecord[] {
  const idx = conversations.findIndex((c) => c.id === nextConv.id);
  if (idx === -1) return [...conversations, nextConv];
  const copy = [...conversations];
  copy[idx] = nextConv;
  return copy;
}

export function buildSourceSessionActions(rt: StoreRuntime): SourceSessionStoreActions {
  return {
    async openSourceSession(groupId, input, fetchFn) {
      const baseUrl = rt.getState().daemonBaseUrl || rt.getClient().baseUrl;
      const result = await requestOpenSourceSession(baseUrl, groupId, input, fetchFn);
      if (result.targetMessageId) {
        setPendingDeepLinkTarget({
          convId: result.conversation.id,
          msgId: result.targetMessageId,
          threadId: null,
          subagentToolCallId: null,
          managedRunId: null,
          isCompanion: false,
        });
      }
      rt.setState((prev) => ({
        ...prev,
        conversations: upsertConversationPreservingOrder(prev.conversations, result.conversation),
        activeNav: 'chat',
        openSubagentPanes: [],
        activeConversationId: result.conversation.id,
        activeThreadId: null,
      }));
      await rt.loadConversationScope(result.conversation.id);
      return result;
    },
  };
}
