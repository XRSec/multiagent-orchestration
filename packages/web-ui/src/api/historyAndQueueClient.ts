/**
 * Purpose: Typed HTTP REST client for Track T12 conversation queue, rewind, and fork endpoints.
 * Context: Unwraps { ok: true, data } envelopes and maps errors (e.g. 409 SESSION_RUNNING) to DaemonApiError.
 * Exports/Usage: Export all 8 queue/rewind/fork client functions and HistoryAndQueueApi type.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true, verbatimModuleSyntax: true), ./daemonClient.ts, ../types/index.ts.
 */
import type {
  CancelGroupWakeResult,
  CancelQueuedMessageResult,
  ConversationQueueListResponse,
  ForkConversationInput,
  ForkConversationResult,
  GroupWakeListResponse,
  GroupWakeRecord,
  MoveQueuedMessageInput,
  MoveQueuedMessageResult,
  PromoteQueuedMessageInput,
  PromoteQueuedMessageResult,
  RewindCommitInput,
  RewindCommitResult,
  RewindPreviewInput,
  RewindPreviewResult,
  SteerGroupWakeResult,
  UpdateQueuedMessageInput,
  UpdateQueuedMessageResult,
} from '../types/index.ts';
import { DaemonApiError, HUMAN_CALLER_HEADERS, normalizeBaseUrl } from './daemonClient.ts';

type ApiEnvelope<T> =
  | { ok: true; data: T }
  | { ok: false; error?: { code?: string; message?: string } };

async function parseJsonSafe(response: Response): Promise<unknown> {
  const text = await response.text();
  if (text.trim().length === 0) return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new DaemonApiError(response.status, 'INVALID_RESPONSE', 'Daemon returned malformed JSON.');
  }
}

