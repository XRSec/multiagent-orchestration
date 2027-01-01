/**
 * Purpose: Post-completion continuation and live steer delegation helper for Broker-managed child harnesses.
 * Context: Keeps managed-harness-manager.ts <= 500 lines while supporting Track T86 /api/managed-harnesses/:runId/continue and 3-tier rerouting.
 * Exports/Usage: Export continueManagedHarnessRun and ContinueManagedHarnessDeps from './managed-harness-continue.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), ../contracts.ts, and ./managed-harness-reroute.ts.
 */
import type { ManagedHarnessToolBridge, SpawnHarnessInput } from '@multiagent/agent-bridge';
import type {
  ContinueManagedHarnessOptions,
  ContinueManagedHarnessResult,
  ManagedHarnessRunRecord,
  SpawnManagedHarnessInput,
  SteerManagedHarnessOptions,
  SteerManagedHarnessResult,
} from '../contracts.ts';
import {
  toManagedListItem,
  toManagedReadResult,
  toManagedSpawnResult,
  toManagedWaitSummary,
} from './managed-harness-helpers.ts';
import type { ContinuationPlan } from './managed-harness-reroute.ts';

const IMAGE_ONLY_PROMPT_FALLBACK = 'Please review the attached image(s).';

export type InPlaceContinuationPlan = Extract<ContinuationPlan, { tier: 'in_place_reuse' | 'in_place_hot_switch' }>;

export interface ContinueManagedHarnessDeps {
  readonly getRun: (runId: string) => ManagedHarnessRunRecord | undefined;
  readonly steerRun: (runId: string, text: string, options?: SteerManagedHarnessOptions) => Promise<SteerManagedHarnessResult>;
  readonly spawnRun: (input: SpawnManagedHarnessInput) => Promise<ManagedHarnessRunRecord>;
  readonly evaluatePlan?: (
    run: ManagedHarnessRunRecord,
    text: string,
    options?: ContinueManagedHarnessOptions,
  ) => ContinuationPlan;
  readonly resumeInPlace?: (
    run: ManagedHarnessRunRecord,
    text: string,
    plan: InPlaceContinuationPlan,
    options?: ContinueManagedHarnessOptions,
  ) => Promise<ContinueManagedHarnessResult | null>;
  readonly evictIdle?: (runId: string) => void;
}

function resolveContinuationModel(
  run: ManagedHarnessRunRecord,
  options: ContinueManagedHarnessOptions | undefined,
  switchedHarness: boolean,
): string | null | undefined {
  if (options?.model !== undefined) {
    return options.model === null ? null : (options.model.trim() || null);
  }
  return switchedHarness ? null : (run.requestedModel ?? run.resolvedModel);
}

function buildLegacyOptionalFields(
  run: ManagedHarnessRunRecord,
  extId: string | undefined,
  switchedHarness: boolean,
  options?: ContinueManagedHarnessOptions,
): Partial<SpawnManagedHarnessInput> {
  const out: Record<string, unknown> = {
    effort: options?.effort ?? run.effortLevel,
    notifyOnComplete: options?.notifyOnComplete ?? run.notifyOnComplete,
  };
  if (options?.attachments?.length) out.attachments = options.attachments;
  if (!switchedHarness) {
    out.providerId = run.providerId ?? undefined;
    out.accountId = run.agyAccountId ?? undefined;
    if (extId) out.resumeExternalSessionId = extId;
  }
  if (run.affairKey) out.affairKey = run.affairKey;
  return out as Partial<SpawnManagedHarnessInput>;
}

function buildLegacySpawnInput(
  run: ManagedHarnessRunRecord,
  prompt: string,
  extId: string | undefined,
  options?: ContinueManagedHarnessOptions,
): SpawnManagedHarnessInput {
  const targetHarness = options?.harness ?? run.harness;
  const switchedHarness = targetHarness !== run.harness;
  return {
    parentConversationId: run.parentConversationId,
    parentThreadId: run.parentThreadId,
    parentPartnerId: run.parentPartnerId,
    harness: targetHarness,
    role: run.role,
    title: run.title,
    prompt,
    cwd: run.cwd,
    model: resolveContinuationModel(run, options, switchedHarness),
    permissionMode: run.permissionMode,
    ...buildLegacyOptionalFields(run, extId, switchedHarness, options),
  };
}

