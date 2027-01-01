/**
 * Purpose: Pure reactive drag store, drop-zone geometry solver, and pointer-event session runner for T3-Code-style drag-to-split.
 * Context: Uses desktop Pointer Events (6px threshold) so drag-to-split never conflicts with HTML5 file DnD or virtualized rows.
 * Exports/Usage: Export splitDragStore, resolveSplitDropZone, executeSplitDrop, beginSplitPointerDrag, and React store hooks.
 * Prerequisites: React 19, ../../store/daemonStore.ts, ../../store/splitPaneModel.ts, ../../store/splitPaneStore.ts.
 */
import { useSyncExternalStore } from 'react';
import { daemonStore, type DaemonStore } from '../../store/daemonStore.ts';
import { getConversationSplitSlot, isSplitActive, type SplitPaneState, type SplitSlot } from '../../store/splitPaneModel.ts';
import { splitPaneStore, type SplitPaneStore } from '../../store/splitPaneStore.ts';
import type { SubagentPaneEntry } from '../../types/index.ts';

export const SPLIT_DRAG_THRESHOLD_PX = 6;

export type SplitDragPayload =
  | { readonly kind: 'conversation'; readonly conversationId: string; readonly title: string }
  | { readonly kind: 'subagent'; readonly parentConversationId: string; readonly lineage: readonly SubagentPaneEntry[]; readonly title: string }
  | { readonly kind: 'pane-header'; readonly sourceSlot: SplitSlot; readonly conversationId: string; readonly title: string };

export type SplitDropZone =
  | 'split-left' | 'split-right' | 'replace-left' | 'replace-right'
  | 'swap-left' | 'swap-right' | 'focus-left' | 'focus-right'
  | 'subagent-right' | 'same-conversation';

export interface SplitDragState {
  readonly active: boolean;
  readonly payload: SplitDragPayload | null;
  readonly clientX: number;
  readonly clientY: number;
  readonly hoverZone: SplitDropZone | null;
}

export interface SplitDropRect {
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
}

export interface ResolveSplitDropZoneParams {
  readonly rect: SplitDropRect | null | undefined;
  readonly clientX: number;
  readonly clientY: number;
  readonly splitState: SplitPaneState;
  readonly activeConversationId: string | null;
  readonly payload: SplitDragPayload | null;
}

export interface SplitDragStore {
  getState(): SplitDragState;
  getActiveSourceKey(): string | null;
  subscribe(listener: () => void): () => void;
  startDrag(payload: SplitDragPayload, clientX: number, clientY: number, hoverZone: SplitDropZone | null): void;
  updateDrag(clientX: number, clientY: number, hoverZone: SplitDropZone | null): void;
  endDrag(): void;
}

export interface SplitPointerDownEventLike {
  readonly button: number;
  readonly pointerType?: string;
  readonly clientX: number;
  readonly clientY: number;
  readonly metaKey?: boolean;
  readonly ctrlKey?: boolean;
  readonly shiftKey?: boolean;
  readonly altKey?: boolean;
  readonly target: EventTarget | null;
}

export interface BeginSplitPointerDragOptions {
  readonly viewportEligible: boolean;
  readonly multiSelectActive?: boolean;
  readonly dragStore?: SplitDragStore;
  readonly splitStore?: Pick<SplitPaneStore, 'getState' | 'openConversationInSplit' | 'openSubagentInRightSplit' | 'focusSlot' | 'swapPanes'>;
  readonly daemon?: Pick<DaemonStore, 'getState'>;
  readonly getTargetRect?: () => SplitDropRect | null;
}

const IDLE_DRAG_STATE: SplitDragState = { active: false, payload: null, clientX: 0, clientY: 0, hoverZone: null };
const BLOCKED_DRAG_SELECTOR = [
  '.mbot-conv-actions', '.mbot-conv-sub-badge--interactive', '.mbot-subagent-count-btn',
  '.mbot-subagent-tree__fullpage-btn', '.mbot-split-pane__actions', '.mbot-split-pane-header__actions',
  '[data-split-pane-no-focus]', '[data-split-drag-ignore]', 'input', 'textarea', 'select',
].join(', ');

export function getSplitDragSourceKey(payload: SplitDragPayload | null): string | null {
  if (!payload) return null;
  if (payload.kind === 'conversation') return `conv:${payload.conversationId}`;
  if (payload.kind === 'pane-header') return `pane:${payload.sourceSlot}:${payload.conversationId}`;
  const tail = payload.lineage[payload.lineage.length - 1];
  return `sub:${payload.parentConversationId}:${tail?.paneId ?? tail?.rootToolCallId ?? ''}`;
}

