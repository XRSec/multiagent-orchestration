/**
 * Purpose: Conversation-level dispatch job, worker question, and verify-lock cancellation helper for DispatchQueueService.
 * Context: Releases write-leases and open worker questions immediately when a conversation is trashed or deleted.
 * Exports/Usage: Export cancelDispatchJobsForConversation from './dispatch-conversation-cleanup.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), ../blackboard/dispatch-job-store.ts, ./dispatch-queue-helpers.ts.
 */
import type { DispatchJobStore } from '../blackboard/dispatch-job-store.ts';
import { abortDispatchJobExecution } from './dispatch-queue-helpers.ts';
import type { ManagedHarnessManager } from './managed-harness-manager.ts';
import type { PartnerSessionPool } from './session-pool.ts';
import type { VerifyLockManager } from './verify-lock.ts';

const TERMINAL_JOB_STATUSES = new Set(['completed', 'failed', 'cancelled']);

export async function cancelDispatchJobsForConversation(deps: {
  readonly jobStore: DispatchJobStore;
  readonly managedHarnessManager: ManagedHarnessManager;
  readonly sessionPool: PartnerSessionPool;
  readonly verifyLock: VerifyLockManager;
  readonly touchedFilesByJobId: Map<string, readonly string[]>;
  readonly replyNotifiedJobIds: Set<string>;
  readonly emitSnapshot: (conversationId: string) => void;
  readonly drainCwd: (cwd: string) => void;
}, conversationId: string, reason: string): Promise<number> {
  const nonTerminal = deps.jobStore
    .listJobs(conversationId)
    .filter((job) => !TERMINAL_JOB_STATUSES.has(job.status));
  const dismissedQuestions = deps.jobStore.dismissConversationQuestions(conversationId);
  const releasedLocks = deps.verifyLock.releaseByConversation(conversationId);
  const cwdsToDrain = new Set<string>();
  for (const job of nonTerminal) {
    deps.touchedFilesByJobId.delete(job.id);
    deps.replyNotifiedJobIds.delete(job.id);
    cwdsToDrain.add(job.cwd);
    await abortDispatchJobExecution(deps, job, reason);
  }
  if (nonTerminal.length > 0 || dismissedQuestions > 0 || releasedLocks.length > 0) {
    deps.emitSnapshot(conversationId);
  }
  for (const cwd of cwdsToDrain) deps.drainCwd(cwd);
  return nonTerminal.length;
}
