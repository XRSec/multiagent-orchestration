/**
 * Purpose: Pre-lease model resolution, lease evaluation, and fresh-session account/route reselection helpers.
 * Context: Evaluates session lease before locking sticky AGY accounts or cached Smart Routes in scope-session-lifecycle.ts.
 * Exports/Usage: Export canReuseCachedScopeSession, prepareScopeSessionReselection, and resolvePreLeaseModelOverride.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), @multiagent/agent-bridge, ./agy-sticky-binding.ts, and ./session-lease-helper.ts.
 */
import { resolveScopedRuntimeConfig } from '../db/thread-runtime-config-store.ts';
import { isModelValidForHarness } from '@multiagent/agent-bridge';
import type { AgyModelFallbackNotice, CompiledPartnerArtifact, HarnessId } from '@multiagent/agent-bridge/contracts';
import type { ConversationRuntimeConfig, PartnerScopeSessionRecord, RegisteredPartnerRecord, SmartRouteRecord } from '../contracts.ts';
import type { EngineService } from '../engines/engine-service.ts';
import {
  createEngineRouteSourceAvailabilityChecker, resolveModelOrRouteSelection, resolveScopeRuntimeModelAndEnv,
} from '../engines/model-harness-router.ts';
import { isSmartRouteModelId, type ResolvedSmartRouteTarget } from '../engines/smart-route-resolver.ts';
import {
  clearPersistedStickyAgyBinding,
  evaluateStickyAgyAccountCompatibility,
  resolvePreservedScopeAgyModel,
  resolveStickyPreferredAgyAccountId,
  selectCompatibleFallbackAgyAccountId,
} from './agy-sticky-binding.ts';
import { resolveEffectiveRoutingModel } from './default-startup-route-helper.ts';
import type { SessionLaunchSpec } from './import-handoff-coordinator.ts';
import type { EnsureOrOpenScopeDeps } from './scope-session-lifecycle.ts';
import type { PooledScopeSession } from './scope-turn-handler.ts';
import { evaluatePartnerSessionLease, toLeaseCheckSessionInfo, type PartnerLeaseDecision } from './session-lease-helper.ts';

export interface PreparedScopeSessionReselection {
  readonly rawArtifact: CompiledPartnerArtifact;
  readonly partnerRecord: RegisteredPartnerRecord | undefined;
  readonly lease: PartnerLeaseDecision;
  readonly effectiveForceFresh: boolean;
  readonly stickyAccountInvalidated: boolean;
  readonly resolved: ReturnType<typeof resolveScopeRuntimeModelAndEnv>;
  readonly effectiveLaunchSpec: Partial<SessionLaunchSpec> | undefined;
  readonly modelFallbackNotice?: AgyModelFallbackNotice;
}

function isRouteTargetStillConfigured(
  smartRoutes: readonly SmartRouteRecord[],
  activeRoute: { readonly routeModelId: string; readonly target: ResolvedSmartRouteTarget },
): boolean {
  const routeId = activeRoute.routeModelId.replace(/^route:/i, '').trim();
  const route = smartRoutes.find((r) => r.id === routeId);
  if (!route) return false;
  return route.sources.some(
    (s) =>
      s.engine === activeRoute.target.engine &&
      s.modelId === activeRoute.target.modelId &&
      (!s.providerId || s.providerId === activeRoute.target.providerId),
  );
}

function canReusePreLeaseRoute(opts: Parameters<typeof resolvePreLeaseModelOverride>[0], candidate: string) {
  const isSourceAvailable = createEngineRouteSourceAvailabilityChecker(opts.engineService);
  return opts.activeRoute && opts.activeRoute.routeModelId === candidate
    && opts.activeRoute.target.engine === opts.harness
    && isRouteTargetStillConfigured(opts.smartRoutes, opts.activeRoute)
    && (!isSourceAvailable || isSourceAvailable(opts.activeRoute.target));
}

export function resolvePreLeaseModelOverride(opts: {
  readonly rawModelCandidate?: string;
  readonly harness: HarnessId;
  readonly smartRoutes: readonly SmartRouteRecord[];
  readonly activeRoute?: { readonly routeModelId: string; readonly target: ResolvedSmartRouteTarget };
  readonly engineService?: EngineService;
}): string | undefined {
  const candidate = opts.rawModelCandidate?.trim();
  if (!candidate) return undefined;
  if (!isSmartRouteModelId(candidate)) {
    return isModelValidForHarness(candidate, opts.harness) ? candidate : undefined;
  }
  const activeValid = canReusePreLeaseRoute(opts, candidate);
  if (activeValid) return opts.activeRoute!.target.modelId;
  return resolveModelOrRouteSelection(candidate, opts.smartRoutes, undefined, {
    explicitHarness: opts.harness, engineService: opts.engineService,
  })?.modelId;
}

