/**
 * Purpose: Root MBot Phase 5 pure-Web workbench shell integrating decluttered Sidebar, Hero Home, Chat, SettingsView, and Import Modal.
 * Context: Syncs theme and --mbot-sidebar-w CSS variables, wires global shortcuts (⌘N, ⌘K, ⌘,, Esc), and switches active viewports.
 * Exports/Usage: Export App for src/main.tsx.
 * Prerequisites: React 19, lucide-react, ./components/ui/index.ts, ./features/*, ./store/daemonStore.ts.
 */
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { AlertTriangle, Menu, RefreshCw, SquarePen } from 'lucide-react';
import { Button, ToastContainer } from './components/ui/index.ts';
import { ChatTimelinePane, LiveRunningTasksBottomOrb } from './features/chat/index.ts';
import { ComposerBar } from './features/composer/index.ts';
import { GlobalFileViewerHost } from './features/file-viewer/index.ts';
import { NewCollaborationHome } from './features/home/index.ts';
import { SessionImportModal } from './features/import/index.ts';
import { SettingsView } from './features/settings/index.ts';
import { SidebarPane } from './features/sidebar/index.ts';
import {
  SidebarPeekContext,
  buildShellLayoutMeta,
  buildSidebarPanePeekProps,
  buildSidebarPeekContextValue,
  useSidebarPeek,
} from './features/sidebar/useSidebarPeek.ts';
import './features/sidebar/sidebarPeek.css';
import { buildCompanionSubagentNode } from './features/sidebar/sidebarSubagentTree.ts';
import { MobileNavContext } from './features/sidebar/mobileNavContext.ts';
import { CommandPaletteDialog } from './features/sidebar/CommandPaletteDialog.tsx';
import { SubagentColumnsHost } from './features/subagent-columns/index.ts';
import { ConversationInlineCards } from './features/threads-cards/index.ts';
import { RightInspectorPaneHost, WorkspaceHubPane, useWorkspaceHubStore } from './features/workspace-hub/index.ts';
import { daemonStore, useDaemonStore } from './store/daemonStore.ts';
import { collectConversationSubagentOptions, isSubagentRouteVisible } from './store/subagentRouteModel.ts';
import { useSubagentRouteStore } from './store/subagentRouteStore.ts';
import { useGlobalRunningTasksSync } from './store/useGlobalRunningTasksSync.ts';
import { toScopeKey, type SubagentPaneEntry, type WorkbenchNavTab } from './types/index.ts';
import {
  clearPendingSubagentTarget,
  getPendingDeepLinkTarget,
  hasDeepLinkSubagentAnchor,
  parseWorkbenchDeepLink,
  setPendingDeepLinkTarget,
  subscribeDeepLinkTarget,
  type ParsedWorkbenchDeepLink,
} from './utils/deepLinks.ts';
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
  return (
    <div className="mbot-shell__error-banner" role="alert" data-tauri-drag-region={dragRegion ? '' : undefined}>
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
        <RightInspectorPaneHost />
      </div>
    );
  }

  return (
    <div className="mbot-shell__workspace">
      {!isHubMaximized ? (
        <ActiveChatCenter conversationId={activeConversationId} hasOpenSubagentPanes={hasOpenSubagentPanes} />
      ) : null}
      <WorkspaceHubPane conversationId={activeConversationId} />
      <RightInspectorPaneHost />
    </div>
  );
}

function FullscreenSettingsLayer({ lastError }: { lastError: string | null }) {
  return (
    <div className="mbot-settings-overlay" role="region" aria-label="工作台全屏设置">
      <SettingsView errorBanner={lastError ? <DaemonErrorBanner message={lastError} /> : null} />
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
        aria-label="新建对话"
        onClick={() => daemonStore.openNewCollaborationHome()}
      >
        <SquarePen size={16} strokeWidth={1.8} aria-hidden="true" />
      </button>
    </header>
  );
}

