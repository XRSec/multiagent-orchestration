/**
 * Purpose: External reactive store bridging flat 2-pane split state with daemonStore, scopeMemoryLru, and composerQuoteStore.
 * Context: Maintains the Core Invariant (daemonStore.activeConversationId === focused pane's owning conversationId) for A-210.
 * Exports/Usage: Export splitPaneStore, createSplitPaneStore, useSplitPaneState, useSplitViewportEligible, and SplitPaneStore.
 * Prerequisites: React 19, ./daemonStore.ts, ./splitPaneModel.ts, ./scopeMemoryLru.ts, ../features/composer/composerQuoteStore.ts.
 */
import { useSyncExternalStore } from 'react';
import { toScopeKey, type SubagentPaneEntry } from '../types/index.ts';
import { registerDefaultQuoteScopeProvider } from '../features/composer/composerQuoteStore.ts';
import { registerSplitNotificationSelector } from '../utils/notificationNavigation.ts';
import { daemonStore, getDaemonStoreNavCapability, type DaemonStore } from './daemonStore.ts';
import { evictInactiveScopeMemory, registerExtraProtectedScopesProvider } from './scopeMemoryLru.ts';
import {
  SPLIT_PANE_MIN_VIEWPORT_WIDTH, SPLIT_PANE_RATIO_DEFAULT, applyCloseSplitSlot, applyFocusSplitSlot,
  applyOpenConversationInSplit, applyOpenSubagentInSplit, applyReconcileSplitWithConversations,
  applySelectConversationFromSidebar, applySetSplitRatio, applySwapSplitPanes, clampSplitRatio,
  createInitialSplitPaneState, getConversationSplitSlot, getFocusedConversationId, getVisibleConversationIds,
  isSplitActive, registerSplitVisibilityProvider, type SplitPaneState, type SplitSlot,
} from './splitPaneModel.ts';

export const SPLIT_PANE_RATIO_STORAGE_KEY = 'mbot:split-pane-ratio:v1';

export interface SplitHookOptions { readonly disabled?: boolean }

export interface SplitPaneStore {
  getState(): SplitPaneState;
  subscribe(listener: () => void): () => void;
  getVisibleConversationIds(): string[];
  getFocusedConversationId(): string | null;
  isSplitActive(): boolean;
  openConversationInSplit(targetConvId: string, preferredSlot?: SplitSlot): Promise<void>;
  openSubagentInRightSplit(parentConvId: string, entryOrLineage: SubagentPaneEntry | readonly SubagentPaneEntry[]): void;
  promoteRightSubagentToFullPage(): Promise<void>;
  moveFullPageSubagentToRightSplit(): void;
  selectConversationRespectingSplit(targetConvId: string): Promise<'focus_existing' | 'replace_focused' | 'single_select'>;
  focusSlot(slot: SplitSlot): Promise<void>;
  swapPanes(): void;
  closeSlot(slot: SplitSlot): Promise<void>;
  setLeftRatio(ratio: number): void;
  reconcileWithConversations(validConversationIds: ReadonlySet<string>): void;
  reset(): void;
  dispose(): void;
}

export interface CreateSplitPaneStoreOptions { readonly daemonStore?: DaemonStore; readonly bindGlobalBridges?: boolean }
interface StoreInternalCtx {
  getState: () => SplitPaneState; setState: (next: SplitPaneState) => void;
  getTargetDaemon: () => DaemonStore; ensureBound: () => void; syncFocus: (convId: string | null, hydrate: boolean) => void;
}

function getSafeStorage(): Storage | null {
  if (typeof globalThis.window === 'undefined') {
    const desc = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
    if (!desc || !('value' in desc)) return null;
  }
  try { return globalThis.localStorage ?? null; } catch { return null; }
}

const readStoredSplitRatio = (): number => {
  const raw = getSafeStorage()?.getItem(SPLIT_PANE_RATIO_STORAGE_KEY);
  return raw ? clampSplitRatio(Number(raw)) : SPLIT_PANE_RATIO_DEFAULT;
};

const writeStoredSplitRatio = (ratio: number): void =>
  getSafeStorage()?.setItem(SPLIT_PANE_RATIO_STORAGE_KEY, String(clampSplitRatio(ratio)));

function createDebouncedRatioWriter() {
  let timer: ReturnType<typeof setTimeout> | null = null, pending: number | null = null, boundWin: Window | null = null;
  const clearTimer = (): void => { if (timer !== null) { globalThis.clearTimeout(timer); timer = null; } };
  const unbind = (): void => {
    if (!boundWin) return;
    boundWin.removeEventListener?.('pagehide', flush);
    boundWin.removeEventListener?.('beforeunload', flush);
    boundWin = null;
  };
  const flush = (): void => { clearTimer(); if (pending !== null) { writeStoredSplitRatio(pending); pending = null; } unbind(); };
  const cancel = (): void => { clearTimer(); pending = null; unbind(); };
  const schedule = (ratio: number): void => {
    if (typeof globalThis.window === 'undefined') { writeStoredSplitRatio(ratio); return; }
    pending = ratio;
    clearTimer();
    if (!boundWin) { boundWin = globalThis.window; boundWin.addEventListener?.('pagehide', flush); boundWin.addEventListener?.('beforeunload', flush); }
    timer = globalThis.setTimeout(flush, 150);
  };
  return { schedule, flush, cancel };
}

