/**
 * Purpose: Antigravity multi-account pool strategy, plan tiers, model buckets, and bulk allocation contracts.
 * Context: Mirrors @multiagent/daemon-server /api/engines/antigravity/allocations and account pool endpoints.
 * Exports/Usage: Re-exported via src/types/engines.ts and src/types/index.ts.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true).
 */

export const AGY_POOL_STRATEGIES = ['model-weighted', 'least-busy', 'round-robin', 'order'] as const;
export type AgyPoolStrategy = (typeof AGY_POOL_STRATEGIES)[number];

export const AGY_ACCOUNT_PLANS = ['ultra', 'pro', 'pro-trial', 'pixel-pro', 'student-pro', 'free', 'custom'] as const;
export type AgyAccountPlan = (typeof AGY_ACCOUNT_PLANS)[number];

export const AGY_MODEL_BUCKETS = ['neon', 'carbon', 'helium', 'claude', 'hydrogen'] as const;
export type AgyModelBucket = (typeof AGY_MODEL_BUCKETS)[number];

export type AgyModelWeights = Readonly<Partial<Record<AgyModelBucket, number>>>;

export interface AgyAllocationAccountPatch {
  readonly id: string;
  readonly plan?: AgyAccountPlan;
  readonly weight?: number;
  readonly modelWeights?: AgyModelWeights;
}

export interface UpdateAgyAllocationsInput {
  readonly strategy?: AgyPoolStrategy;
  readonly accounts: readonly AgyAllocationAccountPatch[];
}
