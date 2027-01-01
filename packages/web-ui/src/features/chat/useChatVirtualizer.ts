/**
 * Purpose: React hook binding ChatVirtualizerEngine to DOM ResizeObserver, viewport scroll, and upper-row compensation.
 * Context: Powers sub-frame virtual scrolling in ScopeMessageStream without external virtualizer dependencies.
 * Exports/Usage: Export useChatVirtualizer, UseChatVirtualizerInput, UseChatVirtualizerResult.
 * Prerequisites: React 19, ./chatVirtualizerEngine.ts, ./chatVirtualRows.ts.
 */
import { startTransition, useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import {
  SMALL_LIST_DIRECT_MOUNT_MAX,
  createChatVirtualizerEngine,
  type ChatVirtualizerEngine,
  type VirtualRangeResult,
  type VirtualScrollAlign,
} from './chatVirtualizerEngine.ts';
import type { ChatVirtualRow } from './chatVirtualRows.ts';
import { readStreamScrollState } from './useStreamPaginationScroll.ts';

export interface UseChatVirtualizerInput {
  readonly scopeKey: string;
  readonly rows: readonly ChatVirtualRow[];
  readonly scrollRef: RefObject<HTMLDivElement | null>;
  readonly gapPx: number;
  readonly overscan?: number;
  readonly isStickToBottom: () => boolean;
  readonly compensateScrollTop: (delta: number) => void;
  readonly scrollToOffset: (targetTop: number) => void;
}

export interface UseChatVirtualizerResult {
  readonly range: VirtualRangeResult;
  readonly handleVirtualScroll: () => void;
  readonly scrollToIndex: (index: number, align?: VirtualScrollAlign) => void;
  readonly measureRowRef: (node: HTMLDivElement | null) => void | (() => void);
}

function areRangesEqual(a: VirtualRangeResult, b: VirtualRangeResult): boolean {
  return (
    a.startIndex === b.startIndex &&
    a.endIndex === b.endIndex &&
    Math.abs(a.paddingTop - b.paddingTop) < 0.5 &&
    Math.abs(a.paddingBottom - b.paddingBottom) < 0.5 &&
    Math.abs(a.totalHeight - b.totalHeight) < 0.5
  );
}

function readViewportMetrics(
  scrollEl: HTMLDivElement | null,
  scopeKey: string,
  stickToBottom: boolean,
): { scrollTop: number; viewportHeight: number } {
  if (scrollEl && scrollEl.clientHeight > 0) {
    return { scrollTop: scrollEl.scrollTop, viewportHeight: scrollEl.clientHeight };
  }
  const saved = readStreamScrollState(scopeKey);
  return { scrollTop: saved && !stickToBottom ? saved.scrollTop : 0, viewportHeight: 0 };
}

function useVirtualEngineInstance(gapPx: number): ChatVirtualizerEngine {
  const engineRef = useRef<ChatVirtualizerEngine | null>(null);
  const gapRef = useRef(gapPx);
  if (!engineRef.current || gapRef.current !== gapPx) {
    gapRef.current = gapPx;
    engineRef.current = createChatVirtualizerEngine(gapPx);
  }
  return engineRef.current;
}

function measureSingleEntry(entry: ResizeObserverEntry, engine: ChatVirtualizerEngine): { delta: number; offsetTop: number } | null {
  const idx = Number((entry.target as HTMLElement).dataset.virtualIndex);
  if (!Number.isInteger(idx)) return null;
  const height = entry.borderBoxSize?.[0]?.blockSize ?? entry.contentRect.height;
  const res = engine.measureItem(idx, height);
  return Math.abs(res.delta) >= 0.5 ? res : null;
}

function measureObserverEntries(
  entries: readonly ResizeObserverEntry[],
  engine: ChatVirtualizerEngine,
  scrollEl: HTMLDivElement | null,
  isStickToBottom: () => boolean,
  compensateScrollTop: (delta: number) => void,
): boolean {
  let changed = false;
  let upperDeltaSum = 0;
  const scrollTop = scrollEl ? scrollEl.scrollTop : 0;
  const trackUpper = Boolean(scrollEl) && !isStickToBottom();
  for (const entry of entries) {
    const res = measureSingleEntry(entry, engine);
    if (!res) continue;
    changed = true;
    if (trackUpper && res.offsetTop < scrollTop) upperDeltaSum += res.delta;
  }
  if (trackUpper && Math.abs(upperDeltaSum) >= 0.5) compensateScrollTop(upperDeltaSum);
  return changed;
}

function pruneDisconnectedNodes(observed: Set<HTMLDivElement>, observer: ResizeObserver | null): void {
  for (const prev of observed) {
    if (!prev.isConnected) {
      observer?.unobserve(prev);
      observed.delete(prev);
    }
  }
}

function useVirtualObservers(params: {
  engine: ChatVirtualizerEngine;
  scrollRef: RefObject<HTMLDivElement | null>;
  scopeKey: string;
  isStickToBottom: () => boolean;
  compensateScrollTop: (delta: number) => void;
  scheduleRangeSync: () => void;
}) {
  const { engine, scrollRef, scopeKey, isStickToBottom, compensateScrollTop, scheduleRangeSync } = params;
  const rowObserverRef = useRef<ResizeObserver | null>(null);
  const observedNodesRef = useRef(new Set<HTMLDivElement>());

  useEffect(() => {
    if (typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver((entries) => {
      if (measureObserverEntries(entries, engine, scrollRef.current, isStickToBottom, compensateScrollTop)) scheduleRangeSync();
    });
    rowObserverRef.current = observer;
    pruneDisconnectedNodes(observedNodesRef.current, null);
    for (const node of observedNodesRef.current) observer.observe(node);
    return () => { observer.disconnect(); rowObserverRef.current = null; };
  }, [compensateScrollTop, engine, isStickToBottom, scheduleRangeSync, scrollRef]);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver(() => scheduleRangeSync());
    observer.observe(el);
    return () => observer.disconnect();
  }, [scheduleRangeSync, scrollRef, scopeKey]);

  return useCallback((node: HTMLDivElement | null): void | (() => void) => {
    pruneDisconnectedNodes(observedNodesRef.current, rowObserverRef.current);
    if (!node) return undefined;
    if (!observedNodesRef.current.has(node)) {
      observedNodesRef.current.add(node);
      rowObserverRef.current?.observe(node);
    }
    return () => {
      rowObserverRef.current?.unobserve(node);
      observedNodesRef.current.delete(node);
    };
  }, []);
}

