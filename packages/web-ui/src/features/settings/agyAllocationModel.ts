/**
 * Purpose: Pure DOM-free allocation model for Antigravity multi-account plan inference, model-bucket presets, normalized shares, and draft state diffs.
 * Context: Shared between AgyModelAllocationMatrix.tsx, AgyAccountCard.tsx, and node:test unit suites.
 * Exports/Usage: Export plan metadata, bucket columns, preset helpers, draft mutators, largest-remainder share normalization, and payload serialization.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true), ../../types/index.ts.
 */
import { i18n } from '../../i18n/index.ts';
import type { BadgeTone } from '../../components/ui/Badge.tsx';
import {
  AGY_ACCOUNT_PLANS,
  AGY_MODEL_BUCKETS,
  type AgyAccountPlan,
  type AgyAccountStatus,
  type AgyModelBucket,
  type AgyPoolStrategy,
  type AntigravityAccountSummary,
  type EngineQuotaGroup,
  type UpdateAgyAllocationsInput,
} from '../../types/index.ts';

export const AGY_PLAN_META: Readonly<Record<AgyAccountPlan, { readonly label: string; readonly tone: BadgeTone }>> = {
  ultra: { get label() { return i18n.t('providers:agy.plans.ultra'); }, tone: 'accent' },
  pro: { get label() { return i18n.t('providers:agy.plans.pro'); }, tone: 'info' },
  'pro-trial': { get label() { return i18n.t('providers:agy.plans.proTrial'); }, tone: 'warn' },
  'pixel-pro': { get label() { return i18n.t('providers:agy.plans.pixelPro'); }, tone: 'thinking' },
  'student-pro': { get label() { return i18n.t('providers:agy.plans.studentPro'); }, tone: 'ok' },
  free: { get label() { return i18n.t('providers:agy.plans.free'); }, tone: 'neutral' },
  custom: { get label() { return i18n.t('providers:agy.plans.custom'); }, tone: 'outline' },
};

export function orderModelBucketColumns<T extends { readonly id: AgyModelBucket }>(
  columns: readonly T[],
): readonly T[] {
  const nonClaude = columns.filter((col) => col.id !== 'claude');
  const claude = columns.filter((col) => col.id === 'claude');
  return [...nonClaude, ...claude];
}

export const AGY_MODEL_BUCKET_COLUMNS: ReadonlyArray<{
  readonly id: AgyModelBucket;
  readonly label: string;
  readonly hint: string;
}> = orderModelBucketColumns([
  { id: 'neon', label: 'Neon', get hint() { return i18n.t('providers:agy.buckets.neonHint'); } },
  { id: 'carbon', label: 'Carbon', get hint() { return i18n.t('providers:agy.buckets.carbonHint'); } },
  { id: 'helium', label: 'Helium', get hint() { return i18n.t('providers:agy.buckets.heliumHint'); } },
  { id: 'claude', label: 'Claude', get hint() { return i18n.t('providers:agy.buckets.claudeHint'); } },
  { id: 'hydrogen', label: 'Hydrogen', get hint() { return i18n.t('providers:agy.buckets.hydrogenHint'); } },
]);

export const RECOMMENDED_MODEL_WEIGHTS: Readonly<Record<AgyAccountPlan, Readonly<Record<AgyModelBucket, number>>>> = {
  ultra: { neon: 100, carbon: 100, helium: 60, claude: 100, hydrogen: 20 },
  pro: { neon: 15, carbon: 10, helium: 80, claude: 15, hydrogen: 100 },
  'pro-trial': { neon: 0, carbon: 0, helium: 50, claude: 0, hydrogen: 100 },
  'pixel-pro': { neon: 0, carbon: 0, helium: 60, claude: 10, hydrogen: 100 },
  'student-pro': { neon: 0, carbon: 0, helium: 60, claude: 10, hydrogen: 100 },
  free: { neon: 0, carbon: 0, helium: 50, claude: 0, hydrogen: 100 },
  custom: { neon: 50, carbon: 50, helium: 50, claude: 50, hydrogen: 50 },
};

const TIER_PLAN_MATCHERS: ReadonlyArray<readonly [RegExp, AgyAccountPlan]> = [
  [/ultra/i, 'ultra'],
  [/pixel/i, 'pixel-pro'],
  [/student|edu/i, 'student-pro'],
  [/pro.*trial|trial.*pro|\btrial\b/i, 'pro-trial'],
  [/pro|plus/i, 'pro'],
  [/free|basic|starter/i, 'free'],
];

