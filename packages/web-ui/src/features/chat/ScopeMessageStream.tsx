/**
 * Purpose: Reusable scoped message stream for both root conversations and isolated ThreadDrawer topics.
 * Context: Merges persisted messages, unread NEW divider, active partner micro-trajectories, handoff clusters, and inline permissions.
 * Exports/Usage: Import ScopeMessageStream and ScopeMessageStreamProps from './ScopeMessageStream.tsx'.
 * Prerequisites: React 19, ../../store/daemonStore.ts, ./MessageBubble.tsx, ./TrajectoryTree.tsx, ./InlinePermissionBar.tsx.
 */
import { Fragment, memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode, type RefObject } from 'react';
import { daemonStore, useDaemonStore } from '../../store/daemonStore.ts';
import { usePendingClientMsgIds } from '../../store/pendingOutboundStore.ts';
import {
  clearPendingMessageTarget,
  clearPendingProcessTarget,
  getPendingDeepLinkTarget,
  subscribeDeepLinkTarget,
  type ParsedWorkbenchDeepLink,
} from '../../utils/deepLinks.ts';
import {
  isTrueMultiMemberGroupChat,
  toScopeKey,
  type ActivePartnerTurn,
  type ChatMessageRecord,
  type PermissionTicketRecord,
  type RegisteredPartnerRecord,
  type TaskHandoffRecord,
  type TopicThreadRecord,
} from '../../types/index.ts';
import { getPartnerDisplayName, isDedicatedPartnerChat } from '../sidebar/sidebarSelectors.ts';
import { InlinePermissionBar } from './InlinePermissionBar.tsx';
import { MessageBubble } from './MessageBubble.tsx';
import { SelectionQuoteToolbar } from './SelectionQuoteToolbar.tsx';
import { HandoffSubagentCluster, PartnerTurnTrajectory } from './TrajectoryTree.tsx';
import { buildMergedTimeline, filterQueuedDmMessages, type MergedTimelineEntry } from './timelineMerge.ts';
import { computeUnreadDividerMessageId, isSuppressedPartnerMessage } from './trajectoryModel.ts';
import './chat.css';
import './interleavedSegments.css';

export interface ScopeMessageStreamProps {
  conversationId: string;
  threadId?: string | null;
  compact?: boolean;
  renderExtraFooter?: (conversationId: string) => ReactNode;
}

const EMPTY_MESSAGES: ChatMessageRecord[] = [];
const EMPTY_TURNS: Record<string, ActivePartnerTurn> = {};
const EMPTY_REPLY_COUNTS: Readonly<Record<string, number>> = {};

function findFallbackPermissions(
  tickets: readonly PermissionTicketRecord[],
  activeTurns: readonly ActivePartnerTurn[],
): PermissionTicketRecord[] {
  const partnerIds = new Set(activeTurns.map((t) => t.partnerId));
  const sessionIds = new Set(activeTurns.map((t) => t.daemonSessionId));
  return tickets.filter(
    (t) => t.status === 'pending' && !partnerIds.has(t.partnerId) && !sessionIds.has(t.daemonSessionId),
  );
}

function resolveSenderLabelFromMap(msg: ChatMessageRecord, partnerNames: Readonly<Record<string, string>>): string {
  if (msg.senderKind === 'user') return msg.senderId && msg.senderId !== 'user' ? msg.senderId : '你';
  if (msg.senderKind === 'system') return '系统';
  return partnerNames[msg.senderId] ?? msg.senderId;
}

