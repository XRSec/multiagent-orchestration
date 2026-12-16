/**
 * Purpose: Global Tauri desktop external-link interceptor routing <a target="_blank"> HTTP(S) clicks to the OS browser.
 * Context: macOS WKWebView silently drops target="_blank" navigations; delegates safely to Tauri's open_external_url IPC.
 * Exports/Usage: Export resolveDesktopExternalLinkHref, openExternalHttpLink, and installDesktopExternalLinkHandler.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true), ./desktopBridge.ts.
 */
import { isTauriDesktopRuntime, openExternalUrl, type DesktopWindowLike } from './desktopBridge.ts';

const HTTP_URL_RE = /^https?:\/\//i;
const installedDocs = new WeakSet<object>();

export interface AnchorLike {
  readonly href?: string;
  readonly target?: string;
  getAttribute?(name: string): string | null;
  hasAttribute?(name: string): boolean;
}

export interface ClickEventLike {
  readonly defaultPrevented?: boolean;
  readonly button?: number;
  readonly target?: unknown;
  preventDefault(): void;
}

function findClosestAnchor(target: unknown): AnchorLike | null {
  let node = target as { tagName?: string; closest?: (sel: string) => unknown; parentElement?: unknown } | null;
  if (!node || typeof node !== 'object') return null;
  if (typeof node.closest === 'function') {
    return (node.closest('a[href]') as AnchorLike | null) ?? null;
  }
  while (node && typeof node === 'object') {
    if (String(node.tagName ?? '').toUpperCase() === 'A') return node as AnchorLike;
    node = (node.parentElement ?? null) as typeof node;
  }
  return null;
}

export function resolveDesktopExternalLinkHref(
  event: ClickEventLike,
  win?: DesktopWindowLike | null,
): string | null {
  if (event.defaultPrevented) return null;
  if (typeof event.button === 'number' && event.button !== 0) return null;
  const anchor = findClosestAnchor(event.target);
  if (!anchor) return null;
  if (anchor.hasAttribute?.('download')) return null;
  const rawHref = (anchor.getAttribute?.('href') ?? anchor.href ?? '').trim();
  if (!rawHref || !HTTP_URL_RE.test(rawHref)) return null;
  const targetAttr = (anchor.getAttribute?.('target') ?? anchor.target ?? '').trim().toLowerCase();
  if (targetAttr === '_blank') return rawHref;
  const currentHost = (win ?? (typeof window !== 'undefined' ? (window as unknown as DesktopWindowLike) : null))?.location?.hostname;
  try {
    const parsed = new URL(rawHref);
    return currentHost && parsed.hostname !== currentHost ? rawHref : null;
  } catch {
    return null;
  }
}

export function openExternalHttpLink(url: string, win?: DesktopWindowLike | null): void {
  const trimmed = url.trim();
  if (!HTTP_URL_RE.test(trimmed)) return;
  if (isTauriDesktopRuntime(win)) {
    void openExternalUrl(trimmed, win);
    return;
  }
  if (typeof window !== 'undefined') {
    window.open(trimmed, '_blank', 'noopener,noreferrer');
  }
}

export function installDesktopExternalLinkHandler(
  win?: DesktopWindowLike | null,
  doc?: { addEventListener(type: string, listener: (ev: ClickEventLike) => void): void; removeEventListener(type: string, listener: (ev: ClickEventLike) => void): void } | null,
  openFn: (url: string, targetWin?: DesktopWindowLike | null) => Promise<boolean> = openExternalUrl,
): (() => void) | null {
  if (!isTauriDesktopRuntime(win)) return null;
  const targetDoc = doc !== undefined ? doc : (typeof document !== 'undefined' ? (document as unknown as NonNullable<typeof doc>) : null);
  if (!targetDoc || installedDocs.has(targetDoc)) return null;
  installedDocs.add(targetDoc);

  const onClick = (event: ClickEventLike): void => {
    const href = resolveDesktopExternalLinkHref(event, win);
    if (!href) return;
    event.preventDefault();
    void openFn(href, win);
  };

  targetDoc.addEventListener('click', onClick);
  return () => {
    installedDocs.delete(targetDoc);
    targetDoc.removeEventListener('click', onClick);
  };
}
