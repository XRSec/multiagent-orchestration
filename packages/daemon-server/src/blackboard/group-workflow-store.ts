/**
 * Purpose: SQLite WAL-backed GroupWorkflowStore for per-conversation declarative workflow definitions and run lifecycles.
 * Context: Persists group_workflows and group_workflow_runs and emits workflow_updated SSE payloads via callback.
 * Exports/Usage: Export GroupWorkflowStore and GroupWorkflowStoreOptions from './group-workflow-store.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), node:sqlite, ../db/blackboard-schema.ts, and ./workflow-types.ts.
 */
import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { WorkflowUpdatedStreamPayload } from '../contracts-workflow.ts';
import { initializeBlackboardSchema } from '../db/blackboard-schema.ts';
import { asNumber, asOptString, asString, parseJson, type SqlRow } from '../db/schema.ts';
import { dt } from '../i18n/index.ts';
import { GroupAffairsStore } from './group-affairs-store.ts';
import type {
  ActivateWorkflowInput,
  AdvanceWorkflowInput,
  AffairVerificationEvidence,
  GroupWorkflowDefinition,
  GroupWorkflowRun,
  GroupWorkflowSnapshot,
  GroupWorkflowStageDef,
  UpsertGroupWorkflowInput,
  WorkflowControlAction,
  WorkflowRunStatus,
  WorkflowStageState,
  WorkflowStageStatus,
} from './workflow-types.ts';

export interface GroupWorkflowStoreOptions {
  readonly onWorkflowUpdated?: (event: WorkflowUpdatedStreamPayload) => void;
  readonly affairsStore?: GroupAffairsStore;
}

const MAX_WORKFLOW_STAGES = 20;
const VALID_STAGE_STATUSES = new Set<WorkflowStageStatus>(['pending', 'running', 'completed', 'skipped', 'failed']);

function requireConversationId(conversationId: string): string {
  const trimmed = conversationId.trim();
  if (!trimmed) throw new Error('[WORKFLOW_INVALID_INPUT] conversationId must be non-empty');
  return trimmed;
}

function normalizeStageDef(stage: GroupWorkflowStageDef, idx: number, seen: Set<string>): GroupWorkflowStageDef {
  const id = typeof stage?.id === 'string' ? stage.id.trim() : '';
  const label = typeof stage?.label === 'string' ? stage.label.trim() : '';
  if (!id) throw new Error(`[WORKFLOW_INVALID_INPUT] stage[${idx}].id must be non-empty`);
  if (!label) throw new Error(`[WORKFLOW_INVALID_INPUT] stage[${idx}].label must be non-empty`);
  if (seen.has(id)) throw new Error(`[WORKFLOW_INVALID_INPUT] duplicate stage id "${id}"`);
  seen.add(id);
  return {
    id,
    label,
    ...(stage.ownerPartnerId !== undefined ? { ownerPartnerId: stage.ownerPartnerId } : {}),
    ...(stage.description !== undefined ? { description: stage.description } : {}),
    ...(stage.optional !== undefined ? { optional: stage.optional } : {}),
  };
}

function validateAndNormalizeStages(stages: readonly GroupWorkflowStageDef[]): GroupWorkflowStageDef[] {
  if (!Array.isArray(stages) || stages.length === 0) {
    throw new Error('[WORKFLOW_INVALID_INPUT] stages must be a non-empty array');
  }
  if (stages.length > MAX_WORKFLOW_STAGES) {
    throw new Error(`[WORKFLOW_INVALID_INPUT] stages must contain at most ${MAX_WORKFLOW_STAGES} items`);
  }
  const seen = new Set<string>();
  return stages.map((stage, idx) => normalizeStageDef(stage, idx, seen));
}

