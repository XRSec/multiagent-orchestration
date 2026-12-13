/**
 * Purpose: Typed browser-safe wrapper around Android WebView's window.__MBOT_ANDROID_SHELL__ bridge.
 * Context: Enables live remote UI handoff, cache-busting reload, and host switcher navigation inside Android Tauri shell.
 * Exports/Usage: Export isAndroidShell, getAndroidShellMode, getSavedAndroidRemoteUrl, openAndroidRemoteHost, openAndroidHostSwitcher, reloadAndroidLiveUi, readAndroidSwitcherOfflineUrl.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true); strict no-op outside Android shell.
 */
export type AndroidShellMode = 'live-remote' | 'bundled';

export interface AndroidShellNativeBridge {
  readonly isAndroidShell?: () => boolean;
  readonly getShellMode?: () => string;
  readonly getSavedRemoteUrl?: () => string;
  readonly openRemoteHost?: (url: string) => boolean | void;
  readonly openBundledHostSwitcher?: () => void;
  readonly reloadLiveUi?: () => void;
}

export interface AndroidShellWindowLike {
  readonly __MBOT_ANDROID_SHELL__?: AndroidShellNativeBridge | null;
  readonly location?: { readonly origin?: string; readonly search?: string } | null;
}

function resolveWin(win?: AndroidShellWindowLike | null): AndroidShellWindowLike | undefined {
  if (win !== undefined) return win ?? undefined;
  return typeof globalThis.window === 'object' && globalThis.window !== null ? (globalThis.window as AndroidShellWindowLike) : undefined;
}

function normalizeHttpOriginUrl(rawUrl: string): string | null {
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    if (!parsed.hostname || parsed.hostname.toLowerCase() === 'tauri.localhost') return null;
    return trimmed.replace(/\/+$/, '');
  } catch { return null; }
}

export function getAndroidShellBridge(win?: AndroidShellWindowLike | null): AndroidShellNativeBridge | null {
  const bridge = resolveWin(win)?.__MBOT_ANDROID_SHELL__;
  if (!bridge || typeof bridge !== 'object') return null;
  try { return bridge.isAndroidShell?.() === true ? bridge : null; } catch { return null; }
}

export function isAndroidShell(win?: AndroidShellWindowLike | null): boolean {
  return getAndroidShellBridge(win) !== null;
}

export function getAndroidShellMode(win?: AndroidShellWindowLike | null): AndroidShellMode | null {
  const bridge = getAndroidShellBridge(win);
  return !bridge ? null : bridge.getShellMode?.() === 'live-remote' ? 'live-remote' : 'bundled';
}

export function getSavedAndroidRemoteUrl(win?: AndroidShellWindowLike | null): string {
  const bridge = getAndroidShellBridge(win);
  return bridge ? String(bridge.getSavedRemoteUrl?.() ?? '').trim() : '';
}

export function openAndroidRemoteHost(url: string, win?: AndroidShellWindowLike | null): boolean {
  const bridge = getAndroidShellBridge(win);
  const normalized = normalizeHttpOriginUrl(url);
  if (!bridge || !normalized || typeof bridge.openRemoteHost !== 'function') return false;
  return bridge.openRemoteHost(normalized) !== false;
}

export function openAndroidHostSwitcher(win?: AndroidShellWindowLike | null): boolean {
  const bridge = getAndroidShellBridge(win);
  if (!bridge || typeof bridge.openBundledHostSwitcher !== 'function') return false;
  bridge.openBundledHostSwitcher();
  return true;
}

export function reloadAndroidLiveUi(win?: AndroidShellWindowLike | null): boolean {
  const bridge = getAndroidShellBridge(win);
  if (!bridge || typeof bridge.reloadLiveUi !== 'function') return false;
  bridge.reloadLiveUi();
  return true;
}

export function readAndroidSwitcherOfflineUrl(win?: AndroidShellWindowLike | null): string | null {
  const search = resolveWin(win)?.location?.search ?? '';
  if (!search) return null;
  const offline = new URLSearchParams(search).get('offline')?.trim() ?? '';
  return offline.length > 0 ? offline : null;
}
