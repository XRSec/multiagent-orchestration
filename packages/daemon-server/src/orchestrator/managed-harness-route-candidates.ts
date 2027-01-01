/**
 * Purpose: Pure candidate, Smart Route, and partner/workbench/provider-slot fallback helpers for managed-harness-routing.ts.
 * Context: Keeps managed-harness-routing.ts <= 500 lines while unifying partner defaults, passive/aux/startup precedence, and direct vs routed provenance.
 * Exports/Usage: Export ChosenModelResult, resolveFallbackHarness, resolveDirectModelTargetHarness, resolveTargetPartnerCandidate, resolveInheritedFallbackCandidate, and helpers.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), @multiagent/agent-bridge, ../contracts.ts, ../engines/*.
 */
import { isModelValidForHarness } from '@multiagent/agent-bridge';
import type { EffortLevel, HarnessId } from '@multiagent/agent-bridge/contracts';
import type {
  CatalogModelEntry,
  ManagedHarnessModelResolutionKind,
  ManagedHarnessModelSource,
  ModelsCatalogResponse,
  RegisteredPartnerRecord,
  SmartRouteRecord,
  WorkbenchSettings,
} from '../contracts.ts';
import { isExplicitClaudeModelId } from '../engines/claude-availability-guard.ts';
import type { EngineService } from '../engines/engine-service.ts';
import { resolveHarnessForModel } from '../engines/model-harness-router.ts';
import {
  isSmartRouteModelId,
  resolveSmartRouteTarget,
  type SmartRouteSourceAvailabilityCheck,
  type SmartRouteSourceMetricsResolver,
} from '../engines/smart-route-resolver.ts';
import type { ResolvedManagedPartnerDefinition } from './managed-harness-partner-resolver.ts';

export const DEFAULT_CLAUDE_MODEL = 'inherit';
export const DEFAULT_AGY_MODEL = 'gemini-2.5-pro';

export interface ChosenModelResult {
  readonly harness: HarnessId;
  readonly resolvedModel: string;
  readonly modelSource: ManagedHarnessModelSource;
  readonly modelResolutionKind: ManagedHarnessModelResolutionKind;
  readonly routeId?: string;
  readonly routeSourceKey?: string;
  readonly providerId?: string;
  readonly effortLevel?: EffortLevel;
}

export interface ParsedModelInputLike {
  readonly routeModelId?: string;
  readonly providerId?: string;
  readonly model?: string;
}

export interface FallbackCandidateContext {
  readonly parentHarness?: HarnessId;
  readonly parentModel?: string;
  readonly explicitHarness?: HarnessId;
  readonly explicitProviderId?: string;
  readonly targetPartner?: ResolvedManagedPartnerDefinition | null;
  readonly parentPartner?: RegisteredPartnerRecord;
  readonly settings?: WorkbenchSettings;
  readonly smartRoutes: readonly SmartRouteRecord[];
  readonly engineService?: EngineService;
  readonly cachedCatalog?: ModelsCatalogResponse;
  readonly enforceClaudeAvailability?: boolean;
  readonly isSourceAvailable?: SmartRouteSourceAvailabilityCheck;
  readonly getSourceMetrics?: SmartRouteSourceMetricsResolver;
  readonly parseModel: (rawModel?: string | null) => ParsedModelInputLike;
  readonly inferProviderHarness: (providerId?: string) => HarnessId | undefined;
}

export function normalizeExplicitModel(value?: string | null): string | undefined {
  const trimmed = value?.trim();
  return trimmed && trimmed.length > 0 && trimmed.toLowerCase() !== 'inherit' ? trimmed : undefined;
}

export function isHarnessEligible(
  harness: HarnessId,
  engineService?: EngineService,
  enforceClaudeAvailability?: boolean,
): boolean {
  if (!engineService || enforceClaudeAvailability === false) return true;
  if (harness === 'claude-code') {
    return typeof engineService.isClaudeHarnessAvailable === 'function'
      ? engineService.isClaudeHarnessAvailable()
      : true;
  }
  return typeof engineService.hasReadyAgyCredential === 'function'
    ? engineService.hasReadyAgyCredential()
    : true;
}

function isTargetPartnerPinned(targetPartner?: ResolvedManagedPartnerDefinition | null): boolean {
  if (!targetPartner) return false;
  if (normalizeExplicitModel(targetPartner.defaultModel)) return true;
  return Object.values(targetPartner.harnessModels ?? {}).some((m) => Boolean(normalizeExplicitModel(m)));
}