function buildProtectedScopes(state: SplitPaneState) {
  if (!isSplitActive(state)) return {};
  const conversationIds = getVisibleConversationIds(state);
  return { conversationIds, scopeKeys: conversationIds.map((id) => toScopeKey(id, null)) };
}

function resolveDefaultQuoteScope(state: SplitPaneState, ds: DaemonStore): string | null {
  const dsState = ds.getState();
  const focusedId = isSplitActive(state) ? getFocusedConversationId(state) : dsState.activeConversationId;
  if (!focusedId) return null;
  const threadId = dsState.activeConversationId === focusedId ? dsState.activeThreadId : null;
  return toScopeKey(focusedId, threadId);
}

function syncDaemonActiveConversation(ds: DaemonStore, convId: string | null, hydrate: boolean): void {
  if (!convId) return;
  const nav = getDaemonStoreNavCapability(ds);
  const cur = ds.getState();
  if (nav) {
    if (cur.activeConversationId !== convId || cur.activeThreadId !== null || cur.activeNav !== 'chat') {
      nav.setState((prev) => evictInactiveScopeMemory({
        ...prev, activeNav: 'chat', activeConversationId: convId, activeThreadId: null,
      }, toScopeKey(convId, null)));
    }
    if (hydrate) void nav.loadConversationScope(convId).catch(() => undefined);
    return;
  }
  if (cur.activeConversationId !== convId) void ds.selectConversation(convId).catch(() => undefined);
}

function buildSubagentSplitActions(ctx: StoreInternalCtx): Pick<
  SplitPaneStore,
  'openSubagentInRightSplit' | 'promoteRightSubagentToFullPage' | 'moveFullPageSubagentToRightSplit'
> {
  return {
    openSubagentInRightSplit(parentConvId, entryOrLineage) {
      ctx.ensureBound();
      const next = applyOpenSubagentInSplit(ctx.getState(), parentConvId, entryOrLineage);
      if (next === ctx.getState()) return;
      ctx.setState(next);
      const ds = ctx.getTargetDaemon();
      if (ds.getState().openSubagentPanes.length > 0) ds.clearSubagentPanes();
      ctx.syncFocus(getFocusedConversationId(next), false);
    },
    async promoteRightSubagentToFullPage() {
      ctx.ensureBound();
      const cur = ctx.getState();
      if (!isSplitActive(cur) || cur.rightPane?.kind !== 'subagent') return;
      const { parentConversationId, lineage } = cur.rightPane;
      ctx.setState(applyCloseSplitSlot(cur, 'right'));
      const ds = ctx.getTargetDaemon();
      await ds.selectConversation(parentConversationId).catch(() => undefined);
      for (const entry of lineage) ds.openSubagentPane(entry);
    },
    moveFullPageSubagentToRightSplit() {
      ctx.ensureBound();
      const ds = ctx.getTargetDaemon(), dsState = ds.getState(), panes = dsState.openSubagentPanes;
      const parentConvId = panes[0]?.conversationId || dsState.activeConversationId;
      if (panes.length === 0 || !parentConvId) return;
      ds.clearSubagentPanes();
      commitTransition(ctx, applyOpenSubagentInSplit(ctx.getState(), parentConvId, panes), false);
    },
  };
}

function commitTransition(ctx: StoreInternalCtx, next: SplitPaneState, hydrate: boolean, clearSubagents = false): void {
  if (next === ctx.getState()) return;
  if (clearSubagents && ctx.getTargetDaemon().getState().openSubagentPanes.length > 0) ctx.getTargetDaemon().clearSubagentPanes();
  ctx.setState(next);
  ctx.syncFocus(getFocusedConversationId(next), hydrate);
}

function buildNavigationSplitActions(ctx: StoreInternalCtx): Pick<
  SplitPaneStore,
  'openConversationInSplit' | 'selectConversationRespectingSplit' | 'focusSlot' | 'swapPanes' | 'closeSlot'