function mapDefinitionRow(row: SqlRow): GroupWorkflowDefinition {
  const activationHint = asOptString(row.activation_hint);
  return {
    id: asString(row.id),
    conversationId: asString(row.conversation_id),
    name: asString(row.name),
    description: asString(row.description),
    enabled: asNumber(row.enabled) === 1,
    ...(activationHint !== undefined ? { activationHint } : {}),
    stages: parseJson<GroupWorkflowStageDef[]>(row.stages_json, []),
    updatedAt: asString(row.updated_at),
  };
}

function mapRunRow(row: SqlRow): GroupWorkflowRun {
  const completedAt = asOptString(row.completed_at);
  return {
    runId: asString(row.run_id),
    conversationId: asString(row.conversation_id),
    workflowId: asString(row.workflow_id),
    workflowName: asString(row.workflow_name),
    status: asString(row.status) as WorkflowRunStatus,
    currentStageId: asOptString(row.current_stage_id) ?? null,
    affairId: asOptString(row.affair_id) ?? null,
    stages: parseJson<GroupWorkflowStageDef[]>(row.stages_json, []),
    stageStates: parseJson<Record<string, WorkflowStageState>>(row.stage_states_json, {}),
    activatedBy: asString(row.activated_by),
    startedAt: asString(row.started_at),
    updatedAt: asString(row.updated_at),
    ...(completedAt !== undefined ? { completedAt } : {}),
  };
}

function buildInitialStageStates(
  stages: readonly GroupWorkflowStageDef[],
  now: string,
  initialNote?: string,
): Record<string, WorkflowStageState> {
  const states: Record<string, WorkflowStageState> = {};
  for (let i = 0; i < stages.length; i += 1) {
    const stageId = stages[i]!.id;
    states[stageId] =
      i === 0
        ? { status: 'running', startedAt: now, ...(initialNote !== undefined ? { note: initialNote } : {}) }
        : { status: 'pending' };
  }
  return states;
}

function updateTargetStageState(
  prev: WorkflowStageState | undefined,
  input: AdvanceWorkflowInput,
  now: string,
): WorkflowStageState {
  const note = input.note !== undefined ? input.note : prev?.note;
  const isTerminal = input.status === 'completed' || input.status === 'skipped' || input.status === 'failed';
  const startedAt = prev?.startedAt ?? (input.status === 'pending' ? undefined : now);
  return {
    status: input.status,
    ...(startedAt !== undefined ? { startedAt } : {}),
    ...(isTerminal ? { completedAt: now } : {}),
    ...(note !== undefined ? { note } : {}),
  };
}

function pickNextStage(
  stages: readonly GroupWorkflowStageDef[],
  states: Readonly<Record<string, WorkflowStageState>>,
  explicitNextId?: string,
): GroupWorkflowStageDef | undefined {
  if (explicitNextId !== undefined) {
    const trimmed = explicitNextId.trim();
    const matched = stages.find((s) => s.id === trimmed);
    if (!matched) {
      throw new Error(`[WORKFLOW_STAGE_NOT_FOUND] nextStageId "${trimmed}" does not exist in workflow run`);
    }
    return matched;
  }
  return stages.find((s) => states[s.id]?.status === 'pending' || states[s.id]?.status === 'failed');
}

function computeAdvanceOutcome(
  run: GroupWorkflowRun,
  input: AdvanceWorkflowInput,
  nextStates: Record<string, WorkflowStageState>,
  now: string,
): { status: WorkflowRunStatus; currentStageId: string | null; completedAt: string | null } {
  if (input.status === 'completed' || input.status === 'skipped') {
    const nextStage = pickNextStage(run.stages, nextStates, input.nextStageId);
    if (nextStage) {
      const prevNext = nextStates[nextStage.id];
      nextStates[nextStage.id] = {
        status: 'running',
        startedAt: prevNext?.startedAt ?? now,
        ...(prevNext?.note !== undefined ? { note: prevNext.note } : {}),
      };
      return { status: 'running', currentStageId: nextStage.id, completedAt: null };
    }
    const remainingRunning = run.stages.find((s) => nextStates[s.id]?.status === 'running');
    if (remainingRunning) {
      return { status: 'running', currentStageId: remainingRunning.id, completedAt: null };
    }
    return { status: 'completed', currentStageId: null, completedAt: now };
  }
  if (input.status === 'failed') {
    return { status: 'paused', currentStageId: input.stageId, completedAt: null };
  }
  if (input.status === 'running') {
    return { status: 'running', currentStageId: input.stageId, completedAt: null };
  }
  return { status: run.status, currentStageId: run.currentStageId, completedAt: null };
}

