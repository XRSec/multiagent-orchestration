/**
 * Purpose: Canonical Claude Code model catalog definitions and signed-out/incomplete probe retention helpers.
 * Context: Keeps claude-model-catalog.ts <= 500 lines while providing Opus 5.6, Sonnet 5.6, Haiku 5.5/4.5, and fast-mode metadata.
 * Exports/Usage: Export CANONICAL_CLAUDE_MODELS, CLAUDE_EFFORTS, VALID_CLAUDE_EFFORTS, retainCachedClaudeModels, CanonicalClaudeModelSpec.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), @multiagent/agent-bridge/contracts, and ../contracts.ts.
 */
import type { EffortLevel } from '@multiagent/agent-bridge/contracts';
import type { CatalogModelEntry } from '../contracts.ts';

export const VALID_CLAUDE_EFFORTS = new Set<EffortLevel>(['default', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
export const CLAUDE_EFFORTS: readonly EffortLevel[] = ['default', 'low', 'medium', 'high', 'xhigh', 'max'];
const HAIKU_EFFORTS: readonly EffortLevel[] = ['default', 'low', 'medium', 'high', 'max'];

export interface CanonicalClaudeModelSpec {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly contextWindow?: number;
  readonly maxOutputTokens?: number;
  readonly effortLevels: readonly EffortLevel[];
  readonly defaultEffort: EffortLevel;
  readonly supportsFastMode: boolean;
}

export const CANONICAL_CLAUDE_MODELS: readonly CanonicalClaudeModelSpec[] = [
  { id: 'default', name: 'Default (recommended)', description: 'Use the default Claude Code model.', effortLevels: CLAUDE_EFFORTS, defaultEffort: 'high', supportsFastMode: false },
  { id: 'fable', name: 'Fable (alias)', description: 'Lightweight Claude Fable subagent/fast model alias.', effortLevels: CLAUDE_EFFORTS, defaultEffort: 'high', supportsFastMode: false },
  { id: 'opus', name: 'Opus (alias)', description: 'Latest Claude Opus model alias.', effortLevels: CLAUDE_EFFORTS, defaultEffort: 'high', supportsFastMode: true },
  { id: 'sonnet', name: 'Sonnet (alias)', description: 'Latest Claude Sonnet model alias.', effortLevels: CLAUDE_EFFORTS, defaultEffort: 'high', supportsFastMode: false },
  { id: 'haiku', name: 'Haiku (alias)', description: 'Latest Claude Haiku model alias.', effortLevels: HAIKU_EFFORTS, defaultEffort: 'high', supportsFastMode: false },
  { id: 'opus[1m]', name: 'Opus (1M context)', description: 'Claude Opus alias with 1M context window.', contextWindow: 1_000_000, maxOutputTokens: 128_000, effortLevels: CLAUDE_EFFORTS, defaultEffort: 'high', supportsFastMode: true },
  { id: 'sonnet[1m]', name: 'Sonnet (1M context)', description: 'Claude Sonnet alias with 1M context window.', contextWindow: 1_000_000, maxOutputTokens: 128_000, effortLevels: CLAUDE_EFFORTS, defaultEffort: 'high', supportsFastMode: false },
  { id: 'claude-opus-5-6', name: 'Claude Opus 5.6', description: 'Flagship Claude Opus 5.6 model for complex architecture and coding.', contextWindow: 1_000_000, maxOutputTokens: 128_000, effortLevels: CLAUDE_EFFORTS, defaultEffort: 'high', supportsFastMode: true },
  { id: 'claude-opus-5-6[1m]', name: 'Claude Opus 5.6 (1M context)', description: 'Claude Opus 5.6 with 1M context window.', contextWindow: 1_000_000, maxOutputTokens: 128_000, effortLevels: CLAUDE_EFFORTS, defaultEffort: 'high', supportsFastMode: true },
  { id: 'claude-sonnet-5-6', name: 'Claude Sonnet 5.6', description: 'Balanced Claude Sonnet 5.6 coding and reasoning model.', contextWindow: 1_000_000, maxOutputTokens: 128_000, effortLevels: CLAUDE_EFFORTS, defaultEffort: 'high', supportsFastMode: false },
  { id: 'claude-sonnet-5-6[1m]', name: 'Claude Sonnet 5.6 (1M context)', description: 'Claude Sonnet 5.6 with 1M context window.', contextWindow: 1_000_000, maxOutputTokens: 128_000, effortLevels: CLAUDE_EFFORTS, defaultEffort: 'high', supportsFastMode: false },
  { id: 'claude-haiku-5-5', name: 'Claude Haiku 5.5', description: 'Fast, lightweight Claude Haiku 5.5 model.', effortLevels: HAIKU_EFFORTS, defaultEffort: 'high', supportsFastMode: false },
  { id: 'claude-opus-4-6', name: 'Claude Opus 4.6', description: 'Previous-generation Claude Opus 4.6 model.', effortLevels: CLAUDE_EFFORTS, defaultEffort: 'high', supportsFastMode: false },
  { id: 'claude-opus-4-6[1m]', name: 'Claude Opus 4.6 (1M context)', description: 'Claude Opus 4.6 with 1M context window.', contextWindow: 1_000_000, effortLevels: CLAUDE_EFFORTS, defaultEffort: 'high', supportsFastMode: false },
  { id: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6', description: 'Previous-generation Claude Sonnet 4.6 model.', effortLevels: CLAUDE_EFFORTS, defaultEffort: 'high', supportsFastMode: false },
  { id: 'claude-sonnet-4-6[1m]', name: 'Claude Sonnet 4.6 (1M context)', description: 'Claude Sonnet 4.6 with 1M context window.', contextWindow: 1_000_000, effortLevels: CLAUDE_EFFORTS, defaultEffort: 'high', supportsFastMode: false },
  { id: 'claude-opus-4-5', name: 'Claude Opus 4.5', description: 'Previous-generation Claude Opus 4.5 model.', effortLevels: CLAUDE_EFFORTS, defaultEffort: 'high', supportsFastMode: false },
  { id: 'claude-opus-4-5[1m]', name: 'Claude Opus 4.5 (1M context)', description: 'Claude Opus 4.5 with 1M context window.', contextWindow: 1_000_000, effortLevels: CLAUDE_EFFORTS, defaultEffort: 'high', supportsFastMode: false },
  { id: 'claude-sonnet-4-5', name: 'Claude Sonnet 4.5', description: 'Previous-generation Claude Sonnet 4.5 model.', effortLevels: CLAUDE_EFFORTS, defaultEffort: 'high', supportsFastMode: false },
  { id: 'claude-sonnet-4-5[1m]', name: 'Claude Sonnet 4.5 (1M context)', description: 'Claude Sonnet 4.5 with 1M context window.', contextWindow: 1_000_000, effortLevels: CLAUDE_EFFORTS, defaultEffort: 'high', supportsFastMode: false },
  { id: 'claude-haiku-4-5', name: 'Claude Haiku 4.5', description: 'Fast, lightweight Claude Haiku 4.5 model.', effortLevels: HAIKU_EFFORTS, defaultEffort: 'high', supportsFastMode: false },
];

export function isIncompleteClaudeProbeResult(
  fresh: readonly CatalogModelEntry[],
  cached: readonly CatalogModelEntry[],
): boolean {
  if (cached.length === 0) return false;
  if (fresh.length === 0) return true;
  const cachedHasConcrete = cached.some((m) => /^claude-/i.test(m.id));
  const freshHasConcrete = fresh.some((m) => /^claude-/i.test(m.id));
  if (cachedHasConcrete && !freshHasConcrete) return true;
  if (fresh.length <= 1 && cached.length > 1) return true;
  if (fresh.length < cached.length) {
    const cachedIds = new Set(cached.map((m) => m.id));
    if (fresh.every((m) => cachedIds.has(m.id))) return true;
  }
  return false;
}

export function retainCachedClaudeModels(
  fresh: readonly CatalogModelEntry[],
  cached: readonly CatalogModelEntry[],
): readonly CatalogModelEntry[] {
  return isIncompleteClaudeProbeResult(fresh, cached) ? cached : fresh;
}

export function resolveRetainedClaudeDiscovery(input: {
  readonly discovered: readonly CatalogModelEntry[];
  readonly cacheKey: string;
  readonly cachedProbe?: { readonly cacheKey: string; readonly models: readonly CatalogModelEntry[] };
  readonly cachedCatalog?: { readonly models: readonly CatalogModelEntry[] };
}): { readonly models: readonly CatalogModelEntry[]; readonly nextCached: { readonly cacheKey: string; readonly models: readonly CatalogModelEntry[] } | undefined } {
  const fromCatalog = input.cachedCatalog?.models.filter((m) => m.engine === 'claude-code' && !m.providerId) ?? [];
  const prior = input.cachedProbe?.cacheKey === input.cacheKey ? input.cachedProbe.models : fromCatalog;
  const models = retainCachedClaudeModels(input.discovered, prior);
  return { models, nextCached: models.length > 0 ? { cacheKey: input.cacheKey, models } : input.cachedProbe };
}
