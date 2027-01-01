/**
 * Purpose: External React store managing unified Cindy-style Right Sidebar state (tabs, active tab, width, maximize, and search query).
 * Context: Uses useSyncExternalStore with localStorage width persistence ('mbot.rightSidebarWidth') and deterministic test resets.
 * Exports/Usage: Export RightSidebarTabId, WorkspaceHubState, workspaceHubActions, and store actions/hooks from './workspaceHubStore.ts'.
 * Prerequisites: React 19 (useSyncExternalStore), ../../store/shallowEqual.ts, Node >= 22.18.0 (erasableSyntaxOnly: true).
 */
import { useSyncExternalStore } from 'react';
import { shallowEqual, useShallowSelector } from '../../store/shallowEqual.ts';

export type RightSidebarTabId = 'files' | 'diff' | 'tasks' | 'blackboard' | 'thread' | 'expert' | 'btw' | 'terminal';
export type WorkspaceHubFocusMode = 'all' | 'files' | 'tasks';

export interface WorkspaceHubState {
  open: boolean;
  width: number;
  focusMode: WorkspaceHubFocusMode;
  searchQuery: string;
  openTabs: RightSidebarTabId[];
  activeTab: RightSidebarTabId | null;
  maximized: boolean;
}

export const WORKSPACE_HUB_WIDTH_MIN = 360;
export const WORKSPACE_HUB_WIDTH_MAX = 680;
export const WORKSPACE_HUB_WIDTH_DEFAULT = 440;
export const RIGHT_SIDEBAR_WIDTH_STORAGE_KEY = 'mbot.rightSidebarWidth';

function readStoredRightSidebarWidth(): number {
  if (typeof localStorage === 'undefined') return WORKSPACE_HUB_WIDTH_DEFAULT;
  try {
    const raw = localStorage.getItem(RIGHT_SIDEBAR_WIDTH_STORAGE_KEY);
    if (!raw) return WORKSPACE_HUB_WIDTH_DEFAULT;
    return clampWorkspaceHubWidth(Number(raw));
  } catch {
    return WORKSPACE_HUB_WIDTH_DEFAULT;
  }
}

function writeStoredRightSidebarWidth(width: number): void {
  if (typeof localStorage === 'undefined') return;
  try {
    localStorage.setItem(RIGHT_SIDEBAR_WIDTH_STORAGE_KEY, String(width));
  } catch {
    // Ignore quota or private mode storage errors.
  }
}

let hubWidthTimer: ReturnType<typeof setTimeout> | null = null;
let pendingHubWidth: number | null = null;
let hubBoundWin: Window | null = null;

function unbindHubWidthFlush(): void {
  if (!hubBoundWin) return;
  hubBoundWin.removeEventListener?.('pagehide', flushWorkspaceHubWidthPersistence);
  hubBoundWin.removeEventListener?.('beforeunload', flushWorkspaceHubWidthPersistence);
  hubBoundWin = null;
}

export function flushWorkspaceHubWidthPersistence(): void {
  if (hubWidthTimer !== null) { globalThis.clearTimeout(hubWidthTimer); hubWidthTimer = null; }
  if (pendingHubWidth !== null) { writeStoredRightSidebarWidth(pendingHubWidth); pendingHubWidth = null; }
  unbindHubWidthFlush();
}

function cancelHubWidthPersistence(): void {
  if (hubWidthTimer !== null) { globalThis.clearTimeout(hubWidthTimer); hubWidthTimer = null; }
  pendingHubWidth = null;
  unbindHubWidthFlush();
}

function scheduleStoredRightSidebarWidth(width: number): void {
  if (typeof globalThis.window === 'undefined') { writeStoredRightSidebarWidth(width); return; }
  pendingHubWidth = width;
  if (hubWidthTimer !== null) globalThis.clearTimeout(hubWidthTimer);
  if (!hubBoundWin) {
    hubBoundWin = globalThis.window;
    hubBoundWin.addEventListener?.('pagehide', flushWorkspaceHubWidthPersistence);
    hubBoundWin.addEventListener?.('beforeunload', flushWorkspaceHubWidthPersistence);
  }
  hubWidthTimer = globalThis.setTimeout(flushWorkspaceHubWidthPersistence, 150);
}

const INITIAL_STATE: WorkspaceHubState = {
  open: false,
  width: WORKSPACE_HUB_WIDTH_DEFAULT,
  focusMode: 'all',
  searchQuery: '',
  openTabs: [],
  activeTab: null,
  maximized: false,
};

let currentState: WorkspaceHubState = {
  ...INITIAL_STATE,
  width: readStoredRightSidebarWidth(),
};
const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of listeners) listener();
}

function commitWorkspaceHubState(next: WorkspaceHubState): void {
  if (shallowEqual(currentState, next)) return;
  currentState = next;
  emit();
}

function tabToFocusMode(tab: RightSidebarTabId, fallback: WorkspaceHubFocusMode): WorkspaceHubFocusMode {
  if (tab === 'files') return 'files';
  if (tab === 'tasks') return 'tasks';
  return fallback;
}

function focusModeToTab(mode: WorkspaceHubFocusMode): RightSidebarTabId | null {
  if (mode === 'files') return 'files';
  if (mode === 'tasks') return 'tasks';
  return null;
}

export function clampWorkspaceHubWidth(width: number): number {
  if (!Number.isFinite(width)) return WORKSPACE_HUB_WIDTH_DEFAULT;
  return Math.min(WORKSPACE_HUB_WIDTH_MAX, Math.max(WORKSPACE_HUB_WIDTH_MIN, Math.round(width)));
}

