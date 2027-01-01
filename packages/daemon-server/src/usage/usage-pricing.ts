/**
 * Purpose: Built-in API-equivalent USD pricing engine for Gemini 4/3.x/2.5 and Claude 4.x models.
 * Context: Computes token costs, cache read savings, and unpriced token totals without external network lookups.
 * Exports/Usage: Import lookupModelRate, priceUsageRecord, and normalizePricingModelKey from './usage-pricing.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true), ./types.ts.
 */
import type { RawUsageRecord } from './types.ts';

export interface ModelPricingRate {
  /** USD per 1M uncached input tokens. */
  readonly inputPerMillion: number;
  /** USD per 1M cache-read input tokens. */
  readonly cacheReadPerMillion: number;
  /** USD per 1M cache-write (5m) input tokens. */
  readonly cacheWritePerMillion: number;
  /** USD per 1M cache-write (1h) input tokens (optional, falls back to cacheWritePerMillion). */
  readonly cacheWrite1hPerMillion?: number;
  /** USD per 1M output tokens (including thinking/reasoning tokens). */
  readonly outputPerMillion: number;
  /** Optional fast-mode multiplier (e.g. 2x for speed === 'fast'). */
  readonly fastMultiplier?: number;
}

export interface PricedRecordResult {
  readonly costUsd: number;
  readonly cacheSavingsUsd: number;
  readonly priced: boolean;
  readonly unpricedTokens: number;
}

const ONE_MILLION = 1_000_000;

const UNPRICEABLE_MODELS = new Set([
  '',
  '<synthetic>',
  'synthetic',
  'opus',
  'sonnet',
  'haiku',
  'antigravity-unknown',
]);

/**
 * Built-in API-equivalent pricing table (USD / 1M tokens).
 * Values align with published Anthropic & Google Gemini API list pricing;
 * Gemini 4 codenames map to their corresponding Gemini Pro/Flash list tiers.
 */
