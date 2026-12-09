/**
 * Purpose: Smart Route resolver ('ordered' & 'auto') and Cindy-aligned recoverable error matrix for multi-source failover.
 * Context: Maps `route:<id>` model selectors to ordered or tier/quota/lease-scored targets while tracking excluded sources.
 * Exports/Usage: Export SMART_ROUTE_PREFIX, inferDefaultSmartRouteSourceTier, resolveSmartRouteTarget, isRecoverableRoutingError, and helpers.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), @multiagent/agent-bridge/contracts, and ../contracts-settings.ts.
 */
import type { EffortLevel, HarnessId } from '@multiagent/agent-bridge/contracts';
import type { SmartRouteRecord, SmartRouteSource, SmartRouteSourceTier } from '../contracts-settings.ts';

export const SMART_ROUTE_PREFIX = 'route:';

export type SmartRouteSourceAvailabilityCheck = (source: SmartRouteSource) => boolean;

export interface SmartRouteSourceMetrics {
  readonly remainingPercent?: number | null;
  readonly activeLeases?: number;
}

export type SmartRouteAutoTelemetry = SmartRouteSourceMetrics;

export type SmartRouteSourceMetricsResolver = (source: SmartRouteSource) => SmartRouteSourceMetrics | undefined;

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

const TIER_RANK: Readonly<Record<SmartRouteSourceTier, number>> = {
  primary: 0,
  secondary: 1,
  fallback: 2,
};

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

export function inferDefaultSmartRouteSourceTier(
  source: Pick<SmartRouteSource, 'engine' | 'providerId' | 'tier'>,
): SmartRouteSourceTier {
  if (source.tier) return source.tier;
  if (source.engine === 'agy' && !source.providerId) return 'primary';
  return 'fallback';
}

function toResolvedTarget(
  route: SmartRouteRecord,
  source: SmartRouteSource,
  sourceIndex: number,
  sourceKey: string,
): ResolvedSmartRouteTarget {
  return {
    routeId: route.id,
    routeName: route.name,
    sourceIndex,
    totalSources: route.sources.length,
    sourceKey,
    engine: source.engine,
    modelId: source.modelId,
    ...(source.providerId !== undefined ? { providerId: source.providerId } : {}),
    ...(source.providerName !== undefined ? { providerName: source.providerName } : {}),
    ...(source.effortLevel !== undefined ? { effortLevel: source.effortLevel } : {}),
  };
}

interface ScoredAutoCandidate {
  readonly source: SmartRouteSource;
  readonly sourceKey: string;
  readonly sourceIndex: number;
  readonly tierRank: number;
  readonly remainingPercent: number;
  readonly activeLeases: number;
}

function scoreAutoCandidate(
  source: SmartRouteSource,
  sourceIndex: number,
  sourceKey: string,
  getSourceMetrics?: SmartRouteSourceMetricsResolver,
): ScoredAutoCandidate {
  const tier = inferDefaultSmartRouteSourceTier(source);
  const metrics = getSourceMetrics?.(source);
  const rawPercent = metrics?.remainingPercent;
  const remainingPercent = typeof rawPercent === 'number' && Number.isFinite(rawPercent) ? rawPercent : 100;
  const rawLeases = metrics?.activeLeases;
  const activeLeases = typeof rawLeases === 'number' && Number.isFinite(rawLeases) ? rawLeases : 0;
  return {
    source,
    sourceKey,
    sourceIndex,
    tierRank: TIER_RANK[tier],
    remainingPercent,
    activeLeases,
  };
}

function compareAutoCandidates(a: ScoredAutoCandidate, b: ScoredAutoCandidate): number {
  if (a.tierRank !== b.tierRank) return a.tierRank - b.tierRank;
  if (a.remainingPercent !== b.remainingPercent) return b.remainingPercent - a.remainingPercent;
  if (a.activeLeases !== b.activeLeases) return a.activeLeases - b.activeLeases;
  return a.sourceIndex - b.sourceIndex;
}

function resolveOrderedTarget(
  route: SmartRouteRecord,
  excludedSourceKeys?: ReadonlySet<string>,
  isSourceAvailable?: SmartRouteSourceAvailabilityCheck,
): ResolvedSmartRouteTarget | null {
  for (let i = 0; i < route.sources.length; i += 1) {
    const source = route.sources[i];
    const sourceKey = buildSmartRouteSourceKey(source);
    if (excludedSourceKeys?.has(sourceKey)) continue;
    if (isSourceAvailable && !isSourceAvailable(source)) continue;
    return toResolvedTarget(route, source, i, sourceKey);
  }
  return null;
}

function resolveAutoTarget(
  route: SmartRouteRecord,
  excludedSourceKeys?: ReadonlySet<string>,
  isSourceAvailable?: SmartRouteSourceAvailabilityCheck,
  getSourceMetrics?: SmartRouteSourceMetricsResolver,
): ResolvedSmartRouteTarget | null {
  const candidates: ScoredAutoCandidate[] = [];
  for (let i = 0; i < route.sources.length; i += 1) {
    const source = route.sources[i];
    const sourceKey = buildSmartRouteSourceKey(source);
    if (excludedSourceKeys?.has(sourceKey)) continue;
    if (isSourceAvailable && !isSourceAvailable(source)) continue;
    candidates.push(scoreAutoCandidate(source, i, sourceKey, getSourceMetrics));
  }
  if (candidates.length === 0) return null;
  candidates.sort(compareAutoCandidates);
  const winner = candidates[0];
  return toResolvedTarget(route, winner.source, winner.sourceIndex, winner.sourceKey);
}

export function resolveSmartRouteTarget(
  modelId: string | null | undefined,
  routes: readonly SmartRouteRecord[],
  excludedSourceKeys?: ReadonlySet<string>,
  isSourceAvailable?: SmartRouteSourceAvailabilityCheck,
  getSourceMetrics?: SmartRouteSourceMetricsResolver,
): ResolvedSmartRouteTarget | null {
  if (!modelId || !isSmartRouteModelId(modelId)) return null;
  const routeId = extractSmartRouteId(modelId);
  if (!routeId) return null;
  const route = routes.find((candidate) => candidate.id === routeId);
  if (!route || route.sources.length === 0) return null;
  if (route.strategy === 'auto') {
    return resolveAutoTarget(route, excludedSourceKeys, isSourceAvailable, getSourceMetrics);
  }
  return resolveOrderedTarget(route, excludedSourceKeys, isSourceAvailable);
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
