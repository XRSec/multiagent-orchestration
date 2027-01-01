/**
 * Purpose: Automatic AGY account failover state tracking, pseudo-success/error detection, and retry orchestration for ManagedHarnessManager.
 * Context: Keeps managed-harness-manager.ts <= 500 lines while retrying recoverable AGY account failures under the same runId.
 * Exports/Usage: Export MAX_MANAGED_AGY_FAILOVER_RETRIES, registerManagedAgyFailoverContext, clearManagedAgyFailoverContext, handleManagedAgyTurnEventFailover.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), ./agy-account-failover.ts, ./managed-harness-helpers.ts, ./scout-readonly-binding.ts.
 */
import { randomUUID } from 'node:crypto';
import type { HarnessSessionHandle, NormalizedTurnEvent } from '@multiagent/agent-bridge';
import type { ManagedHarnessRunRecord, RegisteredPartnerRecord, SmartRouteRecord, SpawnManagedHarnessInput } from '../contracts.ts';
import type { EngineService } from '../engines/engine-service.ts';
import { isDeadAgyCatalogError } from '../engines/agy-dead-catalog-guard.ts';
import {
  classifyAgyAccountError,
  extractStandalonePseudoSuccessAgyError,
  recordPassiveAgyAccountFailure,
  type StructuredAgyAccountErrorInput,
} from './agy-account-failover.ts';
import { buildFailedRunRecord, releaseManagedAgyLease, type ResolvedManagedHarnessModel } from './managed-harness-helpers.ts';
import type { ResolvedManagedPartnerDefinition } from './managed-harness-partner-resolver.ts';
import { releaseScoutReadonlyBinding } from './scout-readonly-binding.ts';

import { nextManagedRouteSource, recoverableManagedFailure, type ManagedFailure } from './managed-route-failover.ts';

export const MAX_MANAGED_AGY_FAILOVER_RETRIES = 2;

export interface ManagedAgyFailoverRunEntry {
  handle: HarnessSessionHandle;
  unsubscribe: () => void;
  releaseAgyLease?: () => void;
}

export interface ManagedAgyFailoverSpawnContext {
  readonly modelInfo: ResolvedManagedHarnessModel;
  readonly partnerDef: ResolvedManagedPartnerDefinition | null;
  readonly parentPartner?: RegisteredPartnerRecord;
  readonly extraDirs: readonly string[];
}

export interface ManagedAgyFailoverRetryState {
  readonly input: SpawnManagedHarnessInput;
  readonly modelInfo: ResolvedManagedHarnessModel;
  readonly partnerDef: ResolvedManagedPartnerDefinition | null;
  readonly extraDirs: readonly string[];
  readonly baselineEffort?: ManagedHarnessRunRecord['effortLevel'];
  readonly attemptedAccountIds: Set<string>;
  readonly attemptedRouteSourceKeys: Set<string>;
  failoverCount: number;
}

export interface HandleManagedAgyFailoverParams {
  readonly runId: string;
  readonly run: ManagedHarnessRunRecord;
  readonly event: NormalizedTurnEvent | (ManagedFailure & { kind: 'launch_error' });
  readonly getSmartRoutes?: () => SmartRouteRecord[];
  readonly nowIso: string;
  readonly closing: boolean;
  readonly engineService?: EngineService;
  readonly failoverStates: Map<string, ManagedAgyFailoverRetryState>;
  readonly activeRuns: Map<string, ManagedAgyFailoverRunEntry>;
  readonly scoutUnbinds: Map<string, () => void>;
  readonly getRun: (runId: string) => ManagedHarnessRunRecord | undefined;
  readonly isClosing: () => boolean;
  readonly persistAndEmit: (record: ManagedHarnessRunRecord) => void;
  readonly cleanupActiveRun: (runId: string, closeSession: boolean) => void;
  readonly openAndStartRun: (
    initial: ManagedHarnessRunRecord,
    input: SpawnManagedHarnessInput,
    ctx: ManagedAgyFailoverSpawnContext,
  ) => Promise<HarnessSessionHandle>;
  readonly handleAsyncPromptFailure: (runId: string, err: unknown, fallback?: ManagedHarnessRunRecord) => void;
}

export function registerManagedAgyFailoverContext(
  registry: Map<string, ManagedAgyFailoverRetryState>,
  run: ManagedHarnessRunRecord,
  input: SpawnManagedHarnessInput,
  ctx: ManagedAgyFailoverSpawnContext,
): void {
  if (run.harness !== 'agy' && !run.routeSourceKey) return;
  const attemptedAccountIds = new Set<string>();
  if (run.agyAccountId) attemptedAccountIds.add(run.agyAccountId);
  const baselineEffort = input.effort ?? ctx.partnerDef?.defaultEffort ?? ctx.parentPartner?.defaultEffort
    ?? (ctx.modelInfo.effortLevel ? 'high' : run.effortLevel);
  registry.set(run.runId, {
    input, modelInfo: ctx.modelInfo, partnerDef: ctx.partnerDef, extraDirs: ctx.extraDirs, baselineEffort,
    attemptedAccountIds, attemptedRouteSourceKeys: new Set(), failoverCount: 0,
  });
}

