/**
 * Purpose: Lightweight isolated MCP StreamableHTTP and Stdio JSON-RPC client for task callbacks and Castor probe.
 * Context: Used exclusively by callback-dispatcher.ts without polluting partner mcp.json or CapabilityRegistry.
 * Exports/Usage: Export CallbackTransportError, isTransientMcpToolError, invokeHttpMcp, invokeStdioMcp, and parseMcpResponseBody.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly & verbatimModuleSyntax), node:child_process.
 */
import { spawn } from 'node:child_process';

export class CallbackTransportError extends Error {
  readonly retryable: boolean;

  constructor(message: string, retryable = true) {
    super(message);
    this.name = 'CallbackTransportError';
    this.retryable = retryable;
  }
}

export interface JsonRpcResponse {
  readonly id?: unknown;
  readonly result?: Record<string, unknown>;
  readonly error?: { readonly code?: number; readonly message?: string };
}

export interface HttpMcpCallInput {
  readonly url: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly method: 'tools/call' | 'tools/list';
  readonly params: Record<string, unknown>;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

export interface StdioMcpCallInput {
  readonly command: string;
  readonly args?: readonly string[];
  readonly method: 'tools/call';
  readonly params: Record<string, unknown>;
  readonly timeoutMs?: number;
}

export function extractMcpRawText(result: Record<string, unknown> | undefined): string | null {
  if (!result) return null;
  const content = result.content;
  if (!Array.isArray(content)) return JSON.stringify(result);
  const parts = content
    .map((item) => (item && typeof item === 'object' && typeof (item as { text?: unknown }).text === 'string'
      ? (item as { text: string }).text
      : ''))
    .filter(Boolean);
  return parts.length > 0 ? parts.join('\n') : JSON.stringify(result);
}

export function extractMcpTextPreview(result: Record<string, unknown> | undefined): string | null {
  const raw = extractMcpRawText(result);
  return raw !== null ? raw.slice(0, 400) : null;
}

function parseSseJsonRpcPayloads(rawText: string, expectedId?: number): JsonRpcResponse | null {
  const blocks = rawText.replace(/\r\n/g, '\n').split('\n\n');
  let lastParsed: JsonRpcResponse | null = null;
  for (const block of blocks) {
    const dataLines = block
      .split('\n')
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).trimStart());
    if (dataLines.length === 0) continue;
    const joined = dataLines.join('\n').trim();
    if (!joined || joined === '[DONE]') continue;
    try {
      const parsed = JSON.parse(joined) as JsonRpcResponse;
      lastParsed = parsed;
      if (expectedId !== undefined && parsed.id === expectedId) return parsed;
    } catch {
      // Ignore non-JSON SSE keepalive comments or malformed chunks.
    }
  }
  return lastParsed;
}

export function parseMcpResponseBody(rawText: string, contentType: string | null, expectedId?: number): JsonRpcResponse {
  const trimmed = rawText.trim();
  if (!trimmed) return {};
  const isSse = (contentType ?? '').toLowerCase().includes('text/event-stream')
    || trimmed.startsWith('event:')
    || trimmed.startsWith('data:');
  if (isSse) {
    const parsed = parseSseJsonRpcPayloads(trimmed, expectedId);
    if (!parsed) throw new CallbackTransportError('MCP SSE response did not contain valid JSON-RPC payload.', false);
    return parsed;
  }
  try {
    return JSON.parse(trimmed) as JsonRpcResponse;
  } catch (err) {
    throw new CallbackTransportError(`Invalid JSON-RPC response: ${err instanceof Error ? err.message : String(err)}`, false);
  }
}

function linkAbortSignals(timeoutMs: number, externalSignal?: AbortSignal): { signal: AbortSignal; cleanup: () => void } {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error(`Request timed out after ${timeoutMs}ms`)), timeoutMs);
  timer.unref();
  const onExternalAbort = () => controller.abort(externalSignal?.reason);
  if (externalSignal) {
    if (externalSignal.aborted) controller.abort(externalSignal.reason);
    else externalSignal.addEventListener('abort', onExternalAbort, { once: true });
  }
  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer);
      externalSignal?.removeEventListener('abort', onExternalAbort);
    },
  };
}

