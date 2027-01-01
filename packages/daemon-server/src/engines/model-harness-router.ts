/**
 * Purpose: Pure Model/Route -> Harness auto-routing resolver, Smart Route selection, and provider env helper.
 * Context: Resolves `route:<id>` composite Smart Routes and prevents AGY/Claude harness mismatches.
 * Exports/Usage: Export createEngineRouteSourceAvailabilityChecker, createEngineRouteSourceMetricsResolver, resolveHarnessForModel, resolveModelOrRouteSelection, resolveScopeRuntimeModelAndEnv, inferHarnessFromPartnerAlias, and resolveEngineExtraEnvWithProvider.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), @multiagent/agent-bridge, @multiagent/agent-bridge/contracts, ../contracts.ts, ./smart-route-dry-run.ts, and ./smart-route-resolver.ts.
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
import { assertClaudeHarnessAvailableForOpen } from './claude-availability-guard.ts';
import { assertSmartRouteHasAvailableSource } from '../orchestrator/default-startup-route-helper.ts';
import type { EngineService } from './engine-service.ts';
import { resolveIsolatedAgyApiHome, resolveIsolatedClaudeHomeEnv } from './harness-runtime-isolation.ts';
import { createAgyPoolMetricsResolver } from './smart-route-dry-run.ts';
import {
  isRecoverableRoutingError,
  isSmartRouteModelId,
  resolveSmartRouteTarget,
  type ResolvedSmartRouteTarget,
  type SmartRouteSourceAvailabilityCheck,
  type SmartRouteSourceMetricsResolver,
} from './smart-route-resolver.ts';

export function createEngineRouteSourceMetricsResolver(
  engineService?: EngineService,
): SmartRouteSourceMetricsResolver | undefined {
  if (!engineService) return undefined;
  if (typeof engineService.getAgyAccountsSnapshot === 'function') {
    return createAgyPoolMetricsResolver(engineService.getAgyAccountsSnapshot().accounts);
  }
  if (typeof engineService.agyAccountPool?.listAccounts === 'function') {
    return createAgyPoolMetricsResolver(engineService.agyAccountPool.listAccounts());
  }
  return undefined;
}

function isClaudeRouteSourceAvailable(engineService: EngineService, providerId?: string): boolean {
  const cfg = engineService.configStore.getConfig();
  const activeId = cfg.activeClaudeProviderId ?? null;
  const hasActiveProfile = Boolean(activeId && cfg.claudeProviders.some((p) => p.id === activeId));
  return providerId ? hasActiveProfile && activeId === providerId : hasActiveProfile;
}

function isAgyRouteSourceAvailable(engineService: EngineService, providerId?: string): boolean {
  if (!providerId) return engineService.hasReadyAgyCredential();
  const provider = engineService.getStoredAgyApiProvider(providerId);
  return Boolean(provider && provider.enabled && provider.apiKey.trim());
}

export function createEngineRouteSourceAvailabilityChecker(
  engineService?: EngineService,
): SmartRouteSourceAvailabilityCheck | undefined {
  if (!engineService) return undefined;
  return (source) => {
    if (source.engine === 'claude-code') return isClaudeRouteSourceAvailable(engineService, source.providerId);
    if (source.engine === 'agy') return isAgyRouteSourceAvailable(engineService, source.providerId);
    return true;
  };
}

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
  return entry.engine === 'claude-code' ? 'claude-code' : 'agy';
}

function resolveDirectModelHarness(
  modelId: string,
  catalogModels: readonly CatalogModelEntry[] | undefined,
  fallback: HarnessId,
): HarnessId {
  if (!catalogModels || catalogModels.length === 0) return fallback;
  const matches = catalogModels.filter((entry) => entry.id === modelId);
  const hasClaude = matches.some((entry) => resolveCatalogEntryEngine(entry) === 'claude-code');
  const hasAgy = matches.some((entry) => resolveCatalogEntryEngine(entry) === 'agy');
  if (hasClaude === hasAgy) return fallback;
  return hasClaude ? 'claude-code' : 'agy';
}

export function resolveHarnessForModel(
  modelId: string | null | undefined,
  explicitHarness: HarnessId | undefined,
  catalogModels: readonly CatalogModelEntry[] | undefined,
  fallbackHarness: HarnessId,
  smartRoutes?: readonly SmartRouteRecord[],
  isSourceAvailable?: SmartRouteSourceAvailabilityCheck,
  getSourceMetrics?: SmartRouteSourceMetricsResolver,
): HarnessId {
  const defaultHarness = explicitHarness ?? fallbackHarness;
  const trimmed = modelId?.trim();
  if (!trimmed) return defaultHarness;
  if (isSmartRouteModelId(trimmed)) {
    const routed = resolveSmartRouteTarget(trimmed, smartRoutes ?? [], undefined, isSourceAvailable, getSourceMetrics);
    return routed ? routed.engine : defaultHarness;
  }
  return resolveDirectModelHarness(trimmed, catalogModels, defaultHarness);
}

function toModelOrRouteSelection(target: ResolvedSmartRouteTarget): ModelOrRouteSelection {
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

function resolveRouteSelectionDeps(options?: {
  isSourceAvailable?: SmartRouteSourceAvailabilityCheck;
  getSourceMetrics?: SmartRouteSourceMetricsResolver;
  engineService?: EngineService;
}) {
  return {
    isSourceAvailable: options?.isSourceAvailable ?? createEngineRouteSourceAvailabilityChecker(options?.engineService),
    getSourceMetrics: options?.getSourceMetrics ?? createEngineRouteSourceMetricsResolver(options?.engineService),
  };
}

export function resolveModelOrRouteSelection(
  modelId: string | null | undefined,
  routes: readonly SmartRouteRecord[],
  visitedKeys?: ReadonlySet<string>,
  options?: {
    explicitHarness?: HarnessId;
    catalogModels?: readonly CatalogModelEntry[];
    fallbackHarness?: HarnessId;
    isSourceAvailable?: SmartRouteSourceAvailabilityCheck;
    getSourceMetrics?: SmartRouteSourceMetricsResolver;
    engineService?: EngineService;
  },
): ModelOrRouteSelection | null {
  const trimmed = modelId?.trim();
  if (!trimmed) return null;
  const { isSourceAvailable, getSourceMetrics } = resolveRouteSelectionDeps(options);
  if (isSmartRouteModelId(trimmed)) {
    const target = resolveSmartRouteTarget(trimmed, routes, visitedKeys, isSourceAvailable, getSourceMetrics);
    if (target) return toModelOrRouteSelection(target);
    if (!options?.fallbackHarness) return null;
    return { harness: options.explicitHarness ?? options.fallbackHarness, modelId: trimmed };
  }
  const harness = resolveHarnessForModel(
    trimmed,
    options?.explicitHarness,
    options?.catalogModels,
    options?.fallbackHarness ?? 'agy',
    routes,
    isSourceAvailable,
    getSourceMetrics,
  );
  return { harness, modelId: trimmed };
}

function formatClaudeCustomHeaders(customHeaders?: Readonly<Record<string, string>>): string | undefined {
  if (!customHeaders) return undefined;
  const entries = Object.entries(customHeaders).filter(([k, v]) => k.trim().length > 0 && v.length > 0);
  return entries.length > 0 ? entries.map(([k, v]) => `${k}: ${v}`).join('\n') : undefined;
}

function appendClaudeSlotEnv(env: Record<string, string>, slots: ClaudeModelSlotMap | undefined): void {
  if (!slots) return;
  const slotPairs: ReadonlyArray<readonly [string, string | undefined]> = [
    ['ANTHROPIC_DEFAULT_FABLE_MODEL', slots.fableModel],
    ['ANTHROPIC_DEFAULT_OPUS_MODEL', slots.opusModel],
    ['ANTHROPIC_DEFAULT_SONNET_MODEL', slots.sonnetModel],
    ['ANTHROPIC_DEFAULT_HAIKU_MODEL', slots.haikuModel],
    ['CLAUDE_CODE_SUBAGENT_MODEL', slots.subagentModel],
  ];
  for (const [key, val] of slotPairs) {
    const trimmed = val?.trim();
    if (trimmed) env[key] = trimmed;
  }
}

function buildClaudeProviderEnv(provider: ClaudeProviderProfile, overrideModel?: string): Record<string, string> | undefined {
  const env: Record<string, string> = {};
  if (provider.baseUrl) env.ANTHROPIC_BASE_URL = provider.baseUrl;
  if (provider.authToken) env.ANTHROPIC_AUTH_TOKEN = provider.authToken;
  if (provider.apiKey) env.ANTHROPIC_API_KEY = provider.apiKey;
  const defaultModel = overrideModel ?? provider.modelSlots?.defaultModel;
  if (defaultModel) env.ANTHROPIC_MODEL = defaultModel;
  appendClaudeSlotEnv(env, provider.modelSlots);
  const headers = formatClaudeCustomHeaders(provider.customHeaders);
  if (headers) env.ANTHROPIC_CUSTOM_HEADERS = headers;
  return Object.keys(env).length > 0 ? env : undefined;
}

function resolveEngineStateDir(engineService?: EngineService): string | undefined {
  const raw = engineService?.agyAccountPool?.stateDir;
  return typeof raw === 'string' && raw.trim().length > 0 ? raw : undefined;
}

function resolveClaudeBaseExtraEnv(
  engineService: EngineService,
  providerId?: string,
  overrideModel?: string,
): { found: boolean; env: Record<string, string> | undefined } {
  if (providerId) {
    const provider = engineService.configStore?.getConfig?.().claudeProviders.find((p) => p.id === providerId);
    return provider ? { found: true, env: buildClaudeProviderEnv(provider, overrideModel) } : { found: false, env: undefined };
  }
  return { found: true, env: engineService.getExtraEnv?.('claude-code') };
}

export function resolveEngineExtraEnvWithProvider(
  engineService: EngineService | undefined,
  harness: HarnessId,
  providerId?: string,
  overrideModel?: string,
): Record<string, string> | undefined {
  if (!engineService) return undefined;
  if (harness === 'agy' && providerId) {
    return engineService.resolveAgyApiProviderEnv?.(providerId);
  }
  if (harness === 'claude-code') {
    const { found, env: baseEnv } = resolveClaudeBaseExtraEnv(engineService, providerId, overrideModel);
    if (!found) return undefined;
    const stateDir = resolveEngineStateDir(engineService);
    if (!stateDir) return baseEnv;
    const isolatedEnv = resolveIsolatedClaudeHomeEnv(stateDir, baseEnv);
    return isolatedEnv ? { ...baseEnv, ...isolatedEnv } : baseEnv;
  }
  return engineService.getExtraEnv?.(harness);
}

export function findNextRouteFailoverTarget(
  state: { routeModelId: string; visitedKeys: ReadonlySet<string>; currentSourceKey?: string } | undefined,
  routes: readonly SmartRouteRecord[],
  error: { code: string; message: string },
  isSourceAvailable?: SmartRouteSourceAvailabilityCheck,
  getSourceMetrics?: SmartRouteSourceMetricsResolver,
): { nextVisited: Set<string>; nextTarget: ResolvedSmartRouteTarget } | null {
  if (!state || !isSmartRouteModelId(state.routeModelId)) return null;
  if (!isRecoverableRoutingError(error.code, error.message)) return null;
  const nextVisited = new Set(state.visitedKeys);
  if (state.currentSourceKey) nextVisited.add(state.currentSourceKey);
  const nextTarget = resolveSmartRouteTarget(state.routeModelId, routes, nextVisited, isSourceAvailable, getSourceMetrics);
  return nextTarget ? { nextVisited, nextTarget } : null;
}

export interface AgyRuntimeIsolationResult {
  readonly extraEnv?: Record<string, string>;
  readonly agyAccountId?: string;
  readonly geminiDir?: string;
  readonly appDataDir?: string;
}

function resolveAgyApiIsolationResult(
  opts: { providerId: string; engineService?: EngineService },
  stateDir: string | undefined,
): AgyRuntimeIsolationResult {
  const directGeminiEnv = opts.engineService?.resolveAgyApiProviderEnv?.(opts.providerId);
  const apiIsolation = stateDir ? resolveIsolatedAgyApiHome(stateDir) : undefined;
  const mergedEnv: Record<string, string> = {
    ...(apiIsolation?.extraEnv ?? {}),
    ...(directGeminiEnv ?? {}),
  };
  return {
    ...(Object.keys(mergedEnv).length > 0 ? { extraEnv: mergedEnv } : {}),
    agyAccountId: undefined,
    geminiDir: apiIsolation?.geminiDir,
    appDataDir: apiIsolation?.appDataDir,
  };
}

export function resolveAgyRuntimeIsolation(opts: {
  harness: HarnessId;
  providerId?: string;
  effectiveModel?: string;
  engineService?: EngineService;
  preferredAgyAccountId?: string;
}): AgyRuntimeIsolationResult {
  const stateDir = resolveEngineStateDir(opts.engineService);
  if (opts.harness === 'agy') {
    if (opts.providerId && opts.providerId !== 'antigravity-oauth') {
      return resolveAgyApiIsolationResult({ providerId: opts.providerId, engineService: opts.engineService }, stateDir);
    }
    const isolation = opts.engineService?.resolveAgyLaunchIsolation?.(opts.preferredAgyAccountId, opts.effectiveModel);
    if (isolation) {
      return {
        agyAccountId: isolation.accountId,
        geminiDir: isolation.geminiDir,
        appDataDir: isolation.appDataDir,
        extraEnv: { ...isolation.extraEnv },
      };
    }
    if (stateDir) {
      const fallbackIsolation = resolveIsolatedAgyApiHome(stateDir);
      return {
        agyAccountId: undefined,
        geminiDir: fallbackIsolation.geminiDir,
        appDataDir: fallbackIsolation.appDataDir,
        extraEnv: fallbackIsolation.extraEnv,
      };
    }
  }
  return {
    extraEnv: resolveEngineExtraEnvWithProvider(opts.engineService, opts.harness, opts.providerId, opts.effectiveModel),
  };
}

function resolveRouteTargetForModel(
  raw: string | undefined,
  harness: HarnessId,
  smartRoutes: readonly SmartRouteRecord[],
  activeRoute?: { readonly routeModelId: string; readonly target: ResolvedSmartRouteTarget },
  isSourceAvailable?: SmartRouteSourceAvailabilityCheck,
  getSourceMetrics?: SmartRouteSourceMetricsResolver,
): { routeTarget?: ResolvedSmartRouteTarget; sanitizedRaw?: string } {
  if (!raw) return {};
  if (isSmartRouteModelId(raw)) {
    const activeValid = activeRoute && (!isSourceAvailable || isSourceAvailable(activeRoute.target));
    const canReuse = activeValid && activeRoute.routeModelId === raw && activeRoute.target.engine === harness;
    const routeTarget = canReuse
      ? activeRoute.target
      : (resolveSmartRouteTarget(raw, smartRoutes, undefined, isSourceAvailable, getSourceMetrics) ?? undefined);
    return { routeTarget, sanitizedRaw: raw };
  }
  return { sanitizedRaw: isModelValidForHarness(raw, harness) ? raw : undefined };
}

function buildEffectiveRouteConvConfig(
  convConfig: ConversationRuntimeConfig | undefined,
  routeTarget: ResolvedSmartRouteTarget | undefined,
  effectiveModel: string | undefined,
  rawCleared: boolean,
): ConversationRuntimeConfig | undefined {
  if (!convConfig) return undefined;
  if (routeTarget) {
    const effort = convConfig.effortLevel ?? routeTarget.effortLevel;
    return { ...convConfig, modelOverride: effectiveModel, ...(effort ? { effortLevel: effort } : {}) };
  }
  return rawCleared && convConfig.modelOverride ? { ...convConfig, modelOverride: undefined } : convConfig;
}

function resolveScopeModelAndConfig(opts: {
  rawModelOverride?: string;
  harness: HarnessId;
  smartRoutes: readonly SmartRouteRecord[];
  activeRoute?: { readonly routeModelId: string; readonly target: ResolvedSmartRouteTarget };
  convConfig?: ConversationRuntimeConfig;
  isSourceAvailable?: SmartRouteSourceAvailabilityCheck;
  getSourceMetrics?: SmartRouteSourceMetricsResolver;
}) {
  const raw = opts.rawModelOverride?.trim() || undefined;
  const { routeTarget, sanitizedRaw } = resolveRouteTargetForModel(
    raw,
    opts.harness,
    opts.smartRoutes,
    opts.activeRoute,
    opts.isSourceAvailable,
    opts.getSourceMetrics,
  );
  const effectiveModel = routeTarget?.modelId ?? sanitizedRaw;
  const effectiveConvConfig = buildEffectiveRouteConvConfig(opts.convConfig, routeTarget, effectiveModel, Boolean(raw && !sanitizedRaw));
  return { effectiveModel, providerId: routeTarget?.providerId, routeTarget, effectiveConvConfig };
}

export function resolveScopeRuntimeModelAndEnv(opts: {
  rawModelOverride?: string;
  harness: HarnessId;
  smartRoutes: readonly SmartRouteRecord[];
  activeRoute?: { readonly routeModelId: string; readonly target: ResolvedSmartRouteTarget };
  convConfig?: ConversationRuntimeConfig;
  engineService?: EngineService;
  preferredAgyAccountId?: string;
  enforceClaudeAvailability?: boolean;
  isSourceAvailable?: SmartRouteSourceAvailabilityCheck;
  getSourceMetrics?: SmartRouteSourceMetricsResolver;
}): {
  effectiveModel?: string;
  providerId?: string;
  routeTarget?: ResolvedSmartRouteTarget;
  effectiveConvConfig?: ConversationRuntimeConfig;
  extraEnv?: Record<string, string>;
  agyAccountId?: string;
  geminiDir?: string;
  appDataDir?: string;
} {
  const isSourceAvailable = opts.isSourceAvailable ?? createEngineRouteSourceAvailabilityChecker(opts.engineService);
  const getSourceMetrics = opts.getSourceMetrics ?? createEngineRouteSourceMetricsResolver(opts.engineService);
  const modelInfo = resolveScopeModelAndConfig({ ...opts, isSourceAvailable, getSourceMetrics });
  if (isSmartRouteModelId(opts.rawModelOverride) && !modelInfo.routeTarget) {
    assertSmartRouteHasAvailableSource({
      modelId: opts.rawModelOverride,
      smartRoutes: opts.smartRoutes,
      isSourceAvailable,
      getSourceMetrics,
    });
  }
  const effectiveHarness = modelInfo.routeTarget?.engine ?? opts.harness;
  assertClaudeHarnessAvailableForOpen({
    harness: effectiveHarness,
    providerId: modelInfo.providerId,
    routingModel: opts.rawModelOverride,
    catalogModels: opts.engineService?.getCachedModelsCatalog?.().models,
    engineService: opts.engineService,
    enforceClaudeAvailability: opts.enforceClaudeAvailability,
  });
  const runtimeEnv = resolveAgyRuntimeIsolation({
    harness: effectiveHarness,
    providerId: modelInfo.providerId,
    effectiveModel: modelInfo.effectiveModel,
    engineService: opts.engineService,
    preferredAgyAccountId: opts.preferredAgyAccountId,
  });
  return { ...modelInfo, ...runtimeEnv };
}

export function inferHarnessFromPartnerAlias(partnerId: string): HarnessId | undefined {
  if (partnerId === 'default-agy') return 'agy';
  if (partnerId === 'default-claude') return 'claude-code';
  return undefined;
}