async function requestHistoryJson<T>(
  baseUrl: string,
  routePath: string,
  init?: RequestInit,
  fetchFn: typeof globalThis.fetch = globalThis.fetch,
): Promise<T> {
  const headers = new Headers(init?.headers);
  if (init?.body !== undefined && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }
  const response = await fetchFn(`${normalizeBaseUrl(baseUrl)}${routePath}`, { ...init, headers });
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

function buildQueueQuery(params: { recipientId?: string; threadId?: string | null }): string {
  const search = new URLSearchParams();
  if (params.recipientId) search.set('recipientId', params.recipientId);
  if (typeof params.threadId === 'string' && params.threadId.length > 0) {
    search.set('threadId', params.threadId);
  }
  const qs = search.toString();
  return qs ? `?${qs}` : '';
}

export function listConversationQueue(
  baseUrl: string,
  conversationId: string,
  threadId?: string | null,
  fetchFn?: typeof globalThis.fetch,
): Promise<ConversationQueueListResponse> {
  const path = `/api/conversations/${encodeURIComponent(conversationId)}/queue${buildQueueQuery({ threadId })}`;
  return requestHistoryJson<ConversationQueueListResponse>(baseUrl, path, { method: 'GET' }, fetchFn);
}

export function updateQueuedMessage(
  baseUrl: string,
  conversationId: string,
  messageId: string,
  input: UpdateQueuedMessageInput,
  fetchFn?: typeof globalThis.fetch,
): Promise<UpdateQueuedMessageResult> {
  const path = `/api/conversations/${encodeURIComponent(conversationId)}/queue/${encodeURIComponent(messageId)}`;
  return requestHistoryJson<UpdateQueuedMessageResult>(
    baseUrl,
    path,
    { method: 'PATCH', body: JSON.stringify(input) },
    fetchFn,
  );
}

export function cancelQueuedMessage(
  baseUrl: string,
  conversationId: string,
  messageId: string,
  params: { recipientId: string; threadId?: string | null },
  fetchFn?: typeof globalThis.fetch,
): Promise<CancelQueuedMessageResult> {
  const path = `/api/conversations/${encodeURIComponent(conversationId)}/queue/${encodeURIComponent(messageId)}${buildQueueQuery(params)}`;
  return requestHistoryJson<CancelQueuedMessageResult>(baseUrl, path, { method: 'DELETE' }, fetchFn);
}

export function promoteQueuedMessage(
  baseUrl: string,
  conversationId: string,
  messageId: string,
  input: PromoteQueuedMessageInput,
  fetchFn?: typeof globalThis.fetch,
): Promise<PromoteQueuedMessageResult> {
  const path = `/api/conversations/${encodeURIComponent(conversationId)}/queue/${encodeURIComponent(messageId)}/promote`;
  return requestHistoryJson<PromoteQueuedMessageResult>(
    baseUrl,
    path,
    { method: 'POST', body: JSON.stringify(input) },
    fetchFn,
  );
}

export function moveQueuedMessage(
  baseUrl: string,
  conversationId: string,
  messageId: string,
  input: MoveQueuedMessageInput,
  fetchFn?: typeof globalThis.fetch,
): Promise<MoveQueuedMessageResult> {
  const path = `/api/conversations/${encodeURIComponent(conversationId)}/queue/${encodeURIComponent(messageId)}/move`;
  return requestHistoryJson<MoveQueuedMessageResult>(
    baseUrl,
    path,
    { method: 'POST', body: JSON.stringify(input) },
    fetchFn,
  );
}

export interface QueueEditLeaseAcquireResult {
  readonly acquired: boolean;
  readonly messageId: string;
  readonly expiresAt?: string;
  readonly ttlMs?: number;
}

export interface QueueEditLeaseReleaseResult {
  readonly released: boolean;
  readonly messageId: string;
}

export function acquireQueueEditLease(
  baseUrl: string,
  conversationId: string,
  messageId: string,
  input: { recipientId: string; threadId?: string | null; ttlMs?: number },
  fetchFn?: typeof globalThis.fetch,
): Promise<QueueEditLeaseAcquireResult> {
  const path = `/api/conversations/${encodeURIComponent(conversationId)}/queue/${encodeURIComponent(messageId)}/edit-lease`;
  return requestHistoryJson<QueueEditLeaseAcquireResult>(
    baseUrl,
    path,
    { method: 'POST', body: JSON.stringify(input) },
    fetchFn,
  );
}

export function releaseQueueEditLease(
  baseUrl: string,
  conversationId: string,
  messageId: string,
  params: { recipientId: string; threadId?: string | null },
  fetchFn?: typeof globalThis.fetch,
  options?: { keepalive?: boolean },
): Promise<QueueEditLeaseReleaseResult> {
  const path = `/api/conversations/${encodeURIComponent(conversationId)}/queue/${encodeURIComponent(messageId)}/edit-lease${buildQueueQuery(params)}`;
  return requestHistoryJson<QueueEditLeaseReleaseResult>(
    baseUrl,
    path,
    { method: 'DELETE', ...(options?.keepalive ? { keepalive: true } : {}) },
    fetchFn,
  );
}

export function previewConversationRewind(
  baseUrl: string,
  conversationId: string,
  input: RewindPreviewInput,
  fetchFn?: typeof globalThis.fetch,
): Promise<RewindPreviewResult> {
  const path = `/api/conversations/${encodeURIComponent(conversationId)}/rewind/preview`;
  return requestHistoryJson<RewindPreviewResult>(
    baseUrl,
    path,
    { method: 'POST', body: JSON.stringify(input) },
    fetchFn,
  );
}

export function commitConversationRewind(
  baseUrl: string,
  conversationId: string,
  input: RewindCommitInput,
  fetchFn?: typeof globalThis.fetch,
): Promise<RewindCommitResult> {
  const path = `/api/conversations/${encodeURIComponent(conversationId)}/rewind`;
  return requestHistoryJson<RewindCommitResult>(
    baseUrl,
    path,
    { method: 'POST', body: JSON.stringify(input) },
    fetchFn,
  );
}

export function forkConversationAtMessage(
  baseUrl: string,
  conversationId: string,
  input: ForkConversationInput,
  fetchFn?: typeof globalThis.fetch,
): Promise<ForkConversationResult> {
  const path = `/api/conversations/${encodeURIComponent(conversationId)}/fork`;
  return requestHistoryJson<ForkConversationResult>(
    baseUrl,
    path,
    { method: 'POST', body: JSON.stringify(input) },
    fetchFn,
  );
}

export async function fetchConversationGroupWakes(
  baseUrl: string,
  conversationId: string,
  threadId?: string | null,
  fetchFn?: typeof globalThis.fetch,
): Promise<GroupWakeListResponse> {
  const path = `/api/conversations/${encodeURIComponent(conversationId)}/group-wake${buildQueueQuery({ threadId })}`;
  const raw = await requestHistoryJson<GroupWakeListResponse | GroupWakeRecord[]>(
    baseUrl,
    path,
    { method: 'GET' },
    fetchFn,
  );
  if (Array.isArray(raw)) return { wakes: raw };
  return { wakes: Array.isArray(raw?.wakes) ? raw.wakes : [] };
}

export async function cancelConversationGroupWake(
  baseUrl: string,
  conversationId: string,
  partnerId: string,
  threadId?: string | null,
  fetchFn?: typeof globalThis.fetch,
): Promise<CancelGroupWakeResult> {
  const path = `/api/conversations/${encodeURIComponent(conversationId)}/group-wake/${encodeURIComponent(partnerId)}${buildQueueQuery({ threadId })}`;
  const raw = await requestHistoryJson<Partial<CancelGroupWakeResult>>(
    baseUrl,
    path,
    { method: 'DELETE', headers: HUMAN_CALLER_HEADERS },
    fetchFn,
  );
  return {
    cancelled: raw?.cancelled ?? true,
    ...(Array.isArray(raw?.wakes) ? { wakes: raw.wakes } : {}),
  };
}

export async function steerConversationGroupWake(
  baseUrl: string,
  conversationId: string,
  partnerId: string,
  threadId?: string | null,
  fetchFn?: typeof globalThis.fetch,
): Promise<SteerGroupWakeResult> {
  const path = `/api/conversations/${encodeURIComponent(conversationId)}/group-wake/${encodeURIComponent(partnerId)}/steer`;
  const raw = await requestHistoryJson<Partial<SteerGroupWakeResult>>(
    baseUrl,
    path,
    {
      method: 'POST',
      headers: HUMAN_CALLER_HEADERS,
      body: JSON.stringify({ threadId: threadId ?? null }),
    },
    fetchFn,
  );
  return {
    promoted: raw?.promoted ?? false,
    result: raw?.result ?? null,
    wakes: Array.isArray(raw?.wakes) ? raw.wakes : [],
  };
}