function buildJsonRpcHeaders(
  headers?: Readonly<Record<string, string>>,
  sessionId?: string,
): Record<string, string> {
  return {
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
    ...(headers ?? {}),
    ...(sessionId ? { 'mcp-session-id': sessionId } : {}),
  };
}

function isRetryableHttpStatus(status: number): boolean {
  return status >= 500 || status === 408 || status === 429;
}

async function postJsonRpcHttp(input: {
  url: string;
  headers?: Readonly<Record<string, string>>;
  sessionId?: string;
  body: Record<string, unknown>;
  expectResponse: boolean;
  timeoutMs: number;
  signal?: AbortSignal;
}): Promise<{ response: JsonRpcResponse; sessionId?: string }> {
  const linked = linkAbortSignals(input.timeoutMs, input.signal);
  try {
    const res = await fetch(input.url, {
      method: 'POST',
      signal: linked.signal,
      headers: buildJsonRpcHeaders(input.headers, input.sessionId),
      body: JSON.stringify(input.body),
    });
    const nextSessionId = res.headers.get('mcp-session-id') ?? input.sessionId;
    const text = await res.text();
    if (!res.ok) {
      throw new CallbackTransportError(`MCP HTTP ${res.status}: ${text.slice(0, 200) || res.statusText}`, isRetryableHttpStatus(res.status));
    }
    if (!input.expectResponse || !text.trim()) return { response: {}, sessionId: nextSessionId };
    const expectedId = typeof input.body.id === 'number' ? input.body.id : undefined;
    return { response: parseMcpResponseBody(text, res.headers.get('content-type'), expectedId), sessionId: nextSessionId };
  } catch (err) {
    if (err instanceof CallbackTransportError) throw err;
    throw new CallbackTransportError(err instanceof Error ? err.message : String(err), true);
  } finally {
    linked.cleanup();
  }
}

const TRANSIENT_MCP_TOOL_ERROR_PATTERN =
  /extension is not connected|timed out|timeout|econnrefused|econnreset|fetch failed|disconnected|temporarily unavailable|\b(?:502|503|504)\b/i;

export function isTransientMcpToolError(preview: string): boolean {
  return TRANSIENT_MCP_TOOL_ERROR_PATTERN.test(preview);
}

function assertRpcResult(rpc: JsonRpcResponse, context: string): Record<string, unknown> {
  if (rpc.error) {
    throw new CallbackTransportError(`${context} JSON-RPC error: ${rpc.error.message ?? JSON.stringify(rpc.error)}`, false);
  }
  const result = rpc.result ?? {};
  if (result.isError === true) {
    const preview = extractMcpTextPreview(result) ?? 'MCP tool returned isError=true.';
    throw new CallbackTransportError(`${context} tool error: ${preview}`, isTransientMcpToolError(preview));
  }
  return result;
}

export async function invokeHttpMcp(input: HttpMcpCallInput): Promise<Record<string, unknown>> {
  const timeoutMs = input.timeoutMs ?? 15_000;
  const initRes = await postJsonRpcHttp({
    url: input.url,
    headers: input.headers,
    expectResponse: true,
    timeoutMs,
    signal: input.signal,
    body: {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 'mbot-daemon-callback', version: '1.0.0' },
      },
    },
  });
  assertRpcResult(initRes.response, 'initialize');
  await postJsonRpcHttp({
    url: input.url,
    headers: input.headers,
    sessionId: initRes.sessionId,
    expectResponse: false,
    timeoutMs,
    signal: input.signal,
    body: { jsonrpc: '2.0', method: 'notifications/initialized', params: {} },
  }).catch(() => undefined);
  const callRes = await postJsonRpcHttp({
    url: input.url,
    headers: input.headers,
    sessionId: initRes.sessionId,
    expectResponse: true,
    timeoutMs,
    signal: input.signal,
    body: { jsonrpc: '2.0', id: 2, method: input.method, params: input.params },
  });
  return assertRpcResult(callRes.response, input.method);
}

