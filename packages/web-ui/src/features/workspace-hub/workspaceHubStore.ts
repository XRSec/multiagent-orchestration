/**
 * Purpose: External React store managing unified Cindy-style Right Sidebar state (tabs, active tab, width, maximize, and search query).
 * Context: Uses useSyncExternalStore with localStorage width persistence ('mbot.rightSidebarWidth') and deterministic test resets.
 * Exports/Usage: Export RightSidebarTabId, WorkspaceHubState, and store actions/hooks from './workspaceHubStore.ts'.
 * Prerequisites: React 19 (useSyncExternalStore), Node >= 22.18.0 (erasableSyntaxOnly: true).
 */
import { useSyncExternalStore } from 'react';

export type RightSidebarTabId = 'files' | 'tasks' | 'blackboard' | 'thread' | 'expert' | 'btw';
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

export function openRightSidebarTab(tab: RightSidebarTabId): void {
  const nextTabs = currentState.openTabs.includes(tab) ? currentState.openTabs : [...currentState.openTabs, tab];
  const nextFocusMode = tabToFocusMode(tab, currentState.focusMode);
  if (
    currentState.open &&
    currentState.activeTab === tab &&
    currentState.openTabs === nextTabs &&
    currentState.focusMode === nextFocusMode
  ) {
    return;
  }
  currentState = {
    ...currentState,
    open: true,
    openTabs: nextTabs,
    activeTab: tab,
    focusMode: nextFocusMode,
  };
  emit();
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
  currentState = {
    ...currentState,
    openTabs: nextTabs,
    activeTab: nextActive,
  };
  emit();
}

export function toggleRightSidebarPanel(): void {
  const nextOpen = !currentState.open;
  currentState = {
    ...currentState,
    open: nextOpen,
    maximized: nextOpen ? currentState.maximized : false,
  };
  emit();
}

export function setRightSidebarMaximized(maximized: boolean): void {
  if (currentState.maximized === maximized) return;
  currentState = { ...currentState, maximized };
  emit();
}

export function toggleRightSidebarMaximized(): void {
  setRightSidebarMaximized(!currentState.maximized);
}

export function openWorkspaceHub(focusMode: WorkspaceHubFocusMode = 'all'): void {
  const targetTab = focusModeToTab(focusMode) ?? currentState.activeTab ?? (currentState.openTabs[0] ?? 'tasks');
  const nextTabs = currentState.openTabs.includes(targetTab)
    ? currentState.openTabs
    : [...currentState.openTabs, targetTab];
  if (
    currentState.open &&
    currentState.focusMode === focusMode &&
    currentState.activeTab === targetTab &&
    currentState.openTabs === nextTabs
  ) {
    return;
  }
  currentState = {
    ...currentState,
    open: true,
    focusMode,
    openTabs: nextTabs,
    activeTab: targetTab,
  };
  emit();
}

export function closeWorkspaceHub(): void {
  if (!currentState.open && !currentState.maximized) return;
  currentState = { ...currentState, open: false, maximized: false };
  emit();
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
  writeStoredRightSidebarWidth(clamped);
  if (currentState.width === clamped) return;
  currentState = { ...currentState, width: clamped };
  emit();
}

export function setWorkspaceHubSearchQuery(searchQuery: string): void {
  if (currentState.searchQuery === searchQuery) return;
  currentState = { ...currentState, searchQuery };
  emit();
}

export function resetWorkspaceHubState(): void {
  currentState = { ...INITIAL_STATE, openTabs: [] };
  emit();
}
