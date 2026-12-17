/**
 * Purpose: Typed HTTP and SSE streaming client for ephemeral Right-Sidebar Side Question (`/btw` and `/btw/stream`).
 * Context: Streams live deltas via SSE with automatic 404 route fallback to single-shot POST /api/conversations/:id/btw.
 * Exports/Usage: Export askConversationSideQuestion, streamConversationSideQuestion, BtwRequestOptions, and BtwStreamOptions from './btwClient.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true, verbatimModuleSyntax: true), ./daemonClient.ts, ../types/index.ts.
 */
import { i18n } from '../i18n/index.ts';
import type {
  SideQuestionInput,
  SideQuestionResult,
  SideQuestionStreamMeta,
  SideQuestionToolStep,
} from '../types/index.ts';
import { DaemonApiError, normalizeBaseUrl } from './daemonClient.ts';

export interface BtwRequestOptions {
  readonly baseUrl?: string;
  readonly signal?: AbortSignal;
  readonly fetch?: typeof globalThis.fetch;
}

export interface BtwStreamOptions extends BtwRequestOptions {
  readonly onMeta?: (meta: SideQuestionStreamMeta) => void;
  readonly onDelta?: (delta: string) => void;
  readonly onToolStep?: (step: SideQuestionToolStep) => void;
}

type ApiEnvelope<T> =
  | { ok: true; data: T }
  | { ok: false; error?: { code?: string; message?: string } };

function buildBtwPayload(input: SideQuestionInput): SideQuestionInput {
  const model = input.model?.trim();
  return {
    question: input.question,
    ...(input.history && input.history.length > 0 ? { history: input.history } : {}),
    ...(model ? { model } : {}),
    ...(input.attachments && input.attachments.length > 0 ? { attachments: input.attachments } : {}),
    ...(input.enableReadOnlyTools === true ? { enableReadOnlyTools: true } : {}),
  };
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
  const response = await fetchFn(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(buildBtwPayload(input)),
    ...(options.signal ? { signal: options.signal } : {}),
  });
  return unwrapSideQuestionEnvelope(response, await parseJsonSafe(response), routePath);
}

function parseSseFrame(rawFrame: string): { event: string; data: string } | null {
  let event = 'message';
  const dataLines: string[] = [];
  for (const line of rawFrame.split(/\r?\n/)) {
    if (!line || line.startsWith(':')) continue;
    if (line.startsWith('event:')) event = line.slice(6).trim();
    else if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart());
  }
  if (dataLines.length === 0) return null;
  return { event, data: dataLines.join('\n') };
}

function dispatchToolFrame(parsed: Record<string, unknown>, onToolStep?: (step: SideQuestionToolStep) => void): void {
  if (!onToolStep || typeof parsed.toolName !== 'string' || typeof parsed.status !== 'string') return;
  const summary = typeof parsed.summary === 'string' && parsed.summary.length > 0 ? parsed.summary : undefined;
  onToolStep({ toolName: parsed.toolName, ...(summary ? { summary } : {}), status: parsed.status });
}

function dispatchSseFrame(
  frame: { event: string; data: string },
  status: number,
  options: BtwStreamOptions,
): SideQuestionResult | undefined {
  const parsed = JSON.parse(frame.data) as Record<string, unknown>;
  if (frame.event === 'meta') {
    options.onMeta?.(parsed as unknown as SideQuestionStreamMeta);
    return undefined;
  }
  if (frame.event === 'tool') {
    dispatchToolFrame(parsed, options.onToolStep);
    return undefined;
  }
  if (frame.event === 'delta') {
    if (typeof parsed.delta === 'string' && parsed.delta.length > 0) options.onDelta?.(parsed.delta);
    return undefined;
  }
  if (frame.event === 'done') return parsed as unknown as SideQuestionResult;
  if (frame.event === 'error') {
    const code = typeof parsed.code === 'string' ? parsed.code : 'SIDE_QUESTION_FAILED';
    const message = typeof parsed.message === 'string' ? parsed.message : i18n.t('workspace:api.btwRequestFailed');
    throw new DaemonApiError(status, code, message);
  }
  return undefined;
}

function processSseChunk(
  buffer: string,
  done: boolean,
  status: number,
  options: BtwStreamOptions,
): { readonly remainder: string; readonly doneResult?: SideQuestionResult } {
  const parts = buffer.split(/\r?\n\r?\n/);
  const remainder = done ? '' : (parts.pop() ?? '');
  let doneResult: SideQuestionResult | undefined;
  for (const raw of parts) {
    const frame = parseSseFrame(raw);
    if (!frame) continue;
    const res = dispatchSseFrame(frame, status, options);
    if (res) doneResult = res;
  }
  return { remainder, doneResult };
}

async function consumeSideQuestionSseStream(
  response: Response,
  options: BtwStreamOptions,
): Promise<SideQuestionResult> {
  if (!response.body) throw new DaemonApiError(502, 'INCOMPLETE_STREAM', i18n.t('workspace:api.btwEmptyStream'));
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let finalResult: SideQuestionResult | undefined;
  try {
    while (true) {
      const { value, done } = await reader.read();
      buffer += done ? decoder.decode() : decoder.decode(value, { stream: true });
      const step = processSseChunk(buffer, done, response.status, options);
      buffer = step.remainder;
      if (step.doneResult) finalResult = step.doneResult;
      if (done) break;
    }
  } finally {
    reader.releaseLock();
  }
  if (!finalResult) throw new DaemonApiError(502, 'INCOMPLETE_STREAM', i18n.t('workspace:api.btwIncompleteStream'));
  return finalResult;
}

function isRouteMissing404(parsed: unknown): boolean {
  if (!parsed || typeof parsed !== 'object' || !('error' in parsed)) return true;
  const err = (parsed as { error?: { message?: unknown } }).error;
  return typeof err?.message !== 'string' || !err.message.toLowerCase().includes('conversation not found');
}

export async function streamConversationSideQuestion(
  conversationId: string,
  input: SideQuestionInput,
  options: BtwStreamOptions = {},
): Promise<SideQuestionResult> {
  const fetchFn = options.fetch ?? globalThis.fetch;
  const routePath = `/api/conversations/${encodeURIComponent(conversationId)}/btw/stream`;
  const url = `${normalizeBaseUrl(options.baseUrl)}${routePath}`;
  const response = await fetchFn(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' },
    body: JSON.stringify(buildBtwPayload(input)),
    ...(options.signal ? { signal: options.signal } : {}),
  });
  if (response.status === 404) {
    const parsed = await parseJsonSafe(response);
    if (isRouteMissing404(parsed)) return askConversationSideQuestion(conversationId, input, options);
    return unwrapSideQuestionEnvelope(response, parsed, routePath);
  }
  const contentType = response.headers.get('content-type') ?? '';
  if (!response.ok || !contentType.includes('text/event-stream')) {
    return unwrapSideQuestionEnvelope(response, await parseJsonSafe(response), routePath);
  }
  return consumeSideQuestionSseStream(response, options);
}
