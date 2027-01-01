/** Purpose: Bind partner jobs to durable turn identities and launch settings.
 * Context: Direct sends, queued delivery and broker reattachment share the same turn ID.
 * Exports: Turn matching, launch options, model pinning and follow-up fields. */
import { randomUUID } from 'node:crypto';
import type { DispatchJobInput } from '@multiagent/agent-bridge';
import { SessionPermissionModeSchema } from '@multiagent/agent-bridge/contracts';
import { buildScopeKey } from '../db/sqlite-store.ts';
import type { DispatchJobStore } from '../blackboard/dispatch-job-store.ts';
import type { ConversationRecord, ManagedHarnessRunRecord } from '../contracts.ts';
import type { DispatchJobRecord } from '../contracts-dispatch.ts';

export interface ReconcileDispatchDeps {
  readonly store: { getConversation(id: string): ConversationRecord | undefined };
  readonly jobStore: DispatchJobStore;
  readonly getManagedRun: (runId: string) => ManagedHarnessRunRecord | undefined;
  readonly isPartnerRunning: (job: DispatchJobRecord) => boolean;
  readonly onSettled: (job: DispatchJobRecord) => void;
}

function classifyStaleJob(job: DispatchJobRecord, deps: ReconcileDispatchDeps): { status: 'completed' | 'failed' | 'cancelled'; summary: string | null; error: string | null } | null {
  const conv = deps.store.getConversation(job.conversationId);
  if (!conv || conv.trashedAt !== null) return { status: 'cancelled', summary: job.resultSummary, error: 'Conversation archived or trashed' };
  if (job.targetKind === 'subagent') {
    const run = job.runId ? deps.getManagedRun(job.runId) : undefined;
    if (job.status === 'running' && (!run || run.status !== 'running')) {
      const status = run?.status === 'completed' ? 'completed' : run?.status === 'aborted' ? 'cancelled' : 'failed';
      return { status, summary: job.resultSummary ?? run?.finalOutput ?? null, error: status === 'completed' ? null : (run?.errorMessage ?? 'Subagent run interrupted before completion') };
    }
    if (job.status === 'waiting_lead_answer' && (!run || run.status === 'failed' || run.status === 'aborted')) {
      return { status: run?.status === 'aborted' ? 'cancelled' : 'failed', summary: job.resultSummary ?? run?.finalOutput ?? null, error: run?.errorMessage ?? 'Subagent exited before answer' };
    }
    return null;
  }
  if (job.status === 'running' && !deps.isPartnerRunning(job)) {
    return { status: 'failed', summary: job.resultSummary, error: 'Partner turn interrupted before completion' };
  }
  return null;
}

export function reconcileStaleDispatchJobs(deps: ReconcileDispatchDeps): number {
  let count = 0;
  const nowIso = new Date().toISOString();
  for (const job of deps.jobStore.listNonTerminalJobs()) {
    const next = classifyStaleJob(job, deps);
    if (!next) continue;
    const settled = deps.jobStore.updateJob(job.id, {
      status: next.status, resultSummary: next.summary, errorMessage: next.error, completedAt: nowIso, blockedByJobIds: [],
    });
    deps.onSettled(settled);
    count += 1;
  }
  return count;
}

export function reconcileStaleDispatchQueue(deps: {
  readonly store: ReconcileDispatchDeps['store'];
  readonly jobStore: DispatchJobStore;
  readonly getManagedRun: ReconcileDispatchDeps['getManagedRun'];
  readonly isPartnerRunning: ReconcileDispatchDeps['isPartnerRunning'];
  readonly clearTouched: (jobId: string) => void;
  readonly emitSnapshot: (convId: string) => void;
  readonly drainCwd: (cwd: string) => void;
}): number {
  const convs = new Set<string>();
  const cwds = new Set<string>();
  const count = reconcileStaleDispatchJobs({
    store: deps.store, jobStore: deps.jobStore, getManagedRun: deps.getManagedRun, isPartnerRunning: deps.isPartnerRunning,
    onSettled: (j) => { deps.clearTouched(j.id); convs.add(j.conversationId); cwds.add(j.cwd); },
  });
  for (const cid of convs) deps.emitSnapshot(cid);
  for (const cwd of cwds) deps.drainCwd(cwd);
  return count;
}

export interface DispatchSettlement {
  conversationId: string; threadId: string | null; partnerId: string;
  scopeKey: string; turnId?: string; outcome: 'completed' | 'error'; summary: string;
}

export function launchOptions(input?: DispatchJobInput, previous?: DispatchJobRecord['launch']) {
  const { harness: previousHarness, model: previousModel, permissionMode: previousMode } = previous ?? {};
  const harness = input?.harness ?? previousHarness;
  const model = input?.model ?? previousModel;
  const permissionMode = SessionPermissionModeSchema.optional().parse(input?.permissionMode ?? previousMode);
  return [harness, model, permissionMode].some(Boolean) ? { harness, model, permissionMode } : undefined;
}

export function partnerTurn(store: DispatchJobStore, job: DispatchJobRecord) {
  const turnId = `dispatch:${job.id}:${randomUUID()}`;
  store.updateJob(job.id, { partnerTurnId: turnId });
  return { messageId: turnId, dispatchTurnId: turnId, dispatchLaunch: job.launch };
}

export function matchPartnerTurn(store: DispatchJobStore, input: DispatchSettlement) {
  const turnId = input.turnId;
  if (!turnId?.startsWith('dispatch:')) return;
  const job = store.getJob(turnId.split(':')[1]);
  if (!job || job.targetKind !== 'partner' || job.partnerTurnId !== turnId) return;
  if (input.scopeKey !== buildScopeKey(job.conversationId, job.threadId, job.targetPartnerId)) return;
  if (input.scopeKey !== buildScopeKey(input.conversationId, input.threadId, input.partnerId)) return;
  return job;
}

export function isPinnedModel(model?: string | null): boolean {
  return Boolean(model) && model !== 'inherit';
}

export function followUpFields(job: DispatchJobRecord, followUp?: { title: string; callerId: string; input: DispatchJobInput }) {
  const { callerId, title } = followUp ?? {};
  const { affairKey, waveId, wakePolicy } = followUp?.input ?? {};
  return {
    parentPartnerId: callerId ?? job.parentPartnerId,
    title: title ?? `Steer follow-up: ${job.title}`, affairKey: affairKey ?? job.affairKey,
    waveId: waveId ?? job.waveId, wakePolicy: wakePolicy ?? job.wakePolicy,
  };
}