export function resolveFallbackHarness(opts: {
  readonly targetPartner?: ResolvedManagedPartnerDefinition | null;
  readonly parentPartner?: RegisteredPartnerRecord;
  readonly settings?: WorkbenchSettings;
  readonly engineService?: EngineService;
  readonly enforceClaudeAvailability?: boolean;
}): HarnessId {
  const pinned = isTargetPartnerPinned(opts.targetPartner);
  const target = opts.targetPartner?.defaultHarness;
  const parent = opts.parentPartner?.defaultHarness;
  const fallback = opts.settings?.defaultHarness;
  const preferred = pinned ? [target, parent, fallback] : [parent, fallback, target];
  const raw: Array<HarnessId | undefined> = [...preferred, 'agy', 'claude-code'];
  const candidates = new Set(raw.filter((item): item is HarnessId => Boolean(item)));
  for (const cand of candidates) {
    if (isHarnessEligible(cand, opts.engineService, opts.enforceClaudeAvailability)) return cand;
  }
  return candidates.values().next().value ?? 'agy';
}

export function resolveDirectModelTargetHarness(opts: {
  readonly model: string;
  readonly fallbackHarness: HarnessId;
  readonly smartRoutes: readonly SmartRouteRecord[];
  readonly catalogModels?: readonly CatalogModelEntry[];
  readonly engineService?: EngineService;
  readonly isSourceAvailable?: SmartRouteSourceAvailabilityCheck;
  readonly getSourceMetrics?: SmartRouteSourceMetricsResolver;
}): HarnessId {
  const fromCatalog = resolveHarnessForModel(
    opts.model,
    undefined,
    opts.catalogModels,
    opts.fallbackHarness,
    opts.smartRoutes,
    opts.isSourceAvailable,
    opts.getSourceMetrics,
  );
  if (opts.catalogModels?.some((entry) => entry.id === opts.model)) {
    return fromCatalog;
  }
  const claudeProviders = opts.engineService?.configStore?.getConfig().claudeProviders;
  if (isExplicitClaudeModelId(opts.model, opts.catalogModels, claudeProviders)) {
    return 'claude-code';
  }
  if (!isModelValidForHarness(opts.model, 'claude-code') && isModelValidForHarness(opts.model, 'agy')) {
    return 'agy';
  }
  return fromCatalog;
}

function preferredSlotModel(slots?: { subagentModel?: string; defaultModel?: string }) {
  return slots?.subagentModel?.trim() || slots?.defaultModel?.trim();
}

export function resolveClaudeSlotChoice(
  harness: HarnessId,
  providerId: string | undefined,
  engineService: EngineService | undefined,
): ChosenModelResult | null {
  if (harness !== 'claude-code' || !engineService?.configStore) return null;
  const cfg = engineService.configStore.getConfig();
  const provider = providerId
    ? cfg.claudeProviders.find((p) => p.id === providerId)
    : engineService.configStore.getActiveClaudeProvider();
  const slotModel = preferredSlotModel(provider?.modelSlots);
  if (!slotModel) return null;
  return {
    harness: 'claude-code',
    resolvedModel: slotModel,
    modelSource: 'provider-slot',
    modelResolutionKind: 'direct',
    ...(provider?.id ? { providerId: provider.id } : {}),
  };
}

export function resolveFallbackAgyModel(catalog?: ModelsCatalogResponse): string {
  const entry = catalog?.models.find((m: CatalogModelEntry) => m.engine === 'agy' && m.enabled !== false);
  return entry?.id ?? DEFAULT_AGY_MODEL;
}

export function resolveHarnessDefaultChoice(
  harness: HarnessId,
  explicitProviderId: string | undefined,
  cachedCatalog?: ModelsCatalogResponse,
  engineService?: EngineService,
): ChosenModelResult {
  if (harness === 'claude-code') {
    const slot = resolveClaudeSlotChoice('claude-code', explicitProviderId, engineService);
    if (slot) return slot;
    return {
      harness: 'claude-code',
      resolvedModel: DEFAULT_CLAUDE_MODEL,
      modelSource: 'harness-default',
      modelResolutionKind: 'direct',
      ...(explicitProviderId ? { providerId: explicitProviderId } : {}),
    };
  }
  return {
    harness,
    resolvedModel: resolveFallbackAgyModel(cachedCatalog),
    modelSource: 'harness-default',
    modelResolutionKind: 'direct',
    ...(explicitProviderId ? { providerId: explicitProviderId } : {}),
  };
}

