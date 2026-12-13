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

const TIER_RANK: Readonly<Record<SmartRouteSourceTier, number>> = {
  primary: 0,
  secondary: 1,
  fallback: 2,
};

const TIER_LABEL_ZH: Readonly<Record<SmartRouteSourceTier, string>> = {
  primary: '主线',
  secondary: '次选',
  fallback: '兜底',
};

const PRIORITY_PRESET_LABEL_ZH: Readonly<Record<SmartRoutePriorityPreset, string>> = {
  speed: '极速优先',
  balanced: '均衡默认',
  quality: '质量优先',
};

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
    return 'Antigravity 账号池无就绪账号或未登录';
  }
  if (source.providerId) {
    return `供应商「${source.providerName ?? source.providerId}」当前未激活或不可用`;
  }
  return '该来源当前不可用';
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
    return '按顺序优先策略，顺位靠前来源已命中，保留作顺延备用';
  }
  if (selectedTier && TIER_RANK[tier] > TIER_RANK[selectedTier]) {
    return `层级优先级低于已选${TIER_LABEL_ZH[selectedTier]}来源（当前为${TIER_LABEL_ZH[tier]}），保留作降级备用`;
  }
  return '同层级综合优先级预设、权重、剩余配额或并发租约评分低于已选来源，保留作降级备用';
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
      ? '该路由未配置任何模型来源，无法选中目标。'
      : `全部 ${route.sources.length} 个配置来源当前均不可用，未能选中目标。`;
  }
  const strategyLabel =
    route.strategy === 'auto'
      ? `智能自动路由（${PRIORITY_PRESET_LABEL_ZH[priorityPreset]}）`
      : '按顺序路由';
  const tierLabel = selectedTier ? `${TIER_LABEL_ZH[selectedTier]}（${selectedTier}）` : '';
  const sourceLabel = selectedSource.label ?? selectedSource.modelId;
  const weightText = `，权重 ${normalizeSmartRouteSourceWeight(selectedSource.weight)}`;
  const quotaText =
    selectedAccount?.remainingPercent !== null && selectedAccount?.remainingPercent !== undefined
      ? `（剩余配额 ${selectedAccount.remainingPercent}%）`
      : '';
  const accountSuffix = selectedAccount ? `，池内优选账号「${selectedAccount.label}」${quotaText}` : '';
  return `${strategyLabel}选中${tierLabel}来源「${sourceLabel}」（${selectedSource.engine}/${selectedSource.modelId}${weightText}）${accountSuffix}；已跳过 ${skippedCount} 个备选来源。`;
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
        ? '路由未配置可用来源'
        : '全部来源当前不可用，无可选目标';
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
