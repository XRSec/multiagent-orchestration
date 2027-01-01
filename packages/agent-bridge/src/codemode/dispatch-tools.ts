/**
 * Purpose: Session-bound codemode tools.* APIs for Group Lead dispatch queue, worker/partner bidirectional comms, and single-repo verify mutex.
 * Context: Exposes 7 tools inside the mbot-runtime codemode sandbox without expanding top-level MCP schemas.
 * Exports/Usage: Export createCodemodeDispatchTools, GroupDispatchToolBridge, CodemodeDispatchTools, and validated input/result interfaces.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly & verbatimModuleSyntax TS).
 */

import { SessionPermissionModeSchema, type SessionPermissionMode } from '../contracts.ts';
import type { PeerCommsToolBridge } from './peer-comms-tools.ts';
import { assertPlainObjectInput } from './input-guards.ts';

export const DISPATCH_UNAVAILABLE_CODE = '[MBOT_DISPATCH_UNAVAILABLE]';
export const DISPATCH_INVALID_INPUT_CODE = '[DISPATCH_INVALID_INPUT]';

export type DispatchDeliveryMode = 'new' | 'queue' | 'steer' | 'preempt';
export type DispatchJobMode = 'read_only' | 'write';
export type DispatchHarnessOption = 'agy' | 'claude-code';
export type ManageJobAction = 'list' | 'status' | 'update_queued' | 'steer' | 'preempt' | 'cancel';
export type ManageJobInputAction = ManageJobAction | 'get';
export type ReplyLeadStatus = 'completed' | 'blocked' | 'progress';
export type DispatchWakePolicy = 'each' | 'on_error_or_wave_idle' | 'never';

const VALID_DELIVERIES = new Set<DispatchDeliveryMode>(['new', 'queue', 'steer', 'preempt']);
const VALID_MODES = new Set<DispatchJobMode>(['read_only', 'write']);
const VALID_HARNESSES = new Set<DispatchHarnessOption>(['agy', 'claude-code']);
const VALID_MANAGE_ACTIONS = new Set<ManageJobAction>(['list', 'status', 'update_queued', 'steer', 'preempt', 'cancel']);
const VALID_REPLY_STATUSES = new Set<ReplyLeadStatus>(['completed', 'blocked', 'progress']);
const VALID_WAKE_POLICIES = new Set<DispatchWakePolicy>(['each', 'on_error_or_wave_idle', 'never']);

export interface DispatchJobInput {
  readonly target: string;
  readonly delivery?: DispatchDeliveryMode;
  readonly mode?: DispatchJobMode;
  readonly writePaths?: readonly string[];
  readonly title: string;
  readonly brief: string;
  readonly affairKey?: string;
  readonly harness?: DispatchHarnessOption;
  readonly permissionMode?: SessionPermissionMode;
  readonly model?: string;
  readonly waveId?: string;
  readonly wakePolicy?: DispatchWakePolicy;
  readonly repoRoot?: string;
  readonly forceRetry?: boolean;
}

export interface ManageJobCallInput {
  readonly action: ManageJobInputAction;
  readonly jobId?: string;
  readonly brief?: string;
  readonly text?: string;
  readonly writePaths?: readonly string[];
}

export interface ManageJobInput {
  readonly action: ManageJobAction;
  readonly jobId?: string;
  readonly brief?: string;
  readonly text?: string;
  readonly writePaths?: readonly string[];
}

export interface AskLeadInput {
  readonly jobId?: string;
  readonly question: string;
  readonly context?: string;
  readonly options?: readonly string[];
}

export interface ReplyLeadInput {
  readonly jobId?: string;
  readonly summary: string;
  readonly status?: ReplyLeadStatus;
  readonly touchedFiles?: readonly string[];
}

export interface AnswerWorkerInput {
  readonly questionId: string;
  readonly answer: string;
  readonly grantPaths?: readonly string[];
}

export interface AcquireVerifyLockInput {
  readonly label?: string;
  readonly ttlMs?: number;
  readonly repoRoot?: string;
}

export interface ReleaseVerifyLockInput {
  readonly token: string;
  readonly repoRoot?: string;
}

