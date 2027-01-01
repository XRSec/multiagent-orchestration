/**
 * Purpose: Virtualized scoped message stream for both root conversations and isolated ThreadDrawer topics.
 * Context: Merges persisted messages, unread NEW divider, flattened active partner trajectories, handoff clusters, and inline permissions.
 * Exports/Usage: Import ScopeMessageStream and ScopeMessageStreamProps from './ScopeMessageStream.tsx'.
 * Prerequisites: React 19, ../../store/daemonStore.ts, ./useChatVirtualizer.ts, ./ChatVirtualRowView.tsx, ./useStreamPaginationScroll.ts.
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode, type RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import { ArrowDown } from 'lucide-react';
import { showToast } from '../../components/ui/index.ts';
import { i18n } from '../../i18n/index.ts';
import { daemonStore, useDaemonStore } from '../../store/daemonStore.ts';
import { usePendingClientMsgIds } from '../../store/pendingOutboundStore.ts';
import {
  clearPendingMessageTarget, clearPendingProcessTarget, getPendingDeepLinkTarget,
  subscribeDeepLinkTarget, type ParsedWorkbenchDeepLink,
} from '../../utils/deepLinks.ts';
import {
  HARNESS_IDS, toScopeKey, type ActivePartnerTurn, type ChatMessageRecord, type HarnessId,
  type PermissionTicketRecord, type RegisteredPartnerRecord, type TaskHandoffRecord,
} from '../../types/index.ts';
import { getPartnerDisplayName, isDedicatedPartnerChat } from '../sidebar/sidebarSelectors.ts';
import { ChatVirtualRowView } from './ChatVirtualRowView.tsx';
import { ChatSearchBar } from './ChatSearchBar.tsx';
import { buildChatVirtualRows, findVirtualRowIndexByMessageId, type ChatVirtualRow } from './chatVirtualRows.ts';
import { getExpandedLiveTurnIdsSnapshot, subscribeLiveTurnProcess } from './liveTurnProcessStore.ts';
import { SelectionQuoteToolbar } from './SelectionQuoteToolbar.tsx';
import { extractTrajectoryRef } from './SettledExecutionSummary.tsx';
import {
  areReplyCountsEqual, computeThreadReplyCounts, filterScopeActiveTurns, findConversationById,
  findFallbackPermissions, shouldExposeInspectProcess,
} from './scopeStreamModel.ts';
import { buildMergedTimeline, filterQueuedDmMessages } from './timelineMerge.ts';
import { assignManagedRunsToOwners } from './managedSubagentOwnership.ts';
import { computeUnreadDividerState } from './chatUnreadDivider.ts';
import { isSuppressedPartnerMessage } from './trajectoryModel.ts';
import { useChatVirtualizer } from './useChatVirtualizer.ts';
import { useStreamPaginationScroll } from './useStreamPaginationScroll.ts';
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

function useConversationThreadReplyCounts(conversationId: string, normalizedThreadId: string | null): Readonly<Record<string, number>> {
  const cacheRef = useRef<Readonly<Record<string, number>>>(EMPTY_REPLY_COUNTS);
  const lastThreadsRef = useRef<unknown>(undefined);
  const lastMsgsRef = useRef<unknown>(undefined);
  const getSnapshot = (): Readonly<Record<string, number>> => {
    if (normalizedThreadId !== null) return EMPTY_REPLY_COUNTS;
    const st = daemonStore.getState();
    const threads = st.threadsByConv[conversationId];
    if (!threads || threads.length === 0) {
      lastThreadsRef.current = threads;
      cacheRef.current = EMPTY_REPLY_COUNTS;
      return EMPTY_REPLY_COUNTS;
    }
    if (threads === lastThreadsRef.current && st.messagesByScope === lastMsgsRef.current) return cacheRef.current;
    lastThreadsRef.current = threads;
    lastMsgsRef.current = st.messagesByScope;
    const next = computeThreadReplyCounts(conversationId, threads, st.messagesByScope);
    if (Object.keys(next).length === 0) { cacheRef.current = EMPTY_REPLY_COUNTS; return EMPTY_REPLY_COUNTS; }
    if (areReplyCountsEqual(cacheRef.current, next)) return cacheRef.current;
    cacheRef.current = next;
    return next;
  };
  return useSyncExternalStore(daemonStore.subscribe, getSnapshot, getSnapshot);
}

interface ScopeStreamViewModel {
  scopeKey: string;
  isDedicatedPartner: boolean;
  isGroupChat: boolean;
  isArchived: boolean;
  hasMoreOlder: boolean;
  loadingOlder: boolean;
  partners: readonly RegisteredPartnerRecord[];
  partnerNames: Record<string, string>;
  partnerMetaById: Readonly<Record<string, { readonly avatar?: string | null; readonly avatarColor?: RegisteredPartnerRecord['avatarColor'] }>>;
  visibleMessages: ChatMessageRecord[];
  activeTurns: ActivePartnerTurn[];
  scopePermissions: PermissionTicketRecord[];
  scopeHandoffs: TaskHandoffRecord[];
  virtualRows: ChatVirtualRow[];
  unreadDividerLabel: string;
  unreadJumpLabel: string;
  showUnreadJumpPill: boolean;
}

function useScopeConversationFlags(conversationId: string) {
  const isDedicatedPartner = useDaemonStore((s) => Boolean(findConversationById(s.conversations, conversationId) && isDedicatedPartnerChat(findConversationById(s.conversations, conversationId)!)));
  const isArchived = useDaemonStore((s) => Boolean(findConversationById(s.conversations, conversationId)?.archivedAt));
  const isGroupChat = useDaemonStore((s) => shouldExposeInspectProcess(findConversationById(s.conversations, conversationId)));
  return { isDedicatedPartner, isArchived, isGroupChat };
}

function useScopeStoreSlices(conversationId: string, scopeKey: string) {
  const messages = useDaemonStore((s) => s.messagesByScope[scopeKey] ?? EMPTY_MESSAGES);
  const queuedItems = useDaemonStore((s) => s.queuedItemsByScope[scopeKey]);
  const groupWakes = useDaemonStore((s) => s.groupWakesByScope[scopeKey]);
  const activeTurnsMap = useDaemonStore((s) => s.activeTurnsByScope[scopeKey] ?? EMPTY_TURNS);
  const hasMoreOlder = useDaemonStore((s) => s.hasMoreOlderByScope[scopeKey] ?? false);
  const loadingOlder = useDaemonStore((s) => s.loadingOlderByScope[scopeKey] ?? false);
  const threads = useDaemonStore((s) => s.threadsByConv[conversationId]);
  const partners = useDaemonStore((s) => s.partners);
  const permissions = useDaemonStore((s) => s.permissionsByConv[conversationId]);
  const handoffs = useDaemonStore((s) => s.handoffsByConv[conversationId]);
  const managedRuns = useDaemonStore((s) => s.managedHarnessesByConv[conversationId]);
  const lastReadSeq = useDaemonStore((s) => s.lastReadSeqByConv[conversationId] ?? 0);
  return { messages, queuedItems, groupWakes, activeTurnsMap, hasMoreOlder, loadingOlder, threads, partners, permissions, handoffs, managedRuns, lastReadSeq };
}

function usePartnerLookupMaps(partners: readonly RegisteredPartnerRecord[]) {
  const partnerNames = useMemo(
    () => Object.fromEntries(partners.map((p) => [p.partnerId, getPartnerDisplayName(p.partnerId, partners)])),
    [partners],
  );
  const partnerMetaById = useMemo(
    () => Object.fromEntries(partners.map((p) => [p.partnerId, { avatar: p.avatar, avatarColor: p.avatarColor }])),
    [partners],
  );
  return { partnerNames, partnerMetaById };
}

function useScopeStreamModel(conversationId: string, normalizedThreadId: string | null, hasExtraFooter: boolean): ScopeStreamViewModel {
  const scopeKey = toScopeKey(conversationId, normalizedThreadId);
  const flags = useScopeConversationFlags(conversationId);
  const slices = useScopeStoreSlices(conversationId, scopeKey);
  const pendingClientMsgIds = usePendingClientMsgIds(scopeKey);
  const expandedLiveTurnIds = useSyncExternalStore(subscribeLiveTurnProcess, getExpandedLiveTurnIdsSnapshot, getExpandedLiveTurnIdsSnapshot);
  const threadReplyCounts = useConversationThreadReplyCounts(conversationId, normalizedThreadId);
  const { partnerNames, partnerMetaById } = usePartnerLookupMaps(slices.partners);
  const threadByRootId = useMemo(() => new Map((slices.threads ?? []).map((t) => [t.threadRootId, t])), [slices.threads]);
  const visibleMessages = useMemo(
    () => filterQueuedDmMessages(slices.messages.filter((m) => !isSuppressedPartnerMessage(m)), slices.queuedItems, flags.isGroupChat, slices.groupWakes, pendingClientMsgIds),
    [slices.messages, slices.queuedItems, flags.isGroupChat, slices.groupWakes, pendingClientMsgIds],
  );
  const activeTurns = useMemo(() => filterScopeActiveTurns(slices.activeTurnsMap), [slices.activeTurnsMap]);
  const scopeManagedRuns = useMemo(() => (slices.managedRuns ?? []).filter((r) => (r.parentThreadId ?? null) === normalizedThreadId), [slices.managedRuns, normalizedThreadId]);
  const managedOwnership = useMemo(() => assignManagedRunsToOwners(scopeManagedRuns, visibleMessages, activeTurns), [scopeManagedRuns, visibleMessages, activeTurns]);
  const timelineEntries = useMemo(() => buildMergedTimeline(visibleMessages, activeTurns), [visibleMessages, activeTurns]);
  const scopePermissions = useMemo(() => (slices.permissions ?? []).filter((t) => t.status === 'pending' && (t.threadId ?? null) === normalizedThreadId), [slices.permissions, normalizedThreadId]);
  const scopeHandoffs = useMemo(() => (slices.handoffs ?? []).filter((h) => (h.threadId ?? null) === normalizedThreadId), [slices.handoffs, normalizedThreadId]);
  const fallbackPermissions = useMemo(() => findFallbackPermissions(scopePermissions, activeTurns), [scopePermissions, activeTurns]);
  const hasReadAnchor = normalizedThreadId === null && slices.lastReadSeq > 0 && visibleMessages.some((m) => m.streamSeq <= slices.lastReadSeq);
  const unreadInfo = useMemo(() => computeUnreadDividerState(visibleMessages, hasReadAnchor ? slices.lastReadSeq : 0, false), [visibleMessages, hasReadAnchor, slices.lastReadSeq]);
  const hasContent = [visibleMessages.length, activeTurns.length, scopeHandoffs.length, fallbackPermissions.length].some((n) => n > 0);
  const virtualRows = useMemo(
    () => buildChatVirtualRows({
      conversationId, normalizedThreadId, hasContent, timelineEntries, threadByRootId, threadReplyCounts,
      unreadDividerMsgId: unreadInfo.firstUnreadId, hasHandoffs: scopeHandoffs.length > 0, fallbackPermissions, hasExtraFooter, expandedLiveTurnIds,
      managedRunsByMessageId: managedOwnership.byMessageId, managedRunsByTurnId: managedOwnership.byTurnId,
    }),
    [conversationId, normalizedThreadId, hasContent, timelineEntries, threadByRootId, threadReplyCounts, unreadInfo.firstUnreadId, scopeHandoffs.length, fallbackPermissions, hasExtraFooter, expandedLiveTurnIds, managedOwnership],
  );
  return {
    scopeKey, ...flags, hasMoreOlder: slices.hasMoreOlder, loadingOlder: slices.loadingOlder, partners: slices.partners,
    partnerNames, partnerMetaById, visibleMessages, activeTurns, scopePermissions, scopeHandoffs, virtualRows,
    unreadDividerLabel: unreadInfo.dividerLabel, unreadJumpLabel: unreadInfo.jumpLabel, showUnreadJumpPill: unreadInfo.showJumpToBottom,
  };
}

function StreamHistoryBanner({ loadingOlder, hasMoreOlder, hasMessages, onLoadOlder }: {
  loadingOlder: boolean; hasMoreOlder: boolean; hasMessages: boolean; onLoadOlder: () => void;
}) {
  const { t } = useTranslation('chat');
  if (!hasMessages && !loadingOlder) return null;
  if (loadingOlder) return <div className="mbot-chat-stream__history-banner">{t('timeline.loadingOlder')}</div>;
  if (hasMoreOlder) {
    return (
      <div className="mbot-chat-stream__history-banner">
        <button type="button" className="mbot-chat-stream__history-btn" onClick={onLoadOlder}>{t('timeline.loadOlderBtn')}</button>
      </div>
    );
  }
  return <div className="mbot-chat-stream__history-banner">{t('timeline.allHistoryLoaded')}</div>;
}

function resolveMatchingDeepLinkMsgId(target: ParsedWorkbenchDeepLink | null, conversationId: string, normalizedThreadId: string | null, visibleMessages: readonly ChatMessageRecord[]): string | null {
  if (!target || !target.msgId || target.convId !== conversationId || (target.threadId ?? null) !== normalizedThreadId) return null;
  return visibleMessages.some((m) => m.id === target.msgId) ? target.msgId : null;
}

function resolveMatchingDeepLinkProcessMsg(target: ParsedWorkbenchDeepLink | null, conversationId: string, normalizedThreadId: string | null, visibleMessages: readonly ChatMessageRecord[]): ChatMessageRecord | null {
  if (!target || !target.process || target.convId !== conversationId || (target.threadId ?? null) !== normalizedThreadId) return null;
  return visibleMessages.find((m) => m.id === target.process) ?? null;
}

function usePendingDeepLinkTargets(conversationId: string, normalizedThreadId: string | null, visibleMessages: readonly ChatMessageRecord[]) {
  const pendingTarget = useSyncExternalStore(subscribeDeepLinkTarget, getPendingDeepLinkTarget, getPendingDeepLinkTarget);
  return {
    pendingMatchId: resolveMatchingDeepLinkMsgId(pendingTarget, conversationId, normalizedThreadId, visibleMessages),
    pendingProcessMsg: resolveMatchingDeepLinkProcessMsg(pendingTarget, conversationId, normalizedThreadId, visibleMessages),
  };
}

const MAX_DEEP_LINK_SCROLL_FRAMES = 4;

function scrollToDeepLinkMessage(container: HTMLDivElement | null, msgId: string): boolean {
  if (!container || container.clientHeight <= 0) return false;
  const escaped = typeof CSS !== 'undefined' && typeof CSS.escape === 'function' ? CSS.escape(msgId) : msgId;
  const targetEl = container.querySelector<HTMLElement>(`[data-message-id="${escaped}"]`);
  if (!targetEl) return false;
  if (typeof targetEl.scrollIntoView === 'function') targetEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
  return true;
}

const isVisibleStreamEl = (el: HTMLDivElement | null): el is HTMLDivElement => Boolean(el && el.clientHeight > 0);
const scheduleStreamRaf = (cb: () => void): number | null =>
  typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function' ? window.requestAnimationFrame(cb) : null;
const cancelStreamRaf = (id: number | null): void => {
  if (id !== null && typeof window !== 'undefined' && typeof window.cancelAnimationFrame === 'function') window.cancelAnimationFrame(id);
};

export function useDeepLinkMessageHighlight(params: {
  pendingMatchId: string | null; virtualRows: readonly ChatVirtualRow[]; scrollRef: RefObject<HTMLDivElement | null>;
  scrollToIndex: (index: number, align?: 'start' | 'center' | 'end') => void; pauseStickToBottom: () => void;
}): string | null {
  const { pendingMatchId, virtualRows, scrollRef, scrollToIndex, pauseStickToBottom } = params;
  const [highlightedMsgId, setHighlightedMsgId] = useState<string | null>(null);
  const focusTargetRow = useCallback((msgId: string): void => {
    pauseStickToBottom();
    const rowIdx = findVirtualRowIndexByMessageId(virtualRows, msgId);
    if (rowIdx >= 0) scrollToIndex(rowIdx, 'center');
    setHighlightedMsgId(msgId);
  }, [pauseStickToBottom, scrollToIndex, virtualRows]);

  useEffect(() => {
    if (!pendingMatchId) return undefined;
    let cancelled = false, rafId: number | null = null, attempt = 0;
    const scheduleNext = (cb: () => void): boolean => {
      if (attempt >= MAX_DEEP_LINK_SCROLL_FRAMES) return false;
      attempt += 1; rafId = scheduleStreamRaf(cb); return rafId !== null;
    };
    const runLocateStep = (): void => {
      if (cancelled) return;
      const container = scrollRef.current;
      if (!isVisibleStreamEl(container)) { scheduleNext(runLocateStep); return; }
      focusTargetRow(pendingMatchId);
      if (scrollToDeepLinkMessage(container, pendingMatchId) || !scheduleNext(runLocateStep)) clearPendingMessageTarget(pendingMatchId);
    };
    if (isVisibleStreamEl(scrollRef.current)) focusTargetRow(pendingMatchId);
    rafId = scheduleStreamRaf(runLocateStep);
    if (rafId === null) runLocateStep();
    return () => { cancelled = true; cancelStreamRaf(rafId); };
  }, [pendingMatchId, focusTargetRow, scrollRef]);

  useEffect(() => {
    if (!highlightedMsgId) return;
    const timer = window.setTimeout(() => setHighlightedMsgId((prev) => (prev === highlightedMsgId ? null : prev)), 2200);
    return () => window.clearTimeout(timer);
  }, [highlightedMsgId]);
  return highlightedMsgId;
}

function normalizeTrajectoryHarness(raw: unknown): HarnessId | undefined {
  if (typeof raw !== 'string') return undefined;
  return (HARNESS_IDS as readonly string[]).includes(raw) ? (raw as HarnessId) : undefined;
}

function useProcessInspectionHandler(conversationId: string, normalizedThreadId: string | null, pendingProcessMsg: ChatMessageRecord | null) {
  const handleInspectProcess = useCallback((message: ChatMessageRecord): void => {
    if (message.senderKind !== 'partner' || !message.senderId) return;
    const ref = extractTrajectoryRef(message.meta);
    const harness = normalizeTrajectoryHarness(ref?.harness);
    void daemonStore.openSourceSession(conversationId, {
      partnerId: message.senderId,
      ...(ref?.externalSessionId ? { externalSessionId: ref.externalSessionId } : {}),
      ...(harness ? { harness } : {}),
      messageId: message.id,
      threadId: normalizedThreadId,
    }).catch((err: unknown) => {
      const detail = err instanceof Error ? err.message : String(err);
      showToast({ kind: 'error', title: i18n.t('chat:timeline.openSourceFailed'), detail });
    });
  }, [conversationId, normalizedThreadId]);

  useEffect(() => {
    if (!pendingProcessMsg) return;
    handleInspectProcess(pendingProcessMsg);
    clearPendingProcessTarget(pendingProcessMsg.id);
  }, [pendingProcessMsg, handleInspectProcess]);

  return handleInspectProcess;
}

function VirtualRowsViewport(props: {
  vm: ScopeStreamViewModel; conversationId: string; normalizedThreadId: string | null; compact: boolean; emptyText: string;
  highlightedMsgId: string | null; range: { startIndex: number; endIndex: number; paddingTop: number; paddingBottom: number };
  measureRowRef: (node: HTMLDivElement | null) => void; onInspectProcess?: (message: ChatMessageRecord) => void; renderExtraFooter?: (conversationId: string) => ReactNode;
}) {
  const { t } = useTranslation('chat');
  const { vm, conversationId, normalizedThreadId, compact, emptyText, highlightedMsgId, range, measureRowRef, onInspectProcess, renderExtraFooter } = props;
  const visibleSlice = range.endIndex >= range.startIndex ? vm.virtualRows.slice(range.startIndex, range.endIndex + 1) : [];
  return (
    <div className="mbot-chat-stream__virtual-list" style={{ paddingTop: range.paddingTop, paddingBottom: range.paddingBottom }} data-virtual-total-rows={vm.virtualRows.length}>
      {visibleSlice.map((row, offset) => (
        <div key={row.key} ref={measureRowRef} data-virtual-index={range.startIndex + offset} className={getVirtualRowClassName(row)}>
          {row.kind === 'unread_divider' ? (
            <div className="mbot-unread-divider" role="separator" aria-label={vm.unreadDividerLabel || t('unread.dividerAria')} data-testid="chat-unread-divider">
              <span className="mbot-unread-divider__line" />
              <span className="mbot-unread-divider__pill">{vm.unreadDividerLabel || 'NEW'}</span>
              <span className="mbot-unread-divider__line" />
            </div>
          ) : (
            <ChatVirtualRowView
              row={row} conversationId={conversationId} normalizedThreadId={normalizedThreadId} compact={compact}
              emptyText={emptyText} isDedicatedPartner={vm.isDedicatedPartner} highlightedMsgId={highlightedMsgId}
              partnerNames={vm.partnerNames} partnerMetaById={vm.partnerMetaById}
              scopePermissions={vm.scopePermissions} scopeHandoffs={vm.scopeHandoffs}
              onInspectProcess={onInspectProcess} renderExtraFooter={renderExtraFooter}
            />
          )}
        </div>
      ))}
    </div>
  );
}

function getVirtualRowClassName(row: ChatVirtualRow): string {
  if ((row.kind === 'active_turn_segment' || row.kind === 'active_turn_process_bar') && !row.isFirstInTurn) return 'mbot-virtual-row mbot-virtual-row--intra-turn';
  if (row.kind === 'active_turn_footer') return 'mbot-virtual-row mbot-virtual-row--turn-footer';
  return 'mbot-virtual-row';
}

function ScrollToBottomButton({ visible, compact, jumpLabel, onClick }: {
  visible: boolean; compact: boolean; jumpLabel?: string; onClick: () => void;
}) {
  const { t } = useTranslation('chat');
  if (!visible) return null;
  const activeJumpLabel = jumpLabel?.trim() || '';
  const ariaLabel = activeJumpLabel || t('unread.scrollToBottom');
  return (
    <button
      type="button"
      className={`mbot-chat-scroll-bottom-btn ${compact ? 'mbot-chat-scroll-bottom-btn--compact' : ''}`}
      aria-label={ariaLabel}
      title={ariaLabel}
      data-testid="chat-scroll-to-bottom-btn"
      data-unread-jump={activeJumpLabel ? 'true' : undefined}
      style={activeJumpLabel ? { width: 'auto', padding: '0 12px', gap: '6px', fontSize: '12px', fontWeight: 500, whiteSpace: 'nowrap' } : undefined}
      onClick={onClick}
    >
      <ArrowDown size={compact ? 14 : 16} aria-hidden="true" />
      {activeJumpLabel ? <span data-testid="chat-unread-jump-label">{activeJumpLabel}</span> : null}
    </button>
  );
}

function useScopeStreamWiring(conversationId: string, normalizedThreadId: string | null, hasExtraFooter: boolean, suppressSearchScroll: boolean) {
  const vm = useScopeStreamModel(conversationId, normalizedThreadId, hasExtraFooter);
  const firstMessageId = vm.visibleMessages[0]?.id ?? null;
  const { pendingMatchId, pendingProcessMsg } = usePendingDeepLinkTargets(conversationId, normalizedThreadId, vm.visibleMessages);
  const handleInspectProcess = useProcessInspectionHandler(conversationId, normalizedThreadId, pendingProcessMsg);
  const pagination = useStreamPaginationScroll({
    scopeKey: vm.scopeKey, conversationId, normalizedThreadId, hasMoreOlder: vm.hasMoreOlder, loadingOlder: vm.loadingOlder,
    firstMessageId, suppressAutoScroll: pendingMatchId !== null || suppressSearchScroll, deps: [vm.virtualRows.length, vm.scopeKey],
  });
  const virtualizer = useChatVirtualizer({
    scopeKey: vm.scopeKey, rows: vm.virtualRows, scrollRef: pagination.scrollRef, gapPx: 0, overscan: 6,
    isStickToBottom: pagination.isStickToBottom, compensateScrollTop: pagination.compensateScrollTop, scrollToOffset: pagination.scrollToOffset,
  });
  const firstRowKey = vm.virtualRows[0]?.key ?? '';
  const lastRowKey = vm.virtualRows[vm.virtualRows.length - 1]?.key ?? '';
  useLayoutEffect(pagination.syncAfterVirtualRange, [
    pagination.syncAfterVirtualRange, vm.scopeKey, vm.virtualRows.length, firstRowKey, lastRowKey,
    vm.loadingOlder, virtualizer.range.startIndex, virtualizer.range.endIndex, virtualizer.range.paddingTop,
  ]);
  const highlightedMsgId = useDeepLinkMessageHighlight({ pendingMatchId, virtualRows: vm.virtualRows, scrollRef: pagination.scrollRef, scrollToIndex: virtualizer.scrollToIndex, pauseStickToBottom: pagination.pauseStickToBottom });
  return { vm, pagination, virtualizer, handleInspectProcess, highlightedMsgId };
}

export function ScopeMessageStream(props: ScopeMessageStreamProps) {
  const { t } = useTranslation('chat');
  const { conversationId, threadId = null, compact = false, renderExtraFooter } = props;
  const normalizedThreadId = threadId ?? null;
  const [searchHighlightMsgId, setSearchHighlightMsgId] = useState<string | null>(null);
  const { vm, pagination, virtualizer, handleInspectProcess, highlightedMsgId } = useScopeStreamWiring(
    conversationId, normalizedThreadId, Boolean(renderExtraFooter), searchHighlightMsgId !== null,
  );
  const activeHighlightedMsgId = searchHighlightMsgId ?? highlightedMsgId;
  const emptyText = normalizedThreadId === null ? t('timeline.emptyRoot') : t('timeline.emptyThread');
  const handleScrollToBottom = useCallback(() => { pagination.scrollToBottom(); virtualizer.handleVirtualScroll(); }, [pagination.scrollToBottom, virtualizer.handleVirtualScroll]);

  return (
    <div className="mbot-chat-stream-wrap" data-chat-find-scope={vm.scopeKey}>
      <ChatSearchBar
        conversationId={conversationId} threadId={normalizedThreadId} scopeKey={vm.scopeKey} compact={compact}
        messages={vm.visibleMessages} virtualRows={vm.virtualRows}
        scrollRef={pagination.scrollRef} virtualRangeKey={`${virtualizer.range.startIndex}:${virtualizer.range.endIndex}`}
        hasMoreOlder={vm.hasMoreOlder} loadingOlder={vm.loadingOlder} onLoadOlder={pagination.triggerLoadOlder}
        scrollToIndex={virtualizer.scrollToIndex} pauseStickToBottom={pagination.pauseStickToBottom}
        onActiveMatchChange={setSearchHighlightMsgId}
      />
      <div
        ref={pagination.scrollRef} tabIndex={-1}
        onScroll={() => { pagination.handleScroll(); virtualizer.handleVirtualScroll(); }}
        onWheel={pagination.handleUserScrollIntent} onTouchStart={pagination.handleUserScrollIntent}
        onPointerDown={pagination.handleUserScrollIntent} onKeyDown={pagination.handleUserKeyDown}
        className={`mbot-chat-stream ${compact ? 'mbot-chat-stream--compact' : ''}`}
      >
        <div ref={pagination.contentRef} className="mbot-chat-stream__col">
          <StreamHistoryBanner loadingOlder={vm.loadingOlder} hasMoreOlder={vm.hasMoreOlder} hasMessages={vm.visibleMessages.length > 0} onLoadOlder={pagination.triggerLoadOlder} />
          <VirtualRowsViewport
            vm={vm} conversationId={conversationId} normalizedThreadId={normalizedThreadId} compact={compact} emptyText={emptyText}
            highlightedMsgId={activeHighlightedMsgId} range={virtualizer.range} measureRowRef={virtualizer.measureRowRef}
            onInspectProcess={vm.isGroupChat ? handleInspectProcess : undefined} renderExtraFooter={renderExtraFooter}
          />
        </div>
        <SelectionQuoteToolbar conversationId={conversationId} threadId={normalizedThreadId} containerRef={pagination.scrollRef} disabled={vm.isArchived} />
      </div>
      <ScrollToBottomButton visible={pagination.showScrollToBottom} compact={compact} jumpLabel={vm.showUnreadJumpPill ? vm.unreadJumpLabel : ''} onClick={handleScrollToBottom} />
    </div>
  );
}