export function clearManagedAgyFailoverContext(registry: Map<string, ManagedAgyFailoverRetryState>, runId: string): void {
  registry.delete(runId);
}

function buildStructuredTurnErrorInput(
  event: Extract<NormalizedTurnEvent, { kind: 'turn_error' }> | (ManagedFailure & { kind: 'launch_error' }),
): StructuredAgyAccountErrorInput {
  const extra = event as { rpcCode?: unknown; rpcData?: unknown; data?: unknown; authDiagnostics?: { rpcCode?: number } };
  const rawCode = typeof event.code === 'string' ? event.code.trim() : undefined;
  const parsedRpcCode =
    typeof extra.rpcCode === 'number'
      ? extra.rpcCode
      : typeof extra.authDiagnostics?.rpcCode === 'number'
        ? extra.authDiagnostics.rpcCode
        : rawCode && /^-?\d+$/.test(rawCode)
          ? Number(rawCode)
          : undefined;
  return {
    message: event.message,
    ...(rawCode ? { code: rawCode } : {}),
    ...(parsedRpcCode !== undefined ? { rpcCode: parsedRpcCode } : {}),
    ...(extra.rpcData !== undefined || extra.data !== undefined ? { rpcData: extra.rpcData ?? extra.data } : {}),
    err: event,
  };
}

export function detectManagedAgyRecoverableError(
  run: Pick<ManagedHarnessRunRecord, 'harness' | 'textBuffer'>,
  event: NormalizedTurnEvent,
): string | null {
  if (run.harness !== 'agy') return null;
  if (event.kind === 'turn_completed') return extractStandalonePseudoSuccessAgyError(run.textBuffer || event.finalText);
  if (event.kind === 'turn_error') {
    const raw = `${event.code ? `${event.code} ` : ''}${event.message}`.trim();
    return classifyAgyAccountError(buildStructuredTurnErrorInput(event)) ? raw : null;
  }
  return null;
}

function resolveReplacementAgyModelInfo(
  engineService: EngineService | undefined,
  baseModelInfo: ResolvedManagedHarnessModel,
  nextAccountId: string,
  modelId: string,
): ResolvedManagedHarnessModel | null {
  const isolation = engineService?.resolveAgyLaunchIsolation?.(nextAccountId, modelId)
    ?? engineService?.agyAccountPool?.resolveLaunchIsolation(nextAccountId, modelId);
  if (!isolation) return null;
  return {
    ...baseModelInfo,
    providerId: baseModelInfo.providerId ?? 'antigravity-oauth',
    agyAccountId: isolation.accountId,
    geminiDir: isolation.geminiDir,
    appDataDir: isolation.appDataDir,
    extraEnv: { ...isolation.extraEnv },
  };
}

function resolveFailoverEffortLevel(
  run: ManagedHarnessRunRecord,
  modelInfo: ResolvedManagedHarnessModel,
  state: ManagedAgyFailoverRetryState,
): ManagedHarnessRunRecord['effortLevel'] {
  if (state.input.effort) return state.input.effort;
  return modelInfo.effortLevel ?? state.baselineEffort ?? run.effortLevel;
}

function buildFailoverResetRunRecord(
  run: ManagedHarnessRunRecord,
  modelInfo: ResolvedManagedHarnessModel,
  state: ManagedAgyFailoverRetryState,
  nowIso: string,
): ManagedHarnessRunRecord {
  return {
    ...run,
    daemonSessionId: randomUUID(), externalSessionId: null, status: 'running',
    thinkingBuffer: '', textBuffer: '', toolCalls: [], finalOutput: null, errorMessage: null,
    harness: modelInfo.harness, resolvedModel: modelInfo.resolvedModel, contextTokens: 0, launchCommand: undefined,
    effortLevel: resolveFailoverEffortLevel(run, modelInfo, state),
    providerId: modelInfo.providerId ?? null,
    agyAccountId: modelInfo.agyAccountId ?? null,
    geminiDir: modelInfo.geminiDir ?? null,
    modelResolutionKind: modelInfo.modelResolutionKind ?? run.modelResolutionKind,
    routeId: modelInfo.routeId ?? run.routeId ?? null,
    routeSourceKey: modelInfo.routeSourceKey ?? run.routeSourceKey ?? null,
    updatedAt: nowIso,
  };
}

function retireFailedAttemptSession(
  activeRuns: Map<string, ManagedAgyFailoverRunEntry>,
  scoutUnbinds: Map<string, () => void>,
  runId: string,
): void {
  const active = activeRuns.get(runId);
  if (active) {
    activeRuns.delete(runId);
    releaseManagedAgyLease(active);
    active.unsubscribe();
  }
  releaseScoutReadonlyBinding(scoutUnbinds, runId);
  if (active) void active.handle.close().catch(() => undefined);
}

