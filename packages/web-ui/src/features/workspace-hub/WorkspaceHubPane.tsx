/**
 * Purpose: Pure Cindy-style Unified Right Sidebar shell hosting keep-alive tabs (Files, Tasks, Blackboard, Topic Thread).
 * Context: Mounted inside ChatWorkspace; supports drag resize (360..680px), maximize mode, 0-tab empty state, and auto-open on activeThreadId.
 * Exports/Usage: Export WorkspaceHubPane and WorkspaceHubPaneProps from './WorkspaceHubPane.tsx'.
 * Prerequisites: React 19, ../../store/daemonStore.ts, ../chat/GroupBlackboardDrawer.tsx, ./RightSidebarFilesTab.tsx.
 */
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import { useTranslation } from 'react-i18next';
import { GitBranch } from 'lucide-react';
import { daemonStore, useDaemonStore } from '../../store/daemonStore.ts';
import { selectReconciledConversationTasks } from '../../store/runningTasksSelector.ts';
import { useResolvedSubagentStatuses } from '../../store/subagentResolvedStatusStore.ts';
import { countActiveBlackboardDigests, toScopeKey } from '../../types/index.ts';
import { getPendingDeepLinkTarget, subscribeDeepLinkTarget, type ParsedWorkbenchDeepLink } from '../../utils/deepLinks.ts';
import { GroupBlackboardBody } from '../chat/GroupBlackboardDrawer.tsx';
import { isSidebarGroupChat } from '../sidebar/sidebarGroupChats.ts';
import { BackgroundTasksSection } from './BackgroundTasksSection.tsx';
import { RightSidebarBtwTab } from './RightSidebarBtwTab.tsx';
import { RightSidebarDiffTab } from './RightSidebarDiffTab.tsx';
import { RightSidebarEmptyState } from './RightSidebarEmptyState.tsx';
import { RightSidebarExpertTab } from './RightSidebarExpertTab.tsx';
import { HubSearchInput, RightSidebarFilesTab } from './RightSidebarFilesTab.tsx';
import { RightSidebarTabBar } from './RightSidebarTabBar.tsx';
import { RightSidebarTerminalTab } from '../terminal/RightSidebarTerminalTab.tsx';
import { RightSidebarThreadTab } from './RightSidebarThreadTab.tsx';
import { WorktreeCleanupDrawer } from './WorktreeCleanupDrawer.tsx';
import {
  filterBackgroundTasks,
  type BackgroundTasksSummary,
} from './backgroundTasksModel.ts';
import {
  WORKSPACE_HUB_WIDTH_DEFAULT,
  WORKSPACE_HUB_WIDTH_MAX,
  WORKSPACE_HUB_WIDTH_MIN,
  closeRightSidebarTab,
  closeWorkspaceHub,
  openRightSidebarTab,
  setActiveRightSidebarTab,
  setWorkspaceHubWidth,
  toggleRightSidebarMaximized,
  useWorkspaceHubStore,
  type RightSidebarTabId,
} from './workspaceHubStore.ts';
import './workspaceHub.css';
import './rightSidebar.css';
import './rightSidebarFlat.css';

export interface WorkspaceHubPaneProps {
  conversationId: string | null;
}

const EMPTY_SUMMARY: BackgroundTasksSummary = { running: [], finished: [], totalCount: 0, runningCount: 0 };

function useHubResize(currentWidth: number, asideRef: React.RefObject<HTMLElement | null>) {
  const [resizing, setResizing] = useState(false);

  const setTilesMovingAttr = useCallback((active: boolean): void => {
    const workspace = asideRef.current?.closest('.mbot-shell__workspace');
    if (!workspace) return;
    if (active) workspace.setAttribute('data-tiles-moving', 'true');
    else workspace.removeAttribute('data-tiles-moving');
  }, [asideRef]);

  const handlePointerDown = useCallback((event: ReactPointerEvent<HTMLDivElement>): void => {
    if (event.button !== 0) return;
    event.preventDefault();
    const startX = event.clientX;
    const startWidth = currentWidth;
    setResizing(true);
    setTilesMovingAttr(true);
    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';

    const onMove = (ev: PointerEvent): void => setWorkspaceHubWidth(startWidth + (startX - ev.clientX));
    const onStop = (): void => {
      setResizing(false);
      setTilesMovingAttr(false);
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onStop);
      window.removeEventListener('pointercancel', onStop);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onStop);
    window.addEventListener('pointercancel', onStop);
  }, [currentWidth, setTilesMovingAttr]);

  const handleKeyDown = useCallback((event: ReactKeyboardEvent<HTMLDivElement>): void => {
    if (event.key === 'ArrowLeft') { event.preventDefault(); setWorkspaceHubWidth(currentWidth + 16); }
    if (event.key === 'ArrowRight') { event.preventDefault(); setWorkspaceHubWidth(currentWidth - 16); }
  }, [currentWidth]);

  return { resizing, handlePointerDown, handleKeyDown };
}

