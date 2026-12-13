/**
 * Purpose: Host/Origin allowlist validation, local-vs-remote classification, CORS headers, and remote auth guard.
 * Context: Replaces loopback-only checks in daemon-http-server.ts so FRP/Nginx/Caddy reverse proxies require password/session auth while direct loopback stays passwordless.
 * Exports/Usage: Export isLoopbackHostHeader, isAllowedRequestHost, isAllowedRequestOrigin, isDirectLoopbackRequest, applyCorsHeaders, enforceRemoteAccessAuth, and helpers.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true), node:crypto, node:http, ../contracts.ts, ./remote-auth-store.ts.
 */
import { createHash, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  DEFAULT_REMOTE_ACCESS_SETTINGS,
  normalizeAllowedDomainEntry,
  type DaemonServiceFacade,
  type RemoteAccessSettings,
  type RemoteSessionScope,
} from '../contracts.ts';
import { SESSION_COOKIE_NAME, type RemoteAuthSessionStore } from './remote-auth-store.ts';
import { isPrivateLanOrTailscaleHost } from './remote-network-allowlist.ts';

export { isPrivateLanOrTailscaleHost };

export interface RemoteAllowlistOptions {
  readonly allowPrivateIps?: boolean;
}

const ALLOWED_BIND_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '0.0.0.0', '::']);
const LOOPBACK_CORS_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);
const LOOPBACK_HOST_PATTERN = /^(localhost|127\.0\.0\.1|\[::1\])(?::(\d{1,5}))?$/i;
const HOSTNAME_WITH_PORT_PATTERN = /^([a-z0-9.-]+|\[[a-f0-9:]+\])(?::(\d{1,5}))?$/i;
const AUTH_EXEMPT_API_PATHS = new Set([
  '/api/auth/status',
  '/api/auth/login',
  '/api/auth/redeem',
  '/api/auth/invites/redeem',
  '/api/health',
]);
const SCOPED_ALWAYS_ALLOWED_PATHS = new Set([
  '/api/auth/status',
  '/api/auth/logout',
  '/api/auth/sse-ticket',
  '/api/health',
]);
const SCOPED_READ_SUBPATHS = new Set(['', 'messages', 'blackboard']);
const SCOPED_COLLAB_WRITE_SUBPATHS = new Set(['messages', 'btw']);

export type RemoteAuthCheckResult =
  | {
      readonly ok: true;
      readonly isLocal: boolean;
      readonly sessionId?: string;
      readonly sessionScope?: RemoteSessionScope;
    }
  | { readonly ok: false; readonly status: number; readonly code: string; readonly message: string };

export type ScopedSessionRouteResult =
  | { readonly allowed: true }
  | {
      readonly allowed: false;
      readonly code: 'SCOPED_INVITE_READ_ONLY' | 'SCOPED_INVITE_FORBIDDEN';
      readonly message: string;
    };

export function isAllowedBindHost(host: string): boolean {
  return ALLOWED_BIND_HOSTS.has(host);
}

export function isLoopbackIp(rawIp: string | undefined): boolean {
  if (!rawIp) return false;
  const ip = rawIp.trim().toLowerCase();
  return ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1';
}

export function isLoopbackHostHeader(hostHeader: string | undefined): boolean {
  if (!hostHeader) return false;
  const match = LOOPBACK_HOST_PATTERN.exec(hostHeader.trim());
  if (!match) return false;
  if (!match[2]) return true;
  const port = Number(match[2]);
  return Number.isInteger(port) && port >= 1 && port <= 65_535;
}

export function extractHostnameFromHostHeader(hostHeader: string | undefined): string | null {
  if (!hostHeader) return null;
  const trimmed = hostHeader.trim().toLowerCase();
  const match = HOSTNAME_WITH_PORT_PATTERN.exec(trimmed);
  if (!match) return null;
  if (match[2]) {
    const port = Number(match[2]);
    if (!Number.isInteger(port) || port < 1 || port > 65_535) return null;
  }
  return match[1].replace(/\.+$/, '');
}