export interface VerifyLockHolderInfo {
  readonly partnerId: string;
  readonly label: string;
  readonly acquiredAt: string;
}

export interface VerifyLockResult {
  readonly acquired: boolean;
  readonly token?: string;
  readonly holder?: VerifyLockHolderInfo;
}

export interface ReleaseVerifyLockResult {
  readonly released: boolean;
}

export interface GroupDispatchToolBridge {
  dispatchJob(input: DispatchJobInput): Promise<Record<string, unknown>> | Record<string, unknown>;
  manageJob(input: ManageJobInput): Promise<Record<string, unknown>> | Record<string, unknown>;
  askLead(input: AskLeadInput): Promise<Record<string, unknown>> | Record<string, unknown>;
  replyLead(input: ReplyLeadInput): Promise<Record<string, unknown>> | Record<string, unknown>;
  answerWorker(input: AnswerWorkerInput): Promise<Record<string, unknown>> | Record<string, unknown>;
  acquireVerifyLock(input?: AcquireVerifyLockInput): Promise<VerifyLockResult> | VerifyLockResult;
  releaseVerifyLock(input: ReleaseVerifyLockInput): Promise<ReleaseVerifyLockResult> | ReleaseVerifyLockResult;
  readonly peerComms?: PeerCommsToolBridge;
}

export interface CodemodeDispatchTools {
  dispatch_job(input: DispatchJobInput): Promise<Record<string, unknown>>;
  manage_job(input: ManageJobCallInput): Promise<Record<string, unknown>>;
  ask_lead(input: AskLeadInput): Promise<Record<string, unknown>>;
  reply_lead(input: ReplyLeadInput): Promise<Record<string, unknown>>;
  answer_worker(input: AnswerWorkerInput): Promise<Record<string, unknown>>;
  acquire_verify_lock(input?: AcquireVerifyLockInput): Promise<VerifyLockResult>;
  release_verify_lock(input: ReleaseVerifyLockInput): Promise<ReleaseVerifyLockResult>;
}

function requireBridge(bridge?: GroupDispatchToolBridge): GroupDispatchToolBridge {
  if (!bridge) {
    throw new Error(`${DISPATCH_UNAVAILABLE_CODE} Group dispatch bridge is not configured for this session.`);
  }
  return bridge;
}

function requireNonEmptyString(value: unknown, field: string): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error(`${DISPATCH_INVALID_INPUT_CODE} "${field}" must be a non-empty string.`);
  }
  return value.trim();
}

function optionalNonEmptyString(value: unknown, field: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') {
    throw new Error(`${DISPATCH_INVALID_INPUT_CODE} "${field}" must be a string.`);
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function optionalStringArray(value: unknown, field: string): readonly string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) {
    throw new Error(`${DISPATCH_INVALID_INPUT_CODE} "${field}" must be an array of strings.`);
  }
  return value.map((item) => item.trim()).filter((item) => item.length > 0);
}

function validateEnum<T extends string>(value: unknown, allowed: ReadonlySet<T>, field: string): T | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !allowed.has(value as T)) {
    const valid = [...allowed].map((item) => `"${item}"`).join(' | ');
    throw new Error(`${DISPATCH_INVALID_INPUT_CODE} Invalid "${field}": "${String(value)}" (valid: ${valid}).`);
  }
  return value as T;
}

function optionalBoolean(value: unknown, field: string): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'boolean') {
    throw new Error(`${DISPATCH_INVALID_INPUT_CODE} "${field}" must be a boolean.`);
  }
  return value;
}

const READ_ONLY_MODE_ALIASES = new Set(['read', 'readonly', 'read-only']);

function normalizeDispatchMode(value: unknown): DispatchJobMode | undefined {
  if (typeof value === 'string') {
    const trimmed = value.trim().toLowerCase();
    if (READ_ONLY_MODE_ALIASES.has(trimmed)) return 'read_only';
  }
  return validateEnum(value, VALID_MODES, 'mode');
}

