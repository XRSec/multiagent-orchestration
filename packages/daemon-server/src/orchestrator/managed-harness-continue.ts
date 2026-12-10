/**
 * Purpose: Post-completion continuation and live steer delegation helper for Broker-managed child harnesses.
 * Context: Keeps managed-harness-manager.ts <= 500 lines while supporting Track T86 /api/managed-harnesses/:runId/continue.
 * Exports/Usage: Export continueManagedHarnessRun and ContinueManagedHarnessDeps from './managed-harness-continue.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly) and ../contracts.ts.
 */
import type {
  ContinueManagedHarnessResult,
  ManagedHarnessRunRecord,
  SpawnManagedHarnessInput,
  SteerManagedHarnessResult,
} from '../contracts.ts';

export interface ContinueManagedHarnessDeps {
  readonly getRun: (runId: string) => ManagedHarnessRunRecord | undefined;
  readonly steerRun: (runId: string, text: string) => Promise<SteerManagedHarnessResult>;
  readonly spawnRun: (input: SpawnManagedHarnessInput) => Promise<ManagedHarnessRunRecord>;
}

function buildContinuationSpawnInput(run: ManagedHarnessRunRecord, prompt: string, extId: string): SpawnManagedHarnessInput {
  return {
    parentConversationId: run.parentConversationId,
    parentThreadId: run.parentThreadId,
    parentPartnerId: run.parentPartnerId,
    harness: run.harness,
    role: run.role,
    title: run.title,
    prompt,
    cwd: run.cwd,
    model: run.requestedModel ?? run.resolvedModel,
    providerId: run.providerId ?? undefined,
    accountId: run.agyAccountId ?? undefined,
    effort: run.effortLevel,
    permissionMode: run.permissionMode,
    notifyOnComplete: run.notifyOnComplete,
    affairKey: run.affairKey ?? undefined,
    resumeExternalSessionId: extId,
  };
}

export async function continueManagedHarnessRun(
  deps: ContinueManagedHarnessDeps,
  runId: string,
  text: string,
): Promise<ContinueManagedHarnessResult> {
  const trimmed = text.trim();
  if (!trimmed) {
    throw Object.assign(new Error('Continuation text must be non-empty.'), { status: 400, code: 'VALIDATION_ERROR' });
  }
  const existing = deps.getRun(runId);
  if (!existing) {
    throw Object.assign(new Error(`Managed harness run "${runId}" not found.`), { status: 404, code: 'NOT_FOUND' });
  }
  if (existing.status === 'running') {
    const steerResult = await deps.steerRun(runId, trimmed);
    if (steerResult.outcome !== 'not_running') {
      return { outcome: 'steered', runId: existing.runId, run: deps.getRun(runId) ?? existing, steerResult };
    }
  }
  const latest = deps.getRun(runId) ?? existing;
  const extId = latest.externalSessionId?.trim();
  if (!extId) {
    throw Object.assign(
      new Error(`Managed harness run "${runId}" has no externalSessionId to continue.`),
      { status: 409, code: 'NO_EXTERNAL_SESSION' },
    );
  }
  const nextRun = await deps.spawnRun(buildContinuationSpawnInput(latest, trimmed, extId));
  return { outcome: 'continued', runId: nextRun.runId, run: nextRun };
}
