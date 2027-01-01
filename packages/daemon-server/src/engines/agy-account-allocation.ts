/**
 * Purpose: Pure model-bucket inference, plan-aware weight resolution, and deficit-based AGY account selection.
 * Context: Powers AgyAccountPool `'model-weighted'` strategy and sticky-session rebind checks without I/O side effects.
 * Exports/Usage: Export inferAgyModelBucket, inferAgyAccountPlan, getRecommendedModelWeightsForPlan, resolveQuotaWeightFactor, resolveEffectiveAccountModelWeight, resolveQuotaAwareAccountModelWeight, computeAllocationShares, resolveQuotaRemainingForBucket, resolveQuotaRemainingForPool, filterNonExhaustedAccountsForModel, filterCompatibleAccountsForModel, selectModelWeightedAccount, selectAgyCatalogProbeAccounts, isPreferredAccountAllowedForModel.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly) and ../contracts-agy-accounts.ts.
 */
import {
  getRecommendedModelWeightsForPlan,
  inferAgyAccountPlan,
  type AgyAccountMetadataRecord,
  type AgyAccountPlan,
  type AgyAccountStatus,
  type AgyModelBucket,
  type AgyModelWeights,
} from '../contracts-agy-accounts.ts';

export { getRecommendedModelWeightsForPlan, inferAgyAccountPlan };

export interface SyncedAgyPlanResult {
  readonly subscriptionTier: string | null;
  readonly plan: AgyAccountPlan;
  readonly modelWeights?: AgyModelWeights;
  readonly planChanged: boolean;
}

function isCompatibleManualPlan(existingPlan: AgyAccountPlan, inferredPlan: AgyAccountPlan): boolean {
  if (existingPlan === inferredPlan) return true;
  if (existingPlan === 'custom') return inferredPlan !== 'free' && inferredPlan !== 'pro-trial';
  return inferredPlan === 'pro' && (existingPlan === 'pixel-pro' || existingPlan === 'student-pro');
}

export function resolveSyncedAgyPlanAndWeights(
  existing: Pick<AgyAccountMetadataRecord, 'subscriptionTier' | 'plan' | 'modelWeights'> | null | undefined,
  incomingSubscriptionTier: string | null | undefined,
): SyncedAgyPlanResult {
  const trimmed = typeof incomingSubscriptionTier === 'string' && incomingSubscriptionTier.trim()
    ? incomingSubscriptionTier.trim()
    : null;
  if (!trimmed) {
    const subscriptionTier = existing?.subscriptionTier ?? null;
    const plan = existing?.plan ?? inferAgyAccountPlan(subscriptionTier);
    return {
      subscriptionTier,
      plan,
      ...(existing?.modelWeights ? { modelWeights: existing.modelWeights } : {}),
      planChanged: false,
    };
  }
  const inferred = inferAgyAccountPlan(trimmed);
  const prevInferred = existing?.subscriptionTier ? inferAgyAccountPlan(existing.subscriptionTier) : null;
  const tierChanged = prevInferred !== null && prevInferred !== inferred;
  if (existing?.plan && !tierChanged && isCompatibleManualPlan(existing.plan, inferred)) {
    return {
      subscriptionTier: trimmed,
      plan: existing.plan,
      ...(existing.modelWeights ? { modelWeights: existing.modelWeights } : {}),
      planChanged: false,
    };
  }
  const planChanged = Boolean(existing?.plan && existing.plan !== inferred);
  return {
    subscriptionTier: trimmed,
    plan: inferred,
    ...(existing ? { modelWeights: getRecommendedModelWeightsForPlan(inferred) } : {}),
    planChanged,
  };
}

export function inferAgyModelBucket(modelId?: string | null): AgyModelBucket | null {
  if (!modelId || typeof modelId !== 'string') return null;
  const trimmed = modelId.trim().toLowerCase();
  if (!trimmed) return null;
  if (/neon/i.test(trimmed)) return 'neon';
  if (/carbon|argon/i.test(trimmed) || trimmed === 'gemini-pro-orchestrator') return 'carbon';
  if (/helium/i.test(trimmed)) return 'helium';
  if (/claude/i.test(trimmed)) return 'claude';
  if (/hydrogen|flash/i.test(trimmed)) return 'hydrogen';
  return null;
}

export function resolveQuotaWeightFactor(remainingPercent: number): number {
  if (!Number.isFinite(remainingPercent)) return 1;
  if (remainingPercent <= 0) return 0;
  if (remainingPercent <= 5) return 0.1;
  if (remainingPercent <= 15) return 0.4;
  return 1;
}

