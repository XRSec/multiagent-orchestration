/**
 * Purpose: Sidebar conversation list view options state, localStorage persistence, useSyncExternalStore hook, and grouping re-exports.
 * Context: Powers Track T15 (groupBy, sortBy, filterStatus, titleDisplay, display toggles, hiddenProjectKeys, showBackgroundWorkspaces).
 * Exports/Usage: Export SidebarViewOptions types, option metadata, store actions, useSidebarViewOptions, hasActiveSidebarFilters, and grouping helpers.
 * Prerequisites: React 19, Node >= 22.18.0 (erasableSyntaxOnly: true), ./sidebarViewGrouping.ts.
 */
import { useSyncExternalStore } from 'react';

export {
  discoverSidebarProjects,
  filterSortAndGroupConversations,
  isBackgroundConversation,
  resolveConversationStatusBucket,
  type ConversationStatusBucket,
  type DiscoveredSidebarProject,
  type FilterSortGroupInput,
  type SidebarConversationGroup,
} from './sidebarViewGrouping.ts';

export const SIDEBAR_VIEW_OPTIONS_STORAGE_KEY = 'mbot.sidebarViewOptions.v1';

export type SidebarGroupBy = 'project' | 'status' | 'partner' | 'time' | 'none';
export type SidebarSortBy = 'activity' | 'created' | 'title';
export type SidebarFilterStatus = 'all' | 'active' | 'unread' | 'group' | 'dm';
export type SidebarTitleDisplay = 'title' | 'preview';

export interface SidebarDisplayOptions {
  readonly showTime: boolean;
  readonly showProgress: boolean;
  readonly showSubagentTree: boolean;
  readonly showArchived: boolean;
}

export interface SidebarViewOptions {
  readonly groupBy: SidebarGroupBy;
  readonly sortBy: SidebarSortBy;
  readonly filterStatus: SidebarFilterStatus;
  readonly titleDisplay: SidebarTitleDisplay;
  readonly display: SidebarDisplayOptions;
  readonly hiddenProjectKeys: readonly string[];
  readonly showBackgroundWorkspaces: boolean;
}

export type SidebarViewOptionsPatch = Partial<Omit<SidebarViewOptions, 'display'>> & {
  display?: Partial<SidebarDisplayOptions>;
};

export const SIDEBAR_GROUP_OPTIONS: readonly { value: SidebarGroupBy; label: string }[] = [
  { value: 'project', label: '项目' },
  { value: 'status', label: '运行状态' },
  { value: 'partner', label: '伙伴' },
  { value: 'time', label: '时间' },
  { value: 'none', label: '不分组' },
];

export const SIDEBAR_SORT_OPTIONS: readonly { value: SidebarSortBy; label: string }[] = [
  { value: 'activity', label: '最近活跃' },
  { value: 'created', label: '创建时间' },
  { value: 'title', label: '标题' },
];

export const SIDEBAR_FILTER_OPTIONS: readonly { value: SidebarFilterStatus; label: string }[] = [
  { value: 'all', label: '全部' },
  { value: 'active', label: '进行中' },
  { value: 'unread', label: '未读' },
  { value: 'group', label: '仅群聊' },
  { value: 'dm', label: '仅单聊' },
];

export const SIDEBAR_TITLE_OPTIONS: readonly { value: SidebarTitleDisplay; label: string }[] = [
  { value: 'title', label: '标题' },
  { value: 'preview', label: '标题 + 预览' },
];

export const SIDEBAR_DISPLAY_ITEMS: readonly { key: keyof SidebarDisplayOptions; label: string }[] = [
  { key: 'showTime', label: '显示时间戳' },
  { key: 'showProgress', label: '显示运行进度' },
  { key: 'showSubagentTree', label: '显示子 Agent 树' },
  { key: 'showArchived', label: '显示已归档' },
];

const GROUP_SET = new Set<string>(SIDEBAR_GROUP_OPTIONS.map((o) => o.value));
const SORT_SET = new Set<string>(SIDEBAR_SORT_OPTIONS.map((o) => o.value));
const FILTER_SET = new Set<string>(SIDEBAR_FILTER_OPTIONS.map((o) => o.value));
const TITLE_SET = new Set<string>(SIDEBAR_TITLE_OPTIONS.map((o) => o.value));

const DEFAULT_DISPLAY: SidebarDisplayOptions = {
  showTime: true,
  showProgress: true,
  showSubagentTree: true,
  showArchived: true,
};

const DEFAULT_OPTIONS: SidebarViewOptions = {
  groupBy: 'project',
  sortBy: 'activity',
  filterStatus: 'all',
  titleDisplay: 'title',
  display: DEFAULT_DISPLAY,
  hiddenProjectKeys: [],
  showBackgroundWorkspaces: true,
};

export function createDefaultSidebarViewOptions(): SidebarViewOptions {
  return {
    ...DEFAULT_OPTIONS,
    display: { ...DEFAULT_DISPLAY },
    hiddenProjectKeys: [],
  };
}

function normalizeHiddenKeys(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return Array.from(
    new Set(raw.filter((item): item is string => typeof item === 'string' && item.trim().length > 0).map((s) => s.trim())),
  );
}

