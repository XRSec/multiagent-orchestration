/**
 * Purpose: Cindy-style 4-state sidebar hover-peek controller (idle/peeking/pinning/peekClosing), hoverLock, and ⌘\ shortcut.
 * Context: Coordinates 120ms hover delay, 10px edge peek, 180ms grace close, 220ms zero-replay pin freeze, and header toggle sync.
 * Exports/Usage: Export PEEK_* constants, reduceSidebarPeekAction, useSidebarPeek, SidebarPeekContext, and layout helpers.
 * Prerequisites: React 19 (erasableSyntaxOnly: true), ../../store/daemonStore.ts.
 */
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { daemonStore } from '../../store/daemonStore.ts';
import { useRightInspectorTarget } from '../workspace-hub/rightInspectorStore.ts';

export const PEEK_OPEN_DELAY_MS = 120;
export const PEEK_CLOSE_GRACE_MS = 180;
export const SIDEBAR_PEEK_LEAVE_MS = PEEK_CLOSE_GRACE_MS;
export const PEEK_PIN_FREEZE_MS = 220;

export type SidebarPeekState = 'idle' | 'peeking' | 'pinning' | 'peekClosing';
export interface SidebarPeekMachineState { readonly peekState: SidebarPeekState; readonly hoverLock: boolean; }
export type SidebarPeekAction =
  | { readonly type: 'hover_enter'; readonly effectiveCollapsed: boolean; readonly immediate?: boolean }
  | { readonly type: 'open_ready'; readonly effectiveCollapsed: boolean }
  | { readonly type: 'hover_leave' }
  | { readonly type: 'close_ready'; readonly hasOverlay?: boolean }
  | { readonly type: 'toggle_click'; readonly effectiveCollapsed: boolean }
  | { readonly type: 'pin_done' }
  | { readonly type: 'clear_hover_lock' }
  | { readonly type: 'reset_idle' };

export const INITIAL_SIDEBAR_PEEK_STATE: SidebarPeekMachineState = { peekState: 'idle', hoverLock: false };

function reduceHoverEnter(s: SidebarPeekMachineState, collapsed: boolean, immediate?: boolean): SidebarPeekMachineState {
  if (s.hoverLock || !collapsed) return s;
  if (s.peekState === 'peekClosing' || immediate) return { ...s, peekState: 'peeking' };
  return s;
}

function reduceOpenReady(s: SidebarPeekMachineState, collapsed: boolean): SidebarPeekMachineState {
  if (s.hoverLock || !collapsed) return s;
  const canOpen = s.peekState === 'idle' || s.peekState === 'peekClosing';
  return canOpen ? { ...s, peekState: 'peeking' } : s;
}

function reduceToggleClick(s: SidebarPeekMachineState, collapsed: boolean): SidebarPeekMachineState {
  if (!collapsed) return { peekState: 'idle', hoverLock: true };
  const wasPeeking = s.peekState === 'peeking' || s.peekState === 'peekClosing';
  return { peekState: wasPeeking ? 'pinning' : 'idle', hoverLock: false };
}

const PEEK_REDUCERS: {
  readonly [K in SidebarPeekAction['type']]: (
    s: SidebarPeekMachineState,
    a: Extract<SidebarPeekAction, { type: K }>,
  ) => SidebarPeekMachineState;
} = {
  hover_enter: (s, a) => reduceHoverEnter(s, a.effectiveCollapsed, a.immediate),
  open_ready: (s, a) => reduceOpenReady(s, a.effectiveCollapsed),
  hover_leave: (s) => (s.peekState === 'peeking' ? { peekState: 'peekClosing', hoverLock: false } : s.hoverLock ? { ...s, hoverLock: false } : s),
  close_ready: (s, a) => (s.peekState !== 'peekClosing' ? s : { ...s, peekState: a.hasOverlay ? 'peeking' : 'idle' }),
  toggle_click: (s, a) => reduceToggleClick(s, a.effectiveCollapsed),
  pin_done: (s) => (s.peekState === 'pinning' ? { ...s, peekState: 'idle' } : s),
  clear_hover_lock: (s) => (s.hoverLock ? { ...s, hoverLock: false } : s),
  reset_idle: (s) => (s.peekState === 'pinning' || s.peekState === 'idle' ? s : { ...s, peekState: 'idle' }),
};

export function reduceSidebarPeekAction(s: SidebarPeekMachineState, a: SidebarPeekAction): SidebarPeekMachineState {
  const fn = PEEK_REDUCERS[a.type] as (state: SidebarPeekMachineState, action: SidebarPeekAction) => SidebarPeekMachineState;
  return fn(s, a);
}

export interface UseSidebarPeekParams {
  effectiveCollapsed: boolean; isMobile: boolean; isSettingsOpen: boolean;
  onSetCollapsed?: (collapsed: boolean) => void; onToggleCollapse?: () => void;
}
export interface UseSidebarPeekResult {
  peekState: SidebarPeekState; hoverLock: boolean; peekVisible: boolean;
  openPeek: () => void; openPeekImmediate: () => void; scheduleClosePeek: () => void;
  closePeekNow: () => void; cancelCloseTimer: () => void; handleToggleClick: () => void; clearHoverLock: () => void;
}
export interface SidebarPeekContextValue extends UseSidebarPeekResult {
  hasProvider: boolean; effectiveCollapsed: boolean; expandSidebar: () => void;
}

