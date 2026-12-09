/**
 * Purpose: Cross-origin remote HTTP Bearer auth header injection and single-use SSE ticket exchange helpers.
 * Context: Enables Tauri Desktop and cross-origin Web clients to authenticate REST and plain-HTTP EventSource streams without query-string passwords.
 * Exports/Usage: Export applyActiveServerAuthHeader, requestSseTicket, shouldUseSseTicket, appendSseTicketParam, and openAuthenticatedEventSource.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true), ../store/serverProfilesStore.ts, ./daemonClient.ts.
 */
import { getActiveServerAuthHeader } from '../store/serverProfilesStore.ts';
import type { EventSourceLike } from '../store/daemonSse.ts';
import { DaemonApiError, HUMAN_CALLER_HEADERS, normalizeBaseUrl } from './daemonClient.ts';

export interface SseTicketResponse {
  readonly ticket: string;
  readonly expiresAt: string;
}

export interface OpenAuthenticatedEventSourceParams {
  readonly eventsUrl: string;
  readonly baseUrl: string;
  readonly makeEventSource: (url: string) => EventSourceLike;
  readonly onOpened: (es: EventSourceLike) => void;
  readonly onTicketError: (err: unknown) => void;
  readonly authHeader?: string | null;
  readonly fetchImpl?: typeof globalThis.fetch;
}

interface TicketEnvelope {
  readonly ok?: boolean;
  readonly data?: { readonly ticket?: string; readonly expiresAt?: string };
  readonly error?: { readonly code?: string; readonly message?: string };
}

export function applyActiveServerAuthHeader(headers: Headers, targetBaseUrl: string): Headers {
  if (!headers.has('Authorization')) {
    const authHeader = getActiveServerAuthHeader(targetBaseUrl);
    if (authHeader) headers.set('Authorization', authHeader);
  }
  return headers;
}

export function shouldUseSseTicket(baseUrl: string, authHeader: string | null): boolean {
  if (!authHeader || authHeader.trim().length === 0) return false;
  const normalized = normalizeBaseUrl(baseUrl);
  if (!normalized) return false;
  try {
    const parsed = new URL(normalized);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

export function appendSseTicketParam(eventsUrl: string, ticket: string): string {
  try {
    const parsed = new URL(eventsUrl);
    parsed.searchParams.set('sseTicket', ticket);
    return parsed.toString();
  } catch {
    const sep = eventsUrl.includes('?') ? '&' : '?';
    return `${eventsUrl}${sep}sseTicket=${encodeURIComponent(ticket)}`;
  }
}

export async function requestSseTicket(
  baseUrl: string,
  authHeader: string,
  fetchImpl?: typeof globalThis.fetch,
): Promise<SseTicketResponse> {
  const fetchFn = fetchImpl ?? globalThis.fetch.bind(globalThis);
  const url = `${normalizeBaseUrl(baseUrl)}/api/auth/sse-ticket`;
  const response = await fetchFn(url, {
    method: 'POST',
    credentials: 'include',
    headers: {
      ...HUMAN_CALLER_HEADERS,
      Authorization: authHeader,
      'Content-Type': 'application/json',
    },
    body: '{}',
  });
  const text = await response.text();
  let parsed: TicketEnvelope | null = null;
  if (text.trim().length > 0) {
    try {
      parsed = JSON.parse(text) as TicketEnvelope;
    } catch {
      throw new DaemonApiError(response.status, 'INVALID_RESPONSE', 'Daemon returned malformed SSE ticket JSON.');
    }
  }
  if (parsed?.ok === true && parsed.data?.ticket && parsed.data?.expiresAt) {
    return { ticket: parsed.data.ticket, expiresAt: parsed.data.expiresAt };
  }
  throw new DaemonApiError(
    response.status,
    parsed?.error?.code ?? 'SSE_TICKET_FAILED',
    parsed?.error?.message ?? `HTTP ${response.status} on /api/auth/sse-ticket`,
  );
}

export function openAuthenticatedEventSource(params: OpenAuthenticatedEventSourceParams): () => void {
  const authHeader = params.authHeader !== undefined ? params.authHeader : getActiveServerAuthHeader(params.baseUrl);
  if (!shouldUseSseTicket(params.baseUrl, authHeader) || !authHeader) {
    const es = params.makeEventSource(params.eventsUrl);
    params.onOpened(es);
    return () => undefined;
  }

  let cancelled = false;
  void requestSseTicket(params.baseUrl, authHeader, params.fetchImpl)
    .then(({ ticket }) => {
      if (cancelled) return;
      const ticketUrl = appendSseTicketParam(params.eventsUrl, ticket);
      const es = params.makeEventSource(ticketUrl);
      params.onOpened(es);
    })
    .catch((err) => {
      if (!cancelled) params.onTicketError(err);
    });

  return () => {
    cancelled = true;
  };
}