export function resolveEffectiveAccountModelWeight(
  account: Pick<AgyAccountMetadataRecord, 'plan' | 'subscriptionTier' | 'weight' | 'modelWeights'>,
  bucket: AgyModelBucket | null,
): number {
  let baseWeight: number;
  if (bucket === null) {
    baseWeight = 100;
  } else {
    const override = account.modelWeights?.[bucket];
    if (typeof override === 'number' && Number.isFinite(override)) {
      baseWeight = Math.max(0, Math.min(100, Math.round(override)));
    } else {
      const plan = account.plan ?? inferAgyAccountPlan(account.subscriptionTier);
      baseWeight = getRecommendedModelWeightsForPlan(plan)[bucket];
    }
  }
  if (baseWeight <= 0) return 0;
  const accountWeight = Number.isFinite(account.weight) ? Math.max(1, account.weight) : 1;
  return baseWeight * accountWeight;
}

export function resolveQuotaAwareAccountModelWeight(
  account: Pick<AgyAccountMetadataRecord, 'plan' | 'subscriptionTier' | 'weight' | 'modelWeights' | 'quotaGroups'>,
  bucket: AgyModelBucket | null,
  modelId?: string | null,
): number {
  const effective = resolveEffectiveAccountModelWeight(account, bucket);
  if (effective <= 0) return 0;
  const remaining = modelId ? resolveQuotaRemainingForModel(account, modelId) : resolveQuotaRemainingForBucket(account, bucket);
  return effective * resolveQuotaWeightFactor(remaining);
}

type AllocationAccount = AgyAccountMetadataRecord & { readonly status?: AgyAccountStatus };

function isAccountReadyForAllocation(account: AllocationAccount, nowMs: number): boolean {
  if (account.status !== undefined) return account.status === 'ready';
  if (account.loggedOut === true || account.paused || account.verificationRequired) return false;
  if (account.cooldownUntil) {
    const ts = Date.parse(account.cooldownUntil);
    if (Number.isFinite(ts) && ts > nowMs) return false;
  }
  return true;
}

export function computeAllocationShares(
  accounts: readonly AllocationAccount[],
  bucket: AgyModelBucket | null,
  nowMs = Date.now(),
): ReadonlyMap<string, number> {
  const weights = accounts.map((acc) => ({
    id: acc.id,
    weight: isAccountReadyForAllocation(acc, nowMs) ? resolveQuotaAwareAccountModelWeight(acc, bucket) : 0,
  }));
  const total = weights.reduce((sum, item) => sum + item.weight, 0);
  const shares = new Map<string, number>();
  for (const item of weights) {
    shares.set(item.id, total > 0 ? item.weight / total : 0);
  }
  return shares;
}

const THIRD_PARTY_GROUP_RE = /claude|gpt|(?:^|[^a-z0-9])o[134](?:-|$)|\b3p\b|anthropic|openai/i;
const GEMINI_GROUP_RE = /gemini|gemma|^tab_|neon|carbon|argon|helium|hydrogen|flash/i;

export function inferAgyQuotaPoolForModel(modelId?: string | null): 'gemini' | '3p' | null {
  const bucket = inferAgyModelBucket(modelId);
  if (bucket === 'claude') return '3p';
  if (bucket !== null) return 'gemini';
  const trimmed = typeof modelId === 'string' ? modelId.trim() : '';
  if (!trimmed) return null;
  if (THIRD_PARTY_GROUP_RE.test(trimmed)) return '3p';
  if (GEMINI_GROUP_RE.test(trimmed)) return 'gemini';
  return null;
}

function isThirdPartyGroup(group: AgyAccountMetadataRecord['quotaGroups'][number]): boolean {
  if (group.pool === 'gemini') return false;
  return group.pool === '3p' || THIRD_PARTY_GROUP_RE.test(group.groupName);
}

function isGeminiGroup(group: AgyAccountMetadataRecord['quotaGroups'][number]): boolean {
  if (group.pool === '3p') return false;
  return group.pool === 'gemini' || GEMINI_GROUP_RE.test(group.groupName);
}

function selectQuotaTargetGroupsForPool(
  groups: AgyAccountMetadataRecord['quotaGroups'],
  targetPool: 'gemini' | '3p' | null,
): AgyAccountMetadataRecord['quotaGroups'] {
  if (targetPool === null) return groups;
  if (targetPool === '3p') {
    const matched = groups.filter(isThirdPartyGroup);
    return matched.length > 0 ? matched : groups.filter((g) => !isGeminiGroup(g));
  }
  const matched = groups.filter(isGeminiGroup);
  return matched.length > 0 ? matched : groups.filter((g) => !isThirdPartyGroup(g));
}