function terminateChildProcess(child: ReturnType<typeof spawn>): void {
  if (child.killed || child.exitCode !== null) return;
  try {
    child.kill('SIGTERM');
    const killTimer = setTimeout(() => {
      if (child.exitCode === null) {
        try { child.kill('SIGKILL'); } catch { /* ignore */ }
      }
    }, 250);
    killTimer.unref();
  } catch {
    // Ignore cleanup errors on exited child.
  }
}

interface StdioPendingMap {
  readonly pending: Map<number, { resolve: (r: JsonRpcResponse) => void; reject: (e: Error) => void }>;
}

function attachStdioLineParser(
  child: ReturnType<typeof spawn>,
  state: StdioPendingMap,
  onStderr: (chunk: string) => void,
): void {
  let stdoutBuf = '';
  child.stderr?.on('data', (chunk) => onStderr(String(chunk)));
  child.stdout?.on('data', (chunk) => {
    stdoutBuf += String(chunk);
    const lines = stdoutBuf.split('\n');
    stdoutBuf = lines.pop() ?? '';
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const msg = JSON.parse(trimmed) as JsonRpcResponse;
        if (typeof msg.id === 'number' && state.pending.has(msg.id)) {
          const entry = state.pending.get(msg.id)!;
          state.pending.delete(msg.id);
          entry.resolve(msg);
        }
      } catch {
        // Ignore non-JSON stdout diagnostics.
      }
    }
  });
}

async function runStdioRpcSequence(
  child: ReturnType<typeof spawn>,
  state: StdioPendingMap,
  input: StdioMcpCallInput,
): Promise<Record<string, unknown>> {
  const waitResponse = (id: number) =>
    new Promise<JsonRpcResponse>((res, rej) => { state.pending.set(id, { resolve: res, reject: rej }); });
  const sendLine = (obj: Record<string, unknown>) => {
    child.stdin?.write(`${JSON.stringify(obj)}\n`);
  };
  const p1 = waitResponse(1);
  sendLine({
    jsonrpc: '2.0', id: 1, method: 'initialize',
    params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'mbot-daemon-callback', version: '1.0.0' } },
  });
  assertRpcResult(await p1, 'initialize');
  sendLine({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} });
  const p2 = waitResponse(2);
  sendLine({ jsonrpc: '2.0', id: 2, method: input.method, params: input.params });
  return assertRpcResult(await p2, input.method);
}

export async function invokeStdioMcp(input: StdioMcpCallInput): Promise<Record<string, unknown>> {
  const timeoutMs = input.timeoutMs ?? 15_000;
  const child = spawn(input.command, [...(input.args ?? [])], { stdio: ['pipe', 'pipe', 'pipe'] });
  return new Promise<Record<string, unknown>>((resolve, reject) => {
    const state: StdioPendingMap = { pending: new Map() };
    let stderrBuf = '';
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      terminateChildProcess(child);
      fn();
    };
    const timer = setTimeout(() => finish(() => reject(new CallbackTransportError(`Stdio MCP timed out after ${timeoutMs}ms`, true))), timeoutMs);
    timer.unref();
    attachStdioLineParser(child, state, (chunk) => { if (stderrBuf.length < 1000) stderrBuf += chunk; });
    child.on('error', (err) => finish(() => reject(new CallbackTransportError(err.message, true))));
    child.on('exit', (code) => {
      if (!settled) finish(() => reject(new CallbackTransportError(stderrBuf.trim() || `Stdio MCP exited early (${code ?? 'null'})`, true)));
    });
    void runStdioRpcSequence(child, state, input)
      .then((result) => finish(() => resolve(result)))
      .catch((err) => finish(() => reject(err instanceof Error ? err : new Error(String(err)))));
  });
}