function applyResolvedScopeOverrides(
  effectiveModel: string | undefined,
  effectiveConvConfig: ConversationRuntimeConfig | undefined,
  launchSpec: Partial<SessionLaunchSpec> | undefined,
) {
  const nextConvConfig = effectiveModel && effectiveConvConfig && effectiveConvConfig.modelOverride !== effectiveModel
    ? { ...effectiveConvConfig, modelOverride: effectiveModel } : effectiveConvConfig;
  const nextLaunchSpec = effectiveModel && effectiveModel !== launchSpec?.modelOverride
    ? { ...launchSpec, modelOverride: effectiveModel } : launchSpec;
  return { effectiveConvConfig: nextConvConfig, effectiveLaunchSpec: nextLaunchSpec };
}

export function canReuseCachedScopeSession(
  cached: PooledScopeSession | undefined,
  effectiveForceFresh: boolean,
  providerId: string | undefined,
  agyAccountId: string | undefined,
  effectiveModel: string | undefined,
  lease: PartnerLeaseDecision,
  stickyAccountInvalidated = false,
): cached is PooledScopeSession {
  return Boolean(
    !stickyAccountInvalidated && !effectiveForceFresh && cached && cached.providerId === providerId
      && cached.agyAccountId === agyAccountId && cached.modelOverride === effectiveModel
      && lease.action === 'reuse_hot_lease',
  );
}

function dispatchConfig(deps: EnsureOrOpenScopeDeps) {
  const { input } = deps;
  const config = resolveScopedRuntimeConfig(deps.store, input.conversationId, input.threadId);
  return input.dispatchLaunch ? { ...config, harness: input.harness,
    modelOverride: input.dispatchLaunch.model ?? config?.modelOverride,
    permissionMode: input.dispatchLaunch.permissionMode ?? config?.permissionMode } : config;
}

function selectBaseModel(deps: EnsureOrOpenScopeDeps, cached: PooledScopeSession | undefined, rawArtifact: CompiledPartnerArtifact) {
  const { input } = deps;
  const convConfig = dispatchConfig(deps);
  const partnerRecord = deps.store.getPartner(input.partnerId);
  const rawModel = resolveEffectiveRoutingModel({
    convModelOverride: convConfig?.modelOverride, launchModelOverride: deps.launchSpec?.modelOverride,
    partnerDefaultModel: partnerRecord?.defaultModel, defaultStartupModel: deps.defaultStartupModel,
  }) ?? rawArtifact.harnessModel;
  const preserved = resolvePreservedScopeAgyModel({
    harness: input.harness, rawModel, engineService: deps.engineService,
    previousModelId: input.previousModelId ?? (cached?.harness === 'agy' ? cached.modelOverride : undefined),
  });
  return { convConfig, partnerRecord, rawModel, preserved };
}

async function resolveBaseModelAndLease(params: {
  readonly deps: EnsureOrOpenScopeDeps;
  readonly effectiveCwd: string;
  readonly cached: PooledScopeSession | undefined;
  readonly persisted: PartnerScopeSessionRecord | undefined;
  readonly smartRoutes: readonly SmartRouteRecord[];
}) {
  const { deps, effectiveCwd, cached, persisted, smartRoutes } = params;
  const { input, scopeKey } = deps;
  const rawArtifact = deps.launchSpec?.artifact ?? (await deps.compilePartner(input.partnerId, input.harness, effectiveCwd));
  const { convConfig, partnerRecord, rawModel, preserved } = selectBaseModel(deps, cached, rawArtifact);
  const rawModelCandidate = preserved.effectiveModel ?? rawModel;
  const leaseModelOverride = resolvePreLeaseModelOverride({
    rawModelCandidate, harness: input.harness, smartRoutes,
    activeRoute: deps.activeRouteTargets.get(scopeKey), engineService: deps.engineService,
  });
  const isExplicitResume = Boolean(input.launchOverride?.resumeExternalSessionId);
  const allowIdleRollover = !isExplicitResume && deps.blackboardStore.getConversationDistillMode(input.conversationId) === 'auto';
  const lease = evaluatePartnerSessionLease({
    blackboardStore: deps.blackboardStore, conversationId: input.conversationId, threadId: input.threadId, partnerId: input.partnerId,
    cached: toLeaseCheckSessionInfo(cached), persisted, currentRuntimeEpochSha256: rawArtifact.snapshot.runtimeEpochSha256,
    harness: input.harness, effectiveCwd, permissionPolicy: deps.permissionPolicy, modelOverride: leaseModelOverride,
    rollover: deps.rollover, leasePolicy: deps.sessionLeasePolicy, allowIdleRollover,
  });
  return { rawArtifact, convConfig, partnerRecord, rawModel, preserved, rawModelCandidate, isExplicitResume, lease };
}

