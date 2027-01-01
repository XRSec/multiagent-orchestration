/**
 * Purpose: Typed HTTP client for @multiagent/daemon-server Broker-managed child harness routes.
 * Context: Powers store hydration, inline Steer, and Abort actions for managed child harnesses without bloating daemonClient.ts.
 * Exports/Usage: Export listConversationManagedHarnesses, getManagedHarnessRun, steerManagedHarnessRun, abortManagedHarnessRun.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true, verbatimModuleSyntax: true), ./daemonClient.ts, ../types/index.ts.
 */
import type {
  EffortLevel,
  HarnessId,
  ImageAttachment,
  ManagedHarnessContinueResponse,
  ManagedHarnessRunResponse,
  ManagedHarnessSteerResponse,
  ManagedHarnessesListResponse,
} from '../types/index.ts';
import { DaemonApiError, normalizeBaseUrl } from './daemonClient.ts';

type ApiEnvelope<T> =
  | { ok: true; data: T }
  | { ok: false; error?: { code?: string; message?: string } };

async function parseJsonPayload(response: Response): Promise<unknown> {
  const text = await response.text();
  if (text.trim().length === 0) return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new DaemonApiError(response.status, 'INVALID_RESPONSE', 'Daemon returned malformed JSON.');
  }
}

async function requestManagedHarnessJson<T>(
  baseUrl: string,
  routePath: string,
  init?: RequestInit,
  fetchFn: typeof globalThis.fetch = globalThis.fetch,
): Promise<T> {
  const headers = new Headers(init?.headers);
  if (init?.body !== undefined && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }
  const response = await fetchFn(`${normalizeBaseUrl(baseUrl)}${routePath}`, { ...init, headers });
  const parsed = await parseJsonPayload(response);
  if (parsed && typeof parsed === 'object' && 'ok' in parsed) {
    const env = parsed as ApiEnvelope<T>;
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
  if (parsed && typeof parsed === 'object') return parsed as T;
  throw new DaemonApiError(response.status, 'INVALID_ENVELOPE', `Missing response payload on ${routePath}`);
}

export interface ListManagedHarnessesRequestOptions {
  readonly limit?: number;
  readonly includeDetails?: boolean;
  readonly signal?: AbortSignal;
}

export function listConversationManagedHarnesses(
  baseUrl: string,
  conversationId: string,
  signalOrOptions?: AbortSignal | ListManagedHarnessesRequestOptions,
  fetchFn?: typeof globalThis.fetch,
): Promise<ManagedHarnessesListResponse> {
  const isSignal = Boolean(signalOrOptions && 'aborted' in signalOrOptions);
  const opts = isSignal ? { signal: signalOrOptions as AbortSignal } : (signalOrOptions as ListManagedHarnessesRequestOptions | undefined);
  const limit = opts?.limit ?? 80;
  const query = opts?.includeDetails ? `includeDetails=1&limit=${limit}` : `summary=1&limit=${limit}`;
  const path = `/api/conversations/${encodeURIComponent(conversationId)}/managed-harnesses?${query}`;
  return requestManagedHarnessJson<ManagedHarnessesListResponse>(baseUrl, path, { method: 'GET', signal: opts?.signal }, fetchFn);
}

export function getManagedHarnessRun(
  baseUrl: string,
  runId: string,
  signal?: AbortSignal,
  fetchFn?: typeof globalThis.fetch,
): Promise<ManagedHarnessRunResponse> {
  const path = `/api/managed-harnesses/${encodeURIComponent(runId)}`;
  return requestManagedHarnessJson<ManagedHarnessRunResponse>(baseUrl, path, { method: 'GET', signal }, fetchFn);
}

export const fetchManagedHarnessRun = getManagedHarnessRun;

export interface SteerManagedHarnessRequestOptions {
  readonly attachments?: readonly ImageAttachment[];
}

export interface ContinueManagedHarnessRequestOptions {
  readonly model?: string | null;
  readonly effort?: EffortLevel | null;
  readonly harness?: HarnessId;
  readonly attachments?: readonly ImageAttachment[];
}

export function steerManagedHarnessRun(
  baseUrl: string,
  runId: string,
  text: string,
  optionsOrFetch?: SteerManagedHarnessRequestOptions | typeof globalThis.fetch,
  fetchFnArg?: typeof globalThis.fetch,
): Promise<ManagedHarnessSteerResponse> {
  const fetchFn = typeof optionsOrFetch === 'function' ? optionsOrFetch : fetchFnArg;
  const opts = typeof optionsOrFetch === 'function' ? undefined : optionsOrFetch;
  const body = {
    text,
    ...(opts?.attachments?.length ? { attachments: opts.attachments } : {}),
  };
  const path = `/api/managed-harnesses/${encodeURIComponent(runId)}/steer`;
  return requestManagedHarnessJson<ManagedHarnessSteerResponse>(baseUrl, path, { method: 'POST', body: JSON.stringify(body) }, fetchFn);
}

export function abortManagedHarnessRun(
  baseUrl: string,
  runId: string,
  fetchFn?: typeof globalThis.fetch,
): Promise<ManagedHarnessRunResponse> {
  const path = `/api/managed-harnesses/${encodeURIComponent(runId)}/abort`;
  return requestManagedHarnessJson<ManagedHarnessRunResponse>(baseUrl, path, { method: 'POST' }, fetchFn);
}

export function continueManagedHarnessRun(
  baseUrl: string,
  runId: string,
  text: string,
  optionsOrFetch?: ContinueManagedHarnessRequestOptions | typeof globalThis.fetch,
  fetchFnArg?: typeof globalThis.fetch,
): Promise<ManagedHarnessContinueResponse> {
  const fetchFn = typeof optionsOrFetch === 'function' ? optionsOrFetch : fetchFnArg;
  const opts = typeof optionsOrFetch === 'function' ? undefined : optionsOrFetch;
  const body = {
    text,
    ...(opts?.model !== undefined ? { model: opts.model } : {}),
    ...(opts?.effort !== undefined ? { effort: opts.effort } : {}),
    ...(opts?.harness !== undefined ? { harness: opts.harness } : {}),
    ...(opts?.attachments?.length ? { attachments: opts.attachments } : {}),
  };
  const path = `/api/managed-harnesses/${encodeURIComponent(runId)}/continue`;
  return requestManagedHarnessJson<ManagedHarnessContinueResponse>(baseUrl, path, { method: 'POST', body: JSON.stringify(body) }, fetchFn);
}
