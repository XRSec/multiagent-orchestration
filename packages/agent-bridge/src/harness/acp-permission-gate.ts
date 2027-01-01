/**
 * Purpose: Reverse-RPC permission & elicitation gate for ACP `session/request_permission` and `elicitation/create` in AGY sessions.
 * Context: Parks interactive permissions/questions for decoupled UI resolution or auto-allows regular tools under policy.
 * Exports/Usage: Export AcpPermissionGate, AcpServerRequestResponse, PermissionTurnEventPayload, PermissionRpcResponse.
 * Prerequisites: Node >= 22.18.0 (node:crypto), ../contracts.ts, ./acp-elicitation.ts, ./acp-stdio-transport.ts.
 */
import { randomUUID } from 'node:crypto';
import type { PermissionOption, PermissionPolicy, PermissionResponseInput, UserQuestionPolicy } from '../contracts.ts';
import {
  ACP_FORM_ELICITATION_METHOD,
  parseAcpFormElicitation,
  type AcpElicitationRpcResponse,
  type ParsedAcpElicitationForm,
} from './acp-elicitation.ts';
import {
  buildDenialDiagnostic,
  firstNonEmptyString,
  isRejectionOption,
  matchAnswerOptionId,
  parsePermissionRequestMeta,
  pickAutoAllowOption,
  pickRejectOption,
  readNonEmptyString,
} from './acp-permission-helpers.ts';
import { AcpRpcError } from './acp-stdio-transport.ts';
import {
  buildBlockedAcpPermissionOutcome,
  buildBlockedElicitationOutcome,
  resolveUserQuestionPolicy,
  type BlockedUserQuestionPolicy,
  type PermissionDenialDiagnostic,
  type PermissionRpcResponse,
  type PermissionTurnEventPayload,
} from './user-question-policy.ts';

export type { PermissionDenialDiagnostic, PermissionRpcResponse, PermissionTurnEventPayload };

export type AcpServerRequestResponse = PermissionRpcResponse | AcpElicitationRpcResponse;

export interface AcpPermissionGateOptions {
  policy: PermissionPolicy;
  userQuestionPolicy?: UserQuestionPolicy;
  emitEvent: (payload: PermissionTurnEventPayload) => void;
  generateRequestId?: () => string;
  hasPendingTransportReplies?: () => boolean;
  waitForTransportReplies?: () => Promise<void>;
}

type PendingPermissionEntry =
  | {
      kind: 'permission';
      options: PermissionOption[];
      toolName: string;
      summary: string;
      isUserQuestion: boolean;
      promise: Promise<PermissionRpcResponse>;
      resolve: (result: PermissionRpcResponse) => void;
    }
  | {
      kind: 'elicitation';
      toolName: string;
      summary: string;
      form: ParsedAcpElicitationForm;
      promise: Promise<AcpElicitationRpcResponse>;
      resolve: (result: AcpElicitationRpcResponse) => void;
    };

const MAX_ISSUED_REQUEST_IDS = 10_000;
const ISSUED_REQUEST_IDS = new Set<string>();
let globalRequestCollisionSeq = 0;
const ELICITATION_OPTIONS: PermissionOption[] = [
  { optionId: 'allow', name: 'Submit', kind: 'allow_once' },
  { optionId: 'deny', name: 'Decline', kind: 'reject_once' },
];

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

export class AcpPermissionGate {
  #policy: PermissionPolicy;
  #userQuestionPolicy: UserQuestionPolicy;
  readonly #emitEvent: (payload: PermissionTurnEventPayload) => void;
  readonly #generateRequestId?: () => string;
  readonly #hasPendingTransportReplies?: () => boolean;
  readonly #waitForTransportReplies?: () => Promise<void>;
  readonly #pending = new Map<string, PendingPermissionEntry>();
  #inFlightReplyCount = 0;
  #closed = false;

  constructor(options: AcpPermissionGateOptions) {
    this.#policy = options.policy;
    this.#userQuestionPolicy = resolveUserQuestionPolicy(options.userQuestionPolicy);
    this.#emitEvent = options.emitEvent;
    this.#generateRequestId = options.generateRequestId;
    this.#hasPendingTransportReplies = options.hasPendingTransportReplies;
    this.#waitForTransportReplies = options.waitForTransportReplies;
  }

  get hasPending(): boolean {
    return this.#pending.size > 0 || this.#inFlightReplyCount > 0 || Boolean(this.#hasPendingTransportReplies?.());
  }

