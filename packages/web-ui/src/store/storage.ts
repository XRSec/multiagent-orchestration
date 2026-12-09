/**
 * Purpose: Safe browser localStorage helpers with graceful no-op fallback in Node test environments.
 * Context: Persists per-daemon SSE cursors, theme, read positions, and Phase 4B layout/sidebar preferences.
 * Exports/Usage: Export seq/theme/read-seq helpers plus sidebar, pin, and thread-drawer preference helpers.
 * Prerequisites: ../types/index.ts and ../api/daemonClient.ts.
 */
import { normalizeBaseUrl } from '../api/daemonClient.ts';
import { resolveDefaultDaemonBaseUrl } from '../utils/desktopBridge.ts';
import {
  createDefaultWorkbenchSettings,
  normalizeWorkbenchSettings,
  type ThemeMode,
  type WorkbenchSettings,
} from '../types/index.ts';

const DAEMON_BASE_URL_KEY = 'mbot.daemonBaseUrl';
const SEQ_STORAGE_PREFIX = 'mbot.sse.afterSeq:';
const THEME_STORAGE_KEY = 'mbot.theme';
const READ_SEQ_STORAGE_KEY = 'mbot.lastReadSeq';
const SIDEBAR_COLLAPSED_KEY = 'mbot.ui.sidebarCollapsed';
const SIDEBAR_WIDTH_KEY = 'mbot.ui.sidebarWidth';
const PARTNERS_COLLAPSED_KEY = 'mbot.ui.partnersCollapsed';
const PINNED_CONVS_KEY = 'mbot.ui.pinnedConversations';
const THREAD_DRAWER_WIDTH_KEY = 'mbot.ui.threadDrawerWidth';
const SUBAGENT_PANE_WIDTH_KEY = 'mbot.ui.subagentPaneWidth';
const WORKBENCH_SETTINGS_KEY = 'mbot.ui.workbenchSettings';
const MODEL_FAVORITES_KEY = 'mbot.modelFavorites';
const MODEL_RECENTS_KEY = 'mbot.modelRecents';

export const MODEL_RECENTS_LIMIT = 6;

export const SIDEBAR_WIDTH_MIN = 220;
export const SIDEBAR_WIDTH_MAX = 380;
export const SIDEBAR_WIDTH_DEFAULT = 268;

export const THREAD_DRAWER_WIDTH_MIN = 320;
export const THREAD_DRAWER_WIDTH_MAX = 560;
export const THREAD_DRAWER_WIDTH_DEFAULT = 380;

export const SUBAGENT_PANE_WIDTH_MIN = 340;
export const SUBAGENT_PANE_WIDTH_MAX = 600;
export const SUBAGENT_PANE_WIDTH_DEFAULT = 420;

export function clampSidebarWidth(width: number): number {
  if (!Number.isFinite(width)) return SIDEBAR_WIDTH_DEFAULT;
  return Math.min(SIDEBAR_WIDTH_MAX, Math.max(SIDEBAR_WIDTH_MIN, Math.round(width)));
}

export function clampThreadDrawerWidth(width: number): number {
  if (!Number.isFinite(width)) return THREAD_DRAWER_WIDTH_DEFAULT;
  return Math.min(THREAD_DRAWER_WIDTH_MAX, Math.max(THREAD_DRAWER_WIDTH_MIN, Math.round(width)));
}

export function clampSubagentPaneWidth(width: number): number {
  if (!Number.isFinite(width)) return SUBAGENT_PANE_WIDTH_DEFAULT;
  return Math.min(SUBAGENT_PANE_WIDTH_MAX, Math.max(SUBAGENT_PANE_WIDTH_MIN, Math.round(width)));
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

export function readStoredDaemonBaseUrl(): string {
  const raw = getStorage()?.getItem(DAEMON_BASE_URL_KEY) ?? undefined;
  return normalizeBaseUrl(resolveDefaultDaemonBaseUrl(raw));
}

export function writeStoredDaemonBaseUrl(baseUrl: string): void {
  const storage = getStorage();
  if (!storage) return;
  const normalized = normalizeBaseUrl(baseUrl);
  if (normalized) storage.setItem(DAEMON_BASE_URL_KEY, normalized);
  else storage.removeItem(DAEMON_BASE_URL_KEY);
}

export function getSeqStorageKey(baseUrl: string): string {
  return `${SEQ_STORAGE_PREFIX}${normalizeBaseUrl(baseUrl)}`;
}

export function readStoredSeq(baseUrl: string): number {
  const storage = getStorage();
  if (!storage) return 0;
  const raw = storage.getItem(getSeqStorageKey(baseUrl));
  if (!raw) return 0;
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : 0;
}

export function writeStoredSeq(baseUrl: string, seq: number): void {
  const storage = getStorage();
  if (!storage) return;
  const safeSeq = Number.isInteger(seq) && seq >= 0 ? seq : 0;
  storage.setItem(getSeqStorageKey(baseUrl), String(safeSeq));
}

export function readStoredTheme(): ThemeMode {
  const storage = getStorage();
  if (!storage) return 'light';
  const raw = storage.getItem(THEME_STORAGE_KEY);
  return raw === 'dark' ? 'dark' : 'light';
}

export function writeStoredTheme(theme: ThemeMode): void {
  const storage = getStorage();
  if (!storage) return;
  storage.setItem(THEME_STORAGE_KEY, theme);
}

export function readStoredLastReadSeq(): Record<string, number> {
  const storage = getStorage();
  if (!storage) return {};
  const raw = storage.getItem(READ_SEQ_STORAGE_KEY);
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const result: Record<string, number> = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
        result[key] = value;
      }
    }
    return result;
  } catch {
    return {};
  }
}