function resolveRewindStageId(
  stages: readonly GroupWorkflowStageDef[],
  currentStageId: string,
  explicitNextId?: string,
): string {
  if (explicitNextId !== undefined) {
    const trimmed = explicitNextId.trim();
    const matched = stages.find((s) => s.id === trimmed);
    if (!matched) {
      throw new Error(`[WORKFLOW_STAGE_NOT_FOUND] nextStageId "${trimmed}" does not exist in workflow run`);
    }
    return matched.id;
  }
  const idx = stages.findIndex((s) => s.id === currentStageId);
  return stages[idx > 0 ? idx - 1 : 0]!.id;
}

function applyVerdictAdvance(
  run: GroupWorkflowRun,
  input: AdvanceWorkflowInput,
  nextStates: Record<string, WorkflowStageState>,
  now: string,
): { status: WorkflowRunStatus; currentStageId: string | null; completedAt: string | null; summary: string } {
  if (input.verdict === 'failed') {
    const summary = input.evidenceSummary?.trim() || input.note?.trim() || 'Verification failed';
    const rewindStageId = resolveRewindStageId(run.stages, input.stageId, input.nextStageId);
    const prev = nextStates[input.stageId];
    nextStates[input.stageId] = { status: 'failed', startedAt: prev?.startedAt ?? now, completedAt: now, note: summary };
    if (rewindStageId !== input.stageId) {
      const prevTarget = nextStates[rewindStageId];
      nextStates[rewindStageId] = { status: 'running', startedAt: prevTarget?.startedAt ?? now, ...(prevTarget?.note !== undefined ? { note: prevTarget.note } : {}) };
    }
    return { status: 'running', currentStageId: rewindStageId, completedAt: null, summary };
  }
  const summary = input.evidenceSummary?.trim() || input.note?.trim() || 'Verification passed';
  const completedInput: AdvanceWorkflowInput = { ...input, status: 'completed', note: summary };
  nextStates[input.stageId] = updateTargetStageState(nextStates[input.stageId], completedInput, now);
  return { ...computeAdvanceOutcome(run, completedInput, nextStates, now), summary };
}

function buildVerdictEvidence(
  input: AdvanceWorkflowInput,
  verdict: 'passed' | 'failed',
  summary: string,
  now: string,
): AffairVerificationEvidence {
  return {
    verifierId: input.verifierId?.trim() || 'verifier',
    verdict,
    summary,
    checks: [],
    ...(input.failedCriteria?.length ? { failedCriteria: [...input.failedCriteria] } : {}),
    recordedAt: now,
  };
}

export class GroupWorkflowStore {
  readonly db: DatabaseSync;
  private readonly affairsStore: GroupAffairsStore;
  private onWorkflowUpdated?: (event: WorkflowUpdatedStreamPayload) => void;

  constructor(db: DatabaseSync, options?: GroupWorkflowStoreOptions) {
    this.db = db;
    this.onWorkflowUpdated = options?.onWorkflowUpdated;
    this.affairsStore = options?.affairsStore ?? new GroupAffairsStore(db);
    initializeBlackboardSchema(db);
  }

  setOnWorkflowUpdated(cb?: (event: WorkflowUpdatedStreamPayload) => void): void {
    this.onWorkflowUpdated = cb;
  }

