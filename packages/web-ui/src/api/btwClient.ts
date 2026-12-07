/**
 * Purpose: Typed HTTP client for ephemeral Right-Sidebar Side Question (`POST /api/conversations/:id/btw`).
 * Context: Calls the zero-tool side-question endpoint using the daemon { ok, data } envelope and DaemonApiError.
 * Exports/Usage: Export askConversationSideQuestion and BtwRequestOptions from './btwClient.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true, verbatimModuleSyntax: true), ./daemonClient.ts, ../types/index.ts.
 */
import type { SideQuestionInput, SideQuestionResult } from '../types/index.ts';
import { DaemonApiError, normalizeBaseUrl } from './daemonClient.ts';

export interface BtwRequestOptions {
  readonly baseUrl?: string;
  readonly signal?: AbortSignal;
  readonly fetch?: typeof globalThis.fetch;
}

type ApiEnvelope<T> =
  | { ok: true; data: T }
  | { ok: false; error?: { code?: string; message?: string } };

async function parseJsonSafe(response: Response): Promise<unknown> {
  const text = await response.text();
  if (!text.trim()) return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new DaemonApiError(response.status, 'INVALID_RESPONSE', 'Daemon returned malformed JSON.');
  }
}

function unwrapSideQuestionEnvelope(
  response: Response,
  parsed: unknown,
  routePath: string,
): SideQuestionResult {
  if (parsed && typeof parsed === 'object' && 'ok' in parsed) {
    const env = parsed as ApiEnvelope<SideQuestionResult>;
    if (env.ok) return env.data;
    throw new DaemonApiError(
      response.status,
      env.error?.code ?? 'DAEMON_ERROR',
      env.error?.message ?? `Request failed (${response.status})`,
    );
  }
  if (!response.ok) {
    throw new DaemonApiError(response.status, 'HTTP_ERROR', `HTTP ${response.status} on ${routePath}`);
  }
  throw new DaemonApiError(response.status, 'INVALID_ENVELOPE', `Missing { ok, data } envelope on ${routePath}`);
}

export async function askConversationSideQuestion(
  conversationId: string,
  input: SideQuestionInput,
  options: BtwRequestOptions = {},
): Promise<SideQuestionResult> {
  const fetchFn = options.fetch ?? globalThis.fetch;
  const routePath = `/api/conversations/${encodeURIComponent(conversationId)}/btw`;
  const url = `${normalizeBaseUrl(options.baseUrl)}${routePath}`;
  const payload: SideQuestionInput = {
    question: input.question,
    ...(input.history && input.history.length > 0 ? { history: input.history } : {}),
  };
  const response = await fetchFn(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
    ...(options.signal ? { signal: options.signal } : {}),
  });
  const parsed = await parseJsonSafe(response);
  return unwrapSideQuestionEnvelope(response, parsed, routePath);
}
