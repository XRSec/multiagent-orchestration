/**
 * Purpose: Pure read-only Smart Route dry-run evaluator and Antigravity account pool quota/lease inspector.
 * Context: Evaluates 'auto' and 'ordered' routes without acquiring leases, advancing RR cursors, or mutating stores.
 * Exports/Usage: Export computeAccountTightestRemainingPercent, peekBestReadyAgyAccount, createAgyPoolMetricsResolver, and evaluateSmartRouteDryRun.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), ../contracts.ts, and ./smart-route-resolver.ts.
 */
import type {
  AntigravityAccountSummary,
  SmartRouteDryRunAccountSummary,
  SmartRouteDryRunResult,
  SmartRouteDryRunSkippedSource,
  SmartRoutePriorityPreset,
  SmartRouteRecord,
  SmartRouteSource,
  SmartRouteSourceTier,
} from '../contracts.ts';
import {
  buildSmartRouteSourceKey,
  describeSmartRouteSelectionReason,
  inferDefaultSmartRouteSourceTier,
  normalizeSmartRoutePriorityPreset,
  normalizeSmartRouteSourceWeight,
  resolveSmartRouteTarget,
  type SmartRouteSourceAvailabilityCheck,
  type SmartRouteSourceMetricsResolver,
} from './smart-route-resolver.ts';
import { dt } from '../i18n/index.ts';

const TIER_RANK: Readonly<Record<SmartRouteSourceTier, number>> = {
  primary: 0,
  secondary: 1,
  fallback: 2,
};

function getTierLabel(tier: SmartRouteSourceTier): string {
  return dt(`smartRoute.tier.${tier}`);
}

function getPresetLabel(preset: SmartRoutePriorityPreset): string {
  return dt(`smartRoute.preset.${preset}`);
}

interface RankedAgyAccount {
  readonly account: AntigravityAccountSummary;
  readonly tightestRemainingPercent: number | null;
  readonly activeLeases: number;
  readonly order: number;
}

export interface EvaluateSmartRouteDryRunDeps {
  readonly isSourceAvailable?: SmartRouteSourceAvailabilityCheck;
  readonly agyAccounts?: readonly AntigravityAccountSummary[];
  readonly describeUnavailableReason?: (source: SmartRouteSource) => string;
}

export function computeAccountTightestRemainingPercent(account: AntigravityAccountSummary): number | null {
  let tightest: number | null = null;
  for (const group of account.quotaGroups) {
    for (const bucket of group.buckets) {
      if (typeof bucket.remainingPercent !== 'number' || !Number.isFinite(bucket.remainingPercent)) continue;
      tightest = tightest === null ? bucket.remainingPercent : Math.min(tightest, bucket.remainingPercent);
    }
  }
  return tightest;
}

function isAccountReadyAndEnabled(account: AntigravityAccountSummary): boolean {
  const enabledFlag = (account as { enabled?: unknown }).enabled;
  if (enabledFlag === false || account.paused) return false;
  return account.status === 'ready';
}

function rankReadyAgyAccounts(accounts: readonly AntigravityAccountSummary[]): RankedAgyAccount[] {
  const ranked: RankedAgyAccount[] = [];
  for (let index = 0; index < accounts.length; index += 1) {
    const account = accounts[index];
    if (!isAccountReadyAndEnabled(account)) continue;
    const rawOrder = (account as { order?: unknown }).order;
    const order = typeof rawOrder === 'number' && Number.isFinite(rawOrder) ? rawOrder : index;
    ranked.push({
      account,
      tightestRemainingPercent: computeAccountTightestRemainingPercent(account),
      activeLeases: Number.isFinite(account.activeLeases) ? account.activeLeases : 0,
      order,
    });
  }
  ranked.sort((a, b) => {
    const quotaDiff = (b.tightestRemainingPercent ?? 100) - (a.tightestRemainingPercent ?? 100);
    if (quotaDiff !== 0) return quotaDiff;
    if (a.activeLeases !== b.activeLeases) return a.activeLeases - b.activeLeases;
    return a.order - b.order;
  });
  return ranked;
}

