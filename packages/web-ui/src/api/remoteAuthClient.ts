/**
 * Purpose: Typed HTTP client for password-only remote authentication (/api/auth/*) with credentials included.
 * Context: Used by RemoteLoginGate and RemoteAccessSettingsSection to check status, login/logout, issue/redeem pair codes, and manage sessions.
 * Exports/Usage: Export fetchRemoteAuthStatus, loginWithRemotePassword, logoutRemoteSession, createRemotePairCode, redeemRemotePairCode, listRemoteAuthSessions, revokeRemoteAuthSession.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true), ./daemonClient.ts, ../types/index.ts.
 */
import type {
  CreateGroupInviteInput,
  GroupInviteIssueResponse,
  GroupInviteSummary,
  RemoteAuthLoginResponse,
  RemoteAuthSessionSummary,
  RemoteAuthStatusResponse,
  RemotePairCodeResponse,
  RevokeOtherSessionsResponse,
} from '../types/index.ts';
import { DaemonApiError, HUMAN_CALLER_HEADERS, normalizeBaseUrl } from './daemonClient.ts';
import { applyActiveServerAuthHeader } from './remoteServerTransport.ts';

interface AuthEnvelope<T> {
  readonly ok?: boolean;
  readonly data?: T;
  readonly error?: { readonly code?: string; readonly message?: string };
}

function resolveFetch(fetchImpl?: typeof globalThis.fetch): typeof globalThis.fetch {
  return fetchImpl ?? globalThis.fetch.bind(globalThis);
}

function parseAuthEnvelope<T>(text: string, status: number, routePath: string): T {
  let parsed: AuthEnvelope<T> | null = null;
  if (text.trim().length > 0) {
    try {
      parsed = JSON.parse(text) as AuthEnvelope<T>;
    } catch {
      throw new DaemonApiError(status, 'INVALID_RESPONSE', 'Daemon returned malformed JSON.');
    }
  }
  if (parsed?.ok === true && parsed.data !== undefined) return parsed.data;
  const code = parsed?.error?.code ?? 'HTTP_ERROR';
  const message = parsed?.error?.message ?? `HTTP ${status} on ${routePath}`;
  throw new DaemonApiError(status, code, message);
}

