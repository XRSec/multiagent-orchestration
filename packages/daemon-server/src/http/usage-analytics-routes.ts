/**
 * Purpose: HTTP REST route builder for GET /api/usage/summary token usage analytics.
 * Context: Keeps daemon-http-server.ts within <= 500 lines while exposing T58 multi-engine token usage statistics.
 * Exports/Usage: Export buildUsageAnalyticsRoutes and UsageAnalyticsRoutesOptions from './usage-analytics-routes.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true), ../contracts.ts, ../usage/*.
 */
import type { DaemonServiceFacade } from '../contracts.ts';
import {
  UsageAnalyticsService,
  type UsageProviderFilter,
  type UsageScope,
  type UsageSourceRoots,
  type UsageWindow,
} from '../usage/index.ts';
import type { HttpRouteHelpers, RouteDef } from './settings-partner-routes.ts';

export interface UsageAnalyticsRoutesOptions {
  readonly roots?: UsageSourceRoots;
}

interface FacadeWithStateDir {
  readonly stateDir?: string;
  readonly engineService?: {
    readonly agyAccountPool?: { readonly stateDir?: string };
  };
}

function resolveStateDir(facade: DaemonServiceFacade, explicit?: string): string | undefined {
  if (explicit && explicit.trim().length > 0) return explicit;
  const candidate = facade as unknown as FacadeWithStateDir;
  const fromPool = candidate.engineService?.agyAccountPool?.stateDir;
  if (typeof fromPool === 'string' && fromPool.trim().length > 0) return fromPool;
  if (typeof candidate.stateDir === 'string' && candidate.stateDir.trim().length > 0) return candidate.stateDir;
  try {
    const health = facade.getHealth();
    if (typeof health.stateDir === 'string' && health.stateDir.trim().length > 0) return health.stateDir;
  } catch {
    // Ignore health read failure.
  }
  return undefined;
}

function parseWindowParam(raw: string | null): UsageWindow {
  if (raw === '24h' || raw === '7d' || raw === '30d' || raw === 'all') return raw;
  return '30d';
}

function parseScopeParam(raw: string | null): UsageScope {
  return raw === 'mbot' ? 'mbot' : 'all';
}

function parseProviderParam(raw: string | null): UsageProviderFilter {
  if (raw === 'agy' || raw === 'claude-code') return raw;
  return 'all';
}

function parseRefreshParam(raw: string | null): boolean {
  return raw === '1' || raw === 'true';
}

export function buildUsageAnalyticsRoutes(
  facade: DaemonServiceFacade,
  helpers: HttpRouteHelpers,
  options?: UsageAnalyticsRoutesOptions,
): RouteDef[] {
  const { route, sendJson } = helpers;
  let service: UsageAnalyticsService | null = null;

  const getService = (): UsageAnalyticsService => {
    if (!service) {
      const stateDir = resolveStateDir(facade, options?.roots?.stateDir);
      const roots: UsageSourceRoots = { ...options?.roots, ...(stateDir ? { stateDir } : {}) };
      service = new UsageAnalyticsService({ roots });
    }
    return service;
  };

  return [
    route('GET', '/api/usage/summary', ({ res, url }) => {
      const summary = getService().getSummary({
        window: parseWindowParam(url.searchParams.get('window')),
        scope: parseScopeParam(url.searchParams.get('scope')),
        provider: parseProviderParam(url.searchParams.get('provider')),
        refresh: parseRefreshParam(url.searchParams.get('refresh')),
        timeZone: url.searchParams.get('tz') ?? '',
      });
      sendJson(res, 200, { ok: true, data: summary });
    }),
  ];
}