const STICK_TRIM_HYSTERESIS_ROWS = 12;

function stabilizeStickyRange(
  prev: VirtualRangeResult,
  next: VirtualRangeResult,
  engine: ChatVirtualizerEngine,
  stickToBottom: boolean,
): VirtualRangeResult {
  const count = engine.getCount();
  if (!stickToBottom || count === 0) return next;
  const alreadyCoversBottom = prev.endIndex === count - 1 && next.endIndex === count - 1;
  const surplusTop = next.startIndex - prev.startIndex;
  if (alreadyCoversBottom && prev.startIndex >= 0 && surplusTop > 0 && surplusTop <= STICK_TRIM_HYSTERESIS_ROWS) {
    return {
      startIndex: prev.startIndex,
      endIndex: next.endIndex,
      paddingTop: engine.getOffsetForIndex(prev.startIndex),
      paddingBottom: 0,
      totalHeight: next.totalHeight,
    };
  }
  return next;
}

function useRangeSyncScheduler(
  engine: ChatVirtualizerEngine,
  isStickToBottom: () => boolean,
  computeCurrentRange: () => VirtualRangeResult,
  setRange: (updater: (prev: VirtualRangeResult) => VirtualRangeResult) => void,
) {
  const rafScheduledRef = useRef(false);
  return useCallback(() => {
    if (rafScheduledRef.current) return;
    rafScheduledRef.current = true;
    const commit = () => {
      rafScheduledRef.current = false;
      const rawNext = computeCurrentRange();
      startTransition(() => {
        setRange((prev) => {
          const next = stabilizeStickyRange(prev, rawNext, engine, isStickToBottom());
          return areRangesEqual(prev, next) ? prev : next;
        });
      });
    };
    if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') window.requestAnimationFrame(commit);
    else commit();
  }, [computeCurrentRange, engine, isStickToBottom, setRange]);
}

function isVirtualRangeStale(range: VirtualRangeResult, rowCount: number, scopeChanged: boolean, stickToBottom: boolean): boolean {
  if (scopeChanged || range.endIndex >= rowCount) return true;
  if (rowCount > 0 && range.endIndex < range.startIndex) return true;
  return stickToBottom && rowCount > 0 && range.endIndex !== rowCount - 1;
}

export function useChatVirtualizer(input: UseChatVirtualizerInput): UseChatVirtualizerResult {
  const { scopeKey, rows, scrollRef, gapPx, overscan = 8, isStickToBottom, compensateScrollTop, scrollToOffset } = input;
  const engine = useVirtualEngineInstance(gapPx);
  engine.sync(rows);
  const structureEpoch = engine.getBufferRefs().rebuildCount;

  const computeCurrentRange = useCallback((): VirtualRangeResult => {
    const stick = isStickToBottom();
    const { scrollTop, viewportHeight } = readViewportMetrics(scrollRef.current, scopeKey, stick);
    return engine.getVisibleRange(scrollTop, viewportHeight, overscan, stick);
  }, [engine, isStickToBottom, overscan, scopeKey, scrollRef]);

  const [range, setRange] = useState<VirtualRangeResult>(computeCurrentRange);
  const lastScopeRef = useRef(scopeKey);
  const effectiveRange = isVirtualRangeStale(range, rows.length, lastScopeRef.current !== scopeKey, isStickToBottom()) ? computeCurrentRange() : range;
  const scheduleRangeSync = useRangeSyncScheduler(engine, isStickToBottom, computeCurrentRange, setRange);
  useLayoutEffect(() => {
    const scopeChanged = lastScopeRef.current !== scopeKey;
    lastScopeRef.current = scopeKey;
    const rawNext = computeCurrentRange();
    setRange((prev) => {
      const next = scopeChanged ? rawNext : stabilizeStickyRange(prev, rawNext, engine, isStickToBottom());
      return areRangesEqual(prev, next) ? prev : next;
    });
  }, [computeCurrentRange, engine, isStickToBottom, scopeKey, structureEpoch]);

  const measureRowRef = useVirtualObservers({ engine, scrollRef, scopeKey, isStickToBottom, compensateScrollTop, scheduleRangeSync });
  const handleVirtualScroll = useCallback(() => {
    if (engine.getCount() <= SMALL_LIST_DIRECT_MOUNT_MAX) return;
    scheduleRangeSync();
  }, [engine, scheduleRangeSync]);

  const scrollToIndex = useCallback((index: number, align: VirtualScrollAlign = 'center') => {
    const el = scrollRef.current;
    if (!el) return;
    const targetTop = engine.getScrollTopForIndex(index, el.clientHeight, align);
    scrollToOffset(targetTop);
    const next = engine.getVisibleRange(targetTop, el.clientHeight, overscan, false);
    setRange((prev) => (areRangesEqual(prev, next) ? prev : next));
  }, [engine, overscan, scrollRef, scrollToOffset]);

  return { range: effectiveRange, handleVirtualScroll, scrollToIndex, measureRowRef };
}