function resolveRouteCandidate(opts: {
  readonly rawCandidate: string;
  readonly harnessFilter?: HarnessId;
  readonly explicitProviderId?: string;
  readonly modelSource: ManagedHarnessModelSource;
  readonly ctx: FallbackCandidateContext;
}): ChosenModelResult | null {
  const check: SmartRouteSourceAvailabilityCheck | undefined = opts.harnessFilter
    ? (source) => source.engine === opts.harnessFilter && (!opts.ctx.isSourceAvailable || opts.ctx.isSourceAvailable(source))
    : opts.ctx.isSourceAvailable;
  const target = resolveSmartRouteTarget(
    opts.rawCandidate,
    opts.ctx.smartRoutes,
    undefined,
    check,
    opts.ctx.getSourceMetrics,
  );
  if (!target) return null;
  if (opts.harnessFilter && target.engine !== opts.harnessFilter) return null;
  const providerId = opts.explicitProviderId ?? target.providerId;
  return {
    harness: target.engine,
    resolvedModel: target.modelId,
    modelSource: opts.modelSource,
    modelResolutionKind: 'routed',
    routeId: target.routeId,
    routeSourceKey: target.sourceKey,
    ...(providerId ? { providerId } : {}),
    ...(target.effortLevel ? { effortLevel: target.effortLevel } : {}),
  };
}

function resolveLockedHarnessDirectCandidate(opts: {
  readonly model: string;
  readonly lockedHarness: HarnessId;
  readonly parsedProviderId?: string;
  readonly explicitProviderId?: string;
  readonly modelSource: ManagedHarnessModelSource;
  readonly allowAnyDirectOnHarness: boolean;
  readonly ctx: FallbackCandidateContext;
}): ChosenModelResult | null {
  const fromProvider = opts.ctx.inferProviderHarness(opts.parsedProviderId);
  if (fromProvider && fromProvider !== opts.lockedHarness) return null;
  if (!opts.allowAnyDirectOnHarness && !isModelValidForHarness(opts.model, opts.lockedHarness)) return null;
  const providerId = opts.explicitProviderId ?? opts.parsedProviderId;
  return {
    harness: opts.lockedHarness,
    resolvedModel: opts.model,
    modelSource: opts.modelSource,
    modelResolutionKind: 'direct',
    ...(providerId ? { providerId } : {}),
  };
}

function resolveUnlockedDirectCandidate(opts: {
  readonly model: string;
  readonly preferredHarness: HarnessId;
  readonly parsedProviderId?: string;
  readonly explicitProviderId?: string;
  readonly modelSource: ManagedHarnessModelSource;
  readonly ctx: FallbackCandidateContext;
}): ChosenModelResult {
  const providerId = opts.explicitProviderId ?? opts.parsedProviderId;
  const targetHarness = opts.ctx.inferProviderHarness(opts.parsedProviderId) ?? resolveDirectModelTargetHarness({
    model: opts.model,
    fallbackHarness: opts.preferredHarness,
    smartRoutes: opts.ctx.smartRoutes,
    catalogModels: opts.ctx.cachedCatalog?.models,
    engineService: opts.ctx.engineService,
    isSourceAvailable: opts.ctx.isSourceAvailable,
    getSourceMetrics: opts.ctx.getSourceMetrics,
  });
  return {
    harness: targetHarness,
    resolvedModel: opts.model,
    modelSource: opts.modelSource,
    modelResolutionKind: 'direct',
    ...(providerId ? { providerId } : {}),
  };
}

function resolveDirectCandidate(opts: {
  readonly rawCandidate: string;
  readonly preferredHarness: HarnessId;
  readonly lockedHarness?: HarnessId;
  readonly explicitProviderId?: string;
  readonly modelSource: ManagedHarnessModelSource;
  readonly allowAnyDirectOnHarness: boolean;
  readonly ctx: FallbackCandidateContext;
}): ChosenModelResult | null {
  const parsed = opts.ctx.parseModel(opts.rawCandidate);
  if (parsed.routeModelId) {
    return resolveRouteCandidate({
      rawCandidate: parsed.routeModelId,
      harnessFilter: opts.lockedHarness,
      explicitProviderId: opts.explicitProviderId,
      modelSource: opts.modelSource,
      ctx: opts.ctx,
    });
  }
  const model = parsed.model;
  if (!model) return null;
  if (opts.lockedHarness) {
    return resolveLockedHarnessDirectCandidate({
      model,
      lockedHarness: opts.lockedHarness,
      parsedProviderId: parsed.providerId,
      explicitProviderId: opts.explicitProviderId,
      modelSource: opts.modelSource,
      allowAnyDirectOnHarness: opts.allowAnyDirectOnHarness,
      ctx: opts.ctx,
    });
  }
  return resolveUnlockedDirectCandidate({
    model,
    preferredHarness: opts.preferredHarness,
    parsedProviderId: parsed.providerId,
    explicitProviderId: opts.explicitProviderId,
    modelSource: opts.modelSource,
    ctx: opts.ctx,
  });
}

