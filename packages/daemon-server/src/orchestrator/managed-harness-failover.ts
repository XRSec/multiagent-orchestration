/**
 * Purpose: Automatic AGY account failover state tracking, pseudo-success/error detection, and retry orchestration for ManagedHarnessManager.
 * Context: Keeps managed-harness-manager.ts <= 500 lines while retrying recoverable AGY account failures under the same runId.
 * Exports/Usage: Export MAX_MANAGED_AGY_FAILOVER_RETRIES, registerManagedAgyFailoverContext, clearManagedAgyFailoverContext, handleManagedAgyTurnEventFailover.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), ./agy-account-failover.ts, ./managed-harness-helpers.ts, ./scout-readonly-binding.ts.
 */
import { randomUUID } from 'node:crypto';
import type { HarnessSessionHandle, NormalizedTurnEvent } from '@multiagent/agent-bridge';
import type { ManagedHarnessRunRecord, SpawnManagedHarnessInput } from '../contracts.ts';
import type { EngineService } from '../engines/engine-service.ts';
import { classifyAgyAccountError, extractStandalonePseudoSuccessAgyError, recordPassiveAgyAccountFailure } from './agy-account-failover.ts';
import { buildFailedRunRecord, releaseManagedAgyLease, type ResolvedManagedHarnessModel } from './managed-harness-helpers.ts';
import type { ResolvedManagedPartnerDefinition } from './managed-harness-partner-resolver.ts';
import { releaseScoutReadonlyBinding } from './scout-readonly-binding.ts';

export const MAX_MANAGED_AGY_FAILOVER_RETRIES = 2;

export interface ManagedAgyFailoverRunEntry {
  handle: HarnessSessionHandle;
  unsubscribe: () => void;
  releaseAgyLease?: () => void;
}

export interface ManagedAgyFailoverSpawnContext {
  readonly modelInfo: ResolvedManagedHarnessModel;
  readonly partnerDef: ResolvedManagedPartnerDefinition | null;
  readonly extraDirs: readonly string[];
}

export interface ManagedAgyFailoverRetryState {
  readonly input: SpawnManagedHarnessInput;
  readonly modelInfo: ResolvedManagedHarnessModel;
  readonly partnerDef: ResolvedManagedPartnerDefinition | null;
  readonly extraDirs: readonly string[];
  readonly attemptedAccountIds: Set<string>;
  failoverCount: number;
}

export interface HandleManagedAgyFailoverParams {
  readonly runId: string;
  readonly run: ManagedHarnessRunRecord;
  readonly event: NormalizedTurnEvent;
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
  if (run.harness !== 'agy') return;
  const attemptedAccountIds = new Set<string>();
  if (run.agyAccountId) attemptedAccountIds.add(run.agyAccountId);
  registry.set(run.runId, {
    input, modelInfo: ctx.modelInfo, partnerDef: ctx.partnerDef, extraDirs: ctx.extraDirs, attemptedAccountIds, failoverCount: 0,
  });
}

export function clearManagedAgyFailoverContext(registry: Map<string, ManagedAgyFailoverRetryState>, runId: string): void {
  registry.delete(runId);
}

export function detectManagedAgyRecoverableError(
  run: Pick<ManagedHarnessRunRecord, 'harness' | 'textBuffer'>,
  event: NormalizedTurnEvent,
): string | null {
  if (run.harness !== 'agy') return null;
  if (event.kind === 'turn_completed') return extractStandalonePseudoSuccessAgyError(run.textBuffer);
  if (event.kind === 'turn_error') {
    const raw = `${event.code ? `${event.code} ` : ''}${event.message}`.trim();
    return classifyAgyAccountError(raw) ? raw : null;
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

function buildFailoverResetRunRecord(run: ManagedHarnessRunRecord, modelInfo: ResolvedManagedHarnessModel, nowIso: string): ManagedHarnessRunRecord {
  return {
    ...run,
    daemonSessionId: randomUUID(), externalSessionId: null, status: 'running',
    thinkingBuffer: '', textBuffer: '', toolCalls: [], finalOutput: null, errorMessage: null,
    providerId: modelInfo.providerId ?? run.providerId,
    agyAccountId: modelInfo.agyAccountId ?? null,
    geminiDir: modelInfo.geminiDir ?? null,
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

function prepareManagedAgyFailoverRetry(params: HandleManagedAgyFailoverParams, errMessage: string): {
  resetRun: ManagedHarnessRunRecord;
  nextModelInfo: ResolvedManagedHarnessModel;
  state: ManagedAgyFailoverRetryState;
} | null {
  const pool = params.engineService?.agyAccountPool;
  recordPassiveAgyAccountFailure(pool, params.run.agyAccountId, errMessage);
  if (params.closing || !pool || !params.run.agyAccountId) return null;
  const state = params.failoverStates.get(params.run.runId);
  if (!state || state.failoverCount >= MAX_MANAGED_AGY_FAILOVER_RETRIES) return null;
  state.attemptedAccountIds.add(params.run.agyAccountId);
  const modelId = params.run.resolvedModel || params.run.requestedModel || undefined;
  const nextAccount = pool.selectAccount({ excludeIds: state.attemptedAccountIds, modelId });
  if (!nextAccount) return null;
  const nextModelInfo = resolveReplacementAgyModelInfo(params.engineService, state.modelInfo, nextAccount.id, modelId ?? '');
  if (!nextModelInfo) return null;
  state.failoverCount += 1;
  return { resetRun: buildFailoverResetRunRecord(params.run, nextModelInfo, params.nowIso), nextModelInfo, state };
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
    if (!latest || latest.status !== 'running') return;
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
  const errMessage = detectManagedAgyRecoverableError(params.run, params.event);
  if (!errMessage) return false;
  const prepared = prepareManagedAgyFailoverRetry(params, errMessage);
  if (!prepared) {
    params.persistAndEmit(buildFailedRunRecord(params.run, errMessage, params.nowIso));
    params.cleanupActiveRun(params.runId, true);
    return true;
  }
  retireFailedAttemptSession(params.activeRuns, params.scoutUnbinds, params.runId);
  params.persistAndEmit(prepared.resetRun);
  void startManagedAgyFailoverAttempt(params, prepared.resetRun, prepared.nextModelInfo, prepared.state);
  return true;
}
