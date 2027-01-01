/**
 * Purpose: React hook managing full-history scoped Cmd/Ctrl+F search, paginated historical jump, and stale-response isolation.
 * Context: Coordinates local visible matches, GET /api/conversations/:id/messages?q=... lookup, and ensureScopeRowLoaded pagination.
 * Exports/Usage: Export useChatScopeSearch and UseChatScopeSearchInput from './useChatScopeSearch.ts'.
 * Prerequisites: React 19, ../../api/scopedMessageSearchClient.ts, ../../store/daemonStoreHistorySearch.ts, ./chatSearchModel.ts, ./chatFindBus.ts.
 */
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type RefObject } from 'react';
import { searchScopedConversationMessages, type ScopedMessageSearchMatch } from '../../api/scopedMessageSearchClient.ts';
import { getDaemonStoreNavCapability, daemonStore, useDaemonStore } from '../../store/daemonStore.ts';
import { ensureScopeRowLoaded } from '../../store/daemonStoreHistorySearch.ts';
import { getVisibleConversationIds } from '../../store/splitPaneModel.ts';
import { useSplitPaneState } from '../../store/splitPaneStore.ts';
import { useServerProfilesStore } from '../../store/serverProfilesStore.ts';
import type { ChatMessageRecord } from '../../types/index.ts';
import { findVirtualRowIndexByMessageId, type ChatVirtualRow } from './chatVirtualRows.ts';
import {
  claimActiveChatFindScope,
  clearPendingChatFindRequest,
  getChatFindBusSnapshot,
  releaseActiveChatFindScope,
  resolveChatFindTargetScope,
  subscribeChatFindBus,
} from './chatFindBus.ts';
import {
  applyDomSearchHighlights,
  clearDomSearchHighlights,
  findConversationSearchMatches,
  isChatFindBlockedByOverlay,
  mergeScopedSearchMatches,
  shouldInterceptChatFindShortcut,
  stepSearchMatchIndex,
  type MergedChatSearchMatch,
} from './chatSearchModel.ts';

export interface UseChatScopeSearchInput {
  readonly conversationId: string;
  readonly threadId: string | null;
  readonly scopeKey: string;
  readonly messages: readonly ChatMessageRecord[];
  readonly virtualRows: readonly ChatVirtualRow[];
  readonly scrollRef: RefObject<HTMLDivElement | null>;
  readonly virtualRangeKey: string;
  readonly hasMoreOlder: boolean;
  readonly scrollToIndex: (index: number, align?: 'start' | 'center' | 'end') => void;
  readonly pauseStickToBottom: () => void;
  readonly onActiveMatchChange: (messageId: string | null) => void;
}

interface RemoteMatchesState {
  readonly contextKey: string;
  readonly query: string;
  readonly matches: readonly ScopedMessageSearchMatch[];
}

const EMPTY_REMOTE_MATCHES: readonly ScopedMessageSearchMatch[] = [];
const SEARCH_DEBOUNCE_MS = 90;

function scrollElementToActiveMatch(container: HTMLDivElement | null, msgId: string, activeRanges: readonly Range[]): void {
  if (!container) return;
  const escaped = typeof CSS !== 'undefined' && typeof CSS.escape === 'function' ? CSS.escape(msgId) : msgId;
  const target = container.querySelector<HTMLElement>(`[data-message-id="${escaped}"]`);
  if (target && typeof target.scrollIntoView === 'function') target.scrollIntoView({ behavior: 'auto', block: 'center' });
  const firstRange = activeRanges[0];
  if (!firstRange || typeof firstRange.getBoundingClientRect !== 'function') return;
  const rect = firstRange.getBoundingClientRect();
  const box = container.getBoundingClientRect();
  if (rect.height > 0 && box.height > 0 && (rect.top < box.top + 48 || rect.bottom > box.bottom - 16)) {
    const span = firstRange.startContainer.parentElement;
    if (span && typeof span.scrollIntoView === 'function') span.scrollIntoView({ behavior: 'auto', block: 'center' });
  }
}

function useResetOnContextChange(contextKey: string, scopeKey: string, resetState: () => void): void {
  const prevRef = useRef(contextKey);
  useEffect(() => {
    if (prevRef.current === contextKey) return;
    prevRef.current = contextKey;
    resetState();
    clearDomSearchHighlights();
    releaseActiveChatFindScope(scopeKey);
  }, [contextKey, scopeKey, resetState]);
}