function computeThreadReplyCounts(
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

function areReplyCountsEqual(a: Readonly<Record<string, number>>, b: Readonly<Record<string, number>>): boolean {
  const keysA = Object.keys(a);
  if (keysA.length !== Object.keys(b).length) return false;
  for (const key of keysA) {
    if (a[key] !== b[key]) return false;
  }
  return true;
}

function useConversationThreadReplyCounts(
  conversationId: string,
  normalizedThreadId: string | null,
): Readonly<Record<string, number>> {
  const cacheRef = useRef<Readonly<Record<string, number>>>(EMPTY_REPLY_COUNTS);
  const getSnapshot = (): Readonly<Record<string, number>> => {
    if (normalizedThreadId !== null) return EMPTY_REPLY_COUNTS;
    const st = daemonStore.getState();
    const next = computeThreadReplyCounts(conversationId, st.threadsByConv[conversationId], st.messagesByScope);
    if (Object.keys(next).length === 0) {
      cacheRef.current = EMPTY_REPLY_COUNTS;
      return EMPTY_REPLY_COUNTS;
    }
    if (areReplyCountsEqual(cacheRef.current, next)) return cacheRef.current;
    cacheRef.current = next;
    return next;
  };
  return useSyncExternalStore(daemonStore.subscribe, getSnapshot, getSnapshot);
}

function syncPaginationScrollPosition(
  el: HTMLDivElement | null,
  anchorRef: { current: { prevScrollHeight: number; prevScrollTop: number } | null },
  stickToBottom: boolean,
  loadingOlder: boolean,
): void {
  if (!el) return;
  const anchor = anchorRef.current;
  if (anchor) {
    el.scrollTop = Math.max(0, el.scrollHeight - anchor.prevScrollHeight + anchor.prevScrollTop);
    if (!loadingOlder) anchorRef.current = null;
    return;
  }
  if (stickToBottom) el.scrollTop = el.scrollHeight;
}

function useStreamPaginationScroll(input: {
  scopeKey: string;
  conversationId: string;
  normalizedThreadId: string | null;
  hasMoreOlder: boolean;
  loadingOlder: boolean;
  firstMessageId: string | null;
  suppressAutoScroll: boolean;
  deps: readonly unknown[];
}) {
  const { scopeKey, conversationId, normalizedThreadId, hasMoreOlder, loadingOlder, firstMessageId, suppressAutoScroll, deps } = input;
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const stickToBottomRef = useRef(true);
  const scrollAnchorRef = useRef<{ prevScrollHeight: number; prevScrollTop: number } | null>(null);

  useEffect(() => {
    stickToBottomRef.current = true;
    scrollAnchorRef.current = null;
  }, [scopeKey]);

  const pauseStickToBottom = useCallback(() => {
    stickToBottomRef.current = false;
  }, []);

  const triggerLoadOlder = () => {
    const el = scrollRef.current;
    if (!el || !hasMoreOlder || loadingOlder) return;
    scrollAnchorRef.current = { prevScrollHeight: el.scrollHeight, prevScrollTop: el.scrollTop };
    void daemonStore.loadOlderMessages(conversationId, normalizedThreadId);
  };

  useLayoutEffect(() => {
    const el = scrollRef.current;
    syncPaginationScrollPosition(el, scrollAnchorRef, stickToBottomRef.current && !suppressAutoScroll, loadingOlder);
  }, [...deps, firstMessageId, loadingOlder, suppressAutoScroll]);

  const handleScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    stickToBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 72;
    if (el.scrollTop <= 80 && hasMoreOlder && !loadingOlder) triggerLoadOlder();
  };

  return { scrollRef, handleScroll, triggerLoadOlder, pauseStickToBottom };
}

interface ScopeStreamViewModel {
  scopeKey: string;
  isDedicatedPartner: boolean;
  isArchived: boolean;
  hasMoreOlder: boolean;
  loadingOlder: boolean;
  partners: readonly RegisteredPartnerRecord[];
  partnerNames: Record<string, string>;
  threadByRootId: Map<string, TopicThreadRecord>;
  threadReplyCounts: Readonly<Record<string, number>>;
  visibleMessages: ChatMessageRecord[];
  activeTurns: ActivePartnerTurn[];
  timelineEntries: MergedTimelineEntry[];
  scopePermissions: PermissionTicketRecord[];
  scopeHandoffs: TaskHandoffRecord[];
  fallbackPermissions: PermissionTicketRecord[];
  unreadDividerMsgId: string | null;
}