export function matchesAllowedDomain(hostname: string, allowedDomains: readonly string[]): boolean {
  const lowerHost = hostname.trim().toLowerCase().replace(/\.+$/, '');
  if (!lowerHost) return false;
  for (const rawPattern of allowedDomains) {
    const pattern = normalizeAllowedDomainEntry(rawPattern);
    if (!pattern) continue;
    if (pattern.startsWith('*.')) {
      const suffix = pattern.slice(2);
      if (lowerHost.length > suffix.length + 1 && lowerHost.endsWith(`.${suffix}`)) return true;
    } else if (lowerHost === pattern) {
      return true;
    }
  }
  return false;
}

export function resolveRemoteAccessSettings(facade: DaemonServiceFacade): RemoteAccessSettings {
  try {
    return facade.getSettings().remoteAccess ?? DEFAULT_REMOTE_ACCESS_SETTINGS;
  } catch {
    return DEFAULT_REMOTE_ACCESS_SETTINGS;
  }
}

export function collectEffectiveAllowedDomains(remoteAccess: RemoteAccessSettings): string[] {
  const out = new Set<string>();
  for (const entry of remoteAccess.allowedDomains) {
    const normalized = normalizeAllowedDomainEntry(entry);
    if (normalized) out.add(normalized);
  }
  if (remoteAccess.publicBaseUrl) {
    const publicHost = normalizeAllowedDomainEntry(remoteAccess.publicBaseUrl);
    if (publicHost && !LOOPBACK_CORS_HOSTS.has(publicHost)) out.add(publicHost);
  }
  return [...out];
}

function readFirstHeaderValue(raw: string | string[] | undefined): string | undefined {
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (typeof value !== 'string') return undefined;
  const first = value.split(',')[0]?.trim();
  return first || undefined;
}

function isHostAllowedByList(
  hostHeader: string | undefined,
  allowedDomains: readonly string[],
  options?: RemoteAllowlistOptions,
): boolean {
  if (isLoopbackHostHeader(hostHeader)) return true;
  const hostname = extractHostnameFromHostHeader(hostHeader);
  if (hostname === null) return false;
  if (options?.allowPrivateIps === true && isPrivateLanOrTailscaleHost(hostname)) return true;
  return matchesAllowedDomain(hostname, allowedDomains);
}

export function isAllowedRequestHost(
  req: IncomingMessage,
  allowedDomains: readonly string[],
  options?: RemoteAllowlistOptions,
): boolean {
  if (!isHostAllowedByList(req.headers.host, allowedDomains, options)) return false;
  const forwardedHost = readFirstHeaderValue(req.headers['x-forwarded-host']);
  if (!forwardedHost) return true;
  return isHostAllowedByList(forwardedHost, allowedDomains, options);
}

function isTrustedLocalOrigin(parsed: URL): boolean {
  if (parsed.protocol === 'tauri:') return parsed.hostname === 'localhost';
  if (parsed.hostname === 'tauri.localhost') return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  return parsed.protocol === 'http:' && LOOPBACK_CORS_HOSTS.has(parsed.hostname);
}

function isHttpOriginAllowed(
  parsed: URL,
  allowedDomains: readonly string[],
  publicBaseUrl?: string,
  options?: RemoteAllowlistOptions,
): boolean {
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
  if (options?.allowPrivateIps === true && isPrivateLanOrTailscaleHost(parsed.hostname)) return true;
  const effective = publicBaseUrl ? [...allowedDomains, publicBaseUrl] : allowedDomains;
  return matchesAllowedDomain(parsed.hostname, effective);
}

export function isAllowedRequestOrigin(
  origin: string | undefined,
  allowedDomains: readonly string[],
  publicBaseUrl?: string,
  options?: RemoteAllowlistOptions,
): boolean {
  if (!origin) return false;
  try {
    const parsed = new URL(origin);
    if (parsed.username || parsed.password) return false;
    return isTrustedLocalOrigin(parsed) || isHttpOriginAllowed(parsed, allowedDomains, publicBaseUrl, options);
  } catch {
    return false;
  }
}