function buildOptionalDispatchFields(input: DispatchJobInput): Partial<DispatchJobInput> {
  const out: Record<string, unknown> = {};
  const entries: Array<[string, unknown]> = [
    ['delivery', validateEnum(input.delivery, VALID_DELIVERIES, 'delivery')],
    ['mode', normalizeDispatchMode(input.mode)],
    ['writePaths', optionalStringArray(input.writePaths, 'writePaths')],
    ['affairKey', optionalNonEmptyString(input.affairKey, 'affairKey')],
    ['permissionMode', SessionPermissionModeSchema.optional().parse(input.permissionMode)],
    ['harness', validateEnum(input.harness, VALID_HARNESSES, 'harness')],
    ['model', optionalNonEmptyString(input.model, 'model')],
    ['waveId', optionalNonEmptyString(input.waveId, 'waveId')],
    ['wakePolicy', validateEnum(input.wakePolicy, VALID_WAKE_POLICIES, 'wakePolicy')],
    ['repoRoot', optionalNonEmptyString(input.repoRoot, 'repoRoot')],
    ['forceRetry', optionalBoolean(input.forceRetry, 'forceRetry')],
  ];
  for (const [key, value] of entries) {
    if (value !== undefined) out[key] = value;
  }
  return out as Partial<DispatchJobInput>;
}

function validateDispatchJobInput(input: DispatchJobInput): DispatchJobInput {
  assertPlainObjectInput('dispatch_job', input, { codePrefix: DISPATCH_INVALID_INPUT_CODE });
  return {
    target: requireNonEmptyString(input.target, 'target'),
    title: requireNonEmptyString(input.title, 'title'),
    brief: requireNonEmptyString(input.brief, 'brief'),
    ...buildOptionalDispatchFields(input),
  };
}

function assertManageActionRequirements(
  action: ManageJobAction,
  fields: { jobId?: string; brief?: string; text?: string; writePaths?: readonly string[] },
): void {
  if (action !== 'list' && !fields.jobId) {
    throw new Error(`${DISPATCH_INVALID_INPUT_CODE} "jobId" is required for manage_job action "${action}".`);
  }
  if (action === 'update_queued' && !fields.brief && !fields.writePaths) {
    throw new Error(`${DISPATCH_INVALID_INPUT_CODE} "brief" or "writePaths" is required for update_queued.`);
  }
  if (action === 'steer' && !fields.text) {
    throw new Error(`${DISPATCH_INVALID_INPUT_CODE} "text" is required for steer.`);
  }
}

const MANAGE_ACTION_ALIASES: Readonly<Record<string, ManageJobAction>> = {
  get: 'status',
};

function normalizeManageJobAction(value: unknown): ManageJobAction | undefined {
  if (typeof value === 'string') {
    const alias = MANAGE_ACTION_ALIASES[value.trim().toLowerCase()];
    if (alias) return alias;
  }
  return validateEnum(value, VALID_MANAGE_ACTIONS, 'action');
}

function validateManageJobInput(input: ManageJobCallInput): ManageJobInput {
  assertPlainObjectInput('manage_job', input, { codePrefix: DISPATCH_INVALID_INPUT_CODE });
  const action = normalizeManageJobAction(input.action);
  if (!action) {
    throw new Error(`${DISPATCH_INVALID_INPUT_CODE} "action" is required for manage_job.`);
  }
  const fields = {
    jobId: optionalNonEmptyString(input.jobId, 'jobId'),
    brief: optionalNonEmptyString(input.brief, 'brief'),
    text: optionalNonEmptyString(input.text, 'text'),
    writePaths: optionalStringArray(input.writePaths, 'writePaths'),
  };
  assertManageActionRequirements(action, fields);
  const out: Record<string, unknown> = { action };
  for (const [k, v] of Object.entries(fields)) {
    if (v !== undefined) out[k] = v;
  }
  return out as unknown as ManageJobInput;
}

function validateAskLeadInput(input: AskLeadInput): AskLeadInput {
  assertPlainObjectInput('ask_lead', input, { codePrefix: DISPATCH_INVALID_INPUT_CODE });
  const question = requireNonEmptyString(input.question, 'question');
  const jobId = optionalNonEmptyString(input.jobId, 'jobId');
  const context = optionalNonEmptyString(input.context, 'context');
  const options = optionalStringArray(input.options, 'options');
  return {
    question,
    ...(jobId !== undefined ? { jobId } : {}),
    ...(context !== undefined ? { context } : {}),
    ...(options !== undefined ? { options } : {}),
  };
}

