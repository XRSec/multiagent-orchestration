/**
 * Purpose: Frozen wire contracts and Zod request schemas for Track T28 multi-Antigravity account pool.
 * Context: Re-exported via ./contracts-engines.ts and ./contracts.ts for daemon HTTP routes, EngineService, and Web UI.
 * Exports/Usage: Export AgyPoolStrategy, AntigravityAccountSummary, AntigravityAccountsSnapshot, schemas, and sanitizers.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), zod, and ./contracts-engines.ts.
 */
import { z } from 'zod';
import type { QuotaGroupStatus } from './contracts-engines.ts';

export const AGY_POOL_STRATEGIES = ['model-weighted', 'least-busy', 'round-robin', 'order'] as const;
export type AgyPoolStrategy = (typeof AGY_POOL_STRATEGIES)[number];
export const AgyPoolStrategySchema = z.enum(AGY_POOL_STRATEGIES);

export const AGY_ACCOUNT_PLANS = ['ultra', 'pro', 'pro-trial', 'pixel-pro', 'student-pro', 'free', 'custom'] as const;
export type AgyAccountPlan = (typeof AGY_ACCOUNT_PLANS)[number];
export const AgyAccountPlanSchema = z.enum(AGY_ACCOUNT_PLANS);

export const AGY_MODEL_BUCKETS = ['neon', 'carbon', 'helium', 'claude', 'hydrogen'] as const;
export type AgyModelBucket = (typeof AGY_MODEL_BUCKETS)[number];
export const AgyModelBucketSchema = z.enum(AGY_MODEL_BUCKETS);

export type AgyModelWeights = Readonly<Partial<Record<AgyModelBucket, number>>>;
export const AgyModelWeightsSchema = z.object({
  neon: z.number().int().min(0).max(100).optional(),
  carbon: z.number().int().min(0).max(100).optional(),
  helium: z.number().int().min(0).max(100).optional(),
  claude: z.number().int().min(0).max(100).optional(),
  hydrogen: z.number().int().min(0).max(100).optional(),
});

const RECOMMENDED_MODEL_WEIGHTS: Record<AgyAccountPlan, Readonly<Record<AgyModelBucket, number>>> = {
  ultra: { neon: 100, carbon: 100, helium: 60, claude: 100, hydrogen: 20 },
  pro: { neon: 15, carbon: 10, helium: 80, claude: 15, hydrogen: 100 },
  'pro-trial': { neon: 0, carbon: 0, helium: 50, claude: 0, hydrogen: 100 },
  'pixel-pro': { neon: 0, carbon: 0, helium: 60, claude: 10, hydrogen: 100 },
  'student-pro': { neon: 0, carbon: 0, helium: 60, claude: 10, hydrogen: 100 },
  free: { neon: 0, carbon: 0, helium: 50, claude: 0, hydrogen: 100 },
  custom: { neon: 50, carbon: 50, helium: 50, claude: 50, hydrogen: 50 },
};

export function inferAgyAccountPlan(subscriptionTier?: string | null): AgyAccountPlan {
  if (!subscriptionTier) return 'free';
  if (/ultra/i.test(subscriptionTier)) return 'ultra';
  if (/pixel/i.test(subscriptionTier)) return 'pixel-pro';
  if (/student|edu/i.test(subscriptionTier)) return 'student-pro';
  if (/pro.*trial|trial.*pro|\btrial\b/i.test(subscriptionTier)) return 'pro-trial';
  if (/pro/i.test(subscriptionTier)) return 'pro';
  return 'free';
}

export function getRecommendedModelWeightsForPlan(plan: AgyAccountPlan): Readonly<Record<AgyModelBucket, number>> {
  return { ...(RECOMMENDED_MODEL_WEIGHTS[plan] ?? RECOMMENDED_MODEL_WEIGHTS.free) };
}

export const AGY_ACCOUNT_STATUSES = ['ready', 'cooldown', 'verification-required', 'paused', 'logged-out'] as const;
export type AgyAccountStatus = (typeof AGY_ACCOUNT_STATUSES)[number];

