/**
 * Purpose: Smart Route health checks, cross-target handoff prompts, and 3-tier continuation planning for ManagedHarnessManager.
 * Context: Evaluates pin-on-healthy vs explicit overrides vs unhealthy failover to choose reuse, hot-switch, or cold continue.
 * Exports/Usage: Export buildProcessIdentityFromRun, buildProcessIdentityFromModel, isRunRouteSourceHealthy, buildCrossTargetHandoffPrompt, evaluateContinuationPlan, buildResumedInPlaceRunRecord.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), ../contracts.ts, ../engines/smart-route-resolver.ts, ./managed-harness-idle-pool.ts.
 */
import path from 'node:path';
import type { EffortLevel, HarnessId, PassiveModelsConfig } from '@multiagent/agent-bridge';
import type {
  ContinueManagedHarnessOptions,
  ManagedHarnessRunRecord,
  ModelsCatalogResponse,
  SmartRouteRecord,
  SmartRouteSource,
  SpawnManagedHarnessInput,
  WorkbenchSettings,
} from '../contracts.ts';
import type { DaemonSqliteStore } from '../db/sqlite-store.ts';
import { resolveScopedRuntimeConfig } from '../db/thread-runtime-config-store.ts';
import type { EngineService } from '../engines/engine-service.ts';
import { buildSmartRouteSourceKey } from '../engines/smart-route-resolver.ts';
import { collectConversationExtraDirs } from './dispatch-wave-helper.ts';
import { findRecentDuplicateRunningHarness } from './managed-harness-dedupe.ts';
import { loadParentPartnerWithPassiveModels } from './managed-harness-helpers.ts';
import {
  applyPartnerDefaultsToSpawnInput,
  resolveManagedPartnerDefinition,
} from './managed-harness-partner-resolver.ts';
import {
  createManagedRouteSourceAvailabilityChecker,
  resolveManagedHarnessModelAndEnv,
  type ResolvedManagedHarnessModel,
} from './managed-harness-routing.ts';
import {
  isSameProcessIdentity,
  type IdleManagedHarnessEntry,
  type ManagedHarnessProcessIdentity,
} from './managed-harness-idle-pool.ts';

const MAX_HANDOFF_OUTPUT_CHARS = 2_400;
const MAX_HANDOFF_FILES = 16;

export interface RunRouteHealthDeps {
  readonly engineService?: EngineService;
  readonly smartRoutes?: readonly SmartRouteRecord[];
}

export interface TargetModelOverrides {
  readonly harness?: HarnessId;
  readonly model?: string | null;
  readonly routeId?: string | null;
  readonly providerId?: string | null;
  readonly accountId?: string | null;
}

export type ContinuationPlan =
  | {
      readonly tier: 'in_place_reuse';
      readonly targetModel: string;
      readonly targetEffort: EffortLevel;
      readonly routeMeta?: Partial<ManagedHarnessRunRecord>;
    }
  | {
      readonly tier: 'in_place_hot_switch';
      readonly targetModel: string;
      readonly targetEffort: EffortLevel;
      readonly routeMeta?: Partial<ManagedHarnessRunRecord>;
    }
  | {
      readonly tier: 'cold_continue';
      readonly canResumeExternalSession: boolean;
      readonly isSameTargetColdWithoutSession: boolean;
      readonly resolvedModelInfo?: ResolvedManagedHarnessModel;
      readonly effectivePrompt: string;
      readonly targetHarness: HarnessId;
      readonly targetModel: string | null | undefined;
      readonly targetProviderId?: string;
      readonly targetAccountId?: string;
      readonly targetRouteId?: string;
      readonly targetEffort?: EffortLevel;
    };