function useScopeStreamModel(conversationId: string, normalizedThreadId: string | null): ScopeStreamViewModel {
  const scopeKey = toScopeKey(conversationId, normalizedThreadId);
  const conversation = useDaemonStore((s) => s.conversations.find((c) => c.id === conversationId) ?? null);
  const messages = useDaemonStore((s) => s.messagesByScope[scopeKey] ?? EMPTY_MESSAGES);
  const queuedItems = useDaemonStore((s) => s.queuedItemsByScope[scopeKey]);
  const groupWakes = useDaemonStore((s) => s.groupWakesByScope[scopeKey]);
  const pendingClientMsgIds = usePendingClientMsgIds(scopeKey);
  const activeTurnsMap = useDaemonStore((s) => s.activeTurnsByScope[scopeKey] ?? EMPTY_TURNS);
  const hasMoreOlder = useDaemonStore((s) => s.hasMoreOlderByScope[scopeKey] ?? false);
  const loadingOlder = useDaemonStore((s) => s.loadingOlderByScope[scopeKey] ?? false);
  const threads = useDaemonStore((s) => s.threadsByConv[conversationId]);
  const partners = useDaemonStore((s) => s.partners);
  const permissions = useDaemonStore((s) => s.permissionsByConv[conversationId]);
  const handoffs = useDaemonStore((s) => s.handoffsByConv[conversationId]);
  const lastReadSeq = useDaemonStore((s) => s.lastReadSeqByConv[conversationId] ?? 0);
  const threadReplyCounts = useConversationThreadReplyCounts(conversationId, normalizedThreadId);
  const isDedicatedPartner = Boolean(conversation && isDedicatedPartnerChat(conversation));
  const isArchived = Boolean(conversation?.archivedAt);
  const isGroupChat = isTrueMultiMemberGroupChat(conversation);

  const partnerNames = useMemo(() => Object.fromEntries(partners.map((p) => [p.partnerId, getPartnerDisplayName(p.partnerId, partners)])), [partners]);
  const threadByRootId = useMemo(() => new Map((threads ?? []).map((t) => [t.threadRootId, t])), [threads]);
  const visibleMessages = useMemo(
    () => filterQueuedDmMessages(messages.filter((m) => !isSuppressedPartnerMessage(m)), queuedItems, isGroupChat, groupWakes, pendingClientMsgIds),
    [messages, queuedItems, isGroupChat, groupWakes, pendingClientMsgIds],
  );
  const activeTurns = useMemo(() => Object.values(activeTurnsMap).sort((a, b) => a.startedAt.localeCompare(b.startedAt)), [activeTurnsMap]);
  const timelineEntries = useMemo(() => buildMergedTimeline(visibleMessages, activeTurns), [visibleMessages, activeTurns]);
  const scopePermissions = useMemo(() => (permissions ?? []).filter((t) => t.status === 'pending' && (t.threadId ?? null) === normalizedThreadId), [permissions, normalizedThreadId]);
  const scopeHandoffs = useMemo(() => (handoffs ?? []).filter((h) => (h.threadId ?? null) === normalizedThreadId), [handoffs, normalizedThreadId]);
  const fallbackPermissions = useMemo(() => findFallbackPermissions(scopePermissions, activeTurns), [scopePermissions, activeTurns]);
  const unreadDividerMsgId = computeUnreadDividerMessageId(visibleMessages, lastReadSeq, normalizedThreadId);

  return {
    scopeKey, isDedicatedPartner, isArchived, hasMoreOlder, loadingOlder, partners, partnerNames, threadByRootId, threadReplyCounts,
    visibleMessages, activeTurns, timelineEntries, scopePermissions, scopeHandoffs, fallbackPermissions, unreadDividerMsgId,
  };
}

