/**
 * Purpose: Root MBot Phase 5 pure-Web workbench shell integrating decluttered Sidebar, Hero Home, Chat, SettingsView, and Import Modal.
 * Context: Syncs theme and --mbot-sidebar-w CSS variables, wires global shortcuts (⌘N, ⌘K, ⌘,, Esc), and switches active viewports.
 * Exports/Usage: Export App for src/main.tsx.
 * Prerequisites: React 19, lucide-react, ./components/ui/index.ts, ./features/*, ./store/daemonStore.ts.
 */
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';
import { AlertTriangle, Menu, RefreshCw, SquarePen } from 'lucide-react';
import './i18n/index.ts';
import { Button, ToastContainer, WorkbenchErrorBoundary } from './components/ui/index.ts';
import { ChatTimelinePane, LiveRunningTasksBottomOrb, LiveRunningTasksHeaderTrigger } from './features/chat/index.ts';
import { ComposerBar } from './features/composer/index.ts';
import { GlobalFileViewerHost } from './features/file-viewer/index.ts';
import { NewCollaborationHome } from './features/home/index.ts';
import { SessionImportModal } from './features/import/index.ts';
import { SettingsView } from './features/settings/index.ts';
import { SidebarPane } from './features/sidebar/index.ts';
import {
  SidebarPeekContext, buildShellLayoutMeta, buildSidebarPanePeekProps, buildSidebarPeekContextValue, useSidebarPeek,
} from './features/sidebar/useSidebarPeek.ts';
import './features/sidebar/sidebarPeek.css';
import { MobileNavContext, useMobileNav } from './features/sidebar/mobileNavContext.ts';
import { isMousePointerType, useMobileHoverPeek } from './features/sidebar/useMobileHoverPeek.ts';
import { useMobileTouchShell } from './features/sidebar/useMobileTouchShell.ts';
import { CommandPaletteDialog } from './features/sidebar/CommandPaletteDialog.tsx';
import { DesktopDeepLinkHost, OpenInDesktopBanner } from './features/desktop-handoff/index.ts';
import { SplitWorkspaceLayout, useSplitAutoRailNeeded } from './features/split-pane/index.ts';
import { SubagentColumnsHost } from './features/subagent-columns/index.ts';
import { ConversationInlineCards } from './features/threads-cards/index.ts';
import { RightInspectorPaneHost, WorkspaceHubPane, setRightSidebarMaximized } from './features/workspace-hub/index.ts';
import { useWorkspaceHubStoreShallow } from './features/workspace-hub/workspaceHubStore.ts';
import { useWorkbenchUrlSync } from './hooks/useWorkbenchUrlSync.ts';
import { daemonStore, useDaemonStore } from './store/daemonStore.ts';
import { useSplitViewportEligible } from './store/splitPaneStore.ts';
import { applyDocumentThemeStyle, useThemeStyle } from './store/themeStyle.ts';
import { isSubagentRouteVisible } from './store/subagentRouteModel.ts';
import { useSubagentRouteStore } from './store/subagentRouteStore.ts';
import { useGlobalRunningTasksSync } from './store/useGlobalRunningTasksSync.ts';
import { useMobileComposerHeightSync, useMobileReadingMode, useReadingViewport } from './features/chat/mobileReadingModeStore.ts';
import './styles/mobileReadingChrome.css';
import { toScopeKey, type WorkbenchNavTab } from './types/index.ts';
import { getPendingDeepLinkTarget, hasDeepLinkSubagentAnchor, subscribeDeepLinkTarget } from './utils/deepLinks.ts';
import { setWindowThemeSurface } from './utils/desktopBridge.ts';
import { syncDesktopTitlebarAttr } from './utils/desktopTitlebar.ts';
import { bootstrapWithDesktopPortSync } from './utils/desktopPortSync.ts';

function isEditableElement(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return target.isContentEditable || target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement;
}

function isNonEmptyEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return (target.textContent ?? '').trim().length > 0;
  if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) {
    return target.value.trim().length > 0;
  }
  return false;
}