function validateReplyLeadInput(input: ReplyLeadInput): ReplyLeadInput {
  assertPlainObjectInput('reply_lead', input, { codePrefix: DISPATCH_INVALID_INPUT_CODE });
  const summary = requireNonEmptyString(input.summary, 'summary');
  const jobId = optionalNonEmptyString(input.jobId, 'jobId');
  const status = validateEnum(input.status, VALID_REPLY_STATUSES, 'status');
  const touchedFiles = optionalStringArray(input.touchedFiles, 'touchedFiles');
  return {
    summary,
    ...(jobId !== undefined ? { jobId } : {}),
    ...(status !== undefined ? { status } : {}),
    ...(touchedFiles !== undefined ? { touchedFiles } : {}),
  };
}

function validateAnswerWorkerInput(input: AnswerWorkerInput): AnswerWorkerInput {
  assertPlainObjectInput('answer_worker', input, { codePrefix: DISPATCH_INVALID_INPUT_CODE });
  const questionId = requireNonEmptyString(input.questionId, 'questionId');
  const answer = requireNonEmptyString(input.answer, 'answer');
  const grantPaths = optionalStringArray(input.grantPaths, 'grantPaths');
  return {
    questionId,
    answer,
    ...(grantPaths !== undefined ? { grantPaths } : {}),
  };
}

function parseOptionalPositiveInt(value: unknown, field: string): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new Error(`${DISPATCH_INVALID_INPUT_CODE} "${field}" must be a positive finite number.`);
  }
  return Math.floor(value);
}

function validateAcquireVerifyLockInput(input?: AcquireVerifyLockInput): AcquireVerifyLockInput {
  assertPlainObjectInput('acquire_verify_lock', input, { allowUndefined: true, codePrefix: DISPATCH_INVALID_INPUT_CODE });
  if (input === undefined) return {};
  const label = optionalNonEmptyString(input.label, 'label');
  const ttlMs = parseOptionalPositiveInt(input.ttlMs, 'ttlMs');
  const repoRoot = optionalNonEmptyString(input.repoRoot, 'repoRoot');
  const out: Record<string, unknown> = {};
  if (label !== undefined) out.label = label;
  if (ttlMs !== undefined) out.ttlMs = ttlMs;
  if (repoRoot !== undefined) out.repoRoot = repoRoot;
  return out as AcquireVerifyLockInput;
}

function validateReleaseVerifyLockInput(input: ReleaseVerifyLockInput): ReleaseVerifyLockInput {
  assertPlainObjectInput('release_verify_lock', input, { codePrefix: DISPATCH_INVALID_INPUT_CODE });
  const repoRoot = optionalNonEmptyString(input.repoRoot, 'repoRoot');
  return {
    token: requireNonEmptyString(input.token, 'token'),
    ...(repoRoot !== undefined ? { repoRoot } : {}),
  };
}

export function createCodemodeDispatchTools(bridge?: GroupDispatchToolBridge): CodemodeDispatchTools {
  return {
    async dispatch_job(input) {
      return await requireBridge(bridge).dispatchJob(validateDispatchJobInput(input));
    },
    async manage_job(input) {
      return await requireBridge(bridge).manageJob(validateManageJobInput(input));
    },
    async ask_lead(input) {
      return await requireBridge(bridge).askLead(validateAskLeadInput(input));
    },
    async reply_lead(input) {
      return await requireBridge(bridge).replyLead(validateReplyLeadInput(input));
    },
    async answer_worker(input) {
      return await requireBridge(bridge).answerWorker(validateAnswerWorkerInput(input));
    },
    async acquire_verify_lock(input) {
      return await requireBridge(bridge).acquireVerifyLock(validateAcquireVerifyLockInput(input));
    },
    async release_verify_lock(input) {
      return await requireBridge(bridge).releaseVerifyLock(validateReleaseVerifyLockInput(input));
    },
  };
}
