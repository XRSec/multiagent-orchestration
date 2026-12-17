/**
 * Purpose: Post-completion continuation and live steer delegation helper for Broker-managed child harnesses.
 * Context: Keeps managed-harness-manager.ts <= 500 lines while supporting Track T86 /api/managed-harnesses/:runId/continue.
 * Exports/Usage: Export continueManagedHarnessRun and ContinueManagedHarnessDeps from './managed-harness-continue.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly) and ../contracts.ts.
 */
import type {
  ContinueManagedHarnessOptions,
  ContinueManagedHarnessResult,
  ManagedHarnessRunRecord,
  SpawnManagedHarnessInput,
  SteerManagedHarnessOptions,
  SteerManagedHarnessResult,
} from '../contracts.ts';

const IMAGE_ONLY_PROMPT_FALLBACK = 'Please review the attached image(s).';

export interface ContinueManagedHarnessDeps {
  readonly getRun: (runId: string) => ManagedHarnessRunRecord | undefined;
  readonly steerRun: (runId: string, text: string, options?: SteerManagedHarnessOptions) => Promise<SteerManagedHarnessResult>;
  readonly spawnRun: (input: SpawnManagedHarnessInput) => Promise<ManagedHarnessRunRecord>;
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

function buildContinuationSpawnInput(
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
    ...(options?.attachments?.length ? { attachments: options.attachments } : {}),
    cwd: run.cwd,
    model: resolveContinuationModel(run, options, switchedHarness),
    providerId: switchedHarness ? undefined : (run.providerId ?? undefined),
    accountId: switchedHarness ? undefined : (run.agyAccountId ?? undefined),
    effort: options?.effort ?? run.effortLevel,
    permissionMode: run.permissionMode,
    notifyOnComplete: run.notifyOnComplete,
    affairKey: run.affairKey ?? undefined,
    ...(switchedHarness || !extId ? {} : { resumeExternalSessionId: extId }),
  };
}

export async function continueManagedHarnessRun(
  deps: ContinueManagedHarnessDeps,
  runId: string,
  text: string,
  options?: ContinueManagedHarnessOptions,
): Promise<ContinueManagedHarnessResult> {
  const trimmed = text.trim();
  const hasAttachments = Boolean(options?.attachments?.length);
  if (!trimmed && !hasAttachments) {
    throw Object.assign(new Error('Continuation text or attachments must be non-empty.'), { status: 400, code: 'VALIDATION_ERROR' });
  }
  const effectiveText = trimmed || IMAGE_ONLY_PROMPT_FALLBACK;
  const existing = deps.getRun(runId);
  if (!existing) {
    throw Object.assign(new Error(`Managed harness run "${runId}" not found.`), { status: 404, code: 'NOT_FOUND' });
  }
  if (existing.status === 'running') {
    const steerOpts = hasAttachments ? { attachments: options!.attachments } : undefined;
    const steerResult = await deps.steerRun(runId, effectiveText, steerOpts);
    if (steerResult.outcome !== 'not_running') {
      return { outcome: 'steered', runId: existing.runId, run: deps.getRun(runId) ?? existing, steerResult };
    }
  }
  const latest = deps.getRun(runId) ?? existing;
  const switchedHarness = Boolean(options?.harness && options.harness !== latest.harness);
  const extId = switchedHarness ? undefined : latest.externalSessionId?.trim();
  if (!switchedHarness && !extId) {
    throw Object.assign(
      new Error(`Managed harness run "${runId}" has no externalSessionId to continue.`),
      { status: 409, code: 'NO_EXTERNAL_SESSION' },
    );
  }
  const nextRun = await deps.spawnRun(buildContinuationSpawnInput(latest, effectiveText, extId, options));
  return { outcome: 'continued', runId: nextRun.runId, run: nextRun };
}