export interface EvaluateContinuationPlanInput {
  readonly run: ManagedHarnessRunRecord;
  readonly text: string;
  readonly options?: ContinueManagedHarnessOptions;
  readonly idleEntry?: IdleManagedHarnessEntry;
  readonly existingBinaryPathOverride?: string | null;
  readonly touchedFiles: readonly string[];
  readonly resolveTargetModel: (overrides: TargetModelOverrides) => ResolvedManagedHarnessModel;
  readonly engineService?: EngineService;
  readonly smartRoutes?: readonly SmartRouteRecord[];
}

export function buildProcessIdentityFromRun(
  run: ManagedHarnessRunRecord,
  binaryPathOverride?: string | null,
): ManagedHarnessProcessIdentity {
  return {
    harness: run.harness,
    providerId: run.providerId ?? null,
    agyAccountId: run.agyAccountId ?? null,
    geminiDir: run.geminiDir ?? null,
    binaryPathOverride: binaryPathOverride ?? null,
  };
}

export function buildProcessIdentityFromModel(
  modelInfo: ResolvedManagedHarnessModel,
): ManagedHarnessProcessIdentity {
  return {
    harness: modelInfo.harness,
    providerId: modelInfo.providerId ?? null,
    agyAccountId: modelInfo.agyAccountId ?? null,
    geminiDir: modelInfo.geminiDir ?? null,
    binaryPathOverride: modelInfo.binaryPathOverride ?? null,
  };
}

function isAgyPoolAccountReady(run: ManagedHarnessRunRecord, engineService?: EngineService): boolean {
  if (run.harness !== 'agy' || !run.agyAccountId || !engineService?.agyAccountPool) return true;
  const matched = engineService.agyAccountPool.listAccounts().find((acc) => acc.id === run.agyAccountId);
  return matched?.status === 'ready';
}

function buildSyntheticRouteSource(run: ManagedHarnessRunRecord): SmartRouteSource {
  return {
    engine: run.harness,
    modelId: run.resolvedModel,
    ...(run.providerId ? { providerId: run.providerId } : {}),
  };
}

export function isRunRouteSourceHealthy(run: ManagedHarnessRunRecord, deps: RunRouteHealthDeps): boolean {
  if (!isAgyPoolAccountReady(run, deps.engineService)) return false;
  if (!run.routeSourceKey || !deps.engineService) return true;
  const checker = createManagedRouteSourceAvailabilityChecker(deps.engineService);
  const route = run.routeId ? deps.smartRoutes?.find((r) => r.id === run.routeId) : undefined;
  if (route) {
    const matched = route.sources.find((s) => buildSmartRouteSourceKey(s) === run.routeSourceKey);
    if (!matched) return false;
    return checker ? checker(matched) : true;
  }
  return checker ? checker(buildSyntheticRouteSource(run)) : true;
}

export function buildCrossTargetHandoffPrompt(
  prevRun: ManagedHarnessRunRecord,
  followUpText: string,
  touchedFiles: readonly string[],
): string {
  const rawOut = (prevRun.finalOutput ?? prevRun.textBuffer ?? prevRun.errorMessage ?? '').trim();
  const clipped = rawOut.length > MAX_HANDOFF_OUTPUT_CHARS
    ? `${rawOut.slice(0, MAX_HANDOFF_OUTPUT_CHARS - 3)}...`
    : rawOut;
  const lines = [
    '<previous_subagent_turn>',
    `Title: ${prevRun.title}`,
    `Previous Target: ${prevRun.harness} / ${prevRun.resolvedModel}`,
    `Status: ${prevRun.status}`,
  ];
  if (touchedFiles.length > 0) {
    lines.push(`Touched Files: ${touchedFiles.slice(0, MAX_HANDOFF_FILES).join(', ')}`);
  }
  if (clipped) lines.push(`Output:\n${clipped}`);
  lines.push('</previous_subagent_turn>', '', 'Follow-up instruction:', followUpText);
  return lines.join('\n');
}

function hasRoutingOverride(options?: ContinueManagedHarnessOptions): boolean {
  if (!options) return false;
  return (
    options.harness !== undefined
    || options.model !== undefined
    || options.routeId !== undefined
    || options.providerId !== undefined
    || options.accountId !== undefined
  );
}