function extractFinitePercents(groups: AgyAccountMetadataRecord['quotaGroups']): number[] {
  const percents: number[] = [];
  for (const group of groups) {
    for (const b of group.buckets) {
      if (typeof b.remainingPercent === 'number' && Number.isFinite(b.remainingPercent)) {
        percents.push(b.remainingPercent);
      }
    }
  }
  return percents;
}

export function resolveQuotaRemainingForPool(
  account: Pick<AgyAccountMetadataRecord, 'quotaGroups'>,
  targetPool: 'gemini' | '3p' | null,
): number {
  const groups = account.quotaGroups;
  if (!groups || groups.length === 0) return 100;
  const targetGroups = selectQuotaTargetGroupsForPool(groups, targetPool);
  const percents = extractFinitePercents(targetGroups);
  return percents.length > 0 ? Math.min(...percents) : 100;
}

export function resolveQuotaRemainingForBucket(
  account: Pick<AgyAccountMetadataRecord, 'quotaGroups'>,
  bucket: AgyModelBucket | null,
): number {
  const targetPool = bucket === null ? null : bucket === 'claude' ? '3p' : 'gemini';
  return resolveQuotaRemainingForPool(account, targetPool);
}

export function resolveQuotaRemainingForModel(
  account: Pick<AgyAccountMetadataRecord, 'quotaGroups'>,
  modelId?: string | null,
): number {
  return resolveQuotaRemainingForPool(account, inferAgyQuotaPoolForModel(modelId));
}

export function isAgyPoolExhaustedForModel(
  account: Pick<AgyAccountMetadataRecord, 'quotaGroups'>,
  modelId?: string | null,
): boolean {
  return resolveQuotaRemainingForModel(account, modelId) <= 0;
}

export function filterNonExhaustedAccountsForModel(
  eligible: readonly AgyAccountMetadataRecord[],
  modelId?: string | null,
): readonly AgyAccountMetadataRecord[] {
  if (eligible.length === 0) return [];
  const nonExhausted = eligible.filter((a) => !isAgyPoolExhaustedForModel(a, modelId));
  return nonExhausted.length > 0 ? nonExhausted : eligible;
}

export function filterCompatibleAccountsForModel(
  eligible: readonly AgyAccountMetadataRecord[],
  modelId?: string | null,
): readonly AgyAccountMetadataRecord[] {
  if (eligible.length === 0) return [];
  const quotaPool = filterNonExhaustedAccountsForModel(eligible, modelId);
  const bucket = inferAgyModelBucket(modelId);
  if (bucket === null) return quotaPool;
  const positive = quotaPool.filter((a) => resolveEffectiveAccountModelWeight(a, bucket) > 0);
  return positive.length > 0 ? positive : quotaPool;
}

export function isPreferredAccountAllowedForModel(
  preferred: AgyAccountMetadataRecord,
  eligible: readonly AgyAccountMetadataRecord[],
  modelId?: string | null,
): boolean {
  if (!eligible.some((a) => a.id === preferred.id)) return false;
  return filterCompatibleAccountsForModel(eligible, modelId).some((a) => a.id === preferred.id);
}

export interface SelectModelWeightedInput {
  readonly eligible: readonly AgyAccountMetadataRecord[];
  readonly modelId?: string | null;
  readonly activeLeasesByAccount: ReadonlyMap<string, number>;
  readonly assignedCountsByAccount: ReadonlyMap<string, number>;
  readonly defaultAccountId: string | null;
}

interface ScoredCandidate {
  readonly account: AgyAccountMetadataRecord;
  readonly index: number;
  readonly underLimit: boolean;
  readonly deficit: number;
  readonly quotaRemaining: number;
  readonly isDefault: boolean;
}

function compareCandidates(a: ScoredCandidate, b: ScoredCandidate): number {
  if (a.underLimit !== b.underLimit) return a.underLimit ? -1 : 1;
  if (Math.abs(a.deficit - b.deficit) > 1e-6) return b.deficit - a.deficit;
  if (a.quotaRemaining !== b.quotaRemaining) return b.quotaRemaining - a.quotaRemaining;
  if (a.isDefault !== b.isDefault) return a.isDefault ? -1 : 1;
  return a.index - b.index;
}