function readCurrentSearchDeepLink(): ParsedWorkbenchDeepLink {
  return parseWorkbenchDeepLink(typeof window !== 'undefined' ? window.location.search : '');
}

function resolveDeepLinkSubagentLineage(
  target: ParsedWorkbenchDeepLink,
  conversationId: string,
): readonly SubagentPaneEntry[] | null {
  if (target.isCompanion) return [buildCompanionSubagentNode(conversationId).paneEntry];
  const state = daemonStore.getState();
  const scopeKey = toScopeKey(conversationId, target.threadId);
  const options = collectConversationSubagentOptions({
    conversationId,
    threadId: target.threadId,
    activeTurns: state.activeTurnsByScope[scopeKey],
    messages: state.messagesByScope[scopeKey],
    managedRuns: state.managedHarnessesByConv[conversationId],
  });
  if (target.managedRunId) {
    return options.find((o) => o.managedRunId === target.managedRunId)?.lineage ?? null;
  }
  if (target.subagentToolCallId) {
    const match = options.find((o) => {
      const ids = o.paneEntry.pathToolCallIds;
      return ids[ids.length - 1] === target.subagentToolCallId || o.paneEntry.rootToolCallId === target.subagentToolCallId;
    });
    return match?.lineage ?? null;
  }
  return null;
}

async function applyConversationDeepLinkSelection(parsed: ParsedWorkbenchDeepLink): Promise<void> {
  if (!parsed.convId) return;
  if (daemonStore.getState().activeNav !== 'chat') daemonStore.setActiveNav('chat');
  if (daemonStore.getState().activeConversationId !== parsed.convId) {
    await daemonStore.selectConversation(parsed.convId);
  }
  if (parsed.threadId && daemonStore.getState().activeThreadId !== parsed.threadId) {
    await daemonStore.openThread(parsed.convId, parsed.threadId);
  } else if (!parsed.threadId && daemonStore.getState().activeThreadId !== null) {
    daemonStore.closeThread();
  }
}

function usePendingSubagentDeepLink(): void {
  const pendingTarget = useSyncExternalStore(subscribeDeepLinkTarget, getPendingDeepLinkTarget, getPendingDeepLinkTarget);
  const activeConversationId = useDaemonStore((s) => s.activeConversationId);
  const convId = pendingTarget?.convId ?? '';
  const scopeKey = convId ? toScopeKey(convId, pendingTarget?.threadId ?? null) : '';
  const scopeMessages = useDaemonStore((s) => (scopeKey ? s.messagesByScope[scopeKey] : undefined));
  const scopeTurns = useDaemonStore((s) => (scopeKey ? s.activeTurnsByScope[scopeKey] : undefined));
  const managedRuns = useDaemonStore((s) => (convId ? s.managedHarnessesByConv[convId] : undefined));

  useEffect(() => {
    if (!activeConversationId || !pendingTarget || !hasDeepLinkSubagentAnchor(pendingTarget) || activeConversationId !== pendingTarget.convId) return;
    const lineage = resolveDeepLinkSubagentLineage(pendingTarget, activeConversationId);
    if (!lineage || lineage.length === 0) return;
    for (const pane of lineage) daemonStore.openSubagentPane(pane);
    clearPendingSubagentTarget();
  }, [pendingTarget, activeConversationId, scopeMessages, scopeTurns, managedRuns]);
}

