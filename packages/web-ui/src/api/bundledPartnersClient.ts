/**
 * Purpose: Typed HTTP client for bundled built-in partner discovery and one-click restore endpoints.
 * Context: Calls GET /api/partners/bundled and POST /api/partners/restore-bundled using { ok, data } envelopes.
 * Exports/Usage: Export listBundledPartners, restoreBundledPartners, and BundledPartnersRequestOptions.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true, verbatimModuleSyntax: true), ./daemonClient.ts, ../types/index.ts.
 */
import type {
  BundledPartnersListResponse,
  BundledPartnerTemplateSummary,
  RestoreBundledPartnersInput,
  RestoreBundledPartnersResult,
} from '../types/index.ts';
import { DaemonApiError, normalizeBaseUrl } from './daemonClient.ts';

export interface BundledPartnersRequestOptions {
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

async function requestBundledEnvelope<T>(
  routePath: string,
  init: RequestInit,
  options?: BundledPartnersRequestOptions,
): Promise<T> {
  const fetchFn = options?.fetch ?? globalThis.fetch;
  const url = `${normalizeBaseUrl(options?.baseUrl)}${routePath}`;
  const response = await fetchFn(url, {
    ...init,
    ...(options?.signal ? { signal: options.signal } : {}),
  });
  const parsed = await parseJsonSafe(response);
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
  throw new DaemonApiError(response.status, 'INVALID_ENVELOPE', `Missing { ok, data } envelope on ${routePath}`);
}

export async function listBundledPartners(
  options?: BundledPartnersRequestOptions,
): Promise<BundledPartnerTemplateSummary[]> {
  const data = await requestBundledEnvelope<BundledPartnersListResponse>(
    '/api/partners/bundled',
    { method: 'GET' },
    options,
  );
  return Array.isArray(data?.items) ? [...data.items] : [];
}

export async function restoreBundledPartners(
  input: RestoreBundledPartnersInput = {},
  options?: BundledPartnersRequestOptions,
): Promise<RestoreBundledPartnersResult> {
  const bodyPayload: RestoreBundledPartnersInput = {
    ...(input.partnerIds !== undefined ? { partnerIds: [...input.partnerIds] } : {}),
    ...(input.overwriteExisting !== undefined ? { overwriteExisting: input.overwriteExisting } : {}),
  };
  return requestBundledEnvelope<RestoreBundledPartnersResult>(
    '/api/partners/restore-bundled',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(bodyPayload),
    },
    options,
  );
}
