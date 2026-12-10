/**
 * Purpose: Provider-disambiguated model, Smart Route, and isolation env resolution for ManagedHarnessManager.
 * Context: Supports AGY API vs OAuth account pinning, multi-provider Claude routing, and `<providerId>:<modelId>` / `route:<id>` normalization.
 * Exports/Usage: Export resolveManagedHarnessModelAndEnv, createManagedRouteSourceAvailabilityChecker, and resolution DTO types.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), @multiagent/agent-bridge, ../contracts.ts, ../engines/*.
 */
import { isModelValidForHarness } from '@multiagent/agent-bridge';
import type { HarnessId } from '@multiagent/agent-bridge/contracts';
import type {
  CatalogModelEntry,
  ManagedHarnessModelSource,
  ModelsCatalogResponse,
  RegisteredPartnerRecord,
  SmartRouteRecord,
  SmartRouteSource,
  WorkbenchSettings,
} from '../contracts.ts';
import { assertClaudeHarnessAvailableForOpen } from '../engines/claude-availability-guard.ts';
import type { EngineService } from '../engines/engine-service.ts';
import {
  createEngineRouteSourceMetricsResolver,
  resolveAgyRuntimeIsolation,
  resolveEngineExtraEnvWithProvider,
  resolveHarnessForModel,
  type AgyRuntimeIsolationResult,
} from '../engines/model-harness-router.ts';
import {
  isSmartRouteModelId,
  resolveSmartRouteTarget,
  type SmartRouteSourceAvailabilityCheck,
  type SmartRouteSourceMetricsResolver,
} from '../engines/smart-route-resolver.ts';

const DEFAULT_CLAUDE_MODEL = 'auto/gemini-4-hydrogen';
const DEFAULT_AGY_MODEL = 'gemini-2.5-pro';
const PROVIDER_PREFIX_RE = /^[a-zA-Z0-9._-]+$/;

export interface ResolvedManagedHarnessModel {
  readonly harness: HarnessId;
  readonly requestedModel: string | null;
  readonly resolvedModel: string;
  readonly modelSource: ManagedHarnessModelSource;
  readonly providerId?: string;
  readonly extraEnv?: Record<string, string>;
  readonly agyAccountId?: string;
  readonly geminiDir?: string;
  readonly appDataDir?: string;
  readonly binaryPathOverride?: string;
}

export type ManagedHarnessModelResolution = ResolvedManagedHarnessModel;

export interface ResolveManagedHarnessModelInput {
  readonly harness?: HarnessId;
  readonly model?: string | null;
  readonly providerId?: string | null;
  readonly routeId?: string | null;
  readonly accountId?: string | null;
  readonly parentPartner?: RegisteredPartnerRecord;
  readonly settings?: WorkbenchSettings;
  readonly smartRoutes: readonly SmartRouteRecord[];
  readonly engineService?: EngineService;
  readonly cachedCatalog?: ModelsCatalogResponse;
  readonly resolveAgyIsolation?: boolean;
  readonly enforceClaudeAvailability?: boolean;
}

interface ParsedModelInput {
  readonly routeModelId?: string;
  readonly providerId?: string;
  readonly model?: string;
}

interface ChosenModelResult {
  readonly resolvedModel: string;
  readonly modelSource: ManagedHarnessModelSource;
  readonly providerId?: string;
}

interface HarnessEnvResult {
  providerId?: string;
  extraEnv?: Record<string, string>;
  agyAccountId?: string;
  geminiDir?: string;
  appDataDir?: string;
}

function normalizeOptionalString(value?: string | null): string | undefined {
  const trimmed = value?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : undefined;
}

function normalizeExplicitModel(value?: string | null): string | undefined {
  const trimmed = normalizeOptionalString(value);
  return trimmed && trimmed.toLowerCase() !== 'inherit' ? trimmed : undefined;
}

function normalizeRouteModelId(rawRouteId?: string | null): string | undefined {
  const trimmed = normalizeOptionalString(rawRouteId);
  if (!trimmed) return undefined;
  const stripped = trimmed.startsWith('route:') ? trimmed.slice('route:'.length).trim() : trimmed;
  return stripped.length > 0 ? `route:${stripped}` : undefined;
}

function collectKnownProviderIds(engineService?: EngineService): string[] {
  const ids = new Set<string>(['antigravity-oauth']);
  const cfg = engineService?.configStore?.getConfig();
  if (cfg) {
    for (const provider of cfg.claudeProviders ?? []) ids.add(provider.id);
    for (const provider of cfg.agyApiProviders ?? []) ids.add(provider.id);
  }
  return [...ids].sort((a, b) => b.length - a.length);
}