function TasksTabPanel({
  active,
  summary,
  conversationId,
  baseUrl,
}: {
  active: boolean;
  summary: BackgroundTasksSummary;
  conversationId: string | null;
  baseUrl: string;
}) {
  const { t } = useTranslation('workspace');
  const [taskQuery, setTaskQuery] = useState('');
  const openSubagentPanes = useDaemonStore((s) => s.openSubagentPanes);
  const filteredSummary = useMemo(() => filterBackgroundTasks(summary, taskQuery), [summary, taskQuery]);

  return (
    <div className="mbot-rs-tabpanel mbot-rs-tabpanel--scroll" style={{ display: active ? 'flex' : 'none' }} data-testid="right-sidebar-panel-tasks">
      <HubSearchInput
        query={taskQuery}
        placeholder={t('hub.searchTasksPlaceholder')}
        ariaLabel={t('hub.searchTasksAria')}
        onChange={setTaskQuery}
        onClear={() => setTaskQuery('')}
      />
      <BackgroundTasksSection
        summary={filteredSummary}
        searchQuery={taskQuery}
        openSubagentPanes={openSubagentPanes}
        conversationId={conversationId}
        baseUrl={baseUrl}
      />
    </div>
  );
}

function HubResizerHandle({
  width,
  onPointerDown,
  onKeyDown,
}: {
  width: number;
  onPointerDown: (event: ReactPointerEvent<HTMLDivElement>) => void;
  onKeyDown: (event: ReactKeyboardEvent<HTMLDivElement>) => void;
}) {
  const { t } = useTranslation('workspace');
  return (
    <div
      className="mbot-hub-pane__resizer"
      role="separator"
      tabIndex={0}
      aria-orientation="vertical"
      aria-label={t('hub.resizeWidthAria')}
      aria-valuemin={WORKSPACE_HUB_WIDTH_MIN}
      aria-valuemax={WORKSPACE_HUB_WIDTH_MAX}
      aria-valuenow={width}
      onPointerDown={onPointerDown}
      onKeyDown={onKeyDown}
      onDoubleClick={() => setWorkspaceHubWidth(WORKSPACE_HUB_WIDTH_DEFAULT)}
    />
  );
}

function useConversationHubData(conversationId: string | null) {
  const activeThreadId = useDaemonStore((s) => s.activeThreadId);
  const conversations = useDaemonStore((s) => s.conversations);
  const activeTurnsByScope = useDaemonStore((s) => s.activeTurnsByScope);
  const messagesByScope = useDaemonStore((s) => s.messagesByScope);
  const handoffsByConv = useDaemonStore((s) => s.handoffsByConv);
  const managedHarnessesByConv = useDaemonStore((s) => s.managedHarnessesByConv);
  const blackboard = useDaemonStore((s) => (conversationId ? s.blackboardByConv[conversationId] : undefined));
  const resolvedStatuses = useResolvedSubagentStatuses();
  const conv = conversationId ? conversations.find((c) => c.id === conversationId) : undefined;
  const scopeKey = conversationId ? toScopeKey(conversationId, activeThreadId) : '';

  const summary = useMemo(() => {
    if (!conversationId) return EMPTY_SUMMARY;
    return selectReconciledConversationTasks({
      conversationId,
      threadId: activeThreadId,
      activeTurns: activeTurnsByScope[scopeKey],
      messages: messagesByScope[scopeKey],
      handoffs: handoffsByConv[conversationId],
      managedRuns: managedHarnessesByConv[conversationId],
      resolvedStatuses,
    });
  }, [conversationId, activeThreadId, activeTurnsByScope, messagesByScope, handoffsByConv, managedHarnessesByConv, scopeKey, resolvedStatuses]);

  const blackboardActiveCount = countActiveBlackboardDigests(blackboard).activeSuCount;
  const isGroupChat = conv ? isSidebarGroupChat(conv) : false;
  const extraDirs = Array.isArray(conv?.meta?.extraDirs)
    ? conv.meta.extraDirs.filter((d): d is string => typeof d === 'string' && d.trim().length > 0)
    : [];
  return { activeThreadId, summary, cwd: conv?.cwd ?? '', extraDirs, blackboardActiveCount, isGroupChat };
}

export function isTerminalToggleKeyEvent(event: Pick<KeyboardEvent, 'ctrlKey' | 'metaKey' | 'altKey' | 'key' | 'code' | 'isComposing'>): boolean {
  if (event.isComposing || !event.ctrlKey || event.metaKey || event.altKey) return false;
  return event.key === '`' || event.code === 'Backquote';
}

