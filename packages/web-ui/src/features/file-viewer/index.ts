/**
 * Purpose: Public barrel exports for the global file viewer feature.
 * Context: Consumed by App.tsx, MarkdownContent.tsx, TrajectoryTree.tsx, and verification tests.
 * Exports/Usage: Export GlobalFileViewerHost, store actions/hooks, and pure file reference/formatting helpers.
 * Prerequisites: GlobalFileViewerHost.tsx, fileViewerStore.ts, and fileViewerModel.ts.
 */
export { GlobalFileViewerHost } from './GlobalFileViewerHost.tsx';
export {
  openFileViewer,
  closeFileViewer,
  refreshFileViewer,
  markFileChangedIfOpen,
  getFileViewerState,
  useFileViewerStore,
  resetFileViewerState,
  type FileViewerOpenRequest,
  type FileViewerState,
} from './fileViewerStore.ts';
export {
  parseFileReference,
  formatFileChipLabel,
  isInlineFileChipCandidate,
  splitCandidatePath,
  extractEditedPathsFromTurn,
  extractToolCallFileTarget,
  parseCsvRows,
  findLineMatches,
  formatFileSize,
  type ParsedFileReference,
} from './fileViewerModel.ts';
