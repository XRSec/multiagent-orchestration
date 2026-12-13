/**
 * Purpose: HTTP REST route builder for SQLite FTS5 cross-conversation and blackboard search.
 * Context: Exposes GET /api/search on DaemonHttpServer with T3Code #54237 empty-token short-circuit.
 * Exports/Usage: Export buildSearchRoutes and parseSearchQueryParams from './search-routes.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), node:sqlite, ../contracts.ts, ../db/fts-search-store.ts.
 */
import type { DatabaseSync } from 'node:sqlite';
import type { DaemonServiceFacade } from '../contracts.ts';
import {
  normalizeSearchTokens,
  searchDaemonDatabase,
  type SearchScope,
} from '../db/fts-search-store.ts';
import type { HttpRouteHelpers, RouteDef } from './settings-partner-routes.ts';

interface FacadeWithSearchDb extends DaemonServiceFacade {
  readonly store?: { readonly db?: DatabaseSync };
  readonly blackboardStore?: { readonly db?: DatabaseSync };
  readonly db?: DatabaseSync;
}

export interface ParsedSearchParams {
  readonly query: string;
  readonly scope: SearchScope;
  readonly limit: number;
  readonly includeArchived: boolean;
}

const VALID_SCOPES = new Set<SearchScope>(['all', 'conversations', 'messages', 'blackboard']);

function parseScope(raw: string | null): SearchScope {
  if (!raw || raw.trim() === '') return 'all';
  const trimmed = raw.trim() as SearchScope;
  if (VALID_SCOPES.has(trimmed)) return trimmed;
  throw new Error('Query parameter "scope" must be one of: all, conversations, messages, blackboard.');
}

function parseLimit(raw: string | null): number {
  if (raw === null || raw.trim() === '') return 20;
  const num = Number(raw);
  if (!Number.isInteger(num) || num < 1) {
    throw new Error('Query parameter "limit" must be an integer >= 1.');
  }
  return Math.min(100, num);
}

function parseIncludeArchived(raw: string | null): boolean {
  if (raw === null || raw.trim() === '') return false;
  const val = raw.trim().toLowerCase();
  if (val === '1' || val === 'true') return true;
  if (val === '0' || val === 'false') return false;
  throw new Error('Query parameter "includeArchived" must be a boolean.');
}

export function parseSearchQueryParams(searchParams: URLSearchParams): ParsedSearchParams {
  const query = searchParams.get('q') ?? searchParams.get('query') ?? '';
  return {
    query,
    scope: parseScope(searchParams.get('scope')),
    limit: parseLimit(searchParams.get('limit')),
    includeArchived: parseIncludeArchived(searchParams.get('includeArchived')),
  };
}

function resolveDatabase(facade: DaemonServiceFacade): DatabaseSync | undefined {
  const internal = facade as FacadeWithSearchDb;
  return internal.store?.db ?? internal.blackboardStore?.db ?? internal.db;
}

export function buildSearchRoutes(
  facade: DaemonServiceFacade,
  helpers: HttpRouteHelpers,
): RouteDef[] {
  const { route, sendJson } = helpers;
  return [
    route('GET', '/api/search', ({ res, url }) => {
      const params = parseSearchQueryParams(url.searchParams);
      if (normalizeSearchTokens(params.query).length === 0) {
        sendJson(res, 200, { ok: true, data: { query: params.query, hits: [], tookMs: 0 } });
        return;
      }
      const db = resolveDatabase(facade);
      if (!db) {
        throw Object.assign(new Error('Search database is unavailable on this daemon facade.'), {
          status: 501,
          code: 'NOT_IMPLEMENTED',
        });
      }
      const startMs = performance.now();
      const hits = searchDaemonDatabase(db, {
        query: params.query,
        scope: params.scope,
        limit: params.limit,
        includeArchived: params.includeArchived,
      });
      const tookMs = Math.max(0, Math.round((performance.now() - startMs) * 100) / 100);
      sendJson(res, 200, { ok: true, data: { query: params.query, hits, tookMs } });
    }),
  ];
}
