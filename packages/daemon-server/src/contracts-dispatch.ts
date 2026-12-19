/**
 * Purpose: Wire contracts for Track T77 Group Lead dispatch queue, worker questions, single-repo verify mutex, and live SSE snapshots.
 * Context: Sibling contract module re-exported by contracts.ts to keep contracts.ts <= 500 lines.
 * Exports/Usage: Export DispatchJobStatus, DispatchJobRecord, WorkerQuestionRecord, VerifyLockSnapshot, DispatchJobsSnapshot, DispatchJobsUpdatedStreamPayload, and DaemonDispatchJobsFacade.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly & verbatimModuleSyntax TS).
 */

export const DISPATCH_JOB_STATUSES = [
  'queued',
  'blocked_by_conflict',
  'running',
  'waiting_lead_answer',
  'completed',
  'failed',
  'cancelled',
] as const;

export type DispatchJobStatus = (typeof DISPATCH_JOB_STATUSES)[number];
export type DispatchJobTargetKind = 'subagent' | 'partner';
export type DispatchJobMode = 'read_only' | 'write';
export type DispatchJobDelivery = 'new' | 'queue' | 'steer' | 'preempt';
export type DispatchWakePolicy = 'each' | 'on_error_or_wave_idle' | 'never';
export type WorkerQuestionStatus = 'pending' | 'answered' | 'dismissed';

export interface DispatchJobRecord {
  readonly id: string;
  readonly conversationId: string;
  readonly threadId: string | null;
  readonly cwd: string;
  readonly parentPartnerId: string;
  readonly targetPartnerId: string;
  readonly targetKind: DispatchJobTargetKind;
  readonly runId: string | null;
  readonly partnerTurnId?: string;
  readonly launch?: Pick<import('@multiagent/agent-bridge').DispatchJobInput, 'model' | 'harness' | 'permissionMode'>;
  readonly mode: DispatchJobMode;
  readonly writePaths: readonly string[];
  readonly delivery: DispatchJobDelivery;
  readonly status: DispatchJobStatus;
  readonly title: string;
  readonly brief: string;
  readonly affairKey: string | null;
  readonly waveId: string | null;
  readonly wakePolicy: DispatchWakePolicy;
  readonly blockedByJobIds: readonly string[];
  readonly priority: number;
  readonly resultSummary: string | null;
  readonly errorMessage: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly completedAt: string | null;
}

export interface WorkerQuestionRecord {
  readonly id: string;
  readonly jobId: string | null;
  readonly conversationId: string;
  readonly threadId: string | null;
  readonly fromPartnerId: string;
  readonly toLeadId: string;
  readonly question: string;
  readonly context: string | null;
  readonly options: readonly string[];
  readonly status: WorkerQuestionStatus;
  readonly answer: string | null;
  readonly grantedPaths: readonly string[];
  readonly createdAt: string;
  readonly answeredAt: string | null;
}

export interface VerifyLockHolderSnapshot {
  readonly partnerId: string;
  readonly label: string;
  readonly acquiredAt: string;
  readonly expiresAt: string;
}

export interface VerifyLockSnapshot {
  readonly cwd: string;
  readonly locked: boolean;
  readonly holder?: VerifyLockHolderSnapshot;
}

export interface DispatchJobsSnapshot {
  readonly conversationId: string;
  readonly jobs: readonly DispatchJobRecord[];
  readonly pendingQuestions: readonly WorkerQuestionRecord[];
  readonly verifyLock: VerifyLockSnapshot | null;
}

export interface DispatchJobsUpdatedStreamPayload {
  readonly type: 'dispatch_jobs_updated';
  readonly conversationId: string;
  readonly snapshot: DispatchJobsSnapshot;
}

export interface DaemonDispatchJobsFacade {
  getConversationDispatchJobs?(conversationId: string): DispatchJobsSnapshot;
}
