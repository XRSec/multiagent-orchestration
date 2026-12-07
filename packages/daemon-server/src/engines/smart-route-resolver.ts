/**
 * Purpose: Ordered Smart Route resolver and Cindy-aligned recoverable error matrix for multi-source model failover.
 * Context: Maps `route:<id>` model selectors to ordered engine/provider targets while tracking visited sources.
 * Exports/Usage: Export SMART_ROUTE_PREFIX, isSmartRouteModelId, extractSmartRouteId, buildSmartRouteSourceKey, resolveSmartRouteTarget, isRecoverableRoutingError.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), @multiagent/agent-bridge/contracts, and ../contracts-settings.ts.
 */
import type { EffortLevel, HarnessId } from '@multiagent/agent-bridge/contracts';
import type { SmartRouteRecord, SmartRouteSource } from '../contracts-settings.ts';

export const SMART_ROUTE_PREFIX = 'route:';

export interface ResolvedSmartRouteTarget {
  readonly routeId: string;
  readonly routeName: string;
  readonly sourceIndex: number;
  readonly totalSources: number;
  readonly sourceKey: string;
  readonly engine: HarnessId;
  readonly modelId: string;
  readonly providerId?: string;
  readonly providerName?: string;
  readonly effortLevel?: EffortLevel;
}

const NON_RECOVERABLE_PATTERN =
  /(?:context[_ -]?length|context[_ -]?window|max[_ -]?tokens|permission[_ -]?denied|user[_ -]?cancelled|aborted|invalid[_ -]?argument)/i;

const RECOVERABLE_STATUS_PATTERN = /(?:^|[^0-9])(401|402|403|429|500|502|503|504)(?:[^0-9]|$)/;

const RECOVERABLE_TOKEN_PATTERN =
  /(?:rate[_ -]?limit|insufficient[_ -]?quota|quota|overloaded|capacity|unavailable|model[_ -]?not[_ -]?found|authentication|billing|timeout|timed[_ -]?out|econnreset)/i;

export function isSmartRouteModelId(modelId?: string | null): boolean {
  if (typeof modelId !== 'string' || !modelId.startsWith(SMART_ROUTE_PREFIX)) return false;
  return modelId.slice(SMART_ROUTE_PREFIX.length).trim().length > 0;
}

export function extractSmartRouteId(modelId: string): string | null {
  if (typeof modelId !== 'string' || !modelId.startsWith(SMART_ROUTE_PREFIX)) return null;
  const routeId = modelId.slice(SMART_ROUTE_PREFIX.length).trim();
  return routeId.length > 0 ? routeId : null;
}

export function buildSmartRouteSourceKey(source: SmartRouteSource): string {
  return `${source.engine}:${source.providerId ?? ''}:${source.modelId}`;
}

export function resolveSmartRouteTarget(
  modelId: string | null | undefined,
  routes: readonly SmartRouteRecord[],
  visitedKeys?: ReadonlySet<string>,
): ResolvedSmartRouteTarget | null {
  if (!modelId || !isSmartRouteModelId(modelId)) return null;
  const routeId = extractSmartRouteId(modelId);
  if (!routeId) return null;
  const route = routes.find((candidate) => candidate.id === routeId);
  if (!route || route.sources.length === 0) return null;

  for (let i = 0; i < route.sources.length; i += 1) {
    const source = route.sources[i];
    const sourceKey = buildSmartRouteSourceKey(source);
    if (visitedKeys?.has(sourceKey)) continue;
    return {
      routeId: route.id,
      routeName: route.name,
      sourceIndex: i,
      totalSources: route.sources.length,
      sourceKey,
      engine: source.engine,
      modelId: source.modelId,
      ...(source.providerId !== undefined ? { providerId: source.providerId } : {}),
      ...(source.providerName !== undefined ? { providerName: source.providerName } : {}),
      ...(source.effortLevel !== undefined ? { effortLevel: source.effortLevel } : {}),
    };
  }
  return null;
}

export function isRecoverableRoutingError(
  errorCode?: string | null,
  errorMessage?: string | null,
): boolean {
  const haystack = `${errorCode ?? ''} ${errorMessage ?? ''}`.trim();
  if (haystack.length === 0) return false;
  if (NON_RECOVERABLE_PATTERN.test(haystack)) return false;
  if (RECOVERABLE_STATUS_PATTERN.test(haystack)) return true;
  return RECOVERABLE_TOKEN_PATTERN.test(haystack);
}