function handleWorkbenchMetaShortcut(event: KeyboardEvent): void {
  const key = event.key.toLowerCase();
  if (!event.shiftKey && key === ',') {
    event.preventDefault();
    if (daemonStore.getState().activeNav === 'settings') daemonStore.closeSettings();
    else daemonStore.openSettings();
    return;
  }
  if ((event.shiftKey && key === 'o') || (!event.shiftKey && key === 'n' && !isNonEmptyEditableTarget(event.target))) {
    event.preventDefault();
    daemonStore.openNewCollaborationHome();
  }
}

function isWorkbenchKeyBlocked(event: KeyboardEvent): boolean {
  if (event.defaultPrevented || event.isComposing || event.altKey) return true;
  return Boolean(document.querySelector('.mbot-slot-picker-popover, .mbot-modal-scrim:not(.mbot-cmdk-scrim), .mbot-drawer-scrim, .mbot-file-viewer-scrim'));
}

function handleSettingsEscapeKey(event: KeyboardEvent): boolean {
  if (event.key !== 'Escape' || daemonStore.getState().activeNav !== 'settings') return false;
  if (isEditableElement(event.target)) { (event.target as HTMLElement).blur(); return true; }
  event.preventDefault();
  daemonStore.closeSettings();
  return true;
}

function handleWorkbenchKeyDown(event: KeyboardEvent, onToggleCommandPalette: () => void): void {
  if (isWorkbenchKeyBlocked(event)) return;
  const hasMod = event.metaKey || event.ctrlKey;
  if (hasMod && !event.shiftKey && event.key.toLowerCase() === 'k') {
    event.preventDefault();
    onToggleCommandPalette();
    return;
  }
  if (document.querySelector('.mbot-cmdk-scrim') || handleSettingsEscapeKey(event)) return;
  if (hasMod) handleWorkbenchMetaShortcut(event);
}

function useGlobalWorkbenchShortcuts(
  onToggleCommandPalette: () => void,
  onOpenCommandPalette: () => void,
): void {
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => handleWorkbenchKeyDown(event, onToggleCommandPalette);
    const onOpenEvent = (): void => onOpenCommandPalette();
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('mbot:open-command-palette', onOpenEvent);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('mbot:open-command-palette', onOpenEvent);
    };
  }, [onToggleCommandPalette, onOpenCommandPalette]);
}

function DaemonErrorBanner({ message, dragRegion = false }: { message: string; dragRegion?: boolean }) {
  const { t } = useTranslation('common');
  return (
    <div className="mbot-shell__error-banner" role="alert" data-tauri-drag-region={dragRegion ? '' : undefined}>
      <div className="mbot-shell__error-text">
        <AlertTriangle size={14} aria-hidden="true" style={{ flexShrink: 0 }} />
        <span>{message}</span>
      </div>
      <Button variant="secondary" size="xs" onClick={() => void daemonStore.bootstrap()}>
        <RefreshCw size={12} aria-hidden="true" />
        <span>{t('app.reconnect')}</span>
      </Button>
    </div>
  );
}

function ReadingCenter({ scopeKey, children }: { scopeKey: string | null; children: React.ReactNode }) {
  const { t } = useTranslation('common');
  const centerRef = useRef<HTMLElement | null>(null);
  const phone = useReadingViewport();
  const { readingMode, composerCollapsed } = useMobileReadingMode(phone ? scopeKey : null);
  useMobileComposerHeightSync(centerRef, scopeKey, phone && Boolean(scopeKey), composerCollapsed);
  return (
    <section ref={centerRef} className="mbot-shell__center" aria-label={t('app.chatWorkspaceLabel')}
      data-main-chat={scopeKey ? 'true' : undefined} data-reading-mode={readingMode ? 'true' : undefined}
      data-composer-collapsed={composerCollapsed ? 'true' : undefined}>
      {children}
    </section>
  );
}

const renderMainExtraCards = (cid: string) => <ConversationInlineCards conversationId={cid} threadId={null} showPermissions={false} />;

