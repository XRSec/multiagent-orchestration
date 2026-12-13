/**
 * Purpose: Typed HTTP REST client for Track T109 Task Callback management, Castor probing, test delivery, and retries.
 * Context: Mirrors @multiagent/daemon-server /api/callbacks/* routes with shared { ok, data } envelope and Bearer auth handling.
 * Exports/Usage: Export CallbackClientOptions, listCallbackDeliveries, probeCastorCallback, sendTestCallback, and retryCallbackDelivery.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true, verbatimModuleSyntax: true), ./daemonClient.ts, ./fetchWithTimeout.ts, ./remoteServerTransport.ts, ../store/storage.ts, ../types/index.ts.
 */
import { readStoredDaemonBaseUrl } from '../store/storage.ts';
import type {
  CallbackDeliveryRecord,
  CastorProbeResult,
  SendTestCallbackInput,
} from '../types/index.ts';
import { DaemonApiError, HUMAN_CALLER_HEADERS, normalizeBaseUrl } from './daemonClient.ts';
import { fetchWithTimeout } from './fetchWithTimeout.ts';
import { applyActiveServerAuthHeader } from './remoteServerTransport.ts';

export interface CallbackClientOptions {
  readonly baseUrl?: string;
  readonly fetch?: typeof globalThis.fetch;
  readonly signal?: AbortSignal;
  readonly authHeader?: string | null;
  readonly timeoutMs?: number;
}

type CallbackEnvelope<T> =
  | { readonly ok: true; readonly data: T }
  | { readonly ok: false; readonly error?: { readonly code?: string; readonly message?: string } };

function resolveDaemonUrl(baseUrl?: string): string {
  return normalizeBaseUrl(baseUrl !== undefined ? baseUrl : readStoredDaemonBaseUrl());
}

async function parseJsonSafe(response: Response): Promise<unknown> {
  const text = await response.text();
  if (!text.trim()) return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new DaemonApiError(response.status, 'INVALID_RESPONSE', 'Daemon returned malformed callback JSON.');
  }
}

function buildCallbackHeaders(method: 'GET' | 'POST', baseUrl: string, options?: CallbackClientOptions, hasBody = false): Headers {
  const headers = new Headers();
  if (method !== 'GET') {
    headers.set('X-MBot-Caller-Kind', HUMAN_CALLER_HEADERS['X-MBot-Caller-Kind']);
    headers.set('X-MBot-Caller-Id', HUMAN_CALLER_HEADERS['X-MBot-Caller-Id']);
  }
  if (hasBody) headers.set('Content-Type', 'application/json');
  if (options?.authHeader) headers.set('Authorization', options.authHeader);
  return applyActiveServerAuthHeader(headers, baseUrl);
}

function unwrapCallbackEnvelope<T>(response: Response, parsed: unknown, routePath: string): T {
  if (parsed && typeof parsed === 'object' && 'ok' in parsed) {
    const env = parsed as CallbackEnvelope<T>;
    if (env.ok) return env.data;
    throw new DaemonApiError(
      response.status,
      env.error?.code ?? 'DAEMON_ERROR',
      env.error?.message ?? `Request failed (${response.status})`,
    );
  }
  if (!response.ok) {
    throw new DaemonApiError(response.status, 'HTTP_ERROR', `HTTP ${response.status} on ${routePath}`);
  }
  throw new DaemonApiError(response.status, 'INVALID_ENVELOPE', `Missing { ok, data } envelope on ${routePath}`);
}

async function requestCallbackEnvelope<T>(
  method: 'GET' | 'POST',
  routePath: string,
  options?: CallbackClientOptions,
  body?: unknown,
): Promise<T> {
  const baseUrl = resolveDaemonUrl(options?.baseUrl);
  const fetchFn = options?.fetch ?? globalThis.fetch;
  const response = await fetchWithTimeout(fetchFn, `${baseUrl}${routePath}`, {
    method,
    credentials: 'include',
    headers: buildCallbackHeaders(method, baseUrl, options, body !== undefined),
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    ...(options?.signal ? { signal: options.signal } : {}),
    ...(options?.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
  });
  return unwrapCallbackEnvelope<T>(response, await parseJsonSafe(response), routePath);
}

export async function listCallbackDeliveries(
  limit?: number,
  options?: CallbackClientOptions,
): Promise<CallbackDeliveryRecord[]> {
  const query =
    typeof limit === 'number' && Number.isFinite(limit)
      ? `?limit=${encodeURIComponent(String(Math.max(1, Math.trunc(limit))))}`
      : '';
  const data = await requestCallbackEnvelope<{ readonly deliveries?: readonly CallbackDeliveryRecord[] }>(
    'GET',
    `/api/callbacks/deliveries${query}`,
    options,
  );
  return Array.isArray(data?.deliveries) ? [...data.deliveries] : [];
}

export function probeCastorCallback(
  mcpUrl?: string,
  options?: CallbackClientOptions,
): Promise<CastorProbeResult> {
  const trimmed = typeof mcpUrl === 'string' ? mcpUrl.trim() : '';
  const body = trimmed ? { mcpUrl: trimmed } : {};
  return requestCallbackEnvelope<CastorProbeResult>('POST', '/api/callbacks/castor/probe', options, body);
}

export async function sendTestCallback(
  input: SendTestCallbackInput,
  options?: CallbackClientOptions,
): Promise<CallbackDeliveryRecord> {
  const data = await requestCallbackEnvelope<{ readonly delivery: CallbackDeliveryRecord }>(
    'POST',
    '/api/callbacks/test',
    options,
    input,
  );
  return data.delivery;
}

export async function retryCallbackDelivery(
  deliveryId: string,
  options?: CallbackClientOptions,
): Promise<CallbackDeliveryRecord> {
  const data = await requestCallbackEnvelope<{ readonly delivery: CallbackDeliveryRecord }>(
    'POST',
    `/api/callbacks/deliveries/${encodeURIComponent(deliveryId)}/retry`,
    options,
    {},
  );
  return data.delivery;
}
