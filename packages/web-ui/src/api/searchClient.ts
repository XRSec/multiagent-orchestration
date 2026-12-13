/**
 * Purpose: Typed HTTP REST client for Track T123 GET /api/search cross-conversation & blackboard search.
 * Context: Called by CommandPaletteDialog with AbortController cancellation and T3Code #54237 empty-query short-circuit.
 * Exports/Usage: Export hasNonEmptySearchQuery, searchDaemon, SearchHit, SearchScope, and SearchResponseData.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true), ./daemonClient.ts, ./remoteServerTransport.ts.
 */
import { DaemonApiError, normalizeBaseUrl } from './daemonClient.ts';
import { applyActiveServerAuthHeader } from './remoteServerTransport.ts';

export type SearchScope = 'all' | 'conversations' | 'messages' | 'blackboard';
export type SearchHitKind = 'conversation' | 'message' | 'blackboard' | 'affair';

export interface SearchHit {
  readonly kind: SearchHitKind;
  readonly id: string;
  readonly conversationId: string;
  readonly title: string;
  readonly snippet: string;
  readonly updatedAt: string;
  readonly archived?: boolean;
  readonly routePath: string;
}

export interface SearchResponseData {
  readonly query: string;
  readonly hits: readonly SearchHit[];
  readonly tookMs: number;
}

export interface SearchDaemonOptions {
  readonly baseUrl?: string;
  readonly query: string;
  readonly scope?: SearchScope;
  readonly limit?: number;
  readonly includeArchived?: boolean;
  readonly signal?: AbortSignal;
  readonly fetchImpl?: typeof globalThis.fetch;
}

interface SearchEnvelope {
  readonly ok?: boolean;
  readonly data?: SearchResponseData;
  readonly error?: { readonly code?: string; readonly message?: string };
}

const EDGE_PUNCT_RE = /^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu;
const HAS_ALNUM_RE = /[\p{L}\p{N}]/u;

export function hasNonEmptySearchQuery(query: string): boolean {
  const folded = query.normalize('NFD').replace(/\p{M}/gu, '').trim();
  if (!folded) return false;
  return folded.split(/\s+/).some((part) => HAS_ALNUM_RE.test(part.replace(EDGE_PUNCT_RE, '')));
}

function parseSearchJson(text: string, status: number): SearchEnvelope | null {
  if (text.trim().length === 0) return null;
  try {
    return JSON.parse(text) as SearchEnvelope;
  } catch {
    throw new DaemonApiError(status, 'INVALID_RESPONSE', 'Daemon returned malformed search JSON.');
  }
}

export async function searchDaemon(options: SearchDaemonOptions): Promise<SearchResponseData> {
  if (!hasNonEmptySearchQuery(options.query)) {
    return { query: options.query, hits: [], tookMs: 0 };
  }
  const base = normalizeBaseUrl(options.baseUrl);
  const params = new URLSearchParams({
    q: options.query,
    scope: options.scope ?? 'all',
    limit: String(Math.min(100, Math.max(1, Math.trunc(options.limit ?? 20)))),
    includeArchived: options.includeArchived ? 'true' : 'false',
  });
  const fetcher = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
  const headers = applyActiveServerAuthHeader(new Headers(), base);
  const response = await fetcher(`${base}/api/search?${params.toString()}`, {
    method: 'GET',
    credentials: 'include',
    headers,
    signal: options.signal,
  });
  const parsed = parseSearchJson(await response.text(), response.status);
  if (response.ok && parsed?.ok === true && parsed.data) return parsed.data;
  throw new DaemonApiError(
    response.status,
    parsed?.error?.code ?? 'SEARCH_ERROR',
    parsed?.error?.message ?? `HTTP ${response.status} on /api/search`,
  );
}