function ActiveChatCenter({ conversationId, activeThreadId, hasOpenSubagentPanes }: {
  conversationId: string; activeThreadId: string | null; hasOpenSubagentPanes: boolean;
}) {
  const { isMobile } = useMobileNav();
  return (
    <ReadingCenter scopeKey={hasOpenSubagentPanes ? null : toScopeKey(conversationId, null)}>
      {!isMobile ? <div className="mbot-live-tasks-header-dock" data-has-conv="true" data-hub-maximized="false">
        <LiveRunningTasksHeaderTrigger conversationId={conversationId} activeThreadId={activeThreadId} />
      </div> : null}
      <ChatTimelinePane
        conversationId={conversationId}
        overrideBody={hasOpenSubagentPanes ? <SubagentColumnsHost conversationId={conversationId} /> : undefined}
        renderExtraCards={renderMainExtraCards}
      />
      {!hasOpenSubagentPanes ? (
        <div className="mbot-shell__composer">
          <div className="mbot-shell__composer-inner">
            <LiveRunningTasksBottomOrb conversationId={conversationId} threadId={null} />
            <ComposerBar conversationId={conversationId} threadId={null} />
          </div>
        </div>
      ) : null}
    </ReadingCenter>
  );
}

function useUnmaximizeHubForRootDeepLink(activeConversationId: string | null, isHubMaximized: boolean): void {
  const pendingTarget = useSyncExternalStore(subscribeDeepLinkTarget, getPendingDeepLinkTarget, getPendingDeepLinkTarget);
  useEffect(() => {
    if (!isHubMaximized || !activeConversationId || !pendingTarget) return;
    if (pendingTarget.convId !== activeConversationId || pendingTarget.threadId !== null) return;
    if (pendingTarget.msgId || pendingTarget.process || hasDeepLinkSubagentAnchor(pendingTarget)) setRightSidebarMaximized(false);
  }, [isHubMaximized, activeConversationId, pendingTarget]);
}

function ChatWorkspace({ activeConversationId }: { activeConversationId: string | null }) {
  const { t } = useTranslation('common');
  const { hubOpen, hubMaximized, isBtwTab } = useWorkspaceHubStoreShallow((h) => ({
    hubOpen: h.open, hubMaximized: h.maximized, isBtwTab: h.activeTab === 'btw',
  }));
  const activeThreadId = useDaemonStore((s) => s.activeThreadId);
  const openSubagentPanes = useDaemonStore((s) => s.openSubagentPanes);
  const routeState = useSubagentRouteStore();
  const hasOpenSubagentPanes =
    activeConversationId !== null && isSubagentRouteVisible(openSubagentPanes, routeState, activeConversationId);
  const isHubMaximized = hubOpen && hubMaximized;
  const isSplitCardsActive = activeConversationId !== null && hubOpen && !hubMaximized;
  useUnmaximizeHubForRootDeepLink(activeConversationId, isHubMaximized);

  if (activeConversationId === null) {
    return (
      <div className="mbot-shell__workspace">
        <div className="mbot-live-tasks-header-dock" data-has-conv="false" data-hub-maximized="false">
          <LiveRunningTasksHeaderTrigger conversationId={null} activeThreadId={null} />
        </div>
        <section className="mbot-shell__center" aria-label={t('app.newCollaborationLabel')}>
          <NewCollaborationHome />
        </section>
        <RightInspectorPaneHost />
      </div>
    );
  }

  return (
    <div
      className="mbot-shell__workspace"
      data-split-cards={isSplitCardsActive ? 'active' : undefined}
      data-btw-split={isSplitCardsActive && isBtwTab ? 'active' : undefined}
    >
      {!isHubMaximized ? (
        <SplitWorkspaceLayout>
          <ActiveChatCenter conversationId={activeConversationId} activeThreadId={activeThreadId} hasOpenSubagentPanes={hasOpenSubagentPanes} />
        </SplitWorkspaceLayout>
      ) : (
        <div className="mbot-live-tasks-header-dock" data-has-conv="true" data-hub-maximized="true">
          <LiveRunningTasksHeaderTrigger conversationId={activeConversationId} activeThreadId={activeThreadId} />
        </div>
      )}
      <WorkspaceHubPane conversationId={activeConversationId} />
      <RightInspectorPaneHost />
    </div>
  );
}