  get userQuestionPolicy(): UserQuestionPolicy { return this.#userQuestionPolicy; }
  setPolicy(policy: PermissionPolicy): void { this.#policy = policy; }
  setUserQuestionPolicy(policy: UserQuestionPolicy): void { this.#userQuestionPolicy = policy; }

  handleServerRequest(method: string, params: unknown): Promise<AcpServerRequestResponse> {
    if (method === ACP_FORM_ELICITATION_METHOD) return this.#handleElicitationRequest(params);
    if (method === 'session/request_permission') return this.#handlePermissionRequest(params);
    return Promise.reject(new AcpRpcError(-32601, `Unsupported client RPC method: ${method}`));
  }

  #handleElicitationRequest(params: unknown): Promise<AcpElicitationRpcResponse> {
    let form: ParsedAcpElicitationForm;
    try { form = parseAcpFormElicitation(params); } catch (err) { return Promise.reject(err); }
    const requestId = allocateUniqueRequestId(this.#pending, this.#generateRequestId);
    const toolName = 'ask_question';
    const questionBlocked = !this.#closed && this.#userQuestionPolicy !== 'allow';
    this.#emitEvent({
      kind: 'permission_requested', requestId, toolName, summary: form.summary,
      options: ELICITATION_OPTIONS, questions: form.questions, ...(this.#closed || questionBlocked ? { autoResolved: true } : {}),
    });
    if (this.#closed) {
      this.#emitSessionClosed(requestId, toolName, `Permission request for "${toolName}" was cancelled because the session is closed.`);
      return Promise.resolve({ action: 'cancel' });
    }
    if (questionBlocked) {
      const { resolved, rpcResponse } = buildBlockedElicitationOutcome(this.#userQuestionPolicy as BlockedUserQuestionPolicy, requestId, toolName);
      this.#emitEvent(resolved);
      return Promise.resolve(rpcResponse);
    }
    let resolveFn!: (result: AcpElicitationRpcResponse) => void;
    const promise = new Promise<AcpElicitationRpcResponse>((resolve) => { resolveFn = resolve; });
    this.#pending.set(requestId, { kind: 'elicitation', toolName, summary: form.summary, form, promise, resolve: resolveFn });
    return promise;
  }

  #handlePermissionRequest(params: unknown): Promise<PermissionRpcResponse> {
    const { toolName, summary, options, isUserQuestion, questions } = parsePermissionRequestMeta(params);
    const requestId = allocateUniqueRequestId(this.#pending, this.#generateRequestId);
    const shouldAutoAllow = this.#policy === 'auto-allow' && !isUserQuestion;
    const questionBlocked = !this.#closed && isUserQuestion && this.#userQuestionPolicy !== 'allow';
    const autoResolved = shouldAutoAllow || this.#closed || questionBlocked;
    this.#emitEvent({
      kind: 'permission_requested', requestId, toolName, summary, options,
      ...(questions?.length ? { questions } : {}), ...(autoResolved ? { autoResolved: true } : {}),
    });
    if (shouldAutoAllow) return Promise.resolve(this.#resolveAutoAllow(requestId, toolName, options));
    if (this.#closed) {
      this.#emitSessionClosed(requestId, toolName, `Permission request for "${toolName}" was cancelled because the session is closed.`);
      return Promise.resolve({ outcome: { outcome: 'cancelled' } });
    }
    if (questionBlocked) {
      const { resolved, rpcResponse } = buildBlockedAcpPermissionOutcome(
        this.#userQuestionPolicy as BlockedUserQuestionPolicy, requestId, toolName, pickRejectOption(options),
      );
      this.#emitEvent(resolved);
      return Promise.resolve(rpcResponse);
    }
    let resolveFn!: (result: PermissionRpcResponse) => void;
    const promise = new Promise<PermissionRpcResponse>((resolve) => { resolveFn = resolve; });
    this.#pending.set(requestId, { kind: 'permission', options, toolName, summary, isUserQuestion, promise, resolve: resolveFn });
    return promise;
  }

  #trackReplyFlush(promise: Promise<unknown>): Promise<void> {
    this.#inFlightReplyCount += 1;
    if (!this.#waitForTransportReplies) {
      queueMicrotask(() => { this.#inFlightReplyCount = Math.max(0, this.#inFlightReplyCount - 1); });
      return promise.then(() => undefined);
    }
    return (async () => {
      try {
        await promise;
        await this.#waitForTransportReplies!();
      } finally {
        this.#inFlightReplyCount = Math.max(0, this.#inFlightReplyCount - 1);
      }
    })();
  }

  respondPermission(input: PermissionResponseInput): Promise<void> {
    const entry = this.#pending.get(input.requestId);
    if (!entry) throw new Error(`Unknown or already resolved permission request "${input.requestId}"`);
    return entry.kind === 'elicitation' ? this.#respondElicitation(input, entry) : this.#respondPermissionChoice(input, entry);
  }

  #respondElicitation(
    input: PermissionResponseInput,
    entry: Extract<PendingPermissionEntry, { kind: 'elicitation' }>,
  ): Promise<void> {
    const customNote = readNonEmptyString(input.customText);
    const reply = entry.form.encodeReply(input);
    this.#pending.delete(input.requestId);
    if (reply.action === 'accept') {
      this.#emitEvent({ kind: 'permission_resolved', requestId: input.requestId, outcome: 'selected', optionId: 'allow' });
    } else {
      this.#emitCancelledDiagnostic(input.requestId, entry.toolName, customNote);
    }
    const tracked = this.#trackReplyFlush(entry.promise);
    entry.resolve(reply);
    return tracked;
  }

  #respondPermissionChoice(
    input: PermissionResponseInput,
    entry: Extract<PendingPermissionEntry, { kind: 'permission' }>,
  ): Promise<void> {
    const customNote = readNonEmptyString(input.customText);
    if (input.cancelled || !input.optionId) {
      this.#pending.delete(input.requestId);
      this.#emitCancelledDiagnostic(input.requestId, entry.toolName, customNote);
      const tracked = this.#trackReplyFlush(entry.promise);
      entry.resolve({ outcome: { outcome: 'cancelled' } });
      return tracked;
    }
    if (entry.isUserQuestion) {
      const questionResolution = this.#resolveQuestionPermission(input, entry, customNote);
      if (!questionResolution) return questionResolution === undefined ? this.#trackReplyFlush(entry.promise) : Promise.resolve();
      return this.#emitSelectedPermission(input.requestId, entry, questionResolution.resolvedOptionId, questionResolution.selectedOption, customNote);
    }
    const resolvedOptionId = this.#resolveOptionId(input.optionId, entry, input.answers);
    const selectedOption = entry.options.find((opt) => opt.optionId === resolvedOptionId);
    if (entry.options.length > 0 && !selectedOption) {
      throw new Error(`Invalid permission optionId "${input.optionId}" for request "${input.requestId}"`);
    }
    return this.#emitSelectedPermission(input.requestId, entry, resolvedOptionId, selectedOption, customNote);
  }

  #resolveQuestionPermission(
    input: PermissionResponseInput,
    entry: Extract<PendingPermissionEntry, { kind: 'permission' }>,
    customNote: string | undefined,
  ): { resolvedOptionId: string; selectedOption: PermissionOption | undefined } | undefined {
    const directOption = entry.options.find((opt) => opt.optionId === input.optionId);
    if (directOption) return { resolvedOptionId: directOption.optionId, selectedOption: directOption };
    if (input.optionId === 'deny') {
      const rejectOpt = pickRejectOption(entry.options);
      if (rejectOpt) return { resolvedOptionId: rejectOpt.optionId, selectedOption: rejectOpt };
    }
    const matchedId =
      matchAnswerOptionId(entry.options, input.answers) ??
      (customNote ? matchAnswerOptionId(entry.options, { customText: customNote }) : undefined);
    const matchedOpt = matchedId ? entry.options.find((opt) => opt.optionId === matchedId) : undefined;
    if (matchedOpt) return { resolvedOptionId: matchedOpt.optionId, selectedOption: matchedOpt };
    const unmatchedText = customNote ?? firstNonEmptyString(Object.values(input.answers ?? {}));
    this.#pending.delete(input.requestId);
    this.#emitUnmatchedQuestionCancelDiagnostic(input.requestId, entry.toolName, unmatchedText);
    const tracked = this.#trackReplyFlush(entry.promise);
    entry.resolve({ outcome: { outcome: 'cancelled' } });
    void tracked;
    return undefined;
  }

