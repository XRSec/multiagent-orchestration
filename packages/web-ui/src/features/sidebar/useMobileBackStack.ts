/**
 * Purpose: Layered mobile history back-stack hook coordinating popstate dismissal across File Viewer, Right Drawer, Left Drawer, and Settings.
 * Context: Prevents Android/mobile Back button from exiting the app while overlays are open, and avoids orphan history entries on tap-close.
 * Exports/Usage: Export MobileOverlayLayer, resolveTopMobileLayer, useMobileBackStack.
 * Prerequisites: React 19, Node >= 22.18.0 (erasableSyntaxOnly: true).
 */
import { useEffect, useRef } from 'react';

export type MobileOverlayLayer = 'file-viewer' | 'right-drawer' | 'left-drawer' | 'settings';

export interface MobileBackStackState {
  readonly fileViewerOpen: boolean;
  readonly rightDrawerOpen: boolean;
  readonly mobileSidebarOpen: boolean;
  readonly isSettingsOpen: boolean;
}

export interface UseMobileBackStackParams extends MobileBackStackState {
  readonly isMobile: boolean;
  readonly onCloseFileViewer: () => void;
  readonly onCloseRightDrawer: () => void;
  readonly onCloseLeftSidebar: () => void;
  readonly onCloseSettings: () => void;
}

type NonUrlOverlayLayer = Exclude<MobileOverlayLayer, 'settings'>;

const OVERLAY_LAYER_ORDER: readonly NonUrlOverlayLayer[] = ['left-drawer', 'right-drawer', 'file-viewer'];

export function resolveTopMobileLayer(state: MobileBackStackState): MobileOverlayLayer | null {
  if (state.fileViewerOpen) return 'file-viewer';
  if (state.rightDrawerOpen) return 'right-drawer';
  if (state.mobileSidebarOpen) return 'left-drawer';
  if (state.isSettingsOpen) return 'settings';
  return null;
}

function resolveTopOverlayLayer(state: MobileBackStackState): NonUrlOverlayLayer | null {
  if (state.fileViewerOpen) return 'file-viewer';
  if (state.rightDrawerOpen) return 'right-drawer';
  if (state.mobileSidebarOpen) return 'left-drawer';
  return null;
}

function collectOpenOverlayLayers(state: MobileBackStackState): NonUrlOverlayLayer[] {
  const flags: Record<NonUrlOverlayLayer, boolean> = {
    'file-viewer': state.fileViewerOpen,
    'right-drawer': state.rightDrawerOpen,
    'left-drawer': state.mobileSidebarOpen,
  };
  return OVERLAY_LAYER_ORDER.filter((layer) => flags[layer]);
}

function closeMobileLayer(layer: NonUrlOverlayLayer, params: UseMobileBackStackParams): void {
  if (layer === 'file-viewer') params.onCloseFileViewer();
  else if (layer === 'right-drawer') params.onCloseRightDrawer();
  else params.onCloseLeftSidebar();
}

function readCurrentHistoryLayer(): unknown {
  if (typeof window === 'undefined') return null;
  const st = window.history?.state as Record<string, unknown> | null | undefined;
  return st && typeof st === 'object' ? st.mbotLayer ?? null : null;
}

function pushLayerMarker(layer: NonUrlOverlayLayer): void {
  if (typeof window === 'undefined' || typeof window.history?.pushState !== 'function') return;
  const prevState = window.history.state && typeof window.history.state === 'object'
    ? (window.history.state as Record<string, unknown>)
    : {};
  window.history.pushState({ ...prevState, mbotLayer: layer }, '');
}

export function useMobileBackStack(params: UseMobileBackStackParams): void {
  const latestRef = useRef(params);
  latestRef.current = params;
  const pushedRef = useRef<NonUrlOverlayLayer[]>([]);
  const ignorePopCountRef = useRef(0);

  useEffect(() => {
    if (typeof window === 'undefined' || !params.isMobile) return;
    const onPopState = (): void => {
      if (ignorePopCountRef.current > 0) {
        ignorePopCountRef.current -= 1;
        return;
      }
      const cur = latestRef.current;
      const topLayer = resolveTopOverlayLayer(cur);
      if (!topLayer) return;
      pushedRef.current = pushedRef.current.filter((item) => item !== topLayer);
      closeMobileLayer(topLayer, cur);
    };
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, [params.isMobile]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    if (!params.isMobile) {
      pushedRef.current = [];
      return;
    }
    const openLayers = collectOpenOverlayLayers(params);
    const closedCount = pushedRef.current.filter((layer) => !openLayers.includes(layer)).length;
    if (closedCount > 0 && readCurrentHistoryLayer() !== null && typeof window.history?.back === 'function') {
      pushedRef.current = pushedRef.current.filter((layer) => openLayers.includes(layer));
      ignorePopCountRef.current += 1;
      window.history.back();
      return;
    }
    pushedRef.current = pushedRef.current.filter((layer) => openLayers.includes(layer));
    for (const layer of openLayers) {
      if (!pushedRef.current.includes(layer)) {
        pushedRef.current = [...pushedRef.current, layer];
        pushLayerMarker(layer);
      }
    }
  }, [params.isMobile, params.fileViewerOpen, params.rightDrawerOpen, params.mobileSidebarOpen]);
}
