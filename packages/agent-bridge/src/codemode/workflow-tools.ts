/**
 * Purpose: Session-bound workflow_* tools.* APIs for codemode (activate, advance, control).
 * Context: Provides Lead/main-agent workflow execution tools while hard-blocking lo-scout and managed child workers.
 * Exports/Usage: Export createCodemodeWorkflowTools, WorkflowRuntimeBridge, CodemodeWorkflowTools, and error codes.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly & verbatimModuleSyntax TS).
 */

import { assertPlainObjectInput } from './input-guards.ts';

export const SCOUT_WORKFLOW_FORBIDDEN_CODE = '[SCOUT_READONLY_FORBIDDEN]';
export const MBOT_WORKFLOW_FORBIDDEN_CODE = '[MBOT_WORKFLOW_FORBIDDEN]';

export type WorkflowStageStatusInput = 'pending' | 'running' | 'completed' | 'skipped' | 'failed';
export type WorkflowControlActionInput = 'pause' | 'resume' | 'skip' | 'abort';
export type WorkflowVerdictInput = 'passed' | 'failed';

const VALID_STAGE_STATUSES = new Set<WorkflowStageStatusInput>([
  'pending',
  'running',
  'completed',
  'skipped',
  'failed',
]);

const VALID_CONTROL_ACTIONS = new Set<WorkflowControlActionInput>([
  'pause',
  'resume',
  'skip',
  'abort',
]);

const VALID_VERDICTS = new Set<WorkflowVerdictInput>(['passed', 'failed']);

export interface WorkflowStageDefInput {
  readonly id: string;
  readonly label: string;
  readonly ownerPartnerId?: string | null;
  readonly description?: string;
  readonly optional?: boolean;
}

export interface ActivateWorkflowToolInput {
  readonly workflowId?: string;
  readonly name?: string;
  readonly stages?: readonly WorkflowStageDefInput[];
  readonly affairId?: string;
  readonly initialNote?: string;
}

export interface AdvanceWorkflowToolInput {
  readonly runId?: string;
  readonly stageId: string;
  readonly status: WorkflowStageStatusInput;
  readonly note?: string;
  readonly nextStageId?: string;
  readonly verdict?: WorkflowVerdictInput;
  readonly evidenceSummary?: string;
  readonly failedCriteria?: readonly string[];
}

export interface ControlWorkflowToolInput {
  readonly runId?: string;
  readonly action: WorkflowControlActionInput;
}

export interface WorkflowRuntimeBridge {
  activateWorkflow(input: ActivateWorkflowToolInput): Promise<Record<string, unknown>> | Record<string, unknown>;
  advanceWorkflow(input: AdvanceWorkflowToolInput): Promise<Record<string, unknown>> | Record<string, unknown>;
  controlWorkflow(input: ControlWorkflowToolInput): Promise<Record<string, unknown>> | Record<string, unknown>;
}

export interface CodemodeWorkflowTools {
  workflow_activate(input?: ActivateWorkflowToolInput): Promise<Record<string, unknown>>;
  workflow_advance(input: AdvanceWorkflowToolInput): Promise<Record<string, unknown>>;
  workflow_control(input: ControlWorkflowToolInput): Promise<Record<string, unknown>>;
}

export interface CreateCodemodeWorkflowToolsOptions {
  readonly bridge?: WorkflowRuntimeBridge;
  readonly partnerId?: string;
  readonly isManagedChild?: boolean;
  readonly isReadonlyScout?: boolean;
}

function requireWorkflowBridge(options: CreateCodemodeWorkflowToolsOptions): WorkflowRuntimeBridge {
  if (options.isReadonlyScout === true) {
    throw new Error(`${SCOUT_WORKFLOW_FORBIDDEN_CODE} Workflow runtime tools are forbidden for lo-scout`);
  }
  if (options.isManagedChild === true) {
    throw new Error(`${MBOT_WORKFLOW_FORBIDDEN_CODE} Workflow runtime tools are forbidden for managed child workers`);
  }
  if (!options.bridge) {
    throw new Error('[MBOT_WORKFLOW_UNAVAILABLE] Workflow runtime bridge is not configured');
  }
  return options.bridge;
}

