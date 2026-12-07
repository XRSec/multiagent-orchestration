/**
 * Purpose: Pure Model/Route -> Harness auto-routing resolver, Smart Route selection, and provider env helper.
 * Context: Resolves `route:<id>` composite Smart Routes and prevents AGY/Claude harness mismatches.
 * Exports/Usage: Export resolveHarnessForModel, resolveModelOrRouteSelection, resolveScopeRuntimeModelAndEnv, inferHarnessFromPartnerAlias, and resolveEngineExtraEnvWithProvider.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), @multiagent/agent-bridge, @multiagent/agent-bridge/contracts, ../contracts.ts, and ./smart-route-resolver.ts.
 */
import { isModelValidForHarness } from '@multiagent/agent-bridge';
import type { EffortLevel, HarnessId } from '@multiagent/agent-bridge/contracts';
import type {
  CatalogModelEntry,
  ClaudeModelSlotMap,
  ClaudeProviderProfile,
  ConversationRuntimeConfig,
  SmartRouteRecord,
} from '../contracts.ts';
import type { EngineService } from './engine-service.ts';
import {
  isRecoverableRoutingError,
  isSmartRouteModelId,
  resolveSmartRouteTarget,
  type ResolvedSmartRouteTarget,
} from './smart-route-resolver.ts';

export interface ModelOrRouteSelection {
  readonly harness: HarnessId;
  readonly modelId: string;
  readonly providerId?: string;
  readonly providerName?: string;
  readonly effortLevel?: EffortLevel;
  readonly routeId?: string;
  readonly sourceKey?: string;
  readonly sourceIndex?: number;
  readonly totalSources?: number;
}

function resolveCatalogEntryEngine(entry: CatalogModelEntry): HarnessId {
  if (entry.engine === 'claude-code' || entry.providerId || entry.providerName || entry.providerKind) {
    return 'claude-code';
  }
  return 'agy';
}

export function resolveHarnessForModel(
  modelId: string | null | undefined,
  explicitHarness: HarnessId | undefined,
  catalogModels: readonly CatalogModelEntry[] | undefined,
  fallbackHarness: HarnessId,
  smartRoutes?: readonly SmartRouteRecord[],
): HarnessId {
  const trimmed = modelId?.trim();
  if (!trimmed) {
    return explicitHarness ?? fallbackHarness;
  }

  if (isSmartRouteModelId(trimmed)) {
    const routed = resolveSmartRouteTarget(trimmed, smartRoutes ?? []);
    return routed ? routed.engine : (explicitHarness ?? fallbackHarness);
  }

  const matches = (catalogModels ?? []).filter((entry) => entry.id === trimmed);
  if (matches.length === 0) {
    return explicitHarness ?? fallbackHarness;
  }

  const hasClaude = matches.some((entry) => resolveCatalogEntryEngine(entry) === 'claude-code');
  const hasAgy = matches.some((entry) => resolveCatalogEntryEngine(entry) === 'agy');

  if (hasClaude && !hasAgy) {
    return 'claude-code';
  }
  if (hasAgy && !hasClaude) {
    return 'agy';
  }
  return explicitHarness ?? fallbackHarness;
}

export function resolveModelOrRouteSelection(
  modelId: string | null | undefined,
  routes: readonly SmartRouteRecord[],
  visitedKeys?: ReadonlySet<string>,
  options?: {
    explicitHarness?: HarnessId;
    catalogModels?: readonly CatalogModelEntry[];
    fallbackHarness?: HarnessId;
  },
): ModelOrRouteSelection | null {
  const trimmed = modelId?.trim();
  if (!trimmed) return null;
  if (isSmartRouteModelId(trimmed)) {
    const target = resolveSmartRouteTarget(trimmed, routes, visitedKeys);
    if (target) {
      return {
        harness: target.engine,
        modelId: target.modelId,
        ...(target.providerId !== undefined ? { providerId: target.providerId } : {}),
        ...(target.providerName !== undefined ? { providerName: target.providerName } : {}),
        ...(target.effortLevel !== undefined ? { effortLevel: target.effortLevel } : {}),
        routeId: target.routeId,
        sourceKey: target.sourceKey,
        sourceIndex: target.sourceIndex,
        totalSources: target.totalSources,
      };
    }
    if (!options?.fallbackHarness) return null;
    return { harness: options.explicitHarness ?? options.fallbackHarness, modelId: trimmed };
  }
  const harness = resolveHarnessForModel(
    trimmed,
    options?.explicitHarness,
    options?.catalogModels,
    options?.fallbackHarness ?? 'agy',
    routes,
  );
  return { harness, modelId: trimmed };
}

