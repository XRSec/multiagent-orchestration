/**
 * Purpose: Scoped scroll-position persistence, ResizeObserver bottom-pinning, human-intent isolation, and pagination anchor hook.
 * Context: Coordinates virtualized row height compensation, load-older pagination anchoring, and subagent route return restoration.
 * Exports/Usage: Export useStreamPaginationScroll and pure scroll-state helpers for ScopeMessageStream.tsx and unit tests.
 * Prerequisites: React 19, ../../store/daemonStore.ts.
 */
import { useCallback, useEffect, useLayoutEffect, useRef, type KeyboardEvent } from 'react';
import { daemonStore } from '../../store/daemonStore.ts';

export interface SavedStreamScrollState {
  readonly scrollTop: number;
  readonly stickToBottom: boolean;
}

interface PaginationAnchor {
  prevScrollHeight: number;
  prevScrollTop: number;
}

const MAX_SAVED_SCROLL_SCOPES = 64;
const BOTTOM_STICK_THRESHOLD_PX = 72;
const PROGRAMMATIC_SCROLL_GUARD_MS = 180;
const SCROLL_INTENT_KEYS = new Set(['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' ']);
const savedScrollByScope = new Map<string, SavedStreamScrollState>();

function nowMs(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance.now() : Date.now();
}

export function isScrollIntentKey(key: string): boolean {
  return SCROLL_INTENT_KEYS.has(key);
}

export function isNearStreamBottom(
  scrollHeight: number,
  scrollTop: number,
  clientHeight: number,
  threshold = BOTTOM_STICK_THRESHOLD_PX,
): boolean {
  return scrollHeight - scrollTop - clientHeight < threshold;
}

export function saveStreamScrollState(scopeKey: string, state: SavedStreamScrollState): void {
  if (!scopeKey) return;
  if (savedScrollByScope.has(scopeKey)) savedScrollByScope.delete(scopeKey);
  savedScrollByScope.set(scopeKey, { scrollTop: Math.max(0, state.scrollTop), stickToBottom: state.stickToBottom });
  while (savedScrollByScope.size > MAX_SAVED_SCROLL_SCOPES) {
    const oldest = savedScrollByScope.keys().next().value;
    if (oldest !== undefined) savedScrollByScope.delete(oldest);
  }
}

export function readStreamScrollState(scopeKey: string): SavedStreamScrollState | undefined {
  return savedScrollByScope.get(scopeKey);
}

export function clearStreamScrollCache(): void {
  savedScrollByScope.clear();
}

function applyProgrammaticScrollTop(
  el: HTMLDivElement,
  nextTop: number,
  lastScrollTopRef: { current: number },
  ignoreScrollUntilRef: { current: number },
): void {
  ignoreScrollUntilRef.current = nowMs() + PROGRAMMATIC_SCROLL_GUARD_MS;
  el.scrollTop = Math.max(0, nextTop);
  lastScrollTopRef.current = el.scrollTop;
}

export function syncPaginationScrollPosition(
  el: HTMLDivElement | null,
  anchorRef: { current: PaginationAnchor | null },
  stickToBottom: boolean,
  loadingOlder: boolean,
  pendingRestoreTopRef?: { current: number | null },
  lastScrollTopRef: { current: number } = { current: 0 },
  ignoreScrollUntilRef: { current: number } = { current: 0 },
): void {
  if (!el) return;
  const anchor = anchorRef.current;
  if (anchor) {
    const nextTop = Math.max(0, el.scrollHeight - anchor.prevScrollHeight + anchor.prevScrollTop);
    applyProgrammaticScrollTop(el, nextTop, lastScrollTopRef, ignoreScrollUntilRef);
    if (!loadingOlder) anchorRef.current = null;
    return;
  }
  const restoreTop = pendingRestoreTopRef?.current ?? null;
  if (restoreTop !== null) {
    applyProgrammaticScrollTop(el, restoreTop, lastScrollTopRef, ignoreScrollUntilRef);
    if (pendingRestoreTopRef && el.scrollHeight > el.clientHeight) pendingRestoreTopRef.current = null;
    return;
  }
  if (stickToBottom) applyProgrammaticScrollTop(el, el.scrollHeight, lastScrollTopRef, ignoreScrollUntilRef);
}

export interface UseStreamPaginationScrollInput {
  readonly scopeKey: string;
  readonly conversationId: string;
  readonly normalizedThreadId: string | null;
  readonly hasMoreOlder: boolean;
  readonly loadingOlder: boolean;
  readonly firstMessageId: string | null;
  readonly suppressAutoScroll: boolean;
  readonly deps: readonly unknown[];
}

interface ScrollRuntimeRefs {
  readonly scrollRef: { current: HTMLDivElement | null };
  readonly contentRef: { current: HTMLDivElement | null };
  readonly stickToBottomRef: { current: boolean };
  readonly pendingRestoreTopRef: { current: number | null };
  readonly lastScrollTopRef: { current: number };
  readonly ignoreScrollUntilRef: { current: number };
  readonly scrollAnchorRef: { current: PaginationAnchor | null };
  readonly suppressRef: { current: boolean };
  readonly loadingOlderRef: { current: boolean };
}

function useScopeScrollLifecycle(scopeKey: string, refs: ScrollRuntimeRefs): void {
  useLayoutEffect(() => {
    const saved = readStreamScrollState(scopeKey);
    refs.stickToBottomRef.current = saved ? saved.stickToBottom : true;
    refs.pendingRestoreTopRef.current = saved && !saved.stickToBottom ? saved.scrollTop : null;
    refs.lastScrollTopRef.current = saved?.scrollTop ?? 0;
    refs.scrollAnchorRef.current = null;
    return () => {
      const top = refs.scrollRef.current?.scrollTop ?? refs.lastScrollTopRef.current;
      saveStreamScrollState(scopeKey, { scrollTop: top, stickToBottom: refs.stickToBottomRef.current });
    };
  }, [scopeKey, refs]);
}

function useScrollContentResizeSync(scopeKey: string, refs: ScrollRuntimeRefs): void {
  useEffect(() => {
    const target = refs.contentRef.current;
    if (!target || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => {
      const el = refs.scrollRef.current;
      if (!el || refs.suppressRef.current || refs.loadingOlderRef.current || refs.scrollAnchorRef.current) return;
      if (refs.pendingRestoreTopRef.current !== null) {
        syncPaginationScrollPosition(
          el, refs.scrollAnchorRef, false, false, refs.pendingRestoreTopRef, refs.lastScrollTopRef, refs.ignoreScrollUntilRef,
        );
      } else if (refs.stickToBottomRef.current) {
        applyProgrammaticScrollTop(el, el.scrollHeight, refs.lastScrollTopRef, refs.ignoreScrollUntilRef);
      }
    });
    observer.observe(target);
    return () => observer.disconnect();
  }, [scopeKey, refs]);
}

function scheduleBottomRePin(refs: ScrollRuntimeRefs): (() => void) | undefined {
  if (typeof window === 'undefined' || typeof window.requestAnimationFrame !== 'function') return undefined;
  const rafId = window.requestAnimationFrame(() => {
    const el = refs.scrollRef.current;
    const canPin = el && refs.stickToBottomRef.current && !refs.suppressRef.current && !refs.loadingOlderRef.current && !refs.scrollAnchorRef.current;
    if (canPin) applyProgrammaticScrollTop(el, el.scrollHeight, refs.lastScrollTopRef, refs.ignoreScrollUntilRef);
  });
  return () => window.cancelAnimationFrame(rafId);
}

function useScrollRuntimeRefs(scopeKey: string, suppressAutoScroll: boolean, loadingOlder: boolean): ScrollRuntimeRefs {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const contentRef = useRef<HTMLDivElement | null>(null);
  const savedOnInit = readStreamScrollState(scopeKey);
  const stickToBottomRef = useRef(savedOnInit ? savedOnInit.stickToBottom : true);
  const pendingRestoreTopRef = useRef<number | null>(savedOnInit && !savedOnInit.stickToBottom ? savedOnInit.scrollTop : null);
  const lastScrollTopRef = useRef(savedOnInit?.scrollTop ?? 0);
  const ignoreScrollUntilRef = useRef(0);
  const scrollAnchorRef = useRef<PaginationAnchor | null>(null);
  const suppressRef = useRef(suppressAutoScroll);
  const loadingOlderRef = useRef(loadingOlder);
  suppressRef.current = suppressAutoScroll;
  loadingOlderRef.current = loadingOlder;
  const refsRef = useRef<ScrollRuntimeRefs | null>(null);
  if (!refsRef.current) {
    refsRef.current = {
      scrollRef, contentRef, stickToBottomRef, pendingRestoreTopRef,
      lastScrollTopRef, ignoreScrollUntilRef, scrollAnchorRef, suppressRef, loadingOlderRef,
    };
  }
  return refsRef.current;
}

function canCompensateUpperRow(refs: ScrollRuntimeRefs, el: HTMLDivElement | null): el is HTMLDivElement {
  if (!el || refs.stickToBottomRef.current || refs.loadingOlderRef.current) return false;
  return !refs.scrollAnchorRef.current && refs.pendingRestoreTopRef.current === null;
}

function useScrollMutationCallbacks(refs: ScrollRuntimeRefs, scopeKey: string) {
  const pauseStickToBottom = useCallback(() => {
    refs.stickToBottomRef.current = false;
    refs.pendingRestoreTopRef.current = null;
  }, [refs]);
  const handleUserScrollIntent = useCallback(() => { refs.ignoreScrollUntilRef.current = 0; }, [refs]);
  const handleUserKeyDown = useCallback((event: KeyboardEvent<HTMLDivElement>) => {
    if (isScrollIntentKey(event.key)) refs.ignoreScrollUntilRef.current = 0;
  }, [refs]);
  const compensateScrollTop = useCallback((delta: number) => {
    const el = refs.scrollRef.current;
    if (!canCompensateUpperRow(refs, el)) return;
    applyProgrammaticScrollTop(el, el.scrollTop + delta, refs.lastScrollTopRef, refs.ignoreScrollUntilRef);
    saveStreamScrollState(scopeKey, { scrollTop: el.scrollTop, stickToBottom: false });
  }, [refs, scopeKey]);
  const scrollToOffset = useCallback((targetTop: number) => {
    const el = refs.scrollRef.current;
    if (el) applyProgrammaticScrollTop(el, targetTop, refs.lastScrollTopRef, refs.ignoreScrollUntilRef);
  }, [refs]);
  const isStickToBottom = useCallback(() => refs.stickToBottomRef.current, [refs]);
  return { pauseStickToBottom, handleUserScrollIntent, handleUserKeyDown, compensateScrollTop, scrollToOffset, isStickToBottom };
}

function runOnScrollCheck(
  el: HTMLDivElement,
  refs: ScrollRuntimeRefs,
  scopeKey: string,
  hasMoreOlder: boolean,
  loadingOlder: boolean,
  triggerLoadOlder: () => void,
): void {
  refs.lastScrollTopRef.current = el.scrollTop;
  if (nowMs() < refs.ignoreScrollUntilRef.current) return;
  const nearBottom = isNearStreamBottom(el.scrollHeight, el.scrollTop, el.clientHeight);
  refs.stickToBottomRef.current = nearBottom;
  refs.pendingRestoreTopRef.current = null;
  saveStreamScrollState(scopeKey, { scrollTop: el.scrollTop, stickToBottom: nearBottom });
  if (el.scrollTop <= 80 && hasMoreOlder && !loadingOlder) triggerLoadOlder();
}

export function useStreamPaginationScroll(input: UseStreamPaginationScrollInput) {
  const { scopeKey, conversationId, normalizedThreadId, hasMoreOlder, loadingOlder, firstMessageId, suppressAutoScroll, deps } = input;
  const refs = useScrollRuntimeRefs(scopeKey, suppressAutoScroll, loadingOlder);
  useScopeScrollLifecycle(scopeKey, refs);
  useScrollContentResizeSync(scopeKey, refs);
  const callbacks = useScrollMutationCallbacks(refs, scopeKey);

  const triggerLoadOlder = () => {
    const el = refs.scrollRef.current;
    if (!el || !hasMoreOlder || loadingOlder) return;
    refs.scrollAnchorRef.current = { prevScrollHeight: el.scrollHeight, prevScrollTop: el.scrollTop };
    void daemonStore.loadOlderMessages(conversationId, normalizedThreadId);
  };

  useLayoutEffect(() => {
    const el = refs.scrollRef.current;
    const allowStick = refs.stickToBottomRef.current && !suppressAutoScroll;
    if (suppressAutoScroll) refs.pendingRestoreTopRef.current = null;
    syncPaginationScrollPosition(
      el, refs.scrollAnchorRef, allowStick, loadingOlder, refs.pendingRestoreTopRef, refs.lastScrollTopRef, refs.ignoreScrollUntilRef,
    );
    return allowStick && el ? scheduleBottomRePin(refs) : undefined;
  }, [...deps, firstMessageId, loadingOlder, suppressAutoScroll, refs]);

  const handleScroll = () => {
    const el = refs.scrollRef.current;
    if (el) runOnScrollCheck(el, refs, scopeKey, hasMoreOlder, loadingOlder, triggerLoadOlder);
  };

  return { scrollRef: refs.scrollRef, contentRef: refs.contentRef, handleScroll, triggerLoadOlder, ...callbacks };
}