function StreamHistoryBanner({
  loadingOlder,
  hasMoreOlder,
  hasMessages,
  onLoadOlder,
}: {
  loadingOlder: boolean;
  hasMoreOlder: boolean;
  hasMessages: boolean;
  onLoadOlder: () => void;
}) {
  if (!hasMessages && !loadingOlder) return null;
  if (loadingOlder) {
    return <div className="mbot-chat-stream__history-banner">加载更早消息...</div>;
  }
  if (hasMoreOlder) {
    return (
      <div className="mbot-chat-stream__history-banner">
        <button type="button" className="mbot-chat-stream__history-btn" onClick={onLoadOlder}>
          加载更早消息
        </button>
      </div>
    );
  }
  return <div className="mbot-chat-stream__history-banner">已加载全部历史</div>;
}

function UnreadMessageDivider() {
  return (
    <div className="mbot-unread-divider" role="separator" aria-label="未读消息分割线">
      <span className="mbot-unread-divider__line" />
      <span className="mbot-unread-divider__pill">NEW</span>
      <span className="mbot-unread-divider__line" />
    </div>
  );
}

const StreamMessageItem = memo(function StreamMessageItem({
  msg, conversationId, normalizedThreadId, compact, isDedicatedPartner,
  highlighted, isMidTurnSteer, onInspectProcess, showUnreadDivider, senderLabel, linkedThread, replyCount,
}: {
  msg: ChatMessageRecord;
  conversationId: string;
  normalizedThreadId: string | null;
  compact: boolean;
  isDedicatedPartner: boolean;
  highlighted: boolean;
  isMidTurnSteer: boolean;
  onInspectProcess: (message: ChatMessageRecord) => void;
  showUnreadDivider: boolean;
  senderLabel: string;
  linkedThread?: TopicThreadRecord;
  replyCount: number;
}) {
  return (
    <Fragment>
      {showUnreadDivider ? <UnreadMessageDivider /> : null}
      <MessageBubble
        message={msg} conversationId={conversationId} threadId={normalizedThreadId}
        senderLabel={senderLabel} linkedThread={linkedThread}
        linkedThreadReplyCount={replyCount} compact={compact}
        isDedicatedPartnerChat={isDedicatedPartner} highlighted={highlighted}
        isMidTurnSteer={isMidTurnSteer} onInspectProcess={onInspectProcess}
      />
    </Fragment>
  );
});

function ScopeStreamEntries({
  vm, conversationId, normalizedThreadId, compact, highlightedMsgId, hasContent, emptyText, onInspectProcess, renderExtraFooter,
}: {
  vm: ScopeStreamViewModel;
  conversationId: string;
  normalizedThreadId: string | null;
  compact: boolean;
  highlightedMsgId: string | null;
  hasContent: boolean;
  emptyText: string;
  onInspectProcess: (message: ChatMessageRecord) => void;
  renderExtraFooter?: (conversationId: string) => ReactNode;
}) {
  return (
    <>
      {!hasContent ? <div className="mbot-chat-stream__empty">{emptyText}</div> : null}
      {vm.timelineEntries.map((entry) => {
        if (entry.kind === 'message') {
          const linkedThread = normalizedThreadId === null ? vm.threadByRootId.get(entry.message.id) : undefined;
          const replyCount = linkedThread ? (vm.threadReplyCounts[linkedThread.id] ?? 0) : 0;
          return (
            <StreamMessageItem
              key={entry.key} msg={entry.message} conversationId={conversationId} normalizedThreadId={normalizedThreadId}
              compact={compact} isDedicatedPartner={vm.isDedicatedPartner} highlighted={highlightedMsgId === entry.message.id}
              isMidTurnSteer={entry.isMidTurnSteer} onInspectProcess={onInspectProcess}
              showUnreadDivider={vm.unreadDividerMsgId === entry.message.id}
              senderLabel={resolveSenderLabelFromMap(entry.message, vm.partnerNames)}
              linkedThread={linkedThread} replyCount={replyCount}
            />
          );
        }
        return (
          <PartnerTurnTrajectory
            key={entry.key} turn={entry.turn} conversationId={conversationId}
            threadId={normalizedThreadId} partnerName={vm.partnerNames[entry.turn.partnerId] ?? entry.turn.partnerId}
            tickets={vm.scopePermissions} compact={compact}
            segmentsOverride={entry.fallbackUnsegmented ? undefined : entry.segments}
            isContinuation={!entry.isFirstSlice} isFinalSlice={entry.isLastSlice}
            hasLaterToolsAfterSlice={entry.hasLaterToolsInTurn}
          />
        );
      })}
      {vm.scopeHandoffs.length > 0 ? <HandoffSubagentCluster handoffs={vm.scopeHandoffs} partnerNames={vm.partnerNames} /> : null}
      {vm.fallbackPermissions.map((ticket) => (
        <InlinePermissionBar key={ticket.requestId} ticket={ticket} partnerName={vm.partnerNames[ticket.partnerId] ?? ticket.partnerId} />
      ))}
      {renderExtraFooter ? renderExtraFooter(conversationId) : null}
    </>
  );
}

