/** Purpose: Keep per-conversation reading and composer states independent of the virtual row tree.
 * Context: Only root timelines publish metrics. Stable snapshots notify on boundary crossings.
 * Usage: Subscribe with useMobileReadingMode and publish from the scroll and composer hooks. */
import { useCallback, useEffect, useLayoutEffect, useRef, useSyncExternalStore, type RefObject } from 'react';

type ScrollMetrics = Pick<HTMLElement, 'scrollHeight' | 'scrollTop' | 'clientHeight'>;
export interface MobileComposerCollapseInput {
  isMobile: boolean;
  isReadingMode: boolean;
  isFocused: boolean;
  manuallyExpanded: boolean;
  hasDraft: boolean;
  hasAttachments: boolean;
  hasReplyQuote: boolean;
  hasEditTarget: boolean;
  hasDiffComments: boolean;
  hasRunningTurns?: boolean;
  hasPendingPermission: boolean;
  hasOpenPopover: boolean;
}

export function computeReadingModeState(prevReading: boolean, metrics: ScrollMetrics): boolean {
  const { scrollHeight, scrollTop, clientHeight } = metrics;
  if (scrollHeight <= clientHeight + 80) return false;
  const distanceFromBottom = Math.max(0, scrollHeight - (scrollTop + clientHeight));
  if (prevReading) return distanceFromBottom > 40;
  return distanceFromBottom >= 120 && scrollHeight > clientHeight + 160;
}

export function shouldCollapseMobileComposer(input: MobileComposerCollapseInput): boolean {
  const { isMobile, isReadingMode, hasRunningTurns: _running, ...blockers } = input;
  return isMobile && isReadingMode && !Object.values(blockers).some(Boolean);
}

const MOBILE_CLEARANCE_GAP_PX = 12;

export function resolveMobileComposerClearance(
  measuredHeight: number,
  prevClearance: number,
  composerCollapsed: boolean,
): number {
  const next = Math.max(0, Math.ceil(measuredHeight)) + MOBILE_CLEARANCE_GAP_PX;
  if (composerCollapsed && prevClearance > 0) return Math.max(prevClearance, next);
  return next;
}

interface ReadingState { readonly readingMode: boolean; readonly composerCollapsed: boolean }
const idle: ReadingState = { readingMode: false, composerCollapsed: false };
const scopes = new Map<string, ReadingState>();
const listeners = new Map<string, Set<() => void>>();
const clearanceListeners = new Map<string, Set<() => void>>();

export function subscribeMobileClearanceChange(key: string, notify: () => void): () => void {
  const group = clearanceListeners.get(key) ?? new Set();
  clearanceListeners.set(key, group);
  group.add(notify);
  return () => {
    group.delete(notify);
    if (!group.size) clearanceListeners.delete(key);
  };
}

export function notifyMobileComposerClearance(key: string): void {
  clearanceListeners.get(key)?.forEach((notify) => notify());
}

export function getMobileReadingState(key: string): ReadingState {
  return scopes.get(key) ?? idle;
}

function publish(key: string, readingMode: boolean, composerCollapsed: boolean) {
  const prev = getMobileReadingState(key);
  if (prev.readingMode === readingMode && prev.composerCollapsed === composerCollapsed) return;
  if (readingMode) scopes.set(key, { readingMode, composerCollapsed });
  else scopes.delete(key);
  listeners.get(key)?.forEach(notify => notify());
}

export function syncMobileReadingScroll(scopeKey: string, metrics: ScrollMetrics) {
  const prev = getMobileReadingState(scopeKey);
  const reading = computeReadingModeState(prev.readingMode, metrics);
  if (reading !== prev.readingMode) publish(scopeKey, reading, false);
}

export function resetMobileReadingScope(scopeKey: string, initialReading: boolean) {
  publish(scopeKey, initialReading, false);
}

export function setMobileComposerCollapsed(scopeKey: string, collapsed: boolean) {
  const { readingMode } = getMobileReadingState(scopeKey);
  publish(scopeKey, readingMode, readingMode && collapsed);
}

function subscribe(key: string, notify: () => void) {
  const group = listeners.get(key) ?? new Set();
  listeners.set(key, group);
  group.add(notify);
  return () => {
    group.delete(notify);
    if (!group.size) listeners.delete(key);
  };
}

export function useMobileReadingMode(key: string | null) {
  const listen = useCallback((notify: () => void) => key ? subscribe(key, notify) : () => {}, [key]);
  return useSyncExternalStore(listen, () => key ? getMobileReadingState(key) : idle, () => idle);
}

const phoneQuery = '(max-width: 640px)';
let phoneMedia: MediaQueryList | undefined;
function phoneViewport() {
  if (typeof window === 'undefined') return undefined;
  return phoneMedia ??= window.matchMedia?.(phoneQuery);
}

function observePhone(notify: () => void) {
  const media = phoneViewport();
  media?.addEventListener('change', notify);
  return () => media?.removeEventListener('change', notify);
}

export function useReadingViewport() {
  return useSyncExternalStore(observePhone, () => Boolean(phoneViewport()?.matches), () => false);
}

function applyComposerHeightVars(
  center: HTMLElement,
  scopeKey: string,
  clearanceRef: { current: number },
  collapsed: boolean,
): void {
  const composer = center.querySelector<HTMLElement>(':scope > .mbot-shell__composer');
  const height = composer ? composer.getBoundingClientRect().height : 0;
  if (height <= 0) return;
  const liveHeight = Math.round(height * 10) / 10;
  center.style.setProperty('--mbot-mobile-composer-live-h', `${liveHeight}px`);
  const next = resolveMobileComposerClearance(height, clearanceRef.current, collapsed);
  if (next === clearanceRef.current) return;
  clearanceRef.current = next;
  center.style.setProperty('--mbot-mobile-composer-clearance', `${next}px`);
  notifyMobileComposerClearance(scopeKey);
}

function clearComposerHeightVars(center: HTMLElement | null, clearanceRef: { current: number }): void {
  clearanceRef.current = 0;
  center?.style.removeProperty('--mbot-mobile-composer-live-h');
  center?.style.removeProperty('--mbot-mobile-composer-clearance');
}

export function useMobileComposerHeightSync(
  centerRef: RefObject<HTMLElement | null>,
  scopeKey: string | null,
  enabled: boolean,
  composerCollapsed: boolean,
): void {
  const clearanceRef = useRef(0);
  const collapsedRef = useRef(composerCollapsed);
  collapsedRef.current = composerCollapsed;

  useEffect(() => {
    const center = centerRef.current;
    if (!enabled || !scopeKey || !center) return clearComposerHeightVars(center, clearanceRef);
    const composer = center.querySelector<HTMLElement>(':scope > .mbot-shell__composer');
    if (!composer) return;
    const sync = () => applyComposerHeightVars(center, scopeKey, clearanceRef, collapsedRef.current);
    sync();
    if (typeof ResizeObserver === 'undefined') return () => clearComposerHeightVars(center, clearanceRef);
    const observer = new ResizeObserver(sync);
    observer.observe(composer);
    return () => {
      observer.disconnect();
      clearComposerHeightVars(center, clearanceRef);
    };
  }, [centerRef, scopeKey, enabled]);

  useLayoutEffect(() => {
    const center = centerRef.current;
    if (enabled && scopeKey && center && !composerCollapsed) {
      applyComposerHeightVars(center, scopeKey, clearanceRef, false);
    }
  }, [centerRef, scopeKey, enabled, composerCollapsed]);
}