function collectLockedPartnerCandidateSpecs(
  partner: ResolvedManagedPartnerDefinition,
  lockedHarness: HarnessId,
): Array<{ readonly raw: string; readonly harnessHint: HarnessId; readonly fromHarnessMap: boolean }> {
  const specs: Array<{ readonly raw: string; readonly harnessHint: HarnessId; readonly fromHarnessMap: boolean }> = [];
  const mapped = normalizeExplicitModel(partner.harnessModels?.[lockedHarness]);
  if (mapped) specs.push({ raw: mapped, harnessHint: lockedHarness, fromHarnessMap: true });
  const def = normalizeExplicitModel(partner.defaultModel);
  if (def && (partner.defaultHarness === lockedHarness || isModelValidForHarness(def, lockedHarness))) {
    specs.push({ raw: def, harnessHint: lockedHarness, fromHarnessMap: false });
  }
  return specs;
}

function collectPartnerCandidateSpecs(
  partner: ResolvedManagedPartnerDefinition,
  preferredHarness: HarnessId,
  lockedHarness?: HarnessId,
): Array<{ readonly raw: string; readonly harnessHint: HarnessId; readonly fromHarnessMap: boolean }> {
  if (lockedHarness) return collectLockedPartnerCandidateSpecs(partner, lockedHarness);
  const specs: Array<{ readonly raw: string; readonly harnessHint: HarnessId; readonly fromHarnessMap: boolean }> = [];
  const mappedPreferred = normalizeExplicitModel(partner.harnessModels?.[preferredHarness]);
  if (mappedPreferred) specs.push({ raw: mappedPreferred, harnessHint: preferredHarness, fromHarnessMap: true });
  const def = normalizeExplicitModel(partner.defaultModel);
  if (def) specs.push({ raw: def, harnessHint: partner.defaultHarness ?? preferredHarness, fromHarnessMap: false });
  for (const h of ['agy', 'claude-code'] as const) {
    const other = h === preferredHarness ? undefined : normalizeExplicitModel(partner.harnessModels?.[h]);
    if (other) specs.push({ raw: other, harnessHint: h, fromHarnessMap: true });
  }
  return specs;
}

export function resolveTargetPartnerCandidate(
  ctx: FallbackCandidateContext,
  preferredHarness: HarnessId,
): ChosenModelResult | null {
  const partner = ctx.targetPartner;
  if (!partner) return null;
  for (const spec of collectPartnerCandidateSpecs(partner, preferredHarness, ctx.explicitHarness)) {
    const hit = resolveDirectCandidate({
      rawCandidate: spec.raw,
      preferredHarness: spec.harnessHint,
      lockedHarness: ctx.explicitHarness,
      explicitProviderId: ctx.explicitProviderId,
      modelSource: 'partner-passive',
      allowAnyDirectOnHarness: spec.fromHarnessMap || partner.defaultHarness === ctx.explicitHarness,
      ctx,
    });
    if (hit) return hit;
  }
  return null;
}

function resolveParentPassiveCandidate(
  ctx: FallbackCandidateContext,
  preferredHarness: HarnessId,
): ChosenModelResult | null {
  const passive = ctx.parentPartner?.passiveModels;
  if (!passive) return null;
  const targetHarness = ctx.explicitHarness ?? preferredHarness;
  const raw = normalizeExplicitModel(passive[targetHarness]);
  if (!raw) return null;
  return resolveDirectCandidate({
    rawCandidate: raw,
    preferredHarness: targetHarness,
    lockedHarness: ctx.explicitHarness,
    explicitProviderId: ctx.explicitProviderId,
    modelSource: 'partner-passive',
    allowAnyDirectOnHarness: false,
    ctx,
  });
}

