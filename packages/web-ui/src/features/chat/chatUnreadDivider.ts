/**
 * Purpose: Pure unread divider and jump-to-bottom pill state computation for chat message streams.
 * Context: Consumed by ScopeMessageStream.tsx to render "以下为 N 条未读消息" and "回到底部 (+N)" with 999+ capping.
 * Exports/Usage: Export UnreadDividerState, formatUnreadCountDisplay, computeUnreadDividerState.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true) and ../../types/index.ts.
 */
import { i18n } from '../../i18n/index.ts';
import type { ChatMessageRecord } from '../../types/index.ts';

export interface UnreadDividerState {
  readonly firstUnreadId: string | null;
  readonly unreadCount: number;
  readonly showJumpToBottom: boolean;
  readonly jumpLabel: string;
  readonly dividerLabel: string;
}

export const MAX_DISPLAYED_UNREAD_COUNT = 999;

const ZERO_UNREAD_STATE: UnreadDividerState = {
  firstUnreadId: null,
  unreadCount: 0,
  showJumpToBottom: false,
  jumpLabel: '',
  dividerLabel: '',
};

export function formatUnreadCountDisplay(count: number): string {
  if (!Number.isFinite(count) || count <= 0) return '0';
  const normalized = Math.floor(count);
  return normalized > MAX_DISPLAYED_UNREAD_COUNT ? `${MAX_DISPLAYED_UNREAD_COUNT}+` : String(normalized);
}

function resolveUnreadMessages(
  messages: readonly Pick<ChatMessageRecord, 'id' | 'streamSeq'>[],
  lastReadMessageIdOrSeq: string | number | null | undefined,
): readonly Pick<ChatMessageRecord, 'id' | 'streamSeq'>[] {
  if (messages.length === 0 || lastReadMessageIdOrSeq === null || lastReadMessageIdOrSeq === undefined) {
    return [];
  }
  if (typeof lastReadMessageIdOrSeq === 'number') {
    if (!Number.isFinite(lastReadMessageIdOrSeq) || lastReadMessageIdOrSeq <= 0) return [];
    return messages.filter((msg) => msg.streamSeq > lastReadMessageIdOrSeq);
  }
  const targetId = lastReadMessageIdOrSeq.trim();
  if (!targetId) return [];
  const readIdx = messages.findIndex((msg) => msg.id === targetId);
  if (readIdx < 0) return [];
  return messages.slice(readIdx + 1);
}

export function computeUnreadDividerState(
  messages: readonly Pick<ChatMessageRecord, 'id' | 'streamSeq'>[],
  lastReadMessageIdOrSeq: string | number | null | undefined,
  isAtBottom: boolean,
): UnreadDividerState {
  const unread = resolveUnreadMessages(messages, lastReadMessageIdOrSeq);
  const unreadCount = unread.length;
  if (unreadCount === 0) return ZERO_UNREAD_STATE;

  const firstUnreadId = unread[0]?.id ?? null;
  const displayCount = formatUnreadCountDisplay(unreadCount);
  return {
    firstUnreadId,
    unreadCount,
    showJumpToBottom: !isAtBottom,
    jumpLabel: i18n.t('chat:unread.jumpLabel', { count: displayCount }),
    dividerLabel: i18n.t('chat:unread.dividerLabel', { count: displayCount }),
  };
}