const MODEL_RATES: Readonly<Record<string, ModelPricingRate>> = {
  // Gemini 4 family (AGY codenames)
  'gemini-4-carbon': { inputPerMillion: 2.0, cacheReadPerMillion: 0.2, cacheWritePerMillion: 2.0, outputPerMillion: 12.0 },
  'gemini-4-neon': { inputPerMillion: 2.0, cacheReadPerMillion: 0.2, cacheWritePerMillion: 2.0, outputPerMillion: 12.0 },
  'gemini-4-argon': { inputPerMillion: 1.25, cacheReadPerMillion: 0.125, cacheWritePerMillion: 1.25, outputPerMillion: 10.0 },
  // Estimated Gemini Flash-range list pricing for gemini-helium (no upstream published pricing yet)
  'gemini-helium': { inputPerMillion: 0.5, cacheReadPerMillion: 0.05, cacheWritePerMillion: 0.5, outputPerMillion: 3.0 },
  'gemini-4-hydrogen': { inputPerMillion: 0.3, cacheReadPerMillion: 0.03, cacheWritePerMillion: 0.3, outputPerMillion: 2.5 },

  // Gemini 3.x & 2.5 family
  'gemini-3.1-pro': { inputPerMillion: 2.0, cacheReadPerMillion: 0.2, cacheWritePerMillion: 2.0, outputPerMillion: 12.0 },
  'gemini-3.8-flash': { inputPerMillion: 0.5, cacheReadPerMillion: 0.05, cacheWritePerMillion: 0.5, outputPerMillion: 3.0 },
  'gemini-3.7-flash': { inputPerMillion: 0.5, cacheReadPerMillion: 0.05, cacheWritePerMillion: 0.5, outputPerMillion: 3.0 },
  'gemini-3.6-flash': { inputPerMillion: 0.5, cacheReadPerMillion: 0.05, cacheWritePerMillion: 0.5, outputPerMillion: 3.0 },
  'gemini-3.5-flash': { inputPerMillion: 0.5, cacheReadPerMillion: 0.05, cacheWritePerMillion: 0.5, outputPerMillion: 3.0 },
  'gemini-3-flash-preview': { inputPerMillion: 0.5, cacheReadPerMillion: 0.05, cacheWritePerMillion: 0.5, outputPerMillion: 3.0 },
  'gemini-3.1-flash-lite': { inputPerMillion: 0.1, cacheReadPerMillion: 0.01, cacheWritePerMillion: 0.1, outputPerMillion: 0.4 },
  'gemini-3.1-flash-image': { inputPerMillion: 0.5, cacheReadPerMillion: 0.05, cacheWritePerMillion: 0.5, outputPerMillion: 3.0 },
  'gemini-2.5-pro': { inputPerMillion: 1.25, cacheReadPerMillion: 0.125, cacheWritePerMillion: 1.25, outputPerMillion: 10.0 },
  'gemini-2.5-flash': { inputPerMillion: 0.3, cacheReadPerMillion: 0.03, cacheWritePerMillion: 0.3, outputPerMillion: 2.5 },
  'gemini-2.5-flash-lite': { inputPerMillion: 0.1, cacheReadPerMillion: 0.01, cacheWritePerMillion: 0.1, outputPerMillion: 0.4 },

  // Claude 4.x / 5.x family (Anthropic published API pricing)
  'claude-opus-4-6': { inputPerMillion: 5.0, cacheReadPerMillion: 0.5, cacheWritePerMillion: 6.25, cacheWrite1hPerMillion: 10.0, outputPerMillion: 25.0 },
  'claude-opus-4-5': { inputPerMillion: 5.0, cacheReadPerMillion: 0.5, cacheWritePerMillion: 6.25, cacheWrite1hPerMillion: 10.0, outputPerMillion: 25.0 },
  'claude-opus-4-1': { inputPerMillion: 15.0, cacheReadPerMillion: 1.5, cacheWritePerMillion: 18.75, cacheWrite1hPerMillion: 30.0, outputPerMillion: 75.0 },
  'claude-opus-4': { inputPerMillion: 15.0, cacheReadPerMillion: 1.5, cacheWritePerMillion: 18.75, cacheWrite1hPerMillion: 30.0, outputPerMillion: 75.0 },
  'claude-opus-5-6': { inputPerMillion: 4.0, cacheReadPerMillion: 0.2, cacheWritePerMillion: 5.0, outputPerMillion: 20.0 },
  'claude-opus-5-5': { inputPerMillion: 5.0, cacheReadPerMillion: 0.5, cacheWritePerMillion: 6.25, cacheWrite1hPerMillion: 10.0, outputPerMillion: 25.0 },
  'claude-opus-5': { inputPerMillion: 5.0, cacheReadPerMillion: 0.5, cacheWritePerMillion: 6.25, cacheWrite1hPerMillion: 10.0, outputPerMillion: 25.0 },
  'claude-fable-5-2': { inputPerMillion: 5.0, cacheReadPerMillion: 0.5, cacheWritePerMillion: 6.25, cacheWrite1hPerMillion: 10.0, outputPerMillion: 25.0 },
  'claude-sonnet-5-6': { inputPerMillion: 2.0, cacheReadPerMillion: 0.1, cacheWritePerMillion: 2.5, outputPerMillion: 10.0 },
  'claude-sonnet-4-6': { inputPerMillion: 3.0, cacheReadPerMillion: 0.3, cacheWritePerMillion: 3.75, cacheWrite1hPerMillion: 6.0, outputPerMillion: 15.0 },
  'claude-sonnet-4-5': { inputPerMillion: 3.0, cacheReadPerMillion: 0.3, cacheWritePerMillion: 3.75, cacheWrite1hPerMillion: 6.0, outputPerMillion: 15.0 },
  'claude-sonnet-4': { inputPerMillion: 3.0, cacheReadPerMillion: 0.3, cacheWritePerMillion: 3.75, cacheWrite1hPerMillion: 6.0, outputPerMillion: 15.0 },
  'claude-haiku-4-5': { inputPerMillion: 1.0, cacheReadPerMillion: 0.1, cacheWritePerMillion: 1.25, cacheWrite1hPerMillion: 2.0, outputPerMillion: 5.0 },
  'claude-3-7-sonnet': { inputPerMillion: 3.0, cacheReadPerMillion: 0.3, cacheWritePerMillion: 3.75, outputPerMillion: 15.0 },
  'claude-3-5-sonnet': { inputPerMillion: 3.0, cacheReadPerMillion: 0.3, cacheWritePerMillion: 3.75, outputPerMillion: 15.0 },
  'claude-3-5-haiku': { inputPerMillion: 0.8, cacheReadPerMillion: 0.08, cacheWritePerMillion: 1.0, outputPerMillion: 4.0 },
};

