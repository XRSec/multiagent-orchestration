/**
 * Purpose: Sidebar conversation list view options state, localStorage persistence, useSyncExternalStore hook, and grouping re-exports.
 * Context: Powers Track T15 (groupBy, sortBy, filterStatus, titleDisplay, display toggles, hiddenProjectKeys, showBackgroundWorkspaces).
 * Exports/Usage: Export SidebarViewOptions types, option metadata, store actions, useSidebarViewOptions, hasActiveSidebarFilters, and grouping helpers.
 * Prerequisites: React 19, Node >= 22.18.0 (erasableSyntaxOnly: true), ./sidebarViewGrouping.ts.
 */
import { useSyncExternalStore } from 'react';
import { i18n } from '../../i18n/index.ts';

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
export type SidebarOriginFilter = 'all' | 'user' | 'ai' | 'automation';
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
  readonly originFilter: SidebarOriginFilter;
  readonly titleDisplay: SidebarTitleDisplay;
  readonly display: SidebarDisplayOptions;
  readonly hiddenProjectKeys: readonly string[];
  readonly showBackgroundWorkspaces: boolean;
  readonly showAutomationTasks: boolean;
}

export type SidebarViewOptionsPatch = Partial<Omit<SidebarViewOptions, 'display'>> & {
  display?: Partial<SidebarDisplayOptions>;
};

export const SIDEBAR_GROUP_OPTIONS: readonly { value: SidebarGroupBy; label: string }[] = [
  { value: 'project', get label() { return i18n.t('sidebar:viewOptions.group.project'); } },
  { value: 'status', get label() { return i18n.t('sidebar:viewOptions.group.status'); } },
  { value: 'partner', get label() { return i18n.t('sidebar:viewOptions.group.partner'); } },
  { value: 'time', get label() { return i18n.t('sidebar:viewOptions.group.time'); } },
  { value: 'none', get label() { return i18n.t('sidebar:viewOptions.group.none'); } },
];

export const SIDEBAR_SORT_OPTIONS: readonly { value: SidebarSortBy; label: string }[] = [
  { value: 'activity', get label() { return i18n.t('sidebar:viewOptions.sort.activity'); } },
  { value: 'created', get label() { return i18n.t('sidebar:viewOptions.sort.created'); } },
  { value: 'title', get label() { return i18n.t('sidebar:viewOptions.sort.title'); } },
];

export const SIDEBAR_FILTER_OPTIONS: readonly { value: SidebarFilterStatus; label: string }[] = [
  { value: 'all', get label() { return i18n.t('sidebar:viewOptions.filter.all'); } },
  { value: 'active', get label() { return i18n.t('sidebar:viewOptions.filter.active'); } },
  { value: 'unread', get label() { return i18n.t('sidebar:viewOptions.filter.unread'); } },
  { value: 'group', get label() { return i18n.t('sidebar:viewOptions.filter.group'); } },
  { value: 'dm', get label() { return i18n.t('sidebar:viewOptions.filter.dm'); } },
];

export const SIDEBAR_ORIGIN_OPTIONS: readonly { value: SidebarOriginFilter; label: string }[] = [
  { value: 'all', get label() { return i18n.t('sidebar:viewOptions.origin.all'); } },
  { value: 'user', get label() { return i18n.t('sidebar:viewOptions.origin.user'); } },
  { value: 'ai', get label() { return i18n.t('sidebar:viewOptions.origin.ai'); } },
  { value: 'automation', get label() { return i18n.t('sidebar:viewOptions.origin.automation'); } },
];

export const SIDEBAR_TITLE_OPTIONS: readonly { value: SidebarTitleDisplay; label: string }[] = [
  { value: 'title', get label() { return i18n.t('sidebar:viewOptions.titleDisplay.title'); } },
  { value: 'preview', get label() { return i18n.t('sidebar:viewOptions.titleDisplay.preview'); } },
];

export const SIDEBAR_DISPLAY_ITEMS: readonly { key: keyof SidebarDisplayOptions; label: string }[] = [
  { key: 'showTime', get label() { return i18n.t('sidebar:viewOptions.display.showTime'); } },
  { key: 'showProgress', get label() { return i18n.t('sidebar:viewOptions.display.showProgress'); } },
  { key: 'showSubagentTree', get label() { return i18n.t('sidebar:viewOptions.display.showSubagentTree'); } },
  { key: 'showArchived', get label() { return i18n.t('sidebar:viewOptions.display.showArchived'); } },
];

const GROUP_SET = new Set<string>(SIDEBAR_GROUP_OPTIONS.map((o) => o.value));
const SORT_SET = new Set<string>(SIDEBAR_SORT_OPTIONS.map((o) => o.value));
const FILTER_SET = new Set<string>(SIDEBAR_FILTER_OPTIONS.map((o) => o.value));
const ORIGIN_SET = new Set<string>(SIDEBAR_ORIGIN_OPTIONS.map((o) => o.value));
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
  originFilter: 'all',
  titleDisplay: 'title',
  display: DEFAULT_DISPLAY,
  hiddenProjectKeys: [],
  showBackgroundWorkspaces: true,
  showAutomationTasks: true,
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

function pickEnumOption<T extends string>(val: unknown, allowed: ReadonlySet<string>, fallback: T): T {
  return typeof val === 'string' && allowed.has(val) ? (val as T) : fallback;
}

function pickBooleanOption(val: unknown, fallback: boolean): boolean {
  return typeof val === 'boolean' ? val : fallback;
}

function normalizeDisplayOptions(raw: unknown): SidebarDisplayOptions {
  const rec = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  return {
    showTime: pickBooleanOption(rec.showTime, true),
    showProgress: pickBooleanOption(rec.showProgress, true),
    showSubagentTree: pickBooleanOption(rec.showSubagentTree, true),
    showArchived: pickBooleanOption(rec.showArchived, true),
  };
}

export function normalizeSidebarViewOptions(raw: unknown): SidebarViewOptions {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return createDefaultSidebarViewOptions();
  }
  const rec = raw as Record<string, unknown>;
  return {
    groupBy: pickEnumOption<SidebarGroupBy>(rec.groupBy, GROUP_SET, 'project'),
    sortBy: pickEnumOption<SidebarSortBy>(rec.sortBy, SORT_SET, 'activity'),
    filterStatus: pickEnumOption<SidebarFilterStatus>(rec.filterStatus, FILTER_SET, 'all'),
    originFilter: pickEnumOption<SidebarOriginFilter>(rec.originFilter, ORIGIN_SET, 'all'),
    titleDisplay: pickEnumOption<SidebarTitleDisplay>(rec.titleDisplay, TITLE_SET, 'title'),
    display: normalizeDisplayOptions(rec.display),
    hiddenProjectKeys: normalizeHiddenKeys(rec.hiddenProjectKeys),
    showBackgroundWorkspaces: pickBooleanOption(rec.showBackgroundWorkspaces, true),
    showAutomationTasks: pickBooleanOption(rec.showAutomationTasks, true),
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
  return [
    options.groupBy !== 'project',
    options.sortBy !== 'activity',
    options.filterStatus !== 'all',
    options.originFilter !== 'all',
    options.titleDisplay !== 'title',
    !options.display.showTime,
    !options.display.showProgress,
    !options.display.showSubagentTree,
    !options.display.showArchived,
    options.hiddenProjectKeys.length > 0,
    !options.showBackgroundWorkspaces,
    !options.showAutomationTasks,
  ].some(Boolean);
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
