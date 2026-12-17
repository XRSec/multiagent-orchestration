/**
 * Purpose: Pure DOM-free Smart Route catalog entry builder, availability filtering, and strategy formatting helpers.
 * Context: Skips disabled or disconnected route sources when building UnifiedModelSelector catalog entries.
 * Exports/Usage: Export buildSmartRouteCatalogEntries, formatSmartRouteStrategyLabel, findMatchingCatalogEntry, and normalizeEffortStops.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true) and ../../types/index.ts.
 */
import { i18n } from '../../i18n/index.ts';
import {
  EFFORT_LEVELS,
  SMART_ROUTE_PREFIX,
  isSmartRouteModelId,
  type CatalogModelEntry,
  type EffortLevel,
  type SmartRouteRecord,
  type SmartRouteSource,
} from '../../types/index.ts';

export function normalizeEffortStops(levels: readonly EffortLevel[] | undefined): EffortLevel[] {
  if (!levels || levels.length === 0) return ['low', 'medium', 'high'];
  const validSet = new Set(levels);
  const ordered = EFFORT_LEVELS.filter((lvl) => validSet.has(lvl));
  return ordered.length > 0 ? ordered : ['low', 'medium', 'high'];
}

export function formatSmartRouteStrategyLabel(strategy?: SmartRouteRecord['strategy']): string {
  return strategy === 'auto'
    ? i18n.t('composer:smartRoute.strategy.auto')
    : i18n.t('composer:smartRoute.strategy.ordered');
}

export function findMatchingCatalogEntry(
  source: SmartRouteSource,
  catalog: readonly CatalogModelEntry[],
): CatalogModelEntry | undefined {
  return catalog.find(
    (c) =>
      !isSmartRouteModelId(c.id) &&
      c.id === source.modelId &&
      c.engine === source.engine &&
      (!source.providerId || c.providerId === source.providerId),
  );
}

function resolvePreviewDisplayName(
  source: SmartRouteSource | undefined,
  match: CatalogModelEntry | undefined,
): string {
  if (!source) return '';
  return source.label?.trim() || match?.name || source.modelId;
}

function formatSmartRouteDescription(
  route: SmartRouteRecord,
  availableCount: number,
  effectiveSource: SmartRouteSource | undefined,
  effectiveMatch: CatalogModelEntry | undefined,
): string {
  const total = route.sources.length;
  if (total === 0) return i18n.t('composer:smartRoute.desc.empty');
  if (availableCount === 0) return i18n.t('composer:smartRoute.desc.allOffline', { total });
  const strategy = formatSmartRouteStrategyLabel(route.strategy);
  const preview = resolvePreviewDisplayName(effectiveSource, effectiveMatch);
  return availableCount === total
    ? i18n.t('composer:smartRoute.desc.allReady', { total, strategy, preview })
    : i18n.t('composer:smartRoute.desc.partialReady', { available: availableCount, total, strategy, preview });
}

function resolveRouteEffortLevels(
  source: SmartRouteSource | undefined,
  match: CatalogModelEntry | undefined,
): EffortLevel[] {
  const baseStops =
    match?.effortLevels && match.effortLevels.length > 0
      ? match.effortLevels
      : (['low', 'medium', 'high', 'max'] as const);
  return normalizeEffortStops(source?.effortLevel ? [...baseStops, source.effortLevel] : baseStops);
}

function buildSingleSmartRouteEntry(
  route: SmartRouteRecord,
  concreteCatalog: readonly CatalogModelEntry[],
  isAvailable: (source: SmartRouteSource) => boolean,
  hasAvailabilitySignal: boolean,
): CatalogModelEntry {
  const availableSources = route.sources.filter(isAvailable);
  const availableCount = availableSources.length;
  const effectiveSource = availableSources[0] ?? route.sources[0];
  const effectiveMatch = effectiveSource ? findMatchingCatalogEntry(effectiveSource, concreteCatalog) : undefined;
  const available = route.sources.length > 0 && (!hasAvailabilitySignal || availableCount > 0);
  const routeTitle = i18n.t('composer:modelSelector.smartRoute');
  return {
    id: `${SMART_ROUTE_PREFIX}${route.id}`,
    name: route.name,
    engine: effectiveSource?.engine ?? 'agy',
    providerName: routeTitle,
    providerKind: 'smart-route',
    group: routeTitle,
    description: formatSmartRouteDescription(route, availableCount, effectiveSource, effectiveMatch),
    isOrchestrator: false,
    effortLevels: resolveRouteEffortLevels(effectiveSource, effectiveMatch),
    defaultEffort: effectiveSource?.effortLevel ?? effectiveMatch?.defaultEffort ?? 'high',
    supportsUltracode: effectiveSource?.engine === 'claude-code',
    available,
  };
}

export function buildSmartRouteCatalogEntries(
  routes: readonly SmartRouteRecord[],
  catalog: readonly CatalogModelEntry[] = [],
  options?: { readonly isSourceAvailable?: (source: SmartRouteSource) => boolean },
): CatalogModelEntry[] {
  const concreteCatalog = catalog.filter((c) => !isSmartRouteModelId(c.id));
  const hasAvailabilitySignal = Boolean(options?.isSourceAvailable) || concreteCatalog.length > 0;
  const isAvailable = (source: SmartRouteSource): boolean => {
    if (options?.isSourceAvailable) return options.isSourceAvailable(source);
    if (concreteCatalog.length > 0) {
      const match = findMatchingCatalogEntry(source, concreteCatalog);
      return Boolean(match && match.enabled !== false && match.available !== false);
    }
    return true;
  };
  return routes.map((route) => buildSingleSmartRouteEntry(route, concreteCatalog, isAvailable, hasAvailabilitySignal));
}