export function toggleTerminalPanelShortcut(open: boolean, activeTab: RightSidebarTabId | null): void {
  if (open && activeTab === 'terminal') closeWorkspaceHub();
  else openRightSidebarTab('terminal');
}

function useTerminalToggleShortcut(open: boolean, activeTab: RightSidebarTabId | null): void {
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (!isTerminalToggleKeyEvent(event)) return;
      event.preventDefault();
      toggleTerminalPanelShortcut(open, activeTab);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, activeTab]);
}

function useAutoOpenThreadTab(activeThreadId: string | null, conversationId: string | null): void {
  const prevThreadIdRef = useRef<string | null>(activeThreadId);
  const pendingTarget = useSyncExternalStore(subscribeDeepLinkTarget, getPendingDeepLinkTarget, getPendingDeepLinkTarget);
  const lastPendingRef = useRef<ParsedWorkbenchDeepLink | null>(null);
  useEffect(() => {
    if (activeThreadId && activeThreadId !== prevThreadIdRef.current) {
      openRightSidebarTab('thread');
    }
    prevThreadIdRef.current = activeThreadId;
  }, [activeThreadId]);
  useEffect(() => {
    if (!pendingTarget || pendingTarget === lastPendingRef.current) return;
    lastPendingRef.current = pendingTarget;
    if (conversationId && pendingTarget.convId === conversationId && pendingTarget.threadId) {
      openRightSidebarTab('thread');
    }
  }, [pendingTarget, conversationId]);
}

function RightSidebarBlackboardPanel({ active, conversationId }: { active: boolean; conversationId: string | null }) {
  const { t } = useTranslation('workspace');
  return (
    <div className="mbot-rs-tabpanel mbot-rs-tabpanel--scroll" style={{ display: active ? 'flex' : 'none' }} data-testid="right-sidebar-panel-blackboard">
      {conversationId ? <GroupBlackboardBody conversationId={conversationId} active={active} /> : <div className="mbot-hub-empty">{t('hub.selectConversation')}</div>}
    </div>
  );
}

function RightSidebarAuxTabs({
  openTabs,
  activeTab,
  conversationId,
  baseUrl,
  cwd,
  extraDirs,
}: {
  openTabs: readonly RightSidebarTabId[];
  activeTab: RightSidebarTabId | null;
  conversationId: string | null;
  baseUrl: string;
  cwd: string;
  extraDirs: readonly string[];
}) {
  return (
    <>
      {openTabs.includes('blackboard') ? <RightSidebarBlackboardPanel active={activeTab === 'blackboard'} conversationId={conversationId} /> : null}
      {activeTab === 'thread' ? (
        <div className="mbot-rs-tabpanel" style={{ display: 'flex' }} data-testid="right-sidebar-panel-thread">
          <RightSidebarThreadTab conversationId={conversationId} />
        </div>
      ) : null}
      {openTabs.includes('expert') ? <RightSidebarExpertTab active={activeTab === 'expert'} conversationId={conversationId} baseUrl={baseUrl} /> : null}
      {openTabs.includes('btw') ? <RightSidebarBtwTab active={activeTab === 'btw'} conversationId={conversationId} baseUrl={baseUrl} /> : null}
      {openTabs.includes('terminal') ? <RightSidebarTerminalTab active={activeTab === 'terminal'} baseUrl={baseUrl} cwd={cwd} extraDirs={extraDirs} conversationId={conversationId} /> : null}
    </>
  );
}

function RightSidebarTabContent({
  openTabs,
  activeTab,
  conversationId,
  baseUrl,
  cwd,
  extraDirs,
  searchQuery,
  summary,
}: {
  openTabs: readonly RightSidebarTabId[];
  activeTab: RightSidebarTabId | null;
  conversationId: string | null;
  baseUrl: string;
  cwd: string;
  extraDirs: readonly string[];
  searchQuery: string;
  summary: BackgroundTasksSummary;
}) {
  if (openTabs.length === 0 || activeTab === null) {
    return <RightSidebarEmptyState onAddTab={openRightSidebarTab} />;
  }

  return (
    <>
      {activeTab === 'files' ? <RightSidebarFilesTab active baseUrl={baseUrl} cwd={cwd} conversationId={conversationId} query={searchQuery} /> : null}
      {activeTab === 'diff' ? <RightSidebarDiffTab active baseUrl={baseUrl} cwd={cwd} conversationId={conversationId} /> : null}
      {openTabs.includes('tasks') ? <TasksTabPanel active={activeTab === 'tasks'} summary={summary} conversationId={conversationId} baseUrl={baseUrl} /> : null}
      <RightSidebarAuxTabs openTabs={openTabs} activeTab={activeTab} conversationId={conversationId} baseUrl={baseUrl} cwd={cwd} extraDirs={extraDirs} />
    </>
  );
}

