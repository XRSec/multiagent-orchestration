/**
 * Purpose: Zero-dependency dynamic-height virtualizer engine with prefix-sum offsets and O(log N) binary search.
 * Context: Tuned for WKWebView message streams: preserves measured heights across pagination prepends and computes upper-row scroll compensation.
 * Exports/Usage: Export ChatVirtualizerEngine, VirtualizerRowSpec, VirtualRangeResult, VirtualMeasureDelta, createChatVirtualizerEngine.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true).
 */

export interface VirtualizerRowSpec {
  readonly key: string;
  readonly estimateHeight: number;
}

export interface VirtualRangeResult {
  readonly startIndex: number;
  readonly endIndex: number;
  readonly paddingTop: number;
  readonly paddingBottom: number;
  readonly totalHeight: number;
}

export interface VirtualMeasureDelta {
  readonly delta: number;
  readonly offsetTop: number;
}

export type VirtualScrollAlign = 'start' | 'center' | 'end';

export interface VirtualizerBufferRefs {
  readonly keys: readonly string[];
  readonly sizes: Float64Array;
  readonly offsets: Float64Array;
  readonly rebuildCount: number;
}

export interface ChatVirtualizerEngine {
  sync(items: readonly VirtualizerRowSpec[]): void;
  measureItem(index: number, height: number): VirtualMeasureDelta;
  getVisibleRange(
    scrollTop: number,
    viewportHeight: number,
    overscan?: number,
    stickToBottom?: boolean,
    ssrTailCount?: number,
  ): VirtualRangeResult;
  getScrollTopForIndex(index: number, viewportHeight: number, align?: VirtualScrollAlign): number;
  getOffsetForIndex(index: number): number;
  getOffsetForKey(key: string): number | null;
  getTotalHeight(): number;
  getCount(): number;
  getBufferRefs(): VirtualizerBufferRefs;
}

interface EngineState {
  readonly gapPx: number;
  keys: string[];
  estimates: Float64Array;
  sizes: Float64Array;
  offsets: Float64Array;
  totalHeight: number;
  rebuildCount: number;
  readonly keyToIndex: Map<string, number>;
  readonly measuredByKey: Map<string, number>;
}

const DEFAULT_FALLBACK_VIEWPORT_PX = 800;
const MIN_ITEM_HEIGHT_PX = 1;

function findFirstVisibleIndex(offsets: Float64Array, sizes: Float64Array, count: number, scrollTop: number): number {
  let lo = 0;
  let hi = count - 1;
  let ans = count - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if (offsets[mid] + sizes[mid] > scrollTop) {
      ans = mid;
      hi = mid - 1;
    } else {
      lo = mid + 1;
    }
  }
  return ans;
}