  #emitSelectedPermission(
    requestId: string,
    entry: Extract<PendingPermissionEntry, { kind: 'permission' }>,
    resolvedOptionId: string,
    selectedOption: PermissionOption | undefined,
    customNote: string | undefined,
  ): Promise<void> {
    this.#pending.delete(requestId);
    const denied = selectedOption ? isRejectionOption(selectedOption) : /^(?:reject|deny|decline)/i.test(resolvedOptionId);
    const diagnostic = denied
      ? buildDenialDiagnostic(
          'permission_denied', entry.toolName, 'permission_denied',
          customNote
            ? `Permission request for "${entry.toolName}" was denied by the user: ${customNote}`
            : `Permission request for "${entry.toolName}" was denied by the user (${selectedOption?.name ?? resolvedOptionId}).`,
        )
      : undefined;
    this.#emitEvent({
      kind: 'permission_resolved', requestId, outcome: 'selected', optionId: resolvedOptionId,
      ...(diagnostic ? { reason: diagnostic.reason, explanation: diagnostic.explanation, diagnostic } : {}),
    });
    const tracked = this.#trackReplyFlush(entry.promise);
    entry.resolve({ outcome: { outcome: 'selected', optionId: resolvedOptionId } });
    return tracked;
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
      if (entry.kind === 'elicitation') entry.resolve({ action: 'cancel' });
      else entry.resolve({ outcome: { outcome: 'cancelled' } });
    }
  }

  #emitUnmatchedQuestionCancelDiagnostic(requestId: string, toolName: string, unmatchedText: string | undefined): void {
    const reason = unmatchedText ? 'unmatched_custom_text' : 'user_cancelled';
    const explanation = unmatchedText
      ? `Permission request for "${toolName}" was cancelled because custom input "${unmatchedText}" did not match any preset option.`
      : `Permission request for "${toolName}" was cancelled because no preset option matched.`;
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