const NAMESPACED_PROVIDER_RE = /^(agy-api|claude|imported|cc-switch):([^:]+):(.+)$/;

function buildPrefixedModelResult(providerId: string, rest: string): ParsedModelInput | null {
  if (!providerId || !rest || providerId === 'route') return null;
  return rest.toLowerCase() === 'inherit' ? { providerId } : { providerId, model: rest };
}

function parseProviderPrefixedModel(trimmed: string, engineService?: EngineService): ParsedModelInput | null {
  for (const id of collectKnownProviderIds(engineService)) {
    const marker = `${id}:`;
    if (trimmed.startsWith(marker)) {
      return buildPrefixedModelResult(id, trimmed.slice(marker.length).trim());
    }
  }
  const namespaced = trimmed.match(NAMESPACED_PROVIDER_RE);
  if (namespaced) {
    return buildPrefixedModelResult(`${namespaced[1]}:${namespaced[2]}`, namespaced[3].trim());
  }
  if (engineService) return null;
  const idx = trimmed.indexOf(':');
  if (idx <= 0 || idx >= trimmed.length - 1) return null;
  const prefix = trimmed.slice(0, idx).trim();
  const rest = trimmed.slice(idx + 1).trim();
  return PROVIDER_PREFIX_RE.test(prefix) ? buildPrefixedModelResult(prefix, rest) : null;
}

function parseModelInput(rawModel: string | null | undefined, engineService?: EngineService): ParsedModelInput {
  const trimmed = normalizeExplicitModel(rawModel);
  if (!trimmed) return {};
  if (isSmartRouteModelId(trimmed)) return { routeModelId: trimmed };
  return parseProviderPrefixedModel(trimmed, engineService) ?? { model: trimmed };
}

function isClaudeSourceAvailable(engineService: EngineService, source: SmartRouteSource): boolean {
  const cfg = engineService.configStore.getConfig();
  if (source.providerId) {
    return cfg.claudeProviders.some((p) => p.id === source.providerId);
  }
  const activeId = cfg.activeClaudeProviderId ?? null;
  return Boolean(activeId && cfg.claudeProviders.some((p) => p.id === activeId));
}

function isAgySourceAvailable(engineService: EngineService, source: SmartRouteSource): boolean {
  if (source.providerId && source.providerId !== 'antigravity-oauth') {
    const provider = engineService.getStoredAgyApiProvider(source.providerId);
    return Boolean(provider && provider.enabled && provider.apiKey.trim());
  }
  return engineService.hasReadyAgyCredential();
}

export function createManagedRouteSourceAvailabilityChecker(
  engineService?: EngineService,
): SmartRouteSourceAvailabilityCheck | undefined {
  if (!engineService) return undefined;
  return (source) => {
    if (source.engine === 'claude-code') return isClaudeSourceAvailable(engineService, source);
    if (source.engine === 'agy') return isAgySourceAvailable(engineService, source);
    return true;
  };
}

function inferHarnessFromProviderId(
  providerId: string | undefined,
  engineService: EngineService | undefined,
): HarnessId | undefined {
  if (!providerId) return undefined;
  if (providerId === 'antigravity-oauth') return 'agy';
  if (!engineService) return undefined;
  const cfg = engineService.configStore.getConfig();
  if (cfg.claudeProviders.some((p) => p.id === providerId)) return 'claude-code';
  if ((cfg.agyApiProviders ?? []).some((p) => p.id === providerId)) return 'agy';
  return undefined;
}

function resolveCandidateForHarness(
  rawCandidate: string | null | undefined,
  harness: HarnessId,
  smartRoutes: readonly SmartRouteRecord[],
  allowDirectNonRoute: boolean,
  isSourceAvailable?: SmartRouteSourceAvailabilityCheck,
  getSourceMetrics?: SmartRouteSourceMetricsResolver,
): { modelId: string; providerId?: string } | null {
  const trimmed = normalizeExplicitModel(rawCandidate);
  if (!trimmed) return null;
  if (isSmartRouteModelId(trimmed)) {
    const harnessFilter: SmartRouteSourceAvailabilityCheck = (source) =>
      source.engine === harness && (!isSourceAvailable || isSourceAvailable(source));
    const target = resolveSmartRouteTarget(trimmed, smartRoutes, undefined, harnessFilter, getSourceMetrics);
    if (!target || target.engine !== harness) return null;
    return { modelId: target.modelId, ...(target.providerId ? { providerId: target.providerId } : {}) };
  }
  if (allowDirectNonRoute || isModelValidForHarness(trimmed, harness)) return { modelId: trimmed };
  return null;
}

