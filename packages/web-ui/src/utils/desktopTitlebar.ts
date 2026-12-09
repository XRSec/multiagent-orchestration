/**
 * Purpose: macOS Tauri Overlay titlebar detection, root DOM attribute sync, and drag-region attribute helpers.
 * Context: Enables frameless Overlay chrome with 78px traffic-light clearance only when running inside Tauri on macOS.
 * Exports/Usage: Export isTauriMacOsDesktop, syncDesktopTitlebarAttr, and getDesktopDragRegionProps.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true) and ./desktopBridge.ts.
 */
import { isTauriDesktopRuntime, type DesktopWindowLike } from './desktopBridge.ts';

export type TitlebarWindowLike = DesktopWindowLike | (Window & Record<string, unknown>);
export type TitlebarNavigatorLike = Pick<Navigator, 'platform' | 'userAgent'>;

function resolveNavigator(nav?: TitlebarNavigatorLike | null): TitlebarNavigatorLike | undefined {
  if (nav !== undefined) return nav ?? undefined;
  return typeof globalThis.navigator === 'object' && globalThis.navigator !== null
    ? globalThis.navigator
    : undefined;
}

function resolveRootDataset(doc?: Document | null): DOMStringMap | null {
  const target = doc !== undefined
    ? doc
    : (typeof globalThis.document === 'object' && globalThis.document !== null ? globalThis.document : null);
  return target?.documentElement?.dataset ?? null;
}

export function isTauriMacOsDesktop(
  win?: TitlebarWindowLike | null,
  nav?: TitlebarNavigatorLike | null,
): boolean {
  if (!isTauriDesktopRuntime(win as DesktopWindowLike | null | undefined)) return false;
  const navigatorObj = resolveNavigator(nav);
  if (!navigatorObj) return false;
  const platform = navigatorObj.platform ?? '';
  const userAgent = navigatorObj.userAgent ?? '';
  return /mac/i.test(platform) || /Macintosh|Mac OS X/i.test(userAgent);
}

export function syncDesktopTitlebarAttr(
  win?: TitlebarWindowLike | null,
  nav?: TitlebarNavigatorLike | null,
  doc?: Document | null,
): boolean {
  const isOverlay = isTauriMacOsDesktop(win, nav);
  const dataset = resolveRootDataset(doc);
  if (!dataset) return isOverlay;
  if (isOverlay) {
    dataset.desktopTitlebar = 'overlay';
  } else {
    delete dataset.desktopTitlebar;
  }
  return isOverlay;
}

export function getDesktopDragRegionProps(): { 'data-tauri-drag-region'?: '' } {
  return { 'data-tauri-drag-region': '' };
}
