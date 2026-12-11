/**
 * Purpose: Sticky Antigravity account resolution and external-session resume guard for scoped partner sessions.
 * Context: Ensures Pillar 3 session-to-account affinity across turns, idle releases, and daemon restarts without cross-account resume leaks.
 * Exports/Usage: Export resolveStickyPreferredAgyAccountId and shouldReusePersistedExternalSession from './agy-sticky-binding.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), @multiagent/agent-bridge/contracts, and ../contracts.ts.
 */
import { isModelValidForHarness } from '@multiagent/agent-bridge';
import type { AgyModelFallbackNotice, HarnessId } from '@multiagent/agent-bridge/contracts';
import type { PartnerScopeSessionRecord } from '../contracts.ts';
import { resolvePreservedAgyModel } from '../engines/agy-model-preservation.ts';
import type { EngineService } from '../engines/engine-service.ts';
import { isSmartRouteModelId } from '../engines/smart-route-resolver.ts';

export interface StickyAgyAccountInput {
  readonly explicitPreferred?: string;
  readonly forceFresh: boolean;
  readonly harness: HarnessId;
  readonly cachedAccountId?: string;
  readonly persisted?: PartnerScopeSessionRecord | null;
}

export function resolveStickyPreferredAgyAccountId(input: StickyAgyAccountInput): string | undefined {
  if (input.explicitPreferred) return input.explicitPreferred;
  if (input.forceFresh || input.harness !== 'agy') return undefined;
  if (input.cachedAccountId) return input.cachedAccountId;
  if (input.persisted?.harness === 'agy' && input.persisted.agyAccountId) {
    return input.persisted.agyAccountId;
  }
  return undefined;
}

export function shouldReusePersistedExternalSession(
  persisted: PartnerScopeSessionRecord | null | undefined,
  harness: HarnessId,
  resolvedAgyAccountId?: string,
): boolean {
  if (!persisted?.externalSessionId || persisted.harness !== harness) return false;
  if (
    harness === 'agy' &&
    persisted.agyAccountId &&
    resolvedAgyAccountId &&
    persisted.agyAccountId !== resolvedAgyAccountId
  ) {
    return false;
  }
  return true;
}

export function resolvePreservedScopeAgyModel(input: {
  readonly harness: HarnessId;
  readonly rawModel: string | undefined;
  readonly previousModelId?: string;
  readonly engineService?: EngineService;
}): { readonly effectiveModel?: string; readonly fallbackNotice?: AgyModelFallbackNotice } {
  if (input.harness !== 'agy') return { effectiveModel: input.rawModel };
  if (input.rawModel && isSmartRouteModelId(input.rawModel)) {
    return { effectiveModel: input.rawModel };
  }
  if (input.rawModel && !isModelValidForHarness(input.rawModel, 'agy')) {
    return { effectiveModel: input.rawModel };
  }
  const preserved = resolvePreservedAgyModel({
    requestedModelId: input.rawModel,
    previousModelId: input.previousModelId,
    catalogModels: input.engineService?.getCachedModelsCatalog?.().models,
    disabledModelIds: input.engineService?.configStore?.getConfig?.().agyDisabledModelIds,
  });
  return {
    effectiveModel: preserved.effectiveModelId ?? input.rawModel,
    ...(preserved.fallbackNotice ? { fallbackNotice: preserved.fallbackNotice } : {}),
  };
}
