/**
 * Purpose: Shared TypeScript contracts for Group Blackboard atomic payloads, affairs bus, and group workflows.
 * Context: Frozen Track T34 domain types shared across SQLite persistence, projection utilities, and daemon facades.
 * Exports/Usage: Re-exported by ./types.ts and ../contracts-workflow.ts.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly).
 */

export type WorkflowRunStatus = 'running' | 'paused' | 'completed' | 'aborted';

export type WorkflowStageStatus = 'pending' | 'running' | 'completed' | 'skipped' | 'failed';

export interface BlackboardEntryPayload {
  readonly topic?: string;
  readonly userRequest?: {
    readonly raw: string;
    readonly messageId?: string | null;
  };
  readonly companionUnderstanding?: {
    readonly normalized?: string;
    readonly inferredIntent?: string;
    readonly corrections?: readonly string[];
    readonly anchors?: readonly string[];
  };
  readonly botReply?: {
    readonly summary: string;
    readonly deliverables?: readonly string[];
    readonly messageId?: string | null;
  };
  readonly workflow?: {
    readonly runId: string;
    readonly stage: string;
    readonly status: WorkflowRunStatus;
  };
}

export type BlackboardAffairStatus = 'todo' | 'in_progress' | 'awaiting_verify' | 'done' | 'dropped';

export type AffairVerdict = 'pending' | 'passed' | 'failed';

export type AffairActorRole = 'companion' | 'lead' | 'worker' | 'verifier' | 'admin';

export interface AffairDeliverableReceipt {
  readonly actorId: string;
  readonly runId?: string | null;
  readonly summary: string;
  readonly files: readonly string[];
  readonly checks: readonly string[];
  readonly unresolvedRisks?: readonly string[];
  readonly recordedAt: string;
}

export interface AffairVerificationEvidence {
  readonly verifierId: string;
  readonly verdict: 'passed' | 'failed';
  readonly summary: string;
  readonly checks: readonly string[];
  readonly failedCriteria?: readonly string[];
  readonly recordedAt: string;
}

export interface BlackboardAffairRecord {
  readonly id: string;
  readonly conversationId: string;
  readonly affairKey: string;
  readonly status: BlackboardAffairStatus;
  readonly title: string;
  readonly outcome: string | null;
  readonly owner: string | null;
  readonly assignee: string | null;
  readonly workflowRunId: string | null;
  readonly stage: string | null;
  readonly dependsOn: readonly string[];
  readonly fromEntries: readonly string[];
  readonly files: readonly string[];
  readonly revision: number;
  readonly verdict: AffairVerdict;
  readonly deliverables: readonly AffairDeliverableReceipt[];
  readonly evidence: readonly AffairVerificationEvidence[];
  readonly updatedAt: string;
  readonly createdAt: string;
}

export interface GroupAffairsSnapshot {
  readonly done: readonly BlackboardAffairRecord[];
  readonly awaitingVerify: readonly BlackboardAffairRecord[];
  readonly inProgress: readonly BlackboardAffairRecord[];
  readonly todo: readonly BlackboardAffairRecord[];
  readonly dropped?: readonly BlackboardAffairRecord[];
}

export type AffairPatchAction = 'ADD' | 'UPDATE' | 'DONE' | 'DROP';

export interface AffairPatch {
  readonly action: AffairPatchAction;
  readonly affairKey?: string;
  readonly status?: BlackboardAffairStatus;
  readonly title?: string;
  readonly outcome?: string | null;
  readonly owner?: string | null;
  readonly assignee?: string | null;
  readonly workflowRunId?: string | null;
  readonly stage?: string | null;
  readonly dependsOn?: readonly string[];
  readonly fromEntries?: readonly string[];
  readonly files?: readonly string[];
  readonly expectedRevision?: number;
  readonly actorRole?: AffairActorRole;
  readonly verdict?: AffairVerdict;
  readonly deliverable?: AffairDeliverableReceipt;
  readonly evidence?: AffairVerificationEvidence;
}

export type BlackboardProjectionPreset =
  | 'compact'
  | 'affairs_only'
  | 'worker_brief'
  | 'verifier_audit'
  | 'distiller'
  | 'full';

export interface BlackboardProjectionOptions {
  readonly fields?: readonly string[];
  readonly excludeFields?: readonly string[];
  readonly preset?: BlackboardProjectionPreset;
}

export interface GroupWorkflowStageDef {
  readonly id: string;
  readonly label: string;
  readonly ownerPartnerId?: string | null;
  readonly description?: string;
  readonly optional?: boolean;
}

export interface GroupWorkflowDefinition {
  readonly id: string;
  readonly conversationId: string;
  readonly name: string;
  readonly description: string;
  readonly enabled: boolean;
  readonly activationHint?: string;
  readonly stages: readonly GroupWorkflowStageDef[];
  readonly updatedAt: string;
}

export interface UpsertGroupWorkflowInput {
  readonly id?: string;
  readonly name: string;
  readonly description?: string;
  readonly enabled?: boolean;
  readonly activationHint?: string;
  readonly stages: readonly GroupWorkflowStageDef[];
}

export interface WorkflowStageState {
  readonly status: WorkflowStageStatus;
  readonly startedAt?: string;
  readonly completedAt?: string;
  readonly note?: string;
}

export interface GroupWorkflowRun {
  readonly runId: string;
  readonly conversationId: string;
  readonly workflowId: string;
  readonly workflowName: string;
  readonly status: WorkflowRunStatus;
  readonly currentStageId: string | null;
  readonly affairId?: string | null;
  readonly stages: readonly GroupWorkflowStageDef[];
  readonly stageStates: Readonly<Record<string, WorkflowStageState>>;
  readonly activatedBy: string;
  readonly startedAt: string;
  readonly updatedAt: string;
  readonly completedAt?: string;
}

export interface GroupWorkflowSnapshot {
  readonly definition: GroupWorkflowDefinition | null;
  readonly activeRun: GroupWorkflowRun | null;
  readonly recentRuns: readonly GroupWorkflowRun[];
}

export interface ActivateWorkflowInput {
  readonly workflowId?: string;
  readonly name?: string;
  readonly stages?: readonly GroupWorkflowStageDef[];
  readonly affairId?: string;
  readonly initialNote?: string;
  readonly activatedBy?: string;
}

export interface AdvanceWorkflowInput {
  readonly runId?: string;
  readonly stageId: string;
  readonly status: WorkflowStageStatus;
  readonly note?: string;
  readonly nextStageId?: string;
  readonly verdict?: 'passed' | 'failed';
  readonly evidenceSummary?: string;
  readonly failedCriteria?: readonly string[];
  readonly verifierId?: string;
}

export type WorkflowControlAction = 'pause' | 'resume' | 'skip' | 'abort';
