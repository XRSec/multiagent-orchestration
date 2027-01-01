/**
 * Purpose: External theme style preset store ('cindy' | 'onyx') with Node-safe localStorage persistence and DOM sync.
 * Context: Supports instant switching between default Cindy Warm Ivory and optional AGY Onyx without modifying daemonStore contracts.
 * Exports/Usage: Export ThemeStyle, THEME_STYLE_STORAGE_KEY, normalizeThemeStyle, getThemeStyle, setThemeStyle, applyDocumentThemeStyle, subscribeThemeStyle, and useThemeStyle.
 * Prerequisites: React 19 (useSyncExternalStore), Node >= 22.18 ESM (erasableSyntaxOnly: true).
 */
import { useSyncExternalStore } from 'react';

export const THEME_STYLE_STORAGE_KEY = 'mbot.themeStyle';

export type ThemeStyle = 'cindy' | 'onyx';

const listeners = new Set<() => void>();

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

export function normalizeThemeStyle(raw: unknown): ThemeStyle {
  return raw === 'onyx' ? 'onyx' : 'cindy';
}

function readStoredThemeStyle(): ThemeStyle {
  const storage = getStorage();
  if (!storage) return 'cindy';
  try {
    return normalizeThemeStyle(storage.getItem(THEME_STYLE_STORAGE_KEY));
  } catch {
    return 'cindy';
  }
}

let currentThemeStyle: ThemeStyle = readStoredThemeStyle();
let memoryFallbackOnly = false;

export function getThemeStyle(): ThemeStyle {
  const storage = getStorage();
  if (!storage || memoryFallbackOnly) return currentThemeStyle;
  try {
    currentThemeStyle = normalizeThemeStyle(storage.getItem(THEME_STYLE_STORAGE_KEY));
  } catch {
    // Keep cached in-memory preset when storage access throws.
  }
  return currentThemeStyle;
}

export function applyDocumentThemeStyle(style: ThemeStyle = getThemeStyle()): ThemeStyle {
  const normalized = normalizeThemeStyle(style);
  if (typeof document !== 'undefined' && document?.documentElement?.dataset) {
    document.documentElement.dataset.themeStyle = normalized;
  }
  return normalized;
}

export function setThemeStyle(style: ThemeStyle): ThemeStyle {
  const normalized = normalizeThemeStyle(style);
  currentThemeStyle = normalized;
  const storage = getStorage();
  if (!storage) {
    memoryFallbackOnly = true;
  } else {
    try {
      storage.setItem(THEME_STYLE_STORAGE_KEY, normalized);
      memoryFallbackOnly = false;
    } catch {
      memoryFallbackOnly = true;
    }
  }
  applyDocumentThemeStyle(normalized);
  for (const listener of listeners) {
    listener();
  }
  return normalized;
}

export function subscribeThemeStyle(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useThemeStyle(): ThemeStyle {
  return useSyncExternalStore(subscribeThemeStyle, getThemeStyle, () => 'cindy');
}