function isRouteCandidate(model?: string): model is string {
  return Boolean(model && isSmartRouteModelId(model));
}

function resolveActiveRouteForReselection(params: {
  readonly deps: EnsureOrOpenScopeDeps;
  readonly rawModelCandidate?: string;
  readonly smartRoutes: readonly SmartRouteRecord[];
  readonly effectiveForceFresh: boolean;
}): { readonly routeModelId: string; readonly target: ResolvedSmartRouteTarget } | undefined {
  const { deps, rawModelCandidate, smartRoutes, effectiveForceFresh } = params;
  const { input, scopeKey } = deps;
  const current = deps.activeRouteTargets.get(scopeKey);
  if (current && !isRouteTargetStillConfigured(smartRoutes, current)) {
    deps.activeRouteTargets.delete(scopeKey);
    return undefined;
  }
  if (!effectiveForceFresh || input.preserveActiveRoute) return current;
  if (isRouteCandidate(rawModelCandidate) && current?.target.engine === input.harness) {
    const fresh = resolveModelOrRouteSelection(rawModelCandidate, smartRoutes, undefined, {
      explicitHarness: input.harness, engineService: deps.engineService,
    });
    if (fresh && fresh.harness !== input.harness) return current;
  }
  deps.activeRouteTargets.delete(scopeKey);
  return undefined;
}

function resolvePriorStickyAccountId(
  cached: PooledScopeSession | undefined,
  persisted: PartnerScopeSessionRecord | undefined,
): string | undefined {
  if (cached?.agyAccountId) return cached.agyAccountId;
  return persisted?.harness === 'agy' ? (persisted.agyAccountId ?? undefined) : undefined;
}

function resolvePostSelectionCompatibleRuntime(params: {
  readonly deps: EnsureOrOpenScopeDeps;
  readonly rawModelCandidate?: string;
  readonly smartRoutes: readonly SmartRouteRecord[];
  readonly activeRoute?: { readonly routeModelId: string; readonly target: ResolvedSmartRouteTarget };
  readonly convConfig?: ConversationRuntimeConfig;
  readonly resolved: ReturnType<typeof resolveScopeRuntimeModelAndEnv>;
}) {
  const { deps, resolved } = params;
  const { input } = deps;
  const usesAgyPool = input.harness === 'agy' && (!resolved.providerId || resolved.providerId === 'antigravity-oauth');
  if (!usesAgyPool || input.preferredAgyAccountId || !resolved.agyAccountId) return resolved;

  const postCheck = evaluateStickyAgyAccountCompatibility({
    harness: 'agy', stickyAccountId: resolved.agyAccountId,
    effectiveModel: resolved.effectiveModel, engineService: deps.engineService,
  });
  if (postCheck.compatible || !postCheck.readyAccounts) return resolved;

  const fallbackId = selectCompatibleFallbackAgyAccountId({
    readyAccounts: postCheck.readyAccounts, defaultAccountId: postCheck.defaultAccountId,
    effectiveModel: resolved.effectiveModel,
  });
  if (!fallbackId || fallbackId === resolved.agyAccountId) return resolved;

  return resolveScopeRuntimeModelAndEnv({
    rawModelOverride: params.rawModelCandidate, harness: input.harness, smartRoutes: params.smartRoutes,
    activeRoute: params.activeRoute, convConfig: params.convConfig, engineService: deps.engineService,
    enforceClaudeAvailability: deps.enforceClaudeAvailability, preferredAgyAccountId: fallbackId,
  });
}

