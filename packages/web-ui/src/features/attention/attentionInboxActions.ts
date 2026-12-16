/**
 * Purpose: Store-bound navigation and quick-jump actions for Global Attention Inbox.
 * Context: Separates daemonStore imperative calls from pure attentionInboxModel selectors to prevent circular imports.
 * Exports/Usage: Export navigateToAttentionItem and focusNextAttentionItem.
 * Prerequisites: ../../store/daemonStore.ts, ./attentionInboxModel.ts.
 */
import { daemonStore } from '../../store/daemonStore.ts';
import type { WorkbenchNavTab } from '../../types/index.ts';
import {
  collectAttentionItems,
  pickNextAttentionItem,
  type AttentionItem,
  type AttentionSourceState,
} from './attentionInboxModel.ts';

export interface AttentionNavigationDeps {
  getState?: () => AttentionSourceState & { activeNav: WorkbenchNavTab };
  setActiveNav?: (tab: WorkbenchNavTab) => void;
  selectConversation?: (conversationId: string) => Promise<void>;
  openThread?: (conversationId: string, threadId: string) => Promise<void>;
  markConversationRead?: (conversationId: string) => void;
}

export async function navigateToAttentionItem(
  item: Pick<AttentionItem, 'conversationId' | 'threadId'>,
  deps?: AttentionNavigationDeps,
): Promise<void> {
  const state = deps?.getState ? deps.getState() : daemonStore.getState();
  const setActiveNav = deps?.setActiveNav ?? ((tab) => daemonStore.setActiveNav(tab));
  const selectConversation = deps?.selectConversation ?? ((id) => daemonStore.selectConversation(id));
  const openThread = deps?.openThread ?? ((cid, tid) => daemonStore.openThread(cid, tid));
  const markConversationRead = deps?.markConversationRead ?? ((id) => daemonStore.markConversationRead(id));

  if (state.activeNav !== 'chat') {
    setActiveNav('chat');
  }
  await selectConversation(item.conversationId);
  if (item.threadId) {
    await openThread(item.conversationId, item.threadId);
  }
  markConversationRead(item.conversationId);
}

export async function focusNextAttentionItem(
  deps?: AttentionNavigationDeps,
): Promise<AttentionItem | null> {
  const state = deps?.getState ? deps.getState() : daemonStore.getState();
  const items = collectAttentionItems(state);
  const next = pickNextAttentionItem(items, state.activeConversationId);
  if (!next) return null;
  await navigateToAttentionItem(next, deps);
  return next;
}
