/**
 * Purpose: Pure UI state and ordering helpers for the GlobalFileViewerHost Open With menu.
 * Context: Manages safe localStorage persistence for last-used app ID, app priority ordering, and platform reveal labels.
 * Exports/Usage: Export LAST_USED_OPEN_APP_STORAGE_KEY, OrderedOpenWithApp, loadLastUsedOpenAppId, saveLastUsedOpenAppId, orderOpenWithApps, getRevealLabelKey.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true) and ../../api/workspaceFilesClient.ts.
 */
import type { OpenWithAppOption } from '../../api/workspaceFilesClient.ts';

export const LAST_USED_OPEN_APP_STORAGE_KEY = 'mbot.fileViewer.lastOpenAppId';

export type RevealLabelKey = 'revealInFinder' | 'revealInExplorer' | 'revealInFileManager';

export interface OrderedOpenWithApp extends OpenWithAppOption {
  readonly isLastUsed?: boolean;
}

export function loadLastUsedOpenAppId(): string | null {
  try {
    const raw = globalThis.localStorage?.getItem(LAST_USED_OPEN_APP_STORAGE_KEY);
    if (typeof raw !== 'string') return null;
    const trimmed = raw.trim();
    return trimmed.length > 0 ? trimmed : null;
  } catch {
    return null;
  }
}

export function saveLastUsedOpenAppId(appId: string): void {
  const trimmed = appId.trim();
  if (!trimmed) return;
  try {
    globalThis.localStorage?.setItem(LAST_USED_OPEN_APP_STORAGE_KEY, trimmed);
  } catch {
    // Ignore storage quota or private-browsing errors.
  }
}

export function orderOpenWithApps(
  apps: readonly OpenWithAppOption[],
  lastUsedAppId: string | null,
): OrderedOpenWithApp[] {
  if (apps.length === 0) return [];
  const lastUsed = lastUsedAppId ? apps.find((app) => app.id === lastUsedAppId) : undefined;
  const recommended: OrderedOpenWithApp[] = [];
  const others: OrderedOpenWithApp[] = [];
  for (const app of apps) {
    if (lastUsed && app.id === lastUsed.id) continue;
    if (app.recommended) recommended.push({ ...app });
    else others.push({ ...app });
  }
  return lastUsed ? [{ ...lastUsed, isLastUsed: true }, ...recommended, ...others] : [...recommended, ...others];
}

export function getRevealLabelKey(platform: string): RevealLabelKey {
  if (platform === 'darwin') return 'revealInFinder';
  if (platform === 'win32') return 'revealInExplorer';
  return 'revealInFileManager';
}

export function triggerBrowserDownload(url: string, filename: string): void {
  if (typeof document === 'undefined' || !document.body) return;
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  anchor.rel = 'noopener noreferrer';
  anchor.style.display = 'none';
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
}

export function focusSiblingMenuItem(container: HTMLElement | null, key: string): void {
  if (!container) return;
  const items = Array.from(container.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)'));
  if (items.length === 0) return;
  const activeIdx = items.findIndex((el) => el === document.activeElement);
  let nextIdx = 0;
  if (key === 'ArrowDown') nextIdx = activeIdx >= 0 ? (activeIdx + 1) % items.length : 0;
  else if (key === 'ArrowUp') nextIdx = activeIdx > 0 ? activeIdx - 1 : items.length - 1;
  else if (key === 'End') nextIdx = items.length - 1;
  items[nextIdx]?.focus();
}