export function peekBestReadyAgyAccount(
  accounts: readonly AntigravityAccountSummary[],
): SmartRouteDryRunAccountSummary | undefined {
  const best = rankReadyAgyAccounts(accounts)[0];
  if (!best) return undefined;
  return {
    id: best.account.id,
    label: best.account.label,
    email: best.account.email,
    remainingPercent: best.tightestRemainingPercent,
  };
}

export function createAgyPoolMetricsResolver(
  accounts: readonly AntigravityAccountSummary[],
): SmartRouteSourceMetricsResolver {
  const best = rankReadyAgyAccounts(accounts)[0];
  return (source) => {
    if (source.engine === 'agy' && !source.providerId) {
      if (best) {
        return { remainingPercent: best.tightestRemainingPercent, activeLeases: best.activeLeases };
      }
      return accounts.length > 0 ? { remainingPercent: 0, activeLeases: 0 } : { remainingPercent: null, activeLeases: 0 };
    }
    return { remainingPercent: null, activeLeases: 0 };
  };
}

function defaultUnavailableReason(source: SmartRouteSource): string {
  if (source.engine === 'agy' && !source.providerId) {
    return dt('smartRoute.unavailable.agyPoolEmpty');
  }
  if (source.providerId) {
    return dt('smartRoute.unavailable.providerInactive', { name: source.providerName ?? source.providerId });
  }
  return dt('smartRoute.unavailable.generic');
}

function describeSkippedReason(
  source: SmartRouteSource,
  tier: SmartRouteSourceTier,
  strategy: SmartRouteRecord['strategy'],
  selectedTier: SmartRouteSourceTier | undefined,
  deps: EvaluateSmartRouteDryRunDeps,
): string {
  if (deps.isSourceAvailable && !deps.isSourceAvailable(source)) {
    return deps.describeUnavailableReason?.(source) ?? defaultUnavailableReason(source);
  }
  if (strategy === 'ordered') {
    return dt('smartRoute.dryRun.skippedOrdered');
  }
  if (selectedTier && TIER_RANK[tier] > TIER_RANK[selectedTier]) {
    return dt('smartRoute.dryRun.skippedLowerTier', {
      selectedTier: getTierLabel(selectedTier),
      currentTier: getTierLabel(tier),
    });
  }
  return dt('smartRoute.dryRun.skippedSameTier');
}

function buildSkippedSources(
  route: SmartRouteRecord,
  selectedIndex: number | null,
  selectedTier: SmartRouteSourceTier | undefined,
  deps: EvaluateSmartRouteDryRunDeps,
): SmartRouteDryRunSkippedSource[] {
  const skipped: SmartRouteDryRunSkippedSource[] = [];
  for (let i = 0; i < route.sources.length; i += 1) {
    if (selectedIndex === i) continue;
    const source = route.sources[i];
    const tier = inferDefaultSmartRouteSourceTier(source);
    skipped.push({
      sourceKey: buildSmartRouteSourceKey(source),
      engine: source.engine,
      modelId: source.modelId,
      ...(source.providerId !== undefined ? { providerId: source.providerId } : {}),
      ...(source.providerName !== undefined ? { providerName: source.providerName } : {}),
      tier,
      reason: describeSkippedReason(source, tier, route.strategy, selectedTier, deps),
    });
  }
  return skipped;
}