function resolveFallbackAgyModel(catalog?: ModelsCatalogResponse): string {
  const entry = catalog?.models.find((m: CatalogModelEntry) => m.engine === 'agy' && m.enabled !== false);
  return entry?.id ?? DEFAULT_AGY_MODEL;
}

function resolveClaudeSlotModel(
  providerId: string | undefined,
  engineService: EngineService | undefined,
): ChosenModelResult | null {
  if (!engineService) return null;
  const provider = providerId
    ? engineService.configStore.getConfig().claudeProviders.find((p) => p.id === providerId)
    : engineService.configStore.getActiveClaudeProvider();
  const slotModel = provider?.modelSlots?.subagentModel?.trim() || provider?.modelSlots?.defaultModel?.trim();
  if (!slotModel) return null;
  return { resolvedModel: slotModel, modelSource: 'provider-slot', providerId: provider?.id };
}

function resolveWorkbenchDefaultModel(
  harness: HarnessId,
  explicitProviderId: string | undefined,
  input: ResolveManagedHarnessModelInput,
  isSourceAvailable?: SmartRouteSourceAvailabilityCheck,
  getSourceMetrics?: SmartRouteSourceMetricsResolver,
): ChosenModelResult | null {
  const settings = input.settings;
  if (!settings) return null;
  const candidates = [settings.defaultPassiveModels?.[harness], settings.defaultAuxModel, settings.defaultStartupModel];
  for (const cand of candidates) {
    const hit = resolveCandidateForHarness(cand, harness, input.smartRoutes, false, isSourceAvailable, getSourceMetrics);
    if (hit) {
      return { resolvedModel: hit.modelId, modelSource: 'workbench-default', providerId: explicitProviderId ?? hit.providerId };
    }
  }
  return null;
}

function resolveHarnessDefaultModel(
  harness: HarnessId,
  explicitProviderId: string | undefined,
  cachedCatalog?: ModelsCatalogResponse,
): ChosenModelResult {
  const resolvedModel = harness === 'claude-code' ? DEFAULT_CLAUDE_MODEL : resolveFallbackAgyModel(cachedCatalog);
  return { resolvedModel, modelSource: 'harness-default', ...(explicitProviderId ? { providerId: explicitProviderId } : {}) };
}

function resolveFallbackModelChoice(
  harness: HarnessId,
  explicitProviderId: string | undefined,
  input: ResolveManagedHarnessModelInput,
  isSourceAvailable?: SmartRouteSourceAvailabilityCheck,
  getSourceMetrics?: SmartRouteSourceMetricsResolver,
): ChosenModelResult {
  const passiveHit = resolveCandidateForHarness(
    input.parentPartner?.passiveModels?.[harness], harness, input.smartRoutes, false, isSourceAvailable, getSourceMetrics,
  );
  if (passiveHit) {
    return { resolvedModel: passiveHit.modelId, modelSource: 'partner-passive', providerId: explicitProviderId ?? passiveHit.providerId };
  }
  if (harness === 'claude-code' && !explicitProviderId) {
    const activeSlot = resolveClaudeSlotModel(undefined, input.engineService);
    if (activeSlot) return activeSlot;
  }
  return (
    resolveWorkbenchDefaultModel(harness, explicitProviderId, input, isSourceAvailable, getSourceMetrics)
    ?? resolveHarnessDefaultModel(harness, explicitProviderId, input.cachedCatalog)
  );
}

function resolveRouteModelChoice(opts: {
  readonly routeModelId: string;
  readonly explicitHarness?: HarnessId;
  readonly effectiveModel?: string;
  readonly explicitProviderId?: string;
  readonly smartRoutes: readonly SmartRouteRecord[];
  readonly isSourceAvailable?: SmartRouteSourceAvailabilityCheck;
  readonly getSourceMetrics?: SmartRouteSourceMetricsResolver;
}): ChosenModelResult {
  const availabilityCheck: SmartRouteSourceAvailabilityCheck | undefined = opts.explicitHarness
    ? (source) => source.engine === opts.explicitHarness && (!opts.isSourceAvailable || opts.isSourceAvailable(source))
    : opts.isSourceAvailable;
  const target = resolveSmartRouteTarget(
    opts.routeModelId, opts.smartRoutes, undefined, availabilityCheck, opts.getSourceMetrics,
  );
  if (opts.explicitHarness && !target) {
    throw new Error(`Smart Route "${opts.routeModelId}" has no available source for harness "${opts.explicitHarness}".`);
  }
  const providerId = opts.explicitProviderId ?? target?.providerId;
  return {
    resolvedModel: target?.modelId ?? opts.effectiveModel ?? opts.routeModelId,
    modelSource: 'explicit',
    ...(providerId ? { providerId } : {}),
  };
}