const FAST_MULTIPLIER_2X_KEYS = new Set([
  'claude-opus-5-6',
  'claude-opus-5-5',
  'claude-opus-5',
  'claude-fable-5-2',
]);

const PREFIX_FALLBACKS: ReadonlyArray<readonly [RegExp, string]> = [
  [/^claude-opus-5-6/, 'claude-opus-5-6'],
  [/^claude-opus-5-5/, 'claude-opus-5-5'],
  [/^claude-opus-5\b/, 'claude-opus-5'],
  [/^claude-fable-5-2/, 'claude-fable-5-2'],
  [/^claude-opus-4-6/, 'claude-opus-4-6'],
  [/^claude-opus-4-5/, 'claude-opus-4-5'],
  [/^claude-opus-4-1/, 'claude-opus-4-1'],
  [/^claude-opus-4\b/, 'claude-opus-4'],
  [/^claude-sonnet-5-6/, 'claude-sonnet-5-6'],
  [/^claude-sonnet-4-6/, 'claude-sonnet-4-6'],
  [/^claude-sonnet-4-5/, 'claude-sonnet-4-5'],
  [/^claude-sonnet-4\b/, 'claude-sonnet-4'],
  [/^claude-haiku-4-5/, 'claude-haiku-4-5'],
  [/^claude-3-7-sonnet/, 'claude-3-7-sonnet'],
  [/^claude-3-5-sonnet/, 'claude-3-5-sonnet'],
  [/^claude-3-5-haiku/, 'claude-3-5-haiku'],
  [/^gemini-4-neon/, 'gemini-4-neon'],
  [/^gemini-4-carbon/, 'gemini-4-carbon'],
  [/^gemini-4-argon/, 'gemini-4-argon'],
  [/^gemini-helium/, 'gemini-helium'],
  [/^gemini-4-hydrogen/, 'gemini-4-hydrogen'],
  [/^gemini-3\.1-pro/, 'gemini-3.1-pro'],
  [/^gemini-3\.1-flash-lite/, 'gemini-3.1-flash-lite'],
  [/^gemini-3\.[5-8]-flash/, 'gemini-3.5-flash'],
  [/^gemini-3-flash/, 'gemini-3-flash-preview'],
  [/^gemini-2\.5-pro/, 'gemini-2.5-pro'],
  [/^gemini-2\.5-flash-lite/, 'gemini-2.5-flash-lite'],
  [/^gemini-2\.5-flash/, 'gemini-2.5-flash'],
];

