/**
 * Purpose: Mouse hover-peek controller for narrow desktop windows (<=768px .mbot-shell--mobile drawer).
 * Context: Lets desktop mouse/trackpad users hover the menu button or left edge to reveal the slide-over sidebar without affecting touch devices.
 * Exports/Usage: Export MOBILE_HOVER_OPEN_DELAY_MS, MOBILE_HOVER_CLOSE_GRACE_MS, isMousePointerType, supportsFineHover, and useMobileHoverPeek.
 * Prerequisites: React 19 (erasableSyntaxOnly: true).
 */
import { useCallback, useEffect, useRef } from 'react';

export const MOBILE_HOVER_OPEN_DELAY_MS = 120;
export const MOBILE_HOVER_CLOSE_GRACE_MS = 180;

const SIDEBAR_POPUP_SELECTOR =
  '.mbot-conv-menu, .mbot-conv-menu-portal, .mbot-view-opts-popover, .mbot-modal-scrim, .mbot-drawer-scrim';

export function isMousePointerType(pointerType?: string | null): boolean {
  return pointerType === 'mouse';
}

export function supportsFineHover(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
  return window.matchMedia('(hover: hover) and (pointer: fine)').matches;
}

function hasSidebarPopupOpen(): boolean {
  if (typeof document === 'undefined') return false;
  const pane = document.querySelector('.mbot-sidebar-pane');
  if (pane?.querySelector('[role="menu"], [role="dialog"], [data-popover-open="true"]')) return true;
  return Boolean(document.querySelector(SIDEBAR_POPUP_SELECTOR));
}

function clearTimer(ref: { current: number | null }): void {
  if (ref.current !== null && typeof window !== 'undefined') {
    window.clearTimeout(ref.current);
    ref.current = null;
  }
}

export interface UseMobileHoverPeekParams {
  readonly isMobile: boolean;
  readonly mobileSidebarOpen: boolean;
  readonly setMobileSidebarOpen: (next: boolean | ((prev: boolean) => boolean)) => void;
}

export function useMobileHoverPeek(params: UseMobileHoverPeekParams) {
  const { isMobile, mobileSidebarOpen, setMobileSidebarOpen } = params;
  const hoverOpenedRef = useRef(false);
  const openTimerRef = useRef<number | null>(null);
  const closeTimerRef = useRef<number | null>(null);

  const cancelHoverTimers = useCallback(() => {
    clearTimer(openTimerRef);
    clearTimer(closeTimerRef);
  }, []);

  useEffect(() => cancelHoverTimers, [cancelHoverTimers]);
  useEffect(() => {
    if (!isMobile || !mobileSidebarOpen) hoverOpenedRef.current = false;
  }, [isMobile, mobileSidebarOpen]);

  const hoverOpenMobileSidebar = useCallback((immediate = false) => {
    clearTimer(closeTimerRef);
    if (!isMobile || mobileSidebarOpen) return;
    if (immediate) {
      clearTimer(openTimerRef);
      hoverOpenedRef.current = true;
      setMobileSidebarOpen(true);
      return;
    }
    if (openTimerRef.current !== null || typeof window === 'undefined') return;
    openTimerRef.current = window.setTimeout(() => {
      openTimerRef.current = null;
      hoverOpenedRef.current = true;
      setMobileSidebarOpen(true);
    }, MOBILE_HOVER_OPEN_DELAY_MS);
  }, [isMobile, mobileSidebarOpen, setMobileSidebarOpen]);

  const scheduleCloseMobileSidebar = useCallback(() => {
    clearTimer(openTimerRef);
    if (!hoverOpenedRef.current || typeof window === 'undefined') return;
    clearTimer(closeTimerRef);
    closeTimerRef.current = window.setTimeout(() => {
      closeTimerRef.current = null;
      if (!hoverOpenedRef.current || hasSidebarPopupOpen()) return;
      hoverOpenedRef.current = false;
      setMobileSidebarOpen(false);
    }, MOBILE_HOVER_CLOSE_GRACE_MS);
  }, [setMobileSidebarOpen]);

  const openByClick = useCallback(() => {
    cancelHoverTimers();
    hoverOpenedRef.current = false;
    setMobileSidebarOpen(true);
  }, [cancelHoverTimers, setMobileSidebarOpen]);

  const closeAll = useCallback(() => {
    cancelHoverTimers();
    hoverOpenedRef.current = false;
    setMobileSidebarOpen(false);
  }, [cancelHoverTimers, setMobileSidebarOpen]);

  return {
    hoverOpenMobileSidebar,
    scheduleCloseMobileSidebar,
    cancelHoverTimers,
    openByClick,
    closeAll,
    isFineHover: supportsFineHover(),
  };
}