function isSameIsolationDir(a: ManagedHarnessProcessIdentity, b: ManagedHarnessProcessIdentity): boolean {
  return (
    a.harness === b.harness
    && (a.providerId ?? null) === (b.providerId ?? null)
    && (a.geminiDir ?? null) === (b.geminiDir ?? null)
  );
}

function evaluatePinnedHealthyPlan(input: EvaluateContinuationPlanInput): ContinuationPlan {
  const { run, text, options, idleEntry, existingBinaryPathOverride } = input;
  const existingIdentity = idleEntry?.identity ?? buildProcessIdentityFromRun(run, existingBinaryPathOverride);
  const targetEffort = options?.effort ?? run.effortLevel;
  if (idleEntry && isSameProcessIdentity(idleEntry.identity, existingIdentity)) {
    const tier = targetEffort !== run.effortLevel ? 'in_place_hot_switch' : 'in_place_reuse';
    return { tier, targetModel: run.resolvedModel, targetEffort };
  }
  const hasExt = Boolean(run.externalSessionId?.trim());
  return {
    tier: 'cold_continue',
    canResumeExternalSession: hasExt,
    isSameTargetColdWithoutSession: !hasExt,
    effectivePrompt: text,
    targetHarness: run.harness,
    targetModel: run.requestedModel ?? run.resolvedModel,
    ...(run.providerId ? { targetProviderId: run.providerId } : {}),
    ...(run.agyAccountId ? { targetAccountId: run.agyAccountId } : {}),
    ...(run.routeId ? { targetRouteId: run.routeId } : {}),
    targetEffort,
  };
}

function hasExplicitRouteOrProviderSelector(options?: ContinueManagedHarnessOptions): boolean {
  if (!options) return false;
  if (options.routeId !== undefined && options.routeId !== null) return true;
  if (options.providerId !== undefined && options.providerId !== null) return true;
  return Boolean(options.model && (options.model.trim().startsWith('route:') || options.model.includes(':')));
}

function buildEffectiveHarnessHint(
  run: ManagedHarnessRunRecord,
  options: ContinueManagedHarnessOptions | undefined,
  sourceHealthy: boolean,
): HarnessId | undefined {
  if (options?.harness !== undefined) return options.harness;
  if (!sourceHealthy && run.routeId) return undefined;
  return hasExplicitRouteOrProviderSelector(options) ? undefined : run.harness;
}

function hasDirectTargetOverride(options?: ContinueManagedHarnessOptions): boolean {
  if (!options) return false;
  return [options.model, options.harness, options.providerId, options.accountId].some((v) => v !== undefined);
}

function pickRerouteRouteId(
  run: ManagedHarnessRunRecord,
  options: ContinueManagedHarnessOptions | undefined,
  sourceHealthy: boolean,
): string | null | undefined {
  if (options?.routeId !== undefined) return options.routeId;
  if (!sourceHealthy && run.routeId) return run.routeId;
  return hasDirectTargetOverride(options) ? undefined : (run.routeId ?? undefined);
}

function pickRerouteProviderId(
  run: ManagedHarnessRunRecord,
  options: ContinueManagedHarnessOptions | undefined,
  sourceHealthy: boolean,
  sameHarness: boolean,
): string | null | undefined {
  if (options?.providerId !== undefined) return options.providerId;
  return sourceHealthy && sameHarness && options?.routeId === undefined ? (run.providerId ?? undefined) : undefined;
}

function pickRerouteAccountId(
  run: ManagedHarnessRunRecord,
  options: ContinueManagedHarnessOptions | undefined,
  sourceHealthy: boolean,
  sameHarness: boolean,
): string | null | undefined {
  if (options?.accountId !== undefined) return options.accountId;
  const canKeepPinned = sourceHealthy && sameHarness && options?.providerId === undefined && options?.routeId === undefined;
  return canKeepPinned ? (run.agyAccountId ?? undefined) : undefined;
}