export function isBlockedSplitDragTarget(target: EventTarget | null): boolean {
  if (!target || typeof (target as Element).closest !== 'function') return false;
  return Boolean((target as Element).closest(BLOCKED_DRAG_SELECTOR));
}

function isPointInRect(rect: SplitDropRect, clientX: number, clientY: number): boolean {
  return clientX >= rect.left && clientX <= rect.left + rect.width && clientY >= rect.top && clientY <= rect.top + rect.height;
}

function isValidDropRect(rect: SplitDropRect): boolean {
  return rect.width > 0 && rect.height > 0;
}

function resolveActiveSplitConversationZone(
  rect: SplitDropRect,
  clientX: number,
  splitState: SplitPaneState,
  conversationId: string,
): SplitDropZone {
  const hoveredSlot: SplitSlot = clientX < rect.left + rect.width * splitState.leftRatio ? 'left' : 'right';
  const existingSlot = getConversationSplitSlot(splitState, conversationId);
  if (existingSlot === null) return hoveredSlot === 'left' ? 'replace-left' : 'replace-right';
  if (existingSlot === hoveredSlot) return hoveredSlot === 'left' ? 'focus-left' : 'focus-right';
  if (splitState.rightPane?.kind === 'conversation') return hoveredSlot === 'left' ? 'swap-left' : 'swap-right';
  return existingSlot === 'left' ? 'focus-left' : 'focus-right';
}

function resolvePaneHeaderZone(rect: SplitDropRect, clientX: number, splitState: SplitPaneState, sourceSlot: SplitSlot): SplitDropZone | null {
  if (!isSplitActive(splitState) || splitState.rightPane?.kind !== 'conversation') return null;
  const hoveredSlot: SplitSlot = clientX < rect.left + rect.width * splitState.leftRatio ? 'left' : 'right';
  if (hoveredSlot === sourceSlot) return null;
  return hoveredSlot === 'left' ? 'swap-left' : 'swap-right';
}

export function resolveSplitDropZone(params: ResolveSplitDropZoneParams): SplitDropZone | null {
  const { rect, clientX, clientY, splitState, activeConversationId, payload } = params;
  if (!rect || !payload) return null;
  if (!isValidDropRect(rect) || !isPointInRect(rect, clientX, clientY)) return null;
  if (payload.kind === 'subagent') return 'subagent-right';
  if (payload.kind === 'pane-header') return resolvePaneHeaderZone(rect, clientX, splitState, payload.sourceSlot);
  if (isSplitActive(splitState)) return resolveActiveSplitConversationZone(rect, clientX, splitState, payload.conversationId);
  if (payload.conversationId === activeConversationId) return 'same-conversation';
  return clientX < rect.left + rect.width / 2 ? 'split-left' : 'split-right';
}

const FOCUS_DROP_ZONES = new Set<SplitDropZone>(['focus-left', 'focus-right']);
const HEADER_SWAP_ZONES = new Set<SplitDropZone>(['swap-left', 'swap-right']);

function executeSubagentDrop(
  payload: Extract<SplitDragPayload, { kind: 'subagent' }>,
  zone: SplitDropZone,
  store: Pick<SplitPaneStore, 'openSubagentInRightSplit'>,
): boolean {
  if (zone !== 'subagent-right') return false;
  store.openSubagentInRightSplit(payload.parentConversationId, payload.lineage);
  return true;
}

function executeHeaderDrop(
  zone: SplitDropZone,
  store: Pick<SplitPaneStore, 'swapPanes'>,
): boolean {
  if (!HEADER_SWAP_ZONES.has(zone)) return false;
  store.swapPanes();
  return true;
}

function getConversationDropSlot(zone: SplitDropZone): SplitSlot {
  return zone === 'split-left' || zone === 'replace-left' || zone === 'swap-left' ? 'left' : 'right';
}