const NOOP = (): void => undefined;
const DEFAULT_SIDEBAR_PEEK_CONTEXT: SidebarPeekContextValue = {
  hasProvider: false, effectiveCollapsed: false, peekState: 'idle', hoverLock: false, peekVisible: false,
  openPeek: NOOP, openPeekImmediate: NOOP, scheduleClosePeek: NOOP, closePeekNow: NOOP,
  cancelCloseTimer: NOOP, handleToggleClick: NOOP, clearHoverLock: NOOP,
  expandSidebar: () => daemonStore.setSidebarCollapsed(false),
};

export const SidebarPeekContext = createContext<SidebarPeekContextValue>(DEFAULT_SIDEBAR_PEEK_CONTEXT);
export function useSidebarPeekContext(): SidebarPeekContextValue { return useContext(SidebarPeekContext); }

function hasSidebarOpenOverlay(): boolean {
  if (typeof document === 'undefined') return false;
  const pane = document.querySelector('.mbot-sidebar-pane');
  if (pane?.querySelector('[role="menu"], [role="dialog"], [data-popover-open="true"]')) return true;
  return Boolean(
    document.querySelector('.mbot-conv-menu, .mbot-conv-menu-portal, .mbot-view-opts-popover, .mbot-modal-scrim, .mbot-drawer-scrim'),
  );
}

function hasBlockingWorkbenchModal(): boolean {
  if (typeof document === 'undefined') return false;
  return Boolean(document.querySelector('.mbot-modal-scrim, .mbot-drawer-scrim, .mbot-file-viewer-scrim'));
}

function isSidebarShortcut(e: KeyboardEvent): boolean {
  return (e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && e.key === '\\';
}

function clearTimerRef(ref: { current: number | null }): void {
  if (ref.current !== null && typeof window !== 'undefined') {
    window.clearTimeout(ref.current);
    ref.current = null;
  }
}

function useSidebarShortcutListener(isMobile: boolean, isSettingsOpen: boolean, onShortcut: () => void): void {
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.defaultPrevented || event.isComposing || isMobile || isSettingsOpen || hasBlockingWorkbenchModal()) return;
      if (!isSidebarShortcut(event)) return;
      event.preventDefault();
      onShortcut();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isMobile, isSettingsOpen, onShortcut]);
}

function usePeekTimers() {
  const openTimerRef = useRef<number | null>(null);
  const closeTimerRef = useRef<number | null>(null);
  const pinTimerRef = useRef<number | null>(null);
  const clearOpen = useCallback(() => clearTimerRef(openTimerRef), []);
  const clearClose = useCallback(() => clearTimerRef(closeTimerRef), []);
  const clearPin = useCallback(() => clearTimerRef(pinTimerRef), []);
  const clearAll = useCallback(() => { clearOpen(); clearClose(); clearPin(); }, [clearOpen, clearClose, clearPin]);
  useEffect(() => clearAll, [clearAll]);
  return useMemo(() => ({ openTimerRef, closeTimerRef, pinTimerRef, clearOpen, clearClose, clearPin }), [clearOpen, clearClose, clearPin]);
}

type PeekDispatch = (action: SidebarPeekAction) => SidebarPeekMachineState;
type PeekTimers = ReturnType<typeof usePeekTimers>;

function usePeekOpenCloseActions(
  effectiveCollapsed: boolean,
  blocked: boolean,
  machineRef: { current: SidebarPeekMachineState },
  dispatch: PeekDispatch,
  timers: PeekTimers,
) {
  const triggerOpen = useCallback((immediate: boolean): void => {
    timers.clearClose();
    if (!effectiveCollapsed || blocked || machineRef.current.hoverLock) return;
    const cur = machineRef.current.peekState;
    if (immediate || cur === 'peekClosing') {
      timers.clearOpen();
      dispatch({ type: 'hover_enter', effectiveCollapsed, immediate: true });
      return;
    }
    if (cur !== 'idle' || timers.openTimerRef.current !== null || typeof window === 'undefined') return;
    timers.openTimerRef.current = window.setTimeout(() => {
      timers.openTimerRef.current = null;
      dispatch({ type: 'open_ready', effectiveCollapsed });
    }, PEEK_OPEN_DELAY_MS);
  }, [blocked, dispatch, effectiveCollapsed, machineRef, timers]);

  const scheduleClosePeek = useCallback((): void => {
    timers.clearOpen();
    timers.clearClose();
    const next = dispatch({ type: 'hover_leave' });
    if (next.peekState !== 'peekClosing' || typeof window === 'undefined') return;
    timers.closeTimerRef.current = window.setTimeout(() => {
      timers.closeTimerRef.current = null;
      dispatch({ type: 'close_ready', hasOverlay: hasSidebarOpenOverlay() });
    }, PEEK_CLOSE_GRACE_MS);
  }, [dispatch, timers]);

  return { triggerOpen, scheduleClosePeek };
}

