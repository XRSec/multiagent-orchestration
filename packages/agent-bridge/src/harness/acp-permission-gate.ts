/**
 * Purpose: Reverse-RPC permission & elicitation gate for ACP `session/request_permission` and `elicitation/create` in AGY sessions.
 * Context: Parks interactive permissions/questions for decoupled UI resolution or auto-allows regular tools under policy.
 * Exports/Usage: Export AcpPermissionGate, AcpServerRequestResponse, PermissionTurnEventPayload, PermissionRpcResponse.
 * Prerequisites: Node >= 22.18.0 (node:crypto), ../contracts.ts, ./acp-elicitation.ts, ./acp-stdio-transport.ts.
 */
import { randomUUID } from 'node:crypto';
import type { PermissionOption, PermissionPolicy, PermissionQuestionItem, PermissionResponseInput } from '../contracts.ts';
import {
  ACP_FORM_ELICITATION_METHOD,
  parseAcpFormElicitation,
  type AcpElicitationRpcResponse,
  type ParsedAcpElicitationForm,
} from './acp-elicitation.ts';
import { AcpRpcError } from './acp-stdio-transport.ts';
import { extractStructuredPermissionQuestions, isInteractiveUserQuestionToolName } from './claude-session-helpers.ts';

export interface PermissionDenialDiagnostic {
  readonly code: 'permission_denied' | 'permission_cancelled' | 'session_closed' | 'no_allow_option';
  readonly reason: string;
  readonly explanation: string;
  readonly toolName: string;
}

export type PermissionTurnEventPayload =
  | {
      kind: 'permission_requested';
      requestId: string;
      toolName: string;
      summary: string;
      options: PermissionOption[];
      questions?: PermissionQuestionItem[];
      autoResolved?: boolean;
    }
  | {
      kind: 'permission_resolved';
      requestId: string;
      outcome: 'selected' | 'cancelled';
      optionId?: string;
      reason?: string;
      explanation?: string;
      diagnostic?: PermissionDenialDiagnostic;
    };

export type PermissionRpcResponse =
  | { outcome: { outcome: 'selected'; optionId: string } }
  | { outcome: { outcome: 'cancelled' } };

export type AcpServerRequestResponse = PermissionRpcResponse | AcpElicitationRpcResponse;

export interface AcpPermissionGateOptions {
  policy: PermissionPolicy;
  emitEvent: (payload: PermissionTurnEventPayload) => void;
  generateRequestId?: () => string;
}

type PendingPermissionEntry =
  | {
      kind: 'permission';
      options: PermissionOption[];
      toolName: string;
      summary: string;
      resolve: (result: PermissionRpcResponse) => void;
    }
  | {
      kind: 'elicitation';
      toolName: string;
      summary: string;
      form: ParsedAcpElicitationForm;
      resolve: (result: AcpElicitationRpcResponse) => void;
    };

const MAX_ISSUED_REQUEST_IDS = 10_000;
const ISSUED_REQUEST_IDS = new Set<string>();
let globalRequestCollisionSeq = 0;
const ELICITATION_OPTIONS: PermissionOption[] = [
  { optionId: 'allow', name: 'Submit', kind: 'allow_once' },
  { optionId: 'deny', name: 'Decline', kind: 'reject_once' },
];
const RECOMMENDED_SUFFIX_RE = /\s*\(\s*recommended\s*\)\s*$/i;

function recordIssuedRequestId(requestId: string): void {
  ISSUED_REQUEST_IDS.add(requestId);
  if (ISSUED_REQUEST_IDS.size > MAX_ISSUED_REQUEST_IDS) {
    const oldest = ISSUED_REQUEST_IDS.values().next().value;
    if (oldest !== undefined) ISSUED_REQUEST_IDS.delete(oldest);
  }
}