> {
  return {
    async openConversationInSplit(targetConvId, preferredSlot) {
      ctx.ensureBound();
      commitTransition(ctx, applyOpenConversationInSplit(ctx.getState(), ctx.getTargetDaemon().getState().activeConversationId, targetConvId, preferredSlot), true, true);
    },
    async selectConversationRespectingSplit(targetConvId) {
      ctx.ensureBound();
      const ds = ctx.getTargetDaemon();
      const { nextState, action } = applySelectConversationFromSidebar(ctx.getState(), ds.getState().activeConversationId, targetConvId);
      if (action === 'single_select') { await ds.selectConversation(targetConvId).catch(() => undefined); return action; }
      ctx.setState(nextState);
      ctx.syncFocus(getFocusedConversationId(nextState), true);
      return action;
    },
    async focusSlot(slot) { ctx.ensureBound(); commitTransition(ctx, applyFocusSplitSlot(ctx.getState(), slot), true); },
    swapPanes() { ctx.ensureBound(); commitTransition(ctx, applySwapSplitPanes(ctx.getState()), false); },
    async closeSlot(slot) { ctx.ensureBound(); commitTransition(ctx, applyCloseSplitSlot(ctx.getState(), slot), false); },
  };
}

function reconcileActiveConv(next: SplitPaneState, activeId: string | null): SplitPaneState {
  if (!activeId || !isSplitActive(next) || activeId === getFocusedConversationId(next)) return next;
  return applySelectConversationFromSidebar(next, getFocusedConversationId(next), activeId).nextState;
}

function createDaemonChangeHandler(ctx: StoreInternalCtx, isSyncing: () => boolean) {
  let prevConvs: ReturnType<DaemonStore['getState']>['conversations'] = [];
  let prevActiveId: string | null = null;
  const seed = (ds: DaemonStore): void => {
    const snap = ds.getState();
    prevConvs = snap.conversations;
    prevActiveId = snap.activeConversationId;
  };
  const onChange = (): void => {
    if (isSyncing()) return;
    const snap = ctx.getTargetDaemon().getState();
    let next = ctx.getState();
    if (snap.conversations !== prevConvs && (snap.conversations.length > 0 || prevConvs.length > 0)) {
      prevConvs = snap.conversations;
      next = applyReconcileSplitWithConversations(next, new Set(snap.conversations.filter((c) => !c.trashedAt).map((c) => c.id)));
    }
    if (snap.activeConversationId !== prevActiveId) {
      prevActiveId = snap.activeConversationId;
      next = reconcileActiveConv(next, snap.activeConversationId);
    }
    if (next === ctx.getState()) return;
    ctx.setState(next);
    const targetFocus = getFocusedConversationId(next);
    if (targetFocus && targetFocus !== snap.activeConversationId) ctx.syncFocus(targetFocus, false);
  };
  return { seed, onChange };
}

function bindGlobalSplitBridges(ctx: StoreInternalCtx, selectSplit: SplitPaneStore['selectConversationRespectingSplit']): Array<() => void> {
  const bridges = [
    registerExtraProtectedScopesProvider(() => buildProtectedScopes(ctx.getState())),
    registerDefaultQuoteScopeProvider(() => resolveDefaultQuoteScope(ctx.getState(), ctx.getTargetDaemon())),
    registerSplitVisibilityProvider(() => (isSplitActive(ctx.getState()) ? getVisibleConversationIds(ctx.getState()) : [])),
    registerSplitNotificationSelector((convId) => {
      if (getConversationSplitSlot(ctx.getState(), convId) !== null) void selectSplit(convId);
    }),
  ];
  queueMicrotask(ctx.ensureBound);
  return bridges;
}

export function createSplitPaneStore(options?: CreateSplitPaneStoreOptions): SplitPaneStore {
  let state = createInitialSplitPaneState(readStoredSplitRatio());
  const listeners = new Set<() => void>();
  const getTargetDaemon = (): DaemonStore => options?.daemonStore ?? daemonStore;
  let unsubDaemon: (() => void) | null = null;
  let syncing = false;
  const setState = (next: SplitPaneState): void => {
    if (next === state) return;
    state = next;
    for (const listener of listeners) listener();
  };
  const syncFocus = (convId: string | null, hydrate: boolean): void => {
    syncing = true;
    try { syncDaemonActiveConversation(getTargetDaemon(), convId, hydrate); } finally { syncing = false; }
  };
  const ctx: StoreInternalCtx = {
    getState: () => state, setState, getTargetDaemon, syncFocus,
    ensureBound: () => {
      if (unsubDaemon) return;
      const ds = getTargetDaemon();
      handler.seed(ds);
      unsubDaemon = ds.subscribe(handler.onChange);
    },
  };
  const handler = createDaemonChangeHandler(ctx, () => syncing);
  const ratioWriter = createDebouncedRatioWriter();
  const navActions = buildNavigationSplitActions(ctx);
  let unsubBridges = options?.bindGlobalBridges ? bindGlobalSplitBridges(ctx, navActions.selectConversationRespectingSplit) : [];
  return {
    getState: () => state,
    subscribe(listener) { ctx.ensureBound(); listeners.add(listener); return () => listeners.delete(listener); },
    getVisibleConversationIds: () => getVisibleConversationIds(state),
    getFocusedConversationId: () => getFocusedConversationId(state),
    isSplitActive: () => isSplitActive(state),
    ...navActions,
    ...buildSubagentSplitActions(ctx),
    setLeftRatio(ratio) {
      const next = applySetSplitRatio(state, ratio);
      if (next !== state) { ratioWriter.schedule(next.leftRatio); setState(next); }
    },
    reconcileWithConversations(validIds) {
      ctx.ensureBound();
      const next = applyReconcileSplitWithConversations(state, validIds);
      if (next !== state) { setState(next); syncFocus(getFocusedConversationId(next), false); }
    },
    reset: () => { ratioWriter.cancel(); setState(createInitialSplitPaneState(readStoredSplitRatio())); },
    dispose() { ratioWriter.flush(); unsubDaemon?.(); unsubDaemon = null; for (const u of unsubBridges) u(); unsubBridges = []; },
  };
}

