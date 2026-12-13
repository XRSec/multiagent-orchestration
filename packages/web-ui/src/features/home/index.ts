/**
 * Purpose: Barrel entry point for NewCollaborationHome, HeroComposer, RecentLocalSessionsStrip, and pure home selectors.
 * Context: Consumed by App.tsx when activeConversationId === null and available for deterministic unit testing.
 * Exports/Usage: Import NewCollaborationHome, HeroComposer, RecentLocalSessionsStrip, and pure homeModel helpers.
 * Prerequisites: ./NewCollaborationHome.tsx, ./HeroComposer.tsx, ./RecentLocalSessionsStrip.tsx, ./homeModel.ts.
 */
export { NewCollaborationHome, type NewCollaborationHomeProps } from './NewCollaborationHome.tsx';
export { HeroComposer, type HeroComposerProps } from './HeroComposer.tsx';
export { RecentLocalSessionsStrip } from './RecentLocalSessionsStrip.tsx';
export {
  HOME_WORKSPACE_FOLDERS_STORAGE_KEY,
  addHomeWorkspaceFolder,
  buildHeroConversationMembers,
  buildSelectableHeroPartners,
  buildStarterSuggestions,
  extractFolderBasename,
  formatCandidateLaunchBadges,
  harvestWorkspaceOptions,
  loadHomeWorkspaceFolderPrefs,
  normalizePartnerId,
  pickQuickRelayCandidates,
  reconcileSelectedPartnerIds,
  removeHomeWorkspaceFolder,
  resolveDefaultPartnerIds,
  resolveFallbackWorkspaceCwd,
  resolveHeroLaunchSummary,
  resolveHeroSubmissionSpec,
  resolveInitialWorkspaceCwd,
  restoreHiddenWorkspaceFolders,
  saveHomeWorkspaceFolderPrefs,
  type CandidateLaunchBadges,
  type HeroLaunchSummary,
  type HeroSubmissionSpec,
  type HeroSubmissionSpecInput,
  type HomeWorkspaceFolderPrefs,
  type StarterSuggestion,
  type WorkspaceOption,
} from './homeModel.ts';