function resolveWorkbenchRouteOrPassive(
  ctx: FallbackCandidateContext,
  preferredHarness: HarnessId,
  inherited: boolean,
): ChosenModelResult | null {
  const settings = ctx.settings;
  if (!settings) return null;
  const filters = !ctx.explicitHarness && inherited && ctx.parentHarness
    ? [preferredHarness, undefined] : [ctx.explicitHarness];
  for (const raw of [settings.defaultAuxModel, settings.defaultStartupModel]) {
    const rawCandidate = normalizeExplicitModel(raw);
    if (!rawCandidate || !isSmartRouteModelId(rawCandidate)) continue;
    for (const harnessFilter of filters) {
      const hit = resolveRouteCandidate({
        rawCandidate, harnessFilter, explicitProviderId: ctx.explicitProviderId,
        modelSource: 'workbench-default', ctx,
      });
      if (hit) return hit;
    }
  }
  return resolveWorkbenchPassive(ctx, preferredHarness);
}

function resolveWorkbenchPassive(ctx: FallbackCandidateContext, preferredHarness: HarnessId) {
  const rawCandidate = normalizeExplicitModel(ctx.settings?.defaultPassiveModels?.[preferredHarness]);
  if (!rawCandidate) return null;
  return resolveDirectCandidate({
    rawCandidate, preferredHarness, lockedHarness: ctx.explicitHarness,
    explicitProviderId: ctx.explicitProviderId, modelSource: 'workbench-default',
    allowAnyDirectOnHarness: false, ctx,
  });
}

function resolveWorkbenchDirectAuxOrStartup(
  ctx: FallbackCandidateContext,
  preferredHarness: HarnessId,
): ChosenModelResult | null {
  const settings = ctx.settings;
  if (!settings) return null;
  for (const raw of [settings.defaultAuxModel, settings.defaultStartupModel]) {
    const trimmed = normalizeExplicitModel(raw);
    if (!trimmed || isSmartRouteModelId(trimmed)) continue;
    const hit = resolveDirectCandidate({
      rawCandidate: trimmed,
      preferredHarness,
      lockedHarness: ctx.explicitHarness,
      explicitProviderId: ctx.explicitProviderId,
      modelSource: 'workbench-default',
      allowAnyDirectOnHarness: false,
      ctx,
    });
    if (hit) return hit;
  }
  return null;
}

export function resolveInheritedFallbackCandidate(ctx: FallbackCandidateContext): ChosenModelResult {
  const inherited = !isTargetPartnerPinned(ctx.targetPartner);
  if (inherited && ctx.parentModel && isSmartRouteModelId(ctx.parentModel)) {
    const route = resolveRouteCandidate({ rawCandidate: ctx.parentModel, harnessFilter: ctx.explicitHarness,
      explicitProviderId: ctx.explicitProviderId, modelSource: 'workbench-default', ctx });
    if (route) return route;
  }
  const preferredHarness = ctx.explicitHarness ?? (inherited ? ctx.parentHarness : undefined) ?? resolveFallbackHarness({
    targetPartner: ctx.targetPartner,
    parentPartner: ctx.parentPartner,
    settings: ctx.settings,
    engineService: ctx.engineService,
    enforceClaudeAvailability: ctx.enforceClaudeAvailability,
  });
  return resolvePreferredCandidate(ctx, preferredHarness, inherited);
}

function resolvePreferredCandidate(ctx: FallbackCandidateContext, preferredHarness: HarnessId, inherited: boolean): ChosenModelResult {
  const partnerHit = resolveTargetPartnerCandidate(ctx, preferredHarness);
  if (partnerHit) return partnerHit;
  const passiveHit = resolveParentPassiveCandidate(ctx, preferredHarness);
  if (passiveHit) return passiveHit;
  const wbPriority = resolveWorkbenchRouteOrPassive(ctx, preferredHarness, inherited);
  if (wbPriority) return wbPriority;
  if (preferredHarness === 'claude-code' && !ctx.explicitProviderId) {
    const slot = resolveClaudeSlotChoice('claude-code', undefined, ctx.engineService);
    if (slot) return slot;
  }
  const directContext = inherited && ctx.parentHarness ? { ...ctx, explicitHarness: preferredHarness } : ctx;
  const wbDirect = resolveWorkbenchDirectAuxOrStartup(directContext, preferredHarness);
  if (wbDirect) return wbDirect;
  return resolveHarnessDefaultChoice(preferredHarness, ctx.explicitProviderId, ctx.cachedCatalog, ctx.engineService);
}
