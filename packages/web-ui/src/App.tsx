/**
 * Purpose: Root MBot Phase 5 pure-Web workbench shell integrating decluttered Sidebar, Hero Home, Chat, SettingsView, and Import Modal.
 * Context: Syncs theme and --mbot-sidebar-w CSS variables, wires global shortcuts (⌘N, ⌘K, ⌘,, Esc), and switches active viewports.
 * Exports/Usage: Export App for src/main.tsx.
 * Prerequisites: React 19, lucide-react, ./components/ui/index.ts, ./features/*, ./store/daemonStore.ts.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { AlertTriangle, Menu, RefreshCw, SquarePen } from 'lucide-react';
import { Button, ToastContainer } from './components/ui/index.ts';
import { ChatTimelinePane, LiveRunningTasksBottomOrb } from './features/chat/index.ts';
import { ComposerBar } from './features/composer/index.ts';
import { GlobalFileViewerHost } from './features/file-viewer/index.ts';
import { NewCollaborationHome } from './features/home/index.ts';
import { SessionImportModal } from './features/import/index.ts';
import { PartnerSettingsDrawer } from './features/partners/index.ts';
import { SettingsView } from './features/settings/index.ts';
import { SidebarPane } from './features/sidebar/index.ts';
import { readConvIdFromSearch } from './features/sidebar/conversationRowActions.ts';
import { MobileNavContext } from './features/sidebar/mobileNavContext.ts';
import { CommandPaletteDialog } from './features/sidebar/CommandPaletteDialog.tsx';
import { SubagentColumnsHost } from './features/subagent-columns/index.ts';
import { ConversationInlineCards } from './features/threads-cards/index.ts';
import { WorkspaceHubPane, useWorkspaceHubStore } from './features/workspace-hub/index.ts';
import { daemonStore, useDaemonStore } from './store/daemonStore.ts';
import { isSubagentRouteVisible } from './store/subagentRouteModel.ts';
import { useSubagentRouteStore } from './store/subagentRouteStore.ts';
import type { WorkbenchNavTab } from './types/index.ts';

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

function handleWorkbenchKeyDown(event: KeyboardEvent, onToggleCommandPalette: () => void): void {
  if (event.defaultPrevented || event.isComposing || event.altKey) return;
  const isCmdK = (event.metaKey || event.ctrlKey) && !event.shiftKey && event.key.toLowerCase() === 'k';
  const hasBlockingOverlay = Boolean(
    document.querySelector('.mbot-modal-scrim:not(.mbot-cmdk-scrim), .mbot-drawer-scrim, .mbot-file-viewer-scrim'),
  );
  if (document.querySelector('.mbot-slot-picker-popover')) return;
  if (hasBlockingOverlay) return;
  if (isCmdK) {
    event.preventDefault();
    onToggleCommandPalette();
    return;
  }
  if (document.querySelector('.mbot-cmdk-scrim')) return;

  if (event.key === 'Escape' && daemonStore.getState().activeNav === 'settings') {
    if (isEditableElement(event.target)) {
      (event.target as HTMLElement).blur();
      return;
    }
    event.preventDefault();
    daemonStore.closeSettings();
    return;
  }

  if (!(event.metaKey || event.ctrlKey)) return;
  const key = event.key.toLowerCase();
  if (!event.shiftKey && key === ',') {
    event.preventDefault();
    if (daemonStore.getState().activeNav === 'settings') daemonStore.closeSettings();
    else daemonStore.openSettings();
    return;
  }
  if (event.shiftKey && key === 'o') {
    event.preventDefault();
    daemonStore.openNewCollaborationHome();
    return;
  }
  if (!event.shiftKey && key === 'n' && !isNonEmptyEditableTarget(event.target)) {
    event.preventDefault();
    daemonStore.openNewCollaborationHome();
  }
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

function DaemonErrorBanner({ message }: { message: string }) {
  return (
    <div className="mbot-shell__error-banner" role="alert">
      <div className="mbot-shell__error-text">
        <AlertTriangle size={14} aria-hidden="true" style={{ flexShrink: 0 }} />
        <span>{message}</span>
      </div>
      <Button variant="secondary" size="xs" onClick={() => void daemonStore.bootstrap()}>
        <RefreshCw size={12} aria-hidden="true" />
        <span>重新连接</span>
      </Button>
    </div>
  );
}

function ActiveChatCenter({
  conversationId,
  hasOpenSubagentPanes,
}: {
  conversationId: string;
  hasOpenSubagentPanes: boolean;
}) {
  return (
    <section className="mbot-shell__center" aria-label="主对话工作区">
      <ChatTimelinePane
        conversationId={conversationId}
        overrideBody={hasOpenSubagentPanes ? <SubagentColumnsHost conversationId={conversationId} /> : undefined}
        renderExtraCards={(cid) => (
          <ConversationInlineCards conversationId={cid} threadId={null} showPermissions={false} />
        )}
      />
      {!hasOpenSubagentPanes ? (
        <div className="mbot-shell__composer">
          <div className="mbot-shell__composer-inner">
            <LiveRunningTasksBottomOrb conversationId={conversationId} threadId={null} />
            <ComposerBar conversationId={conversationId} threadId={null} />
          </div>
        </div>
      ) : null}
    </section>
  );
}

function ChatWorkspace({
  activeConversationId,
}: {
  activeConversationId: string | null;
}) {
  const hub = useWorkspaceHubStore();
  const openSubagentPanes = useDaemonStore((s) => s.openSubagentPanes);
  const routeState = useSubagentRouteStore();
  const hasOpenSubagentPanes =
    activeConversationId !== null && isSubagentRouteVisible(openSubagentPanes, routeState, activeConversationId);
  const isHubMaximized = hub.open && hub.maximized;

  if (activeConversationId === null) {
    return (
      <div className="mbot-shell__workspace">
        <section className="mbot-shell__center" aria-label="新建多智能体协作">
          <NewCollaborationHome />
        </section>
      </div>
    );
  }

  return (
    <div className="mbot-shell__workspace">
      {!isHubMaximized ? (
        <ActiveChatCenter conversationId={activeConversationId} hasOpenSubagentPanes={hasOpenSubagentPanes} />
      ) : null}
      <WorkspaceHubPane conversationId={activeConversationId} />
    </div>
  );
}

function FullscreenSettingsLayer({ lastError }: { lastError: string | null }) {
  return (
    <div className="mbot-settings-overlay" role="region" aria-label="工作台全屏设置">
      {lastError ? <DaemonErrorBanner message={lastError} /> : null}
      <SettingsView />
    </div>
  );
}

function useViewportWidth(): number {
  const [width, setWidth] = useState<number>(() => (typeof window !== 'undefined' ? window.innerWidth : 1920));
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onResize = () => setWidth(window.innerWidth);
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);
  return width;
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

function MobileHomeTopbar({ onOpenSidebar }: { onOpenSidebar: () => void }) {
  return (
    <header className="mbot-mobile-topbar">
      <button
        type="button"
        className="mbot-mobile-topbar__menu-btn"
        aria-label="打开侧边栏"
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
        aria-label="新建群组对话"
        onClick={() => daemonStore.openNewCollaborationHome()}
      >
        <SquarePen size={16} strokeWidth={1.8} aria-hidden="true" />
      </button>
    </header>
  );
}

function useInitialConversationDeepLink(): void {
  const conversations = useDaemonStore((s) => s.conversations);
  const activeConversationId = useDaemonStore((s) => s.activeConversationId);
  const appliedRef = useRef(false);

  useEffect(() => {
    if (appliedRef.current || typeof window === 'undefined') return;
    const targetId = readConvIdFromSearch(window.location.search);
    if (!targetId) {
      appliedRef.current = true;
      return;
    }
    const match = conversations.find((c) => c.id === targetId);
    if (!match) return;
    appliedRef.current = true;
    if (daemonStore.getState().activeNav !== 'chat') daemonStore.setActiveNav('chat');
    if (activeConversationId !== match.id) {
      void daemonStore.selectConversation(match.id);
    }
  }, [conversations, activeConversationId]);
}

function useDaemonShellLifecycle(
  theme: string,
  onToggleCommandPalette: () => void,
  onOpenCommandPalette: () => void,
): void {
  useGlobalWorkbenchShortcuts(onToggleCommandPalette, onOpenCommandPalette);
  useInitialConversationDeepLink();

  useEffect(() => {
    void daemonStore.bootstrap();
    return () => daemonStore.disconnectSse();
  }, []);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
  }, [theme]);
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

  const mobileNavValue = useMemo(
    () => ({
      isMobile,
      mobileSidebarOpen,
      openMobileSidebar: () => setMobileSidebarOpen(true),
      closeMobileSidebar: () => setMobileSidebarOpen(false),
      toggleMobileSidebar: () => setMobileSidebarOpen((prev) => !prev),
    }),
    [isMobile, mobileSidebarOpen],
  );

  return { isMobile, mobileSidebarOpen, setMobileSidebarOpen, mobileNavValue };
}

function useSidebarAutoRail(params: {
  isMobile: boolean;
  activeNav: WorkbenchNavTab;
  activeConversationId: string | null;
  sidebarCollapsed: boolean;
}) {
  const { isMobile, activeNav, activeConversationId, sidebarCollapsed } = params;
  const openSubagentPanes = useDaemonStore((s) => s.openSubagentPanes);
  const routeState = useSubagentRouteStore();
  const [autoRailOverride, setAutoRailOverride] = useState(false);
  const viewportWidth = useViewportWidth();
  const isL3Visible =
    activeNav === 'chat' && activeConversationId !== null && isSubagentRouteVisible(openSubagentPanes, routeState, activeConversationId);
  const activePaneCount = isL3Visible
    ? openSubagentPanes.filter((p) => p.conversationId === activeConversationId).length
    : 0;
  const shouldAutoRail = !isMobile && activePaneCount >= 2 && viewportWidth < 1680;

  useEffect(() => {
    if (!shouldAutoRail) setAutoRailOverride(false);
  }, [shouldAutoRail, activeConversationId]);

  const effectiveCollapsed = sidebarCollapsed || (shouldAutoRail && !autoRailOverride);
  const handleExpandFromRail = useCallback(() => {
    if (sidebarCollapsed) daemonStore.setSidebarCollapsed(false);
    else setAutoRailOverride(true);
  }, [sidebarCollapsed]);

  return { effectiveCollapsed, handleExpandFromRail };
}

export function App() {
  const theme = useDaemonStore((s) => s.theme);
  const activeNav = useDaemonStore((s) => s.activeNav);
  const activeConversationId = useDaemonStore((s) => s.activeConversationId);
  const sidebarCollapsed = useDaemonStore((s) => s.sidebarCollapsed);
  const sidebarWidth = useDaemonStore((s) => s.sidebarWidth);
  const lastError = useDaemonStore((s) => s.lastError);
  const [commandPaletteOpen, setCommandPaletteOpen] = useState(false);

  const toggleCommandPalette = useCallback(() => setCommandPaletteOpen((prev) => !prev), []);
  const openCommandPalette = useCallback(() => setCommandPaletteOpen(true), []);
  useDaemonShellLifecycle(theme, toggleCommandPalette, openCommandPalette);
  const { isMobile, mobileSidebarOpen, setMobileSidebarOpen, mobileNavValue } = useMobileNavState();
  const { effectiveCollapsed, handleExpandFromRail } = useSidebarAutoRail({
    isMobile, activeNav, activeConversationId, sidebarCollapsed,
  });

  const isSettingsOpen = activeNav === 'settings' || activeNav === 'partners' || activeNav === 'routines';
  const shellClass = ['mbot-shell', effectiveCollapsed && !isMobile ? 'mbot-shell--rail' : '', isMobile && mobileSidebarOpen && !isSettingsOpen ? 'mbot-shell--mobile-nav-open' : ''].filter(Boolean).join(' ');
  const shellStyle = { '--mbot-sidebar-w': effectiveCollapsed && !isMobile ? '52px' : `${sidebarWidth}px` } as CSSProperties;

  return (
    <MobileNavContext.Provider value={mobileNavValue}>
      <div className={shellClass} style={shellStyle}>
        {isMobile && mobileSidebarOpen && !isSettingsOpen ? (
          <div className="mbot-mobile-sidebar-scrim" aria-hidden="true" onClick={() => setMobileSidebarOpen(false)} />
        ) : null}
        <aside className="mbot-shell__sidebar" aria-label="侧边导航栏" aria-hidden={isSettingsOpen || (isMobile && !mobileSidebarOpen) ? true : undefined}>
          <SidebarPane effectiveCollapsed={effectiveCollapsed} onExpandFromRail={handleExpandFromRail} />
        </aside>
        <main className="mbot-shell__main" aria-hidden={isSettingsOpen ? true : undefined}>
          {isMobile && !isSettingsOpen && activeConversationId === null ? (
            <MobileHomeTopbar onOpenSidebar={() => setMobileSidebarOpen(true)} />
          ) : null}
          {!isSettingsOpen && lastError ? <DaemonErrorBanner message={lastError} /> : null}
          <ChatWorkspace activeConversationId={activeConversationId} />
        </main>
        {isSettingsOpen ? <FullscreenSettingsLayer lastError={lastError} /> : null}
        <PartnerSettingsDrawer />
        <SessionImportModal />
        <CommandPaletteDialog open={commandPaletteOpen} onClose={() => setCommandPaletteOpen(false)} />
        <GlobalFileViewerHost />
        <ToastContainer />
      </div>
    </MobileNavContext.Provider>
  );
}