export function normalizePricingModelKey(rawModel: string): string {
  const trimmed = rawModel.trim().toLowerCase();
  if (!trimmed) return '';
  const withoutBracket = trimmed.includes('[') ? trimmed.slice(0, trimmed.indexOf('[')) : trimmed;
  const slashIdx = withoutBracket.lastIndexOf('/');
  let bare = slashIdx === -1 ? withoutBracket : withoutBracket.slice(slashIdx + 1);
  if (bare.startsWith('anthropic.')) bare = bare.slice('anthropic.'.length);
  bare = bare.replace(/-\d{8}(?:-v\d+:\d+)?$/, '');
  if (bare.startsWith('claude-')) {
    bare = bare.replace(/^claude-(\d+(?:\.\d+)?)-(sonnet|opus|haiku|fable)/, 'claude-$2-$1').replaceAll('.', '-');
  }
  const stripped = bare.replace(
    /-(?:extra-low|xhigh|minimal|low|medium|high|tiered|control|thinking|agent|orchestrator|trial)$/,
    '',
  );
  return stripped.startsWith('gemini-') ? stripped.replace(/-[bh]$/, '') : stripped;
}

export function lookupFastModeMultiplier(model: string, rateModel?: string, speed?: string): number {
  if (speed !== 'fast') return 1;
  const candidates = rateModel && rateModel !== model ? [rateModel, model] : [model];
  for (const candidate of candidates) {
    const key = normalizePricingModelKey(candidate);
    if (UNPRICEABLE_MODELS.has(key)) continue;
    if (FAST_MULTIPLIER_2X_KEYS.has(key)) return 2;
    for (const [pattern, targetKey] of PREFIX_FALLBACKS) {
      if (pattern.test(key)) return FAST_MULTIPLIER_2X_KEYS.has(targetKey) ? 2 : 1;
    }
  }
  return 1;
}

export function lookupModelRate(model: string, rateModel?: string): ModelPricingRate | null {
  const candidates = rateModel && rateModel !== model ? [rateModel, model] : [model];
  for (const candidate of candidates) {
    const key = normalizePricingModelKey(candidate);
    if (UNPRICEABLE_MODELS.has(key)) continue;
    const exact = MODEL_RATES[key];
    if (exact) return exact;
    for (const [pattern, targetKey] of PREFIX_FALLBACKS) {
      if (pattern.test(key)) return MODEL_RATES[targetKey] ?? null;
    }
  }
  return null;
}

export function recordTotalTokens(record: RawUsageRecord): number {
  return record.inputTokens + record.cacheReadTokens + record.cacheCreationTokens + record.outputTokens;
}

export function priceUsageRecord(record: RawUsageRecord): PricedRecordResult {
  const totalTokens = recordTotalTokens(record);
  const rate = lookupModelRate(record.model, record.rateModel);
  const reported =
    record.reportedCostUsd !== null && Number.isFinite(record.reportedCostUsd) && record.reportedCostUsd >= 0
      ? record.reportedCostUsd
      : null;

  if (!rate) {
    if (reported !== null) {
      return { costUsd: reported, cacheSavingsUsd: 0, priced: true, unpricedTokens: 0 };
    }
    return { costUsd: 0, cacheSavingsUsd: 0, priced: false, unpricedTokens: totalTokens };
  }

  const oneHourTokens = Math.min(record.cacheCreation1hTokens ?? 0, record.cacheCreationTokens);
  const standardWriteTokens = Math.max(0, record.cacheCreationTokens - oneHourTokens);
  const write1hRate = rate.cacheWrite1hPerMillion ?? rate.cacheWritePerMillion;
  const fastMultiplier = lookupFastModeMultiplier(record.model, record.rateModel, record.speed);
  const computedCost =
    ((record.inputTokens * rate.inputPerMillion +
      record.cacheReadTokens * rate.cacheReadPerMillion +
      standardWriteTokens * rate.cacheWritePerMillion +
      oneHourTokens * write1hRate +
      record.outputTokens * rate.outputPerMillion) /
      ONE_MILLION) *
    fastMultiplier;

  const cacheSavingsUsd =
    Math.max(0, (record.cacheReadTokens * (rate.inputPerMillion - rate.cacheReadPerMillion)) / ONE_MILLION) *
    fastMultiplier;

  return {
    costUsd: reported ?? computedCost,
    cacheSavingsUsd,
    priced: true,
    unpricedTokens: 0,
  };
}