export function executeSplitDrop(
  payload: SplitDragPayload | null,
  zone: SplitDropZone | null,
  store: Pick<SplitPaneStore, 'openConversationInSplit' | 'openSubagentInRightSplit' | 'focusSlot' | 'swapPanes'> = splitPaneStore,
): boolean {
  if (!payload || !zone || zone === 'same-conversation') return false;
  if (payload.kind === 'subagent') return executeSubagentDrop(payload, zone, store);
  if (payload.kind === 'pane-header') return executeHeaderDrop(zone, store);
  if (FOCUS_DROP_ZONES.has(zone)) {
    void store.focusSlot(zone === 'focus-left' ? 'left' : 'right');
    return true;
  }
  void store.openConversationInSplit(payload.conversationId, getConversationDropSlot(zone));
  return true;
}

export function resolveSplitDropContainerRect(layoutEl?: { getBoundingClientRect?: () => SplitDropRect } | null): SplitDropRect | null {
  if (layoutEl && typeof layoutEl.getBoundingClientRect === 'function') return layoutEl.getBoundingClientRect();
  if (typeof document === 'undefined' || typeof document.querySelector !== 'function') return null;
  const target =
    document.querySelector('.mbot-shell__workspace > .mbot-shell__center') ??
    document.querySelector('[data-testid="split-workspace-layout"]') ??
    document.querySelector('.mbot-shell__center');
  if (!target || typeof target.getBoundingClientRect !== 'function') return null;
  return target.getBoundingClientRect();
}

export function createSplitDragStore(): SplitDragStore {
  let state: SplitDragState = IDLE_DRAG_STATE;
  const listeners = new Set<() => void>();
  const emit = (): void => { for (const l of listeners) l(); };
  return {
    getState: () => state,
    getActiveSourceKey: () => (state.active ? getSplitDragSourceKey(state.payload) : null),
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    startDrag(payload, clientX, clientY, hoverZone) {
      state = { active: true, payload, clientX, clientY, hoverZone };
      emit();
    },
    updateDrag(clientX, clientY, hoverZone) {
      if (!state.active) return;
      if (state.clientX === clientX && state.clientY === clientY && state.hoverZone === hoverZone) return;
      state = { ...state, clientX, clientY, hoverZone };
      emit();
    },
    endDrag() {
      if (!state.active && state.payload === null) return;
      state = IDLE_DRAG_STATE;
      emit();
    },
  };
}

export const splitDragStore = createSplitDragStore();

export function useSplitDragState(store: SplitDragStore = splitDragStore): SplitDragState {
  return useSyncExternalStore(store.subscribe, store.getState, store.getState);
}

export function useSplitDragActive(store: SplitDragStore = splitDragStore): boolean {
  const getActive = (): boolean => store.getState().active;
  return useSyncExternalStore(store.subscribe, getActive, getActive);
}

export function useIsSplitDragSource(sourceKey: string | null, store: SplitDragStore = splitDragStore): boolean {
  const getMatch = (): boolean => Boolean(sourceKey && store.getActiveSourceKey() === sourceKey);
  return useSyncExternalStore(store.subscribe, getMatch, getMatch);
}

function installOneShotClickSuppressor(): void {
  if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const cleanup = (): void => {
    window.removeEventListener('click', suppressClick, true);
    if (timer !== undefined) globalThis.clearTimeout(timer);
  };
  const suppressClick = (clickEv: Event): void => {
    clickEv.preventDefault?.();
    clickEv.stopPropagation?.();
    cleanup();
  };
  window.addEventListener('click', suppressClick, true);
  timer = globalThis.setTimeout(cleanup, 0);
}

function setBodyDragStyles(active: boolean, prev: { userSelect: string; cursor: string }): void {
  const body = typeof document !== 'undefined' ? document.body : null;
  if (!body?.style) return;
  body.style.userSelect = active ? 'none' : prev.userSelect;
  body.style.cursor = active ? 'grabbing' : prev.cursor;
}

let activeSessionCancel: (() => void) | null = null;

function canStartSplitPointerDrag(event: SplitPointerDownEventLike, options: BeginSplitPointerDragOptions): boolean {
  if (!options.viewportEligible || options.multiSelectActive || typeof window === 'undefined') return false;
  if (event.button !== 0 || event.pointerType === 'touch') return false;
  if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return false;
  return !isBlockedSplitDragTarget(event.target);
}