const PLAN_SET = new Set<string>(AGY_ACCOUNT_PLANS);
const THIRD_PARTY_GROUP_RE = /claude|gpt|(?:^|[^a-z0-9])o[134](?:-|$)|\b3p\b|anthropic|openai/i;
const GEMINI_GROUP_RE = /gemini|gemma|^tab_|neon|carbon|argon|helium|hydrogen|flash/i;

export type AgyQuotaPoolKind = 'gemini' | '3p';
export type AgyQuotaPoolRemaining = Readonly<Record<AgyQuotaPoolKind, number>>;
export type DraftBucketQuotaStateKind = 'inactive-status' | 'exhausted' | 'critical-low' | 'warn-low' | 'healthy';

export interface DraftBucketQuotaState {
  readonly kind: DraftBucketQuotaStateKind;
  readonly pool: AgyQuotaPoolKind;
  readonly remainingPercent: number;
  readonly weightFactor: number;
  readonly eligible: boolean;
}

export interface AgyAllocationDraftRow {
  readonly id: string;
  readonly label: string;
  readonly email: string | null;
  readonly status: AgyAccountStatus;
  readonly plan: AgyAccountPlan;
  readonly weight: number;
  readonly modelWeights: Record<AgyModelBucket, number>;
  readonly quotaRemainingByPool?: AgyQuotaPoolRemaining;
}

function isThirdPartyGroup(group: Pick<EngineQuotaGroup, 'groupName' | 'pool'>): boolean {
  return group.pool === '3p' || THIRD_PARTY_GROUP_RE.test(group.groupName);
}

function isGeminiGroup(group: Pick<EngineQuotaGroup, 'groupName' | 'pool'>): boolean {
  return group.pool === 'gemini' || GEMINI_GROUP_RE.test(group.groupName);
}

function selectQuotaTargetGroups(groups: readonly EngineQuotaGroup[], targetPool: AgyQuotaPoolKind): readonly EngineQuotaGroup[] {
  if (targetPool === '3p') {
    const matched = groups.filter(isThirdPartyGroup);
    return matched.length > 0 ? matched : groups.filter((g) => !isGeminiGroup(g));
  }
  const matched = groups.filter(isGeminiGroup);
  return matched.length > 0 ? matched : groups.filter((g) => !isThirdPartyGroup(g));
}

function extractMinFinitePercent(groups: readonly EngineQuotaGroup[]): number | null {
  let minPercent = Infinity;
  for (const group of groups) {
    for (const bucket of group.buckets) {
      if (typeof bucket.remainingPercent === 'number' && Number.isFinite(bucket.remainingPercent)) {
        if (bucket.remainingPercent < minPercent) minPercent = bucket.remainingPercent;
      }
    }
  }
  return Number.isFinite(minPercent) ? Math.max(0, Math.min(100, minPercent)) : null;
}

export function resolveAccountPoolRemaining(
  quotaGroups: readonly EngineQuotaGroup[] | undefined,
  targetPool: AgyQuotaPoolKind,
): number {
  if (!quotaGroups || quotaGroups.length === 0) return 100;
  const targetGroups = selectQuotaTargetGroups(quotaGroups, targetPool);
  return extractMinFinitePercent(targetGroups) ?? 100;
}

export function resolveBucketQuotaPool(bucket: AgyModelBucket): AgyQuotaPoolKind {
  return bucket === 'claude' ? '3p' : 'gemini';
}

export function resolveQuotaWeightFactor(remainingPercent: number): number {
  if (!Number.isFinite(remainingPercent)) return 1.0;
  if (remainingPercent <= 0) return 0;
  if (remainingPercent <= 5) return 0.1;
  if (remainingPercent <= 15) return 0.4;
  return 1.0;
}

export function resolveDraftPoolRemaining(
  row: Pick<AgyAllocationDraftRow, 'quotaRemainingByPool'>,
  pool: AgyQuotaPoolKind,
): number {
  const raw = row.quotaRemainingByPool?.[pool];
  return typeof raw === 'number' && Number.isFinite(raw) ? Math.max(0, Math.min(100, raw)) : 100;
}

export function resolveDraftBucketQuotaState(
  row: Pick<AgyAllocationDraftRow, 'status' | 'quotaRemainingByPool'>,
  bucket: AgyModelBucket,
): DraftBucketQuotaState {
  const pool = resolveBucketQuotaPool(bucket);
  const remainingPercent = resolveDraftPoolRemaining(row, pool);
  if (row.status !== 'ready') {
    return { kind: 'inactive-status', pool, remainingPercent, weightFactor: 0, eligible: false };
  }
  if (remainingPercent <= 0) {
    return { kind: 'exhausted', pool, remainingPercent: 0, weightFactor: 0, eligible: false };
  }
  const weightFactor = resolveQuotaWeightFactor(remainingPercent);
  const kind: DraftBucketQuotaStateKind = remainingPercent <= 5 ? 'critical-low' : remainingPercent <= 15 ? 'warn-low' : 'healthy';
  return { kind, pool, remainingPercent, weightFactor, eligible: true };
}

