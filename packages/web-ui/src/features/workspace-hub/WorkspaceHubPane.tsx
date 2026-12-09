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
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import { daemonStore, useDaemonStore } from '../../store/daemonStore.ts';
import { selectReconciledConversationTasks } from '../../store/runningTasksSelector.ts';
import { useResolvedSubagentStatuses } from '../../store/subagentResolvedStatusStore.ts';
import { countActiveBlackboardDigests, toScopeKey } from '../../types/index.ts';
import { GroupBlackboardBody } from '../chat/GroupBlackboardDrawer.tsx';
import { isSidebarGroupChat } from '../sidebar/sidebarGroupChats.ts';
import { BackgroundTasksSection } from './BackgroundTasksSection.tsx';
import { RightSidebarBtwTab } from './RightSidebarBtwTab.tsx';
import { RightSidebarEmptyState } from './RightSidebarEmptyState.tsx';
import { RightSidebarExpertTab } from './RightSidebarExpertTab.tsx';
import { HubSearchInput, RightSidebarFilesTab } from './RightSidebarFilesTab.tsx';
import { RightSidebarTabBar } from './RightSidebarTabBar.tsx';
import { RightSidebarThreadTab } from './RightSidebarThreadTab.tsx';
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

function useHubResize(currentWidth: number) {
  const [resizing, setResizing] = useState(false);

  const handlePointerDown = useCallback((event: ReactPointerEvent<HTMLDivElement>): void => {
    if (event.button !== 0) return;
    event.preventDefault();
    const startX = event.clientX;
    const startWidth = currentWidth;
    setResizing(true);
    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';

    const onMove = (ev: PointerEvent): void => setWorkspaceHubWidth(startWidth + (startX - ev.clientX));
    const onStop = (): void => {
      setResizing(false);
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onStop);
      window.removeEventListener('pointercancel', onStop);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onStop);
    window.addEventListener('pointercancel', onStop);
  }, [currentWidth]);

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
  const [taskQuery, setTaskQuery] = useState('');
  const openSubagentPanes = useDaemonStore((s) => s.openSubagentPanes);
  const filteredSummary = useMemo(() => filterBackgroundTasks(summary, taskQuery), [summary, taskQuery]);

  return (
    <div className="mbot-rs-tabpanel mbot-rs-tabpanel--scroll" style={{ display: active ? 'flex' : 'none' }} data-testid="right-sidebar-panel-tasks">
      <HubSearchInput
        query={taskQuery}
        placeholder="搜索后台任务…"
        ariaLabel="搜索后台任务"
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
  return (
    <div
      className="mbot-hub-pane__resizer"
      role="separator"
      tabIndex={0}
      aria-orientation="vertical"
      aria-label="调整右侧栏宽度"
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
  return { activeThreadId, summary, cwd: conv?.cwd ?? '', blackboardActiveCount, isGroupChat };
}

function useAutoOpenThreadTab(activeThreadId: string | null): void {
  const prevThreadIdRef = useRef<string | null>(activeThreadId);
  useEffect(() => {
    if (activeThreadId && activeThreadId !== prevThreadIdRef.current) {
      openRightSidebarTab('thread');
    }
    prevThreadIdRef.current = activeThreadId;
  }, [activeThreadId]);
}

function RightSidebarBlackboardPanel({ active, conversationId }: { active: boolean; conversationId: string | null }) {
  return (
    <div className="mbot-rs-tabpanel mbot-rs-tabpanel--scroll" style={{ display: active ? 'flex' : 'none' }} data-testid="right-sidebar-panel-blackboard">
      {conversationId ? <GroupBlackboardBody conversationId={conversationId} active={active} /> : <div className="mbot-hub-empty">请先选择一个对话</div>}
    </div>
  );
}

function RightSidebarTabContent({
  openTabs,
  activeTab,
  conversationId,
  baseUrl,
  cwd,
  searchQuery,
  summary,
}: {
  openTabs: readonly RightSidebarTabId[];
  activeTab: RightSidebarTabId | null;
  conversationId: string | null;
  baseUrl: string;
  cwd: string;
  searchQuery: string;
  summary: BackgroundTasksSummary;
}) {
  if (openTabs.length === 0 || activeTab === null) {
    return <RightSidebarEmptyState onAddTab={openRightSidebarTab} />;
  }

  return (
    <>
      {openTabs.includes('files') ? <RightSidebarFilesTab active={activeTab === 'files'} baseUrl={baseUrl} cwd={cwd} conversationId={conversationId} query={searchQuery} /> : null}
      {openTabs.includes('tasks') ? <TasksTabPanel active={activeTab === 'tasks'} summary={summary} conversationId={conversationId} baseUrl={baseUrl} /> : null}
      {openTabs.includes('blackboard') ? <RightSidebarBlackboardPanel active={activeTab === 'blackboard'} conversationId={conversationId} /> : null}
      {openTabs.includes('thread') ? (
        <div className="mbot-rs-tabpanel" style={{ display: activeTab === 'thread' ? 'flex' : 'none' }} data-testid="right-sidebar-panel-thread">
          <RightSidebarThreadTab conversationId={conversationId} />
        </div>
      ) : null}
      {openTabs.includes('expert') ? <RightSidebarExpertTab active={activeTab === 'expert'} conversationId={conversationId} baseUrl={baseUrl} /> : null}
      {openTabs.includes('btw') ? <RightSidebarBtwTab active={activeTab === 'btw'} conversationId={conversationId} baseUrl={baseUrl} /> : null}
    </>
  );
}

function handleCloseSidebarTab(tab: RightSidebarTabId): void {
  closeRightSidebarTab(tab);
  if (tab === 'thread') daemonStore.closeThread();
}

export function WorkspaceHubPane({ conversationId }: WorkspaceHubPaneProps) {
  const hub = useWorkspaceHubStore();
  const baseUrl = useDaemonStore((s) => s.daemonBaseUrl);
  const resize = useHubResize(hub.width);
  const { activeThreadId, summary, cwd, blackboardActiveCount, isGroupChat } = useConversationHubData(conversationId);
  useAutoOpenThreadTab(activeThreadId);

  if (!hub.open) return null;

  return (
    <aside
      className={`mbot-hub-pane${hub.maximized ? ' mbot-hub-pane--maximized' : ''}`}
      style={hub.maximized ? undefined : { width: `${hub.width}px` }}
      data-resizing={!hub.maximized && resize.resizing ? true : undefined}
      data-testid="workspace-hub-pane"
      aria-label="右侧工作栏"
    >
      {!hub.maximized ? (
        <HubResizerHandle width={hub.width} onPointerDown={resize.handlePointerDown} onKeyDown={resize.handleKeyDown} />
      ) : null}
      <RightSidebarTabBar
        openTabs={hub.openTabs}
        activeTab={hub.activeTab}
        maximized={hub.maximized}
        isGroupChat={isGroupChat}
        runningTaskCount={summary.runningCount}
        blackboardActiveCount={blackboardActiveCount}
        onSelectTab={setActiveRightSidebarTab}
        onCloseTab={handleCloseSidebarTab}
        onAddTab={openRightSidebarTab}
        onToggleMaximize={toggleRightSidebarMaximized}
        onClosePanel={closeWorkspaceHub}
      />
      <div className="mbot-rs-body">
        <RightSidebarTabContent
          openTabs={hub.openTabs}
          activeTab={hub.activeTab}
          conversationId={conversationId}
          baseUrl={baseUrl}
          cwd={cwd}
          searchQuery={hub.searchQuery}
          summary={summary}
        />
      </div>
    </aside>
  );
}