function attachDragWindowListeners(
  handlers: {
    onMove: (ev: { clientX: number; clientY: number }) => void;
    onUp: (ev: { clientX: number; clientY: number }) => void;
    onCancel: () => void;
    onKeyDown: (ev: { key: string; preventDefault?: () => void; stopPropagation?: () => void }) => void;
    onVisibility: () => void;
  },
  attach: boolean,
): void {
  const fn = attach ? 'addEventListener' : 'removeEventListener';
  window[fn]('pointermove', handlers.onMove as unknown as EventListener);
  window[fn]('pointerup', handlers.onUp as unknown as EventListener);
  window[fn]('pointercancel', handlers.onCancel);
  window[fn]('blur', handlers.onCancel);
  window[fn]('keydown', handlers.onKeyDown as unknown as EventListener, true);
  if (typeof document !== 'undefined') document[fn]?.('visibilitychange', handlers.onVisibility);
}

function readPrevBodyStyles(): { userSelect: string; cursor: string } {
  const style = typeof document !== 'undefined' ? document.body?.style : null;
  return { userSelect: style?.userSelect ?? '', cursor: style?.cursor ?? '' };
}

interface PointerSessionParams {
  readonly startX: number;
  readonly startY: number;
  readonly prevBody: { userSelect: string; cursor: string };
  readonly payload: SplitDragPayload;
  readonly dragStore: SplitDragStore;
  readonly splitStore: Pick<SplitPaneStore, 'getState' | 'openConversationInSplit' | 'openSubagentInRightSplit' | 'focusSlot' | 'swapPanes'>;
  readonly daemon: Pick<DaemonStore, 'getState'>;
  readonly getRect: () => SplitDropRect | null;
}

function createPointerSession(params: PointerSessionParams) {
  const { startX, startY, prevBody, payload, dragStore, splitStore, daemon, getRect } = params;
  let activated = false;
  let cleaned = false;
  const resolveZone = (x: number, y: number) => resolveSplitDropZone({
    rect: getRect(), clientX: x, clientY: y, splitState: splitStore.getState(),
    activeConversationId: daemon.getState().activeConversationId, payload,
  });
  const cleanup = (): void => {
    if (cleaned) return;
    cleaned = true;
    activeSessionCancel = null;
    attachDragWindowListeners(handlers, false);
    if (activated) setBodyDragStyles(false, prevBody);
    dragStore.endDrag();
  };
  const handlers = {
    onMove: (ev: { clientX: number; clientY: number }): void => {
      if (!activated) {
        const dx = ev.clientX - startX, dy = ev.clientY - startY;
        if (dx * dx + dy * dy < SPLIT_DRAG_THRESHOLD_PX * SPLIT_DRAG_THRESHOLD_PX) return;
        activated = true;
        window.getSelection?.()?.removeAllRanges?.();
        setBodyDragStyles(true, prevBody);
        dragStore.startDrag(payload, ev.clientX, ev.clientY, resolveZone(ev.clientX, ev.clientY));
        return;
      }
      dragStore.updateDrag(ev.clientX, ev.clientY, resolveZone(ev.clientX, ev.clientY));
    },
    onUp: (ev: { clientX: number; clientY: number }): void => {
      const wasActivated = activated;
      const zone = wasActivated ? resolveZone(ev.clientX, ev.clientY) : null;
      cleanup();
      if (!wasActivated) return;
      installOneShotClickSuppressor();
      executeSplitDrop(payload, zone, splitStore);
    },
    onCancel: (): void => cleanup(),
    onVisibility: (): void => { if (typeof document !== 'undefined' && document.visibilityState !== 'visible') cleanup(); },
    onKeyDown: (ev: { key: string; preventDefault?: () => void; stopPropagation?: () => void }): void => {
      if (ev.key === 'Escape') { ev.preventDefault?.(); ev.stopPropagation?.(); cleanup(); }
    },
  };
  return { handlers, cleanup };
}

export function beginSplitPointerDrag(
  event: SplitPointerDownEventLike,
  payload: SplitDragPayload,
  options: BeginSplitPointerDragOptions,
): boolean {
  if (!canStartSplitPointerDrag(event, options)) return false;
  activeSessionCancel?.();
  const dragStore = options.dragStore ?? splitDragStore;
  const splitStore = options.splitStore ?? splitPaneStore;
  const daemon = options.daemon ?? daemonStore;
  const getRect = options.getTargetRect ?? resolveSplitDropContainerRect;
  const session = createPointerSession({
    startX: event.clientX, startY: event.clientY, prevBody: readPrevBodyStyles(),
    payload, dragStore, splitStore, daemon, getRect,
  });
  activeSessionCancel = session.cleanup;
  attachDragWindowListeners(session.handlers, true);
  return true;
}
