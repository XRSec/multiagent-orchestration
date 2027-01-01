/**
 * Purpose: Public barrel entrypoint for the Phase 4B Cindy-aligned Sidebar feature module.
 * Context: Exposes SidebarPane, rail/nav components, DaemonHealthDialog, and pure selectors for Wave 3 integration and testing.
 * Exports/Usage: Import SidebarPane and sidebar selector utilities from './features/sidebar/index.ts'.
 * Prerequisites: ./SidebarPane.tsx, ./sidebarSelectors.ts, and ./importSessionModel.ts.
 */
export { SidebarPane, type SidebarPaneProps } from './SidebarPane.tsx';
export { SidebarTopNav, type SidebarTopNavProps } from './SidebarTopNav.tsx';
export { SidebarInlineSearch, type SidebarInlineSearchProps } from './SidebarInlineSearch.tsx';
export {
  SidebarIconButton,
  type RailDotTone,
  type SidebarIconButtonProps,
} from './SidebarIconButton.tsx';
export { SidebarIconRail, type SidebarIconRailProps } from './SidebarIconRail.tsx';
export { PartnersRosterSection, type PartnersRosterSectionProps } from './PartnersRosterSection.tsx';
export { GroupChatsSection, type GroupChatsSectionProps } from './GroupChatsSection.tsx';
export {
  RestoreBundledGroupsDialog,
  type RestoreBundledGroupsDialogProps,
} from './RestoreBundledGroupsDialog.tsx';
export {
  canSubmitBundledGroupRestore,
  getBundledGroupRestoreHint,
  getInitialSelectedBundledGroupIds,
  resolveBundledGroupSelectionOnOverwriteToggle,
  resolveEligibleRestoreGroupIds,
  shouldRenderGroupChatsSection,
  type GroupChatsVisibilityInput,
} from './bundledGroupsModel.ts';
export {
  GROUP_CHATS_COLLAPSED_STORAGE_KEY,
  deriveSidebarGroupChats,
  filterAndSortGroupChats,
  isSidebarGroupChat,
  partitionGroupChatsAndSessions,
  readGroupChatsCollapsed,
  summarizeCollapsedGroupAttention,
  writeGroupChatsCollapsed,
  type CollapsedGroupAttentionSummary,
  type DeriveSidebarGroupChatsInput,
  type DeriveSidebarGroupChatsResult,
  type FilterAndSortGroupChatsInput,
  type GroupAttentionInput,
  type GroupChatsPartition,
} from './sidebarGroupChats.ts';
export { ConversationRow, type ConversationRowProps } from './ConversationRow.tsx';
export {
  ConversationDeleteDialog,
  ConversationEmptyTrashDialog,
  ConversationRenameDialog,
  TrashConversationsDrawer,
} from './ConversationDialogs.tsx';
export {
  isHiddenSourceSessionConversation,
  partitionActiveAndArchivedConversations,
  partitionConversationsByLifecycle,
  type ConversationLifecyclePartitions,
} from './sidebarShortcutsModel.ts';
export { DaemonHealthDialog, type DaemonHealthDialogProps } from './DaemonHealthDialog.tsx';
export {
  DaemonBrokerDiagnosticsPanel,
  type DaemonBrokerDiagnosticsPanelProps,
} from './DaemonBrokerDiagnosticsPanel.tsx';
export {
  SidebarFooterBar,
  resolveSidebarSettingsAlert,
  resolveVisibleSidebarShortcuts,
  type SidebarFooterBarProps,
  type SidebarSettingsAlert,
  type VisibleSidebarShortcutId,
} from './SidebarFooterBar.tsx';
export {
  countUnimportedCandidates,
  excludeDedicatedPartnerChats,
  filterConversationsByQuery,
  filterPartnersByQuery,
  formatImportMicroBadge,
  formatSidebarTime,
  getBoundPartnerConversationIds,
  getConversationAttention,
  getConversationPreview,
  getConversationRunningSummary,
  getMainActivityTimestamp,
  getMaxConversationSeq,
  getPartnerDisplayName,
  getPartnerInitial,
  getPartnerRosterStatus,
  isDedicatedPartnerChat,
  matchesDedicatedPartner,
  partitionPinnedConversations,
  resolvePartnerLaunchHint,
  sortConversationsByMainActivity,
  type ConversationAttention,
  type ConversationPreview,
  type PartnerLaunchHint,
  type PartnerRosterStatus,
} from './sidebarSelectors.ts';
export {
  extractProjectBasename,
  groupConversationsByProject,
  normalizeProjectKey,
  type ProjectConversationGroup,
} from './sidebarProjectGroups.ts';
export {
  SIDEBAR_VIEW_OPTIONS_STORAGE_KEY,
  createDefaultSidebarViewOptions,
  discoverSidebarProjects,
  filterSortAndGroupConversations,
  focusOnlySidebarProject,
  getSidebarViewOptions,
  hasActiveSidebarFilters,
  isBackgroundConversation,
  normalizeSidebarViewOptions,
  readStoredSidebarViewOptions,
  resetSidebarViewOptions,
  resolveConversationStatusBucket,
  showAllSidebarProjects,
  toggleHiddenProjectKey,
  updateSidebarViewOptions,
  useSidebarViewOptions,
  writeStoredSidebarViewOptions,
  type ConversationStatusBucket,
  type DiscoveredSidebarProject,
  type FilterSortGroupInput,
  type SidebarConversationGroup,
  type SidebarDisplayOptions,
  type SidebarFilterStatus,
  type SidebarGroupBy,
  type SidebarSortBy,
  type SidebarTitleDisplay,
  type SidebarViewOptions,
  type SidebarViewOptionsPatch,
} from './sidebarViewOptions.ts';
export { SidebarViewOptionsMenu, type SidebarViewOptionsMenuProps } from './SidebarViewOptionsMenu.tsx';
export { SectionSortMenu, type SectionSortMenuProps, type SectionSortOption } from './SectionSortMenu.tsx';
export {
  DEFAULT_GROUP_CHAT_SORT_BY,
  DEFAULT_PARTNER_SORT_BY,
  GROUP_CHAT_SORT_OPTIONS,
  PARTNER_SORT_OPTIONS,
  SIDEBAR_SECTION_SORT_STORAGE_KEY,
  createDefaultSidebarSectionSort,
  getSidebarSectionSort,
  normalizeSidebarSectionSort,
  readStoredSidebarSectionSort,
  resetSidebarSectionSort,
  setGroupSortBy,
  setPartnerSortBy,
  sortGroupChats,
  sortPartnerRosterItems,
  sortPartners,
  subscribeSidebarSectionSort,
  updateSidebarSectionSort,
  useSidebarSectionSort,
  writeStoredSidebarSectionSort,
  type GroupChatSortBy,
  type GroupChatSortContext,
  type PartnerSortBy,
  type SidebarSectionSortState,
  type SortPartnerRosterItemsInput,
  type SortPartnersInput,
} from './sidebarSectionSort.ts';
export {
  extractCwdBasename,
  filterImportCandidates,
  formatImportSourceBadge,
  formatStepCountLabel,
  type ImportSourceBadgeSpec,
  type ImportSourceFilter,
} from './importSessionModel.ts';
export {
  areSelectionSetsEqual,
  collectVisibleConversationIds,
  computeShiftRangeSelection,
  findRunningConversationsInBatch,
  isTemporaryOrAutomationConversation,
  pruneSelectedConversationIds,
  resolveBatchArchiveAction,
  resolveContextMenuIntent,
  runBatchWithConcurrency,
  selectAllTemporaryConversationIds,
  toggleConversationSelection,
  type BatchArchiveMode,
  type BatchArchiveResolution,
  type BatchConcurrencyError,
  type BatchConcurrencyResult,
  type BatchPendingConfirm,
  type BatchRunningConversationEntry,
  type CollectVisibleConversationIdsInput,
  type ContextMenuIntent,
  type ConversationMultiSelectBinding,
  type MultiSelectSelectionState,
  type RowClickEventLike,
  type ShiftRangeSelectionInput,
  type VisibleProjectGroupEntry,
  type VisibleWorktreeBucketEntry,
} from './sidebarMultiSelectModel.ts';
export { useSidebarMultiSelect, type UseSidebarMultiSelectInput } from './useSidebarMultiSelect.ts';
export { ConversationBatchMenu, ConversationBatchMenuContent, type ConversationBatchMenuProps } from './ConversationBatchMenu.tsx';
export { SidebarBatchSelectionBar, type SidebarBatchSelectionBarProps } from './SidebarBatchSelectionBar.tsx';
export { BatchConversationActionDialog, type BatchConversationActionDialogProps } from './BatchConversationActionDialog.tsx';
