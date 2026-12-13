/**
 * Purpose: LocalStorage-persisted terminal preferences store (fontSize 11..20, cursorStyle, preferredShellId, splitMode).
 * Context: Uses useSyncExternalStore with zero DOM/CSS imports so Node unit tests import and exercise persistence directly.
 * Exports/Usage: Export constants, normalize/load/save helpers, store actions, and useTerminalPreferences hook.
 * Prerequisites: React 19 (useSyncExternalStore), Node >= 22.18.0 (erasableSyntaxOnly: true).
 */
import { useSyncExternalStore } from 'react';

export const TERMINAL_PREFERENCES_STORAGE_KEY = 'mbot.terminal.preferences.v1';
export const TERMINAL_FONT_SIZE_MIN = 11;
export const TERMINAL_FONT_SIZE_MAX = 20;
export const TERMINAL_FONT_SIZE_DEFAULT = 13;

export type TerminalCursorStyle = 'block' | 'underline' | 'bar';
export type TerminalSplitMode = 'single' | 'horizontal' | 'vertical';

export interface TerminalPreferences {
  readonly fontSize: number;
  readonly cursorStyle: TerminalCursorStyle;
  readonly preferredShellId: string;
  readonly splitMode: TerminalSplitMode;
}

export const DEFAULT_TERMINAL_PREFERENCES: TerminalPreferences = {
  fontSize: TERMINAL_FONT_SIZE_DEFAULT,
  cursorStyle: 'block',
  preferredShellId: '',
  splitMode: 'single',
};

const VALID_CURSOR_STYLES = new Set<TerminalCursorStyle>(['block', 'underline', 'bar']);
const VALID_SPLIT_MODES = new Set<TerminalSplitMode>(['single', 'horizontal', 'vertical']);

export function clampTerminalFontSize(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return TERMINAL_FONT_SIZE_DEFAULT;
  return Math.min(TERMINAL_FONT_SIZE_MAX, Math.max(TERMINAL_FONT_SIZE_MIN, Math.round(value)));
}

export function normalizeTerminalPreferences(raw: unknown): TerminalPreferences {
  if (!raw || typeof raw !== 'object') return DEFAULT_TERMINAL_PREFERENCES;
  const obj = raw as Record<string, unknown>;
  const cursorStyle = VALID_CURSOR_STYLES.has(obj.cursorStyle as TerminalCursorStyle)
    ? (obj.cursorStyle as TerminalCursorStyle)
    : DEFAULT_TERMINAL_PREFERENCES.cursorStyle;
  const splitMode = VALID_SPLIT_MODES.has(obj.splitMode as TerminalSplitMode)
    ? (obj.splitMode as TerminalSplitMode)
    : DEFAULT_TERMINAL_PREFERENCES.splitMode;
  const preferredShellId = typeof obj.preferredShellId === 'string' ? obj.preferredShellId.trim() : '';
  return {
    fontSize: clampTerminalFontSize(obj.fontSize),
    cursorStyle,
    preferredShellId,
    splitMode,
  };
}

function getDefaultStorage(): Storage | null {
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

export function loadTerminalPreferences(storage: Pick<Storage, 'getItem'> | null = getDefaultStorage()): TerminalPreferences {
  if (!storage) return DEFAULT_TERMINAL_PREFERENCES;
  try {
    const raw = storage.getItem(TERMINAL_PREFERENCES_STORAGE_KEY);
    if (!raw) return DEFAULT_TERMINAL_PREFERENCES;
    return normalizeTerminalPreferences(JSON.parse(raw) as unknown);
  } catch {
    return DEFAULT_TERMINAL_PREFERENCES;
  }
}

export function saveTerminalPreferences(
  prefs: TerminalPreferences,
  storage: Pick<Storage, 'setItem'> | null = getDefaultStorage(),
): void {
  if (!storage) return;
  try {
    storage.setItem(TERMINAL_PREFERENCES_STORAGE_KEY, JSON.stringify(prefs));
  } catch {
    /* Ignore storage quota or restricted context errors. */
  }
}

let cachedPreferences: TerminalPreferences | null = null;
const listeners = new Set<() => void>();

function ensureLoaded(): TerminalPreferences {
  if (!cachedPreferences) cachedPreferences = loadTerminalPreferences();
  return cachedPreferences;
}

function emit(): void {
  for (const listener of listeners) listener();
}

export const getTerminalPreferences = (): TerminalPreferences => ensureLoaded();

export function subscribeTerminalPreferences(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export const useTerminalPreferences = (): TerminalPreferences =>
  useSyncExternalStore(subscribeTerminalPreferences, getTerminalPreferences, getTerminalPreferences);

export function updateTerminalPreferences(
  patch: Partial<TerminalPreferences>,
  storage: Pick<Storage, 'setItem'> | null = getDefaultStorage(),
): TerminalPreferences {
  const prev = ensureLoaded();
  const next = normalizeTerminalPreferences({ ...prev, ...patch });
  if (
    prev.fontSize === next.fontSize
    && prev.cursorStyle === next.cursorStyle
    && prev.preferredShellId === next.preferredShellId
    && prev.splitMode === next.splitMode
  ) {
    return prev;
  }
  cachedPreferences = next;
  saveTerminalPreferences(next, storage);
  emit();
  return next;
}

export function resetTerminalPreferences(storage: Pick<Storage, 'removeItem'> | null = getDefaultStorage()): void {
  cachedPreferences = DEFAULT_TERMINAL_PREFERENCES;
  try { storage?.removeItem(TERMINAL_PREFERENCES_STORAGE_KEY); } catch { /* ignore */ }
  emit();
}