function clampInt(raw: number, min: number, max: number, fallback: number): number {
  if (!Number.isFinite(raw)) return fallback;
  return Math.min(max, Math.max(min, Math.round(raw)));
}

export function inferAgyAccountPlan(subscriptionTier?: string | null): AgyAccountPlan {
  const raw = typeof subscriptionTier === 'string' ? subscriptionTier.trim() : '';
  if (!raw) return 'custom';
  for (const [pattern, plan] of TIER_PLAN_MATCHERS) {
    if (pattern.test(raw)) return plan;
  }
  return 'custom';
}

export function resolveAccountPlan(
  account: Pick<AntigravityAccountSummary, 'plan' | 'subscriptionTier'>,
): AgyAccountPlan {
  if (account.plan && PLAN_SET.has(account.plan)) return account.plan;
  return inferAgyAccountPlan(account.subscriptionTier);
}

export function getRecommendedModelWeightsForPlan(plan: AgyAccountPlan): Record<AgyModelBucket, number> {
  const preset = RECOMMENDED_MODEL_WEIGHTS[plan] ?? RECOMMENDED_MODEL_WEIGHTS.custom;
  return { ...preset };
}

function resolveInitialModelWeights(
  account: AntigravityAccountSummary,
  plan: AgyAccountPlan,
): Record<AgyModelBucket, number> {
  const preset = getRecommendedModelWeightsForPlan(plan);
  const src = account.modelWeights;
  if (!src) return preset;
  const out = { ...preset };
  for (const bucket of AGY_MODEL_BUCKETS) {
    const raw = src[bucket];
    if (typeof raw === 'number') out[bucket] = clampInt(raw, 0, 100, preset[bucket]);
  }
  return out;
}

export function buildAllocationDrafts(
  accounts: readonly AntigravityAccountSummary[],
): AgyAllocationDraftRow[] {
  return accounts.map((account) => {
    const plan = resolveAccountPlan(account);
    return {
      id: account.id,
      label: account.label,
      email: account.email,
      status: account.status,
      plan,
      weight: clampInt(account.weight, 1, 100, 1),
      modelWeights: resolveInitialModelWeights(account, plan),
      quotaRemainingByPool: {
        gemini: resolveAccountPoolRemaining(account.quotaGroups, 'gemini'),
        '3p': resolveAccountPoolRemaining(account.quotaGroups, '3p'),
      },
    };
  });
}

export function updateDraftPlan(
  rows: readonly AgyAllocationDraftRow[],
  accountId: string,
  plan: AgyAccountPlan,
  applyPreset = true,
): AgyAllocationDraftRow[] {
  const shouldApply = applyPreset && plan !== 'custom';
  return rows.map((row) => {
    if (row.id !== accountId) return row;
    return {
      ...row,
      plan,
      modelWeights: shouldApply ? getRecommendedModelWeightsForPlan(plan) : { ...row.modelWeights },
    };
  });
}

export function updateDraftCellWeight(
  rows: readonly AgyAllocationDraftRow[],
  accountId: string,
  bucket: AgyModelBucket,
  rawValue: number,
): AgyAllocationDraftRow[] {
  const next = clampInt(rawValue, 0, 100, 0);
  return rows.map((row) =>
    row.id === accountId
      ? { ...row, modelWeights: { ...row.modelWeights, [bucket]: next } }
      : row,
  );
}

export function updateDraftAccountWeight(
  rows: readonly AgyAllocationDraftRow[],
  accountId: string,
  rawValue: number,
): AgyAllocationDraftRow[] {
  const next = clampInt(rawValue, 1, 100, 1);
  return rows.map((row) => (row.id === accountId ? { ...row, weight: next } : row));
}

export function applyRecommendedPresetsToAll(
  rows: readonly AgyAllocationDraftRow[],
): AgyAllocationDraftRow[] {
  return rows.map((row) => ({
    ...row,
    modelWeights: getRecommendedModelWeightsForPlan(row.plan),
  }));
}