function buildPlannedColdSpawnInput(
  run: ManagedHarnessRunRecord,
  plan: Extract<ContinuationPlan, { tier: 'cold_continue' }>,
  options?: ContinueManagedHarnessOptions,
): SpawnManagedHarnessInput {
  return {
    parentConversationId: run.parentConversationId,
    parentThreadId: run.parentThreadId,
    parentPartnerId: run.parentPartnerId,
    harness: plan.targetHarness,
    role: run.role,
    title: run.title,
    prompt: plan.effectivePrompt,
    ...(options?.attachments?.length ? { attachments: options.attachments } : {}),
    cwd: run.cwd,
    model: plan.targetModel,
    providerId: plan.targetProviderId,
    accountId: plan.targetAccountId,
    routeId: plan.targetRouteId,
    effort: plan.targetEffort ?? options?.effort ?? run.effortLevel,
    permissionMode: run.permissionMode,
    notifyOnComplete: options?.notifyOnComplete ?? run.notifyOnComplete,
    affairKey: run.affairKey ?? undefined,
    ...(plan.canResumeExternalSession && run.externalSessionId?.trim()
      ? { resumeExternalSessionId: run.externalSessionId.trim() }
      : {}),
  };
}

function throwNoExternalSession(runId: string): never {
  throw Object.assign(
    new Error(`Managed harness run "${runId}" has no externalSessionId to continue.`),
    { status: 409, code: 'NO_EXTERNAL_SESSION' },
  );
}

async function continueWithPlan(
  deps: ContinueManagedHarnessDeps,
  latest: ManagedHarnessRunRecord,
  effectiveText: string,
  options?: ContinueManagedHarnessOptions,
): Promise<ContinueManagedHarnessResult> {
  let plan = deps.evaluatePlan!(latest, effectiveText, options);
  if (plan.tier === 'in_place_reuse' || plan.tier === 'in_place_hot_switch') {
    if (deps.resumeInPlace) {
      const resumed = await deps.resumeInPlace(latest, effectiveText, plan, options);
      if (resumed) return resumed;
    }
    plan = deps.evaluatePlan!(latest, effectiveText, options);
  }
  if (plan.tier !== 'cold_continue') {
    throwNoExternalSession(latest.runId);
  }
  if (!plan.canResumeExternalSession && plan.isSameTargetColdWithoutSession) {
    throwNoExternalSession(latest.runId);
  }
  deps.evictIdle?.(latest.runId);
  const nextRun = await deps.spawnRun(buildPlannedColdSpawnInput(latest, plan, options));
  return { outcome: 'continued', continuationTier: 'cold_continue', runId: nextRun.runId, run: nextRun };
}

async function continueLegacy(
  deps: ContinueManagedHarnessDeps,
  latest: ManagedHarnessRunRecord,
  effectiveText: string,
  options?: ContinueManagedHarnessOptions,
): Promise<ContinueManagedHarnessResult> {
  const switchedHarness = Boolean(options?.harness && options.harness !== latest.harness);
  const extId = switchedHarness ? undefined : latest.externalSessionId?.trim();
  if (!switchedHarness && !extId) throwNoExternalSession(latest.runId);
  const nextRun = await deps.spawnRun(buildLegacySpawnInput(latest, effectiveText, extId, options));
  return { outcome: 'continued', continuationTier: 'cold_continue', runId: nextRun.runId, run: nextRun };
}

async function trySteerRunningRun(
  deps: ContinueManagedHarnessDeps,
  existing: ManagedHarnessRunRecord,
  effectiveText: string,
  options?: ContinueManagedHarnessOptions,
): Promise<ContinueManagedHarnessResult | null> {
  if (existing.status !== 'running') return null;
  const steerOpts = options?.attachments?.length ? { attachments: options.attachments } : undefined;
  const steerResult = await deps.steerRun(existing.runId, effectiveText, steerOpts);
  if (steerResult.outcome === 'not_running') return null;
  return {
    outcome: 'steered',
    continuationTier: 'steered',
    runId: existing.runId,
    run: deps.getRun(existing.runId) ?? existing,
    steerResult,
  };
}

