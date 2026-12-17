/**
 * Purpose: Strict Claude Code availability guard, explicit-model classifier, and graceful AGY fallback resolver.
 * Context: Prevents silent ~/.claude/settings.json fallback when no Claude provider is active and fast-fails explicit Claude requests with 409.
 * Exports/Usage: Export ClaudeProviderDisabledError, isClaudeHarnessEnabledInConfig, isExplicitClaudeModelId, resolveAvailableHarnessOrThrow, assertClaudeHarnessAvailableForOpen.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), @multiagent/agent-bridge/contracts, ../contracts.ts, and ./engine-store.ts.
 */
import type { HarnessId } from '@multiagent/agent-bridge/contracts';
import type { CatalogModelEntry, ClaudeProviderProfile } from '../contracts.ts';
import { dt } from '../i18n/index.ts';
import type { EngineConfigStore, PersistedEngineConfig } from './engine-store.ts';

export const CLAUDE_PROVIDER_DISABLED_CODE = 'CLAUDE_PROVIDER_DISABLED';
export const CLAUDE_PROVIDER_DISABLED_MESSAGE = dt('engines.claudeProviderDisabled', undefined, 'zh-CN');

const EXPLICIT_CLAUDE_MODEL_RE = /^(?:claude[-/]|sonnet|opus|haiku|fable|anthropic\/claude|(?:claude|imported|cc-switch):)/i;

export class ClaudeProviderDisabledError extends Error {
  readonly statusCode = 409;
  readonly status = 409;
  readonly code = CLAUDE_PROVIDER_DISABLED_CODE;

  constructor(message = dt('engines.claudeProviderDisabled')) {
    super(message);
    this.name = 'ClaudeProviderDisabledError';
  }
}

export interface ClaudeAvailabilityCheckable {
  isClaudeHarnessAvailable(): boolean;
  hasReadyAgyCredential(): boolean;
  readonly configStore?: Pick<EngineConfigStore, 'getConfig'>;
}

export function isClaudeHarnessEnabledInConfig(
  cfg: Pick<PersistedEngineConfig, 'claudeProviders' | 'activeClaudeProviderId' | 'claudeOverride'>,
): boolean {
  if (cfg.claudeOverride) return true;
  return Boolean(cfg.activeClaudeProviderId && cfg.claudeProviders.some((p) => p.id === cfg.activeClaudeProviderId));
}

function hasAvailableAgyCatalogMatch(
  modelId: string,
  catalogModels?: readonly CatalogModelEntry[],
): boolean {
  if (!catalogModels || catalogModels.length === 0) return false;
  return catalogModels.some((entry) => entry.id === modelId && entry.engine === 'agy' && entry.available !== false);
}

function isConfiguredClaudeProviderModel(
  modelId: string,
  claudeProviders?: readonly ClaudeProviderProfile[],
): boolean {
  if (!claudeProviders || claudeProviders.length === 0) return false;
  for (const provider of claudeProviders) {
    if (provider.models?.some((m) => m.id.trim() === modelId)) return true;
    const slots = provider.modelSlots;
    if (!slots) continue;
    const slotIds = [
      slots.defaultModel,
      slots.fableModel,
      slots.opusModel,
      slots.sonnetModel,
      slots.haikuModel,
      slots.subagentModel,
    ];
    if (slotIds.some((id) => id?.trim() === modelId)) return true;
  }
  return false;
}

export function isExplicitClaudeModelId(
  modelId?: string | null,
  catalogModels?: readonly CatalogModelEntry[],
  claudeProviders?: readonly ClaudeProviderProfile[],
): boolean {
  const trimmed = modelId?.trim();
  if (!trimmed || trimmed.startsWith('route:')) return false;
  if (hasAvailableAgyCatalogMatch(trimmed, catalogModels)) return false;
  const matches = catalogModels?.filter((entry) => entry.id === trimmed) ?? [];
  if (matches.length > 0 && matches.every((entry) => entry.engine === 'claude-code')) {
    return true;
  }
  if (isConfiguredClaudeProviderModel(trimmed, claudeProviders)) {
    return true;
  }
  return EXPLICIT_CLAUDE_MODEL_RE.test(trimmed);
}

export function resolveAvailableHarnessOrThrow(input: {
  readonly requestedHarness: HarnessId;
  readonly routingModel?: string | null;
  readonly catalogModels?: readonly CatalogModelEntry[];
  readonly claudeProviders?: readonly ClaudeProviderProfile[];
  readonly engineService?: ClaudeAvailabilityCheckable;
  readonly fallbackHarness?: HarnessId;
}): HarnessId {
  if (!input.engineService || input.engineService.isClaudeHarnessAvailable()) {
    return input.requestedHarness;
  }
  const providers = input.claudeProviders ?? input.engineService.configStore?.getConfig().claudeProviders;
  const trimmedModel = input.routingModel?.trim();
  if (isExplicitClaudeModelId(trimmedModel, input.catalogModels, providers)) {
    throw new ClaudeProviderDisabledError();
  }
  if (input.requestedHarness !== 'claude-code') {
    return input.requestedHarness;
  }
  if (trimmedModel && !trimmedModel.startsWith('route:') && !hasAvailableAgyCatalogMatch(trimmedModel, input.catalogModels)) {
    throw new ClaudeProviderDisabledError();
  }
  if (input.fallbackHarness === 'agy') {
    return 'agy';
  }
  throw new ClaudeProviderDisabledError();
}

function shouldCheckClaudeOpenGuard(opts: {
  readonly enforceClaudeAvailability?: boolean;
  readonly engineService?: { isClaudeHarnessAvailable(): boolean };
}): boolean {
  if (opts.enforceClaudeAvailability === false || !opts.engineService) return false;
  if (typeof opts.engineService.isClaudeHarnessAvailable !== 'function') return false;
  return !opts.engineService.isClaudeHarnessAvailable();
}

export function assertClaudeHarnessAvailableForOpen(opts: {
  readonly harness: HarnessId;
  readonly providerId?: string;
  readonly routingModel?: string;
  readonly catalogModels?: readonly CatalogModelEntry[];
  readonly engineService?: {
    isClaudeHarnessAvailable(): boolean;
    readonly configStore: Pick<EngineConfigStore, 'getConfig'>;
  };
  readonly enforceClaudeAvailability?: boolean;
}): void {
  if (!shouldCheckClaudeOpenGuard(opts)) return;
  const providers = opts.engineService?.configStore?.getConfig().claudeProviders ?? [];
  if (!opts.providerId && isExplicitClaudeModelId(opts.routingModel, opts.catalogModels, providers)) {
    throw new ClaudeProviderDisabledError();
  }
  if (opts.harness !== 'claude-code') return;
  if (opts.providerId && providers.some((p) => p.id === opts.providerId)) return;
  throw new ClaudeProviderDisabledError();
}
