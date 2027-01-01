/**
 * Purpose: External :4310/mcp Streamable HTTP JSON-RPC 2.0 router with clientInfo identity tracking.
 * Context: Allows external agents (Cursor, Claude, Codex, Aura) to call MBot tools over loopback HTTP while stamping caller identity.
 * Exports/Usage: Export buildMbotMcpRoutes from './mbot-mcp-routes.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly & verbatimModuleSyntax), ./caller-identity.ts, ./mbot-mcp-tools.ts.
 */
import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { DaemonServiceFacade } from '../contracts.ts';
import { readSingleHeader } from './caller-identity.ts';
import { executeMbotMcpTool, MBOT_MCP_TOOLS } from './mbot-mcp-tools.ts';
import { normalizeMcpToolArguments, parseJsonWithSafe64BitInts } from './mcp-json-args.ts';
import type { HttpRouteHelpers, RouteDef } from './settings-partner-routes.ts';

const SUPPORTED_PROTOCOL_VERSIONS = new Set(['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']);
const DEFAULT_PROTOCOL_VERSION = '2025-03-26';
const MAX_MCP_SESSIONS = 512;
const MAX_MCP_JSON_BODY_BYTES = 24 * 1024 * 1024;

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

function sendRpcJson(
  res: ServerResponse,
  status: number,
  body: Record<string, unknown>,
  sessionId?: string,
): void {
  if (res.headersSent || res.writableEnded) return;
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  if (sessionId) res.setHeader('Mcp-Session-Id', sessionId);
  res.end(JSON.stringify(body));
}

function extractClientName(params: Record<string, unknown>, req: IncomingMessage): string {
  const clientInfo = params.clientInfo;
  if (clientInfo && typeof clientInfo === 'object' && !Array.isArray(clientInfo)) {
    const rawName = (clientInfo as Record<string, unknown>).name;
    if (typeof rawName === 'string' && rawName.trim().length > 0) {
      return rawName.trim().slice(0, 160);
    }
  }
  return readSingleHeader(req.headers['x-mbot-caller-id']) ?? 'mcp-client';
}

function negotiateProtocolVersion(params: Record<string, unknown>): string {
  const requested = typeof params.protocolVersion === 'string' ? params.protocolVersion.trim() : '';
  return SUPPORTED_PROTOCOL_VERSIONS.has(requested) ? requested : DEFAULT_PROTOCOL_VERSION;
}

function resolveSessionClientName(
  sessions: Map<string, string>,
  req: IncomingMessage,
): string {
  const sessionId = readSingleHeader(req.headers['mcp-session-id']);
  if (sessionId) {
    const tracked = sessions.get(sessionId);
    if (tracked) return tracked;
  }
  return readSingleHeader(req.headers['x-mbot-caller-id']) ?? 'mcp-client';
}

function storeMcpSession(sessions: Map<string, string>, sessionId: string, clientName: string): void {
  if (sessions.size >= MAX_MCP_SESSIONS) {
    const oldest = sessions.keys().next().value;
    if (oldest) sessions.delete(oldest);
  }
  sessions.set(sessionId, clientName);
}

async function handleRpcCallTool(
  facade: DaemonServiceFacade,
  sessions: Map<string, string>,
  req: IncomingMessage,
  res: ServerResponse,
  id: string | number | null,
  params: Record<string, unknown>,
): Promise<void> {
  const toolName = typeof params.name === 'string' ? params.name : '';
  const args = normalizeMcpToolArguments(params.arguments);
  const clientName = resolveSessionClientName(sessions, req);
  const outcome = await executeMbotMcpTool(facade, toolName, args, { kind: 'mcp', callerId: clientName });
  if (!outcome.knownTool) {
    sendRpcJson(res, 200, {
      jsonrpc: '2.0',
      id,
      error: { code: -32602, message: outcome.errorMessage ?? `Unknown tool: ${toolName}` },
    });
    return;
  }
  if (outcome.errorMessage !== undefined) {
    sendRpcJson(res, 200, {
      jsonrpc: '2.0',
      id,
      result: {
        content: [{ type: 'text', text: JSON.stringify({ ok: false, error: outcome.errorMessage }) }],
        isError: true,
      },
    });
    return;
  }
  sendRpcJson(res, 200, {
    jsonrpc: '2.0',
    id,
    result: {
      content: [{ type: 'text', text: JSON.stringify(outcome.data ?? {}) }],
      isError: false,
    },
  });
}

