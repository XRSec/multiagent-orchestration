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

export const AGY_MODEL_BUCKET_COLUMNS: ReadonlyArray<{
  readonly id: AgyModelBucket;
  readonly label: string;
  readonly hint: string;
}> = [
  { id: 'neon', label: 'Neon', get hint() { return i18n.t('providers:agy.buckets.neonHint'); } },
  { id: 'carbon', label: 'Carbon', get hint() { return i18n.t('providers:agy.buckets.carbonHint'); } },
  { id: 'claude', label: 'Claude', get hint() { return i18n.t('providers:agy.buckets.claudeHint'); } },
  { id: 'hydrogen', label: 'Hydrogen', get hint() { return i18n.t('providers:agy.buckets.hydrogenHint'); } },
];

const RECOMMENDED_WEIGHTS_BY_PLAN: Readonly<Record<AgyAccountPlan, Readonly<Record<AgyModelBucket, number>>>> = {
  ultra: { neon: 100, carbon: 100, claude: 100, hydrogen: 20 },
  pro: { neon: 15, carbon: 10, claude: 15, hydrogen: 100 },
  'pro-trial': { neon: 0, carbon: 0, claude: 0, hydrogen: 100 },
  'pixel-pro': { neon: 0, carbon: 0, claude: 10, hydrogen: 100 },
  'student-pro': { neon: 0, carbon: 0, claude: 10, hydrogen: 100 },
  free: { neon: 0, carbon: 0, claude: 0, hydrogen: 100 },
  custom: { neon: 50, carbon: 50, claude: 50, hydrogen: 50 },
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

export interface AgyAllocationDraftRow {
  readonly id: string;
  readonly label: string;
  readonly email: string | null;
  readonly status: AgyAccountStatus;
  readonly plan: AgyAccountPlan;
  readonly weight: number;
  readonly modelWeights: Record<AgyModelBucket, number>;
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
  const preset = RECOMMENDED_WEIGHTS_BY_PLAN[plan] ?? RECOMMENDED_WEIGHTS_BY_PLAN.custom;
  return { ...preset };
}

function resolveInitialModelWeights(
  account: AntigravityAccountSummary,
  plan: AgyAccountPlan,
): Record<AgyModelBucket, number> {
  const preset = getRecommendedModelWeightsForPlan(plan);
  const src = account.modelWeights;
  if (!src) return preset;
  return {
    neon: src.neon !== undefined ? clampInt(src.neon, 0, 100, preset.neon) : preset.neon,
    carbon: src.carbon !== undefined ? clampInt(src.carbon, 0, 100, preset.carbon) : preset.carbon,
    claude: src.claude !== undefined ? clampInt(src.claude, 0, 100, preset.claude) : preset.claude,
    hydrogen: src.hydrogen !== undefined ? clampInt(src.hydrogen, 0, 100, preset.hydrogen) : preset.hydrogen,
  };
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

export function computeBucketColumnShares(
  rows: readonly AgyAllocationDraftRow[],
  bucket: AgyModelBucket,
): Readonly<Record<string, number>> {
  const shares: Record<string, number> = {};
  const entries = rows.map((row, idx) => {
    const raw = row.modelWeights[bucket];
    const eff = raw <= 0 ? 0 : raw * Math.max(1, row.weight);
    shares[row.id] = 0;
    return { id: row.id, idx, eff };
  });
  const total = entries.reduce((sum, item) => sum + item.eff, 0);
  if (total <= 0) return shares;

  const ranked = entries.map((item) => {
    const exact = (item.eff * 100) / total;
    const floor = Math.floor(exact);
    shares[item.id] = floor;
    return { id: item.id, idx: item.idx, rem: exact - floor };
  });
  const used = ranked.reduce((sum, item) => sum + shares[item.id]!, 0);
  const remaining = 100 - used;
  ranked.sort((a, b) => b.rem - a.rem || a.idx - b.idx);
  for (let i = 0; i < remaining; i += 1) {
    const pick = ranked[i];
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
