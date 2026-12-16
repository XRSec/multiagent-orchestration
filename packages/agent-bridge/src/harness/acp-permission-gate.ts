/**
 * Purpose: Reverse-RPC permission gate for ACP `session/request_permission` calls in AGY sessions.
 * Context: Parks interactive permission requests for decoupled UI resolution or auto-allows via policy.
 * Exports/Usage: Export AcpPermissionGate and PermissionTurnEventPayload for HarnessAdapter integration.
 * Prerequisites: Node >= 22.18.0 (node:crypto) and ../contracts.ts, ./acp-stdio-transport.ts.
 */
import { randomUUID } from 'node:crypto';
import type { PermissionOption, PermissionPolicy, PermissionQuestionItem, PermissionResponseInput } from '../contracts.ts';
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

export interface AcpPermissionGateOptions {
  policy: PermissionPolicy;
  emitEvent: (payload: PermissionTurnEventPayload) => void;
  generateRequestId?: () => string;
}

interface PendingPermissionEntry {
  options: PermissionOption[];
  toolName: string;
  summary: string;
  resolve: (result: PermissionRpcResponse) => void;
}

const MAX_ISSUED_REQUEST_IDS = 10_000;
const ISSUED_REQUEST_IDS = new Set<string>();
let globalRequestCollisionSeq = 0;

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

  async handleServerRequest(method: string, params: unknown): Promise<PermissionRpcResponse> {
    if (method !== 'session/request_permission') {
      throw new AcpRpcError(-32601, `Unsupported client RPC method: ${method}`);
    }
    const raw = asRecord(params);
    const rawToolCall = asRecord(raw?.toolCall);
    const toolName =
      readNonEmptyString(rawToolCall?.title) ??
      readNonEmptyString(rawToolCall?.name) ??
      readNonEmptyString(raw?.toolName) ??
      'unknown_tool';
    const summary =
      readNonEmptyString(rawToolCall?.title) ?? readNonEmptyString(raw?.message) ?? toolName;
    const rawInput =
      asRecord(rawToolCall?.rawInput) ??
      asRecord(rawToolCall?.input) ??
      asRecord(raw?.input);
    const isUserQuestion =
      isInteractiveUserQuestionToolName(toolName) ||
      isInteractiveUserQuestionToolName(readNonEmptyString(rawToolCall?.name) ?? '') ||
      isInteractiveUserQuestionToolName(readNonEmptyString(raw?.toolName) ?? '');
    const questions = isUserQuestion ? extractStructuredPermissionQuestions(rawInput) : undefined;
    const options = parsePermissionOptions(raw?.options);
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
    if (shouldAutoAllow) {
      return this.#resolveAutoAllow(requestId, toolName, options);
    }
    if (this.#closed) {
      const diagnostic = buildDenialDiagnostic(
        'session_closed',
        toolName,
        'session_closed',
        `Permission request for "${toolName}" was cancelled because the session is closed.`,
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
    return new Promise<PermissionRpcResponse>((resolve) => {
      this.#pending.set(requestId, { options, toolName, summary, resolve });
    });
  }

  respondPermission(input: PermissionResponseInput): void {
    const entry = this.#pending.get(input.requestId);
    if (!entry) {
      throw new Error(`Unknown or already resolved permission request "${input.requestId}"`);
    }
    const customNote = readNonEmptyString(input.customText);
    if (input.cancelled || !input.optionId) {
      this.#pending.delete(input.requestId);
      const reason = customNote ? 'user_cancelled_with_reason' : 'user_cancelled';
      const explanation = customNote
        ? `Permission request for "${entry.toolName}" was cancelled by the user: ${customNote}`
        : `Permission request for "${entry.toolName}" was cancelled by the user.`;
      const diagnostic = buildDenialDiagnostic('permission_cancelled', entry.toolName, reason, explanation);
      this.#emitEvent({
        kind: 'permission_resolved',
        requestId: input.requestId,
        outcome: 'cancelled',
        reason: diagnostic.reason,
        explanation: diagnostic.explanation,
        diagnostic,
      });
      entry.resolve({ outcome: { outcome: 'cancelled' } });
      return;
    }
    const resolvedOptionId = this.#resolveOptionId(input.optionId, entry);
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

  #resolveOptionId(rawOptionId: string, entry: PendingPermissionEntry): string {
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
      const diagnostic = buildDenialDiagnostic(
        'session_closed',
        entry.toolName,
        'session_closed',
        `Permission request for "${entry.toolName}" was cancelled because the session closed.`,
      );
      this.#emitEvent({
        kind: 'permission_resolved',
        requestId,
        outcome: 'cancelled',
        reason: diagnostic.reason,
        explanation: diagnostic.explanation,
        diagnostic,
      });
      entry.resolve({ outcome: { outcome: 'cancelled' } });
    }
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