export function getWorkspaceHubState(): WorkspaceHubState {
  return currentState;
}

export function subscribeWorkspaceHubStore(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useWorkspaceHubStore(): WorkspaceHubState {
  return useSyncExternalStore(subscribeWorkspaceHubStore, getWorkspaceHubState, getWorkspaceHubState);
}

const getWorkspaceHubOpen = (): boolean => currentState.open;

export function useWorkspaceHubOpen(): boolean {
  return useSyncExternalStore(subscribeWorkspaceHubStore, getWorkspaceHubOpen, getWorkspaceHubOpen);
}

export function useWorkspaceHubStoreShallow<T>(selector: (state: WorkspaceHubState) => T): T {
  return useShallowSelector(subscribeWorkspaceHubStore, getWorkspaceHubState, selector);
}

export function openRightSidebarTab(tab: RightSidebarTabId): void {
  const nextTabs = currentState.openTabs.includes(tab) ? currentState.openTabs : [...currentState.openTabs, tab];
  commitWorkspaceHubState({
    ...currentState,
    open: true,
    openTabs: nextTabs,
    activeTab: tab,
    focusMode: tabToFocusMode(tab, currentState.focusMode),
  });
}

export function setActiveRightSidebarTab(tab: RightSidebarTabId): void {
  openRightSidebarTab(tab);
}

export function closeRightSidebarTab(tab: RightSidebarTabId): void {
  const index = currentState.openTabs.indexOf(tab);
  if (index === -1) return;
  const nextTabs = currentState.openTabs.filter((item) => item !== tab);
  const nextActive =
    currentState.activeTab === tab
      ? (nextTabs[index] ?? nextTabs[index - 1] ?? null)
      : currentState.activeTab;
  commitWorkspaceHubState({
    ...currentState,
    openTabs: nextTabs,
    activeTab: nextActive,
  });
}

export function toggleRightSidebarPanel(): void {
  const nextOpen = !currentState.open;
  commitWorkspaceHubState({
    ...currentState,
    open: nextOpen,
    maximized: nextOpen ? currentState.maximized : false,
  });
}

export function setRightSidebarMaximized(maximized: boolean): void {
  commitWorkspaceHubState({ ...currentState, maximized });
}

export function toggleRightSidebarMaximized(): void {
  setRightSidebarMaximized(!currentState.maximized);
}

export function openWorkspaceHub(focusMode: WorkspaceHubFocusMode = 'all'): void {
  const targetTab = focusModeToTab(focusMode) ?? currentState.activeTab ?? (currentState.openTabs[0] ?? 'tasks');
  const nextTabs = currentState.openTabs.includes(targetTab)
    ? currentState.openTabs
    : [...currentState.openTabs, targetTab];
  commitWorkspaceHubState({
    ...currentState,
    open: true,
    focusMode,
    openTabs: nextTabs,
    activeTab: targetTab,
  });
}

export function closeWorkspaceHub(): void {
  commitWorkspaceHubState({ ...currentState, open: false, maximized: false });
}

export function toggleWorkspaceHub(focusMode?: WorkspaceHubFocusMode): void {
  if (!focusMode) {
    toggleRightSidebarPanel();
    return;
  }
  if (!currentState.open || focusMode !== currentState.focusMode) {
    openWorkspaceHub(focusMode);
    return;
  }
  closeWorkspaceHub();
}

export function setWorkspaceHubWidth(width: number): void {
  const clamped = clampWorkspaceHubWidth(width);
  scheduleStoredRightSidebarWidth(clamped);
  commitWorkspaceHubState({ ...currentState, width: clamped });
}

export function setWorkspaceHubSearchQuery(searchQuery: string): void {
  commitWorkspaceHubState({ ...currentState, searchQuery });
}

export function resetWorkspaceHubState(): void {
  cancelHubWidthPersistence();
  const nextTabs = currentState.openTabs.length === 0 ? currentState.openTabs : [];
  commitWorkspaceHubState({ ...INITIAL_STATE, openTabs: nextTabs });
}

export interface WorkspaceHubActions {
  openRightSidebarTab: typeof openRightSidebarTab;
  setActiveRightSidebarTab: typeof setActiveRightSidebarTab;
  closeRightSidebarTab: typeof closeRightSidebarTab;
  toggleRightSidebarPanel: typeof toggleRightSidebarPanel;
  setRightSidebarMaximized: typeof setRightSidebarMaximized;
  toggleRightSidebarMaximized: typeof toggleRightSidebarMaximized;
  openWorkspaceHub: typeof openWorkspaceHub;
  closeWorkspaceHub: typeof closeWorkspaceHub;
  toggleWorkspaceHub: typeof toggleWorkspaceHub;
  setWorkspaceHubWidth: typeof setWorkspaceHubWidth;
  setWorkspaceHubSearchQuery: typeof setWorkspaceHubSearchQuery;
  resetWorkspaceHubState: typeof resetWorkspaceHubState;
}

export const workspaceHubActions: Readonly<WorkspaceHubActions> = Object.freeze({
  openRightSidebarTab,
  setActiveRightSidebarTab,
  closeRightSidebarTab,
  toggleRightSidebarPanel,
  setRightSidebarMaximized,
  toggleRightSidebarMaximized,
  openWorkspaceHub,
  closeWorkspaceHub,
  toggleWorkspaceHub,
  setWorkspaceHubWidth,
  setWorkspaceHubSearchQuery,
  resetWorkspaceHubState,
});
