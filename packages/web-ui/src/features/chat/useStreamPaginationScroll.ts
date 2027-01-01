/**
 * Purpose: Scoped scroll-position persistence, ResizeObserver bottom-pinning, human-intent isolation, and pagination anchor hook.
 * Context: Coordinates virtualized row height compensation, load-older pagination anchoring, and subagent route return restoration.
 * Exports/Usage: Export useStreamPaginationScroll and pure scroll-state helpers for ScopeMessageStream.tsx and unit tests.
 * Prerequisites: React 19, ../../store/daemonStore.ts.
 */
import {
  getMobileReadingState,
  resetMobileReadingScope,
  subscribeMobileClearanceChange,
  syncMobileReadingScroll,
  useReadingViewport,
} from './mobileReadingModeStore.ts';
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react';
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
const SCROLL_TO_BOTTOM_SHOW_THRESHOLD_PX = 120;
const PROGRAMMATIC_SCROLL_GUARD_MS = 180;
const SMOOTH_SCROLL_GUARD_MS = 600;
const SMOOTH_PREJUMP_MIN_DISTANCE_PX = 2400;
const SCROLL_INTENT_KEYS = new Set(['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' ']);
const USER_INTENT_WINDOW_MS = 650;
const savedScrollByScope = new Map<string, SavedStreamScrollState>();
let lastActiveRootScopeKey: string | null = null;
let lastActiveThreadScopeKey: string | null = null;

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

export function shouldShowScrollToBottomButton(
  scrollHeight: number,
  scrollTop: number,
  clientHeight: number,
  threshold = SCROLL_TO_BOTTOM_SHOW_THRESHOLD_PX,
): boolean {
  if (clientHeight <= 0 || scrollHeight - clientHeight <= threshold) return false;
  return scrollHeight - scrollTop - clientHeight > threshold;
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
  lastActiveRootScopeKey = null;
  lastActiveThreadScopeKey = null;
}

export function resolveInitialScopeScrollState(
  scopeKey: string,
  lastActiveScopeKey: string | null,
): SavedStreamScrollState {
  if (lastActiveScopeKey === scopeKey) {
    const saved = readStreamScrollState(scopeKey);
    if (saved) return saved;
  }
  return { scrollTop: 0, stickToBottom: true };
}

export function shouldMaintainStickToBottomOnScroll(input: {
  readonly prevStickToBottom: boolean;
  readonly scrollHeight: number;
  readonly prevScrollHeight: number;
  readonly scrollTop: number;
  readonly prevScrollTop: number;
  readonly hasUserIntent: boolean;
}): boolean {
  if (!input.prevStickToBottom || input.hasUserIntent) return false;
  return input.scrollHeight > input.prevScrollHeight + 1 && input.scrollTop >= input.prevScrollTop - 2;
}

function applyProgrammaticScrollTop(
  el: HTMLDivElement,
  nextTop: number,
  lastScrollTopRef: { current: number },
  ignoreScrollUntilRef: { current: number },
  lastScrollHeightRef?: { current: number },
): void {
  const clampedTarget = Math.max(0, nextTop);
  const maxTop = Math.max(0, el.scrollHeight - el.clientHeight);
  ignoreScrollUntilRef.current = nowMs() + PROGRAMMATIC_SCROLL_GUARD_MS;
  if (lastScrollHeightRef) lastScrollHeightRef.current = el.scrollHeight;
  const alreadyAtBottom = el.clientHeight > 0 && clampedTarget >= maxTop && Math.abs(maxTop - el.scrollTop) <= 1;
  if (alreadyAtBottom) {
    lastScrollTopRef.current = el.scrollTop;
    return;
  }
  el.scrollTop = clampedTarget;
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
  lastScrollHeightRef?: { current: number },
): void {
  if (!el) return;
  const anchor = anchorRef.current;
  if (anchor) {
    const nextTop = Math.max(0, el.scrollHeight - anchor.prevScrollHeight + anchor.prevScrollTop);
    applyProgrammaticScrollTop(el, nextTop, lastScrollTopRef, ignoreScrollUntilRef, lastScrollHeightRef);
    if (!loadingOlder) anchorRef.current = null;
    return;
  }
  const restoreTop = pendingRestoreTopRef?.current ?? null;
  if (restoreTop !== null) {
    applyProgrammaticScrollTop(el, restoreTop, lastScrollTopRef, ignoreScrollUntilRef, lastScrollHeightRef);
    if (pendingRestoreTopRef && el.scrollHeight > el.clientHeight) pendingRestoreTopRef.current = null;
    return;
  }
  if (stickToBottom) applyProgrammaticScrollTop(el, el.scrollHeight, lastScrollTopRef, ignoreScrollUntilRef, lastScrollHeightRef);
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

function prefersReducedMotion(): boolean {
  return typeof window !== 'undefined'
    && typeof window.matchMedia === 'function'
    && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

export function scrollElementToBottomFast(
  el: HTMLDivElement,
  lastScrollTopRef: { current: number },
  ignoreScrollUntilRef: { current: number },
): void {
  const maxTop = Math.max(0, el.scrollHeight - el.clientHeight);
  const canSmooth = typeof el.scrollTo === 'function' && !prefersReducedMotion();
  if (!canSmooth) {
    applyProgrammaticScrollTop(el, el.scrollHeight, lastScrollTopRef, ignoreScrollUntilRef);
    return;
  }
  const distance = maxTop - el.scrollTop;
  const preJumpThreshold = Math.max(SMOOTH_PREJUMP_MIN_DISTANCE_PX, el.clientHeight * 3);
  ignoreScrollUntilRef.current = nowMs() + SMOOTH_SCROLL_GUARD_MS;
  if (distance > preJumpThreshold) {
    el.scrollTop = Math.max(0, maxTop - el.clientHeight * 1.4);
  }
  el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
  lastScrollTopRef.current = maxTop;
}

interface ScrollRuntimeRefs {
  readingScope: string | null;
  phone: boolean;
  readonly scrollRef: { current: HTMLDivElement | null };
  readonly contentRef: { current: HTMLDivElement | null };
  readonly stickToBottomRef: { current: boolean };
  readonly pendingRestoreTopRef: { current: number | null };
  readonly lastScrollTopRef: { current: number };
  readonly lastScrollHeightRef: { current: number };
  readonly ignoreScrollUntilRef: { current: number };
  readonly userIntentUntilRef: { current: number };
  readonly scrollAnchorRef: { current: PaginationAnchor | null };
  readonly suppressRef: { current: boolean };
  readonly loadingOlderRef: { current: boolean };
  readonly setAway: (away: boolean) => void;
}

function syncReading(el: HTMLDivElement | null, refs: ScrollRuntimeRefs) {
  if (el && refs.readingScope) syncMobileReadingScroll(refs.readingScope, el);
}

function readingOnPhone(refs: ScrollRuntimeRefs) {
  return Boolean(refs.phone && refs.readingScope && getMobileReadingState(refs.readingScope).readingMode);
}

function syncAwayFromBottom(el: HTMLDivElement | null, refs: ScrollRuntimeRefs): void {
  syncReading(el, refs);
  if (!el || refs.stickToBottomRef.current) {
    refs.setAway(false);
    return;
  }
  refs.setAway(readingOnPhone(refs) || shouldShowScrollToBottomButton(el.scrollHeight, el.scrollTop, el.clientHeight));
}

function readLastActiveScopeKey(isThread: boolean): string | null {
  return isThread ? lastActiveThreadScopeKey : lastActiveRootScopeKey;
}

function writeLastActiveScopeKey(isThread: boolean, scopeKey: string): void {
  if (isThread) lastActiveThreadScopeKey = scopeKey;
  else lastActiveRootScopeKey = scopeKey;
}

function useScopeScrollLifecycle(scopeKey: string, isThread: boolean, refs: ScrollRuntimeRefs): void {
  useLayoutEffect(() => {
    const initial = resolveInitialScopeScrollState(scopeKey, readLastActiveScopeKey(isThread));
    writeLastActiveScopeKey(isThread, scopeKey);
    refs.readingScope = isThread ? null : scopeKey;
    if (!isThread) resetMobileReadingScope(scopeKey, !initial.stickToBottom);
    refs.stickToBottomRef.current = initial.stickToBottom;
    refs.pendingRestoreTopRef.current = initial.stickToBottom ? null : initial.scrollTop;
    refs.lastScrollTopRef.current = initial.scrollTop;
    refs.lastScrollHeightRef.current = refs.scrollRef.current?.scrollHeight ?? 0;
    refs.userIntentUntilRef.current = 0;
    refs.scrollAnchorRef.current = null;
    refs.setAway(false);
    return () => {
      if (!isThread) resetMobileReadingScope(scopeKey, false);
      refs.readingScope = null;
      const top = refs.scrollRef.current?.scrollTop ?? refs.lastScrollTopRef.current;
      saveStreamScrollState(scopeKey, { scrollTop: top, stickToBottom: refs.stickToBottomRef.current });
    };
  }, [scopeKey, isThread, refs]);
}

function useScrollContentResizeSync(scopeKey: string, refs: ScrollRuntimeRefs): void {
  useEffect(() => {
    const repinIfNeeded = () => {
      const el = refs.scrollRef.current;
      if (!el || refs.suppressRef.current || refs.loadingOlderRef.current || refs.scrollAnchorRef.current) return;
      if (!refs.stickToBottomRef.current && refs.pendingRestoreTopRef.current === null) return;
      if (refs.pendingRestoreTopRef.current !== null) {
        syncPaginationScrollPosition(
          el, refs.scrollAnchorRef, false, false, refs.pendingRestoreTopRef, refs.lastScrollTopRef, refs.ignoreScrollUntilRef, refs.lastScrollHeightRef,
        );
      } else {
        applyProgrammaticScrollTop(el, el.scrollHeight, refs.lastScrollTopRef, refs.ignoreScrollUntilRef, refs.lastScrollHeightRef);
      }
      syncAwayFromBottom(el, refs);
    };
    const unsubscribeClearance = subscribeMobileClearanceChange(scopeKey, repinIfNeeded);
    const target = refs.contentRef.current;
    if (!target || typeof ResizeObserver === 'undefined') return unsubscribeClearance;
    const observer = new ResizeObserver(repinIfNeeded);
    observer.observe(target);
    return () => {
      unsubscribeClearance();
      observer.disconnect();
    };
  }, [scopeKey, refs]);
}

function scheduleBottomRePin(refs: ScrollRuntimeRefs): (() => void) | undefined {
  if (typeof window === 'undefined' || typeof window.requestAnimationFrame !== 'function') return undefined;
  const rafId = window.requestAnimationFrame(() => {
    const el = refs.scrollRef.current;
    const canPin = el && refs.stickToBottomRef.current && !refs.suppressRef.current && !refs.loadingOlderRef.current && !refs.scrollAnchorRef.current;
    if (canPin) applyProgrammaticScrollTop(el, el.scrollHeight, refs.lastScrollTopRef, refs.ignoreScrollUntilRef, refs.lastScrollHeightRef);
  });
  return () => window.cancelAnimationFrame(rafId);
}

function useScrollRuntimeRefs(
  scopeKey: string,
  isThread: boolean,
  suppressAutoScroll: boolean,
  loadingOlder: boolean,
  setAway: (away: boolean) => void,
): ScrollRuntimeRefs {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const contentRef = useRef<HTMLDivElement | null>(null);
  const initial = resolveInitialScopeScrollState(scopeKey, readLastActiveScopeKey(isThread));
  const stickToBottomRef = useRef(initial.stickToBottom);
  const pendingRestoreTopRef = useRef<number | null>(initial.stickToBottom ? null : initial.scrollTop);
  const lastScrollTopRef = useRef(initial.scrollTop);
  const lastScrollHeightRef = useRef(0);
  const ignoreScrollUntilRef = useRef(0);
  const userIntentUntilRef = useRef(0);
  const scrollAnchorRef = useRef<PaginationAnchor | null>(null);
  const suppressRef = useRef(suppressAutoScroll);
  const loadingOlderRef = useRef(loadingOlder);
  suppressRef.current = suppressAutoScroll;
  loadingOlderRef.current = loadingOlder;
  const refsRef = useRef<ScrollRuntimeRefs | null>(null);
  if (!refsRef.current) {
    refsRef.current = {
      readingScope: null, phone: false,
      scrollRef, contentRef, stickToBottomRef, pendingRestoreTopRef,
      lastScrollTopRef, lastScrollHeightRef, ignoreScrollUntilRef, userIntentUntilRef, scrollAnchorRef, suppressRef, loadingOlderRef, setAway,
    };
  }
  return refsRef.current;
}

function canCompensateUpperRow(refs: ScrollRuntimeRefs, el: HTMLDivElement | null): el is HTMLDivElement {
  if (!el || refs.stickToBottomRef.current || refs.loadingOlderRef.current) return false;
  return !refs.scrollAnchorRef.current && refs.pendingRestoreTopRef.current === null;
}

function useVirtualRangeSync(refs: ScrollRuntimeRefs) {
  return useCallback(() => {
    const el = refs.scrollRef.current;
    if (!el || refs.suppressRef.current || refs.loadingOlderRef.current || refs.scrollAnchorRef.current) return;
    if (refs.pendingRestoreTopRef.current !== null) {
      syncPaginationScrollPosition(el, refs.scrollAnchorRef, false, false, refs.pendingRestoreTopRef, refs.lastScrollTopRef, refs.ignoreScrollUntilRef, refs.lastScrollHeightRef);
    } else if (refs.stickToBottomRef.current) {
      applyProgrammaticScrollTop(el, el.scrollHeight, refs.lastScrollTopRef, refs.ignoreScrollUntilRef, refs.lastScrollHeightRef);
    }
    syncAwayFromBottom(el, refs);
  }, [refs]);
}

function useScrollMutationCallbacks(refs: ScrollRuntimeRefs, scopeKey: string) {
  const pauseStickToBottom = useCallback(() => {
    refs.stickToBottomRef.current = false;
    refs.pendingRestoreTopRef.current = null;
    syncAwayFromBottom(refs.scrollRef.current, refs);
  }, [refs]);
  const handleUserScrollIntent = useCallback(() => {
    refs.ignoreScrollUntilRef.current = 0;
    refs.userIntentUntilRef.current = nowMs() + USER_INTENT_WINDOW_MS;
  }, [refs]);
  const handleUserKeyDown = useCallback((event: KeyboardEvent<HTMLDivElement>) => {
    if (!isScrollIntentKey(event.key)) return;
    refs.ignoreScrollUntilRef.current = 0;
    refs.userIntentUntilRef.current = nowMs() + USER_INTENT_WINDOW_MS;
  }, [refs]);
  const compensateScrollTop = useCallback((delta: number) => {
    const el = refs.scrollRef.current;
    if (!canCompensateUpperRow(refs, el)) return;
    applyProgrammaticScrollTop(el, el.scrollTop + delta, refs.lastScrollTopRef, refs.ignoreScrollUntilRef);
    saveStreamScrollState(scopeKey, { scrollTop: el.scrollTop, stickToBottom: false });
  }, [refs, scopeKey]);
  const scrollToOffset = useCallback((targetTop: number) => {
    const el = refs.scrollRef.current;
    if (!el) return;
    applyProgrammaticScrollTop(el, targetTop, refs.lastScrollTopRef, refs.ignoreScrollUntilRef);
    syncAwayFromBottom(el, refs);
  }, [refs]);
  const scrollToBottom = useCallback(() => {
    const el = refs.scrollRef.current;
    refs.stickToBottomRef.current = true;
    refs.pendingRestoreTopRef.current = null;
    refs.scrollAnchorRef.current = null;
    refs.setAway(false);
    if (!el) return;
    scrollElementToBottomFast(el, refs.lastScrollTopRef, refs.ignoreScrollUntilRef);
    syncReading(el, refs);
    saveStreamScrollState(scopeKey, { scrollTop: el.scrollHeight, stickToBottom: true });
  }, [refs, scopeKey]);
  const isStickToBottom = useCallback(() => refs.stickToBottomRef.current, [refs]);
  const syncAfterVirtualRange = useVirtualRangeSync(refs);
  return { pauseStickToBottom, handleUserScrollIntent, handleUserKeyDown, compensateScrollTop, scrollToOffset, scrollToBottom, isStickToBottom, syncAfterVirtualRange };
}

function runOnScrollCheck(
  el: HTMLDivElement,
  refs: ScrollRuntimeRefs,
  scopeKey: string,
  hasMoreOlder: boolean,
  loadingOlder: boolean,
  triggerLoadOlder: () => void,
): void {
  const prevTop = refs.lastScrollTopRef.current;
  const prevHeight = refs.lastScrollHeightRef.current;
  const now = nowMs();
  refs.lastScrollTopRef.current = el.scrollTop;
  refs.lastScrollHeightRef.current = el.scrollHeight;
  if (now < refs.ignoreScrollUntilRef.current) return syncReading(el, refs);
  const keepSticky = shouldMaintainStickToBottomOnScroll({
    prevStickToBottom: refs.stickToBottomRef.current,
    scrollHeight: el.scrollHeight,
    prevScrollHeight: prevHeight,
    scrollTop: el.scrollTop,
    prevScrollTop: prevTop,
    hasUserIntent: now < refs.userIntentUntilRef.current,
  });
  if (keepSticky) {
    applyProgrammaticScrollTop(el, el.scrollHeight, refs.lastScrollTopRef, refs.ignoreScrollUntilRef, refs.lastScrollHeightRef);
    return syncReading(el, refs);
  }
  syncReading(el, refs);
  // The normal 72 px sticky range must not repin a phone timeline inside its reading dead band.
  const reading = readingOnPhone(refs);
  const nearBottom = !reading && isNearStreamBottom(el.scrollHeight, el.scrollTop, el.clientHeight);
  refs.stickToBottomRef.current = nearBottom;
  refs.pendingRestoreTopRef.current = null;
  refs.setAway(reading || (!nearBottom && shouldShowScrollToBottomButton(el.scrollHeight, el.scrollTop, el.clientHeight)));
  saveStreamScrollState(scopeKey, { scrollTop: el.scrollTop, stickToBottom: nearBottom });
  if (el.scrollTop <= 80 && hasMoreOlder && !loadingOlder) triggerLoadOlder();
}

export function useStreamPaginationScroll(input: UseStreamPaginationScrollInput) {
  const { scopeKey, conversationId, normalizedThreadId, hasMoreOlder, loadingOlder, firstMessageId, suppressAutoScroll, deps } = input;
  const [showScrollToBottom, setShowScrollToBottom] = useState(false);
  const setAway = useCallback((away: boolean) => {
    setShowScrollToBottom((prev) => (prev === away ? prev : away));
  }, []);
  const isThread = normalizedThreadId !== null;
  const refs = useScrollRuntimeRefs(scopeKey, isThread, suppressAutoScroll, loadingOlder, setAway);
  const phone = useReadingViewport();
  useScopeScrollLifecycle(scopeKey, isThread, refs);
  useLayoutEffect(() => { refs.phone = phone; }, [refs, phone]);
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
      el, refs.scrollAnchorRef, allowStick, loadingOlder, refs.pendingRestoreTopRef, refs.lastScrollTopRef, refs.ignoreScrollUntilRef, refs.lastScrollHeightRef,
    );
    syncAwayFromBottom(el, refs);
    return allowStick && el ? scheduleBottomRePin(refs) : undefined;
  }, [...deps, firstMessageId, loadingOlder, suppressAutoScroll, refs]);

  const scrollRafRef = useRef<number | null>(null);
  useEffect(() => () => {
    if (scrollRafRef.current !== null && typeof window !== 'undefined') window.cancelAnimationFrame(scrollRafRef.current);
  }, []);

  const handleScroll = useCallback(() => {
    const run = () => {
      scrollRafRef.current = null;
      const el = refs.scrollRef.current;
      if (el) runOnScrollCheck(el, refs, scopeKey, hasMoreOlder, loadingOlder, triggerLoadOlder);
    };
    if (typeof window === 'undefined' || typeof window.requestAnimationFrame !== 'function') { run(); return; }
    if (scrollRafRef.current !== null) return;
    scrollRafRef.current = window.requestAnimationFrame(run);
  }, [refs, scopeKey, hasMoreOlder, loadingOlder, triggerLoadOlder]);

  return { scrollRef: refs.scrollRef, contentRef: refs.contentRef, showScrollToBottom, handleScroll, triggerLoadOlder, ...callbacks };
}