function useFindBusSubscription(scopeKey: string, open: boolean, openAndFocus: () => void, closeBar: () => void): string | null {
  const activeConversationId = useDaemonStore((s) => s.activeConversationId);
  const activeThreadId = useDaemonStore((s) => s.activeThreadId);
  const splitState = useSplitPaneState();
  const busSnap = useSyncExternalStore(subscribeChatFindBus, getChatFindBusSnapshot, getChatFindBusSnapshot);
  const lastSeqRef = useRef(busSnap.openRequestSeq);

  useEffect(() => {
    if (busSnap.openRequestSeq <= lastSeqRef.current) return;
    lastSeqRef.current = busSnap.openRequestSeq;
    const doc = typeof document !== 'undefined' ? document : null;
    const visibleIds = getVisibleConversationIds(splitState);
    const target = busSnap.requestedScopeKey ?? resolveChatFindTargetScope(null, activeConversationId, activeThreadId, doc, visibleIds);
    if (target !== scopeKey) return;
    clearPendingChatFindRequest(busSnap.openRequestSeq);
    openAndFocus();
  }, [busSnap.openRequestSeq, busSnap.requestedScopeKey, activeConversationId, activeThreadId, splitState, scopeKey, openAndFocus]);

  useEffect(() => {
    if (open && busSnap.activeScopeKey !== null && busSnap.activeScopeKey !== scopeKey) closeBar();
  }, [open, busSnap.activeScopeKey, scopeKey, closeBar]);

  return busSnap.activeScopeKey;
}

