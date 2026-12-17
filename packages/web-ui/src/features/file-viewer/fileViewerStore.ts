/**
 * Purpose: External React-sync store managing global file viewer state and live agent edit notifications.
 * Context: Keeps preview open across trajectory row unmounts and flags "File changed" when agents finish editing the open file.
 * Exports/Usage: Export openFileViewer, closeFileViewer, refreshFileViewer, markFileChangedIfOpen, getFileViewerState, useFileViewerStore, resetFileViewerState.
 * Prerequisites: React 19 (useSyncExternalStore) and ./fileViewerModel.ts.
 */
import { useSyncExternalStore } from 'react';
import { isSameWorkspaceFilePath } from './fileViewerModel.ts';

export interface FileViewerOpenRequest {
  filePath: string;
  cwd?: string;
  initialLine?: number;
  conversationId?: string;
}

export interface FileViewerState {
  open: boolean;
  filePath: string | null;
  cwd: string | null;
  initialLine: number | null;
  conversationId: string | null;
  refreshNonce: number;
  fileChangedNotice: boolean;
}

const INITIAL_STATE: FileViewerState = {
  open: false,
  filePath: null,
  cwd: null,
  initialLine: null,
  conversationId: null,
  refreshNonce: 0,
  fileChangedNotice: false,
};

let state: FileViewerState = INITIAL_STATE;
const listeners = new Set<() => void>();

function emitState(next: FileViewerState): void {
  if (next === state) return;
  state = next;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function getFileViewerState(): FileViewerState {
  return state;
}

export function resetFileViewerState(): void {
  emitState(INITIAL_STATE);
}

export function openFileViewer(request: FileViewerOpenRequest): void {
  const trimmedPath = request.filePath.trim();
  if (!trimmedPath) return;
  const line =
    typeof request.initialLine === 'number' && Number.isFinite(request.initialLine) && request.initialLine > 0
      ? Math.floor(request.initialLine)
      : null;
  emitState({
    open: true,
    filePath: trimmedPath,
    cwd: request.cwd?.trim() || null,
    initialLine: line,
    conversationId: request.conversationId ?? null,
    refreshNonce: state.refreshNonce + 1,
    fileChangedNotice: false,
  });
}

export function closeFileViewer(): void {
  if (!state.open && state.filePath === null) return;
  emitState({
    ...INITIAL_STATE,
    refreshNonce: state.refreshNonce,
  });
}

export function refreshFileViewer(): void {
  if (!state.open) return;
  emitState({
    ...state,
    refreshNonce: state.refreshNonce + 1,
    fileChangedNotice: false,
  });
}

export interface FileChangedMatchOptions {
  resolvedPath?: string | null;
  extraDirs?: readonly string[];
}

function collectCandidateCwds(cwd?: string, extraDirs?: readonly string[]): Array<string | undefined> {
  const candidateCwds: Array<string | undefined> = [cwd];
  if (!extraDirs) return candidateCwds;
  for (const dir of extraDirs) {
    if (dir && !candidateCwds.includes(dir)) candidateCwds.push(dir);
  }
  return candidateCwds;
}

export function markFileChangedIfOpen(
  editedPaths: readonly string[],
  cwd?: string,
  options?: FileChangedMatchOptions,
): void {
  if (!state.open || !state.filePath || editedPaths.length === 0 || state.fileChangedNotice) return;
  const openPaths = options?.resolvedPath ? [options.resolvedPath, state.filePath] : [state.filePath];
  const candidateCwds = collectCandidateCwds(cwd, options?.extraDirs);
  const matched = editedPaths.some((edited) =>
    openPaths.some((openPath) =>
      candidateCwds.some((candCwd) => isSameWorkspaceFilePath(openPath, edited, state.cwd, candCwd)),
    ),
  );
  if (!matched) return;
  emitState({
    ...state,
    fileChangedNotice: true,
  });
}

export function useFileViewerStore(): FileViewerState;
export function useFileViewerStore<T>(selector: (snapshot: FileViewerState) => T): T;
export function useFileViewerStore<T>(selector?: (snapshot: FileViewerState) => T): FileViewerState | T {
  return useSyncExternalStore(
    subscribe,
    () => (selector ? selector(state) : state),
    () => (selector ? selector(state) : state),
  );
}