export function applyCorsHeaders(
  req: IncomingMessage,
  res: ServerResponse,
  allowedDomains: readonly string[],
  publicBaseUrl?: string,
  options?: RemoteAllowlistOptions,
): void {
  const origin = req.headers.origin;
  if (typeof origin === 'string' && isAllowedRequestOrigin(origin, allowedDomains, publicBaseUrl, options)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Access-Control-Allow-Credentials', 'true');
    res.setHeader('Vary', 'Origin');
  }
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
  res.setHeader(
    'Access-Control-Allow-Headers',
    'Content-Type, Authorization, Last-Event-ID, X-MBot-Caller-Kind, X-MBot-Caller-Id, Mcp-Session-Id',
  );
  res.setHeader('Access-Control-Expose-Headers', 'Mcp-Session-Id');
}

function hasNonLoopbackForwardedFor(raw: string | string[] | undefined): boolean {
  const text = Array.isArray(raw) ? raw.join(',') : raw;
  if (typeof text !== 'string' || text.trim().length === 0) return false;
  return text
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0)
    .some((entry) => !isLoopbackIp(entry));
}

export function isDirectLoopbackRequest(req: IncomingMessage): boolean {
  if (!isLoopbackIp(req.socket?.remoteAddress)) return false;
  if (!isLoopbackHostHeader(req.headers.host)) return false;
  const forwardedHost = readFirstHeaderValue(req.headers['x-forwarded-host']);
  if (forwardedHost && !isLoopbackHostHeader(forwardedHost)) return false;
  if (hasNonLoopbackForwardedFor(req.headers['x-forwarded-for'])) return false;
  return true;
}

export function isAuthExemptPath(pathname: string): boolean {
  if (AUTH_EXEMPT_API_PATHS.has(pathname)) return true;
  if (pathname === '/api' || pathname.startsWith('/api/')) return false;
  if (pathname === '/mcp' || pathname.startsWith('/mcp/')) return false;
  return true;
}

export function extractClientIp(req: IncomingMessage): string {
  const forwarded = readFirstHeaderValue(req.headers['x-forwarded-for']);
  return forwarded ?? req.socket?.remoteAddress ?? 'unknown';
}

export function parseCookies(cookieHeader: string | undefined): Record<string, string> {
  if (!cookieHeader) return {};
  const result: Record<string, string> = {};
  for (const part of cookieHeader.split(';')) {
    const eqIdx = part.indexOf('=');
    if (eqIdx <= 0) continue;
    const key = part.slice(0, eqIdx).trim();
    const rawValue = part.slice(eqIdx + 1).trim();
    if (!key) continue;
    try {
      result[key] = decodeURIComponent(rawValue);
    } catch {
      result[key] = rawValue;
    }
  }
  return result;
}

export function extractSessionTokenFromRequest(req: IncomingMessage): string | undefined {
  return parseCookies(req.headers.cookie)[SESSION_COOKIE_NAME];
}

export function extractBearerToken(authHeader: string | undefined): string | null {
  if (!authHeader) return null;
  const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
  return match ? match[1].trim() : null;
}

export function timingSafeStringEqual(left: string, right: string): boolean {
  const leftHash = createHash('sha256').update(left, 'utf8').digest();
  const rightHash = createHash('sha256').update(right, 'utf8').digest();
  return timingSafeEqual(leftHash, rightHash);
}

export function validateRemoteRequestCredentials(
  req: IncomingMessage,
  remoteAccess: RemoteAccessSettings,
  authStore: RemoteAuthSessionStore,
): { valid: boolean; sessionId?: string; sessionScope?: RemoteSessionScope } {
  const sessionToken = extractSessionTokenFromRequest(req);
  const session = authStore.validateSessionToken(sessionToken);
  if (session) {
    return {
      valid: true,
      sessionId: session.id,
      ...(session.scope ? { sessionScope: session.scope } : {}),
    };
  }
  const bearer = extractBearerToken(req.headers.authorization);
  if (bearer && remoteAccess.password.length > 0 && timingSafeStringEqual(bearer, remoteAccess.password)) {
    return { valid: true };
  }
  return { valid: false };
}