function validateActivateInput(input: ActivateWorkflowToolInput): ActivateWorkflowToolInput {
  assertPlainObjectInput('workflow_activate', input, { allowUndefined: true, codePrefix: '[WORKFLOW_INVALID_INPUT]' });
  if (input.stages === undefined) return input;
  if (!Array.isArray(input.stages) || input.stages.length === 0) {
    throw new Error('[WORKFLOW_INVALID_INPUT] stages must be a non-empty array when provided');
  }
  for (const stage of input.stages) {
    if (typeof stage?.id !== 'string' || !stage.id.trim()) {
      throw new Error('[WORKFLOW_INVALID_INPUT] Each workflow stage requires a non-empty id');
    }
    if (typeof stage?.label !== 'string' || !stage.label.trim()) {
      throw new Error('[WORKFLOW_INVALID_INPUT] Each workflow stage requires a non-empty label');
    }
  }
  return input;
}

function normalizeOptionalSummary(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') {
    throw new Error('[WORKFLOW_INVALID_INPUT] evidenceSummary must be a string');
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function normalizeFailedCriteria(value: unknown): readonly string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) {
    throw new Error('[WORKFLOW_INVALID_INPUT] failedCriteria must be an array of strings');
  }
  const normalized = value.map((item) => item.trim()).filter((item) => item.length > 0);
  return normalized.length > 0 ? normalized : undefined;
}

function normalizeStageStatus(value: unknown): WorkflowStageStatusInput {
  if (typeof value === 'string') {
    const lower = value.trim().toLowerCase();
    if (lower === 'done') return 'completed';
    if (VALID_STAGE_STATUSES.has(lower as WorkflowStageStatusInput)) return lower as WorkflowStageStatusInput;
  }
  throw new Error(
    `[WORKFLOW_INVALID_INPUT] Invalid workflow stage status "${String(value)}" (valid: "pending" | "running" | "completed" | "skipped" | "failed")`,
  );
}

function validateAdvanceInput(input: AdvanceWorkflowToolInput): AdvanceWorkflowToolInput {
  assertPlainObjectInput('workflow_advance', input, { codePrefix: '[WORKFLOW_INVALID_INPUT]' });
  if (typeof input.stageId !== 'string' || !input.stageId.trim()) {
    throw new Error('[WORKFLOW_INVALID_INPUT] stageId must be a non-empty string');
  }
  const status = normalizeStageStatus(input.status);
  if (input.verdict !== undefined && !VALID_VERDICTS.has(input.verdict)) {
    throw new Error(`[WORKFLOW_INVALID_INPUT] Invalid workflow verdict "${String(input.verdict)}"`);
  }
  const evidenceSummary = normalizeOptionalSummary(input.evidenceSummary);
  const failedCriteria = normalizeFailedCriteria(input.failedCriteria);
  const { evidenceSummary: _rawSummary, failedCriteria: _rawCriteria, ...rest } = input;
  return {
    ...rest,
    stageId: input.stageId.trim(),
    status,
    ...(evidenceSummary !== undefined ? { evidenceSummary } : {}),
    ...(failedCriteria !== undefined ? { failedCriteria } : {}),
  };
}

function validateControlInput(input: ControlWorkflowToolInput): ControlWorkflowToolInput {
  assertPlainObjectInput('workflow_control', input, { codePrefix: '[WORKFLOW_INVALID_INPUT]' });
  if (!VALID_CONTROL_ACTIONS.has(input.action)) {
    throw new Error(`[WORKFLOW_INVALID_INPUT] Invalid workflow control action "${String(input?.action)}"`);
  }
  return input;
}

export function createCodemodeWorkflowTools(options: CreateCodemodeWorkflowToolsOptions): CodemodeWorkflowTools {
  return {
    async workflow_activate(input = {}) {
      const bridge = requireWorkflowBridge(options);
      return await bridge.activateWorkflow(validateActivateInput(input));
    },
    async workflow_advance(input) {
      const bridge = requireWorkflowBridge(options);
      return await bridge.advanceWorkflow(validateAdvanceInput(input));
    },
    async workflow_control(input) {
      const bridge = requireWorkflowBridge(options);
      return await bridge.controlWorkflow(validateControlInput(input));
    },
  };
}
