/**
 * Purpose: AGY ACP capability parsing, MCP transport filtering, 12KB budget pinning, and plan/session_info normalization.
 * Context: Coordinates initialize mcpCapabilities filtering, mbot-runtime index-0 pinning, and ACP update normalization.
 * Exports/Usage: Export parseAcpMcpCapabilities, filterMcpServersByCapabilities, prioritizeAgyMcpServers, prepareAgyMcpServers, normalizeAcpPlanUpdate, toNormalizedPlanTurnEvent, parseAcpSessionInfoUpdate, buildCancelledToolCallUpdate.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly TS), ../contracts.ts, and ./agy-session-helpers.ts.
 */
import type { NormalizedToolCall } from '../contracts.ts';
import { AcpRpcError } from './acp-stdio-transport.ts';
import { isMissingNodeError, isTransientAgyAuthRaceError, toAgyAuthError } from './agy-auth-errors.ts';
import { diagnoseAgyMcpError, isAgyMcpError } from './agy-mcp-errors.ts';
import type { DistributiveEventPayload } from './agy-session-helpers.ts';

export const AGY_MCP_DECLARATION_BUDGET_BYTES = 12 * 1024;
export const MBOT_RUNTIME_MCP_SERVER_NAME = 'mbot-runtime';
export const ACP_PLAN_TOOL_CALL_ID = 'acp:plan';
export const AGY_SESSION_NOT_FOUND_CODE = 'AGY_SESSION_NOT_FOUND';

const TERMINAL_404_CODES = new Set<string | number>([
  404, -32004, '404', 'AGY_SESSION_NOT_FOUND', 'SESSION_NOT_FOUND', 'HTTP_404', 'NOT_FOUND', 'ENOENT',
]);
const TERMINAL_404_RE =
  /\b(?:http\s*)?404\b|not\s+found|session[\s_-]*not[\s_-]*found|unknown[\s_-]*session|stale[\s_-]*(?:external[\s_-]*)?session|session[\s_-]*(?:expired|gone|closed|deleted)|no\s+such\s+session/i;
