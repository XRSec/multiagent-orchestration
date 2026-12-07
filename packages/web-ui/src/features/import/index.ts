/**
 * Purpose: Public barrel entrypoint for the Phase 4B SessionImportModal feature module.
 * Context: Exposes SessionImportModal and pure filtering/grouping helpers for Wave 3 App.tsx integration and tests.
 * Exports/Usage: Import SessionImportModal from './features/import/index.ts'.
 * Prerequisites: ./SessionImportModal.tsx and ./importModalModel.ts.
 */
export { SessionImportModal, type SessionImportModalProps } from './SessionImportModal.tsx';
export {
  SessionImportPanel,
  SessionImportPanelBody,
  ImportBatchFooterBar,
  useSessionImportController,
  type SessionImportPanelProps,
  type ImportBatchFooterBarProps,
} from './SessionImportPanel.tsx';
export { ImportCandidateRow, type ImportCandidateRowProps } from './ImportCandidateRow.tsx';
export {
  computeImportSourcePills,
  filterModalCandidates,
  formatCandidateStepsZh,
  formatImportTimestamp,
  formatShortExternalId,
  formatSourceMicroTag,
  groupCandidatesByProject,
  resolveCandidateConversationId,
  type ImportModalSourceFilter,
  type ImportProjectGroup,
  type ImportSourcePillSpec,
  type SourceMicroTagSpec,
} from './importModalModel.ts';
