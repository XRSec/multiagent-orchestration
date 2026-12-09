/**
 * Purpose: Pure workflow state slice, SSE reducer helper, and WorkflowProgressStrip view-model builder.
 * Context: Keeps daemonState.ts <= 500 lines and enables DOM-free unit testing of active-run gating.
 * Exports/Usage: Export WorkflowStoreSlice, createInitialWorkflowSlice, getActiveWorkflowRun, applyWorkflowUpdatedToState, buildWorkflowStripViewModel.
 * Prerequisites: ../types/index.ts.
 */
import {
  normalizeGroupWorkflowSnapshot,
  type GroupWorkflowRun,
  type GroupWorkflowSnapshot,
  type GroupWorkflowStageDef,
  type WorkflowStageStatus,
} from '../types/index.ts';

export interface WorkflowStoreSlice {
  workflowByConv: Record<string, GroupWorkflowSnapshot>;
  workflowBusyByConv: Record<string, boolean>;
}

export interface WorkflowStripStageItem {
  readonly id: string;
  readonly label: string;
  readonly ownerPartnerId: string | null;
  readonly description: string | null;
  readonly optional: boolean;
  readonly status: WorkflowStageStatus;
  readonly isCurrent: boolean;
  readonly note: string | null;
}

export interface WorkflowStripViewModel {
  readonly runId: string;
  readonly workflowId: string;
  readonly workflowName: string;
  readonly status: 'running' | 'paused';
  readonly affairId: string | null;
  readonly currentStageId: string | null;
  readonly stages: readonly WorkflowStripStageItem[];
  readonly canPause: boolean;
  readonly canResume: boolean;
  readonly canSkip: boolean;
  readonly canAbort: boolean;
}

export function createInitialWorkflowSlice(): WorkflowStoreSlice {
  return { workflowByConv: {}, workflowBusyByConv: {} };
}

export function getActiveWorkflowRun(snapshot?: GroupWorkflowSnapshot | null): GroupWorkflowRun | null {
  const run = snapshot?.activeRun;
  if (!run) return null;
  if (run.status !== 'running' && run.status !== 'paused') return null;
  return run;
}

export function applyWorkflowUpdatedToState<T extends WorkflowStoreSlice>(
  state: T,
  conversationId: string,
  workflow: GroupWorkflowSnapshot,
): T {
  if (!conversationId) return state;
  const normalized = normalizeGroupWorkflowSnapshot(workflow, conversationId);
  return {
    ...state,
    workflowByConv: {
      ...state.workflowByConv,
      [conversationId]: normalized,
    },
  };
}

function toWorkflowStripStageItem(
  stage: GroupWorkflowStageDef,
  run: GroupWorkflowRun,
): WorkflowStripStageItem {
  const state = run.stageStates[stage.id];
  const isCurrent = run.currentStageId === stage.id;
  const fallbackStatus: WorkflowStageStatus = isCurrent && run.status === 'running' ? 'running' : 'pending';
  return {
    id: stage.id,
    label: stage.label,
    ownerPartnerId: stage.ownerPartnerId ?? null,
    description: stage.description ?? null,
    optional: Boolean(stage.optional),
    status: state?.status ?? fallbackStatus,
    isCurrent,
    note: state?.note ?? null,
  };
}

export function buildWorkflowStripViewModel(
  snapshot?: GroupWorkflowSnapshot | null,
): WorkflowStripViewModel | null {
  const run = getActiveWorkflowRun(snapshot);
  if (!run) return null;
  const defStages = snapshot?.definition?.stages ?? [];
  const rawStages = run.stages.length > 0 ? run.stages : defStages;
  const stages = rawStages.map((stage) => toWorkflowStripStageItem(stage, run));
  return {
    runId: run.runId,
    workflowId: run.workflowId,
    workflowName: run.workflowName,
    status: run.status === 'paused' ? 'paused' : 'running',
    affairId: run.affairId ?? null,
    currentStageId: run.currentStageId,
    stages,
    canPause: run.status === 'running',
    canResume: run.status === 'paused',
    canSkip: run.currentStageId !== null,
    canAbort: true,
  };
}
