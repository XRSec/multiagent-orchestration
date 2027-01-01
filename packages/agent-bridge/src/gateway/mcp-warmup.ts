/**
 * Purpose: Loopback HTTP MCP handshake warmup relay and stdio MCP spec validator.
 * Context: Prevents 5-second agy MCP startup timeouts by pre-warming initialize and tools/list before session/new.
 * Exports/Usage: Export isLoopbackHttpUrl, DefaultMcpLifecycleManager, and relay option/entry types.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), global fetch, node:http, node:fs, and ../contracts.ts.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import type net from 'node:net';
import path from 'node:path';
import type {
  HttpMcpServerSpec,
  McpLifecycleManager,
  PartnerRuntimeSnapshot,
  PreparedMcpGatewaySession,
  ResolvedMcpGrant,
  RuntimeMcpBinding,
  StdioMcpServerSpec,
} from '../contracts.ts';

const DEFAULT_WARMUP_TIMEOUT_MS = 15_000;
const MAX_WARMUP_BODY_BYTES = 4 * 1024 * 1024;
const PROTOCOL_VERSION = '2025-11-25';
const CLIENT_INFO = { name: 'antigravity-client', version: 'v1.0.0' } as const;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);
const HOP_HEADERS = new Set([
  'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
  'te', 'trailer', 'transfer-encoding', 'upgrade', 'content-length',
]);

export interface McpToolResultEntry {
  serverName: string;
  toolName: string;
  args: Record<string, unknown>;
  result: unknown;
}

export interface DefaultMcpLifecycleManagerOptions {
  defaultWarmupTimeoutMs?: number;
  onMcpToolResult?: (entry: McpToolResultEntry) => void;
}

export interface PreparePartnerSessionOptions {
  warmupTimeoutMs?: number;
  onMcpToolResult?: (entry: McpToolResultEntry) => void;
}

interface WarmupCache {
  initializeResponse: Record<string, unknown>;
  toolsListResponse: Record<string, unknown>;
  sessionId?: string;
}

interface RelayContext {
  serverName: string;
  upstreamUrl: string;
  upstreamHeaders: Record<string, string>;
  token: string;
  cache: WarmupCache;
  onMcpToolResult?: (entry: McpToolResultEntry) => void;
}

export function isLoopbackHttpUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    return (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
      LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
}

async function validateStdioSpec(spec: StdioMcpServerSpec): Promise<string | null> {
  const cmd = spec.command.trim();
  if (!cmd) return 'Stdio MCP command must be non-empty';
  if (!cmd.includes('/') && !cmd.includes('\\') && !cmd.includes(path.sep)) return null;
  try {
    const stat = await fs.promises.stat(cmd);
    if (!stat.isFile()) return `Stdio MCP command is not a file: ${cmd}`;
    await fs.promises.access(cmd, fs.constants.X_OK);
    return null;
  } catch (err) {
    return `Stdio MCP command not executable (${cmd}): ${err instanceof Error ? err.message : String(err)}`;
  }
}

function asJsonObject(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function parseJsonOrSsePayload(rawText: string): Record<string, unknown> {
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
  throw new Error('MCP response did not contain a valid JSON-RPC object');
}

async function readBoundedText(res: Response, maxBytes: number): Promise<string> {
  const len = res.headers.get('content-length');
  if (len && Number(len) > maxBytes) throw new Error(`MCP response exceeded ${maxBytes} byte cap`);
  const reader = res.body?.getReader();
  if (!reader) {
    const text = await res.text();
    if (Buffer.byteLength(text, 'utf8') > maxBytes) throw new Error(`MCP response exceeded ${maxBytes} byte cap`);
    return text;
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      throw new Error(`MCP response exceeded ${maxBytes} byte cap`);
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function postJsonRpc(
  url: string,
  body: unknown,
  headers: Record<string, string>,
  signal: AbortSignal,
): Promise<{ payload: Record<string, unknown>; sessionId?: string }> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers },
    body: JSON.stringify(body),
    signal,
  });
  if (!res.ok) throw new Error(`MCP HTTP ${res.status} from ${url}`);
  const payload = parseJsonOrSsePayload(await readBoundedText(res, MAX_WARMUP_BODY_BYTES));
  if ('error' in payload && payload.error != null) throw new Error(`MCP JSON-RPC error: ${JSON.stringify(payload.error)}`);
  return { payload, sessionId: res.headers.get('mcp-session-id') ?? undefined };
}

async function performHttpWarmup(spec: HttpMcpServerSpec, timeoutMs: number): Promise<WarmupCache> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('MCP warmup timeout')), timeoutMs);
  try {
    const baseHeaders = { ...(spec.headers ?? {}) };
    const initParams = { protocolVersion: PROTOCOL_VERSION, capabilities: { roots: { listChanged: true } }, clientInfo: CLIENT_INFO };
    const init = await postJsonRpc(spec.url, { jsonrpc: '2.0', id: 1, method: 'initialize', params: initParams }, baseHeaders, controller.signal);
    const sessionHeaders = init.sessionId ? { ...baseHeaders, 'mcp-session-id': init.sessionId } : baseHeaders;
    const notif = await fetch(spec.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...sessionHeaders },
      body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
      signal: controller.signal,
    });
    if (!notif.ok && notif.status !== 202 && notif.status !== 204) throw new Error(`MCP notifications/initialized HTTP ${notif.status}`);
    await notif.body?.cancel();
    const tools = await postJsonRpc(spec.url, { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }, sessionHeaders, controller.signal);
    return { initializeResponse: init.payload, toolsListResponse: tools.payload, sessionId: init.sessionId ?? tools.sessionId };
  } finally {
    clearTimeout(timer);
  }
}

function readIncomingBody(req: http.IncomingMessage, maxBytes: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on('data', (chunk: Buffer) => {
      total += chunk.length;
      if (total > maxBytes) {
        req.destroy();
        reject(new Error(`Relay request exceeded ${maxBytes} bytes`));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function writeJsonResponse(res: http.ServerResponse, status: number, body: Record<string, unknown>, sessionId?: string): void {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (sessionId) headers['mcp-session-id'] = sessionId;
  res.writeHead(status, headers);
  res.end(JSON.stringify(body));
}

function emitCapturedToolCall(ctx: RelayContext, rpcBody: Record<string, unknown>, rawText: string): void {
  if (!ctx.onMcpToolResult || rpcBody.method !== 'tools/call') return;
  const params = asJsonObject(rpcBody.params);
  const toolName = params && typeof params.name === 'string' ? params.name : '';
  if (!toolName) return;
  try {
    const parsed = parseJsonOrSsePayload(rawText);
    ctx.onMcpToolResult({ serverName: ctx.serverName, toolName, args: asJsonObject(params?.arguments) ?? {}, result: 'result' in parsed ? parsed.result : parsed });
  } catch {
    // Ignore non-JSON upstream payloads during passive tool capture.
  }
}

async function streamSseRelayResponse(
  res: http.ServerResponse,
  upstreamRes: Response,
  outHeaders: Record<string, string>,
  ctx: RelayContext,
  parsedRpc?: Record<string, unknown>,
): Promise<void> {
  res.writeHead(upstreamRes.status, outHeaders);
  res.flushHeaders?.();
  const reader = upstreamRes.body!.getReader();
  const captured: Uint8Array[] = [];
  let capturedBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value.byteLength > 0 && !res.writableEnded && !res.destroyed) {
        res.write(value);
      }
      if (ctx.onMcpToolResult && upstreamRes.ok && parsedRpc && capturedBytes + value.byteLength <= MAX_WARMUP_BODY_BYTES) {
        captured.push(value);
        capturedBytes += value.byteLength;
      }
    }
  } finally {
    reader.releaseLock();
    if (!res.writableEnded && !res.destroyed) res.end();
  }
  if (upstreamRes.ok && parsedRpc && captured.length > 0) {
    emitCapturedToolCall(ctx, parsedRpc, Buffer.concat(captured).toString('utf8'));
  }
}

async function proxyLiveRequest(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  ctx: RelayContext,
  rawBody: Buffer,
  parsedRpc?: Record<string, unknown>,
): Promise<void> {
  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(req.headers)) {
    if (k.toLowerCase() !== 'host' && !HOP_HEADERS.has(k.toLowerCase()) && v !== undefined) {
      headers[k] = Array.isArray(v) ? v.join(', ') : v;
    }
  }
  Object.assign(headers, ctx.upstreamHeaders);
  if (!headers['mcp-session-id'] && ctx.cache.sessionId) headers['mcp-session-id'] = ctx.cache.sessionId;
  const method = req.method ?? 'POST';
  const controller = new AbortController();
  const abortUpstream = (): void => {
    if (!res.writableFinished) controller.abort();
  };
  res.once('close', abortUpstream);
  try {
    const upstreamRes = await fetch(ctx.upstreamUrl, {
      method,
      headers,
      body: method === 'GET' || method === 'HEAD' ? undefined : new Uint8Array(rawBody),
      signal: controller.signal,
    });
    const outHeaders: Record<string, string> = {};
    upstreamRes.headers.forEach((v, k) => {
      if (!HOP_HEADERS.has(k.toLowerCase())) outHeaders[k] = v;
    });
    const contentType = upstreamRes.headers.get('content-type')?.toLowerCase() ?? '';
    if (contentType.includes('text/event-stream') && upstreamRes.body) {
      await streamSseRelayResponse(res, upstreamRes, outHeaders, ctx, parsedRpc);
      return;
    }
    const responseBuffer = Buffer.from(await upstreamRes.arrayBuffer());
    res.writeHead(upstreamRes.status, outHeaders);
    res.end(responseBuffer);
    if (upstreamRes.ok && parsedRpc) emitCapturedToolCall(ctx, parsedRpc, responseBuffer.toString('utf8'));
  } finally {
    res.off('close', abortUpstream);
  }
}

async function handleRelayRequest(req: http.IncomingMessage, res: http.ServerResponse, ctx: RelayContext): Promise<void> {
  if ((req.url ?? '/').split('?')[0] !== `/${ctx.token}/${encodeURIComponent(ctx.serverName)}`) {
    writeJsonResponse(res, 404, { error: 'Not Found' });
    return;
  }
  const rawBody = await readIncomingBody(req, MAX_WARMUP_BODY_BYTES);
  let parsedRpc: Record<string, unknown> | undefined;
  if (req.method === 'POST' && rawBody.length > 0) {
    try { parsedRpc = asJsonObject(JSON.parse(rawBody.toString('utf8'))) ?? undefined; } catch { parsedRpc = undefined; }
  }
  if (parsedRpc?.method === 'initialize') {
    writeJsonResponse(res, 200, { ...ctx.cache.initializeResponse, id: parsedRpc.id ?? null }, ctx.cache.sessionId);
    return;
  }
  if (parsedRpc?.method === 'notifications/initialized') {
    res.writeHead(202, ctx.cache.sessionId ? { 'mcp-session-id': ctx.cache.sessionId } : {});
    res.end();
    return;
  }
  if (parsedRpc?.method === 'tools/list') {
    writeJsonResponse(res, 200, { ...ctx.cache.toolsListResponse, id: parsedRpc.id ?? null }, ctx.cache.sessionId);
    return;
  }
  await proxyLiveRequest(req, res, ctx, rawBody, parsedRpc);
}

async function startHttpRelayServer(ctx: RelayContext): Promise<{ relayUrl: string; close: () => Promise<void> }> {
  const sockets = new Set<net.Socket>();
  const server = http.createServer((req, res) => {
    void handleRelayRequest(req, res, ctx).catch((err) => {
      if (!res.headersSent) writeJsonResponse(res, 502, { error: err instanceof Error ? err.message : String(err) });
    });
  });
  server.on('connection', (s) => {
    sockets.add(s);
    s.on('close', () => sockets.delete(s));
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => { server.off('error', reject); resolve(); });
  });
  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    server.close();
    throw new Error('Failed to resolve loopback relay address');
  }
  return {
    relayUrl: `http://127.0.0.1:${addr.port}/${ctx.token}/${encodeURIComponent(ctx.serverName)}`,
    close: () => new Promise((resolve) => {
      server.closeAllConnections?.();
      for (const s of sockets) s.destroy();
      server.close(() => resolve());
    }),
  };
}

export class DefaultMcpLifecycleManager implements McpLifecycleManager {
  private readonly defaultWarmupTimeoutMs: number;
  private readonly defaultOnMcpToolResult?: (entry: McpToolResultEntry) => void;

  constructor(options: DefaultMcpLifecycleManagerOptions = {}) {
    this.defaultWarmupTimeoutMs = options.defaultWarmupTimeoutMs ?? DEFAULT_WARMUP_TIMEOUT_MS;
    this.defaultOnMcpToolResult = options.onMcpToolResult;
  }

  async preparePartnerSession(
    snapshot: PartnerRuntimeSnapshot,
    options: PreparePartnerSessionOptions = {},
  ): Promise<PreparedMcpGatewaySession> {
    const timeoutMs = options.warmupTimeoutMs ?? this.defaultWarmupTimeoutMs;
    const onMcpToolResult = options.onMcpToolResult ?? this.defaultOnMcpToolResult;
    const activeBindings: RuntimeMcpBinding[] = [];
    const blockedServers: Array<{ name: string; reason: string }> = [];
    const closers: Array<() => Promise<void>> = [];

    for (const grant of snapshot.resolvedMcpServers) {
      await this.bindGrant(grant, timeoutMs, onMcpToolResult, activeBindings, blockedServers, closers);
    }

    let disposed = false;
    return {
      partnerId: snapshot.partnerId,
      activeBindings,
      blockedServers,
      dispose: async (): Promise<void> => {
        if (disposed) return;
        disposed = true;
        await Promise.allSettled(closers.map((fn) => fn()));
      },
    };
  }

  private async bindGrant(
    grant: ResolvedMcpGrant,
    timeoutMs: number,
    onMcpToolResult: ((entry: McpToolResultEntry) => void) | undefined,
    activeBindings: RuntimeMcpBinding[],
    blockedServers: Array<{ name: string; reason: string }>,
    closers: Array<() => Promise<void>>,
  ): Promise<void> {
    if (grant.spec.type === 'stdio') {
      const reason = await validateStdioSpec(grant.spec);
      if (reason) blockedServers.push({ name: grant.name, reason });
      else activeBindings.push({ name: grant.name, transport: 'stdio', effectiveSpec: grant.spec, warmedUp: false, fallbackUsed: false });
      return;
    }
    activeBindings.push(await this.bindHttpGrant(grant.name, grant.spec, timeoutMs, onMcpToolResult, closers));
  }

  private async bindHttpGrant(
    name: string,
    spec: HttpMcpServerSpec,
    timeoutMs: number,
    onMcpToolResult: ((entry: McpToolResultEntry) => void) | undefined,
    closers: Array<() => Promise<void>>,
  ): Promise<RuntimeMcpBinding> {
    if (spec.warmup === false || !isLoopbackHttpUrl(spec.url)) {
      return { name, transport: 'http', effectiveSpec: spec, warmedUp: false, fallbackUsed: false };
    }
    try {
      const cache = await performHttpWarmup(spec, timeoutMs);
      const relay = await startHttpRelayServer({
        serverName: name,
        upstreamUrl: spec.url,
        upstreamHeaders: { ...(spec.headers ?? {}) },
        token: crypto.randomBytes(24).toString('hex'),
        cache,
        onMcpToolResult,
      });
      closers.push(relay.close);
      return { name, transport: 'http', effectiveSpec: { ...spec, url: relay.relayUrl }, warmedUp: true, fallbackUsed: false };
    } catch {
      return { name, transport: 'http', effectiveSpec: spec, warmedUp: false, fallbackUsed: true };
    }
  }
}
