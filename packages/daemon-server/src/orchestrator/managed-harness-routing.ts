/**
 * Purpose: Provider-disambiguated model, Smart Route, and isolation env resolution for ManagedHarnessManager.
 * Context: Supports AGY API vs OAuth account pinning, multi-provider Claude routing, and `<providerId>:<modelId>` / `route:<id>` normalization.
 * Exports/Usage: Export resolveManagedHarnessModelAndEnv, createManagedRouteSourceAvailabilityChecker, and resolution DTO types.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), @multiagent/agent-bridge, ../contracts.ts, ../engines/*.
 */
import type { EffortLevel, HarnessId } from '@multiagent/agent-bridge/contracts';
import type {
  ManagedHarnessModelResolutionKind,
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
  type AgyRuntimeIsolationResult,
} from '../engines/model-harness-router.ts';
import {
  extractSmartRouteId,
  isSmartRouteModelId,
  resolveSmartRouteTarget,
  type SmartRouteSourceAvailabilityCheck,
  type SmartRouteSourceMetricsResolver,
} from '../engines/smart-route-resolver.ts';
import type { ResolvedManagedPartnerDefinition } from './managed-harness-partner-resolver.ts';
import {
  normalizeExplicitModel,
  resolveClaudeSlotChoice,
  resolveDirectModelTargetHarness,
  resolveFallbackHarness,
  resolveInheritedFallbackCandidate,
  type ChosenModelResult,
} from './managed-harness-route-candidates.ts';

const PROVIDER_PREFIX_RE = /^[a-zA-Z0-9._-]+$/;

export interface ResolvedManagedHarnessModel {
  readonly harness: HarnessId;
  readonly requestedModel: string | null;
  readonly resolvedModel: string;
  readonly modelSource: ManagedHarnessModelSource;
  readonly modelResolutionKind?: ManagedHarnessModelResolutionKind;
  readonly routeId?: string;
  readonly routeSourceKey?: string;
  readonly providerId?: string;
  readonly effortLevel?: EffortLevel;
  readonly extraEnv?: Record<string, string>;
  readonly agyAccountId?: string;
  readonly geminiDir?: string;
  readonly appDataDir?: string;
  readonly binaryPathOverride?: string;
}

export type ManagedHarnessModelResolution = ResolvedManagedHarnessModel;

export interface ResolveManagedHarnessModelInput {
  readonly parentHarness?: HarnessId;
  readonly parentConfig?: { readonly modelOverride?: string };
  readonly harness?: HarnessId;
  readonly model?: string | null;
  readonly providerId?: string | null;
  readonly routeId?: string | null;
  readonly accountId?: string | null;
  readonly targetPartner?: ResolvedManagedPartnerDefinition | null;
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
    const provider = engineService.getStoredAgyApiProvider?.(source.providerId);
    return Boolean(provider && provider.enabled && provider.apiKey.trim());
  }
  return typeof engineService.hasReadyAgyCredential === 'function' ? engineService.hasReadyAgyCredential() : true;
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

function buildRouteAvailabilityFilter(
  explicitHarness?: HarnessId,
  isSourceAvailable?: SmartRouteSourceAvailabilityCheck,
): SmartRouteSourceAvailabilityCheck | undefined {
  if (!explicitHarness) return isSourceAvailable;
  return (source) => source.engine === explicitHarness && (!isSourceAvailable || isSourceAvailable(source));
}

function pickRouteOptionalFields(
  routeModelId: string,
  target: ReturnType<typeof resolveSmartRouteTarget>,
  explicitProviderId?: string,
): Partial<Pick<ChosenModelResult, 'routeId' | 'routeSourceKey' | 'providerId' | 'effortLevel'>> {
  const providerId = explicitProviderId ?? target?.providerId;
  const routeId = target?.routeId ?? extractSmartRouteId(routeModelId) ?? undefined;
  return {
    ...(routeId ? { routeId } : {}),
    ...(target?.sourceKey ? { routeSourceKey: target.sourceKey } : {}),
    ...(providerId ? { providerId } : {}),
    ...(target?.effortLevel ? { effortLevel: target.effortLevel } : {}),
  };
}

