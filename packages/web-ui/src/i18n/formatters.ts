/**
 * Purpose: Locale state persistence, effective locale resolution, and Intl formatting helpers.
 * Context: Coordinates localStorage['mbot.locale.v1'], document.documentElement.lang, and i18next language synchronously.
 * Exports/Usage: Re-exported via src/i18n/index.ts for main.tsx, store hydration, and UI components.
 * Prerequisites: i18next >= 27, ../types/settings.ts, Node >= 22.18 ESM.
 */
import i18next from 'i18next';
import type { UiLocale } from '../types/settings.ts';

export const UI_LOCALE_STORAGE_KEY = 'mbot.locale.v1';

export type EffectiveUiLocale = 'zh-CN' | 'en-US';

const localeListeners = new Set<() => void>();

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

function normalizeUiLocaleValue(raw: unknown): UiLocale {
  return raw === 'zh-CN' || raw === 'en-US' || raw === 'system' ? raw : 'system';
}

function matchNavigatorLocale(rawLang: string | null | undefined): EffectiveUiLocale {
  const tag = typeof rawLang === 'string' ? rawLang.trim().toLowerCase() : '';
  if (!tag) return 'zh-CN';
  if (tag.startsWith('zh')) return 'zh-CN';
  if (tag.startsWith('en')) return 'en-US';
  return 'en-US';
}

function readBrowserNavigatorLanguage(): string | undefined {
  if (typeof window === 'undefined') return undefined;
  const nav = globalThis.navigator;
  if (!nav) return undefined;
  if (Array.isArray(nav.languages) && typeof nav.languages[0] === 'string' && nav.languages[0].trim()) {
    return nav.languages[0];
  }
  return typeof nav.language === 'string' ? nav.language : undefined;
}

export function resolveEffectiveLocale(
  pref?: UiLocale | string | null,
  navigatorLang?: string | null,
): EffectiveUiLocale {
  if (pref === 'zh-CN') return 'zh-CN';
  if (pref === 'en-US') return 'en-US';
  if (typeof navigatorLang === 'string' && navigatorLang.trim().length > 0) {
    return matchNavigatorLocale(navigatorLang);
  }
  if (typeof window === 'undefined') {
    return 'zh-CN';
  }
  return matchNavigatorLocale(readBrowserNavigatorLanguage());
}

export function getStoredUiLocale(): UiLocale {
  const storage = getStorage();
  if (!storage) return 'system';
  return normalizeUiLocaleValue(storage.getItem(UI_LOCALE_STORAGE_KEY));
}

let currentUiLocale: UiLocale = getStoredUiLocale();

function syncDesktopLocale(effective: EffectiveUiLocale): void {
  if (typeof globalThis.window !== 'object' || globalThis.window === null) return;
  const win = globalThis.window as {
    __TAURI_INTERNALS__?: { invoke?: (cmd: string, args?: Record<string, unknown>) => unknown } | null;
    __TAURI__?: { core?: { invoke?: (cmd: string, args?: Record<string, unknown>) => unknown } } | null;
  };
  const invoke = win.__TAURI_INTERNALS__?.invoke ?? win.__TAURI__?.core?.invoke;
  if (typeof invoke !== 'function') return;
  try {
    void Promise.resolve(invoke('set_desktop_locale', { locale: effective })).catch(() => {});
  } catch {
    // Best-effort sync; ignore in plain browser or unsupported environments.
  }
}

export function syncDocumentLanguage(effective: EffectiveUiLocale): void {
  if (typeof document !== 'undefined' && document?.documentElement) {
    document.documentElement.lang = effective;
  }
  syncDesktopLocale(effective);
}

export function ensureStoredUiLocaleSynced(): UiLocale {
  const storage = getStorage();
  if (!storage) return currentUiLocale;
  const raw = storage.getItem(UI_LOCALE_STORAGE_KEY);
  if (raw === 'system' || raw === 'zh-CN' || raw === 'en-US') {
    currentUiLocale = raw;
  } else {
    storage.setItem(UI_LOCALE_STORAGE_KEY, currentUiLocale);
  }
  return currentUiLocale;
}

export function getUiLocale(): UiLocale {
  return currentUiLocale;
}

export function getEffectiveUiLocale(): EffectiveUiLocale {
  return resolveEffectiveLocale(currentUiLocale);
}

export function setUiLocale(next: UiLocale): EffectiveUiLocale {
  const normalized = normalizeUiLocaleValue(next);
  currentUiLocale = normalized;
  const storage = getStorage();
  if (storage) {
    storage.setItem(UI_LOCALE_STORAGE_KEY, normalized);
  }
  const effective = resolveEffectiveLocale(normalized);
  syncDocumentLanguage(effective);
  if (i18next.isInitialized && i18next.language !== effective) {
    void i18next.changeLanguage(effective);
  }
  for (const listener of localeListeners) {
    listener();
  }
  return effective;
}

export function subscribeUiLocale(listener: () => void): () => void {
  localeListeners.add(listener);
  return () => {
    localeListeners.delete(listener);
  };
}

function toValidDate(input: number | string | Date): Date | null {
  const date = input instanceof Date ? input : new Date(input);
  return Number.isNaN(date.getTime()) ? null : date;
}

export function formatLocaleTime(
  input: number | string | Date,
  options?: Intl.DateTimeFormatOptions,
): string {
  const date = toValidDate(input);
  if (!date) return '';
  const hasStyle = Boolean(options?.timeStyle || options?.dateStyle);
  const resolved: Intl.DateTimeFormatOptions = hasStyle
    ? options ?? {}
    : { hour: '2-digit', minute: '2-digit', ...options };
  return new Intl.DateTimeFormat(getEffectiveUiLocale(), resolved).format(date);
}

export function formatLocaleDateTime(
  input: number | string | Date,
  options?: Intl.DateTimeFormatOptions,
): string {
  const date = toValidDate(input);
  if (!date) return '';
  const hasStyle = Boolean(options?.timeStyle || options?.dateStyle);
  const resolved: Intl.DateTimeFormatOptions = hasStyle
    ? options ?? {}
    : {
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        ...options,
      };
  return new Intl.DateTimeFormat(getEffectiveUiLocale(), resolved).format(date);
}

export function compareLocaleText(a: string, b: string): number {
  return a.localeCompare(b, getEffectiveUiLocale());
}
