/** Purpose: Bind partner jobs to durable turn identities and launch settings.
 * Context: Direct sends, queued delivery and broker reattachment share the same turn ID.
 * Exports: Turn matching, launch options, model pinning and follow-up fields. */
import { randomUUID } from 'node:crypto';
import type { DispatchJobInput } from '@multiagent/agent-bridge';
import { SessionPermissionModeSchema } from '@multiagent/agent-bridge/contracts';
import { buildScopeKey } from '../db/sqlite-store.ts';
import type { DispatchJobStore } from '../blackboard/dispatch-job-store.ts';
import type { DispatchJobRecord } from '../contracts-dispatch.ts';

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