async function requestAuthJson<T>(
  baseUrl: string,
  routePath: string,
  options?: {
    readonly method?: 'GET' | 'POST' | 'DELETE';
    readonly body?: unknown;
    readonly fetchImpl?: typeof globalThis.fetch;
    readonly authHeader?: string;
  },
): Promise<T> {
  const method = options?.method ?? 'GET';
  const normalizedBase = normalizeBaseUrl(baseUrl);
  const headers = new Headers(method === 'GET' ? undefined : HUMAN_CALLER_HEADERS);
  if (options?.body !== undefined) headers.set('Content-Type', 'application/json');
  if (options?.authHeader) headers.set('Authorization', options.authHeader);
  applyActiveServerAuthHeader(headers, normalizedBase);
  const response = await resolveFetch(options?.fetchImpl)(`${normalizedBase}${routePath}`, {
    method,
    credentials: 'include',
    headers,
    ...(options?.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
  });
  return parseAuthEnvelope<T>(await response.text(), response.status, routePath);
}

export function fetchRemoteAuthStatus(
  baseUrl: string,
  fetchImpl?: typeof globalThis.fetch,
  authHeader?: string,
): Promise<RemoteAuthStatusResponse> {
  return requestAuthJson<RemoteAuthStatusResponse>(baseUrl, '/api/auth/status', {
    method: 'GET',
    fetchImpl,
    authHeader,
  });
}

export function loginWithRemotePassword(
  baseUrl: string,
  password: string,
  fetchImpl?: typeof globalThis.fetch,
): Promise<RemoteAuthLoginResponse> {
  return requestAuthJson<RemoteAuthLoginResponse>(baseUrl, '/api/auth/login', {
    method: 'POST',
    body: { password },
    fetchImpl,
  });
}

export function logoutRemoteSession(
  baseUrl: string,
  fetchImpl?: typeof globalThis.fetch,
): Promise<{ readonly loggedOut: boolean }> {
  return requestAuthJson<{ readonly loggedOut: boolean }>(baseUrl, '/api/auth/logout', {
    method: 'POST',
    body: {},
    fetchImpl,
  });
}

export function createRemotePairCode(
  baseUrl: string,
  fetchImpl?: typeof globalThis.fetch,
): Promise<RemotePairCodeResponse> {
  return requestAuthJson<RemotePairCodeResponse>(baseUrl, '/api/auth/pair-code', {
    method: 'POST',
    body: {},
    fetchImpl,
  });
}

export function redeemRemotePairCode(
  baseUrl: string,
  code: string,
  fetchImpl?: typeof globalThis.fetch,
): Promise<RemoteAuthLoginResponse> {
  return requestAuthJson<RemoteAuthLoginResponse>(baseUrl, '/api/auth/redeem', {
    method: 'POST',
    body: { code },
    fetchImpl,
  });
}

export function listRemoteAuthSessions(
  baseUrl: string,
  fetchImpl?: typeof globalThis.fetch,
): Promise<RemoteAuthSessionSummary[]> {
  return requestAuthJson<RemoteAuthSessionSummary[]>(baseUrl, '/api/auth/sessions', { method: 'GET', fetchImpl });
}

export function revokeRemoteAuthSession(
  baseUrl: string,
  sessionId: string,
  fetchImpl?: typeof globalThis.fetch,
): Promise<{ readonly revoked: boolean; readonly id: string }> {
  return requestAuthJson<{ readonly revoked: boolean; readonly id: string }>(
    baseUrl,
    `/api/auth/sessions/${encodeURIComponent(sessionId)}`,
    { method: 'DELETE', fetchImpl },
  );
}

export function revokeOtherRemoteSessions(
  baseUrl: string,
  fetchImpl?: typeof globalThis.fetch,
): Promise<RevokeOtherSessionsResponse> {
  return requestAuthJson<RevokeOtherSessionsResponse>(baseUrl, '/api/auth/sessions', {
    method: 'DELETE',
    fetchImpl,
  });
}

export function listGroupInvites(
  baseUrl: string,
  conversationId?: string,
  fetchImpl?: typeof globalThis.fetch,
): Promise<GroupInviteSummary[]> {
  const query = conversationId?.trim() ? `?conversationId=${encodeURIComponent(conversationId.trim())}` : '';
  return requestAuthJson<GroupInviteSummary[]>(baseUrl, `/api/auth/invites${query}`, {
    method: 'GET',
    fetchImpl,
  });
}

export function createGroupInvite(
  baseUrl: string,
  input: CreateGroupInviteInput,
  fetchImpl?: typeof globalThis.fetch,
): Promise<GroupInviteIssueResponse> {
  return requestAuthJson<GroupInviteIssueResponse>(baseUrl, '/api/auth/invites', {
    method: 'POST',
    body: input,
    fetchImpl,
  });
}

export function revokeGroupInvite(
  baseUrl: string,
  inviteId: string,
  fetchImpl?: typeof globalThis.fetch,
): Promise<{ readonly revoked: boolean; readonly id: string }> {
  return requestAuthJson<{ readonly revoked: boolean; readonly id: string }>(
    baseUrl,
    `/api/auth/invites/${encodeURIComponent(inviteId)}`,
    { method: 'DELETE', fetchImpl },
  );
}

export function redeemGroupInvite(
  baseUrl: string,
  token: string,
  fetchImpl?: typeof globalThis.fetch,
): Promise<RemoteAuthLoginResponse> {
  return requestAuthJson<RemoteAuthLoginResponse>(baseUrl, '/api/auth/invites/redeem', {
    method: 'POST',
    body: { token },
    fetchImpl,
  });
}
