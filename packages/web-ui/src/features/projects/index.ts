/**
 * Purpose: Public barrel exports for @multiagent/web-ui first-class projects domain models, store, and UI components.
 * Context: Re-exported by sidebar and home modules without bloating SidebarPane.tsx.
 * Exports/Usage: Import ProjectAvatar, ProjectEditorDialog, ProjectDeleteDialog, ProjectWorktreeSubtree, projectStore, and helpers from '../projects/index.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true).
 */
export * from './worktreePathFolding.ts';
export * from './projectIconModel.ts';
export * from './projectStore.ts';
export * from './projectOwnershipHelpers.ts';
export { ProjectAvatar, ProjectIconPickerPanel, resolveInitialProjectIconTab, type ProjectAvatarProps, type ProjectAvatarSize, type ProjectIconTab } from './ProjectAvatar.tsx';
export {
  ProjectAutoIconBanner,
  formatAutoIconKindLabel,
  resolveEffectiveProjectIcon,
  useProjectAutoIconPreview,
  type ProjectAutoIconBannerProps,
  type ProjectAutoIconPreviewState,
  type UseProjectAutoIconPreviewParams,
} from './ProjectAutoIconBanner.tsx';
export { ProjectEditorDialog, detectGitRepositoryUrlInput, mergeProjectExtraDir, sanitizeProjectFolderPreview, type GitUrlDetectionResult, type ProjectEditorDialogProps, type ProjectSourceMode } from './ProjectEditorDialog.tsx';
export { ProjectFeatureIntroSheet, useProjectFeatureIntroState, PROJECT_INTRO_BENEFITS, type ProjectFeatureIntroSheetProps, type ProjectIntroBenefitItem } from './ProjectFeatureIntroSheet.tsx';
export { MissingWorktreeRestoreBanner, buildMissingWorktreeBannerViewModel, type MissingWorktreeRestoreBannerProps, type MissingWorktreeBannerViewModel } from './MissingWorktreeRestoreBanner.tsx';
export { ProjectDeleteDialog, type ProjectDeleteDialogProps } from './ProjectDeleteDialog.tsx';
export {
  ProjectWorktreeSubtree, CreateWorktreeDialog, bucketConversationsByTree,
  buildDiscoveredProjectSummary, startChatPinnedToWorktree,
  type ProjectTreeBucket, type ProjectWorktreeSubtreeProps,
} from './ProjectWorktreeSubtree.tsx';
