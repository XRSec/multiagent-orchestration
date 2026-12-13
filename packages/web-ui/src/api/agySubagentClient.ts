/**
 * Purpose: Pure, DOM-free HTTP client for Antigravity native subagent disk transcript inspection.
 * Context: Calls POST /api/subagents/agy-session and returns typed snapshots for SubagentColumnPane live sync.
 * Exports/Usage: Export AgySubagentSessionRequest, AgySubagentSessionSnapshot, and fetchAgySubagentSession.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true), ./daemonClient.ts, ../types/index.ts.
 */
import type { SubagentChildToolCall } from '../types/index.ts';
import { DaemonApiError, normalizeBaseUrl } from './daemonClient.ts';

export interface AgySubagentSessionRequest {
  conversationId?: string;
  messageId?: string;
  parentExternalSessionId?: string;
  agyAccountId?: string;
  roleLabel?: string;
  promptSnippet?: string;
  startedAt?: string;
  toolCallId?: string;
}

export interface ActiveBgTaskDiagnostic {
  taskId: string;
  kind: 'task' | 'service';
  startedAt?: string;
  logFilePath?: string;
  sizeBytes?: number;
  mtimeMs?: number;
  silentMs?: number;
  likelyStalled: boolean;
  likelyInteractivePrompt: boolean;
  tailLines: string[];
}

export interface BgTaskLogInspection extends Omit<ActiveBgTaskDiagnostic, 'taskId' | 'kind'> {
  available: boolean;
  reason?: string;
  logFilePath: string;
}

export interface AgySubagentSessionSnapshot {
  available: boolean;
  reason?: string;
  childConversationId?: string;
  accountId?: string;
  status?: 'pending' | 'running' | 'completed' | 'failed';
  model?: string;
  startedAt?: string;
  completedAt?: string;
  durationMs?: number;
  prompt?: string;
  thinking?: string;
  toolCalls: SubagentChildToolCall[];
  finalOutput?: string;
  isLikelyRunning?: boolean;
  activeBgTasks?: ActiveBgTaskDiagnostic[];
}

export interface AgySubagentBatchStatusRequestItem {
  conversationId?: string;
  messageId?: string;
  toolCallId?: string;
  childConversationId?: string;
  prompt?: string;
  role?: string;
  startedAt?: string;
}

export interface AgySubagentBatchStatusItem {
  toolCallId?: string;
  childConversationId?: string;
  status: 'pending' | 'running' | 'completed' | 'failed';
  isLikelyRunning: boolean;
  completedAt?: string;
  durationMs?: number;
  toolCallCount?: number;
  activeBgTasks?: ActiveBgTaskDiagnostic[];
}

function parseEnvelope<T>(status: number, text: string, endpoint: string): T {
  let parsed: unknown = null;
  if (text.trim().length > 0) {
    try {
      parsed = JSON.parse(text) as unknown;
    } catch {
      throw new DaemonApiError(status, 'INVALID_RESPONSE', `Malformed JSON from ${endpoint}`);
    }
  }
  if (parsed && typeof parsed === 'object' && 'ok' in parsed) {
    const env = parsed as { ok: boolean; data?: T; error?: { code?: string; message?: string } };
    if (env.ok && env.data !== undefined) return env.data;
    throw new DaemonApiError(
      status,
      env.error?.code ?? 'DAEMON_ERROR',
      env.error?.message ?? `Request failed (${status})`,
    );
  }
  throw new DaemonApiError(status, 'HTTP_ERROR', `HTTP ${status} on ${endpoint}`);
}

export function fetchAgySubagentSession(
  request: AgySubagentSessionRequest,
  signal?: AbortSignal,
): Promise<AgySubagentSessionSnapshot>;
export function fetchAgySubagentSession(
  baseUrl: string,
  request: AgySubagentSessionRequest,
  signal?: AbortSignal,
): Promise<AgySubagentSessionSnapshot>;
export async function fetchAgySubagentSession(
  baseUrlOrRequest: string | AgySubagentSessionRequest,
  requestOrSignal?: AgySubagentSessionRequest | AbortSignal,
  maybeSignal?: AbortSignal,
): Promise<AgySubagentSessionSnapshot> {
  const hasBaseUrl = typeof baseUrlOrRequest === 'string';
  const baseUrl = hasBaseUrl ? normalizeBaseUrl(baseUrlOrRequest) : '';
  const request = (hasBaseUrl ? requestOrSignal : baseUrlOrRequest) as AgySubagentSessionRequest;
  const signal = hasBaseUrl ? maybeSignal : (requestOrSignal as AbortSignal | undefined);
  const url = `${baseUrl}/api/subagents/agy-session`;
  const init: RequestInit = {
    method: 'POST',
    credentials: 'include',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(request),
    ...(signal ? { signal } : {}),
  };
  const response = await fetch(url, init);
  return parseEnvelope<AgySubagentSessionSnapshot>(response.status, await response.text(), '/api/subagents/agy-session');
}

export async function fetchAgySubagentStatusBatch(
  baseUrl: string,
  items: readonly AgySubagentBatchStatusRequestItem[],
  fetchFn: typeof fetch = fetch,
): Promise<AgySubagentBatchStatusItem[]> {
  if (items.length === 0) return [];
  const url = `${normalizeBaseUrl(baseUrl)}/api/subagents/agy-status-batch`;
  const response = await fetchFn(url, {
    method: 'POST',
    credentials: 'include',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ items }),
  });
  const data = parseEnvelope<{ statuses?: AgySubagentBatchStatusItem[] }>(
    response.status,
    await response.text(),
    '/api/subagents/agy-status-batch',
  );
  return Array.isArray(data.statuses) ? data.statuses : [];
}

export async function fetchBgTaskLog(
  baseUrl: string,
  logFilePath: string,
  signal?: AbortSignal,
): Promise<BgTaskLogInspection> {
  const endpoint = `/api/subagents/bg-task-log?path=${encodeURIComponent(logFilePath)}`;
  const url = `${normalizeBaseUrl(baseUrl)}${endpoint}`;
  const response = await fetch(url, { method: 'GET', credentials: 'include', ...(signal ? { signal } : {}) });
  return parseEnvelope<BgTaskLogInspection>(response.status, await response.text(), '/api/subagents/bg-task-log');
}