function resolveRowEffectiveWeight(row: AgyAllocationDraftRow, bucket: AgyModelBucket): number {
  const state = resolveDraftBucketQuotaState(row, bucket);
  if (!state.eligible) return 0;
  const raw = row.modelWeights[bucket];
  return (raw <= 0 ? 0 : raw * Math.max(1, row.weight)) * state.weightFactor;
}

export function computeBucketColumnShares(
  rows: readonly AgyAllocationDraftRow[],
  bucket: AgyModelBucket,
): Readonly<Record<string, number>> {
  const shares: Record<string, number> = {};
  const entries = rows.map((row, idx) => {
    shares[row.id] = 0;
    return { id: row.id, idx, eff: resolveRowEffectiveWeight(row, bucket) };
  });
  const total = entries.reduce((sum, item) => sum + item.eff, 0);
  if (total <= 0) return shares;

  const activeRanked = entries
    .filter((item) => item.eff > 0)
    .map((item) => {
      const exact = (item.eff * 100) / total;
      const floor = Math.floor(exact);
      shares[item.id] = floor;
      return { id: item.id, idx: item.idx, rem: exact - floor };
    });
  const used = activeRanked.reduce((sum, item) => sum + shares[item.id]!, 0);
  const remaining = 100 - used;
  activeRanked.sort((a, b) => b.rem - a.rem || a.idx - b.idx);
  for (let i = 0; i < remaining; i += 1) {
    const pick = activeRanked[i];
    if (pick) shares[pick.id] = (shares[pick.id] ?? 0) + 1;
  }
  return shares;
}

function isDraftRowEqual(a: AgyAllocationDraftRow, b: AgyAllocationDraftRow): boolean {
  if (a.id !== b.id || a.plan !== b.plan || a.weight !== b.weight) return false;
  return AGY_MODEL_BUCKETS.every((bucket) => a.modelWeights[bucket] === b.modelWeights[bucket]);
}

export function isAllocationDraftDirty(
  accounts: readonly AntigravityAccountSummary[],
  drafts: readonly AgyAllocationDraftRow[],
): boolean {
  const baseline = buildAllocationDrafts(accounts);
  if (baseline.length !== drafts.length) return true;
  return baseline.some((row, idx) => !isDraftRowEqual(row, drafts[idx]!));
}

export function toUpdateAllocationsPayload(
  drafts: readonly AgyAllocationDraftRow[],
  strategy?: AgyPoolStrategy,
): UpdateAgyAllocationsInput {
  return {
    ...(strategy !== undefined ? { strategy } : {}),
    accounts: drafts.map((row) => ({
      id: row.id,
      plan: row.plan,
      weight: row.weight,
      modelWeights: { ...row.modelWeights },
    })),
  };
}

export interface AgyPlanCountItem {
  readonly planId: AgyAccountPlan;
  readonly label: string;
  readonly count: number;
}

export function summarizeAccountPlanCounts(accounts: readonly AntigravityAccountSummary[]): AgyPlanCountItem[] {
  const counts = new Map<AgyAccountPlan, number>();
  for (const acc of accounts) {
    const plan = resolveAccountPlan(acc);
    counts.set(plan, (counts.get(plan) ?? 0) + 1);
  }
  const items: AgyPlanCountItem[] = [];
  for (const planId of AGY_ACCOUNT_PLANS) {
    const count = counts.get(planId) ?? 0;
    if (count > 0) items.push({ planId, label: AGY_PLAN_META[planId].label, count });
  }
  return items;
}

export function summarizeAccountPlans(accounts: readonly AntigravityAccountSummary[]): string {
  const parts = summarizeAccountPlanCounts(accounts).map((item) => `${item.label} × ${item.count}`);
  return parts.length > 0
    ? i18n.t('providers:agy.allocation.titleWithSummary', { summary: parts.join(' · ') })
    : i18n.t('providers:agy.allocation.titleBase');
}

export function computeAllBucketShares(
  drafts: readonly AgyAllocationDraftRow[],
): Record<AgyModelBucket, Readonly<Record<string, number>>> {
  return {
    neon: computeBucketColumnShares(drafts, 'neon'),
    carbon: computeBucketColumnShares(drafts, 'carbon'),
    helium: computeBucketColumnShares(drafts, 'helium'),
    claude: computeBucketColumnShares(drafts, 'claude'),
    hydrogen: computeBucketColumnShares(drafts, 'hydrogen'),
  };
}

export function resolveRestoreBucketWeight(plan: AgyAccountPlan, bucket: AgyModelBucket): number {
  const rec = getRecommendedModelWeightsForPlan(plan)[bucket];
  return rec > 0 ? rec : 50;
}
