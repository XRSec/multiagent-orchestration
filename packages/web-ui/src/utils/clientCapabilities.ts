/**
 * Purpose: Web-first capability predicates distinguishing local-daemon hosts from pure remote clients and parsing 5-minute pair links.
 * Context: Allows Android Tauri and non-loopback web/mobile browsers to hide local-only daemon controls and streamline remote connection UX.
 * Exports/Usage: Export isLoopbackHost, canHostLocalDaemon, isPureRemoteClient, resolveSameOriginRemoteUrl, resolveEffectiveRemoteUrl, isSameOriginRemoteConnection, hasConnectedRemoteHost, parsePairLinkInput.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true), ./desktopBridge.ts.
 */
import {
  isMobilePlatformName,
  isTauriDesktopRuntime,
  isTauriMobileRuntime,
  type DesktopStatusSnapshot,
  type DesktopWindowLike,
} from './desktopBridge.ts';

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

export interface RemoteWindowLike extends DesktopWindowLike {
  readonly location?: {
    readonly protocol?: string;
    readonly hostname?: string;
    readonly port?: string;
    readonly host?: string;
    readonly origin?: string;
  } | null;
}

export interface ParsedPairLink { readonly baseUrl: string; readonly pairCode: string; }
export interface RemoteHostConnectionSnapshot { readonly daemonBaseUrl?: string; readonly connectionStatus?: string; readonly health?: unknown; }

export function isLoopbackHost(hostname: string): boolean {
  const normalized = hostname.trim().toLowerCase();
  return normalized.length > 0 && LOOPBACK_HOSTS.has(normalized);
}

function isTauriLocalhostHost(hostname: string): boolean {
  const normalized = hostname.trim().toLowerCase();
  return normalized === 'tauri.localhost' || normalized.endsWith('.tauri.localhost');
}

function parseHttpRemoteOrigin(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed === 'null') return '';
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    if (!parsed.hostname || isLoopbackHost(parsed.hostname) || isTauriLocalhostHost(parsed.hostname)) return '';
    return parsed.origin;
  } catch {
    return '';
  }
}

function resolveTargetWindow(win?: RemoteWindowLike | null): RemoteWindowLike | undefined {
  if (win !== undefined) return win ?? undefined;
  return typeof globalThis.window === 'object' && globalThis.window !== null
    ? (globalThis.window as RemoteWindowLike)
    : undefined;
}

export function canHostLocalDaemon(win?: DesktopWindowLike | null, status?: { readonly platform?: string } | null): boolean {
  if (isMobilePlatformName(status?.platform)) return false;
  const typedStatus = status?.platform ? (status as Pick<DesktopStatusSnapshot, 'platform'>) : null;
  if (isTauriMobileRuntime(win, typedStatus)) return false;
  if (isTauriDesktopRuntime(win)) return true;

  const target = resolveTargetWindow(win);
  if (!target?.location) return true;
  if (target.location.protocol === 'tauri:') return true;
  const hostname = (target.location.hostname ?? '').trim();
  if (!hostname) return true;
  return isLoopbackHost(hostname);
}

export function isPureRemoteClient(win?: DesktopWindowLike | null, status?: { readonly platform?: string } | null): boolean {
  return !canHostLocalDaemon(win, status);
}

function resolveLocationHostPart(loc: NonNullable<RemoteWindowLike['location']>): string {
  const host = (loc.host ?? '').trim();
  if (host) return host;
  const hostname = (loc.hostname ?? '').trim();
  if (!hostname) return '';
  const port = (loc.port ?? '').trim();
  return port ? `${hostname}:${port}` : hostname;
}

export function resolveSameOriginRemoteUrl(win?: RemoteWindowLike | null): string {
  const loc = resolveTargetWindow(win)?.location;
  if (!loc) return '';
  const fromOrigin = parseHttpRemoteOrigin(loc.origin ?? '');
  if (fromOrigin) return fromOrigin;
  const protocol = (loc.protocol ?? '').trim().toLowerCase();
  const hostPart = resolveLocationHostPart(loc);
  return protocol && hostPart ? parseHttpRemoteOrigin(`${protocol}//${hostPart}`) : '';
}

export function resolveEffectiveRemoteUrl(daemonBaseUrl?: string, win?: RemoteWindowLike | null): string {
  const raw = (daemonBaseUrl ?? '').trim().replace(/\/+$/, '');
  return raw || resolveSameOriginRemoteUrl(win);
}

export function isSameOriginRemoteConnection(daemonBaseUrl?: string, win?: RemoteWindowLike | null): boolean {
  const sameOrigin = resolveSameOriginRemoteUrl(win);
  if (!sameOrigin) return false;
  const raw = (daemonBaseUrl ?? '').trim().replace(/\/+$/, '');
  return raw.length === 0 || raw === sameOrigin;
}

export function hasConnectedRemoteHost(state: RemoteHostConnectionSnapshot, win?: RemoteWindowLike | null): boolean {
  const effectiveUrl = resolveEffectiveRemoteUrl(state.daemonBaseUrl, win);
  if (!parseHttpRemoteOrigin(effectiveUrl)) return false;
  return state.connectionStatus === 'connected' || (state.health !== null && state.health !== undefined);
}

export function parsePairLinkInput(input: string): ParsedPairLink | null {
  const trimmed = input.trim();
  if (!trimmed) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  if (!parsed.hostname) return null;
  const pairCode = parsed.searchParams.get('pair')?.trim() ?? '';
  if (!pairCode) return null;
  const cleanPath = parsed.pathname === '/' ? '' : parsed.pathname.replace(/\/+$/, '');
  return { baseUrl: `${parsed.origin}${cleanPath}`, pairCode };
}
