/**
 * Purpose: Callback delivery engine for Castor MCP, Webhook HTTP POST, and isolated callback-only MCP channels.
 * Context: Executes bounded exponential retries with .unref() timers, recursive template substitution, and Castor probing.
 * Exports/Usage: Export CallbackDispatcher, ResolvedCallbackTarget, and substituteTemplateArgs from './callback-dispatcher.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly & verbatimModuleSyntax), ./callback-mcp-client.ts, ./callback-formatter.ts.
 */
import type {
  CastorChatSummary,
  CastorProbeResult,
  McpCallbackChannelConfig,
} from '../contracts-callbacks.ts';
import type { FormattedCallbackPayload } from './callback-formatter.ts';
import {
  CallbackTransportError,
  extractMcpRawText,
  extractMcpTextPreview,
  invokeHttpMcp,
  invokeStdioMcp,
} from './callback-mcp-client.ts';
import { sendFeishuWebhook } from './feishu-webhook.ts';

export const DEFAULT_CALLBACK_RETRY_DELAYS_MS = [2000, 10_000, 30_000] as const;
const DEFAULT_HTTP_TIMEOUT_MS = 15_000;
const DEFAULT_PROBE_TIMEOUT_MS = 5_000;

export type ResolvedCallbackTarget =
  | {
      readonly kind: 'castor';
      readonly channelId: 'castor';
      readonly mcpUrl: string;
      readonly chatId?: string;
      readonly accountIndex?: number;
    }
  | {
      readonly kind: 'webhook';
      readonly channelId: string;
      readonly url: string;
      readonly headers?: Readonly<Record<string, string>>;
    }
  | {
      readonly kind: 'feishu_webhook';
      readonly channelId: string;
      readonly webhookUrl: string;
      readonly secret?: string;
      readonly publicBaseUrl?: string;
    }
  | {
      readonly kind: 'mcp';
      readonly channelId: string;
      readonly config: McpCallbackChannelConfig;
    };

export interface DeliveryAttemptOutcome {
  readonly ok: boolean;
  readonly attempts: number;
  readonly responsePreview: string | null;
  readonly errorMessage: string | null;
}

export interface CallbackDispatcherOptions {
  readonly retryDelaysMs?: readonly number[];
  readonly timeoutMs?: number;
  readonly getPublicBaseUrl?: () => string | undefined;
}

export function buildTargetSummary(target: ResolvedCallbackTarget): string {
  if (target.kind === 'castor') {
    const chatPart = target.chatId ? ` (chat:${target.chatId})` : '';
    return `castor ${target.mcpUrl}${chatPart}`;
  }
  if (target.kind === 'webhook') return `webhook ${target.url}`;
  if (target.kind === 'feishu_webhook') return `feishu_webhook ${target.webhookUrl}`;
  const loc = target.config.transport === 'http' ? target.config.url : target.config.command;
  return `mcp:${target.config.transport} ${loc ?? ''} -> ${target.config.toolName}`;
}

export function substituteTemplateArgs(
  value: unknown,
  vars: Readonly<Record<string, string>>,
): unknown {
  if (typeof value === 'string') {
    return value.replace(/\{\{(summary|status|conversationId|runId|label|callbackId)\}\}/g, (_, key: string) => vars[key] ?? '');
  }
  if (Array.isArray(value)) return value.map((item) => substituteTemplateArgs(item, vars));
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) out[k] = substituteTemplateArgs(v, vars);
    return out;
  }
  return value;
}

function buildTemplateVars(payload: FormattedCallbackPayload): Record<string, string> {
  return {
    summary: payload.summary,
    status: payload.status,
    conversationId: payload.conversationId ?? '',
    runId: payload.runId ?? '',
    label: payload.label ?? '',
    callbackId: payload.callbackId,
  };
}

function buildMcpToolArgs(config: McpCallbackChannelConfig, payload: FormattedCallbackPayload): Record<string, unknown> {
  if (config.argsTemplate && Object.keys(config.argsTemplate).length > 0) {
    return substituteTemplateArgs(config.argsTemplate, buildTemplateVars(payload)) as Record<string, unknown>;
  }
  return {
    source: payload.source,
    callbackId: payload.callbackId,
    label: payload.label,
    status: payload.status,
    summary: payload.summary,
    conversationId: payload.conversationId,
    runId: payload.runId,
    hop: payload.hop,
  };
}

