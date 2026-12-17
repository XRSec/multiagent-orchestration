/**
 * Purpose: Pure, DOM-free provider and harness availability helpers for Smart Routes, model catalog, and passive model surfaces.
 * Context: Determines whether Claude Code or Antigravity harnesses and Smart Route sources are active, disconnected, or missing.
 * Exports/Usage: Export isClaudeHarnessAvailable, isAgyHarnessAvailable, getSmartRouteSourceAvailability, and summary/visibility helpers.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true), ../../types/index.ts.
 */
import { i18n } from '../../i18n/index.ts';
import {
  extractSmartRouteId,
  type AgyApiProviderProfile,
  type AntigravityAccountSummary,
  type CatalogModelEntry,
  type ClaudeProviderProfile,
  type EngineRuntimeStatus,
  type HarnessId,
  type PassiveModelsConfig,
  type SmartRouteRecord,
  type SmartRouteSource,
  type SmartRouteSourceTier,
} from '../../types/index.ts';

export interface ProviderAvailabilityContext {
  readonly claudeProviders: readonly ClaudeProviderProfile[];
  readonly activeClaudeProviderId: string | null;
  readonly agyAccounts?: readonly AntigravityAccountSummary[];
  readonly agyStatus?: EngineRuntimeStatus | null;
  readonly agyApiProviders?: readonly AgyApiProviderProfile[];
}

export type SmartRouteSourceAvailabilityStatus = 'available' | 'offline' | 'deleted';
export type SmartRouteSourceAvailabilityReason =
  | 'disconnected'
  | 'missing'
  | 'disabled'
  | 'no-api-key';

export interface SmartRouteSourceAvailability {
  readonly available: boolean;
  readonly status?: SmartRouteSourceAvailabilityStatus;
  readonly reason?: SmartRouteSourceAvailabilityReason;
}

export interface RouteAvailabilitySummary {
  readonly availableCount: number;
  readonly offlineCount: number;
  readonly deletedCount: number;
  readonly disconnectedCount: number;
  readonly totalCount: number;
  readonly summaryLabel: string | null;
}

export function isClaudeHarnessAvailable(
  claudeProviders: readonly ClaudeProviderProfile[],
  activeClaudeProviderId: string | null,
): boolean {
  return Boolean(activeClaudeProviderId && claudeProviders.some((p) => p.id === activeClaudeProviderId));
}

export function isAgyHarnessAvailable(
  agyAccounts?: readonly AntigravityAccountSummary[],
  agyStatus?: EngineRuntimeStatus | null,
): boolean {
  return (agyAccounts?.length ?? 0) > 0 || Boolean(agyStatus?.loggedIn && agyStatus.authSource !== 'unauthenticated');
}

function getClaudeSourceAvailability(
  source: SmartRouteSource,
  ctx: ProviderAvailabilityContext,
): SmartRouteSourceAvailability {
  if (source.providerId) {
    if (!ctx.claudeProviders.some((p) => p.id === source.providerId)) {
      return { available: false, reason: 'missing' };
    }
    if (ctx.activeClaudeProviderId !== source.providerId) {
      return { available: false, reason: 'disconnected' };
    }
    return { available: true };
  }
  return isClaudeHarnessAvailable(ctx.claudeProviders, ctx.activeClaudeProviderId)
    ? { available: true }
    : { available: false, reason: 'disconnected' };
}

export function inferDefaultSmartRouteSourceTier(
  source: Pick<SmartRouteSource, 'engine' | 'providerId' | 'tier'>,
): SmartRouteSourceTier {
  if (source.tier) return source.tier;
  return source.engine === 'agy' && !source.providerId ? 'primary' : 'fallback';
}

function getAgyApiProviderAvailability(
  providerId: string,
  providers: readonly AgyApiProviderProfile[],
): SmartRouteSourceAvailability {
  const provider = providers.find((p) => p.id === providerId);
  if (!provider) return { available: false, status: 'deleted', reason: 'missing' };
  if (!provider.enabled) return { available: false, status: 'offline', reason: 'disabled' };
  if (!provider.hasApiKey) return { available: false, status: 'offline', reason: 'no-api-key' };
  return { available: true, status: 'available' };
}

export function getSmartRouteSourceAvailability(
  source: SmartRouteSource,
  ctx: ProviderAvailabilityContext,
): SmartRouteSourceAvailability {
  if (source.engine === 'claude-code') {
    return getClaudeSourceAvailability(source, ctx);
  }
  if (source.engine === 'agy' && source.providerId && ctx.agyApiProviders !== undefined) {
    return getAgyApiProviderAvailability(source.providerId, ctx.agyApiProviders);
  }
  if (source.engine === 'agy' && (ctx.agyAccounts !== undefined || ctx.agyStatus !== undefined)) {
    return isAgyHarnessAvailable(ctx.agyAccounts, ctx.agyStatus)
      ? { available: true }
      : { available: false, reason: 'disconnected' };
  }
  return { available: true };
}