function pickRerouteModel(
  run: ManagedHarnessRunRecord,
  options: ContinueManagedHarnessOptions | undefined,
  sourceHealthy: boolean,
  harness: HarnessId | undefined,
): string | null | undefined {
  if (options?.model !== undefined) return options.model;
  if (!sourceHealthy && run.routeId) return undefined;
  return harness && harness !== run.harness ? null : (run.requestedModel ?? run.resolvedModel);
}

function buildRerouteModelOverrides(
  run: ManagedHarnessRunRecord,
  options: ContinueManagedHarnessOptions | undefined,
  sourceHealthy: boolean,
): TargetModelOverrides {
  const harness = buildEffectiveHarnessHint(run, options, sourceHealthy);
  const sameHarness = harness === undefined || harness === run.harness;
  return {
    harness,
    model: pickRerouteModel(run, options, sourceHealthy, harness),
    routeId: pickRerouteRouteId(run, options, sourceHealthy),
    providerId: pickRerouteProviderId(run, options, sourceHealthy, sameHarness),
    accountId: pickRerouteAccountId(run, options, sourceHealthy, sameHarness),
  };
}

function buildRouteMetaPatch(modelInfo: ResolvedManagedHarnessModel): Partial<ManagedHarnessRunRecord> {
  return {
    requestedModel: modelInfo.requestedModel,
    resolvedModel: modelInfo.resolvedModel,
    modelSource: modelInfo.modelSource,
    ...(modelInfo.modelResolutionKind ? { modelResolutionKind: modelInfo.modelResolutionKind } : {}),
    routeId: modelInfo.routeId ?? null,
    routeSourceKey: modelInfo.routeSourceKey ?? null,
  };
}

function evaluateColdReroutePlan(
  input: EvaluateContinuationPlanInput,
  nextModelInfo: ResolvedManagedHarnessModel,
  existingIdentity: ManagedHarnessProcessIdentity,
  nextIdentity: ManagedHarnessProcessIdentity,
  targetEffort: EffortLevel,
): ContinuationPlan {
  const { run, text, touchedFiles } = input;
  const sameDir = isSameIsolationDir(nextIdentity, existingIdentity);
  const hasExt = Boolean(run.externalSessionId?.trim());
  const canResumeExternalSession = sameDir && hasExt;
  const isSameTargetColdWithoutSession = sameDir && isSameProcessIdentity(nextIdentity, existingIdentity) && !hasExt;
  const effectivePrompt = canResumeExternalSession ? text : buildCrossTargetHandoffPrompt(run, text, touchedFiles);
  return {
    tier: 'cold_continue',
    canResumeExternalSession,
    isSameTargetColdWithoutSession,
    resolvedModelInfo: nextModelInfo,
    effectivePrompt,
    targetHarness: nextModelInfo.harness,
    targetModel: nextModelInfo.requestedModel ?? nextModelInfo.resolvedModel,
    ...(nextModelInfo.providerId ? { targetProviderId: nextModelInfo.providerId } : {}),
    ...(nextModelInfo.agyAccountId ? { targetAccountId: nextModelInfo.agyAccountId } : {}),
    ...(nextModelInfo.routeId ? { targetRouteId: nextModelInfo.routeId } : {}),
    targetEffort,
  };
}