function FullscreenSettingsLayer({ lastError }: { lastError: string | null }) {
  const { t } = useTranslation('common');
  return (
    <div className="mbot-settings-overlay" role="region" aria-label={t('app.settingsOverlayLabel')}>
      <SettingsView errorBanner={lastError ? <DaemonErrorBanner message={lastError} /> : null} />
    </div>
  );
}

function useAutoRailViewportTier(): number {
  const ge1680 = useSplitViewportEligible(1680);
  const ge1280 = useSplitViewportEligible(1280);
  return ge1680 ? 1680 : ge1280 ? 1280 : 0;
}

function useIsMobileViewport(): boolean {
  const [isMobile, setIsMobile] = useState<boolean>(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
    return window.matchMedia('(max-width: 768px)').matches;
  });

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const mq = window.matchMedia('(max-width: 768px)');
    const onChange = (event: MediaQueryListEvent) => setIsMobile(event.matches);
    setIsMobile(mq.matches);
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);

  return isMobile;
}

function MobileHomeTopbar({
  onOpenSidebar, onHoverOpen, onHoverLeave,
}: { onOpenSidebar: () => void; onHoverOpen?: () => void; onHoverLeave?: () => void }) {
  const { t } = useTranslation('common');
  return (
    <header className="mbot-mobile-topbar">
      <button
        type="button"
        className="mbot-mobile-topbar__menu-btn"
        aria-label={t('app.openSidebarLabel')}
        onPointerEnter={(e) => { if (isMousePointerType(e.pointerType)) onHoverOpen?.(); }}
        onPointerLeave={(e) => { if (isMousePointerType(e.pointerType)) onHoverLeave?.(); }}
        onClick={onOpenSidebar}
      >
        <Menu size={18} strokeWidth={1.9} aria-hidden="true" />
      </button>
      <div className="mbot-mobile-topbar__brand">
        <span className="mbot-sidebar-emblem" aria-hidden="true">M</span>
        <span className="mbot-mobile-topbar__title">MBot</span>
      </div>
      <button
        type="button"
        className="mbot-mobile-topbar__action-btn"
        aria-label={t('app.newConversationLabel')}
        onClick={() => daemonStore.openNewCollaborationHome()}
      >
        <SquarePen size={16} strokeWidth={1.8} aria-hidden="true" />
      </button>
    </header>
  );
}

function useDaemonShellLifecycle(
  theme: string,
  onToggleCommandPalette: () => void,
  onOpenCommandPalette: () => void,
): void {
  const themeStyle = useThemeStyle();
  useGlobalWorkbenchShortcuts(onToggleCommandPalette, onOpenCommandPalette);
  useWorkbenchUrlSync();

  useEffect(() => {
    syncDesktopTitlebarAttr();
    void bootstrapWithDesktopPortSync();
    return () => daemonStore.disconnectSse();
  }, []);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    void setWindowThemeSurface(theme === 'dark');
  }, [theme]);

  useEffect(() => {
    applyDocumentThemeStyle(themeStyle);
  }, [themeStyle]);
}