function useInitialConversationDeepLink(): void {
  const conversations = useDaemonStore((s) => s.conversations);
  const [navState, setNavState] = useState<{ seq: number; parsed: ParsedWorkbenchDeepLink }>(() => ({
    seq: 0,
    parsed: readCurrentSearchDeepLink(),
  }));
  const appliedSeqRef = useRef(-1);
  usePendingSubagentDeepLink();

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onPopState = () => {
      const next = readCurrentSearchDeepLink();
      if (!hasDeepLinkSubagentAnchor(next)) daemonStore.clearSubagentPanes();
      setNavState((prev) => ({ seq: prev.seq + 1, parsed: next }));
    };
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, []);

  useEffect(() => {
    if (appliedSeqRef.current === navState.seq || typeof window === 'undefined') return;
    const { parsed } = navState;
    if (!parsed.convId) {
      appliedSeqRef.current = navState.seq;
      setPendingDeepLinkTarget(null);
      return;
    }
    if (!conversations.some((c) => c.id === parsed.convId)) return;
    appliedSeqRef.current = navState.seq;
    setPendingDeepLinkTarget(parsed);
    void applyConversationDeepLinkSelection(parsed);
  }, [conversations, navState]);
}

function useDaemonShellLifecycle(
  theme: string,
  onToggleCommandPalette: () => void,
  onOpenCommandPalette: () => void,
): void {
  useGlobalWorkbenchShortcuts(onToggleCommandPalette, onOpenCommandPalette);
  useInitialConversationDeepLink();

  useEffect(() => {
    syncDesktopTitlebarAttr();
    void bootstrapWithDesktopPortSync();
    return () => daemonStore.disconnectSse();
  }, []);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    void setWindowThemeSurface(theme === 'dark');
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
  const { effectiveCollapsed, handleExpandFromRail } = useSidebarAutoRail({
    isMobile: mobile.isMobile, activeNav, activeConversationId, sidebarCollapsed,
  });
  const isSettingsOpen = activeNav === 'settings' || activeNav === 'partners' || activeNav === 'routines';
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
    activeConversationId, lastError, commandPaletteOpen, setCommandPaletteOpen, mobile, effectiveCollapsed,
    handleExpandFromRail, isSettingsOpen, peek, peekCtx, peekPaneProps, layout,
    showMobileHomeTopbar: mobile.isMobile && !isSettingsOpen && activeConversationId === null,
    mainError: !isSettingsOpen ? lastError : null,
  };
}

export function App() {
  const s = useAppShellState();
  return (
    <MobileNavContext.Provider value={s.mobile.mobileNavValue}>
      <SidebarPeekContext.Provider value={s.peekCtx}>
        <div className={s.layout.shellClass} style={s.layout.shellStyle} data-peek-state={s.peek.peekState}>
          {s.layout.isDesktopCollapsed && !s.isSettingsOpen ? (
            <div className="mbot-sidebar-peek-edge" data-testid="sidebar-peek-edge" onMouseEnter={s.peek.openPeekImmediate} onMouseLeave={s.peek.clearHoverLock} />
          ) : null}
          {s.layout.isMobileDrawerOpen ? (
            <div className="mbot-mobile-sidebar-scrim" aria-hidden="true" onClick={() => s.mobile.setMobileSidebarOpen(false)} />
          ) : null}
          <aside className="mbot-shell__sidebar" aria-label="侧边导航栏" aria-hidden={s.layout.sidebarHidden ? true : undefined}>
            <SidebarPane effectiveCollapsed={s.effectiveCollapsed} onExpandFromRail={s.handleExpandFromRail} {...s.peekPaneProps} />
          </aside>
          <main className="mbot-shell__main" aria-hidden={s.isSettingsOpen ? true : undefined}>
            {s.showMobileHomeTopbar ? <MobileHomeTopbar onOpenSidebar={() => s.mobile.setMobileSidebarOpen(true)} /> : null}
            {s.mainError ? <DaemonErrorBanner message={s.mainError} dragRegion /> : null}
            <ChatWorkspace activeConversationId={s.activeConversationId} />
          </main>
          {s.isSettingsOpen ? <FullscreenSettingsLayer lastError={s.lastError} /> : null}
          <SessionImportModal />
          <CommandPaletteDialog open={s.commandPaletteOpen} onClose={() => s.setCommandPaletteOpen(false)} />
          <GlobalFileViewerHost /><ToastContainer />
        </div>
      </SidebarPeekContext.Provider>
    </MobileNavContext.Provider>
  );
}