const TRANSIENT_STATUS_CODES = new Set<number>([429, 502, 503, 504]);
const TRANSIENT_NET_CODES = new Set<string>(['ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'EAI_AGAIN']);
const TRANSIENT_MSG_RE =
  /rate[\s_-]*limit|too\s+many\s+requests|temporarily\s+unavailable|service\s+unavailable|timed?\s*out|econnreset|etimedout/i;

export interface AcpMcpCapabilities {
  readonly http?: boolean;
  readonly sse?: boolean;
}

export interface AcpPlanStep {
  readonly content: string;
  readonly status: 'pending' | 'in_progress' | 'completed';
  readonly priority?: string;
}

export interface AcpPlanNotification {
  readonly kind: 'plan' | 'plan_update' | 'plan_removed';
  readonly steps: readonly AcpPlanStep[];
  readonly summaryText: string;
}

export interface AcpSessionInfoUpdate {
  readonly title?: string;
  readonly updatedAt?: string;
}

function readRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function readNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed || undefined;
}

export function isMbotRuntimeMcpName(name: string): boolean {
  return name.trim().toLowerCase() === MBOT_RUNTIME_MCP_SERVER_NAME;
}

export function parseAcpMcpCapabilities(initializeResult: unknown): AcpMcpCapabilities | undefined {
  const initObj = readRecord(initializeResult);
  if (!initObj) return undefined;
  const agentCaps = readRecord(initObj.agentCapabilities) ?? readRecord(initObj.agent_capabilities);
  if (!agentCaps) return undefined;
  const mcpCaps = readRecord(agentCaps.mcpCapabilities) ?? readRecord(agentCaps.mcp_capabilities);
  if (!mcpCaps) return undefined;
  return {
    http: mcpCaps.http === true,
    sse: mcpCaps.sse === true,
  };
}

export function filterMcpServersByCapabilities<T extends { readonly type: string; readonly name: string }>(
  servers: readonly T[],
  capabilities: AcpMcpCapabilities | undefined,
): T[] {
  if (!capabilities) return [...servers];
  return servers.filter((server) => {
    const transport = server.type.trim().toLowerCase();
    if (transport === 'stdio') return true;
    if (transport === 'http') return capabilities.http === true;
    if (transport === 'sse') return capabilities.sse === true;
    return false;
  });
}

export function prioritizeAgyMcpServers<T extends { readonly name: string }>(servers: readonly T[]): T[] {
  const pinned: T[] = [];
  const rest: T[] = [];
  for (const server of servers) {
    if (isMbotRuntimeMcpName(server.name)) pinned.push(server);
    else rest.push(server);
  }
  return [...pinned, ...rest];
}

export function prepareAgyMcpServers<T extends { readonly type: string; readonly name: string }>(
  servers: readonly T[],
  capabilities: AcpMcpCapabilities | undefined,
): T[] {
  return prioritizeAgyMcpServers(filterMcpServersByCapabilities(servers, capabilities));
}

function normalizePlanStepStatus(rawStatus: unknown): AcpPlanStep['status'] {
  const normalized = readNonEmptyString(rawStatus)?.toLowerCase();
  if (normalized === 'completed' || normalized === 'done' || normalized === 'succeeded') return 'completed';
  if (normalized === 'in_progress' || normalized === 'running' || normalized === 'active' || normalized === 'started') {
    return 'in_progress';
  }
  return 'pending';
}

function parsePlanStep(rawEntry: unknown): AcpPlanStep | undefined {
  const obj = readRecord(rawEntry);
  if (!obj) return undefined;
  const content = readNonEmptyString(obj.content ?? obj.title ?? obj.text ?? obj.description);
  if (!content) return undefined;
  const priority = readNonEmptyString(obj.priority);
  return {
    content,
    status: normalizePlanStepStatus(obj.status),
    ...(priority ? { priority } : {}),
  };
}

function formatPlanChecklist(steps: readonly AcpPlanStep[]): string {
  return steps
    .map((step) => {
      const marker = step.status === 'completed' ? 'x' : step.status === 'in_progress' ? '~' : ' ';
      return `- [${marker}] ${step.content}`;
    })
    .join('\n');
}

export function normalizeAcpPlanUpdate(update: Record<string, unknown>): AcpPlanNotification | undefined {
  const kind = readNonEmptyString(update.sessionUpdate) ?? readNonEmptyString(update.type);
  if (kind !== 'plan' && kind !== 'plan_update' && kind !== 'plan_removed') return undefined;
  const rawList = update.entries ?? update.steps ?? update.tasks;
  const steps: AcpPlanStep[] = [];
  if (Array.isArray(rawList)) {
    for (const item of rawList) {
      const parsed = parsePlanStep(item);
      if (parsed) steps.push(parsed);
    }
  }
  return {
    kind,
    steps,
    summaryText: formatPlanChecklist(steps),
  };
}

export function toNormalizedPlanTurnEvent(update: Record<string, unknown>): DistributiveEventPayload | undefined {
  const plan = normalizeAcpPlanUpdate(update);
  if (!plan) return undefined;
  const isCompleted =
    plan.kind === 'plan_removed' ||
    (plan.steps.length > 0 && plan.steps.every((step) => step.status === 'completed'));
  const call: NormalizedToolCall = {
    toolCallId: ACP_PLAN_TOOL_CALL_ID,
    canonicalName: 'plan',
    kind: 'native',
    toolName: 'plan',
    arguments: {
      steps: plan.steps,
      ...(plan.kind === 'plan_removed' ? { removed: true } : {}),
    },
    status: isCompleted ? 'completed' : 'running',
    output: plan.summaryText,
  };
  return {
    turnId: 'session',
    kind: 'tool_call_update',
    call,
  };
}

export function parseAcpSessionInfoUpdate(update: Record<string, unknown>): AcpSessionInfoUpdate | undefined {
  const kind = readNonEmptyString(update.sessionUpdate) ?? readNonEmptyString(update.type);
  if (kind !== 'session_info_update') return undefined;
  const title = readNonEmptyString(update.title ?? update.sessionTitle ?? update.name);
  const updatedAt = readNonEmptyString(update.updatedAt ?? update.updated_at);
  return {
    ...(title ? { title } : {}),
    ...(updatedAt ? { updatedAt } : {}),
  };
}

export function buildCancelledToolCallUpdate(call: NormalizedToolCall): DistributiveEventPayload {
  const subagent = call.subagent && (call.subagent.status === 'running' || call.subagent.status === 'pending')
    ? { ...call.subagent, status: 'failed' as const, completedAt: new Date().toISOString() }
    : call.subagent;
  return {
    turnId: 'session',
    kind: 'tool_call_update',
    call: {
      ...call,
      status: 'failed',
      output: call.output ?? 'Cancelled',
      ...(subagent ? { subagent } : {}),
    },
  };
}

export function formatActiveToolLabel(call: NormalizedToolCall): string {
  if (call.subagent) {
    const agentLabel = call.subagent.subagentType ?? call.toolName;
    const activeChild = call.subagent.toolCalls?.find((c) => c.status === 'pending' || c.status === 'running');
    return activeChild ? `subagent:${agentLabel} (${activeChild.toolName})` : `subagent:${agentLabel}`;
  }
  return call.canonicalName || call.toolName;
}

function readErrorMeta(err: unknown): { codes: Array<string | number>; statuses: number[]; text: string } {
  const rec = (err && typeof err === 'object' ? err : {}) as Record<string, unknown>;
  const data = (rec.data && typeof rec.data === 'object' ? rec.data : {}) as Record<string, unknown>;
  const codes = [rec.code, data.code].filter((v): v is string | number => typeof v === 'string' || typeof v === 'number');
  const statuses = [rec.status, rec.statusCode, data.status, data.statusCode].filter((v): v is number => typeof v === 'number');
  const textParts = [err instanceof Error ? err.message : typeof err === 'string' ? err : '', data.message, data.error];
  return { codes, statuses, text: textParts.filter((v): v is string => typeof v === 'string' && v.length > 0).join(' ') };
}

export function isTerminalAgyNotFoundError(err: unknown): boolean {
  if (isMissingNodeError(err) || isAgyMcpError(err)) return false;
  const { codes, statuses, text } = readErrorMeta(err);
  if (statuses.includes(404) || codes.some((c) => TERMINAL_404_CODES.has(c))) return true;
  return TERMINAL_404_RE.test(text);
}

export function isTransientAgyPromptRetryError(err: unknown): boolean {
  if (isMissingNodeError(err) || isTerminalAgyNotFoundError(err) || isAgyMcpError(err)) return false;
  if (isTransientAgyAuthRaceError(err)) return true;
  const { codes, statuses, text } = readErrorMeta(err);
  if (statuses.some((s) => TRANSIENT_STATUS_CODES.has(s))) return true;
  if (codes.some((c) => typeof c === 'string' && TRANSIENT_NET_CODES.has(c))) return true;
  return TRANSIENT_MSG_RE.test(text);
}

export function normalizeAgyPromptError(err: unknown): Error {
  const mcpDiag = diagnoseAgyMcpError(err);
  if (mcpDiag) {
    return Object.assign(new Error(mcpDiag.message, { cause: err }), {
      ...(mcpDiag.rpcCode !== undefined ? { rpcCode: mcpDiag.rpcCode } : {}),
      code: mcpDiag.code,
      details: mcpDiag.details,
      ...(mcpDiag.serverNames ? { serverNames: mcpDiag.serverNames } : {}),
      retryable: false,
    });
  }
  if (isTerminalAgyNotFoundError(err)) {
    const base = err instanceof Error ? err : new Error(String(err));
    const rpcCode = err instanceof AcpRpcError ? err.code : undefined;
    return Object.assign(new Error(base.message, { cause: err }), {
      code: AGY_SESSION_NOT_FOUND_CODE, status: 404, retryable: false, ...(rpcCode !== undefined ? { rpcCode } : {}),
    });
  }
  return toAgyAuthError(err);
}