function toExplicitRouteResult(
  routeModelId: string,
  target: ReturnType<typeof resolveSmartRouteTarget>,
  opts: {
    readonly explicitHarness?: HarnessId;
    readonly effectiveModel?: string;
    readonly explicitProviderId?: string;
    readonly fallbackHarness: HarnessId;
  },
): ChosenModelResult {
  return {
    harness: target?.engine ?? opts.explicitHarness ?? opts.fallbackHarness,
    resolvedModel: target?.modelId ?? opts.effectiveModel ?? routeModelId,
    modelSource: 'explicit',
    modelResolutionKind: 'routed',
    ...pickRouteOptionalFields(routeModelId, target, opts.explicitProviderId),
  };
}

function resolveExplicitRouteChoice(opts: {
  readonly routeModelId: string;
  readonly explicitHarness?: HarnessId;
  readonly effectiveModel?: string;
  readonly explicitProviderId?: string;
  readonly fallbackHarness: HarnessId;
  readonly smartRoutes: readonly SmartRouteRecord[];
  readonly isSourceAvailable?: SmartRouteSourceAvailabilityCheck;
  readonly getSourceMetrics?: SmartRouteSourceMetricsResolver;
}): ChosenModelResult {
  const target = resolveSmartRouteTarget(
    opts.routeModelId, opts.smartRoutes, undefined,
    buildRouteAvailabilityFilter(opts.explicitHarness, opts.isSourceAvailable), opts.getSourceMetrics,
  );
  if (opts.explicitHarness && !target) {
    throw new Error(`Smart Route "${opts.routeModelId}" has no available source for harness "${opts.explicitHarness}".`);
  }
  return toExplicitRouteResult(opts.routeModelId, target, opts);
}

function resolveExplicitDirectChoice(opts: {
  readonly effectiveModel: string;
  readonly explicitHarness?: HarnessId;
  readonly explicitProviderId?: string;
  readonly fallbackHarness: HarnessId;
  readonly input: ResolveManagedHarnessModelInput;
  readonly isSourceAvailable?: SmartRouteSourceAvailabilityCheck;
  readonly getSourceMetrics?: SmartRouteSourceMetricsResolver;
}): ChosenModelResult {
  const harness = opts.explicitHarness ?? resolveDirectModelTargetHarness({
    model: opts.effectiveModel,
    fallbackHarness: opts.fallbackHarness,
    smartRoutes: opts.input.smartRoutes,
    catalogModels: opts.input.cachedCatalog?.models,
    engineService: opts.input.engineService,
    isSourceAvailable: opts.isSourceAvailable,
    getSourceMetrics: opts.getSourceMetrics,
  });
  return {
    harness,
    resolvedModel: opts.effectiveModel,
    modelSource: 'explicit',
    modelResolutionKind: 'direct',
    ...(opts.explicitProviderId ? { providerId: opts.explicitProviderId } : {}),
  };
}

