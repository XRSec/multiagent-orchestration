/**
 * Purpose: Pure gesture classifiers and passive window touch listener hook for mobile drawer swipe-open/close UX.
 * Context: Guards Android 0-20px edge-back zone and horizontal code/table/diff scrollers while driving --mbot-mobile-drawer-drag-x.
 * Exports/Usage: Export target and UI guards, evaluateSwipeGesture and useMobileSwipeGestures.
 * Prerequisites: React 19, Node >= 22.18.0 (erasableSyntaxOnly: true).
 */
import { useEffect, useRef } from 'react';

export type SwipeGestureOutcome = 'open-left' | 'close-left' | 'close-right' | null;

export interface SwipeGestureEvalInput {
  readonly startX: number;
  readonly dx: number;
  readonly dy: number;
  readonly mobileSidebarOpen: boolean;
  readonly rightDrawerOpen: boolean;
  readonly ignoredTarget: boolean;
}

export interface UseMobileSwipeGesturesParams {
  readonly isMobile: boolean;
  readonly isSettingsOpen: boolean;
  readonly mobileSidebarOpen: boolean;
  readonly rightDrawerOpen: boolean;
  readonly onOpenLeftSidebar: () => void;
  readonly onCloseLeftSidebar: () => void;
  readonly onCloseRightDrawer: () => void;
}

interface ElementLike {
  readonly tagName?: string;
  readonly className?: unknown;
  readonly scrollWidth?: number;
  readonly clientWidth?: number;
  readonly parentElement?: ElementLike | null;
  readonly style?: { readonly overflowX?: string };
  readonly dataset?: Record<string, string | undefined>;
  closest?: (selector: string) => unknown;
  hasAttribute?: (name: string) => boolean;
}

const SWIPE_BLOCKING_UI = '.mbot-msg-bubble--selecting, .mbot-haptic-layer';
const SWIPE_IGNORE_SELECTOR = SWIPE_BLOCKING_UI + ', ' +
  '.mbot-md__code-pre, .mbot-md__table-wrap, .mbot-diff-file, [class*="mbot-diff-"], [data-swipe-ignore], input, textarea, select';

const IGNORE_CLASS_MARKERS = ['mbot-md__code-pre', 'mbot-md__table-wrap', 'mbot-diff-', 'mbot-msg-bubble--selecting', 'mbot-haptic-layer'];
const FORM_INPUT_TAGS = new Set(['INPUT', 'TEXTAREA', 'SELECT']);
const DRAG_CSS_VAR = '--mbot-mobile-drawer-drag-x';
const DRAG_ATTR = 'data-mobile-drawer-dragging';

function hasSwipeIgnoreNodeProps(el: ElementLike): boolean {
  const tag = (el.tagName ?? '').toUpperCase();
  if (FORM_INPUT_TAGS.has(tag)) return true;
  if (el.hasAttribute?.('data-swipe-ignore') || el.dataset?.swipeIgnore !== undefined) return true;
  const cls = typeof el.className === 'string' ? el.className : '';
  return IGNORE_CLASS_MARKERS.some((marker) => cls.includes(marker));
}

function readComputedOverflowX(el: ElementLike): string {
  if (el.style?.overflowX) return el.style.overflowX;
  if (typeof window !== 'undefined' && typeof Element !== 'undefined' && el instanceof Element) {
    return window.getComputedStyle(el).overflowX;
  }
  return '';
}

function isHorizontallyScrollableNode(el: ElementLike): boolean {
  if (typeof el.scrollWidth !== 'number' || typeof el.clientWidth !== 'number') return false;
  if (el.scrollWidth <= el.clientWidth + 4) return false;
  const overflowX = readComputedOverflowX(el);
  return overflowX === 'auto' || overflowX === 'scroll';
}

export function isMobileSwipeBlockedByUi(): boolean {
  if (typeof window !== 'undefined' && window.getSelection?.()?.toString().trim()) return true;
  return typeof document !== 'undefined' && Boolean(document.querySelector(SWIPE_BLOCKING_UI));
}

export function shouldIgnoreSwipeTarget(target: EventTarget | null): boolean {
  if (!target || typeof target !== 'object') return false;
  const root = target as ElementLike;
  if (typeof root.closest === 'function' && root.closest(SWIPE_IGNORE_SELECTOR)) return true;
  let cursor: ElementLike | null = root;
  while (cursor && typeof cursor === 'object') {
    if (hasSwipeIgnoreNodeProps(cursor) || isHorizontallyScrollableNode(cursor)) return true;
    cursor = cursor.parentElement ?? null;
  }
  return false;
}

function evaluateClosedLeftSwipe(input: SwipeGestureEvalInput): SwipeGestureOutcome {
  if (input.dx < 52) return null;
  if (input.rightDrawerOpen) return 'close-right';
  return input.startX >= 20 ? 'open-left' : null;
}

