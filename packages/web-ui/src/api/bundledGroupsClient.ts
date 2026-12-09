/**
 * Purpose: Typed HTTP client for bundled built-in group template discovery and one-click restore endpoints.
 * Context: Calls GET /api/groups/bundled and POST /api/groups/restore-bundled using { ok, data } envelopes.
 * Exports/Usage: Export listBundledGroups, restoreBundledGroups, and BundledGroupsRequestOptions.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true, verbatimModuleSyntax: true), ./daemonClient.ts, ../types/index.ts.
 */
import type {
  BundledGroupsListResponse,
  BundledGroupTemplateSummary,
  RestoreBundledGroupsInput,
  RestoreBundledGroupsResult,
} from '../types/index.ts';
import { DaemonApiError, HUMAN_CALLER_HEADERS, normalizeBaseUrl } from './daemonClient.ts';

export interface BundledGroupsRequestOptions {
  readonly baseUrl?: string;
  readonly fetch?: typeof globalThis.fetch;
  readonly signal?: AbortSignal;
}

type ApiEnvelope<T> =
  | { ok: true; data: T }
  | { ok: false; error?: { code?: string; message?: string } };

async function parseJsonSafe(response: Response): Promise<unknown> {
  const text = await response.text();
  if (!text.trim()) return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new DaemonApiError(response.status, 'INVALID_RESPONSE', 'Daemon returned malformed JSON.');
  }
}

function unwrapBundledGroupsEnvelope<T>(
  parsed: unknown,
  status: number,
  routePath: string,
): T {
  if (parsed && typeof parsed === 'object' && 'ok' in parsed) {
    const env = parsed as ApiEnvelope<T>;
    if (env.ok) return env.data;
    throw new DaemonApiError(
      status,
      env.error?.code ?? 'DAEMON_ERROR',
      env.error?.message ?? `Request failed (${status})`,
    );
  }
  if (status < 200 || status >= 300) {
    throw new DaemonApiError(status, 'HTTP_ERROR', `HTTP ${status} on ${routePath}`);
  }
  throw new DaemonApiError(status, 'INVALID_ENVELOPE', `Missing { ok, data } envelope on ${routePath}`);
}

async function requestBundledGroupsEnvelope<T>(
  routePath: string,
  init: RequestInit,
  options?: BundledGroupsRequestOptions,
): Promise<T> {
  const fetchFn = options?.fetch ?? globalThis.fetch;
  const url = `${normalizeBaseUrl(options?.baseUrl)}${routePath}`;
  const response = await fetchFn(url, {
    ...init,
    ...(options?.signal ? { signal: options.signal } : {}),
  });
  const parsed = await parseJsonSafe(response);
  return unwrapBundledGroupsEnvelope<T>(parsed, response.status, routePath);
}

export async function listBundledGroups(
  options?: BundledGroupsRequestOptions,
): Promise<BundledGroupTemplateSummary[]> {
  const data = await requestBundledGroupsEnvelope<BundledGroupsListResponse>(
    '/api/groups/bundled',
    { method: 'GET' },
    options,
  );
  return Array.isArray(data?.groups) ? [...data.groups] : [];
}

export async function restoreBundledGroups(
  input: RestoreBundledGroupsInput = {},
  options?: BundledGroupsRequestOptions,
): Promise<RestoreBundledGroupsResult> {
  const bodyPayload: RestoreBundledGroupsInput = {
    ...(input.groupIds !== undefined ? { groupIds: [...input.groupIds] } : {}),
    ...(input.overwriteExisting !== undefined ? { overwriteExisting: input.overwriteExisting } : {}),
    ...(input.restoreMissingPartners !== undefined ? { restoreMissingPartners: input.restoreMissingPartners } : {}),
  };
  return requestBundledGroupsEnvelope<RestoreBundledGroupsResult>(
    '/api/groups/restore-bundled',
    {
      method: 'POST',
      headers: { ...HUMAN_CALLER_HEADERS, 'Content-Type': 'application/json' },
      body: JSON.stringify(bodyPayload),
    },
    options,
  );
}
