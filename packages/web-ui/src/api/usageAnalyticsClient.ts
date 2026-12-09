/**
 * Purpose: HTTP REST client helper for Track T58 GET /api/usage/summary analytics endpoint.
 * Context: Used by UsageSettingsSection to fetch multi-engine token usage summaries with cache/refresh parameters.
 * Exports/Usage: Export fetchUsageSummary and resolveBrowserTimeZone from './usageAnalyticsClient.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true), ./daemonClient.ts, ../types/index.ts.
 */
import type { UsageSummaryQueryParams, UsageSummarySnapshot } from '../types/index.ts';
import { DaemonApiError, normalizeBaseUrl } from './daemonClient.ts';

interface UsageEnvelope {
  readonly ok?: boolean;
  readonly data?: UsageSummarySnapshot;
  readonly error?: { readonly code?: string; readonly message?: string };
}

export function resolveBrowserTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
}

function parseUsageJson(text: string, status: number): UsageEnvelope | null {
  if (text.trim().length === 0) return null;
  try {
    return JSON.parse(text) as UsageEnvelope;
  } catch {
    throw new DaemonApiError(status, 'INVALID_RESPONSE', 'Daemon returned malformed usage JSON.');
  }
}

export async function fetchUsageSummary(
  baseUrl: string,
  params: UsageSummaryQueryParams,
  fetchImpl?: typeof globalThis.fetch,
): Promise<UsageSummarySnapshot> {
  const search = new URLSearchParams({
    window: params.window,
    scope: params.scope,
    provider: params.provider,
    refresh: params.refresh ? '1' : '0',
    tz: params.timeZone || resolveBrowserTimeZone(),
  });
  const url = `${normalizeBaseUrl(baseUrl)}/api/usage/summary?${search.toString()}`;
  const fetcher = fetchImpl ?? globalThis.fetch.bind(globalThis);
  const response = await fetcher(url, { method: 'GET' });
  const parsed = parseUsageJson(await response.text(), response.status);
  if (response.ok && parsed?.ok === true && parsed.data) return parsed.data;
  const code = parsed?.error?.code ?? 'HTTP_ERROR';
  const message = parsed?.error?.message ?? `HTTP ${response.status} on /api/usage/summary`;
  throw new DaemonApiError(response.status, code, message);
}