export function evaluateSwipeGesture(input: SwipeGestureEvalInput): SwipeGestureOutcome {
  if (input.ignoredTarget || Math.abs(input.dx) <= Math.abs(input.dy) * 1.35) return null;
  if (input.mobileSidebarOpen) return input.dx <= -48 ? 'close-left' : null;
  return evaluateClosedLeftSwipe(input);
}

function setDrawerDragOffset(px: number | null): void {
  if (typeof document === 'undefined') return;
  const root = document.documentElement;
  if (px === null) {
    root.style.removeProperty(DRAG_CSS_VAR);
    root.removeAttribute(DRAG_ATTR);
    return;
  }
  root.style.setProperty(DRAG_CSS_VAR, `${Math.round(px)}px`);
  root.setAttribute(DRAG_ATTR, 'true');
}

function resolveDragPreviewPx(startX: number, dx: number, leftOpen: boolean, rightOpen: boolean): number | null {
  if (leftOpen && dx < 0) return Math.max(-300, dx);
  if (!leftOpen && !rightOpen && startX >= 20 && dx > 0) return Math.min(300, dx);
  return null;
}

function dispatchSwipeOutcome(outcome: SwipeGestureOutcome, cur: UseMobileSwipeGesturesParams): void {
  if (outcome === 'open-left') cur.onOpenLeftSidebar();
  else if (outcome === 'close-left') cur.onCloseLeftSidebar();
  else if (outcome === 'close-right') cur.onCloseRightDrawer();
}

export function attachMobileSwipeListeners(latestRef: { current: UseMobileSwipeGesturesParams }): () => void {
  const track = { active: false, startX: 0, startY: 0, lastX: 0, lastY: 0, ignored: false, axis: 'none' as 'none' | 'h' | 'v' };
  const resetTrack = (): void => { track.active = false; track.axis = 'none'; setDrawerDragOffset(null); };
  const onStart = (e: TouchEvent): void => {
    if (e.touches.length !== 1 || isMobileSwipeBlockedByUi()) return resetTrack();
    const touch = e.touches[0];
    track.active = true; track.startX = touch.clientX; track.startY = touch.clientY;
    track.lastX = touch.clientX; track.lastY = touch.clientY;
    track.ignored = shouldIgnoreSwipeTarget(e.target); track.axis = 'none';
  };
  const onMove = (e: TouchEvent): void => {
    if (!track.active || track.ignored) return;
    if (e.touches.length !== 1 || isMobileSwipeBlockedByUi()) return resetTrack();
    const touch = e.touches[0];
    track.lastX = touch.clientX; track.lastY = touch.clientY;
    const dx = touch.clientX - track.startX, dy = touch.clientY - track.startY;
    if (track.axis === 'none' && Math.hypot(dx, dy) >= 10) track.axis = Math.abs(dx) > Math.abs(dy) * 1.35 ? 'h' : 'v';
    if (track.axis === 'h') {
      const cur = latestRef.current;
      setDrawerDragOffset(resolveDragPreviewPx(track.startX, dx, cur.mobileSidebarOpen, cur.rightDrawerOpen));
    }
  };
  const onEnd = (): void => {
    if (!track.active) return;
    if (isMobileSwipeBlockedByUi()) return resetTrack();
    const cur = latestRef.current;
    const outcome = track.axis === 'v' ? null : evaluateSwipeGesture({
      startX: track.startX, dx: track.lastX - track.startX, dy: track.lastY - track.startY,
      mobileSidebarOpen: cur.mobileSidebarOpen, rightDrawerOpen: cur.rightDrawerOpen, ignoredTarget: track.ignored,
    });
    resetTrack();
    dispatchSwipeOutcome(outcome, cur);
  };
  window.addEventListener('touchstart', onStart, { passive: true });
  window.addEventListener('touchmove', onMove, { passive: true });
  window.addEventListener('touchend', onEnd, { passive: true });
  window.addEventListener('touchcancel', resetTrack, { passive: true });
  return () => {
    resetTrack();
    window.removeEventListener('touchstart', onStart); window.removeEventListener('touchmove', onMove);
    window.removeEventListener('touchend', onEnd); window.removeEventListener('touchcancel', resetTrack);
  };
}

export function useMobileSwipeGestures(params: UseMobileSwipeGesturesParams): void {
  const latestRef = useRef(params);
  latestRef.current = params;

  useEffect(() => {
    if (typeof window === 'undefined' || !params.isMobile || params.isSettingsOpen) {
      setDrawerDragOffset(null);
      return;
    }
    return attachMobileSwipeListeners(latestRef);
  }, [params.isMobile, params.isSettingsOpen]);
}