function resolveCompatibleScopeRuntime(params: {
  readonly deps: EnsureOrOpenScopeDeps;
  readonly rawModelCandidate?: string;
  readonly candidateModel?: string;
  readonly smartRoutes: readonly SmartRouteRecord[];
  readonly activeRoute?: { readonly routeModelId: string; readonly target: ResolvedSmartRouteTarget };
  readonly convConfig?: ConversationRuntimeConfig;
  readonly cached?: PooledScopeSession;
  readonly persisted?: PartnerScopeSessionRecord;
  readonly effectiveForceFresh: boolean;
}) {
  const { deps, smartRoutes, activeRoute, cached, persisted, effectiveForceFresh } = params;
  const { input } = deps;
  const priorStickyAccountId = resolvePriorStickyAccountId(cached, persisted);
  const priorCheck = evaluateStickyAgyAccountCompatibility({
    harness: input.harness,
    stickyAccountId: priorStickyAccountId,
    effectiveModel: params.candidateModel,
    engineService: deps.engineService,
  });
  const stickyAccountInvalidated = Boolean(priorStickyAccountId && !priorCheck.compatible);
  const preferredAgyAccountId = stickyAccountInvalidated && !input.preferredAgyAccountId
    ? undefined
    : resolveStickyPreferredAgyAccountId({
        explicitPreferred: input.preferredAgyAccountId, forceFresh: effectiveForceFresh,
        harness: input.harness, cachedAccountId: cached?.agyAccountId, persisted,
      });
  const initial = resolveScopeRuntimeModelAndEnv({
    rawModelOverride: params.rawModelCandidate, harness: input.harness, smartRoutes,
    activeRoute, convConfig: params.convConfig, engineService: deps.engineService,
    enforceClaudeAvailability: deps.enforceClaudeAvailability, preferredAgyAccountId,
  });
  const resolved = resolvePostSelectionCompatibleRuntime({
    deps, rawModelCandidate: params.rawModelCandidate, smartRoutes,
    activeRoute, convConfig: params.convConfig, resolved: initial,
  });
  return { resolved, stickyAccountInvalidated };
}

export async function prepareScopeSessionReselection(params: {
  readonly deps: EnsureOrOpenScopeDeps;
  readonly effectiveCwd: string;
  readonly cached: PooledScopeSession | undefined;
  readonly persisted: PartnerScopeSessionRecord | undefined;
  readonly forceFreshInput: boolean;
}): Promise<PreparedScopeSessionReselection> {
  const { deps, effectiveCwd, cached, persisted, forceFreshInput } = params;
  const { input, scopeKey } = deps;
  const smartRoutes = deps.smartRouteStore.listRoutes();
  const base = await resolveBaseModelAndLease({ deps, effectiveCwd, cached, persisted, smartRoutes });
  const effectiveForceFresh = !base.isExplicitResume
    && Boolean(forceFreshInput || (base.lease.action === 'rotate_lease' && base.lease.forceFresh));
  const activeRoute = resolveActiveRouteForReselection({
    deps, rawModelCandidate: base.rawModelCandidate, smartRoutes, effectiveForceFresh,
  });
  const candidateModel = resolvePreLeaseModelOverride({
    rawModelCandidate: base.rawModelCandidate, harness: input.harness, smartRoutes,
    activeRoute, engineService: deps.engineService,
  }) ?? base.rawModelCandidate;
  const { resolved, stickyAccountInvalidated } = resolveCompatibleScopeRuntime({
    deps, rawModelCandidate: base.rawModelCandidate, candidateModel, smartRoutes,
    activeRoute, convConfig: base.convConfig, cached, persisted, effectiveForceFresh,
  });
  if (resolved.routeTarget && base.rawModel) {
    deps.activeRouteTargets.set(scopeKey, { routeModelId: base.rawModel, target: resolved.routeTarget });
  }
  const { effectiveConvConfig, effectiveLaunchSpec } = applyResolvedScopeOverrides(
    resolved.effectiveModel, resolved.effectiveConvConfig, deps.launchSpec,
  );
  return {
    rawArtifact: base.rawArtifact, partnerRecord: base.partnerRecord, lease: base.lease,
    effectiveForceFresh, stickyAccountInvalidated,
    resolved: { ...resolved, effectiveConvConfig }, effectiveLaunchSpec, modelFallbackNotice: base.preserved.fallbackNotice,
  };
}
