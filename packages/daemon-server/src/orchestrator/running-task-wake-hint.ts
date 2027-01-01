/**
 * Purpose: Concise running-task wake hint ('next') helpers for non-blocking dispatch and managed harness responses.
 * Context: Shared by dispatch-queue-helpers, dispatch-queue-service, and managed-harness-helpers to keep modules <= 500 lines.
 * Exports/Usage: Export ORCHESTRATOR_RUNNING_TASK_NEXT, shouldAttachDispatchJobNext, dispatchJobNextField, buildManageJobStatusResponse, shouldAttachManagedRunNext, withManagedRunNextHint.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true), ../contracts.ts, ../contracts-dispatch.ts.
 */
import type { ManagedHarnessRunRecord } from '../contracts.ts';
import type { DispatchJobRecord } from '../contracts-dispatch.ts';

export const ORCHESTRATOR_RUNNING_TASK_NEXT =
  'Task is still running with auto-wake enabled. End this turn without polling or sleeping; you will be woken automatically when it settles.';

const TERMINAL_DISPATCH_JOB_STATUSES = new Set(['completed', 'failed', 'cancelled']);

export function shouldAttachDispatchJobNext(
  job: Pick<DispatchJobRecord, 'status' | 'wakePolicy'>,
): boolean {
  return !TERMINAL_DISPATCH_JOB_STATUSES.has(job.status) && job.wakePolicy !== 'never';
}

export function dispatchJobNextField(
  job: Pick<DispatchJobRecord, 'status' | 'wakePolicy'>,
): { readonly next?: string } {
  return shouldAttachDispatchJobNext(job) ? { next: ORCHESTRATOR_RUNNING_TASK_NEXT } : {};
}

export function buildManageJobStatusResponse(job: DispatchJobRecord): Record<string, unknown> {
  return {
    job,
    ...dispatchJobNextField(job),
  };
}

export function shouldAttachManagedRunNext(
  run: Pick<ManagedHarnessRunRecord, 'status' | 'wakePolicy' | 'notifyOnComplete'>,
): boolean {
  return run.status === 'running' && run.wakePolicy !== 'never' && run.notifyOnComplete !== false;
}

export function withManagedRunNextHint<T extends object>(
  run: Pick<ManagedHarnessRunRecord, 'status' | 'wakePolicy' | 'notifyOnComplete'>,
  payload: T,
): T & { next?: string } {
  if (!shouldAttachManagedRunNext(run)) return payload;
  return { ...payload, next: ORCHESTRATOR_RUNNING_TASK_NEXT };
}
