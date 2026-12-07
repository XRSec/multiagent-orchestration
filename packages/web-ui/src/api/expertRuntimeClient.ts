/**
 * Purpose: Typed HTTP client for Right Sidebar Expert Mode runtime snapshot (launch commands, companion, managed harnesses).
 * Context: Calls GET /api/conversations/:id/expert-runtime using the daemon { ok, data } envelope convention.
 * Exports/Usage: Export getConversationExpertRuntime and ExpertRuntimeRequestOptions from './expertRuntimeClient.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true, verbatimModuleSyntax: true), ./daemonClient.ts, ../types/index.ts.
 */
import type { ConversationExpertRuntimeSnapshot } from '../types/index.ts';
import { DaemonApiError, HUMAN_CALLER_HEADERS, normalizeBaseUrl } from './daemonClient.ts';

export interface ExpertRuntimeRequestOptions {
  readonly baseUrl?: string;
  readonly signal?: AbortSignal;
  readonly fetch?: typeof globalThis.fetch;
}

export type CompanionDistillMode = 'auto' | 'off';

export interface SetConversationDistillModeResult {
  readonly conversationId: string;
  readonly distillMode: CompanionDistillMode;
  readonly distillModeManualOff: boolean;
}

type ApiEnvelope<T> =
  | { ok: true; data: T }
  | { ok: false; error?: { code?: string; message?: string } };

function resolveRequestOptions(
  signalOrOptions?: AbortSignal | ExpertRuntimeRequestOptions,
): ExpertRuntimeRequestOptions {
  if (!signalOrOptions) return {};
  if (signalOrOptions instanceof AbortSignal) {
    return { signal: signalOrOptions };
  }
  return signalOrOptions;
}

async function parseJsonSafe(response: Response): Promise<unknown> {
  const text = await response.text();
  if (!text.trim()) return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new DaemonApiError(response.status, 'INVALID_RESPONSE', 'Daemon returned malformed JSON.');
  }
}

async function unwrapEnvelope<T>(response: Response, routePath: string): Promise<T> {
  const parsed = await parseJsonSafe(response);
  if (parsed && typeof parsed === 'object' && 'ok' in parsed) {
    const env = parsed as ApiEnvelope<T>;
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

export async function getConversationExpertRuntime(
  conversationId: string,
  signalOrOptions?: AbortSignal | ExpertRuntimeRequestOptions,
): Promise<ConversationExpertRuntimeSnapshot> {
  const options = resolveRequestOptions(signalOrOptions);
  const fetchFn = options.fetch ?? globalThis.fetch;
  const routePath = `/api/conversations/${encodeURIComponent(conversationId)}/expert-runtime`;
  const url = `${normalizeBaseUrl(options.baseUrl)}${routePath}`;
  const response = await fetchFn(url, {
    method: 'GET',
    ...(options.signal ? { signal: options.signal } : {}),
  });
  return unwrapEnvelope<ConversationExpertRuntimeSnapshot>(response, routePath);
}

export async function setConversationDistillMode(
  conversationId: string,
  distillMode: CompanionDistillMode,
  manual = true,
  signalOrOptions?: AbortSignal | ExpertRuntimeRequestOptions,
): Promise<SetConversationDistillModeResult> {
  const options = resolveRequestOptions(signalOrOptions);
  const fetchFn = options.fetch ?? globalThis.fetch;
  const routePath = `/api/conversations/${encodeURIComponent(conversationId)}/distill-mode`;
  const url = `${normalizeBaseUrl(options.baseUrl)}${routePath}`;
  const response = await fetchFn(url, {
    method: 'PATCH',
    headers: {
      'Content-Type': 'application/json',
      ...HUMAN_CALLER_HEADERS,
    },
    body: JSON.stringify({ distillMode, manual }),
    ...(options.signal ? { signal: options.signal } : {}),
  });
  return unwrapEnvelope<SetConversationDistillModeResult>(response, routePath);
}