export function findFirstAvailableSourceIndex(
  sources: readonly SmartRouteSource[],
  ctx: ProviderAvailabilityContext,
): number {
  return sources.findIndex((source) => getSmartRouteSourceAvailability(source, ctx).available);
}

export function isSourceDeleted(availability: SmartRouteSourceAvailability): boolean {
  return availability.status === 'deleted' || availability.reason === 'missing';
}

function formatRouteAvailabilitySummaryLabel(
  availableCount: number,
  totalCount: number,
  deletedCount: number,
  disconnectedCount: number,
): string | null {
  if (deletedCount === 0 && disconnectedCount === 0) return null;
  if (deletedCount > 0 && disconnectedCount > 0) {
    return i18n.t('providers:routes.availability.summaryMixed', {
      available: availableCount,
      total: totalCount,
      deleted: deletedCount,
      disconnected: disconnectedCount,
    });
  }
  if (deletedCount > 0) {
    return i18n.t('providers:routes.availability.summaryDeleted', {
      available: availableCount,
      total: totalCount,
      deleted: deletedCount,
    });
  }
  return i18n.t('providers:routes.availability.summaryDisconnected', {
    available: availableCount,
    total: totalCount,
    disconnected: disconnectedCount,
  });
}

export function summarizeRouteAvailability(
  sources: readonly SmartRouteSource[],
  ctx: ProviderAvailabilityContext,
): RouteAvailabilitySummary {
  const totalCount = sources.length;
  let availableCount = 0;
  let deletedCount = 0;
  let disconnectedCount = 0;
  for (const source of sources) {
    const availability = getSmartRouteSourceAvailability(source, ctx);
    if (availability.available) {
      availableCount += 1;
    } else if (isSourceDeleted(availability)) {
      deletedCount += 1;
    } else {
      disconnectedCount += 1;
    }
  }
  const offlineCount = totalCount - availableCount;
  return {
    availableCount,
    offlineCount,
    deletedCount,
    disconnectedCount,
    totalCount,
    summaryLabel: formatRouteAvailabilitySummaryLabel(availableCount, totalCount, deletedCount, disconnectedCount),
  };
}

const EXPLICIT_CLAUDE_MODEL_RE = /^(?:claude[-/]|sonnet|opus|haiku|fable|anthropic\/claude|(?:claude|imported|cc-switch):)/i;

function hasAvailableAgyCatalogModel(
  modelId: string,
  catalog?: readonly CatalogModelEntry[],
): boolean {
  if (!catalog || catalog.length === 0) return false;
  return catalog.some((entry) => entry.id === modelId && entry.engine === 'agy' && entry.available !== false);
}

function isConfiguredClaudeProviderModel(
  modelId: string,
  claudeProviders: readonly ClaudeProviderProfile[],
): boolean {
  for (const provider of claudeProviders) {
    if (provider.models?.some((m) => m.id.trim() === modelId)) return true;
    const slots = provider.modelSlots;
    if (!slots) continue;
    const slotIds = [
      slots.defaultModel,
      slots.fableModel,
      slots.opusModel,
      slots.sonnetModel,
      slots.haikuModel,
      slots.subagentModel,
    ];
    if (slotIds.some((id) => id?.trim() === modelId)) return true;
  }
  return false;
}

export function isDirectModelOwnedByClaudeProvider(
  modelId: string | null | undefined,
  catalog: readonly CatalogModelEntry[] | undefined,
  claudeProviders: readonly ClaudeProviderProfile[],
): boolean {
  const clean = modelId?.trim();
  if (!clean || extractSmartRouteId(clean)) return false;
  if (hasAvailableAgyCatalogModel(clean, catalog)) return false;
  const matches = catalog?.filter((entry) => entry.id === clean) ?? [];
  if (matches.length > 0 && matches.every((entry) => entry.engine === 'claude-code')) return true;
  if (isConfiguredClaudeProviderModel(clean, claudeProviders)) return true;
  return EXPLICIT_CLAUDE_MODEL_RE.test(clean);
}

export interface DefaultModeAvailabilityResult {
  readonly available: boolean;
  readonly engine: HarnessId;
  readonly reasonLabel: string | null;
}