function resolveMatchingDeepLinkMsgId(
  target: ParsedWorkbenchDeepLink | null,
  conversationId: string,
  normalizedThreadId: string | null,
  visibleMessages: readonly ChatMessageRecord[],
): string | null {
  if (!target || !target.msgId) return null;
  if (target.convId !== conversationId || (target.threadId ?? null) !== normalizedThreadId) return null;
  return visibleMessages.some((m) => m.id === target.msgId) ? target.msgId : null;
}

function resolveMatchingDeepLinkProcessMsg(
  target: ParsedWorkbenchDeepLink | null,
  conversationId: string,
  normalizedThreadId: string | null,
  visibleMessages: readonly ChatMessageRecord[],
): ChatMessageRecord | null {
  if (!target || !target.process) return null;
  if (target.convId !== conversationId || (target.threadId ?? null) !== normalizedThreadId) return null;
  return visibleMessages.find((m) => m.id === target.process) ?? null;
}

function usePendingDeepLinkTargets(
  conversationId: string,
  normalizedThreadId: string | null,
  visibleMessages: readonly ChatMessageRecord[],
): { pendingMatchId: string | null; pendingProcessMsg: ChatMessageRecord | null } {
  const pendingTarget = useSyncExternalStore(subscribeDeepLinkTarget, getPendingDeepLinkTarget, getPendingDeepLinkTarget);
  return {
    pendingMatchId: resolveMatchingDeepLinkMsgId(pendingTarget, conversationId, normalizedThreadId, visibleMessages),
    pendingProcessMsg: resolveMatchingDeepLinkProcessMsg(pendingTarget, conversationId, normalizedThreadId, visibleMessages),
  };
}

function scrollToDeepLinkMessage(container: HTMLDivElement | null, msgId: string): void {
  if (!container) return;
  const escaped = typeof CSS !== 'undefined' && typeof CSS.escape === 'function' ? CSS.escape(msgId) : msgId;
  const targetEl = container.querySelector<HTMLElement>(`[data-message-id="${escaped}"]`);
  if (targetEl && typeof targetEl.scrollIntoView === 'function') {
    targetEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }
}

function useDeepLinkMessageHighlight(params: {
  pendingMatchId: string | null;
  scrollRef: RefObject<HTMLDivElement | null>;
  pauseStickToBottom: () => void;
}): string | null {
  const { pendingMatchId, scrollRef, pauseStickToBottom } = params;
  const [highlightedMsgId, setHighlightedMsgId] = useState<string | null>(null);

  useEffect(() => {
    if (!pendingMatchId) return;
    pauseStickToBottom();
    scrollToDeepLinkMessage(scrollRef.current, pendingMatchId);
    setHighlightedMsgId(pendingMatchId);
    clearPendingMessageTarget(pendingMatchId);
  }, [pendingMatchId, pauseStickToBottom, scrollRef]);

  useEffect(() => {
    if (!highlightedMsgId) return;
    const timer = window.setTimeout(() => setHighlightedMsgId((prev) => (prev === highlightedMsgId ? null : prev)), 2200);
    return () => window.clearTimeout(timer);
  }, [highlightedMsgId]);

  return highlightedMsgId;
}