function buildClaudeProviderEnv(provider: ClaudeProviderProfile, overrideModel?: string): Record<string, string> | undefined {
  const env: Record<string, string> = {};
  if (provider.baseUrl) env.ANTHROPIC_BASE_URL = provider.baseUrl;
  if (provider.authToken) env.ANTHROPIC_AUTH_TOKEN = provider.authToken;
  if (provider.apiKey) env.ANTHROPIC_API_KEY = provider.apiKey;
  const slots: ClaudeModelSlotMap | undefined = provider.modelSlots;
  const defaultModel = overrideModel ?? slots?.defaultModel;
  if (defaultModel) env.ANTHROPIC_MODEL = defaultModel;
  const slotPairs: ReadonlyArray<readonly [string, string | undefined]> = [
    ['ANTHROPIC_DEFAULT_FABLE_MODEL', slots?.fableModel],
    ['ANTHROPIC_DEFAULT_OPUS_MODEL', slots?.opusModel],
    ['ANTHROPIC_DEFAULT_SONNET_MODEL', slots?.sonnetModel],
    ['ANTHROPIC_DEFAULT_HAIKU_MODEL', slots?.haikuModel],
    ['CLAUDE_CODE_SUBAGENT_MODEL', slots?.subagentModel],
  ];
  for (const [key, val] of slotPairs) {
    if (typeof val === 'string' && val.trim().length > 0) env[key] = val.trim();
  }
  if (provider.customHeaders) {
    const entries = Object.entries(provider.customHeaders).filter(([k, v]) => k.trim().length > 0 && v.length > 0);
    if (entries.length > 0) env.ANTHROPIC_CUSTOM_HEADERS = entries.map(([k, v]) => `${k}: ${v}`).join('\n');
  }
  return Object.keys(env).length > 0 ? env : undefined;
}

export function resolveEngineExtraEnvWithProvider(
  engineService: EngineService | undefined,
  harness: HarnessId,
  providerId?: string,
  overrideModel?: string,
): Record<string, string> | undefined {
  if (!engineService) return undefined;
  if (harness === 'claude-code' && providerId) {
    const provider = engineService.configStore.getConfig().claudeProviders.find((p) => p.id === providerId);
    if (provider) return buildClaudeProviderEnv(provider, overrideModel);
  }
  return engineService.getExtraEnv(harness);
}

export function findNextRouteFailoverTarget(
  state: { routeModelId: string; visitedKeys: ReadonlySet<string>; currentSourceKey?: string } | undefined,
  routes: readonly SmartRouteRecord[],
  error: { code: string; message: string },
): { nextVisited: Set<string>; nextTarget: ResolvedSmartRouteTarget } | null {
  if (!state || !isSmartRouteModelId(state.routeModelId)) return null;
  if (!isRecoverableRoutingError(error.code, error.message)) return null;
  const nextVisited = new Set(state.visitedKeys);
  if (state.currentSourceKey) nextVisited.add(state.currentSourceKey);
  const nextTarget = resolveSmartRouteTarget(state.routeModelId, routes, nextVisited);
  return nextTarget ? { nextVisited, nextTarget } : null;
}

export function resolveScopeRuntimeModelAndEnv(opts: {
  rawModelOverride?: string;
  harness: HarnessId;
  smartRoutes: readonly SmartRouteRecord[];
  activeRoute?: { readonly routeModelId: string; readonly target: ResolvedSmartRouteTarget };
  convConfig?: ConversationRuntimeConfig;
  engineService?: EngineService;
}): {
  effectiveModel?: string;
  providerId?: string;
  routeTarget?: ResolvedSmartRouteTarget;
  effectiveConvConfig?: ConversationRuntimeConfig;
  extraEnv?: Record<string, string>;
} {
  const raw = opts.rawModelOverride?.trim() || undefined;
  let routeTarget: ResolvedSmartRouteTarget | undefined;
  let sanitizedRaw = raw;
  if (raw && isSmartRouteModelId(raw)) {
    routeTarget =
      opts.activeRoute && opts.activeRoute.routeModelId === raw && opts.activeRoute.target.engine === opts.harness
        ? opts.activeRoute.target
        : (resolveSmartRouteTarget(raw, opts.smartRoutes) ?? undefined);
  } else if (raw && !isModelValidForHarness(raw, opts.harness)) {
    sanitizedRaw = undefined;
  }
  const effectiveModel = routeTarget?.modelId ?? sanitizedRaw;
  const providerId = routeTarget?.providerId;
  const effectiveEffort = opts.convConfig?.effortLevel ?? routeTarget?.effortLevel;
  let effectiveConvConfig = opts.convConfig;
  if (routeTarget && opts.convConfig) {
    effectiveConvConfig = {
      ...opts.convConfig,
      modelOverride: effectiveModel,
      ...(effectiveEffort ? { effortLevel: effectiveEffort } : {}),
    };
  } else if (raw && sanitizedRaw === undefined && opts.convConfig?.modelOverride) {
    effectiveConvConfig = { ...opts.convConfig, modelOverride: undefined };
  }
  const extraEnv = resolveEngineExtraEnvWithProvider(opts.engineService, opts.harness, providerId, effectiveModel);
  return { effectiveModel, providerId, routeTarget, effectiveConvConfig, extraEnv };
}

export function inferHarnessFromPartnerAlias(partnerId: string): HarnessId | undefined {
  if (partnerId === 'default-agy') return 'agy';
  if (partnerId === 'default-claude') return 'claude-code';
  return undefined;
}