function findLastVisibleIndex(offsets: Float64Array, count: number, startFrom: number, viewportBottom: number): number {
  let lo = startFrom;
  let hi = count - 1;
  let ans = startFrom;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if (offsets[mid] < viewportBottom) {
      ans = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return ans;
}

function clampHeight(height: number): number {
  if (!Number.isFinite(height)) return MIN_ITEM_HEIGHT_PX;
  return Math.max(MIN_ITEM_HEIGHT_PX, Math.round(height * 2) / 2);
}

function canFastSyncKeys(st: EngineState, items: readonly VirtualizerRowSpec[]): boolean {
  const n = items.length;
  if (n !== st.keys.length) return false;
  for (let i = 0; i < n; i += 1) {
    if (items[i].key !== st.keys[i]) return false;
  }
  return true;
}

function applyFastEstimateUpdates(st: EngineState, items: readonly VirtualizerRowSpec[]): void {
  const n = items.length;
  let cursor = 0;
  let dirty = false;
  for (let i = 0; i < n; i += 1) {
    const item = items[i];
    const nextEst = clampHeight(item.estimateHeight);
    if (!dirty && nextEst === st.estimates[i]) {
      cursor = st.offsets[i] + st.sizes[i] + (i < n - 1 ? st.gapPx : 0);
      continue;
    }
    dirty = true;
    st.estimates[i] = nextEst;
    if (!st.measuredByKey.has(item.key)) st.sizes[i] = nextEst;
    st.offsets[i] = cursor;
    cursor += st.sizes[i] + (i < n - 1 ? st.gapPx : 0);
  }
  if (dirty) st.totalHeight = cursor;
}

function syncEngineItems(st: EngineState, items: readonly VirtualizerRowSpec[]): void {
  if (canFastSyncKeys(st, items)) {
    applyFastEstimateUpdates(st, items);
    return;
  }
  const n = items.length;
  st.rebuildCount += 1;
  st.keys = new Array<string>(n);
  st.estimates = new Float64Array(n);
  st.sizes = new Float64Array(n);
  st.offsets = new Float64Array(n);
  st.keyToIndex.clear();
  let cursor = 0;
  for (let i = 0; i < n; i += 1) {
    const item = items[i];
    const est = clampHeight(item.estimateHeight);
    st.keys[i] = item.key;
    st.estimates[i] = est;
    st.keyToIndex.set(item.key, i);
    const h = st.measuredByKey.get(item.key) ?? est;
    st.sizes[i] = h;
    st.offsets[i] = cursor;
    cursor += h + (i < n - 1 ? st.gapPx : 0);
  }
  st.totalHeight = cursor;
  if (st.measuredByKey.size > n + 128) {
    for (const k of Array.from(st.measuredByKey.keys())) {
      if (!st.keyToIndex.has(k)) st.measuredByKey.delete(k);
    }
  }
}

function measureEngineItem(st: EngineState, index: number, height: number): VirtualMeasureDelta {
  if (index < 0 || index >= st.keys.length) return { delta: 0, offsetTop: 0 };
  const next = clampHeight(height);
  const offsetTop = st.offsets[index];
  const delta = next - st.sizes[index];
  if (Math.abs(delta) < 0.5) return { delta: 0, offsetTop };
  st.sizes[index] = next;
  st.measuredByKey.set(st.keys[index], next);
  for (let k = index + 1; k < st.keys.length; k += 1) st.offsets[k] += delta;
  st.totalHeight = Math.max(0, st.totalHeight + delta);
  return { delta, offsetTop };
}

export const SMALL_LIST_DIRECT_MOUNT_MAX = 24;

function computeEngineWindow(st: EngineState, scrollTop: number, viewportHeight: number, overscan: number): VirtualRangeResult {
  const count = st.keys.length;
  const vh = Math.max(1, viewportHeight);
  const maxScrollTop = Math.max(0, st.totalHeight - vh);
  const clampedTop = Math.max(0, Math.min(maxScrollTop, scrollTop));
  const first = findFirstVisibleIndex(st.offsets, st.sizes, count, clampedTop);
  const last = findLastVisibleIndex(st.offsets, count, first, clampedTop + vh);
  const startIndex = Math.max(0, first - overscan);
  const endIndex = Math.min(count - 1, last + overscan);
  const endBottom = st.offsets[endIndex] + st.sizes[endIndex];
  return {
    startIndex,
    endIndex,
    paddingTop: st.offsets[startIndex],
    paddingBottom: Math.max(0, st.totalHeight - endBottom),
    totalHeight: st.totalHeight,
  };
}

function resolveVisibleEngineRange(
  st: EngineState,
  scrollTop: number,
  viewportHeight: number,
  overscan: number,
  stickToBottom: boolean,
  ssrTailCount: number,
): VirtualRangeResult {
  const count = st.keys.length;
  if (count === 0) return { startIndex: 0, endIndex: -1, paddingTop: 0, paddingBottom: 0, totalHeight: 0 };
  if (viewportHeight <= 0) {
    if (count <= ssrTailCount) return { startIndex: 0, endIndex: count - 1, paddingTop: 0, paddingBottom: 0, totalHeight: st.totalHeight };
    if (stickToBottom) {
      const startIndex = Math.max(0, count - ssrTailCount);
      return { startIndex, endIndex: count - 1, paddingTop: st.offsets[startIndex], paddingBottom: 0, totalHeight: st.totalHeight };
    }
    return computeEngineWindow(st, scrollTop, DEFAULT_FALLBACK_VIEWPORT_PX, overscan);
  }
  if (count <= SMALL_LIST_DIRECT_MOUNT_MAX) {
    return { startIndex: 0, endIndex: count - 1, paddingTop: 0, paddingBottom: 0, totalHeight: st.totalHeight };
  }
  const effectiveTop = stickToBottom ? Math.max(0, st.totalHeight - viewportHeight) : scrollTop;
  return computeEngineWindow(st, effectiveTop, viewportHeight, overscan);
}

function resolveScrollTopForIndex(st: EngineState, index: number, viewportHeight: number, align: VirtualScrollAlign): number {
  if (st.keys.length === 0) return 0;
  const i = Math.max(0, Math.min(st.keys.length - 1, index));
  const vh = viewportHeight > 0 ? viewportHeight : DEFAULT_FALLBACK_VIEWPORT_PX;
  const maxTop = Math.max(0, st.totalHeight - vh);
  const rawTop = align === 'start' ? st.offsets[i] : align === 'end' ? st.offsets[i] + st.sizes[i] - vh : st.offsets[i] - (vh - st.sizes[i]) / 2;
  return Math.max(0, Math.min(maxTop, rawTop));
}

export function createChatVirtualizerEngine(gapPx = 22): ChatVirtualizerEngine {
  const st: EngineState = {
    gapPx, keys: [], estimates: new Float64Array(0), sizes: new Float64Array(0), offsets: new Float64Array(0),
    totalHeight: 0, rebuildCount: 0, keyToIndex: new Map(), measuredByKey: new Map(),
  };
  return {
    sync: (items) => syncEngineItems(st, items),
    measureItem: (index, height) => measureEngineItem(st, index, height),
    getVisibleRange: (top, vh, overscan = 4, stick = true, ssrTail = 24) =>
      resolveVisibleEngineRange(st, top, vh, overscan, stick, ssrTail),
    getScrollTopForIndex: (index, vh, align = 'center') => resolveScrollTopForIndex(st, index, vh, align),
    getOffsetForIndex: (index) => (index >= 0 && index < st.offsets.length ? st.offsets[index] : 0),
    getOffsetForKey: (key) => { const idx = st.keyToIndex.get(key); return idx !== undefined ? st.offsets[idx] : null; },
    getTotalHeight: () => st.totalHeight,
    getCount: () => st.keys.length,
    getBufferRefs: () => ({ keys: st.keys, sizes: st.sizes, offsets: st.offsets, rebuildCount: st.rebuildCount }),
  };
}
