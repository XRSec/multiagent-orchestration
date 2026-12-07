/**
 * Purpose: SSE-capable HTTP MCP JSON-RPC client with automatic initialize and mcp-session-id handshake.
 * Context: Used by codemode tools-api.ts for non-relayed HTTP MCP servers and text/event-stream responses.
 * Exports/Usage: Export parseJsonOrSsePayload and postHttpMcpJsonRpc.
 * Prerequisites: Node >= 22.18.0 (global fetch, erasableSyntaxOnly TS) and ../contracts.ts.
 */
import type { RuntimeMcpBinding } from '../contracts.ts';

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

async function rawHttpMcpPost(
  binding: RuntimeMcpBinding,
  body: Record<string, unknown>,
  timeoutMs: number,
  sessionId?: string,
): Promise<{ payload: Record<string, unknown>; sessionId?: string }> {
  if (binding.effectiveSpec.type !== 'http') {
    throw new Error(`MCP server "${binding.name}" is not an HTTP server.`);
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('MCP call timeout')), timeoutMs);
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
    const text = await res.text();
    const payload = text.trim() ? parseJsonOrSsePayload(text) : {};
    if (payload.error != null) {
      throw new Error(`MCP error from "${binding.name}": ${JSON.stringify(payload.error)}`);
    }
    return { payload, sessionId: res.headers.get('mcp-session-id') ?? undefined };
  } finally {
    clearTimeout(timer);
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
): Promise<Record<string, unknown>> {
  const sessionId = await ensureHttpSessionId(binding, sessionCache, timeoutMs);
  const { payload } = await rawHttpMcpPost(
    binding,
    { jsonrpc: '2.0', id: Date.now(), method, params },
    timeoutMs,
    sessionId,
  );
  return payload;
}