export function writeStoredLastReadSeq(map: Record<string, number>): void {
  const storage = getStorage();
  if (!storage) return;
  storage.setItem(READ_SEQ_STORAGE_KEY, JSON.stringify(map));
}

export function readStoredSidebarCollapsed(): boolean {
  const storage = getStorage();
  return storage?.getItem(SIDEBAR_COLLAPSED_KEY) === 'true';
}

export function writeStoredSidebarCollapsed(collapsed: boolean): void {
  getStorage()?.setItem(SIDEBAR_COLLAPSED_KEY, String(collapsed));
}

export function readStoredSidebarWidth(): number {
  const raw = getStorage()?.getItem(SIDEBAR_WIDTH_KEY);
  return raw ? clampSidebarWidth(Number(raw)) : SIDEBAR_WIDTH_DEFAULT;
}

export function writeStoredSidebarWidth(width: number): void {
  getStorage()?.setItem(SIDEBAR_WIDTH_KEY, String(clampSidebarWidth(width)));
}

export function readStoredPartnersCollapsed(): boolean {
  const storage = getStorage();
  return storage?.getItem(PARTNERS_COLLAPSED_KEY) === 'true';
}

export function writeStoredPartnersCollapsed(collapsed: boolean): void {
  getStorage()?.setItem(PARTNERS_COLLAPSED_KEY, String(collapsed));
}

export function readStoredPinnedConversationIds(): string[] {
  const raw = getStorage()?.getItem(PINNED_CONVS_KEY);
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return Array.from(
      new Set(parsed.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)),
    );
  } catch {
    return [];
  }
}

export function writeStoredPinnedConversationIds(ids: readonly string[]): void {
  getStorage()?.setItem(PINNED_CONVS_KEY, JSON.stringify(ids));
}

export function readStoredThreadDrawerWidth(): number {
  const raw = getStorage()?.getItem(THREAD_DRAWER_WIDTH_KEY);
  return raw ? clampThreadDrawerWidth(Number(raw)) : THREAD_DRAWER_WIDTH_DEFAULT;
}

export function writeStoredThreadDrawerWidth(width: number): void {
  getStorage()?.setItem(THREAD_DRAWER_WIDTH_KEY, String(clampThreadDrawerWidth(width)));
}

export function readStoredSubagentPaneWidth(): number {
  const raw = getStorage()?.getItem(SUBAGENT_PANE_WIDTH_KEY);
  return raw ? clampSubagentPaneWidth(Number(raw)) : SUBAGENT_PANE_WIDTH_DEFAULT;
}

export function writeStoredSubagentPaneWidth(width: number): void {
  getStorage()?.setItem(SUBAGENT_PANE_WIDTH_KEY, String(clampSubagentPaneWidth(width)));
}

export function readStoredSettings(): WorkbenchSettings {
  const raw = getStorage()?.getItem(WORKBENCH_SETTINGS_KEY);
  if (!raw) return createDefaultWorkbenchSettings();
  try {
    return normalizeWorkbenchSettings(JSON.parse(raw));
  } catch {
    return createDefaultWorkbenchSettings();
  }
}

export function writeStoredSettings(settings: WorkbenchSettings): void {
  getStorage()?.setItem(WORKBENCH_SETTINGS_KEY, JSON.stringify(settings));
}

function normalizeStringIdList(raw: unknown, maxItems?: number): string[] {
  if (!Array.isArray(raw)) return [];
  const deduped = Array.from(
    new Set(raw.filter((item): item is string => typeof item === 'string' && item.trim().length > 0).map((s) => s.trim())),
  );
  return typeof maxItems === 'number' ? deduped.slice(0, maxItems) : deduped;
}

export function readStoredModelFavorites(): string[] {
  const raw = getStorage()?.getItem(MODEL_FAVORITES_KEY);
  if (!raw) return [];
  try {
    return normalizeStringIdList(JSON.parse(raw));
  } catch {
    return [];
  }
}

export function writeStoredModelFavorites(ids: readonly string[]): void {
  const normalized = normalizeStringIdList(ids);
  getStorage()?.setItem(MODEL_FAVORITES_KEY, JSON.stringify(normalized));
}

export function toggleStoredModelFavorite(modelId: string): string[] {
  const clean = modelId.trim();
  const current = readStoredModelFavorites();
  if (!clean) return current;
  const next = current.includes(clean) ? current.filter((id) => id !== clean) : [...current, clean];
  writeStoredModelFavorites(next);
  return next;
}

export function readStoredModelRecents(): string[] {
  const raw = getStorage()?.getItem(MODEL_RECENTS_KEY);
  if (!raw) return [];
  try {
    return normalizeStringIdList(JSON.parse(raw), MODEL_RECENTS_LIMIT);
  } catch {
    return [];
  }
}

export function writeStoredModelRecents(ids: readonly string[]): void {
  const normalized = normalizeStringIdList(ids, MODEL_RECENTS_LIMIT);
  getStorage()?.setItem(MODEL_RECENTS_KEY, JSON.stringify(normalized));
}

export function pushStoredModelRecent(modelId: string): string[] {
  const clean = modelId.trim();
  const current = readStoredModelRecents();
  if (!clean) return current;
  const next = [clean, ...current.filter((id) => id !== clean)].slice(0, MODEL_RECENTS_LIMIT);
  writeStoredModelRecents(next);
  return next;
}