function resolveManagedChoice(opts: {
  readonly routeModelId?: string;
  readonly effectiveModel?: string;
  readonly explicitProviderId?: string;
  readonly input: ResolveManagedHarnessModelInput;
  readonly isSourceAvailable?: SmartRouteSourceAvailabilityCheck;
  readonly getSourceMetrics?: SmartRouteSourceMetricsResolver;
}): ChosenModelResult {
  const explicitHarness = opts.input.harness ?? inferHarnessFromProviderId(opts.explicitProviderId, opts.input.engineService);
  const fallbackHarness = resolveFallbackHarness({
    targetPartner: opts.input.targetPartner, parentPartner: opts.input.parentPartner,
    settings: opts.input.settings, engineService: opts.input.engineService,
    enforceClaudeAvailability: opts.input.enforceClaudeAvailability,
  });
  if (opts.routeModelId) {
    return resolveExplicitRouteChoice({
      routeModelId: opts.routeModelId, explicitHarness, effectiveModel: opts.effectiveModel,
      explicitProviderId: opts.explicitProviderId, fallbackHarness, smartRoutes: opts.input.smartRoutes,
      isSourceAvailable: opts.isSourceAvailable, getSourceMetrics: opts.getSourceMetrics,
    });
  }
  if (opts.effectiveModel) {
    return resolveExplicitDirectChoice({
      effectiveModel: opts.effectiveModel, explicitHarness, explicitProviderId: opts.explicitProviderId,
      fallbackHarness, input: opts.input, isSourceAvailable: opts.isSourceAvailable, getSourceMetrics: opts.getSourceMetrics,
    });
  }
  if (explicitHarness === 'claude-code' && opts.explicitProviderId) {
    const explicitSlot = resolveClaudeSlotChoice('claude-code', opts.explicitProviderId, opts.input.engineService);
    if (explicitSlot) return explicitSlot;
  }
  return resolveInheritedFallbackCandidate({
    parentHarness: opts.input.parentHarness, parentModel: opts.input.parentConfig?.modelOverride,
    explicitHarness, explicitProviderId: opts.explicitProviderId, targetPartner: opts.input.targetPartner,
    parentPartner: opts.input.parentPartner, settings: opts.input.settings, smartRoutes: opts.input.smartRoutes,
    engineService: opts.input.engineService, cachedCatalog: opts.input.cachedCatalog,
    enforceClaudeAvailability: opts.input.enforceClaudeAvailability,
    isSourceAvailable: opts.isSourceAvailable, getSourceMetrics: opts.getSourceMetrics,
    parseModel: (raw) => parseModelInput(raw, opts.input.engineService),
    inferProviderHarness: (pid) => inferHarnessFromProviderId(pid, opts.input.engineService),
  });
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
  const isolation = resolveAgyRuntimeIsolation({
    harness: 'agy',
    providerId: chosenProvider,
    engineService,
  });
  if (!apiEnv && !isolation.extraEnv) {
    const fallbackEnv = engineService?.getExtraEnv('agy');
    return buildAgyIsolationOutput(chosenProvider, fallbackEnv ? { ...isolation, extraEnv: fallbackEnv } : isolation);
  }
  return buildAgyIsolationOutput(chosenProvider, isolation);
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

function activeClaudeProviderId(service?: EngineService) {
  return service?.configStore.getActiveClaudeProvider()?.id;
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
  const providerId = opts.chosen.providerId ?? activeClaudeProviderId(opts.engineService);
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

function requestedManagedModel(model: ResolveManagedHarnessModelInput['model'], routeModelId?: string | null) {
  return normalizeExplicitModel(model) ?? routeModelId ?? null;
}

export function resolveManagedHarnessModelAndEnv(input: ResolveManagedHarnessModelInput): ResolvedManagedHarnessModel {
  const parsedModel = parseModelInput(input.model, input.engineService);
  const routeModelId = normalizeRouteModelId(input.routeId) ?? parsedModel.routeModelId;
  const effectiveModel = parsedModel.model;
  const explicitProviderId = normalizeOptionalString(input.providerId) ?? parsedModel.providerId;
  const requestedModel = requestedManagedModel(input.model, routeModelId);

  const isSourceAvailable = createManagedRouteSourceAvailabilityChecker(input.engineService);
  const getSourceMetrics = createEngineRouteSourceMetricsResolver(input.engineService);
  const chosen = resolveManagedChoice({
    routeModelId,
    effectiveModel,
    explicitProviderId,
    input,
    isSourceAvailable,
    getSourceMetrics,
  });
  const harness = chosen.harness;
  assertClaudeHarnessAvailableForOpen({
    harness,
    providerId: chosen.providerId,
    routingModel: routeModelId ?? effectiveModel,
    catalogModels: input.cachedCatalog?.models,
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
    modelResolutionKind: chosen.modelResolutionKind,
    ...(chosen.routeId ? { routeId: chosen.routeId } : {}),
    ...(chosen.routeSourceKey ? { routeSourceKey: chosen.routeSourceKey } : {}),
    ...(chosen.effortLevel ? { effortLevel: chosen.effortLevel } : {}),
    ...envResult,
    ...(binaryPathOverride ? { binaryPathOverride } : {}),
  };
}
