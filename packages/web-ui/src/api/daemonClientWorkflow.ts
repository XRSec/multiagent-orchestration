/**
 * Purpose: Typed HTTP REST client methods for Group Workflow snapshot lookup and runtime control actions.
 * Context: Split out from daemonClient.ts to keep client modules <= 500 lines and mirror T34 /workflow endpoints.
 * Exports/Usage: Export WorkflowDaemonClientMethods, WorkflowOptionalClientMethods, and buildWorkflowClientMethods.
 * Prerequisites: ../types/index.ts.
 */
import {
  normalizeGroupWorkflowRun,
  normalizeGroupWorkflowSnapshot,
  type GroupWorkflowRun,
  type GroupWorkflowSnapshot,
  type WorkflowControlAction,
  type WorkflowControlResult,
} from '../types/index.ts';

export interface WorkflowOptionalClientMethods {
  getConversationWorkflow?(conversationId: string): Promise<GroupWorkflowSnapshot>;
  controlConversationWorkflowRun?(
    conversationId: string,
    runId: string,
    action: WorkflowControlAction,
  ): Promise<WorkflowControlResult>;
}

export interface WorkflowDaemonClientMethods {
  getConversationWorkflow(conversationId: string): Promise<GroupWorkflowSnapshot>;
  controlConversationWorkflowRun(
    conversationId: string,
    runId: string,
    action: WorkflowControlAction,
  ): Promise<WorkflowControlResult>;
}

type GetFn = <T>(path: string) => Promise<T>;
type SendFn = <T>(method: 'POST' | 'PUT' | 'PATCH' | 'DELETE', path: string, body?: unknown) => Promise<T>;

function normalizeControlResult(
  conversationId: string,
  runId: string,
  raw: unknown,
): WorkflowControlResult {
  const obj = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const workflow = normalizeGroupWorkflowSnapshot(obj.workflow ?? raw, conversationId);
  const parsedRun = normalizeGroupWorkflowRun(obj.run, conversationId);
  const fallbackRun: GroupWorkflowRun =
    parsedRun ??
    workflow.activeRun ??
    workflow.recentRuns.find((r) => r.runId === runId) ?? {
      runId,
      conversationId,
      workflowId: workflow.definition?.id ?? 'workflow',
      workflowName: workflow.definition?.name ?? 'Workflow',
      status: 'aborted',
      currentStageId: null,
      stages: workflow.definition?.stages ?? [],
      stageStates: {},
      activatedBy: 'user',
      startedAt: '',
      updatedAt: '',
    };
  return { workflow, run: fallbackRun };
}

export function buildWorkflowClientMethods(get: GetFn, send: SendFn): WorkflowDaemonClientMethods {
  return {
    getConversationWorkflow: async (conversationId: string) =>
      normalizeGroupWorkflowSnapshot(
        await get<unknown>(`/api/conversations/${encodeURIComponent(conversationId)}/workflow`),
        conversationId,
      ),
    controlConversationWorkflowRun: async (
      conversationId: string,
      runId: string,
      action: WorkflowControlAction,
    ) => {
      const raw = await send<unknown>(
        'POST',
        `/api/conversations/${encodeURIComponent(conversationId)}/workflow/runs/${encodeURIComponent(runId)}/control`,
        { action },
      );
      return normalizeControlResult(conversationId, runId, raw);
    },
  };
}