export function evaluateContinuationPlan(input: EvaluateContinuationPlanInput): ContinuationPlan {
  const sourceHealthy = isRunRouteSourceHealthy(input.run, {
    engineService: input.engineService,
    smartRoutes: input.smartRoutes,
  });
  if (!hasRoutingOverride(input.options) && sourceHealthy) {
    return evaluatePinnedHealthyPlan(input);
  }
  const overrides = buildRerouteModelOverrides(input.run, input.options, sourceHealthy);
  const nextModelInfo = input.resolveTargetModel(overrides);
  const nextIdentity = buildProcessIdentityFromModel(nextModelInfo);
  const existingIdentity = input.idleEntry?.identity
    ?? buildProcessIdentityFromRun(input.run, input.existingBinaryPathOverride);
  const targetEffort = input.options?.effort ?? nextModelInfo.effortLevel ?? input.run.effortLevel;
  if (input.idleEntry && isSameProcessIdentity(input.idleEntry.identity, nextIdentity)) {
    const tier = nextModelInfo.resolvedModel === input.run.resolvedModel && targetEffort === input.run.effortLevel
      ? 'in_place_reuse'
      : 'in_place_hot_switch';
    return { tier, targetModel: nextModelInfo.resolvedModel, targetEffort, routeMeta: buildRouteMetaPatch(nextModelInfo) };
  }
  return evaluateColdReroutePlan(input, nextModelInfo, existingIdentity, nextIdentity, targetEffort);
}

export function buildResumedInPlaceRunRecord(
  run: ManagedHarnessRunRecord,
  text: string,
  plan: Extract<ContinuationPlan, { tier: 'in_place_reuse' | 'in_place_hot_switch' }>,
  nowIso: string,
  options?: ContinueManagedHarnessOptions,
): ManagedHarnessRunRecord {
  return {
    ...run,
    ...plan.routeMeta,
    resolvedModel: plan.targetModel,
    effortLevel: plan.targetEffort,
    status: 'running',
    prompt: text,
    thinkingBuffer: '',
    textBuffer: '',
    finalOutput: null,
    errorMessage: null,
    completedAt: null,
    durationMs: null,
    completionNotifiedAt: null,
    updatedAt: nowIso,
    notifyOnComplete: options?.notifyOnComplete ?? run.notifyOnComplete,
  };
}

export interface PrepareManagedSpawnDeps {
  readonly sqliteStore: DaemonSqliteStore;
  readonly workspaceRoot: string;
  readonly partnersRootDir?: string;
  readonly bundledPartnersDir?: string;
  readonly stateDir?: string;
  readonly engineService?: EngineService;
  readonly enforceClaudeAvailability?: boolean;
  readonly getSettings?: () => WorkbenchSettings;
  readonly getSmartRoutes?: () => SmartRouteRecord[];
  readonly getCachedCatalog?: () => ModelsCatalogResponse | undefined;
  readonly getPartnerPassiveModels?: (partnerId: string) => PassiveModelsConfig | undefined;
  readonly listRuns: (conversationId?: string) => ManagedHarnessRunRecord[];
}

function spawnNames(input: SpawnManagedHarnessInput) {
  const name = input.agentName?.trim();
  const role = input.role?.trim() || name || 'worker';
  return { role, lookupName: name || (role !== 'default' && role !== 'worker' ? role : '') };
}

export function resolveManagedRoutingContext(
  deps: PrepareManagedSpawnDeps,
  input: Pick<SpawnManagedHarnessInput, 'parentConversationId' | 'parentThreadId' | 'parentPartnerId'>,
  cwdHint?: string,
) {
  const conv = deps.sqliteStore.getConversation(input.parentConversationId);
  const passive = input.parentPartnerId ? deps.getPartnerPassiveModels?.(input.parentPartnerId) : undefined;
  const parentPartner = loadParentPartnerWithPassiveModels(deps.sqliteStore, input.parentPartnerId, passive);
  const parentConfig = input.parentThreadId
    ? resolveScopedRuntimeConfig(deps.sqliteStore, input.parentConversationId, input.parentThreadId)
    : conv?.runtimeConfig;
  const parentHarness = deps.sqliteStore.getPartnerScopeSession?.(
    input.parentConversationId,
    input.parentThreadId ?? null,
    input.parentPartnerId ?? 'default',
  )?.harness ?? parentConfig?.harness;
  return {
    conv,
    parentPartner,
    parentConfig,
    parentHarness,
    extraDirs: collectConversationExtraDirs(conv),
    cwd: path.resolve(cwdHint?.trim() || conv?.cwd || deps.workspaceRoot),
    routingSources: {
      smartRoutes: deps.getSmartRoutes?.() ?? [],
      engineService: deps.engineService,
      cachedCatalog: deps.getCachedCatalog?.(),
      enforceClaudeAvailability: deps.enforceClaudeAvailability,
    },
  };
}