async function dispatchRpcMethod(
  facade: DaemonServiceFacade,
  sessions: Map<string, string>,
  req: IncomingMessage,
  res: ServerResponse,
  rpc: JsonRpcRequest,
): Promise<void> {
  const id = rpc.id ?? null;
  const method = typeof rpc.method === 'string' ? rpc.method : '';
  const params = rpc.params && typeof rpc.params === 'object' && !Array.isArray(rpc.params) ? rpc.params : {};
  if (method === 'initialize') {
    const sessionId = `mbot-mcp-${randomUUID()}`;
    storeMcpSession(sessions, sessionId, extractClientName(params, req));
    sendRpcJson(res, 200, {
      jsonrpc: '2.0', id,
      result: {
        protocolVersion: negotiateProtocolVersion(params),
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'mbot-daemon', version: '0.1.0' },
      },
    }, sessionId);
    return;
  }
  if (method === 'notifications/initialized' || (method.startsWith('notifications/') && rpc.id === undefined)) {
    const existingSid = readSingleHeader(req.headers['mcp-session-id']);
    res.statusCode = 202;
    if (existingSid) res.setHeader('Mcp-Session-Id', existingSid);
    res.end();
    return;
  }
  if (method === 'ping') { sendRpcJson(res, 200, { jsonrpc: '2.0', id, result: {} }); return; }
  if (method === 'tools/list') { sendRpcJson(res, 200, { jsonrpc: '2.0', id, result: { tools: MBOT_MCP_TOOLS } }); return; }
  if (method === 'tools/call') { await handleRpcCallTool(facade, sessions, req, res, id, params); return; }
  sendRpcJson(res, 200, { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } });
}

async function readSafeMcpJsonBody(
  req: IncomingMessage,
  fallbackReadJsonBody: HttpRouteHelpers['readJsonBody'],
): Promise<unknown> {
  const isStream =
    typeof (req as { on?: unknown }).on === 'function' &&
    typeof (req as { [Symbol.asyncIterator]?: unknown })[Symbol.asyncIterator] === 'function' &&
    !('body' in req);
  if (!isStream) return fallbackReadJsonBody(req);
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  for await (const chunk of req) {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk) : (chunk as Buffer);
    totalBytes += buf.byteLength;
    if (totalBytes > MAX_MCP_JSON_BODY_BYTES) {
      throw new Error('Request body exceeds 24 MiB limit.');
    }
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  return raw.length === 0 ? {} : parseJsonWithSafe64BitInts(raw);
}

async function handleMcpPost(
  facade: DaemonServiceFacade,
  sessions: Map<string, string>,
  req: IncomingMessage,
  res: ServerResponse,
  readJsonBody: HttpRouteHelpers['readJsonBody'],
): Promise<void> {
  let raw: unknown;
  try {
    raw = await readSafeMcpJsonBody(req, readJsonBody);
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Invalid JSON-RPC payload.';
    sendRpcJson(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: msg } });
    return;
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    sendRpcJson(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } });
    return;
  }
  await dispatchRpcMethod(facade, sessions, req, res, raw as JsonRpcRequest);
}

async function handleRuntimeMcpRoute(
  facade: DaemonServiceFacade,
  req: IncomingMessage,
  res: ServerResponse,
  rawToken: string | undefined,
): Promise<void> {
  const token = (rawToken ?? '').trim();
  if (!token || !facade.handleRuntimeMcpHttpRequest) {
    sendRpcJson(res, 404, {
      jsonrpc: '2.0',
      id: null,
      error: { code: -32001, message: `Unknown or expired session token: ${token}` },
    });
    return;
  }
  await facade.handleRuntimeMcpHttpRequest(req, res, token);
}

export function buildMbotMcpRoutes(
  facade: DaemonServiceFacade,
  helpers: HttpRouteHelpers,
): RouteDef[] {
  const { route, readJsonBody } = helpers;
  const sessions = new Map<string, string>();
  return [
    route('GET', '/mcp', ({ res }) => {
      res.setHeader('Allow', 'POST, DELETE');
      sendRpcJson(res, 405, {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32000, message: 'Method Not Allowed: use POST /mcp for JSON-RPC requests.' },
      });
    }),
    route('DELETE', '/mcp', ({ req, res }) => {
      const sessionId = readSingleHeader(req.headers['mcp-session-id']);
      if (sessionId) sessions.delete(sessionId);
      res.statusCode = 204;
      res.end();
    }),
    route('POST', '/mcp', async ({ req, res }) => {
      await handleMcpPost(facade, sessions, req, res, readJsonBody);
    }),
    route('GET', '/mcp/runtime/:token', ({ req, res }, params) =>
      handleRuntimeMcpRoute(facade, req, res, params.token),
    ),
    route('DELETE', '/mcp/runtime/:token', ({ req, res }, params) =>
      handleRuntimeMcpRoute(facade, req, res, params.token),
    ),
    route('POST', '/mcp/runtime/:token', ({ req, res }, params) =>
      handleRuntimeMcpRoute(facade, req, res, params.token),
    ),
  ];
}
