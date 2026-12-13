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
    };

export type PermissionRpcResponse =
  | { outcome: { outcome: 'selected'; optionId: string } }
  | { outcome: { outcome: 'cancelled' } };

export interface AcpPermissionGateOptions {
  policy: PermissionPolicy;
  emitEvent: (payload: PermissionTurnEventPayload) => void;
}

interface PendingPermissionEntry {
  options: PermissionOption[];
  resolve: (result: PermissionRpcResponse) => void;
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

export class AcpPermissionGate {
  #policy: PermissionPolicy;
  readonly #emitEvent: (payload: PermissionTurnEventPayload) => void;
  readonly #pending = new Map<string, PendingPermissionEntry>();
  #closed = false;

  constructor(options: AcpPermissionGateOptions) {
    this.#policy = options.policy;
    this.#emitEvent = options.emitEvent;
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
    const requestId = randomUUID();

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
      return this.#resolveAutoAllow(requestId, options);
    }
    if (this.#closed) {
      this.#emitEvent({ kind: 'permission_resolved', requestId, outcome: 'cancelled' });
      return { outcome: { outcome: 'cancelled' } };
    }
    return new Promise<PermissionRpcResponse>((resolve) => {
      this.#pending.set(requestId, { options, resolve });
    });
  }

  respondPermission(input: PermissionResponseInput): void {
    const entry = this.#pending.get(input.requestId);
    if (!entry) {
      throw new Error(`Unknown or already resolved permission request "${input.requestId}"`);
    }
    if (input.cancelled || !input.optionId) {
      this.#pending.delete(input.requestId);
      this.#emitEvent({ kind: 'permission_resolved', requestId: input.requestId, outcome: 'cancelled' });
      entry.resolve({ outcome: { outcome: 'cancelled' } });
      return;
    }
    const resolvedOptionId =
      input.optionId === 'allow' && entry.options.length > 0 && !entry.options.some((opt) => opt.optionId === 'allow')
        ? (pickAutoAllowOption(entry.options)?.optionId ?? input.optionId)
        : input.optionId;
    if (entry.options.length > 0 && !entry.options.some((opt) => opt.optionId === resolvedOptionId)) {
      throw new Error(`Invalid permission optionId "${input.optionId}" for request "${input.requestId}"`);
    }
    this.#pending.delete(input.requestId);
    this.#emitEvent({
      kind: 'permission_resolved',
      requestId: input.requestId,
      outcome: 'selected',
      optionId: resolvedOptionId,
    });
    entry.resolve({ outcome: { outcome: 'selected', optionId: resolvedOptionId } });
  }

  cancelAllPending(): void {
    this.#closed = true;
    for (const [requestId, entry] of [...this.#pending.entries()]) {
      this.#pending.delete(requestId);
      this.#emitEvent({ kind: 'permission_resolved', requestId, outcome: 'cancelled' });
      entry.resolve({ outcome: { outcome: 'cancelled' } });
    }
  }

  #resolveAutoAllow(requestId: string, options: readonly PermissionOption[]): PermissionRpcResponse {
    const preferred = pickAutoAllowOption(options);
    if (!preferred) {
      this.#emitEvent({ kind: 'permission_resolved', requestId, outcome: 'cancelled' });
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