function useFindShortcutListener(params: {
  scopeKey: string; activeScopeKey: string | null; open: boolean;
  openAndFocus: () => void; closeBar: () => void; inputRef: RefObject<HTMLInputElement | null>;
}): void {
  const { scopeKey, activeScopeKey, open, openAndFocus, closeBar, inputRef } = params;
  const activeNav = useDaemonStore((s) => s.activeNav);
  const activeConversationId = useDaemonStore((s) => s.activeConversationId);
  const activeThreadId = useDaemonStore((s) => s.activeThreadId);
  const splitState = useSplitPaneState();

  useEffect(() => {
    const onKeyDown = (event: globalThis.KeyboardEvent): void => {
      const doc = typeof document !== 'undefined' ? document : null;
      if (isChatFindBlockedByOverlay(doc, activeNav)) return;
      if (event.key === 'Escape' && open && activeScopeKey === scopeKey) {
        if (event.defaultPrevented || event.isComposing) return;
        event.preventDefault(); event.stopPropagation(); closeBar();
        return;
      }
      if (!shouldInterceptChatFindShortcut(event)) return;
      const visibleIds = getVisibleConversationIds(splitState);
      if (resolveChatFindTargetScope(event.target, activeConversationId, activeThreadId, doc, visibleIds) !== scopeKey) return;
      event.preventDefault(); event.stopPropagation();
      if (!open) openAndFocus();
      else { claimActiveChatFindScope(scopeKey); inputRef.current?.focus(); inputRef.current?.select(); }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [open, activeScopeKey, scopeKey, activeNav, activeConversationId, activeThreadId, splitState, openAndFocus, closeBar, inputRef]);
}

function runRemoteScopedRequest(params: {
  daemonBaseUrl: string; conversationId: string; threadId: string | null; query: string;
  contextKey: string; seq: number; seqRef: { current: number };
  latestRef: { current: { contextKey: string; trimmedQuery: string } };
  controller: AbortController;
  onSuccess: (next: RemoteMatchesState) => void;
  onError: (msg: string) => void;
  onDone: () => void;
}): void {
  const client = getDaemonStoreNavCapability(daemonStore)?.getClient();
  void searchScopedConversationMessages({
    baseUrl: params.daemonBaseUrl || undefined, client, conversationId: params.conversationId,
    threadId: params.threadId, query: params.query, signal: params.controller.signal,
  }).then((res) => {
    if (params.controller.signal.aborted || params.seq !== params.seqRef.current) return;
    if (params.latestRef.current.contextKey !== params.contextKey || params.latestRef.current.trimmedQuery !== params.query) return;
    params.onSuccess({ contextKey: params.contextKey, query: params.query, matches: res.matches });
  }).catch((err: unknown) => {
    if (params.controller.signal.aborted || params.seq !== params.seqRef.current) return;
    if (params.latestRef.current.contextKey !== params.contextKey) return;
    params.onError(err instanceof Error ? err.message : String(err));
  }).finally(() => {
    if (!params.controller.signal.aborted && params.seq === params.seqRef.current) params.onDone();
  });
}

function useRemoteScopedQuery(params: {
  open: boolean; trimmedQuery: string; hasMoreOlder: boolean; conversationId: string;
  threadId: string | null; daemonBaseUrl: string; contextKey: string;
}) {
  const { open, trimmedQuery, hasMoreOlder, conversationId, threadId, daemonBaseUrl, contextKey } = params;
  const [remoteState, setRemoteState] = useState<RemoteMatchesState | null>(null);
  const [searchingRemote, setSearchingRemote] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);
  const seqRef = useRef(0);
  const latestRef = useRef({ contextKey, trimmedQuery });
  latestRef.current = { contextKey, trimmedQuery };

  const clearRemote = useCallback(() => {
    seqRef.current += 1; setRemoteState(null); setSearchingRemote(false); setSearchError(null);
  }, []);

  useEffect(() => {
    if (!open || !trimmedQuery || !hasMoreOlder) {
      setSearchingRemote(false);
      if (!trimmedQuery) { setRemoteState(null); setSearchError(null); }
      return undefined;
    }
    const controller = new AbortController();
    const seq = ++seqRef.current;
    setSearchingRemote(true); setSearchError(null);
    const timer = window.setTimeout(() => runRemoteScopedRequest({
      daemonBaseUrl, conversationId, threadId, query: trimmedQuery, contextKey, seq, seqRef, latestRef, controller,
      onSuccess: (next) => { setRemoteState(next); setSearchError(null); },
      onError: (msg) => { setRemoteState(null); setSearchError(msg); },
      onDone: () => setSearchingRemote(false),
    }), SEARCH_DEBOUNCE_MS);
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, [open, trimmedQuery, hasMoreOlder, conversationId, threadId, daemonBaseUrl, contextKey]);

  return { remoteState, searchingRemote, searchError, clearRemote };
}

function beginHistoryRowLoad(params: {
  conversationId: string; threadId: string | null; targetRowId: number; daemonBaseUrl: string;
  activeServerId: string; jumpAbortRef: { current: AbortController | null };
  onDone: () => void; onError: (msg: string) => void;
}): void {
  params.jumpAbortRef.current?.abort();
  const controller = new AbortController();
  params.jumpAbortRef.current = controller;
  void ensureScopeRowLoaded(daemonStore, {
    conversationId: params.conversationId, threadId: params.threadId, targetRowId: params.targetRowId,
    expectedBaseUrl: params.daemonBaseUrl, expectedServerId: params.activeServerId, signal: controller.signal,
  }).then((ok) => {
    if (!controller.signal.aborted && !ok) params.onDone();
  }).catch((err: unknown) => {
    if (controller.signal.aborted) return;
    params.onDone();
    params.onError(err instanceof Error ? err.message : String(err));
  });
}

function useDomHighlightSync(
  open: boolean,
  query: string,
  activeMessageId: string | null,
  virtualRangeKey: string,
  scrollRef: RefObject<HTMLDivElement | null>,
): void {
  useEffect(() => {
    if (!open || !query.trim()) { clearDomSearchHighlights(); return; }
    const raf = window.requestAnimationFrame(() => applyDomSearchHighlights(scrollRef.current, query, activeMessageId));
    return () => window.cancelAnimationFrame(raf);
  }, [open, query, activeMessageId, virtualRangeKey, scrollRef]);
}

function usePendingRowArrivalJump(
  open: boolean,
  pendingMsgId: string | null,
  virtualRows: readonly ChatVirtualRow[],
  clearPending: () => void,
  focusRenderedMatch: (msgId: string, rowIdx: number) => void,
): void {
  useEffect(() => {
    if (!open || !pendingMsgId) return;
    const rowIdx = findVirtualRowIndexByMessageId(virtualRows, pendingMsgId);
    if (rowIdx < 0) return;
    clearPending();
    focusRenderedMatch(pendingMsgId, rowIdx);
  }, [open, pendingMsgId, virtualRows, clearPending, focusRenderedMatch]);
}

function useJumpAndHighlightEffects(params: {
  open: boolean; query: string; activeMatch: MergedChatSearchMatch | null; jumpNonce: number;
  conversationId: string; threadId: string | null; daemonBaseUrl: string; activeServerId: string;
  virtualRows: readonly ChatVirtualRow[]; virtualRangeKey: string; scrollRef: RefObject<HTMLDivElement | null>;
  scrollToIndex: (index: number, align?: 'start' | 'center' | 'end') => void;
  pauseStickToBottom: () => void; setJumpError: (err: string | null) => void;
}) {
  const { open, query, activeMatch, jumpNonce, conversationId, threadId, daemonBaseUrl, activeServerId, virtualRows, virtualRangeKey, scrollRef, scrollToIndex, pauseStickToBottom, setJumpError } = params;
  const [jumpingHistory, setJumpingHistory] = useState(false);
  const [pendingMsgId, setPendingMsgId] = useState<string | null>(null);
  const jumpAbortRef = useRef<AbortController | null>(null);
  const lastJumpedRef = useRef('');
  const virtualRowsRef = useRef(virtualRows);
  virtualRowsRef.current = virtualRows;
  const clearPending = useCallback(() => { setPendingMsgId(null); setJumpingHistory(false); }, []);
  const focusRenderedMatch = useCallback((msgId: string, rowIdx: number) => {
    scrollToIndex(rowIdx, 'center');
    window.requestAnimationFrame(() => scrollElementToActiveMatch(scrollRef.current, msgId, applyDomSearchHighlights(scrollRef.current, query, msgId)));
  }, [query, scrollRef, scrollToIndex]);

  useEffect(() => {
    if (!open) { jumpAbortRef.current?.abort(); clearPending(); lastJumpedRef.current = ''; clearDomSearchHighlights(); }
  }, [open, clearPending]);

  useEffect(() => {
    if (!open || !activeMatch) return;
    const sig = `${query.trim()}::${activeMatch.messageId}::${jumpNonce}`;
    if (lastJumpedRef.current === sig) return;
    lastJumpedRef.current = sig;
    pauseStickToBottom();
    const rowIdx = findVirtualRowIndexByMessageId(virtualRowsRef.current, activeMatch.messageId);
    if (rowIdx >= 0) { jumpAbortRef.current?.abort(); clearPending(); focusRenderedMatch(activeMatch.messageId, rowIdx); return; }
    if (activeMatch.rowId === undefined) return;
    setPendingMsgId(activeMatch.messageId); setJumpingHistory(true);
    beginHistoryRowLoad({ conversationId, threadId, targetRowId: activeMatch.rowId, daemonBaseUrl, activeServerId, jumpAbortRef, onDone: clearPending, onError: setJumpError });
  }, [open, query, activeMatch, jumpNonce, conversationId, threadId, daemonBaseUrl, activeServerId, pauseStickToBottom, clearPending, focusRenderedMatch, setJumpError]);

  usePendingRowArrivalJump(open, pendingMsgId, virtualRows, clearPending, focusRenderedMatch);
  useDomHighlightSync(open, query, activeMatch?.messageId ?? null, virtualRangeKey, scrollRef);
  useEffect(() => () => { jumpAbortRef.current?.abort(); clearDomSearchHighlights(); }, []);
  return { jumpingHistory };
}

function resolveSafeMatchIndex(matches: readonly MergedChatSearchMatch[], activeIdx: number, preferredMessageId: string | null): number {
  if (matches.length === 0) return -1;
  if (preferredMessageId) {
    const idx = matches.findIndex((m) => m.messageId === preferredMessageId);
    if (idx >= 0) return idx;
  }
  return Math.min(Math.max(activeIdx, 0), matches.length - 1);
}

function useSearchUiState(scopeKey: string, contextKey: string, clearRemote: () => void) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [activeIdx, setActiveIdx] = useState(0);
  const [preferredMessageId, setPreferredMessageId] = useState<string | null>(null);
  const [jumpNonce, setJumpNonce] = useState(0);
  const [jumpError, setJumpError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);

  const resetAll = useCallback(() => {
    setOpen(false); setQuery(''); setActiveIdx(0); setPreferredMessageId(null); setJumpError(null); clearRemote();
  }, [clearRemote]);
  useResetOnContextChange(contextKey, scopeKey, resetAll);

  const openAndFocus = useCallback(() => {
    claimActiveChatFindScope(scopeKey);
    setOpen(true);
    window.setTimeout(() => { inputRef.current?.focus(); inputRef.current?.select(); }, 0);
  }, [scopeKey]);
  const closeBar = useCallback(() => {
    setOpen(false); clearDomSearchHighlights(); releaseActiveChatFindScope(scopeKey);
  }, [scopeKey]);
  const activeScopeKey = useFindBusSubscription(scopeKey, open, openAndFocus, closeBar);
  useFindShortcutListener({ scopeKey, activeScopeKey, open, openAndFocus, closeBar, inputRef });

  return { open, query, activeIdx, preferredMessageId, jumpNonce, jumpError, inputRef, setActiveIdx, setPreferredMessageId, setJumpNonce, setJumpError, setQuery, closeBar };
}

export function useChatScopeSearch(input: UseChatScopeSearchInput) {
  const { conversationId, threadId, scopeKey, messages, virtualRows, scrollRef, virtualRangeKey, hasMoreOlder, scrollToIndex, pauseStickToBottom, onActiveMatchChange } = input;
  const daemonBaseUrl = useDaemonStore((s) => s.daemonBaseUrl);
  const activeServerId = useServerProfilesStore((s) => s.activeServerId);
  const contextKey = `${activeServerId}::${daemonBaseUrl}::${scopeKey}`;
  const seqClearRef = useRef<() => void>(() => undefined);
  const ui = useSearchUiState(scopeKey, contextKey, useCallback(() => seqClearRef.current(), []));
  const localSummary = useMemo(() => (ui.open ? findConversationSearchMatches(messages, ui.query) : { query: '', matches: [], totalOccurrences: 0 }), [ui.open, messages, ui.query]);
  const remote = useRemoteScopedQuery({ open: ui.open, trimmedQuery: localSummary.query, hasMoreOlder, conversationId, threadId, daemonBaseUrl, contextKey });
  seqClearRef.current = remote.clearRemote;

  const remoteMatches = hasMoreOlder && remote.remoteState?.contextKey === contextKey && remote.remoteState.query === localSummary.query
    ? remote.remoteState.matches : EMPTY_REMOTE_MATCHES;
  const matches = useMemo(() => (ui.open ? mergeScopedSearchMatches(remoteMatches, localSummary.matches, messages) : []), [ui.open, remoteMatches, localSummary.matches, messages]);
  const safeIdx = resolveSafeMatchIndex(matches, ui.activeIdx, ui.preferredMessageId);
  const activeMatch = safeIdx >= 0 ? (matches[safeIdx] ?? null) : null;

  useEffect(() => { if (ui.open && activeMatch && ui.preferredMessageId === null) ui.setPreferredMessageId(activeMatch.messageId); }, [ui.open, activeMatch, ui.preferredMessageId, ui.setPreferredMessageId]);
  useEffect(() => { onActiveMatchChange(ui.open ? (activeMatch?.messageId ?? null) : null); }, [ui.open, activeMatch?.messageId, onActiveMatchChange]);

  const { jumpingHistory } = useJumpAndHighlightEffects({
    open: ui.open, query: ui.query, activeMatch, jumpNonce: ui.jumpNonce, conversationId, threadId, daemonBaseUrl, activeServerId,
    virtualRows, virtualRangeKey, scrollRef, scrollToIndex, pauseStickToBottom, setJumpError: ui.setJumpError,
  });
  const step = useCallback((delta: 1 | -1) => {
    const nextIdx = stepSearchMatchIndex(safeIdx, matches.length, delta);
    if (nextIdx < 0) return;
    ui.setActiveIdx(nextIdx); ui.setPreferredMessageId(matches[nextIdx]?.messageId ?? null); ui.setJumpNonce((n) => n + 1);
  }, [safeIdx, matches, ui.setActiveIdx, ui.setPreferredMessageId, ui.setJumpNonce]);
  const handleQueryChange = useCallback((next: string) => {
    ui.setQuery(next); ui.setActiveIdx(0); ui.setPreferredMessageId(null); ui.setJumpError(null); ui.setJumpNonce((n) => n + 1);
  }, [ui.setQuery, ui.setActiveIdx, ui.setPreferredMessageId, ui.setJumpError, ui.setJumpNonce]);

  return {
    open: ui.open, query: ui.query, inputRef: ui.inputRef, matches, safeIdx, totalMatches: matches.length,
    searchingRemote: remote.searchingRemote, jumpingHistory, errorMessage: remote.searchError ?? ui.jumpError,
    step, closeBar: ui.closeBar, handleQueryChange,
  };
}
