/**
 * Purpose: Barrel exports for A-210 split-pane layout, headers, focus context, and 3-mode subagent launch helpers.
 * Context: Provides a single import surface for App.tsx, chat cards, breadcrumbs, workspace hub, and URL sync.
 * Exports/Usage: Export SplitWorkspaceLayout, SplitPaneContainer, SplitPaneHeader, subagentOpenAction, and SplitPaneFocusContext helpers.
 * Prerequisites: ./SplitWorkspaceLayout.tsx, ./SplitPaneContainer.tsx, ./SplitPaneHeader.tsx, ./subagentOpenAction.ts, ./splitPaneFocusContext.ts.
 */
export {
  SplitPaneFocusContext,
  useSplitPaneContext,
  useSplitPaneFocus,
  type SplitPaneFocusValue,
} from './splitPaneFocusContext.ts';
export {
  SplitPaneHeader,
  SplitRightBreadcrumbButton,
  SplitHubFocusBadge,
  SubagentFullPageIconButton,
  type SplitPaneHeaderProps,
} from './SplitPaneHeader.tsx';
export { SplitPaneContainer, type SplitPaneContainerProps } from './SplitPaneContainer.tsx';
export {
  SplitWorkspaceLayout,
  computeClampedSplitRatio,
  useSplitAutoRailNeeded,
  type SplitWorkspaceLayoutProps,
} from './SplitWorkspaceLayout.tsx';
export { SplitDropOverlay, type SplitDropOverlayProps } from './SplitDropOverlay.tsx';
export {
  SPLIT_DRAG_THRESHOLD_PX,
  splitDragStore,
  createSplitDragStore,
  resolveSplitDropZone,
  executeSplitDrop,
  beginSplitPointerDrag,
  getSplitDragSourceKey,
  useSplitDragState,
  useSplitDragActive,
  useIsSplitDragSource,
  type SplitDragPayload,
  type SplitDropZone,
  type SplitDragState,
  type SplitDropRect,
  type ResolveSplitDropZoneParams,
  type SplitDragStore,
  type SplitPointerDownEventLike,
  type BeginSplitPointerDragOptions,
} from './splitDragStore.ts';
export {
  resolveSubagentOpenTarget,
  openSubagentFullPage,
  openSubagentRespectingSplit,
  openManagedSubagentFullPage,
  openManagedSubagentRespectingSplit,
  syncSplitStoreWithChatRoute,
  type SubagentOpenTarget,
  type SubagentClickEventLike,
  type SubagentOpenActionDeps,
} from './subagentOpenAction.ts';
