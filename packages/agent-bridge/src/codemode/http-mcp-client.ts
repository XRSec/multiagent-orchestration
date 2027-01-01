/**
 * Purpose: SSE-capable HTTP MCP JSON-RPC client with automatic initialize and mcp-session-id handshake.
 * Context: Used by codemode tools-api.ts for non-relayed HTTP MCP servers and text/event-stream responses.
 * Exports/Usage: Export parseJsonOrSsePayload and postHttpMcpJsonRpc.
 * Prerequisites: Node >= 22.18.0 (global fetch, erasableSyntaxOnly TS) and ../contracts.ts.
 */
import crypto from 'node:crypto';
import type { RuntimeMcpBinding } from '../contracts.ts';
import {
  attachProgressToken,
  createRenewableDeadline,
  extractMcpProgressNotification,
  type McpProgressCallback,
  type RenewableDeadline,
} from './mcp-progress-timeout.ts';

function asJsonObject(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

export function parseJsonOrSsePayload(rawText: string): Record<string, unknown> {
  const trimmed = rawText.trim();
  if (trimmed.startsWith('{')) {
    const obj = asJsonObject(JSON.parse(trimmed));
    if (obj) return obj;
  }
  let fallback: Record<string, unknown> | null = null;
  for (const line of rawText.split(/\r?\n/)) {
    if (!line.startsWith('data:')) continue;
    const candidate = line.slice(5).trim();
    if (!candidate || candidate === '[DONE]') continue;
    const obj = asJsonObject(JSON.parse(candidate));
    if (!obj) continue;
    if ('result' in obj || 'error' in obj) return obj;
    fallback ??= obj;
  }
  if (fallback) return fallback;
  throw new Error('MCP response did not contain a valid JSON-RPC object.');
}

function processSseLine(
  line: string,
  deadline: RenewableDeadline,
  onProgress?: McpProgressCallback,
): { result?: Record<string, unknown>; fallback?: Record<string, unknown> } {
  if (!line.startsWith('data:')) return {};
  const candidate = line.slice(5).trim();
  if (!candidate || candidate === '[DONE]') return {};
  const obj = asJsonObject(JSON.parse(candidate));
  if (!obj) return {};
  const progress = extractMcpProgressNotification(obj);
  if (progress) {
    deadline.renew();
    onProgress?.(progress);
    return {};
  }
  if ('result' in obj || 'error' in obj) return { result: obj };
  return { fallback: obj };
}

async function readSsePayloadWithProgress(
  body: ReadableStream<Uint8Array>,
  deadline: RenewableDeadline,
  onProgress?: McpProgressCallback,
): Promise<Record<string, unknown>> {
  const reader = body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  let resultPayload: Record<string, unknown> | undefined;
  let fallbackPayload: Record<string, unknown> | undefined;

  const consumeLines = (final: boolean): void => {
    const lines = buffer.split(/\r?\n/);
    buffer = final ? '' : (lines.pop() ?? '');
    for (const line of lines) {
      const parsed = processSseLine(line, deadline, onProgress);
      if (parsed.result) resultPayload ??= parsed.result;
      if (parsed.fallback) fallbackPayload ??= parsed.fallback;
    }
  };

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        buffer += decoder.decode();
        consumeLines(true);
        break;
      }
      buffer += decoder.decode(value, { stream: true });
      consumeLines(false);
    }
  } finally {
    reader.releaseLock();
  }
  if (resultPayload) return resultPayload;
  if (fallbackPayload) return fallbackPayload;
  throw new Error('MCP response did not contain a valid JSON-RPC object.');
}

async function rawHttpMcpPost(
  binding: RuntimeMcpBinding,
  body: Record<string, unknown>,
  timeoutMs: number,
  sessionId?: string,
  onProgress?: McpProgressCallback,
): Promise<{ payload: Record<string, unknown>; sessionId?: string }> {
  if (binding.effectiveSpec.type !== 'http') {
    throw new Error(`MCP server "${binding.name}" is not an HTTP server.`);
  }
  const controller = new AbortController();
  const deadline = createRenewableDeadline({
    timeoutMs,
    onTimeout: () => controller.abort(new Error('MCP call timeout')),
  });
  try {
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...(binding.effectiveSpec.headers ?? {}),
    };
    if (sessionId) headers['mcp-session-id'] = sessionId;
    const res = await fetch(binding.effectiveSpec.url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    if (!res.ok) {
      throw new Error(`MCP server "${binding.name}" returned HTTP ${res.status}.`);
    }
    const contentType = res.headers.get('content-type')?.toLowerCase() ?? '';
    let resolvedPayload: Record<string, unknown>;
    if (contentType.includes('text/event-stream') && res.body) {
      resolvedPayload = await readSsePayloadWithProgress(res.body, deadline, onProgress);
    } else {
      const text = await res.text();
      resolvedPayload = text.trim() ? parseJsonOrSsePayload(text) : {};
    }
    if (resolvedPayload.error != null) {
      throw new Error(`MCP error from "${binding.name}": ${JSON.stringify(resolvedPayload.error)}`);
    }
    return { payload: resolvedPayload, sessionId: res.headers.get('mcp-session-id') ?? undefined };
  } finally {
    deadline.clear();
  }
}

async function ensureHttpSessionId(
  binding: RuntimeMcpBinding,
  sessionCache: Map<string, Promise<string | undefined>>,
  timeoutMs: number,
): Promise<string | undefined> {
  if (binding.warmedUp || binding.effectiveSpec.type !== 'http') return undefined;
  let pending = sessionCache.get(binding.name);
  if (!pending) {
    pending = (async () => {
      const init = await rawHttpMcpPost(
        binding,
        {
          jsonrpc: '2.0',
          id: Date.now(),
          method: 'initialize',
          params: {
            protocolVersion: '2025-11-25',
            capabilities: { roots: { listChanged: true } },
            clientInfo: { name: 'mbot-codemode', version: '1.0.0' },
          },
        },
        timeoutMs,
      );
      await rawHttpMcpPost(
        binding,
        { jsonrpc: '2.0', method: 'notifications/initialized' },
        timeoutMs,
        init.sessionId,
      );
      return init.sessionId;
    })();
    sessionCache.set(binding.name, pending);
  }
  return pending;
}

export async function postHttpMcpJsonRpc(
  binding: RuntimeMcpBinding,
  method: string,
  params: Record<string, unknown>,
  timeoutMs: number,
  sessionCache: Map<string, Promise<string | undefined>>,
  options?: { onProgress?: McpProgressCallback },
): Promise<Record<string, unknown>> {
  const sessionId = await ensureHttpSessionId(binding, sessionCache, timeoutMs);
  const effectiveParams =
    method === 'tools/call'
      ? attachProgressToken(params, `mbot-http-${crypto.randomUUID()}`).params
      : params;
  const { payload } = await rawHttpMcpPost(
    binding,
    { jsonrpc: '2.0', id: Date.now(), method, params: effectiveParams },
    timeoutMs,
    sessionId,
    options?.onProgress,
  );
  return payload;
}