function parseScopedConversationRoute(pathname: string): { conversationId: string; subPath: string } | null {
  const prefix = '/api/conversations/';
  if (!pathname.startsWith(prefix)) return null;
  const parts = pathname.slice(prefix.length).split('/');
  if (parts.length === 0 || !parts[0]) return null;
  let conversationId = parts[0];
  try {
    conversationId = decodeURIComponent(parts[0]);
  } catch {
    // Keep raw segment if percent-encoding is malformed.
  }
  return { conversationId, subPath: parts.slice(1).join('/') };
}

export function enforceScopedSessionRoute(
  method: string,
  pathname: string,
  scope: RemoteSessionScope,
): ScopedSessionRouteResult {
  const upperMethod = method.toUpperCase();
  if (SCOPED_ALWAYS_ALLOWED_PATHS.has(pathname) || (upperMethod === 'GET' && pathname === '/api/events')) {
    return { allowed: true };
  }
  const parsed = parseScopedConversationRoute(pathname);
  if (!parsed || parsed.conversationId !== scope.conversationId) {
    return {
      allowed: false,
      code: 'SCOPED_INVITE_FORBIDDEN',
      message: 'Scoped guest invite cannot access this route.',
    };
  }
  const isRead = upperMethod === 'GET' || upperMethod === 'HEAD';
  if (isRead && SCOPED_READ_SUBPATHS.has(parsed.subPath)) {
    return { allowed: true };
  }
  if (scope.role === 'collaborator' && upperMethod === 'POST' && SCOPED_COLLAB_WRITE_SUBPATHS.has(parsed.subPath)) {
    return { allowed: true };
  }
  if (scope.role === 'read_only' && !isRead) {
    return {
      allowed: false,
      code: 'SCOPED_INVITE_READ_ONLY',
      message: 'Read-only guest invite cannot perform mutations.',
    };
  }
  return {
    allowed: false,
    code: 'SCOPED_INVITE_FORBIDDEN',
    message: 'Scoped guest invite is not permitted to access this route.',
  };
}

function extractSseTicketFromRequest(req: IncomingMessage, searchParams?: URLSearchParams): string | undefined {
  if (searchParams) return searchParams.get('sseTicket') ?? undefined;
  try {
    return new URL(req.url ?? '/', 'http://127.0.0.1').searchParams.get('sseTicket') ?? undefined;
  } catch {
    return undefined;
  }
}

export function enforceRemoteAccessAuth(
  req: IncomingMessage,
  pathname: string,
  remoteAccess: RemoteAccessSettings,
  authStore: RemoteAuthSessionStore,
  searchParams?: URLSearchParams,
): RemoteAuthCheckResult {
  if (isDirectLoopbackRequest(req)) return { ok: true, isLocal: true };
  if (isAuthExemptPath(pathname)) return { ok: true, isLocal: false };
  const cred = validateRemoteRequestCredentials(req, remoteAccess, authStore);
  if (cred.valid && cred.sessionScope) {
    const scoped = enforceScopedSessionRoute(req.method ?? 'GET', pathname, cred.sessionScope);
    if (!scoped.allowed) return { ok: false, status: 403, code: scoped.code, message: scoped.message };
    return { ok: true, isLocal: false, sessionId: cred.sessionId, sessionScope: cred.sessionScope };
  }
  if (remoteAccess.password.length === 0) {
    return {
      ok: false,
      status: 403,
      code: 'REMOTE_PASSWORD_NOT_SET',
      message: 'Remote access requires configuring a password in Settings first.',
    };
  }
  if (cred.valid) return { ok: true, isLocal: false, sessionId: cred.sessionId };
  if ((req.method ?? 'GET') === 'GET' && pathname === '/api/events') {
    const sseTicket = extractSseTicketFromRequest(req, searchParams);
    if (authStore.consumeSseTicket(sseTicket)) {
      return { ok: true, isLocal: false };
    }
  }
  return { ok: false, status: 401, code: 'AUTH_REQUIRED', message: 'Remote authentication required.' };
}
