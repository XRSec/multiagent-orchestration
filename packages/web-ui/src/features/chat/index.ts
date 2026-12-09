/**
 * Purpose: Barrel export for Phase 4B Chat Timeline, 46px Header Bar, and Antigravity Micro-Trajectory feature module.
 * Context: Single entry point for App workbench shell, ThreadDrawer, and Node >= 22.18 test harnesses.
 * Exports/Usage: Export ChatTimelinePane, ConversationHeaderBar, ScopeMessageStream, trajectory UI components, and pure helpers.
 * Prerequisites: React 19, ./trajectoryModel.ts, ./markdownParser.ts, and feature components under src/features/chat/.
 */
export { ChatTimelinePane, type ChatTimelinePaneProps } from './ChatTimelinePane.tsx';
export {
  ConversationHeaderBar,
  MoreMenuDropdown,
  type ConversationHeaderBarProps,
} from './ConversationHeaderBar.tsx';
export {
  ConfirmTrashRunningDialog,
  useGuardedTrashConversation,
  type ConfirmTrashRunningDialogProps,
  type GuardedTrashController,
  type GuardedTrashOptions,
} from './ConfirmTrashRunningDialog.tsx';
export {
  buildTrashRunningWarningText,
  countRunningTasksForConversation,
  dispatchGuardedTrashRequest,
  evaluateTrashInterception,
  type GuardScopeTurnValue,
  type GuardTurnEntry,
  type PendingTrashTarget,
  type RequestGuardedTrashParams,
  type RunningConversationGuardState,
  type TrashInterceptionDecision,
} from './runningConversationGuard.ts';
export { LiveRunningTasksBottomOrb, LiveRunningTasksHeaderTrigger } from './LiveRunningTasksIndicator.tsx';
export {
  GroupBlackboardBody,
  GroupBlackboardDrawer,
  type GroupBlackboardBodyProps,
  type GroupBlackboardDrawerProps,
} from './GroupBlackboardDrawer.tsx';
export { ScopeMessageStream, type ScopeMessageStreamProps } from './ScopeMessageStream.tsx';
export { InlinePermissionBar, type InlinePermissionBarProps } from './InlinePermissionBar.tsx';
export { MarkdownContent, type MarkdownContentProps } from './MarkdownContent.tsx';
export { ThinkingFold, type ThinkingFoldProps } from './ThinkingFold.tsx';
export {
  HistoricalTrajectoryBlock,
  MessageTrajectory,
  type HistoricalTrajectoryBlockProps,
  type MessageTrajectoryProps,
} from './MessageTrajectory.tsx';
export { MessageBubble, type MessageBubbleProps } from './MessageBubble.tsx';
export {
  SettledExecutionSummary,
  partitionSettledSegments,
  type SettledExecutionSummaryProps,
  type SettledSegmentPartition,
} from './SettledExecutionSummary.tsx';
export { ProcessSessionRouteView, type ProcessSessionRouteViewProps } from './ProcessSessionRouteView.tsx';
export { SessionProcessDrawer, type SessionProcessDrawerProps } from './SessionProcessDrawer.tsx';
export {
  SubagentAnchorCard,
  SubagentAnchorStrip,
  type SubagentAnchorCardProps,
  type SubagentAnchorStripProps,
} from './SubagentAnchorStrip.tsx';
export {
  CollapsedStepGroup,
  HandoffSubagentCluster,
  PartnerTurnTrajectory,
  SubagentCluster,
  type CollapsedStepGroupProps,
  type PartnerTurnTrajectoryProps,
  type SubagentClusterProps,
} from './TrajectoryTree.tsx';
export {
  buildTrajectoryGroups,
  computeUnreadDividerMessageId,
  describeStepCall,
  describeSubagentCall,
  formatDurationMs,
  formatThoughtDuration,
  formatToolOutputPreview,
  hasTrajectoryContent,
  isDefineSubagentCall,
  isSubagentToolCall,
  isSuppressedPartnerMessage,
  matchPermissionsToTurn,
  parseMessageTrajectoryMeta,
  resolveTrajectoryDurationMs,
  summarizeStepGroup,
  summarizeSubagentCluster,
  type StepCallDetail,
  type SubagentCallSummary,
  type TrajectoryGroup,
  type TrajectoryStepCategory,
  type TrajectoryStepGroup,
  type TrajectorySubagentGroup,
} from './trajectoryModel.ts';
export {
  isSafeMarkdownHref,
  parseInlineSpans,
  parseMarkdownBlocks,
  tokenizeCodeLine,
  type CodeToken,
  type CodeTokenKind,
  type MarkdownBlock,
  type MarkdownInlineSpan,
  type MarkdownTableAlign,
} from './markdownParser.ts';