function computeStreamHasContent(vm: ScopeStreamViewModel): boolean {
  return (
    vm.visibleMessages.length > 0 ||
    vm.activeTurns.length > 0 ||
    vm.scopeHandoffs.length > 0 ||
    vm.fallbackPermissions.length > 0
  );
}

function useProcessInspectionHandler(
  conversationId: string,
  normalizedThreadId: string | null,
  pendingProcessMsg: ChatMessageRecord | null,
) {
  const handleInspectProcess = useCallback((message: ChatMessageRecord): void => {
    const partners = daemonStore.getState().partners;
    const senderLabel = message.senderKind === 'user'
      ? (message.senderId && message.senderId !== 'user' ? message.senderId : '你')
      : message.senderKind === 'system'
        ? '系统'
        : getPartnerDisplayName(message.senderId, partners);
    daemonStore.openSubagentPane({
      paneId: `process:${message.id}`, kind: 'process', depth: 1,
      conversationId, threadId: normalizedThreadId,
      messageId: message.id, processMessageId: message.id,
      rootToolCallId: `process:${message.id}`, pathToolCallIds: [`process:${message.id}`],
      roleLabel: `${senderLabel} · 执行过程`,
    });
  }, [conversationId, normalizedThreadId]);

  useEffect(() => {
    if (!pendingProcessMsg) return;
    handleInspectProcess(pendingProcessMsg);
    clearPendingProcessTarget(pendingProcessMsg.id);
  }, [pendingProcessMsg, handleInspectProcess]);

  return handleInspectProcess;
}

export function ScopeMessageStream(props: ScopeMessageStreamProps) {
  const { conversationId, threadId = null, compact = false, renderExtraFooter } = props;
  const normalizedThreadId = threadId ?? null;
  const vm = useScopeStreamModel(conversationId, normalizedThreadId);
  const firstMessageId = vm.visibleMessages[0]?.id ?? null;
  const { pendingMatchId, pendingProcessMsg } = usePendingDeepLinkTargets(conversationId, normalizedThreadId, vm.visibleMessages);
  const handleInspectProcess = useProcessInspectionHandler(conversationId, normalizedThreadId, pendingProcessMsg);
  const { scrollRef, handleScroll, triggerLoadOlder, pauseStickToBottom } = useStreamPaginationScroll({
    scopeKey: vm.scopeKey, conversationId, normalizedThreadId,
    hasMoreOlder: vm.hasMoreOlder, loadingOlder: vm.loadingOlder, firstMessageId,
    suppressAutoScroll: pendingMatchId !== null,
    deps: [vm.visibleMessages.length, vm.activeTurns, vm.fallbackPermissions.length, vm.scopeKey],
  });
  const highlightedMsgId = useDeepLinkMessageHighlight({ pendingMatchId, scrollRef, pauseStickToBottom });
  const hasContent = computeStreamHasContent(vm);
  const emptyText = normalizedThreadId === null ? '暂无消息，在下方输入内容开始协作。' : '暂无话题回复，发送第一条回复开启讨论。';

  return (
    <div ref={scrollRef} onScroll={handleScroll} className={`mbot-chat-stream ${compact ? 'mbot-chat-stream--compact' : ''}`}>
      <div className="mbot-chat-stream__col">
        <StreamHistoryBanner
          loadingOlder={vm.loadingOlder} hasMoreOlder={vm.hasMoreOlder}
          hasMessages={vm.visibleMessages.length > 0} onLoadOlder={triggerLoadOlder}
        />
        <ScopeStreamEntries
          vm={vm} conversationId={conversationId} normalizedThreadId={normalizedThreadId}
          compact={compact} highlightedMsgId={highlightedMsgId} hasContent={hasContent} emptyText={emptyText}
          onInspectProcess={handleInspectProcess} renderExtraFooter={renderExtraFooter}
        />
      </div>
      <SelectionQuoteToolbar conversationId={conversationId} threadId={normalizedThreadId} containerRef={scrollRef} disabled={vm.isArchived} />
    </div>
  );
}