export interface AgyAccountMetadataRecord {
  readonly id: string;
  readonly label: string;
  readonly email: string | null;
  readonly fingerprint: string;
  readonly subscriptionTier: string | null;
  readonly plan?: AgyAccountPlan;
  readonly modelWeights?: AgyModelWeights;
  readonly paused: boolean;
  readonly loggedOut?: boolean;
  readonly weight: number;
  readonly concurrencyLimit: number | null;
  readonly verificationRequired: boolean;
  readonly verificationUrl: string | null;
  readonly quotaGroups: readonly QuotaGroupStatus[];
  readonly quotaUpdatedAt: string | null;
  readonly cooldownUntil: string | null;
  readonly lastError: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface AntigravityAccountSummary extends AgyAccountMetadataRecord {
  readonly activeLeases: number;
  readonly status: AgyAccountStatus;
  readonly isDefault: boolean;
}

export interface AntigravityBrowserLoginStatus {
  readonly running: boolean;
  readonly startedAt: string | null;
  readonly stage: string | null;
  readonly lastError: string | null;
}

export interface AntigravityHeadlessLoginStatus {
  readonly running: boolean;
  readonly sessionId: string | null;
  readonly authUrl: string | null;
  readonly startedAt: string | null;
  readonly stage: 'starting' | 'awaiting-code' | 'exchanging' | 'verifying' | null;
  readonly lastError: string | null;
}

export interface AntigravityAccountsSnapshot {
  readonly strategy: AgyPoolStrategy;
  readonly defaultAccountId: string | null;
  readonly accounts: readonly AntigravityAccountSummary[];
  readonly browserLogin: AntigravityBrowserLoginStatus;
  readonly headlessLogin?: AntigravityHeadlessLoginStatus;
}

export interface AgyHeadlessLoginStartResult {
  readonly sessionId: string;
  readonly authUrl: string;
  readonly status: AntigravityHeadlessLoginStatus;
  readonly snapshot: AntigravityAccountsSnapshot;
}

export interface AgyHeadlessLoginCompleteResult {
  readonly account: AntigravityAccountSummary;
  readonly action: 'created' | 'updated';
  readonly snapshot: AntigravityAccountsSnapshot;
}

export interface AgyAccountLogoutResult {
  readonly accountId: string;
  readonly loggedOut: true;
  readonly retiredSessions: number;
  readonly snapshot: AntigravityAccountsSnapshot;
}

export interface ImportAgyAccountItemResult {
  readonly ok: boolean;
  readonly account?: AntigravityAccountSummary;
  readonly action?: 'created' | 'updated';
  readonly email?: string | null;
  readonly source?: string;
  readonly error?: string;
}

export interface ImportAgyBatchResult {
  readonly importedCount: number;
  readonly createdCount: number;
  readonly updatedCount: number;
  readonly failedCount: number;
  readonly results: readonly ImportAgyAccountItemResult[];
  readonly snapshot: AntigravityAccountsSnapshot;
}

export interface UpdateAgyAccountInput {
  readonly label?: string;
  readonly paused?: boolean;
  readonly weight?: number;
  readonly concurrencyLimit?: number;
  readonly setDefault?: boolean;
  readonly plan?: AgyAccountPlan;
  readonly modelWeights?: AgyModelWeights;
}

export interface UpdateAgyAllocationAccountInput {
  readonly id: string;
  readonly plan?: AgyAccountPlan;
  readonly weight?: number;
  readonly modelWeights?: AgyModelWeights;
}

export interface UpdateAgyAllocationsInput {
  readonly strategy?: AgyPoolStrategy;
  readonly accounts: readonly UpdateAgyAllocationAccountInput[];
}

export interface AgyBrowserLoginResult {
  readonly account: AntigravityAccountSummary;
  readonly action: 'created' | 'updated';
  readonly snapshot: AntigravityAccountsSnapshot;
}

export interface AgyCancelBrowserLoginResult {
  readonly cancelled: boolean;
  readonly snapshot: AntigravityAccountsSnapshot;
}

export interface AgyAccountMutationResult {
  readonly account: AntigravityAccountSummary;
  readonly snapshot: AntigravityAccountsSnapshot;
}

export interface AgyAccountDeleteResult {
  readonly deletedId: string;
  readonly snapshot: AntigravityAccountsSnapshot;
}

export interface ImportAgyTokensBody {
  readonly rawInput: string;
  readonly rawTokens: string;
  readonly label?: string;
  readonly skipVerify?: boolean;
}

export const ImportAgyTokensBodySchema: z.ZodType<ImportAgyTokensBody> = z
  .object({
    rawInput: z.string().optional(),
    rawTokens: z.string().optional(),
    label: z.string().trim().max(120).optional(),
    skipVerify: z.boolean().optional(),
  })
  .refine((v) => Boolean(v.rawInput?.trim() || v.rawTokens?.trim()), {
    message: 'Provide non-empty rawInput or rawTokens.',
  })
  .transform((v) => {
    const raw = (v.rawInput?.trim() || v.rawTokens?.trim())!;
    return { ...v, rawInput: raw, rawTokens: raw };
  }) as unknown as z.ZodType<ImportAgyTokensBody>;

export const ImportLocalAgyAccountsBodySchema = z.object({
  skipVerify: z.boolean().optional(),
});

export const StartAgyBrowserLoginBodySchema = z.object({
  label: z.string().trim().max(120).optional(),
  timeoutMs: z.number().int().min(5_000).max(600_000).optional(),
});

export const StartAgyHeadlessLoginBodySchema = z.object({
  label: z.string().trim().max(120).optional(),
  timeoutMs: z.number().int().min(10_000).max(600_000).optional(),
});

export const SubmitAgyHeadlessLoginCodeBodySchema = z.object({
  sessionId: z.string().trim().min(1).optional(),
  code: z.string().trim().min(1).max(4096),
});

export const UpdateAgyAccountBodySchema = z.object({
  label: z.string().trim().min(1).max(120).optional(),
  paused: z.boolean().optional(),
  weight: z.number().finite().min(1).max(100).optional(),
  concurrencyLimit: z.number().int().min(0).max(1000).optional(),
  setDefault: z.boolean().optional(),
  plan: AgyAccountPlanSchema.optional(),
  modelWeights: AgyModelWeightsSchema.optional(),
});

export const UpdateAgyAllocationAccountSchema = z.object({
  id: z.string().trim().min(1),
  plan: AgyAccountPlanSchema.optional(),
  weight: z.number().finite().min(1).max(100).optional(),
  modelWeights: AgyModelWeightsSchema.optional(),
});

export const UpdateAgyAllocationsBodySchema = z.object({
  strategy: AgyPoolStrategySchema.optional(),
  accounts: z.array(UpdateAgyAllocationAccountSchema),
});

export const UpdateAgyPoolBodySchema = z.object({
  strategy: AgyPoolStrategySchema,
});

export const ReorderAgyAccountsBodySchema = z.object({
  orderedIds: z.array(z.string().trim().min(1)).min(1),
});

function sanitizeOptionalString(val: unknown): string | null {
  return typeof val === 'string' && val.trim().length > 0 ? val.trim() : null;
}

function sanitizeNumber(val: unknown, fallback: number, min: number, max: number): number {
  if (typeof val !== 'number' || !Number.isFinite(val)) return fallback;
  return Math.max(min, Math.min(max, Math.round(val)));
}

function sanitizeNullablePositiveInt(val: unknown): number | null {
  if (typeof val !== 'number' || !Number.isFinite(val)) return null;
  const n = Math.floor(val);
  return n > 0 ? n : null;
}

function sanitizeQuotaGroups(raw: unknown): readonly QuotaGroupStatus[] {
  if (!Array.isArray(raw)) return [];
  const out: QuotaGroupStatus[] = [];
  for (const g of raw) {
    if (!g || typeof g !== 'object' || Array.isArray(g)) continue;
    const obj = g as Record<string, unknown>;
    if (typeof obj.groupName !== 'string' || !Array.isArray(obj.buckets)) continue;
    const pool = obj.pool === 'gemini' || obj.pool === '3p' || obj.pool === 'other' ? obj.pool : undefined;
    const description = sanitizeOptionalString(obj.description);
    out.push({
      groupName: obj.groupName,
      ...(pool ? { pool } : {}),
      buckets: obj.buckets as QuotaGroupStatus['buckets'],
      ...(description ? { description } : {}),
    } as QuotaGroupStatus);
  }
  return out;
}

function sanitizeAgyAccountPlan(rawPlan: unknown, subscriptionTier: string | null): AgyAccountPlan {
  return typeof rawPlan === 'string' && (AGY_ACCOUNT_PLANS as readonly string[]).includes(rawPlan)
    ? (rawPlan as AgyAccountPlan)
    : inferAgyAccountPlan(subscriptionTier);
}

function sanitizeAgyModelWeights(raw: unknown): AgyModelWeights | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const out: Partial<Record<AgyModelBucket, number>> = {};
  for (const bucket of AGY_MODEL_BUCKETS) {
    const val = obj[bucket];
    if (typeof val === 'number' && Number.isFinite(val)) {
      out[bucket] = Math.max(0, Math.min(100, Math.round(val)));
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function isPlainRecord(raw: unknown): raw is Record<string, unknown> {
  return Boolean(raw && typeof raw === 'object' && !Array.isArray(raw));
}

function buildSanitizedAgyRecord(
  r: Record<string, unknown>,
  id: string,
  fingerprint: string,
): AgyAccountMetadataRecord {
  const email = sanitizeOptionalString(r.email);
  const subscriptionTier = sanitizeOptionalString(r.subscriptionTier);
  const modelWeights = sanitizeAgyModelWeights(r.modelWeights);
  const nowIso = new Date().toISOString();
  return {
    id,
    label: sanitizeOptionalString(r.label) ?? email ?? id,
    email,
    fingerprint,
    subscriptionTier,
    plan: sanitizeAgyAccountPlan(r.plan, subscriptionTier),
    ...(modelWeights ? { modelWeights } : {}),
    paused: r.paused === true,
    ...(r.loggedOut === true ? { loggedOut: true } : {}),
    weight: sanitizeNumber(r.weight, 1, 1, 100),
    concurrencyLimit: sanitizeNullablePositiveInt(r.concurrencyLimit),
    verificationRequired: r.verificationRequired === true,
    verificationUrl: sanitizeOptionalString(r.verificationUrl),
    quotaGroups: sanitizeQuotaGroups(r.quotaGroups),
    quotaUpdatedAt: sanitizeOptionalString(r.quotaUpdatedAt),
    cooldownUntil: sanitizeOptionalString(r.cooldownUntil),
    lastError: sanitizeOptionalString(r.lastError),
    createdAt: sanitizeOptionalString(r.createdAt) ?? nowIso,
    updatedAt: sanitizeOptionalString(r.updatedAt) ?? nowIso,
  };
}

/**
 * Strips any unknown or secret fields (such as tokens) from an Antigravity account metadata record.
 */
export function sanitizeAgyAccountMetadata(raw: unknown): AgyAccountMetadataRecord | null {
  if (!isPlainRecord(raw)) return null;
  const id = sanitizeOptionalString(raw.id);
  const fingerprint = sanitizeOptionalString(raw.fingerprint);
  if (!id || !fingerprint) return null;
  return buildSanitizedAgyRecord(raw, id, fingerprint);
}

export function sanitizeAgyAccounts(raw: unknown): AgyAccountMetadataRecord[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: AgyAccountMetadataRecord[] = [];
  for (const item of raw) {
    const clean = sanitizeAgyAccountMetadata(item);
    if (!clean || seen.has(clean.id)) continue;
    seen.add(clean.id);
    out.push(clean);
  }
  return out;
}

export function normalizeAgyPoolStrategy(raw: unknown): AgyPoolStrategy {
  return typeof raw === 'string' && (AGY_POOL_STRATEGIES as readonly string[]).includes(raw)
    ? (raw as AgyPoolStrategy)
    : 'least-busy';
}
