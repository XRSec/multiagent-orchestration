/**
 * Purpose: Session-bound codemode tools.* APIs for Group Lead dispatch queue, worker/partner bidirectional comms, and single-repo verify mutex.
 * Context: Exposes 7 tools inside the mbot-runtime codemode sandbox without expanding top-level MCP schemas.
 * Exports/Usage: Export createCodemodeDispatchTools, GroupDispatchToolBridge, CodemodeDispatchTools, and validated input/result interfaces.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly & verbatimModuleSyntax TS).
 */

export const DISPATCH_UNAVAILABLE_CODE = '[MBOT_DISPATCH_UNAVAILABLE]';
export const DISPATCH_INVALID_INPUT_CODE = '[DISPATCH_INVALID_INPUT]';

export type DispatchDeliveryMode = 'new' | 'queue' | 'steer' | 'preempt';
export type DispatchJobMode = 'read_only' | 'write';
export type DispatchHarnessOption = 'agy' | 'claude-code';
export type ManageJobAction = 'list' | 'status' | 'update_queued' | 'steer' | 'preempt' | 'cancel';
export type ReplyLeadStatus = 'completed' | 'blocked' | 'progress';

const VALID_DELIVERIES = new Set<DispatchDeliveryMode>(['new', 'queue', 'steer', 'preempt']);
const VALID_MODES = new Set<DispatchJobMode>(['read_only', 'write']);
const VALID_HARNESSES = new Set<DispatchHarnessOption>(['agy', 'claude-code']);
const VALID_MANAGE_ACTIONS = new Set<ManageJobAction>(['list', 'status', 'update_queued', 'steer', 'preempt', 'cancel']);
const VALID_REPLY_STATUSES = new Set<ReplyLeadStatus>(['completed', 'blocked', 'progress']);

export interface DispatchJobInput {
  readonly target: string;
  readonly delivery?: DispatchDeliveryMode;
  readonly mode?: DispatchJobMode;
  readonly writePaths?: readonly string[];
  readonly title: string;
  readonly brief: string;
  readonly affairKey?: string;
  readonly harness?: DispatchHarnessOption;
  readonly model?: string;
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
}

export interface ReleaseVerifyLockInput {
  readonly token: string;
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
}

export interface CodemodeDispatchTools {
  dispatch_job(input: DispatchJobInput): Promise<Record<string, unknown>>;
  manage_job(input: ManageJobInput): Promise<Record<string, unknown>>;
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
    throw new Error(`${DISPATCH_INVALID_INPUT_CODE} Invalid "${field}": "${String(value)}".`);
  }
  return value as T;
}

function validateDispatchJobInput(input: DispatchJobInput): DispatchJobInput {
  if (!input || typeof input !== 'object') {
    throw new Error(`${DISPATCH_INVALID_INPUT_CODE} dispatch_job input must be an object.`);
  }
  const target = requireNonEmptyString(input.target, 'target');
  const title = requireNonEmptyString(input.title, 'title');
  const brief = requireNonEmptyString(input.brief, 'brief');
  const delivery = validateEnum(input.delivery, VALID_DELIVERIES, 'delivery');
  const mode = validateEnum(input.mode, VALID_MODES, 'mode');
  const harness = validateEnum(input.harness, VALID_HARNESSES, 'harness');
  const writePaths = optionalStringArray(input.writePaths, 'writePaths');
  const affairKey = optionalNonEmptyString(input.affairKey, 'affairKey');
  const model = optionalNonEmptyString(input.model, 'model');
  return {
    target,
    title,
    brief,
    ...(delivery !== undefined ? { delivery } : {}),
    ...(mode !== undefined ? { mode } : {}),
    ...(writePaths !== undefined ? { writePaths } : {}),
    ...(affairKey !== undefined ? { affairKey } : {}),
    ...(harness !== undefined ? { harness } : {}),
    ...(model !== undefined ? { model } : {}),
  };
}

function validateManageJobInput(input: ManageJobInput): ManageJobInput {
  if (!input || typeof input !== 'object') {
    throw new Error(`${DISPATCH_INVALID_INPUT_CODE} manage_job input must be an object.`);
  }
  const action = validateEnum(input.action, VALID_MANAGE_ACTIONS, 'action');
  if (!action) {
    throw new Error(`${DISPATCH_INVALID_INPUT_CODE} "action" is required for manage_job.`);
  }
  const jobId = optionalNonEmptyString(input.jobId, 'jobId');
  const brief = optionalNonEmptyString(input.brief, 'brief');
  const text = optionalNonEmptyString(input.text, 'text');
  const writePaths = optionalStringArray(input.writePaths, 'writePaths');
  if (action !== 'list' && !jobId) {
    throw new Error(`${DISPATCH_INVALID_INPUT_CODE} "jobId" is required for manage_job action "${action}".`);
  }
  if (action === 'update_queued' && !brief && !writePaths) {
    throw new Error(`${DISPATCH_INVALID_INPUT_CODE} "brief" or "writePaths" is required for update_queued.`);
  }
  if (action === 'steer' && !text) {
    throw new Error(`${DISPATCH_INVALID_INPUT_CODE} "text" is required for steer.`);
  }
  return {
    action,
    ...(jobId !== undefined ? { jobId } : {}),
    ...(brief !== undefined ? { brief } : {}),
    ...(text !== undefined ? { text } : {}),
    ...(writePaths !== undefined ? { writePaths } : {}),
  };
}

function validateAskLeadInput(input: AskLeadInput): AskLeadInput {
  if (!input || typeof input !== 'object') {
    throw new Error(`${DISPATCH_INVALID_INPUT_CODE} ask_lead input must be an object.`);
  }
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
  if (!input || typeof input !== 'object') {
    throw new Error(`${DISPATCH_INVALID_INPUT_CODE} reply_lead input must be an object.`);
  }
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
  if (!input || typeof input !== 'object') {
    throw new Error(`${DISPATCH_INVALID_INPUT_CODE} answer_worker input must be an object.`);
  }
  const questionId = requireNonEmptyString(input.questionId, 'questionId');
  const answer = requireNonEmptyString(input.answer, 'answer');
  const grantPaths = optionalStringArray(input.grantPaths, 'grantPaths');
  return {
    questionId,
    answer,
    ...(grantPaths !== undefined ? { grantPaths } : {}),
  };
}

function validateAcquireVerifyLockInput(input?: AcquireVerifyLockInput): AcquireVerifyLockInput {
  if (input === undefined) return {};
  if (!input || typeof input !== 'object') {
    throw new Error(`${DISPATCH_INVALID_INPUT_CODE} acquire_verify_lock input must be an object.`);
  }
  const label = optionalNonEmptyString(input.label, 'label');
  if (input.ttlMs !== undefined && (typeof input.ttlMs !== 'number' || !Number.isFinite(input.ttlMs) || input.ttlMs <= 0)) {
    throw new Error(`${DISPATCH_INVALID_INPUT_CODE} "ttlMs" must be a positive finite number.`);
  }
  return {
    ...(label !== undefined ? { label } : {}),
    ...(input.ttlMs !== undefined ? { ttlMs: Math.floor(input.ttlMs) } : {}),
  };
}

function validateReleaseVerifyLockInput(input: ReleaseVerifyLockInput): ReleaseVerifyLockInput {
  if (!input || typeof input !== 'object') {
    throw new Error(`${DISPATCH_INVALID_INPUT_CODE} release_verify_lock input must be an object.`);
  }
  return { token: requireNonEmptyString(input.token, 'token') };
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