export function useSidebarPeek({
  effectiveCollapsed, isMobile, isSettingsOpen, onSetCollapsed, onToggleCollapse,
}: UseSidebarPeekParams): UseSidebarPeekResult {
  const [machine, setMachine] = useState<SidebarPeekMachineState>(INITIAL_SIDEBAR_PEEK_STATE);
  const machineRef = useRef(machine);
  const timers = usePeekTimers();
  const dispatch = useCallback((action: SidebarPeekAction): SidebarPeekMachineState => {
    const prev = machineRef.current;
    const next = reduceSidebarPeekAction(prev, action);
    if (Object.is(next, prev)) return prev;
    machineRef.current = next;
    setMachine(next);
    return next;
  }, []);
  const { triggerOpen, scheduleClosePeek } = usePeekOpenCloseActions(effectiveCollapsed, isMobile || isSettingsOpen, machineRef, dispatch, timers);
  const openPeek = useCallback(() => triggerOpen(false), [triggerOpen]);
  const openPeekImmediate = useCallback(() => triggerOpen(true), [triggerOpen]);
  const closePeekNow = useCallback(() => { timers.clearOpen(); timers.clearClose(); dispatch({ type: 'reset_idle' }); }, [dispatch, timers]);
  const clearHoverLock = useCallback(() => { timers.clearOpen(); dispatch({ type: 'clear_hover_lock' }); }, [dispatch, timers]);
  const handleToggleClick = useCallback(() => {
    timers.clearOpen();
    timers.clearClose();
    const next = dispatch({ type: 'toggle_click', effectiveCollapsed });
    const targetCollapsed = !effectiveCollapsed;
    if (onSetCollapsed) onSetCollapsed(targetCollapsed);
    else if (onToggleCollapse) onToggleCollapse();
    else daemonStore.setSidebarCollapsed(targetCollapsed);
    if (next.peekState !== 'pinning' || typeof window === 'undefined') return;
    timers.clearPin();
    timers.pinTimerRef.current = window.setTimeout(() => { timers.pinTimerRef.current = null; dispatch({ type: 'pin_done' }); }, PEEK_PIN_FREEZE_MS);
  }, [dispatch, effectiveCollapsed, onSetCollapsed, onToggleCollapse, timers]);

  const inspectorTarget = useRightInspectorTarget();
  useEffect(() => { if (isMobile || isSettingsOpen || !effectiveCollapsed) closePeekNow(); }, [effectiveCollapsed, isMobile, isSettingsOpen, closePeekNow]);
  useEffect(() => { if (inspectorTarget !== null) closePeekNow(); }, [inspectorTarget, closePeekNow]);
  useSidebarShortcutListener(isMobile, isSettingsOpen, handleToggleClick);

  return {
    peekState: machine.peekState, hoverLock: machine.hoverLock,
    peekVisible: machine.peekState === 'peeking' || machine.peekState === 'peekClosing',
    openPeek, openPeekImmediate, scheduleClosePeek, closePeekNow, cancelCloseTimer: timers.clearClose, handleToggleClick, clearHoverLock,
  };
}

export function buildSidebarPeekContextValue(peek: UseSidebarPeekResult, effectiveCollapsed: boolean, expandSidebar?: () => void): SidebarPeekContextValue {
  return { hasProvider: true, effectiveCollapsed, expandSidebar: expandSidebar ?? peek.handleToggleClick, ...peek };
}

export function buildSidebarPanePeekProps(peek: UseSidebarPeekResult) {
  return {
    peekState: peek.peekState, peekVisible: peek.peekVisible,
    onPeekMouseEnter: peek.openPeekImmediate, onPeekMouseLeave: peek.scheduleClosePeek,
    onClosePeek: peek.closePeekNow, onToggleCollapse: peek.handleToggleClick,
    onToggleSidebar: peek.handleToggleClick, onClearHoverLock: peek.clearHoverLock,
  };
}

export function buildShellLayoutMeta(params: {
  effectiveCollapsed: boolean; isMobile: boolean; mobileSidebarOpen: boolean; isSettingsOpen: boolean; sidebarWidth: number;
}) {
  const { effectiveCollapsed, isMobile, mobileSidebarOpen, isSettingsOpen, sidebarWidth } = params;
  const isDesktopCollapsed = effectiveCollapsed && !isMobile;
  const isMobileDrawerOpen = isMobile && mobileSidebarOpen && !isSettingsOpen;
  const shellClass = ['mbot-shell', isDesktopCollapsed ? 'mbot-shell--collapsed' : '', isMobile ? 'mbot-shell--mobile' : '', isMobileDrawerOpen ? 'mbot-shell--mobile-nav-open' : ''].filter(Boolean).join(' ');
  const shellStyle = { '--mbot-sidebar-w': isDesktopCollapsed ? '0px' : `${sidebarWidth}px`, '--mbot-sidebar-expanded-w': `${sidebarWidth}px` } as CSSProperties;
  return { isDesktopCollapsed, isMobileDrawerOpen, shellClass, shellStyle, sidebarHidden: isSettingsOpen || (isMobile && !mobileSidebarOpen) };
}