  getWorkflow(conversationId: string): GroupWorkflowDefinition | null {
    const convId = requireConversationId(conversationId);
    const row = this.db.prepare('SELECT * FROM group_workflows WHERE conversation_id = ?').get(convId) as SqlRow | undefined;
    return row ? mapDefinitionRow(row) : null;
  }

  upsertWorkflow(conversationId: string, input: UpsertGroupWorkflowInput): GroupWorkflowSnapshot {
    const convId = requireConversationId(conversationId);
    const name = typeof input.name === 'string' ? input.name.trim() : '';
    if (!name) throw new Error('[WORKFLOW_INVALID_INPUT] workflow name must be non-empty');
    const stages = validateAndNormalizeStages(input.stages);
    const id = input.id?.trim() || this.getWorkflow(convId)?.id || `wf_${randomUUID().slice(0, 8)}`;
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO group_workflows (id, conversation_id, name, description, enabled, activation_hint, stages_json, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(conversation_id) DO UPDATE SET
           id = excluded.id, name = excluded.name, description = excluded.description,
           enabled = excluded.enabled, activation_hint = excluded.activation_hint,
           stages_json = excluded.stages_json, updated_at = excluded.updated_at`,
      )
      .run(id, convId, name, input.description ?? '', input.enabled === false ? 0 : 1, input.activationHint ?? null, JSON.stringify(stages), now);
    return this.emitWorkflowUpdated(convId);
  }

  deleteWorkflow(conversationId: string): GroupWorkflowSnapshot {
    const convId = requireConversationId(conversationId);
    this.db.prepare('DELETE FROM group_workflows WHERE conversation_id = ?').run(convId);
    return this.emitWorkflowUpdated(convId);
  }

  getWorkflowSnapshot(conversationId: string, recentLimit = 5): GroupWorkflowSnapshot {
    const convId = requireConversationId(conversationId);
    const limit = Math.max(1, Math.min(Math.trunc(recentLimit), 50));
    const recentRows = this.db
      .prepare('SELECT * FROM group_workflow_runs WHERE conversation_id = ? ORDER BY updated_at DESC, rowid DESC LIMIT ?')
      .all(convId, limit) as SqlRow[];
    return {
      definition: this.getWorkflow(convId),
      activeRun: this.findActiveRun(convId),
      recentRuns: recentRows.map(mapRunRow),
    };
  }

  activateWorkflow(conversationId: string, input: ActivateWorkflowInput): { workflow: GroupWorkflowSnapshot; run: GroupWorkflowRun } {
    const convId = requireConversationId(conversationId);
    const existingActive = this.findActiveRun(convId);
    if (existingActive) {
      throw new Error(`[WORKFLOW_ALREADY_ACTIVE] Active workflow run ${existingActive.runId} already exists; abort or complete it first`);
    }
    const resolved = this.resolveActivationSpec(convId, input);
    const now = new Date().toISOString();
    const runId = `wfrun_${randomUUID().slice(0, 12)}`;
    const stageStates = buildInitialStageStates(resolved.stages, now, input.initialNote);
    this.db
      .prepare(
        `INSERT INTO group_workflow_runs (
          run_id, conversation_id, workflow_id, workflow_name, status, current_stage_id,
          affair_id, stages_json, stage_states_json, activated_by, started_at, updated_at, completed_at
        ) VALUES (?, ?, ?, ?, 'running', ?, ?, ?, ?, ?, ?, ?, NULL)`,
      )
      .run(
        runId, convId, resolved.workflowId, resolved.workflowName, resolved.stages[0]!.id,
        input.affairId?.trim() || null, JSON.stringify(resolved.stages), JSON.stringify(stageStates),
        input.activatedBy?.trim() || 'lead', now, now,
      );
    const run = this.getRunById(convId, runId);
    return { workflow: this.emitWorkflowUpdated(convId), run };
  }

  advanceWorkflow(conversationId: string, input: AdvanceWorkflowInput): { workflow: GroupWorkflowSnapshot; run: GroupWorkflowRun } {
    const convId = requireConversationId(conversationId);
    const run = input.runId ? this.getRunById(convId, input.runId) : this.findActiveRun(convId);
    if (!run) throw new Error('[WORKFLOW_RUN_NOT_FOUND] No matching workflow run found');
    if (run.status !== 'running' && run.status !== 'paused') {
      throw new Error(`[WORKFLOW_RUN_NOT_ACTIVE] Workflow run ${run.runId} is ${run.status}`);
    }
    if (!VALID_STAGE_STATUSES.has(input.status)) {
      throw new Error(`[WORKFLOW_INVALID_INPUT] Invalid stage status "${String(input.status)}"`);
    }
    if (!run.stages.some((s) => s.id === input.stageId)) {
      throw new Error(`[WORKFLOW_STAGE_NOT_FOUND] Stage "${input.stageId}" not found in run ${run.runId}`);
    }
    const now = new Date().toISOString();
    const nextStates: Record<string, WorkflowStageState> = { ...run.stageStates };
    let outcome: { status: WorkflowRunStatus; currentStageId: string | null; completedAt: string | null };
    if (input.verdict === 'passed' || input.verdict === 'failed') {
      const verdictOutcome = applyVerdictAdvance(run, input, nextStates, now);
      outcome = verdictOutcome;
      this.syncAffairOnVerdict(convId, run, input, verdictOutcome, verdictOutcome.summary, now);
    } else {
      nextStates[input.stageId] = updateTargetStageState(nextStates[input.stageId], input, now);
      outcome = computeAdvanceOutcome(run, input, nextStates, now);
    }
    this.db
      .prepare('UPDATE group_workflow_runs SET status = ?, current_stage_id = ?, stage_states_json = ?, updated_at = ?, completed_at = ? WHERE run_id = ? AND conversation_id = ?')
      .run(outcome.status, outcome.currentStageId, JSON.stringify(nextStates), now, outcome.completedAt, run.runId, convId);
    return { workflow: this.emitWorkflowUpdated(convId), run: this.getRunById(convId, run.runId) };
  }

  private syncAffairOnVerdict(
    conversationId: string,
    run: GroupWorkflowRun,
    input: AdvanceWorkflowInput,
    outcome: { status: WorkflowRunStatus; currentStageId: string | null },
    summary: string,
    now: string,
  ): void {
    const affairKey = run.affairId?.trim();
    if (!affairKey || !input.verdict) return;
    const existing = this.affairsStore.getAffairByKey(conversationId, affairKey);
    if (!existing) return;
    const evidence = buildVerdictEvidence(input, input.verdict, summary, now);
    const isCompleted = input.verdict === 'passed' && outcome.status === 'completed';
    const shouldFillOutcome = isCompleted && !existing.outcome;
    this.affairsStore.applyAffairPatches(conversationId, [{
      action: 'UPDATE',
      affairKey: existing.affairKey,
      actorRole: 'verifier',
      verdict: input.verdict,
      evidence,
      status: isCompleted ? 'done' : 'in_progress',
      stage: isCompleted ? null : outcome.currentStageId,
      ...(shouldFillOutcome ? { outcome: summary } : {}),
    }]);
  }

  controlWorkflowRun(conversationId: string, runId: string, action: WorkflowControlAction): { workflow: GroupWorkflowSnapshot; run: GroupWorkflowRun } {
    const convId = requireConversationId(conversationId);
    const run = this.getRunById(convId, runId);
    if (action === 'skip') {
      if ((run.status !== 'running' && run.status !== 'paused') || !run.currentStageId) {
        throw new Error(`[WORKFLOW_INVALID_TRANSITION] Cannot skip run ${run.runId} in status ${run.status}`);
      }
      return this.advanceWorkflow(convId, { runId: run.runId, stageId: run.currentStageId, status: 'skipped' });
    }
    const now = new Date().toISOString();
    const transition = this.resolveControlTransition(run, action, now);
    this.db
      .prepare('UPDATE group_workflow_runs SET status = ?, current_stage_id = ?, updated_at = ?, completed_at = ? WHERE run_id = ? AND conversation_id = ?')
      .run(transition.status, transition.currentStageId, now, transition.completedAt, run.runId, convId);
    return { workflow: this.emitWorkflowUpdated(convId), run: this.getRunById(convId, run.runId) };
  }

  private resolveControlTransition(
    run: GroupWorkflowRun,
    action: Exclude<WorkflowControlAction, 'skip'>,
    now: string,
  ): { status: WorkflowRunStatus; currentStageId: string | null; completedAt: string | null } {
    if (action === 'pause') {
      if (run.status !== 'running') {
        throw new Error(`[WORKFLOW_INVALID_TRANSITION] Cannot pause run ${run.runId} from ${run.status}`);
      }
      return { status: 'paused', currentStageId: run.currentStageId, completedAt: null };
    }
    if (action === 'resume') {
      if (run.status !== 'paused') {
        throw new Error(`[WORKFLOW_INVALID_TRANSITION] Cannot resume run ${run.runId} from ${run.status}`);
      }
      return { status: 'running', currentStageId: run.currentStageId, completedAt: null };
    }
    if (run.status !== 'running' && run.status !== 'paused') {
      throw new Error(`[WORKFLOW_INVALID_TRANSITION] Cannot abort run ${run.runId} from ${run.status}`);
    }
    return { status: 'aborted', currentStageId: null, completedAt: now };
  }

  private resolveActivationSpec(
    convId: string,
    input: ActivateWorkflowInput,
  ): { workflowId: string; workflowName: string; stages: GroupWorkflowStageDef[] } {
    if (input.stages !== undefined) {
      return {
        workflowId: input.workflowId?.trim() || `adhoc_${randomUUID().slice(0, 8)}`,
        workflowName: input.name?.trim() || dt('blackboard.adhocWorkflowName'),
        stages: validateAndNormalizeStages(input.stages),
      };
    }
    const definition = this.getWorkflow(convId);
    if (!definition) {
      throw new Error('[WORKFLOW_NOT_FOUND] No declarative workflow definition found for this conversation');
    }
    if (!definition.enabled) {
      throw new Error(`[WORKFLOW_DISABLED] Workflow "${definition.name}" is disabled`);
    }
    if (input.workflowId?.trim() && input.workflowId.trim() !== definition.id) {
      throw new Error(`[WORKFLOW_ID_MISMATCH] Workflow "${input.workflowId}" does not match "${definition.id}"`);
    }
    return {
      workflowId: definition.id,
      workflowName: input.name?.trim() || definition.name,
      stages: validateAndNormalizeStages(definition.stages),
    };
  }

  private findActiveRun(conversationId: string): GroupWorkflowRun | null {
    const row = this.db
      .prepare("SELECT * FROM group_workflow_runs WHERE conversation_id = ? AND status IN ('running', 'paused') ORDER BY updated_at DESC, rowid DESC LIMIT 1")
      .get(conversationId) as SqlRow | undefined;
    return row ? mapRunRow(row) : null;
  }

  private getRunById(conversationId: string, runId: string): GroupWorkflowRun {
    const row = this.db
      .prepare('SELECT * FROM group_workflow_runs WHERE run_id = ? AND conversation_id = ?')
      .get(runId, conversationId) as SqlRow | undefined;
    if (!row) throw new Error(`[WORKFLOW_RUN_NOT_FOUND] Workflow run "${runId}" not found`);
    return mapRunRow(row);
  }

  private emitWorkflowUpdated(conversationId: string): GroupWorkflowSnapshot {
    const workflow = this.getWorkflowSnapshot(conversationId);
    this.onWorkflowUpdated?.({ type: 'workflow_updated', conversationId, workflow });
    return workflow;
  }
}