function resolveModelChoice(opts: {
  readonly harness: HarnessId;
  readonly explicitHarness?: HarnessId;
  readonly routeModelId?: string;
  readonly effectiveModel?: string;
  readonly explicitProviderId?: string;
  readonly input: ResolveManagedHarnessModelInput;
  readonly isSourceAvailable?: SmartRouteSourceAvailabilityCheck;
  readonly getSourceMetrics?: SmartRouteSourceMetricsResolver;
}): ChosenModelResult {
  if (opts.routeModelId) {
    return resolveRouteModelChoice({
      routeModelId: opts.routeModelId,
      explicitHarness: opts.explicitHarness,
      effectiveModel: opts.effectiveModel,
      explicitProviderId: opts.explicitProviderId,
      smartRoutes: opts.input.smartRoutes,
      isSourceAvailable: opts.isSourceAvailable,
      getSourceMetrics: opts.getSourceMetrics,
    });
  }
  if (opts.effectiveModel) {
    return {
      resolvedModel: opts.effectiveModel,
      modelSource: 'explicit',
      ...(opts.explicitProviderId ? { providerId: opts.explicitProviderId } : {}),
    };
  }
  if (opts.harness === 'claude-code' && opts.explicitProviderId) {
    const explicitSlot = resolveClaudeSlotModel(opts.explicitProviderId, opts.input.engineService);
    if (explicitSlot) return explicitSlot;
  }
  return resolveFallbackModelChoice(
    opts.harness, opts.explicitProviderId, opts.input, opts.isSourceAvailable, opts.getSourceMetrics,
  );
}

function buildAgyIsolationOutput(
  providerId: string | undefined,
  isolation: AgyRuntimeIsolationResult,
): HarnessEnvResult {
  const out: HarnessEnvResult = {};
  if (providerId) out.providerId = providerId;
  if (isolation.extraEnv) out.extraEnv = isolation.extraEnv;
  if (isolation.agyAccountId) out.agyAccountId = isolation.agyAccountId;
  if (isolation.geminiDir) out.geminiDir = isolation.geminiDir;
  if (isolation.appDataDir) out.appDataDir = isolation.appDataDir;
  return out;
}

function resolveExplicitAgyApiEnv(
  chosenProvider: string,
  engineService?: EngineService,
  hasExplicitProvider?: boolean,
): HarnessEnvResult {
  const apiEnv = engineService?.resolveAgyApiProviderEnv?.(chosenProvider);
  if (hasExplicitProvider && engineService && !apiEnv) {
    throw new Error(`Explicit provider "${chosenProvider}" is unavailable or disabled for harness "agy".`);
  }
  const resolvedEnv = apiEnv ?? engineService?.getExtraEnv('agy');
  return resolvedEnv ? { providerId: chosenProvider, extraEnv: resolvedEnv } : { providerId: chosenProvider };
}

function resolveAgyEnvAndIsolation(opts: {
  readonly chosen: ChosenModelResult;
  readonly engineService?: EngineService;
  readonly accountId?: string | null;
  readonly resolveAgyIsolation?: boolean;
  readonly hasExplicitProvider?: boolean;
}): HarnessEnvResult {
  const chosenProvider = opts.chosen.providerId;
  if (chosenProvider && chosenProvider !== 'antigravity-oauth') {
    return resolveExplicitAgyApiEnv(chosenProvider, opts.engineService, opts.hasExplicitProvider);
  }
  if (opts.resolveAgyIsolation === false) {
    return chosenProvider ? { providerId: chosenProvider } : {};
  }
  const agyIsolation = resolveAgyRuntimeIsolation({
    harness: 'agy',
    engineService: opts.engineService,
    effectiveModel: opts.chosen.resolvedModel,
    preferredAgyAccountId: normalizeOptionalString(opts.accountId),
  });
  const hasPoolIsolation = Boolean(agyIsolation.agyAccountId || agyIsolation.geminiDir);
  const providerId = chosenProvider ?? (hasPoolIsolation ? 'antigravity-oauth' : undefined);
  return buildAgyIsolationOutput(providerId, agyIsolation);
}