function toChatSummary(item: unknown): CastorChatSummary | null {
  if (!item || typeof item !== 'object') return null;
  const rec = item as Record<string, unknown>;
  const rawId = typeof rec.chatId === 'string' ? rec.chatId : typeof rec.chat_id === 'string' ? rec.chat_id : '';
  const chatId = rawId.trim();
  if (!chatId || chatId.startsWith('pending:')) return null;
  const title = typeof rec.title === 'string' && rec.title.trim() ? rec.title.trim() : undefined;
  const isOpenTab = rec.isOpenTab === true ? true : undefined;
  return { chatId, ...(title ? { title } : {}), ...(isOpenTab ? { isOpenTab } : {}) };
}

function extractCastorChats(result: Record<string, unknown>): { chatsCount?: number; recentChats?: CastorChatSummary[] } {
  const rawText = extractMcpRawText(result);
  if (!rawText) return {};
  try {
    const parsed = JSON.parse(rawText) as unknown;
    const rawList = Array.isArray(parsed)
      ? parsed
      : parsed && typeof parsed === 'object' && Array.isArray((parsed as { chats?: unknown }).chats)
        ? (parsed as { chats: unknown[] }).chats
        : null;
    if (!rawList) return {};
    const recentChats = rawList.map(toChatSummary).filter((c): c is CastorChatSummary => c !== null).slice(0, 8);
    return { chatsCount: rawList.length, ...(recentChats.length > 0 ? { recentChats } : {}) };
  } catch {
    return {};
  }
}

export class CallbackDispatcher {
  readonly #retryDelaysMs: readonly number[];
  readonly #timeoutMs: number;
  readonly #getPublicBaseUrl?: () => string | undefined;
  readonly #timers = new Set<ReturnType<typeof setTimeout>>();
  readonly #abortController = new AbortController();
  #closed = false;

  constructor(options?: CallbackDispatcherOptions) {
    this.#retryDelaysMs = options?.retryDelaysMs ?? DEFAULT_CALLBACK_RETRY_DELAYS_MS;
    this.#timeoutMs = options?.timeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS;
    this.#getPublicBaseUrl = options?.getPublicBaseUrl;
  }

  close(): void {
    this.#closed = true;
    this.#abortController.abort(new Error('CallbackDispatcher closed'));
    for (const timer of this.#timers) clearTimeout(timer);
    this.#timers.clear();
  }

  async deliverOnce(target: ResolvedCallbackTarget, payload: FormattedCallbackPayload): Promise<DeliveryAttemptOutcome> {
    try {
      const preview = await this.#sendSingleAttempt(target, payload);
      return { ok: true, attempts: 1, responsePreview: preview, errorMessage: null };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { ok: false, attempts: 1, responsePreview: null, errorMessage: msg };
    }
  }

  #shouldStopRetrying(err: unknown, attempt: number, maxAttempts: number): boolean {
    const retryable = err instanceof CallbackTransportError ? err.retryable : true;
    return !retryable || attempt >= maxAttempts || this.#closed;
  }

  async deliverWithRetry(
    target: ResolvedCallbackTarget,
    payload: FormattedCallbackPayload,
    onRetry?: (attempt: number, errMsg: string) => void,
  ): Promise<DeliveryAttemptOutcome> {
    const maxAttempts = 1 + this.#retryDelaysMs.length;
    let attempt = 0;
    while (!this.#closed && attempt < maxAttempts) {
      attempt += 1;
      try {
        const preview = await this.#sendSingleAttempt(target, payload);
        return { ok: true, attempts: attempt, responsePreview: preview, errorMessage: null };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (this.#shouldStopRetrying(err, attempt, maxAttempts)) {
          return { ok: false, attempts: attempt, responsePreview: null, errorMessage: msg };
        }
        onRetry?.(attempt, msg);
        const waited = await this.#sleep(this.#retryDelaysMs[attempt - 1] ?? 2000);
        if (!waited) return { ok: false, attempts: attempt, responsePreview: null, errorMessage: 'Dispatcher closed during retry' };
      }
    }
    return { ok: false, attempts: attempt, responsePreview: null, errorMessage: 'Dispatcher closed' };
  }