function allocateUniqueRequestId(
  pending: ReadonlyMap<string, PendingPermissionEntry>,
  generator?: () => string,
): string {
  const raw = readNonEmptyString(generator?.()) ?? randomUUID();
  let candidate = raw;
  while (ISSUED_REQUEST_IDS.has(candidate) || pending.has(candidate)) {
    globalRequestCollisionSeq += 1;
    candidate = `${raw}-${globalRequestCollisionSeq}-${randomUUID().slice(0, 8)}`;
  }
  recordIssuedRequestId(candidate);
  return candidate;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function readNonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

function stripRecommended(value: string): string {
  return value.replace(RECOMMENDED_SUFFIX_RE, '').trim();
}

function parsePermissionOptions(rawOptions: unknown): PermissionOption[] {
  if (!Array.isArray(rawOptions)) return [];
  const parsed: PermissionOption[] = [];
  for (const item of rawOptions) {
    const obj = asRecord(item);
    const optionId = readNonEmptyString(obj?.optionId);
    const name = readNonEmptyString(obj?.name);
    if (!optionId || !name) continue;
    const kind = readNonEmptyString(obj?.kind);
    parsed.push({ optionId, name, ...(kind ? { kind } : {}) });
  }
  return parsed;
}

function pickAutoAllowOption(options: readonly PermissionOption[]): PermissionOption | undefined {
  if (options.length === 0) return undefined;
  return (
    options.find((opt) => /allow/i.test(opt.kind ?? '') || /allow/i.test(opt.optionId)) ??
    options[0]
  );
}

function isRejectionOption(option: PermissionOption): boolean {
  return /reject|deny|decline|cancel/i.test(option.kind ?? '') || /^(?:reject|deny|decline|cancel)/i.test(option.optionId);
}

function pickRejectOption(options: readonly PermissionOption[]): PermissionOption | undefined {
  return options.find(isRejectionOption);
}

function matchAnswerOptionId(
  options: readonly PermissionOption[],
  answers: Readonly<Record<string, string>> | undefined,
): string | undefined {
  if (!answers || options.length === 0) return undefined;
  for (const rawVal of Object.values(answers)) {
    const val = readNonEmptyString(rawVal);
    if (!val) continue;
    const exact = options.find((opt) => opt.optionId === val || opt.name === val);
    if (exact) return exact.optionId;
    const clean = stripRecommended(val);
    const cleanLower = clean.toLowerCase();
    const stripped = options.find(
      (opt) =>
        stripRecommended(opt.name) === clean ||
        stripRecommended(opt.optionId) === clean ||
        stripRecommended(opt.name).toLowerCase() === cleanLower ||
        stripRecommended(opt.optionId).toLowerCase() === cleanLower,
    );
    if (stripped) return stripped.optionId;
  }
  return undefined;
}

function firstNonEmptyString(values: readonly unknown[]): string | undefined {
  for (const v of values) {
    const s = readNonEmptyString(v);
    if (s) return s;
  }
  return undefined;
}

function firstRecord(values: readonly unknown[]): Record<string, unknown> | undefined {
  for (const v of values) {
    const rec = asRecord(v);
    if (rec) return rec;
  }
  return undefined;
}

function derivePermissionQuestions(
  isUserQuestion: boolean,
  isInteractionQuestion: boolean,
  rawInput: Record<string, unknown> | undefined,
  summary: string,
  options: readonly PermissionOption[],
): PermissionQuestionItem[] | undefined {
  if (!isUserQuestion) return undefined;
  const extracted = extractStructuredPermissionQuestions(rawInput);
  if (extracted?.length) return extracted;
  if (!isInteractionQuestion) return undefined;
  return [{ question: summary, options: options.map((o) => ({ label: o.name })) }];
}

function parsePermissionRequestMeta(params: unknown): {
  toolName: string;
  summary: string;
  options: PermissionOption[];
  isUserQuestion: boolean;
  questions?: PermissionQuestionItem[];
} {
  const raw = asRecord(params);
  const rawToolCall = asRecord(raw?.toolCall);
  const toolName = firstNonEmptyString([rawToolCall?.title, rawToolCall?.name, raw?.toolName]) ?? 'unknown_tool';
  const summary = firstNonEmptyString([rawToolCall?.title, raw?.message]) ?? toolName;
  const rawInput = firstRecord([rawToolCall?.rawInput, rawToolCall?.input, raw?.input]);
  const isInteractionQuestion = (readNonEmptyString(rawToolCall?.toolCallId) ?? '').startsWith('interaction_');
  const candidateNames = [toolName, readNonEmptyString(rawToolCall?.name) ?? '', readNonEmptyString(raw?.toolName) ?? ''];
  const isUserQuestion = isInteractionQuestion || candidateNames.some(isInteractiveUserQuestionToolName);
  const options = parsePermissionOptions(raw?.options);
  const questions = derivePermissionQuestions(isUserQuestion, isInteractionQuestion, rawInput, summary, options);
  return { toolName, summary, options, isUserQuestion, ...(questions?.length ? { questions } : {}) };
}

function buildDenialDiagnostic(
  code: PermissionDenialDiagnostic['code'],
  toolName: string,
  reason: string,
  explanation: string,
): PermissionDenialDiagnostic {
  return { code, reason, explanation, toolName };
}

export class AcpPermissionGate {
  #policy: PermissionPolicy;
  readonly #emitEvent: (payload: PermissionTurnEventPayload) => void;
  readonly #generateRequestId?: () => string;
  readonly #pending = new Map<string, PendingPermissionEntry>();
  #closed = false;

  constructor(options: AcpPermissionGateOptions) {
    this.#policy = options.policy;
    this.#emitEvent = options.emitEvent;
    this.#generateRequestId = options.generateRequestId;
  }

  get hasPending(): boolean {
    return this.#pending.size > 0;
  }

  setPolicy(policy: PermissionPolicy): void {
    this.#policy = policy;
  }

  async handleServerRequest(method: string, params: unknown): Promise<AcpServerRequestResponse> {
    if (method === ACP_FORM_ELICITATION_METHOD) {
      return this.#handleElicitationRequest(params);
    }
    if (method === 'session/request_permission') {
      return this.#handlePermissionRequest(params);
    }
    throw new AcpRpcError(-32601, `Unsupported client RPC method: ${method}`);
  }

  async #handleElicitationRequest(params: unknown): Promise<AcpElicitationRpcResponse> {
    const form = parseAcpFormElicitation(params);
    const requestId = allocateUniqueRequestId(this.#pending, this.#generateRequestId);
    const toolName = 'ask_question';
    this.#emitEvent({
      kind: 'permission_requested',
      requestId,
      toolName,
      summary: form.summary,
      options: ELICITATION_OPTIONS,
      questions: form.questions,
      ...(this.#closed ? { autoResolved: true } : {}),
    });
    if (this.#closed) {
      this.#emitSessionClosed(requestId, toolName, `Permission request for "${toolName}" was cancelled because the session is closed.`);
      return { action: 'decline' };
    }
    return new Promise<AcpElicitationRpcResponse>((resolve) => {
      this.#pending.set(requestId, { kind: 'elicitation', toolName, summary: form.summary, form, resolve });
    });
  }

  async #handlePermissionRequest(params: unknown): Promise<PermissionRpcResponse> {
    const { toolName, summary, options, isUserQuestion, questions } = parsePermissionRequestMeta(params);
    const requestId = allocateUniqueRequestId(this.#pending, this.#generateRequestId);
    const shouldAutoAllow = this.#policy === 'auto-allow' && !isUserQuestion;
    const autoResolved = shouldAutoAllow || this.#closed;
    this.#emitEvent({
      kind: 'permission_requested',
      requestId,
      toolName,
      summary,
      options,
      ...(questions?.length ? { questions } : {}),
      ...(autoResolved ? { autoResolved: true } : {}),
    });
    if (shouldAutoAllow) return this.#resolveAutoAllow(requestId, toolName, options);
    if (this.#closed) {
      this.#emitSessionClosed(requestId, toolName, `Permission request for "${toolName}" was cancelled because the session is closed.`);
      return { outcome: { outcome: 'cancelled' } };
    }
    return new Promise<PermissionRpcResponse>((resolve) => {
      this.#pending.set(requestId, { kind: 'permission', options, toolName, summary, resolve });
    });
  }

  respondPermission(input: PermissionResponseInput): void {
    const entry = this.#pending.get(input.requestId);
    if (!entry) {
      throw new Error(`Unknown or already resolved permission request "${input.requestId}"`);
    }
    if (entry.kind === 'elicitation') {
      this.#respondElicitation(input, entry);
      return;
    }
    this.#respondPermissionChoice(input, entry);
  }

  #respondElicitation(
    input: PermissionResponseInput,
    entry: Extract<PendingPermissionEntry, { kind: 'elicitation' }>,
  ): void {
    const customNote = readNonEmptyString(input.customText);
    const isDecline =
      Boolean(input.cancelled) ||
      input.optionId === 'deny' ||
      (!input.optionId && !input.answers && !input.customText);
    if (isDecline) {
      this.#pending.delete(input.requestId);
      this.#emitCancelledDiagnostic(input.requestId, entry.toolName, customNote);
      entry.resolve({ action: 'decline' });
      return;
    }
    const reply = entry.form.encodeReply(input);
    this.#pending.delete(input.requestId);
    if (reply.action === 'accept') {
      this.#emitEvent({ kind: 'permission_resolved', requestId: input.requestId, outcome: 'selected', optionId: 'allow' });
    } else {
      this.#emitCancelledDiagnostic(input.requestId, entry.toolName, customNote);
    }
    entry.resolve(reply);
  }

  #respondPermissionChoice(
    input: PermissionResponseInput,
    entry: Extract<PendingPermissionEntry, { kind: 'permission' }>,
  ): void {
    const customNote = readNonEmptyString(input.customText);
    if (input.cancelled || !input.optionId) {
      this.#pending.delete(input.requestId);
      this.#emitCancelledDiagnostic(input.requestId, entry.toolName, customNote);
      entry.resolve({ outcome: { outcome: 'cancelled' } });
      return;
    }
    const resolvedOptionId = this.#resolveOptionId(input.optionId, entry, input.answers);
    const selectedOption = entry.options.find((opt) => opt.optionId === resolvedOptionId);
    if (entry.options.length > 0 && !selectedOption) {
      throw new Error(`Invalid permission optionId "${input.optionId}" for request "${input.requestId}"`);
    }
    this.#pending.delete(input.requestId);
    const denied = selectedOption ? isRejectionOption(selectedOption) : /^(?:reject|deny|decline)/i.test(resolvedOptionId);
    const diagnostic = denied
      ? buildDenialDiagnostic(
          'permission_denied',
          entry.toolName,
          'permission_denied',
          customNote
            ? `Permission request for "${entry.toolName}" was denied by the user: ${customNote}`
            : `Permission request for "${entry.toolName}" was denied by the user (${selectedOption?.name ?? resolvedOptionId}).`,
        )
      : undefined;
    this.#emitEvent({
      kind: 'permission_resolved',
      requestId: input.requestId,
      outcome: 'selected',
      optionId: resolvedOptionId,
      ...(diagnostic ? { reason: diagnostic.reason, explanation: diagnostic.explanation, diagnostic } : {}),
    });
    entry.resolve({ outcome: { outcome: 'selected', optionId: resolvedOptionId } });
  }

  #resolveOptionId(
    rawOptionId: string,
    entry: Extract<PendingPermissionEntry, { kind: 'permission' }>,
    answers?: Readonly<Record<string, string>>,
  ): string {
    if (rawOptionId === 'allow') {
      const matched = matchAnswerOptionId(entry.options, answers);
      if (matched) return matched;
    }
    if (entry.options.length === 0 || entry.options.some((opt) => opt.optionId === rawOptionId)) {
      return rawOptionId;
    }
    if (rawOptionId === 'allow') return pickAutoAllowOption(entry.options)?.optionId ?? rawOptionId;
    if (rawOptionId === 'deny') return pickRejectOption(entry.options)?.optionId ?? rawOptionId;
    return rawOptionId;
  }

  cancelAllPending(): void {
    this.#closed = true;
    for (const [requestId, entry] of [...this.#pending.entries()]) {
      this.#pending.delete(requestId);
      this.#emitSessionClosed(requestId, entry.toolName, `Permission request for "${entry.toolName}" was cancelled because the session closed.`);
      if (entry.kind === 'elicitation') entry.resolve({ action: 'decline' });
      else entry.resolve({ outcome: { outcome: 'cancelled' } });
    }
  }

  #emitCancelledDiagnostic(requestId: string, toolName: string, customNote: string | undefined): void {
    const reason = customNote ? 'user_cancelled_with_reason' : 'user_cancelled';
    const explanation = customNote
      ? `Permission request for "${toolName}" was cancelled by the user: ${customNote}`
      : `Permission request for "${toolName}" was cancelled by the user.`;
    const diagnostic = buildDenialDiagnostic('permission_cancelled', toolName, reason, explanation);
    this.#emitEvent({
      kind: 'permission_resolved',
      requestId,
      outcome: 'cancelled',
      reason: diagnostic.reason,
      explanation: diagnostic.explanation,
      diagnostic,
    });
  }

  #emitSessionClosed(requestId: string, toolName: string, explanation: string): void {
    const diagnostic = buildDenialDiagnostic('session_closed', toolName, 'session_closed', explanation);
    this.#emitEvent({
      kind: 'permission_resolved',
      requestId,
      outcome: 'cancelled',
      reason: diagnostic.reason,
      explanation: diagnostic.explanation,
      diagnostic,
    });
  }

  #resolveAutoAllow(requestId: string, toolName: string, options: readonly PermissionOption[]): PermissionRpcResponse {
    const preferred = pickAutoAllowOption(options);
    if (!preferred) {
      const diagnostic = buildDenialDiagnostic(
        'no_allow_option',
        toolName,
        'no_allow_option',
        `Permission request for "${toolName}" was cancelled because no allow option was provided.`,
      );
      this.#emitEvent({
        kind: 'permission_resolved',
        requestId,
        outcome: 'cancelled',
        reason: diagnostic.reason,
        explanation: diagnostic.explanation,
        diagnostic,
      });
      return { outcome: { outcome: 'cancelled' } };
    }
    this.#emitEvent({
      kind: 'permission_resolved',
      requestId,
      outcome: 'selected',
      optionId: preferred.optionId,
    });
    return { outcome: { outcome: 'selected', optionId: preferred.optionId } };
  }
}