export const splitPaneStore = createSplitPaneStore({ bindGlobalBridges: true });

const noopSubscribe = (): (() => void) => () => {};
const DISABLED_SPLIT_STATE = createInitialSplitPaneState();
const getDisabledSplitState = (): SplitPaneState => DISABLED_SPLIT_STATE;
const getTrueSnapshot = (): boolean => true;

export function useSplitPaneState(store: SplitPaneStore = splitPaneStore, options?: SplitHookOptions): SplitPaneState {
  const sub = options?.disabled ? noopSubscribe : store.subscribe;
  const snap = options?.disabled ? getDisabledSplitState : store.getState;
  return useSyncExternalStore(sub, snap, snap);
}

interface ViewportEntry {
  readonly minWidth: number; matches: boolean; readonly listeners: Set<() => void>;
  cleanup: (() => void) | null; readonly subscribe: (listener: () => void) => () => void; readonly getSnapshot: () => boolean;
}
const viewportEntries = new Map<number, ViewportEntry>();
const readFallbackEligible = (minWidth: number): boolean =>
  typeof window === 'undefined' || typeof window.innerWidth !== 'number' || !Number.isFinite(window.innerWidth) || window.innerWidth >= minWidth;
const readViewportMatches = (minWidth: number): boolean =>
  typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    ? Boolean(window.matchMedia(`(min-width: ${minWidth}px)`).matches)
    : readFallbackEligible(minWidth);

function notifyViewportListeners(entry: ViewportEntry, next: boolean): void {
  if (next === entry.matches) return;
  entry.matches = next;
  for (const listener of entry.listeners) listener();
}

function attachViewportListener(entry: ViewportEntry): void {
  if (typeof window === 'undefined' || entry.cleanup) return;
  if (typeof window.matchMedia === 'function') {
    const mql = window.matchMedia(`(min-width: ${entry.minWidth}px)`);
    entry.matches = Boolean(mql.matches);
    const onChange = (ev?: MediaQueryListEvent): void => notifyViewportListeners(entry, ev ? Boolean(ev.matches) : Boolean(mql.matches));
    mql.addEventListener?.('change', onChange);
    entry.cleanup = () => { mql.removeEventListener?.('change', onChange); entry.cleanup = null; };
    return;
  }
  entry.matches = readFallbackEligible(entry.minWidth);
  const onResize = (): void => notifyViewportListeners(entry, readFallbackEligible(entry.minWidth));
  window.addEventListener?.('resize', onResize);
  entry.cleanup = () => { window.removeEventListener?.('resize', onResize); entry.cleanup = null; };
}

function getViewportEntry(minWidth: number): ViewportEntry {
  const existing = viewportEntries.get(minWidth);
  if (existing) return existing;
  const listeners = new Set<() => void>();
  const entry: ViewportEntry = {
    minWidth, matches: readViewportMatches(minWidth), listeners, cleanup: null,
    subscribe(listener) {
      listeners.add(listener);
      if (listeners.size === 1) attachViewportListener(entry);
      return () => { listeners.delete(listener); if (listeners.size === 0) entry.cleanup?.(); };
    },
    getSnapshot: () => (entry.cleanup ? entry.matches : readViewportMatches(minWidth)),
  };
  viewportEntries.set(minWidth, entry);
  return entry;
}

export function useSplitViewportEligible(minWidth = SPLIT_PANE_MIN_VIEWPORT_WIDTH, options?: SplitHookOptions): boolean {
  const entry = getViewportEntry(minWidth);
  const sub = options?.disabled ? noopSubscribe : entry.subscribe;
  const snap = options?.disabled ? getTrueSnapshot : entry.getSnapshot;
  return useSyncExternalStore(sub, snap, getTrueSnapshot);
}
