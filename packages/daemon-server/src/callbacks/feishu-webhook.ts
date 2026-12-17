/**
 * Purpose: Dedicated one-way Feishu Custom Bot Webhook signer, interactive card formatter, and HTTP delivery client.
 * Context: Executes v2 HMAC-SHA256 signing, builds Feishu interactive cards, and validates code/StatusCode responses.
 * Exports/Usage: Export computeFeishuWebhookSign, buildFeishuWebhookBody, and sendFeishuWebhook from './feishu-webhook.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly & verbatimModuleSyntax), node:crypto, ./callback-mcp-client.ts.
 */
import { createHmac } from 'node:crypto';
import { DEFAULT_CALLBACK_MAX_CHARS } from '../contracts-callbacks.ts';
import { truncateMcpText } from '../http/mbot-mcp-projection.ts';
import { dt } from '../i18n/index.ts';
import type { FormattedCallbackPayload } from './callback-formatter.ts';
import { CallbackTransportError } from './callback-mcp-client.ts';

export type FeishuCardTemplate = 'green' | 'red' | 'orange';

export interface BuildFeishuWebhookBodyInput {
  readonly payload: FormattedCallbackPayload;
  readonly secret?: string;
  readonly publicBaseUrl?: string;
  readonly nowMs?: number;
}

export interface SendFeishuWebhookInput {
  readonly webhookUrl: string;
  readonly payload: FormattedCallbackPayload;
  readonly secret?: string;
  readonly publicBaseUrl?: string;
  readonly timeoutMs: number;
  readonly signal?: AbortSignal;
}

export function computeFeishuWebhookSign(timestampSec: string, secret: string): string {
  return createHmac('sha256', `${timestampSec}\n${secret}`).update('').digest('base64');
}

function resolveCardHeaderMeta(
  eventKind: FormattedCallbackPayload['eventKind'] | FormattedCallbackPayload['status'],
): { readonly template: FeishuCardTemplate; readonly statusLabel: string } {
  if (eventKind === 'permission_request') return { template: 'orange', statusLabel: dt('callbacks.feishu.statusPermission') };
  if (eventKind === 'failed' || eventKind === 'aborted' || eventKind === 'turn_error') {
    return { template: 'red', statusLabel: dt('callbacks.feishu.statusError') };
  }
  return { template: 'green', statusLabel: dt('callbacks.feishu.statusCompleted') };
}

function formatMetadataLine(payload: FormattedCallbackPayload): string {
  const parts: string[] = [];
  if (payload.partnerName?.trim()) parts.push(dt('callbacks.feishu.metaPartner', { name: payload.partnerName.trim() }));
  if (payload.label?.trim()) parts.push(dt('callbacks.feishu.metaLabel', { label: payload.label.trim() }));
  if (typeof payload.touchedFilesCount === 'number' && payload.touchedFilesCount > 0) {
    parts.push(dt('callbacks.feishu.metaTouchedFiles', { count: payload.touchedFilesCount }));
  }
  return parts.join(' · ');
}

function buildMarkdownBody(payload: FormattedCallbackPayload): string {
  const metaLine = formatMetadataLine(payload);
  const rawBody = payload.bodyText?.trim() || payload.summary.trim() || '(no output)';
  const budget = Math.max(100, DEFAULT_CALLBACK_MAX_CHARS - (metaLine ? metaLine.length + 2 : 0));
  const cap = rawBody.length > budget ? Math.max(100, budget - 64) : budget;
  const projected = truncateMcpText(rawBody, cap).text;
  const combined = metaLine ? `${metaLine}\n\n${projected}` : projected;
  return combined.length <= DEFAULT_CALLBACK_MAX_CHARS ? combined : combined.slice(0, DEFAULT_CALLBACK_MAX_CHARS);
}