export function normalizeSidebarViewOptions(raw: unknown): SidebarViewOptions {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return createDefaultSidebarViewOptions();
  }
  const rec = raw as Record<string, unknown>;
  const rawDisplay = rec.display && typeof rec.display === 'object' && !Array.isArray(rec.display)
    ? (rec.display as Record<string, unknown>)
    : {};

  return {
    groupBy: typeof rec.groupBy === 'string' && GROUP_SET.has(rec.groupBy) ? (rec.groupBy as SidebarGroupBy) : 'project',
    sortBy: typeof rec.sortBy === 'string' && SORT_SET.has(rec.sortBy) ? (rec.sortBy as SidebarSortBy) : 'activity',
    filterStatus: typeof rec.filterStatus === 'string' && FILTER_SET.has(rec.filterStatus)
      ? (rec.filterStatus as SidebarFilterStatus)
      : 'all',
    titleDisplay: typeof rec.titleDisplay === 'string' && TITLE_SET.has(rec.titleDisplay)
      ? (rec.titleDisplay as SidebarTitleDisplay)
      : 'title',
    display: {
      showTime: typeof rawDisplay.showTime === 'boolean' ? rawDisplay.showTime : true,
      showProgress: typeof rawDisplay.showProgress === 'boolean' ? rawDisplay.showProgress : true,
      showSubagentTree: typeof rawDisplay.showSubagentTree === 'boolean' ? rawDisplay.showSubagentTree : true,
      showArchived: typeof rawDisplay.showArchived === 'boolean' ? rawDisplay.showArchived : true,
    },
    hiddenProjectKeys: normalizeHiddenKeys(rec.hiddenProjectKeys),
    showBackgroundWorkspaces: typeof rec.showBackgroundWorkspaces === 'boolean' ? rec.showBackgroundWorkspaces : true,
  };
}

function getStorage(): Storage | null {
  if (typeof globalThis.window === 'undefined') {
    const desc = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
    if (!desc || !('value' in desc)) return null;
  }
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

export function readStoredSidebarViewOptions(): SidebarViewOptions {
  const storage = getStorage();
  if (!storage) return createDefaultSidebarViewOptions();
  const raw = storage.getItem(SIDEBAR_VIEW_OPTIONS_STORAGE_KEY);
  if (!raw) return createDefaultSidebarViewOptions();
  try {
    return normalizeSidebarViewOptions(JSON.parse(raw));
  } catch {
    return createDefaultSidebarViewOptions();
  }
}

export function writeStoredSidebarViewOptions(options: SidebarViewOptions): void {
  const storage = getStorage();
  if (!storage) return;
  try {
    storage.setItem(SIDEBAR_VIEW_OPTIONS_STORAGE_KEY, JSON.stringify(options));
  } catch {
    // Ignore storage quota / private mode failures gracefully.
  }
}

export function hasActiveSidebarFilters(options: SidebarViewOptions): boolean {
  return (
    options.groupBy !== 'project' ||
    options.sortBy !== 'activity' ||
    options.filterStatus !== 'all' ||
    options.titleDisplay !== 'title' ||
    !options.display.showTime ||
    !options.display.showProgress ||
    !options.display.showSubagentTree ||
    !options.display.showArchived ||
    options.hiddenProjectKeys.length > 0 ||
    !options.showBackgroundWorkspaces
  );
}

let cachedOptions: SidebarViewOptions | null = null;
let cachedStorage: Storage | null | undefined;
const listeners = new Set<() => void>();

function notifyListeners(): void {
  for (const listener of listeners) {
    listener();
  }
}

export function getSidebarViewOptions(): SidebarViewOptions {
  const storage = getStorage();
  if (cachedOptions === null || storage !== cachedStorage) {
    cachedStorage = storage;
    cachedOptions = readStoredSidebarViewOptions();
  }
  return cachedOptions;
}

function commitSidebarViewOptions(next: SidebarViewOptions): SidebarViewOptions {
  cachedStorage = getStorage();
  cachedOptions = next;
  writeStoredSidebarViewOptions(next);
  notifyListeners();
  return next;
}

export function updateSidebarViewOptions(patch: SidebarViewOptionsPatch): SidebarViewOptions {
  const current = getSidebarViewOptions();
  const next = normalizeSidebarViewOptions({
    ...current,
    ...patch,
    display: patch.display ? { ...current.display, ...patch.display } : current.display,
  });
  return commitSidebarViewOptions(next);
}

export function resetSidebarViewOptions(): SidebarViewOptions {
  return commitSidebarViewOptions(createDefaultSidebarViewOptions());
}

export function toggleHiddenProjectKey(projectKey: string): SidebarViewOptions {
  const current = getSidebarViewOptions();
  const clean = projectKey.trim();
  if (!clean) return current;
  const exists = current.hiddenProjectKeys.includes(clean);
  const nextKeys = exists
    ? current.hiddenProjectKeys.filter((k) => k !== clean)
    : [...current.hiddenProjectKeys, clean];
  return updateSidebarViewOptions({ hiddenProjectKeys: nextKeys });
}

export function showAllSidebarProjects(): SidebarViewOptions {
  return updateSidebarViewOptions({ hiddenProjectKeys: [] });
}

export function focusOnlySidebarProject(
  projectKey: string,
  allProjectKeys: readonly string[],
): SidebarViewOptions {
  const nextHidden = allProjectKeys.filter((k) => k !== projectKey);
  return updateSidebarViewOptions({ hiddenProjectKeys: nextHidden });
}

export function subscribeSidebarViewOptions(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useSidebarViewOptions(): SidebarViewOptions {
  return useSyncExternalStore(
    subscribeSidebarViewOptions,
    getSidebarViewOptions,
    () => DEFAULT_OPTIONS,
  );
}