function resolveClaudeEnvAndIsolation(opts: {
  readonly chosen: ChosenModelResult;
  readonly engineService?: EngineService;
  readonly hasExplicitProvider?: boolean;
}): HarnessEnvResult {
  if (opts.hasExplicitProvider && opts.chosen.providerId && opts.engineService) {
    const cfg = opts.engineService.configStore.getConfig();
    const matched = (cfg.claudeProviders ?? []).find((p) => p.id === opts.chosen.providerId);
    if (!matched) {
      throw new Error(`Explicit provider "${opts.chosen.providerId}" is unavailable or disabled for harness "claude-code".`);
    }
  }
  const extraEnv = resolveEngineExtraEnvWithProvider(
    opts.engineService, 'claude-code', opts.chosen.providerId, opts.chosen.resolvedModel,
  );
  const providerId = opts.chosen.providerId ?? opts.engineService?.configStore.getActiveClaudeProvider()?.id;
  return { ...(providerId ? { providerId } : {}), ...(extraEnv ? { extraEnv } : {}) };
}

function resolveHarnessEnvAndIsolation(opts: {
  readonly harness: HarnessId;
  readonly chosen: ChosenModelResult;
  readonly engineService?: EngineService;
  readonly accountId?: string | null;
  readonly resolveAgyIsolation?: boolean;
  readonly hasExplicitProvider?: boolean;
}): HarnessEnvResult {
  return opts.harness === 'agy' ? resolveAgyEnvAndIsolation(opts) : resolveClaudeEnvAndIsolation(opts);
}

function determineTargetHarness(
  input: ResolveManagedHarnessModelInput,
  explicitProviderId: string | undefined,
  effectiveModelOrRoute: string | null,
  isSourceAvailable?: SmartRouteSourceAvailabilityCheck,
  getSourceMetrics?: SmartRouteSourceMetricsResolver,
): HarnessId {
  if (input.harness) return input.harness;
  const fromProvider = inferHarnessFromProviderId(explicitProviderId, input.engineService);
  if (fromProvider) return fromProvider;
  const fallbackHarness: HarnessId = input.parentPartner?.defaultHarness ?? 'claude-code';
  return resolveHarnessForModel(
    effectiveModelOrRoute, undefined, input.cachedCatalog?.models, fallbackHarness, input.smartRoutes, isSourceAvailable, getSourceMetrics,
  );
}

export function resolveManagedHarnessModelAndEnv(input: ResolveManagedHarnessModelInput): ResolvedManagedHarnessModel {
  const parsedModel = parseModelInput(input.model, input.engineService);
  const routeModelId = normalizeRouteModelId(input.routeId) ?? parsedModel.routeModelId;
  const effectiveModel = parsedModel.model;
  const explicitProviderId = normalizeOptionalString(input.providerId) ?? parsedModel.providerId;
  const requestedModel = normalizeExplicitModel(input.model) ?? routeModelId ?? null;
  const effectiveModelOrRoute = routeModelId ?? effectiveModel ?? null;

  const isSourceAvailable = createManagedRouteSourceAvailabilityChecker(input.engineService);
  const getSourceMetrics = createEngineRouteSourceMetricsResolver(input.engineService);
  const harness = determineTargetHarness(input, explicitProviderId, effectiveModelOrRoute, isSourceAvailable, getSourceMetrics);

  const chosen = resolveModelChoice({
    harness,
    explicitHarness: input.harness,
    routeModelId,
    effectiveModel,
    explicitProviderId,
    input,
    isSourceAvailable,
    getSourceMetrics,
  });
  assertClaudeHarnessAvailableForOpen({
    harness,
    providerId: chosen.providerId,
    engineService: input.engineService,
    enforceClaudeAvailability: input.enforceClaudeAvailability,
  });
  const envResult = resolveHarnessEnvAndIsolation({
    harness,
    chosen,
    engineService: input.engineService,
    accountId: input.accountId,
    resolveAgyIsolation: input.resolveAgyIsolation,
    hasExplicitProvider: Boolean(explicitProviderId),
  });
  const binaryPathOverride = input.engineService?.getBinaryPathOverride(harness);

  return {
    harness,
    requestedModel,
    resolvedModel: chosen.resolvedModel,
    modelSource: chosen.modelSource,
    ...envResult,
    ...(binaryPathOverride ? { binaryPathOverride } : {}),
  };
}
