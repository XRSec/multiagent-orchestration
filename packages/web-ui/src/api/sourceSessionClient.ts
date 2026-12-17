/**
 * Purpose: Typed HTTP client for @multiagent/daemon-server native source-session materialization route.
 * Context: Powers Track T87 "View Process ↗" navigation by opening/materializing the underlying 1:1 conversation via POST /api/conversations/:groupId/open-source-session.
 * Exports/Usage: Export OpenSourceSessionInput, OpenSourceSessionResult, and openSourceSession.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true, verbatimModuleSyntax: true), ./daemonClient.ts, ./remoteServerTransport.ts, ../types/index.ts.
 */
import type { ConversationRecord, HarnessId } from '../types/index.ts';
import { DaemonApiError, normalizeBaseUrl } from './daemonClient.ts';
import { applyActiveServerAuthHeader } from './remoteServerTransport.ts';

export interface OpenSourceSessionInput {
  readonly partnerId: string;
  readonly externalSessionId?: string;
  readonly harness?: HarnessId;
  readonly messageId?: string;
  readonly threadId?: string | null;
}

export interface OpenSourceSessionResult {
  readonly conversation: ConversationRecord;
  readonly targetMessageId: string | null;
  readonly syncedCount: number;
  readonly externalSessionId: string | null;
  readonly isHistorical: boolean;
}

type ApiEnvelope<T> =
  | { ok: true; data: T }
  | { ok: false; error?: { code?: string; message?: string }; message?: string };

function extractErrorMessage(parsed: unknown, status: number, routePath: string): { code: string; message: string } {
  if (parsed && typeof parsed === 'object') {
    const obj = parsed as { error?: { code?: string; message?: string }; message?: string; code?: string };
    const code = obj.error?.code ?? obj.code ?? 'DAEMON_ERROR';
    const msg = obj.error?.message ?? obj.message;
    if (typeof msg === 'string' && msg.trim().length > 0) return { code, message: msg.trim() };
  }
  return { code: 'HTTP_ERROR', message: `HTTP ${status} on ${routePath}` };
}

async function parseJsonPayload(response: Response): Promise<unknown> {
  const text = await response.text();
  if (text.trim().length === 0) return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new DaemonApiError(response.status, 'INVALID_RESPONSE', 'Daemon returned malformed JSON.');
  }
}

export async function openSourceSession(
  baseUrl: string,
  groupId: string,
  input: OpenSourceSessionInput,
  fetchFn: typeof globalThis.fetch = globalThis.fetch,
): Promise<OpenSourceSessionResult> {
  const routePath = `/api/conversations/${encodeURIComponent(groupId)}/open-source-session`;
  const normalizedBase = normalizeBaseUrl(baseUrl);
  const headers = new Headers({ 'Content-Type': 'application/json' });
  applyActiveServerAuthHeader(headers, normalizedBase);
  const response = await fetchFn(`${normalizedBase}${routePath}`, {
    method: 'POST',
    headers,
    body: JSON.stringify(input),
  });
  const parsed = await parseJsonPayload(response);
  if (parsed && typeof parsed === 'object' && 'ok' in parsed) {
    const env = parsed as ApiEnvelope<OpenSourceSessionResult>;
    if (env.ok && response.ok) return env.data;
    const err = extractErrorMessage(parsed, response.status, routePath);
    throw new DaemonApiError(response.status, err.code, err.message);
  }
  if (!response.ok) {
    const err = extractErrorMessage(parsed, response.status, routePath);
    throw new DaemonApiError(response.status, err.code, err.message);
  }
  if (parsed && typeof parsed === 'object') return parsed as OpenSourceSessionResult;
  throw new DaemonApiError(response.status, 'INVALID_ENVELOPE', `Missing response payload on ${routePath}`);
}
