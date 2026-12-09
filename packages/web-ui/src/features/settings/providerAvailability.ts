/**
 * Purpose: Pure, DOM-free provider and harness availability helpers for Smart Routes, model catalog, and passive model surfaces.
 * Context: Determines whether Claude Code or Antigravity harnesses and Smart Route sources are active, disconnected, or missing.
 * Exports/Usage: Export isClaudeHarnessAvailable, isAgyHarnessAvailable, getSmartRouteSourceAvailability, and summary/visibility helpers.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true), ../../types/index.ts.
 */
import type {
  AgyApiProviderProfile,
  AntigravityAccountSummary,
  CatalogModelEntry,
  ClaudeProviderProfile,
  EngineRuntimeStatus,
  PassiveModelsConfig,
  SmartRouteSource,
  SmartRouteSourceTier,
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
  | '已删除'
  | '已停用'
  | '未配置密钥';

export interface SmartRouteSourceAvailability {
  readonly available: boolean;
  readonly status?: SmartRouteSourceAvailabilityStatus;
  readonly reason?: SmartRouteSourceAvailabilityReason;
}

export interface RouteAvailabilitySummary {
  readonly availableCount: number;
  readonly offlineCount: number;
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
  if (!provider) return { available: false, status: 'deleted', reason: '已删除' };
  if (!provider.enabled) return { available: false, status: 'offline', reason: '已停用' };
  if (!provider.hasApiKey) return { available: false, status: 'offline', reason: '未配置密钥' };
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

export function summarizeRouteAvailability(
  sources: readonly SmartRouteSource[],
  ctx: ProviderAvailabilityContext,
): RouteAvailabilitySummary {
  const totalCount = sources.length;
  let availableCount = 0;
  for (const source of sources) {
    if (getSmartRouteSourceAvailability(source, ctx).available) availableCount += 1;
  }
  const offlineCount = totalCount - availableCount;
  return {
    availableCount,
    offlineCount,
    totalCount,
    summaryLabel: offlineCount > 0 ? `${availableCount}/${totalCount} 可用 · ${offlineCount} 已断开` : null,
  };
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