function useMobileNavState() {
  const isMobile = useIsMobileViewport();
  const [mobileSidebarOpen, setMobileSidebarOpen] = useState(false);

  useEffect(() => {
    if (!isMobile) setMobileSidebarOpen(false);
  }, [isMobile]);

  useEffect(() => {
    if (!isMobile || !mobileSidebarOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setMobileSidebarOpen(false);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isMobile, mobileSidebarOpen]);

  const hover = useMobileHoverPeek({ isMobile, mobileSidebarOpen, setMobileSidebarOpen });
  const mobileNavValue = useMemo(
    () => ({
      isMobile,
      mobileSidebarOpen,
      openMobileSidebar: hover.openByClick,
      closeMobileSidebar: hover.closeAll,
      toggleMobileSidebar: () => setMobileSidebarOpen((prev) => !prev),
      hoverOpenMobileSidebar: hover.hoverOpenMobileSidebar,
      scheduleCloseMobileSidebar: hover.scheduleCloseMobileSidebar,
    }),
    [isMobile, mobileSidebarOpen, hover.openByClick, hover.closeAll, hover.hoverOpenMobileSidebar, hover.scheduleCloseMobileSidebar],
  );
  return { isMobile, mobileSidebarOpen, setMobileSidebarOpen, mobileNavValue, ...hover };

}

function useSidebarAutoRail(params: {
  isMobile: boolean; activeNav: WorkbenchNavTab; activeConversationId: string | null; sidebarCollapsed: boolean;
}) {
  const { isMobile, activeNav, activeConversationId, sidebarCollapsed } = params;
  const openSubagentPanes = useDaemonStore((s) => s.openSubagentPanes);
  const routeState = useSubagentRouteStore();
  const [autoRailOverride, setAutoRailOverride] = useState(false);
  const viewportWidth = useAutoRailViewportTier();
  const isL3Visible = activeNav === 'chat' && activeConversationId !== null && isSubagentRouteVisible(openSubagentPanes, routeState, activeConversationId);
  const activePaneCount = isL3Visible ? openSubagentPanes.filter((p) => p.conversationId === activeConversationId).length : 0;
  const shouldAutoRail = useSplitAutoRailNeeded(isMobile, activeNav, activeConversationId, viewportWidth, activePaneCount);
  useEffect(() => { if (!shouldAutoRail) setAutoRailOverride(false); }, [shouldAutoRail, activeConversationId]);
  const effectiveCollapsed = sidebarCollapsed || (shouldAutoRail && !autoRailOverride);
  const handleExpandFromRail = useCallback(() => {
    if (sidebarCollapsed) daemonStore.setSidebarCollapsed(false);
    else setAutoRailOverride(true);
  }, [sidebarCollapsed]);
  return { effectiveCollapsed, handleExpandFromRail };
}

function useAppShellState() {
  const theme = useDaemonStore((s) => s.theme), activeNav = useDaemonStore((s) => s.activeNav);
  const activeConversationId = useDaemonStore((s) => s.activeConversationId), sidebarCollapsed = useDaemonStore((s) => s.sidebarCollapsed);
  const sidebarWidth = useDaemonStore((s) => s.sidebarWidth), lastError = useDaemonStore((s) => s.lastError);
  const [commandPaletteOpen, setCommandPaletteOpen] = useState(false);
  const toggleCommandPalette = useCallback(() => setCommandPaletteOpen((p) => !p), []);
  const openCommandPalette = useCallback(() => setCommandPaletteOpen(true), []);
  useDaemonShellLifecycle(theme, toggleCommandPalette, openCommandPalette);
  useGlobalRunningTasksSync();
  const mobile = useMobileNavState();
  const { effectiveCollapsed, handleExpandFromRail } = useSidebarAutoRail({ isMobile: mobile.isMobile, activeNav, activeConversationId, sidebarCollapsed });
  const isSettingsOpen = activeNav === 'settings' || activeNav === 'partners' || activeNav === 'routines';
  useMobileTouchShell(mobile, isSettingsOpen);
  const setCollapsed = useCallback((collapsed: boolean) => {
    if (collapsed) daemonStore.setSidebarCollapsed(true);
    else handleExpandFromRail();
  }, [handleExpandFromRail]);
  const peek = useSidebarPeek({ effectiveCollapsed, isMobile: mobile.isMobile, isSettingsOpen, onSetCollapsed: setCollapsed });
  const peekCtx = useMemo(() => buildSidebarPeekContextValue(peek, effectiveCollapsed, peek.handleToggleClick), [peek, effectiveCollapsed]);
  const peekPaneProps = useMemo(() => buildSidebarPanePeekProps(peek), [peek]);
  const layout = buildShellLayoutMeta({
    effectiveCollapsed, isMobile: mobile.isMobile, mobileSidebarOpen: mobile.mobileSidebarOpen, isSettingsOpen, sidebarWidth,
  });
  return {
    activeNav, activeConversationId, lastError, commandPaletteOpen, setCommandPaletteOpen, mobile, effectiveCollapsed,
    handleExpandFromRail, isSettingsOpen, peek, peekCtx, peekPaneProps, layout,
    showMobileHomeTopbar: mobile.isMobile && !isSettingsOpen && activeConversationId === null,
    mainError: !isSettingsOpen ? lastError : null,
  };
}

function SidebarPeekEdgeStrip({ s }: { readonly s: ReturnType<typeof useAppShellState> }) {
  if (s.isSettingsOpen) return null;
  if (s.layout.isDesktopCollapsed) {
    return <div className="mbot-sidebar-peek-edge" data-testid="sidebar-peek-edge" onMouseEnter={s.peek.openPeekImmediate} onMouseLeave={s.peek.clearHoverLock} />;
  }
  if (s.mobile.isMobile && s.mobile.isFineHover && !s.mobile.mobileSidebarOpen) {
    return <div className="mbot-sidebar-peek-edge" data-testid="mobile-sidebar-peek-edge" onPointerEnter={(e) => { if (isMousePointerType(e.pointerType)) s.mobile.hoverOpenMobileSidebar(true); }} />;
  }
  return null;
}
export function App() {
  const { t } = useTranslation('common');
  const s = useAppShellState();
  const workspaceResetKey = `${s.activeNav}:${s.activeConversationId ?? 'home'}`;
  return (
    <MobileNavContext.Provider value={s.mobile.mobileNavValue}>
      <SidebarPeekContext.Provider value={s.peekCtx}>
        <div className={s.layout.shellClass} style={s.layout.shellStyle} data-peek-state={s.peek.peekState}>
          <SidebarPeekEdgeStrip s={s} />
          {s.layout.isMobileDrawerOpen ? (
            <div className="mbot-mobile-sidebar-scrim" aria-hidden="true" onClick={() => s.mobile.setMobileSidebarOpen(false)} />
          ) : null}
          <aside
            className="mbot-shell__sidebar" aria-label={t('app.sidebarNavLabel')} aria-hidden={s.layout.sidebarHidden ? true : undefined}
            onPointerEnter={s.mobile.isMobile ? (e) => { if (isMousePointerType(e.pointerType)) s.mobile.cancelHoverTimers(); } : undefined}
            onPointerLeave={s.mobile.isMobile ? (e) => { if (isMousePointerType(e.pointerType)) s.mobile.scheduleCloseMobileSidebar(); } : undefined}
          >
            <SidebarPane effectiveCollapsed={s.effectiveCollapsed} onExpandFromRail={s.handleExpandFromRail} {...s.peekPaneProps} />
          </aside>
          <main className="mbot-shell__main" aria-hidden={s.isSettingsOpen ? true : undefined}>
            <OpenInDesktopBanner />
            {s.showMobileHomeTopbar ? <MobileHomeTopbar onOpenSidebar={s.mobile.openByClick} onHoverOpen={() => s.mobile.hoverOpenMobileSidebar(false)} onHoverLeave={s.mobile.scheduleCloseMobileSidebar} /> : null}
            {s.mainError ? <DaemonErrorBanner message={s.mainError} dragRegion /> : null}
            <WorkbenchErrorBoundary scope="workspace" resetKey={workspaceResetKey}>
              <ChatWorkspace activeConversationId={s.activeConversationId} />
            </WorkbenchErrorBoundary>
          </main>
          {s.isSettingsOpen ? (
            <WorkbenchErrorBoundary scope="workspace" resetKey={workspaceResetKey}>
              <FullscreenSettingsLayer lastError={s.lastError} />
            </WorkbenchErrorBoundary>
          ) : null}
          <SessionImportModal />
          <CommandPaletteDialog open={s.commandPaletteOpen} onClose={() => s.setCommandPaletteOpen(false)} />
          <GlobalFileViewerHost /><DesktopDeepLinkHost /><ToastContainer />
        </div>
      </SidebarPeekContext.Provider>
    </MobileNavContext.Provider>
  );
}