function buildDryRunExplanation(
  route: SmartRouteRecord,
  priorityPreset: SmartRoutePriorityPreset,
  selectedSource: SmartRouteSource | null,
  selectedTier: SmartRouteSourceTier | undefined,
  selectedAccount: SmartRouteDryRunAccountSummary | undefined,
  skippedCount: number,
): string {
  if (!selectedSource) {
    return route.sources.length === 0
      ? dt('smartRoute.dryRun.explainEmpty')
      : dt('smartRoute.dryRun.explainAllUnavailable', { count: route.sources.length });
  }
  const strategyLabel =
    route.strategy === 'auto'
      ? dt('smartRoute.dryRun.strategyAuto', { preset: getPresetLabel(priorityPreset) })
      : dt('smartRoute.dryRun.strategyOrdered');
  const tierLabel = selectedTier ? dt('smartRoute.dryRun.tierWithId', { label: getTierLabel(selectedTier), tier: selectedTier }) : '';
  const sourceLabel = selectedSource.label ?? selectedSource.modelId;
  const weightText = dt('smartRoute.dryRun.weightPart', { weight: normalizeSmartRouteSourceWeight(selectedSource.weight) });
  const quotaText =
    selectedAccount?.remainingPercent !== null && selectedAccount?.remainingPercent !== undefined
      ? dt('smartRoute.dryRun.quotaPart', { percent: selectedAccount.remainingPercent })
      : '';
  const accountSuffix = selectedAccount
    ? dt('smartRoute.dryRun.accountSuffix', { label: selectedAccount.label, quotaText })
    : '';
  return dt('smartRoute.dryRun.explainSelected', {
    strategyLabel,
    tierLabel,
    sourceLabel,
    engine: selectedSource.engine,
    modelId: selectedSource.modelId,
    weightText,
    accountSuffix,
    skippedCount,
  });
}

function resolveSelectedAccount(
  selectedSource: SmartRouteSource | null,
  agyAccounts: readonly AntigravityAccountSummary[],
): SmartRouteDryRunAccountSummary | undefined {
  if (!selectedSource || selectedSource.engine !== 'agy' || selectedSource.providerId) {
    return undefined;
  }
  return peekBestReadyAgyAccount(agyAccounts);
}

function resolveDryRunSelection(
  route: SmartRouteRecord,
  sourceIndex: number | null,
  agyAccounts: readonly AntigravityAccountSummary[],
): {
  readonly selectedSource: SmartRouteSource | null;
  readonly selectedTier: SmartRouteSourceTier | undefined;
  readonly selectedAccount: SmartRouteDryRunAccountSummary | undefined;
} {
  const selectedSource = sourceIndex === null ? null : (route.sources[sourceIndex] ?? null);
  const selectedTier = selectedSource ? inferDefaultSmartRouteSourceTier(selectedSource) : undefined;
  const selectedAccount = resolveSelectedAccount(selectedSource, agyAccounts);
  return { selectedSource, selectedTier, selectedAccount };
}

export function evaluateSmartRouteDryRun(
  route: SmartRouteRecord,
  deps: EvaluateSmartRouteDryRunDeps = {},
): SmartRouteDryRunResult {
  const agyAccounts = deps.agyAccounts ?? [];
  const metricsResolver = createAgyPoolMetricsResolver(agyAccounts);
  const priorityPreset = normalizeSmartRoutePriorityPreset(route.priorityPreset);
  const target = resolveSmartRouteTarget(
    `route:${route.id}`,
    [route],
    undefined,
    deps.isSourceAvailable,
    metricsResolver,
  );
  const selectedIndex = target ? target.sourceIndex : null;
  const { selectedSource, selectedTier, selectedAccount } = resolveDryRunSelection(route, selectedIndex, agyAccounts);
  const skippedSources = buildSkippedSources(route, selectedIndex, selectedTier, deps);
  const selectionReason =
    selectedSource && target
      ? (target.selectionReason ?? describeSmartRouteSelectionReason(route, target, metricsResolver(selectedSource)))
      : route.sources.length === 0
        ? dt('smartRoute.dryRun.reasonEmpty')
        : dt('smartRoute.dryRun.reasonAllUnavailable');
  const explanation = buildDryRunExplanation(
    route,
    priorityPreset,
    selectedSource,
    selectedTier,
    selectedAccount,
    skippedSources.length,
  );
  return {
    routeId: route.id,
    strategy: route.strategy,
    ...(route.strategy === 'auto' || route.priorityPreset !== undefined ? { priorityPreset } : {}),
    selectedSource,
    ...(selectedTier ? { selectedTier } : {}),
    ...(selectedAccount ? { selectedAccount } : {}),
    skippedSources,
    selectionReason,
    explanation,
  };
}
