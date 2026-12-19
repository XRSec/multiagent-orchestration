/**
 * Purpose: Frozen facade and SSE stream payload contracts for T34 Workflow & Affairs Blackboard APIs.
 * Context: Split out from ./contracts.ts to keep contract modules concise and backwards-compatible for test mocks.
 * Exports/Usage: Export DaemonWorkflowBlackboardFacade, WorkflowUpdatedStreamPayload, and workflow/affair types.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly) and ./blackboard/workflow-types.ts.
 */
import type {
  ActivateWorkflowInput,
  AdvanceWorkflowInput,
  AffairPatch,
  BlackboardProjectionPreset,
  GroupAffairsSnapshot,
  GroupWorkflowRun,
  GroupWorkflowSnapshot,
  UpsertGroupWorkflowInput,
  WorkflowControlAction,
} from './blackboard/workflow-types.ts';

export type * from './blackboard/workflow-types.ts';

export interface WorkflowUpdatedStreamPayload {
  readonly type: 'workflow_updated';
  readonly conversationId: string;
  readonly workflow: GroupWorkflowSnapshot;
}

export interface ReadBlackboardFilteredInput {
  readonly threadId?: string | null;
  readonly conversationId?: string;
  readonly cwd?: string;
  readonly fields?: readonly string[];
  readonly excludeFields?: readonly string[];
  readonly preset?: BlackboardProjectionPreset;
  readonly entryLimit?: number;
  readonly callerConversationId?: string;
  readonly callerPartnerId?: string;
  readonly callerCwd?: string;
  readonly isMbotControlAuthorized?: boolean;
}

export interface DaemonWorkflowBlackboardFacade {
  readBlackboardFiltered(input: ReadBlackboardFilteredInput): Record<string, unknown>;
  getConversationAffairs(conversationId: string): GroupAffairsSnapshot;
  patchConversationAffairs(
    conversationId: string,
    patches: readonly AffairPatch[],
  ): { affairs: GroupAffairsSnapshot; applied: number };
  getConversationWorkflow(conversationId: string): GroupWorkflowSnapshot;
  upsertConversationWorkflow(
    conversationId: string,
    input: UpsertGroupWorkflowInput,
  ): GroupWorkflowSnapshot;
  deleteConversationWorkflow(conversationId: string): GroupWorkflowSnapshot;
  activateConversationWorkflow(
    conversationId: string,
    input: ActivateWorkflowInput,
  ): { workflow: GroupWorkflowSnapshot; run: GroupWorkflowRun };
  advanceConversationWorkflow(
    conversationId: string,
    input: AdvanceWorkflowInput,
  ): { workflow: GroupWorkflowSnapshot; run: GroupWorkflowRun };
  controlConversationWorkflowRun(
    conversationId: string,
    runId: string,
    action: WorkflowControlAction,
  ): { workflow: GroupWorkflowSnapshot; run: GroupWorkflowRun };
}
