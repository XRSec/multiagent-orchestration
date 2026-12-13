/**
 * Purpose: Pure model-bucket inference, plan-aware weight resolution, and deficit-based AGY account selection.
 * Context: Powers AgyAccountPool `'model-weighted'` strategy and sticky-session rebind checks without I/O side effects.
 * Exports/Usage: Export inferAgyModelBucket, inferAgyAccountPlan, getRecommendedModelWeightsForPlan, resolveEffectiveAccountModelWeight, computeAllocationShares, resolveQuotaRemainingForBucket, selectModelWeightedAccount, isPreferredAccountAllowedForModel.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly) and ../contracts-agy-accounts.ts.
 */
import {
  getRecommendedModelWeightsForPlan,
  inferAgyAccountPlan,
  type AgyAccountMetadataRecord,
  type AgyModelBucket,
} from '../contracts-agy-accounts.ts';

export { getRecommendedModelWeightsForPlan, inferAgyAccountPlan };

export function inferAgyModelBucket(modelId?: string | null): AgyModelBucket | null {
  if (!modelId || typeof modelId !== 'string') return null;
  const trimmed = modelId.trim().toLowerCase();
  if (!trimmed) return null;
  if (/neon/i.test(trimmed)) return 'neon';
  if (/carbon|argon/i.test(trimmed) || trimmed === 'gemini-pro-orchestrator') return 'carbon';
  if (/claude/i.test(trimmed)) return 'claude';
  if (/hydrogen|flash/i.test(trimmed)) return 'hydrogen';
  return null;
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

export function computeAllocationShares(
  accounts: readonly AgyAccountMetadataRecord[],
  bucket: AgyModelBucket | null,
): ReadonlyMap<string, number> {
  const weights = accounts.map((acc) => ({
    id: acc.id,
    weight: resolveEffectiveAccountModelWeight(acc, bucket),
  }));
  const total = weights.reduce((sum, item) => sum + item.weight, 0);
  const shares = new Map<string, number>();
  for (const item of weights) {
    shares.set(item.id, total > 0 ? item.weight / total : 0);
  }
  return shares;
}

function selectQuotaTargetGroups(
  groups: AgyAccountMetadataRecord['quotaGroups'],
  bucket: AgyModelBucket | null,
): AgyAccountMetadataRecord['quotaGroups'] {
  if (bucket === null) return groups;
  const targetPool = bucket === 'claude' ? '3p' : 'gemini';
  const pattern = bucket === 'claude' ? /claude|gpt|3p|anthropic|openai/i : /gemini/i;
  const matched = groups.filter((g) => g.pool === targetPool || pattern.test(g.groupName));
  return matched.length > 0 ? matched : groups;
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

export function resolveQuotaRemainingForBucket(
  account: Pick<AgyAccountMetadataRecord, 'quotaGroups'>,
  bucket: AgyModelBucket | null,
): number {
  const groups = account.quotaGroups;
  if (!groups || groups.length === 0) return 100;
  const targetGroups = selectQuotaTargetGroups(groups, bucket);
  const percents = extractFinitePercents(targetGroups);
  return percents.length > 0 ? Math.min(...percents) : 100;
}

export function filterCompatibleAccountsForModel(
  eligible: readonly AgyAccountMetadataRecord[],
  modelId?: string | null,
): readonly AgyAccountMetadataRecord[] {
  if (eligible.length === 0) return [];
  const bucket = inferAgyModelBucket(modelId);
  if (bucket === null) return eligible;
  const positive = eligible.filter((a) => resolveEffectiveAccountModelWeight(a, bucket) > 0);
  return positive.length > 0 ? positive : eligible;
}

export function isPreferredAccountAllowedForModel(
  preferred: AgyAccountMetadataRecord,
  eligible: readonly AgyAccountMetadataRecord[],
  modelId?: string | null,
): boolean {
  if (!eligible.some((a) => a.id === preferred.id)) return false;
  const bucket = inferAgyModelBucket(modelId);
  if (bucket === null) return true;
  if (resolveEffectiveAccountModelWeight(preferred, bucket) > 0) return true;
  return !eligible.some((a) => a.id !== preferred.id && resolveEffectiveAccountModelWeight(a, bucket) > 0);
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
  const rawWeights = candidates.map((a) => resolveEffectiveAccountModelWeight(a, bucket));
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
      quotaRemaining: resolveQuotaRemainingForBucket(account, bucket),
      isDefault: account.id === input.defaultAccountId,
    };
  });
  scored.sort(compareCandidates);
  return scored[0]?.account ?? null;
}