function nextAccountModel(params: HandleManagedAgyFailoverParams, state: ManagedAgyFailoverRetryState) {
  const pool = params.engineService?.agyAccountPool;
  const { run } = params;
  if (!pool || run.harness !== 'agy' || !run.agyAccountId) return null;
  state.attemptedAccountIds.add(run.agyAccountId);
  const modelId = run.resolvedModel || run.requestedModel || undefined;
  const next = pool.selectAccount({ excludeIds: state.attemptedAccountIds, modelId });
  return next ? resolveReplacementAgyModelInfo(params.engineService, state.modelInfo, next.id, modelId ?? '') : null;
}

function managedFailure({ event, run }: HandleManagedAgyFailoverParams): (ManagedFailure & { readonly structured?: StructuredAgyAccountErrorInput }) | null {
  if (event.kind === 'turn_error' || event.kind === 'launch_error') {
    if (event.code === 'ACP_MCP_SETUP_FAILED' || event.code === 'ACP_MCP_SERVERS_REFUSAL') return null;
    const error = { code: event.code ?? '', message: event.message };
    if (run.routeSourceKey) {
      const retry = recoverableManagedFailure(error);
      if (retry) return { ...retry, structured: buildStructuredTurnErrorInput(event) };
    }
  }
  if (event.kind === 'launch_error') return null;
  const message = detectManagedAgyRecoverableError(run, event);
  if (!message) return null;
  return event.kind === 'turn_error'
    ? { code: event.code || 'quota', message, structured: buildStructuredTurnErrorInput(event) }
    : { code: 'quota', message };
}

function resolveRetryRoute(params: HandleManagedAgyFailoverParams, state: ManagedAgyFailoverRetryState, error: ManagedFailure) {
  if (!params.run.routeSourceKey) return null;
  return nextManagedRouteSource(params.run, error, state.attemptedRouteSourceKeys,
    params.getSmartRoutes?.() ?? [], params.engineService);
}

function prepareManagedRetry(
  params: HandleManagedAgyFailoverParams,
  error: ManagedFailure & { readonly structured?: StructuredAgyAccountErrorInput },
) {
  const { run, engineService } = params;
  if (run.harness === 'agy') {
    recordPassiveAgyAccountFailure(engineService?.agyAccountPool, run.agyAccountId, error.structured ?? error.message);
  }
  const state = params.failoverStates.get(run.runId);
  if (!state || params.closing || state.failoverCount >= MAX_MANAGED_AGY_FAILOVER_RETRIES) return null;
  const nextModelInfo = nextAccountModel(params, state) ?? resolveRetryRoute(params, state, error);
  if (!nextModelInfo) return null;
  const updated = { ...state, modelInfo: nextModelInfo, failoverCount: state.failoverCount + 1 };
  params.failoverStates.set(run.runId, updated);
  return { resetRun: buildFailoverResetRunRecord(run, nextModelInfo, updated, params.nowIso), nextModelInfo, state: updated };
}

async function startManagedAgyFailoverAttempt(
  params: HandleManagedAgyFailoverParams,
  resetRun: ManagedHarnessRunRecord,
  nextModelInfo: ResolvedManagedHarnessModel,
  state: ManagedAgyFailoverRetryState,
): Promise<void> {
  try {
    if (params.isClosing()) return;
    const latest = params.getRun(resetRun.runId);
    if (!latest || latest.status !== 'running' || latest.daemonSessionId !== resetRun.daemonSessionId) return;
    await params.openAndStartRun(
      resetRun,
      { ...state.input, resumeExternalSessionId: undefined },
      { modelInfo: nextModelInfo, partnerDef: state.partnerDef, extraDirs: state.extraDirs },
    );
  } catch (err) {
    params.handleAsyncPromptFailure(resetRun.runId, err, resetRun);
  }
}

export function handleManagedAgyTurnEventFailover(params: HandleManagedAgyFailoverParams): boolean {
  const error = managedFailure(params);
  if (!error) {
    if (
      params.run.harness === 'agy' &&
      (params.event.kind === 'turn_error' || params.event.kind === 'launch_error') &&
      isDeadAgyCatalogError(params.event)
    ) {
      void params.engineService?.handleDeadAgyCatalogRuntime?.(params.event);
      retireFailedAttemptSession(params.activeRuns, params.scoutUnbinds, params.runId);
    }
    return false;
  }
  if (params.closing || params.isClosing()) {
    params.cleanupActiveRun(params.runId, false);
    return true;
  }
  if (params.run.harness === 'agy' && isDeadAgyCatalogError(error.structured?.err ?? error.message)) {
    void params.engineService?.handleDeadAgyCatalogRuntime?.(error.structured?.err ?? error.message);
  }
  const prepared = prepareManagedRetry(params, error);
  if (!prepared) {
    params.persistAndEmit(buildFailedRunRecord(params.run, error.message, params.nowIso));
    params.cleanupActiveRun(params.runId, true);
    return true;
  }
  retireFailedAttemptSession(params.activeRuns, params.scoutUnbinds, params.runId);
  params.persistAndEmit(prepared.resetRun);
  void startManagedAgyFailoverAttempt(params, prepared.resetRun, prepared.nextModelInfo, prepared.state);
  return true;
}
