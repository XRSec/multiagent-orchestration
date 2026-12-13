/**
 * Purpose: Barrel entry point for @multiagent/web-ui unified Right Sidebar & Background Tasks feature.
 * Context: Exports WorkspaceHubPane, RightSidebar subcomponents, workspaceHubStore actions, and pure backgroundTasksModel helpers.
 * Exports/Usage: Import WorkspaceHubPane, useWorkspaceHubStore, openRightSidebarTab, toggleRightSidebarPanel, etc. from './features/workspace-hub/index.ts'.
 * Prerequisites: ./WorkspaceHubPane.tsx, ./RightSidebarTabBar.tsx, ./RightSidebarEmptyState.tsx, ./workspaceHubStore.ts, ./backgroundTasksModel.ts.
 */
export { WorkspaceHubPane, type WorkspaceHubPaneProps } from './WorkspaceHubPane.tsx';
export { RightInspectorPaneHost } from './RightInspectorPaneHost.tsx';
export {
  closeGroupSettingsPane,
  closeRightInspector,
  getRightInspectorTarget,
  openGroupSettingsPane,
  openPartnerSettingsPane,
  resetRightInspectorForTest,
  subscribeRightInspector,
  useRightInspectorTarget,
  type RightInspectorTarget,
} from './rightInspectorStore.ts';
export { RightSidebarTabBar, type RightSidebarTabBarProps } from './RightSidebarTabBar.tsx';
export { RightSidebarEmptyState, type RightSidebarEmptyStateProps } from './RightSidebarEmptyState.tsx';
export { RightSidebarExpertTab, type RightSidebarExpertTabProps } from './RightSidebarExpertTab.tsx';
export { RightSidebarThreadTab, type RightSidebarThreadTabProps } from './RightSidebarThreadTab.tsx';
export { BackgroundTasksSection, type BackgroundTasksSectionProps } from './BackgroundTasksSection.tsx';
export { BgTaskStallBadge, type BgTaskStallBadgeProps } from './BgTaskStallBadge.tsx';
export {
  RIGHT_SIDEBAR_WIDTH_STORAGE_KEY,
  WORKSPACE_HUB_WIDTH_DEFAULT,
  WORKSPACE_HUB_WIDTH_MAX,
  WORKSPACE_HUB_WIDTH_MIN,
  clampWorkspaceHubWidth,
  closeRightSidebarTab,
  closeWorkspaceHub,
  getWorkspaceHubState,
  openRightSidebarTab,
  openWorkspaceHub,
  resetWorkspaceHubState,
  setActiveRightSidebarTab,
  setRightSidebarMaximized,
  setWorkspaceHubSearchQuery,
  setWorkspaceHubWidth,
  subscribeWorkspaceHubStore,
  toggleRightSidebarMaximized,
  toggleRightSidebarPanel,
  toggleWorkspaceHub,
  useWorkspaceHubStore,
  type RightSidebarTabId,
  type WorkspaceHubFocusMode,
  type WorkspaceHubState,
} from './workspaceHubStore.ts';
export {
  collectConversationBackgroundTasks,
  countRunningBackgroundTasks,
  filterBackgroundTasks,
  type BackgroundTaskItem,
  type BackgroundTaskKind,
  type BackgroundTaskStatus,
  type BackgroundTasksSummary,
  type CollectBackgroundTasksParams,
} from './backgroundTasksModel.ts';