function buildDeepLinkElement(publicBaseUrl: string | undefined, conversationId: string | null): Record<string, unknown> | null {
  const base = publicBaseUrl?.trim().replace(/\/+$/, '');
  if (!base || !conversationId) return null;
  const url = `${base}/?conv=${encodeURIComponent(conversationId)}`;
  return {
    tag: 'action',
    actions: [{ tag: 'button', text: { tag: 'plain_text', content: dt('callbacks.feishu.viewInMbot') }, type: 'primary', url }],
  };
}

export function buildFeishuWebhookBody(input: BuildFeishuWebhookBodyInput): Record<string, unknown> {
  const { payload } = input;
  const { template, statusLabel } = resolveCardHeaderMeta(payload.eventKind ?? payload.status);
  const titleBase = payload.conversationTitle?.trim() || payload.label?.trim() || dt('callbacks.feishu.defaultTitle');
  const deepLink = buildDeepLinkElement(input.publicBaseUrl, payload.conversationId);
  const card = {
    config: { wide_screen_mode: true },
    header: { template, title: { tag: 'plain_text', content: `[MBot] ${titleBase} · ${statusLabel}` } },
    elements: [{ tag: 'markdown', content: buildMarkdownBody(payload) }, ...(deepLink ? [deepLink] : [])],
  };
  const secret = input.secret?.trim();
  if (!secret) return { msg_type: 'interactive', card };
  const timestamp = String(Math.floor((input.nowMs ?? Date.now()) / 1000));
  return { timestamp, sign: computeFeishuWebhookSign(timestamp, secret), msg_type: 'interactive', card };
}

function extractFeishuErrorMessage(
  obj: { msg?: unknown; StatusMessage?: unknown },
  rawText: string,
): string {
  if (typeof obj.msg === 'string' && obj.msg.trim()) return obj.msg.trim();
  if (typeof obj.StatusMessage === 'string' && obj.StatusMessage.trim()) return obj.StatusMessage.trim();
  return rawText.slice(0, 200);
}

function parseJsonObjectOrThrow(status: number, rawText: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    throw new CallbackTransportError(`Feishu webhook HTTP ${status} returned non-JSON response.`, false);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new CallbackTransportError(`Feishu webhook HTTP ${status} returned unexpected payload.`, false);
  }
  return parsed as Record<string, unknown>;
}

export function parseFeishuWebhookResponse(status: number, rawText: string): string {
  const obj = parseJsonObjectOrThrow(status, rawText);
  if (obj.code === 0 || obj.StatusCode === 0) return rawText.trim().slice(0, 400) || `HTTP ${status}`;
  const errCode = obj.code ?? obj.StatusCode ?? 'unknown';
  const errMsg = extractFeishuErrorMessage(obj, rawText);
  throw new CallbackTransportError(`Feishu webhook error (${String(errCode)}): ${errMsg}`, false);
}

export async function sendFeishuWebhook(input: SendFeishuWebhookInput): Promise<string> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error(`Feishu webhook timed out after ${input.timeoutMs}ms`)), input.timeoutMs);
  timer.unref();
  const onAbort = () => controller.abort(input.signal?.reason);
  if (input.signal) {
    if (input.signal.aborted) controller.abort(input.signal.reason);
    else input.signal.addEventListener('abort', onAbort, { once: true });
  }
  try {
    const body = buildFeishuWebhookBody({ payload: input.payload, secret: input.secret, publicBaseUrl: input.publicBaseUrl });
    const res = await fetch(input.webhookUrl, {
      method: 'POST', signal: controller.signal, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    const text = await res.text();
    if (!res.ok) {
      const retryable = res.status >= 500 || res.status === 408 || res.status === 429;
      throw new CallbackTransportError(`Feishu webhook HTTP ${res.status}: ${text.slice(0, 200) || res.statusText}`, retryable);
    }
    return parseFeishuWebhookResponse(res.status, text);
  } catch (err) {
    if (err instanceof CallbackTransportError) throw err;
    throw new CallbackTransportError(err instanceof Error ? err.message : String(err), true);
  } finally {
    clearTimeout(timer);
    input.signal?.removeEventListener('abort', onAbort);
  }
}