export function selectModelWeightedAccount(input: SelectModelWeightedInput): AgyAccountMetadataRecord | null {
  if (input.eligible.length === 0) return null;
  const bucket = inferAgyModelBucket(input.modelId);
  const candidates = filterCompatibleAccountsForModel(input.eligible, input.modelId);
  const rawWeights = candidates.map((a) => resolveQuotaAwareAccountModelWeight(a, bucket, input.modelId));
  const totalWeight = rawWeights.reduce((sum, w) => sum + w, 0);
  const loads = candidates.map(
    (a) => (input.assignedCountsByAccount.get(a.id) ?? 0) + (input.activeLeasesByAccount.get(a.id) ?? 0),
  );
  const totalLoad = loads.reduce((sum, l) => sum + l, 0);

  const scored: ScoredCandidate[] = candidates.map((account, index) => {
    const activeLeases = input.activeLeasesByAccount.get(account.id) ?? 0;
    const underLimit =
      account.concurrencyLimit === null || account.concurrencyLimit <= 0 || activeLeases < account.concurrencyLimit;
    const targetShare = totalWeight > 0 ? rawWeights[index] / totalWeight : 1 / candidates.length;
    const actualShare = totalLoad > 0 ? loads[index] / totalLoad : 0;
    return {
      account,
      index,
      underLimit,
      deficit: targetShare - actualShare,
      quotaRemaining: resolveQuotaRemainingForModel(account, input.modelId),
      isDefault: account.id === input.defaultAccountId,
    };
  });
  scored.sort(compareCandidates);
  return scored[0]?.account ?? null;
}

const CATALOG_PLAN_PRIORITY: Readonly<Record<AgyAccountPlan, number>> = {
  ultra: 5,
  pro: 4,
  'pixel-pro': 3,
  'student-pro': 3,
  custom: 3,
  'pro-trial': 2,
  free: 1,
};

interface CatalogProbeCandidate {
  readonly account: AgyAccountMetadataRecord;
  readonly plan: AgyAccountPlan;
  readonly planRank: number;
  readonly geminiHealthy: boolean;
  readonly geminiRemaining: number;
  readonly threePRemaining: number;
  readonly isDefault: boolean;
  readonly index: number;
}

function compareCatalogProbeCandidates(a: CatalogProbeCandidate, b: CatalogProbeCandidate): number {
  if (a.geminiHealthy !== b.geminiHealthy) return a.geminiHealthy ? -1 : 1;
  if (a.planRank !== b.planRank) return b.planRank - a.planRank;
  if (a.geminiRemaining !== b.geminiRemaining) return b.geminiRemaining - a.geminiRemaining;
  if (a.threePRemaining !== b.threePRemaining) return b.threePRemaining - a.threePRemaining;
  if (a.isDefault !== b.isDefault) return a.isDefault ? -1 : 1;
  return a.index - b.index;
}

/** Picks one best Gemini-healthy representative per distinct plan tier, prioritizing `ultra` regardless of `3p` 0% quota. */
export function selectAgyCatalogProbeAccounts(
  accounts: readonly AllocationAccount[],
  defaultAccountId: string | null = null,
  nowMs = Date.now(),
): AgyAccountMetadataRecord[] {
  const ready = accounts.filter((a) => isAccountReadyForAllocation(a, nowMs));
  const pool = ready.length > 0 ? ready : accounts.filter((a) => a.loggedOut !== true);
  if (pool.length === 0) return [];
  const scored: CatalogProbeCandidate[] = pool.map((account, index) => {
    const plan = account.plan ?? inferAgyAccountPlan(account.subscriptionTier);
    const geminiRemaining = resolveQuotaRemainingForPool(account, 'gemini');
    return {
      account,
      plan,
      planRank: CATALOG_PLAN_PRIORITY[plan] ?? 1,
      geminiHealthy: geminiRemaining > 0,
      geminiRemaining,
      threePRemaining: resolveQuotaRemainingForPool(account, '3p'),
      isDefault: account.id === defaultAccountId,
      index,
    };
  });
  scored.sort(compareCatalogProbeCandidates);
  const picked: AgyAccountMetadataRecord[] = [];
  const seenPlans = new Set<AgyAccountPlan>();
  for (const item of scored) {
    if (picked.length > 0 && !item.geminiHealthy) break;
    if (seenPlans.has(item.plan)) continue;
    seenPlans.add(item.plan);
    picked.push(item.account);
  }
  return picked.length > 0 ? picked : [scored[0].account];
}