function resolvePartnerForDeps(deps: PrepareManagedSpawnDeps, agentName: string) {
  return resolveManagedPartnerDefinition({
    agentName,
    stateDir: deps.stateDir,
    workspaceRoot: deps.workspaceRoot,
    partnersRootDir: deps.partnersRootDir,
    bundledPartnersDir: deps.bundledPartnersDir,
  });
}

function buildModelResolveInput(
  deps: PrepareManagedSpawnDeps,
  base: ReturnType<typeof resolveManagedRoutingContext>,
  partnerDef: ReturnType<typeof resolveManagedPartnerDefinition>,
  overrides: TargetModelOverrides,
) {
  return {
    harness: overrides.harness, model: overrides.model, routeId: overrides.routeId,
    providerId: overrides.providerId, accountId: overrides.accountId, targetPartner: partnerDef,
    parentPartner: base.parentPartner, settings: deps.getSettings?.(),
    parentConfig: base.parentConfig, parentHarness: base.parentHarness, ...base.routingSources,
  };
}

export function prepareManagedSpawnContext(deps: PrepareManagedSpawnDeps, input: SpawnManagedHarnessInput) {
  const { role, lookupName } = spawnNames(input);
  const partnerDef = resolvePartnerForDeps(deps, lookupName);
  const base = resolveManagedRoutingContext(deps, input, input.cwd);
  if (base.conv && base.conv.trashedAt !== null) {
    throw new Error(`[CONVERSATION_TRASHED] Cannot spawn managed harness for trashed conversation "${input.parentConversationId}".`);
  }
  const parentPermissionMode = base.parentConfig?.permissionMode ?? base.conv?.permissionMode;
  const effectiveInput = applyPartnerDefaultsToSpawnInput(input, partnerDef, parentPermissionMode);
  const resolveInput = buildModelResolveInput(deps, base, partnerDef, effectiveInput);
  const baseModelInfo = resolveManagedHarnessModelAndEnv({ ...resolveInput, resolveAgyIsolation: false });
  const dup = effectiveInput.resumeExternalSessionId?.trim()
    ? undefined
    : findRecentDuplicateRunningHarness(deps.listRuns(effectiveInput.parentConversationId), {
        parentConversationId: effectiveInput.parentConversationId,
        parentThreadId: effectiveInput.parentThreadId ?? null,
        harness: baseModelInfo.harness, role, title: effectiveInput.title,
      });
  const modelInfo = !dup && baseModelInfo.harness === 'agy' ? resolveManagedHarnessModelAndEnv(resolveInput) : baseModelInfo;
  return {
    cwd: base.cwd, role, modelInfo, parentPartner: base.parentPartner,
    parentConfig: base.parentConfig, parentPermissionMode, partnerDef, extraDirs: base.extraDirs, effectiveInput, dup,
  };
}

export function resolveManagedContinuationTargetModel(
  deps: PrepareManagedSpawnDeps,
  run: ManagedHarnessRunRecord,
  overrides: TargetModelOverrides,
): ResolvedManagedHarnessModel {
  const base = resolveManagedRoutingContext(deps, run, run.cwd);
  const partnerDef = resolvePartnerForDeps(deps, run.role !== 'default' && run.role !== 'worker' ? run.role : '');
  return resolveManagedHarnessModelAndEnv(buildModelResolveInput(deps, base, partnerDef, overrides));
}