  async probeCastor(mcpUrl: string): Promise<CastorProbeResult> {
    const startedAt = Date.now();
    try {
      const listResult = await invokeHttpMcp({
        url: mcpUrl,
        method: 'tools/list',
        params: {},
        timeoutMs: DEFAULT_PROBE_TIMEOUT_MS,
        signal: this.#abortController.signal,
      });
      const rawTools = Array.isArray(listResult.tools) ? listResult.tools : [];
      const tools = rawTools
        .map((t) => (t && typeof t === 'object' && typeof (t as { name?: unknown }).name === 'string' ? (t as { name: string }).name : ''))
        .filter(Boolean);
      const chatProbe = tools.includes('castor_find_chats') ? await this.#probeCastorChats(mcpUrl) : {};
      return { reachable: true, mcpUrl, tools, ...chatProbe, latencyMs: Date.now() - startedAt };
    } catch (err) {
      return {
        reachable: false,
        mcpUrl,
        latencyMs: Date.now() - startedAt,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async #probeCastorChats(mcpUrl: string): Promise<{ extensionConnected?: boolean; chatsCount?: number; recentChats?: CastorChatSummary[] }> {
    try {
      const res = await invokeHttpMcp({
        url: mcpUrl,
        method: 'tools/call',
        params: { name: 'castor_find_chats', arguments: { limit: 10 } },
        timeoutMs: 4_000,
        signal: this.#abortController.signal,
      });
      return { extensionConnected: true, ...extractCastorChats(res) };
    } catch {
      return { extensionConnected: false };
    }
  }

  async #sendSingleAttempt(target: ResolvedCallbackTarget, payload: FormattedCallbackPayload): Promise<string | null> {
    if (target.kind === 'castor') return this.#sendCastor(target, payload);
    if (target.kind === 'webhook') return this.#sendWebhook(target, payload);
    if (target.kind === 'feishu_webhook') {
      return sendFeishuWebhook({
        webhookUrl: target.webhookUrl,
        payload,
        secret: target.secret,
        publicBaseUrl: target.publicBaseUrl ?? this.#getPublicBaseUrl?.(),
        timeoutMs: this.#timeoutMs,
        signal: this.#abortController.signal,
      });
    }
    return this.#sendCustomMcp(target.config, payload);
  }

  async #sendCastor(
    target: Extract<ResolvedCallbackTarget, { kind: 'castor' }>,
    payload: FormattedCallbackPayload,
  ): Promise<string | null> {
    const args: Record<string, unknown> = {
      prompt: payload.summary,
      ...(target.chatId ? { chat_id: target.chatId } : {}),
      ...(target.accountIndex !== undefined ? { account_index: target.accountIndex } : {}),
      wait_for_completion: false,
    };
    const result = await invokeHttpMcp({
      url: target.mcpUrl,
      method: 'tools/call',
      params: { name: 'castor_chat', arguments: args },
      timeoutMs: this.#timeoutMs,
      signal: this.#abortController.signal,
    });
    return extractMcpTextPreview(result);
  }

  async #sendWebhook(
    target: Extract<ResolvedCallbackTarget, { kind: 'webhook' }>,
    payload: FormattedCallbackPayload,
  ): Promise<string | null> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error(`Webhook timed out after ${this.#timeoutMs}ms`)), this.#timeoutMs);
    timer.unref();
    const onClose = () => controller.abort(this.#abortController.signal.reason);
    this.#abortController.signal.addEventListener('abort', onClose, { once: true });
    try {
      const res = await fetch(target.url, {
        method: 'POST',
        signal: controller.signal,
        headers: { 'Content-Type': 'application/json', ...(target.headers ?? {}) },
        body: JSON.stringify(payload),
      });
      const text = await res.text();
      if (!res.ok) {
        const retryable = res.status >= 500 || res.status === 408 || res.status === 429;
        throw new CallbackTransportError(`Webhook HTTP ${res.status}: ${text.slice(0, 200) || res.statusText}`, retryable);
      }
      return text.trim().slice(0, 400) || `HTTP ${res.status}`;
    } catch (err) {
      if (err instanceof CallbackTransportError) throw err;
      throw new CallbackTransportError(err instanceof Error ? err.message : String(err), true);
    } finally {
      clearTimeout(timer);
      this.#abortController.signal.removeEventListener('abort', onClose);
    }
  }

  async #sendCustomMcp(config: McpCallbackChannelConfig, payload: FormattedCallbackPayload): Promise<string | null> {
    const args = buildMcpToolArgs(config, payload);
    if (config.transport === 'http') {
      const result = await invokeHttpMcp({
        url: config.url!,
        headers: config.headers,
        method: 'tools/call',
        params: { name: config.toolName, arguments: args },
        timeoutMs: this.#timeoutMs,
        signal: this.#abortController.signal,
      });
      return extractMcpTextPreview(result);
    }
    const result = await invokeStdioMcp({
      command: config.command!,
      args: config.args,
      method: 'tools/call',
      params: { name: config.toolName, arguments: args },
      timeoutMs: this.#timeoutMs,
    });
    return extractMcpTextPreview(result);
  }

  #sleep(ms: number): Promise<boolean> {
    if (this.#closed) return Promise.resolve(false);
    return new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => {
        this.#timers.delete(timer);
        resolve(!this.#closed);
      }, Math.max(0, ms));
      timer.unref();
      this.#timers.add(timer);
    });
  }
}