function resolveSmartRouteDefaultAvailability(
  routeId: string,
  defaultHarness: HarnessId,
  smartRoutes: readonly SmartRouteRecord[],
  availabilityCtx: ProviderAvailabilityContext,
): DefaultModeAvailabilityResult {
  const route = smartRoutes.find((r) => r.id === routeId);
  const firstAvailable = route?.sources.find(
    (source) => getSmartRouteSourceAvailability(source, availabilityCtx).available,
  );
  if (firstAvailable) {
    return { available: true, engine: firstAvailable.engine, reasonLabel: null };
  }
  return {
    available: false,
    engine: route?.sources[0]?.engine ?? defaultHarness,
    reasonLabel: i18n.t('providers:common.status.unavailable'),
  };
}

export function resolveDefaultModeAvailability(params: {
  readonly defaultStartupModel?: string | null;
  readonly defaultHarness: HarnessId;
  readonly smartRoutes: readonly SmartRouteRecord[];
  readonly catalog?: readonly CatalogModelEntry[];
  readonly availabilityCtx: ProviderAvailabilityContext;
}): DefaultModeAvailabilityResult {
  const claudeOk = isClaudeHarnessAvailable(
    params.availabilityCtx.claudeProviders,
    params.availabilityCtx.activeClaudeProviderId,
  );
  const clean = params.defaultStartupModel?.trim() || '';
  const routeId = extractSmartRouteId(clean);
  if (routeId) {
    return resolveSmartRouteDefaultAvailability(routeId, params.defaultHarness, params.smartRoutes, params.availabilityCtx);
  }
  if (clean && isDirectModelOwnedByClaudeProvider(clean, params.catalog, params.availabilityCtx.claudeProviders)) {
    return claudeOk
      ? { available: true, engine: 'claude-code', reasonLabel: null }
      : { available: false, engine: 'claude-code', reasonLabel: i18n.t('providers:common.status.unavailable') };
  }
  if (clean && hasAvailableAgyCatalogModel(clean, params.catalog)) {
    return { available: true, engine: 'agy', reasonLabel: null };
  }
  if (params.defaultHarness === 'claude-code' && !claudeOk) {
    return { available: false, engine: 'claude-code', reasonLabel: i18n.t('providers:common.status.unavailable') };
  }
  return { available: true, engine: params.defaultHarness, reasonLabel: null };
}

export function resolveEffectiveDefaultEngine(params: {
  readonly defaultStartupModel?: string | null;
  readonly defaultHarness?: HarnessId;
  readonly smartRoutes: readonly SmartRouteRecord[];
  readonly catalog?: readonly CatalogModelEntry[];
  readonly availabilityCtx: ProviderAvailabilityContext;
  readonly fallbackHarness: HarnessId;
}): HarnessId {
  const resolved = resolveDefaultModeAvailability({
    defaultStartupModel: params.defaultStartupModel,
    defaultHarness: params.defaultHarness ?? params.fallbackHarness,
    smartRoutes: params.smartRoutes,
    catalog: params.catalog,
    availabilityCtx: params.availabilityCtx,
  });
  return resolved.engine;
}

export function isFallbackModelAvailable(
  modelId: string,
  catalog: readonly CatalogModelEntry[],
  smartRoutes: readonly SmartRouteRecord[],
  availabilityCtx: ProviderAvailabilityContext,
): boolean {
  const clean = modelId.trim();
  if (!clean) return false;
  const routeId = extractSmartRouteId(clean);
  if (routeId) {
    const route = smartRoutes.find((r) => r.id === routeId);
    return Boolean(route && summarizeRouteAvailability(route.sources, availabilityCtx).availableCount > 0);
  }
  const claudeOk = isClaudeHarnessAvailable(
    availabilityCtx.claudeProviders,
    availabilityCtx.activeClaudeProviderId,
  );
  return catalog.some(
    (m) =>
      m.id === clean &&
      m.enabled !== false &&
      m.available !== false &&
      (m.engine !== 'claude-code' || claudeOk),
  );
}

export function formatPassiveSummary(
  passiveModels: PassiveModelsConfig | null | undefined,
  claudeAvailable: boolean,
): string {
  const agyPart = `AGY ${passiveModels?.agy ?? 'inherit'}`;
  if (!claudeAvailable) return agyPart;
  return `${agyPart} · Claude ${passiveModels?.['claude-code'] ?? 'inherit'}`;
}

export function shouldShowClaudeCatalogTab(
  claudeAvailable: boolean,
  catalogModels: readonly CatalogModelEntry[],
): boolean {
  return claudeAvailable || catalogModels.some((m) => m.engine === 'claude-code' && m.available && m.enabled !== false);
}