function handleCloseSidebarTab(tab: RightSidebarTabId): void {
  closeRightSidebarTab(tab);
  if (tab === 'thread') daemonStore.closeThread();
}

function WorkspaceHubWorktreeBar({ cwd, onOpen }: { cwd: string; onOpen: () => void }) {
  const { t } = useTranslation('workspace');
  return (
    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, padding: '4px 12px', borderBottom: '1px solid color-mix(in srgb, var(--border-subtle) 65%, transparent)', backgroundColor: 'var(--bg-surface)', flexShrink: 0 }}>
      <span style={{ fontFamily: 'var(--font-mono)', fontSize: 11, color: 'var(--text-tertiary)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', minWidth: 0 }} title={cwd || t('hub.noCwdBound')}>
        {cwd || t('hub.noCwdBound')}
      </span>
      <button type="button" className="mbot-rs-icon-btn" style={{ width: 'auto', height: 24, padding: '0 8px', gap: 5, fontSize: 11.5 }} aria-label={t('hub.worktreeButton')} title={t('hub.worktreeButton')} data-testid="workspace-hub-worktree-btn" onClick={onOpen}>
        <GitBranch size={13} aria-hidden="true" />
        <span>{t('hub.worktreeButton')}</span>
      </button>
    </div>
  );
}

function buildHubAsideAttrs(
  maximized: boolean,
  width: number,
  resizing: boolean,
  activeTab: string | null,
) {
  const isResizingSplit = !maximized && resizing;
  return {
    className: maximized ? 'mbot-hub-pane mbot-hub-pane--maximized' : 'mbot-hub-pane',
    style: maximized ? undefined : { width: `${width}px` },
    'data-resizing': isResizingSplit ? true : undefined,
    'data-tiles-moving': isResizingSplit ? 'true' : undefined,
    'data-split-card': maximized ? undefined : 'active',
    'data-active-tab': activeTab ?? undefined,
  } as const;
}

export function WorkspaceHubPane({ conversationId }: WorkspaceHubPaneProps) {
  const { t } = useTranslation('workspace');
  const hub = useWorkspaceHubStore();
  const baseUrl = useDaemonStore((s) => s.daemonBaseUrl);
  const asideRef = useRef<HTMLElement | null>(null);
  const resize = useHubResize(hub.width, asideRef);
  const { activeThreadId, summary, cwd, extraDirs, blackboardActiveCount, isGroupChat } = useConversationHubData(conversationId);
  const [worktreeDrawerOpen, setWorktreeDrawerOpen] = useState(false);
  useAutoOpenThreadTab(activeThreadId, conversationId);
  useTerminalToggleShortcut(hub.open, hub.activeTab);

  if (!hub.open) return null;

  const asideAttrs = buildHubAsideAttrs(hub.maximized, hub.width, resize.resizing, hub.activeTab);

  return (
    <aside
      ref={asideRef}
      {...asideAttrs}
      data-testid="workspace-hub-pane"
      aria-label={t('hub.rightHubAria')}
    >
      {!hub.maximized ? <HubResizerHandle width={hub.width} onPointerDown={resize.handlePointerDown} onKeyDown={resize.handleKeyDown} /> : null}
      <RightSidebarTabBar
        openTabs={hub.openTabs} activeTab={hub.activeTab} maximized={hub.maximized} isGroupChat={isGroupChat}
        runningTaskCount={summary.runningCount} blackboardActiveCount={blackboardActiveCount}
        onSelectTab={setActiveRightSidebarTab} onCloseTab={handleCloseSidebarTab} onAddTab={openRightSidebarTab}
        onToggleMaximize={toggleRightSidebarMaximized} onClosePanel={closeWorkspaceHub}
      />
      <WorkspaceHubWorktreeBar cwd={cwd} onOpen={() => setWorktreeDrawerOpen(true)} />
      <div className="mbot-rs-body">
        <RightSidebarTabContent
          openTabs={hub.openTabs} activeTab={hub.activeTab} conversationId={conversationId} baseUrl={baseUrl}
          cwd={cwd} extraDirs={extraDirs} searchQuery={hub.searchQuery} summary={summary}
        />
      </div>
      <WorktreeCleanupDrawer open={worktreeDrawerOpen} cwd={cwd} baseUrl={baseUrl} onClose={() => setWorktreeDrawerOpen(false)} />
    </aside>
  );
}