export async function continueManagedHarnessRun(
  deps: ContinueManagedHarnessDeps,
  runId: string,
  text: string,
  options?: ContinueManagedHarnessOptions,
): Promise<ContinueManagedHarnessResult> {
  const trimmed = text.trim();
  if (!trimmed && !options?.attachments?.length) {
    throw Object.assign(new Error('Continuation text or attachments must be non-empty.'), { status: 400, code: 'VALIDATION_ERROR' });
  }
  const effectiveText = trimmed || IMAGE_ONLY_PROMPT_FALLBACK;
  const existing = deps.getRun(runId);
  if (!existing) {
    throw Object.assign(new Error(`Managed harness run "${runId}" not found.`), { status: 404, code: 'NOT_FOUND' });
  }
  const steered = await trySteerRunningRun(deps, existing, effectiveText, options);
  if (steered) return steered;
  const latest = deps.getRun(runId) ?? existing;
  return deps.evaluatePlan
    ? continueWithPlan(deps, latest, effectiveText, options)
    : continueLegacy(deps, latest, effectiveText, options);
}

export interface ManagedToolBridgeDeps {
  readonly ctx: { readonly conversationId: string; readonly threadId: string | null; readonly partnerId: string; readonly cwd?: string };
  readonly recentToolCallLimit: number;
  readonly tailThinkingChars: number;
  readonly tailTextChars: number;
  readonly spawnManagedHarness: (input: SpawnManagedHarnessInput) => Promise<ManagedHarnessRunRecord>;
  readonly waitManagedHarnesses: (runIds: readonly string[], timeoutMs?: number) => Promise<ManagedHarnessRunRecord[]>;
  readonly listManagedHarnesses: (conversationId?: string) => ManagedHarnessRunRecord[];
  readonly getManagedHarness: (runId: string) => ManagedHarnessRunRecord | undefined;
  readonly continueManagedHarness: (runId: string, text: string, options?: ContinueManagedHarnessOptions) => Promise<ContinueManagedHarnessResult>;
  readonly steerManagedHarness: (runId: string, text: string) => Promise<SteerManagedHarnessResult>;
  readonly abortManagedHarness: (runId: string) => Promise<ManagedHarnessRunRecord>;
}

export function buildManagedHarnessToolBridge(deps: ManagedToolBridgeDeps): ManagedHarnessToolBridge {
  const { ctx } = deps;
  return {
    spawnHarness: async (input: SpawnHarnessInput) => {
      const run = await deps.spawnManagedHarness({
        ...input,
        parentConversationId: ctx.conversationId,
        parentThreadId: ctx.threadId,
        parentPartnerId: ctx.partnerId,
        cwd: input.cwd ?? ctx.cwd,
        notifyOnComplete: input.notifyOnComplete ?? (input.wait !== true),
        ...(input.waveId !== undefined ? { waveId: input.waveId } : {}),
        ...(input.wakePolicy !== undefined ? { wakePolicy: input.wakePolicy } : {}),
      });
      return toManagedSpawnResult(run);
    },
    waitHarnesses: async ({ runIds, timeoutMs }) => (await deps.waitManagedHarnesses(runIds, timeoutMs)).map(toManagedWaitSummary),
    listHarnesses: async () => deps.listManagedHarnesses(ctx.conversationId).map(toManagedListItem),
    readHarness: async ({ runId }) => {
      const run = deps.getManagedHarness(runId);
      if (!run) throw new Error(`Managed harness run "${runId}" not found.`);
      return toManagedReadResult(run, deps.recentToolCallLimit, deps.tailThinkingChars, deps.tailTextChars);
    },
    messageHarness: async (input) => {
      const res = await deps.continueManagedHarness(input.runId, input.text, {
        model: input.model, routeId: input.routeId, providerId: input.providerId,
        accountId: input.accountId, effort: input.effort, harness: input.harness,
        notifyOnComplete: input.notifyOnComplete,
      });
      return {
        runId: res.runId, ok: true, outcome: res.outcome, continuationTier: res.continuationTier,
        status: res.run?.status, resolvedModel: res.run?.resolvedModel,
        harness: res.run?.harness, agyAccountId: res.run?.agyAccountId ?? null,
      };
    },
    steerHarness: async ({ runId, text }) => deps.steerManagedHarness(runId, text),
    abortHarness: async ({ runId }) => {
      const run = await deps.abortManagedHarness(runId);
      return { runId: run.runId, ok: true, status: run.status === 'running' ? 'aborted' : run.status };
    },
  };
}
