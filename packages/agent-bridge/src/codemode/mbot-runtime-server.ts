/**
 * Purpose: Loopback/embedded HTTP JSON-RPC Meta-MCP server ("mbot-runtime") exposing only the static codemode tool.
 * Context: Compute-Lease runtime gateway that never emits notifications/tools/list_changed and runs isolated codemode.
 * Exports/Usage: Export MbotRuntimeMcpServer, DEFAULT_RUNTIME_CODEMODE_TIMEOUT_MS, CODEMODE_TOOL_DESCRIPTOR, MbotRuntimeMcpServerOptions, MbotRuntimeHttpRequestOptions, MissingSessionResolver.
 * Prerequisites: Node >= 22.18.0 (node:http, node:crypto, erasableSyntaxOnly TS), ./sandbox.ts, and ./tools-api.ts.
 */
import crypto from 'node:crypto';
import http from 'node:http';
import type net from 'node:net';
import { executeCodemode } from './sandbox.ts';
import type { CodemodeToolsApi } from './tools-api.ts';

const PROTOCOL_VERSION = '2025-11-25';
const MAX_REQUEST_BYTES = 1024 * 1024;
const ALLOWED_METHODS = 'POST, DELETE';
export const DEFAULT_RUNTIME_CODEMODE_TIMEOUT_MS = 65_000;

export const CODEMODE_TOOL_DESCRIPTOR = {
  name: 'codemode',
  description:
    'Execute restricted JavaScript in an isolated sandbox with session-bound tools.* APIs (skills, allowlisted MCP tools, schema introspection: describe_tools({ names? }), Group Blackboard read/write: board_read, board_affairs_patch, board_page, board_search, board_raw, board_digests, board_digest_upsert, board_digest_patch, board_compact, peer_activity, workflow runtime: workflow_activate, workflow_advance, workflow_control, group dispatch & bidirectional worker/partner comms + single-repo verify mutex: dispatch_job, manage_job, ask_lead, reply_lead, answer_worker, acquire_verify_lock, release_verify_lock, direct peer-to-peer & DM<->Group cross-domain collaboration: list_peers, send_to_peer, dispatch_cross_conversation, Broker-managed child harnesses: spawn_harness, wait_harness, list_harnesses, read_harness, steer_harness, abort_harness, scoped read-only CLI inspection: run_readonly_cmd, and partner-authorized MBot control: mbot_list_partners, mbot_get_partner, mbot_upsert_partner, mbot_delete_partner, mbot_get_settings, mbot_update_settings, mbot_list_smart_routes, mbot_dispatch_conversation, mbot_get_status, mbot_get_workflow, mbot_upsert_workflow, mbot_delete_workflow). board_read({ preset: \'worker_brief\' | \'verifier_audit\' | \'affairs_only\' | \'distiller\' | \'compact\' | \'full\', conversationId?, cwd?, fields?, excludeFields? }) allows same-cwd cross-session reads and restricts cross-cwd reads to @default/mbot-control ([BOARD_CROSS_CWD_FORBIDDEN]); preset=\'affairs_only\' returns bucketed { affairs: { inProgress, awaitingVerify, todo } } without done/dropped (pass fields: [\'affairs.done\'] or preset: \'full\' for history). board_affairs_patch({ conversationId?, patches: [{ action: \'ADD\'|\'UPDATE\'|\'DONE\'|\'DROP\', affairKey?, status?: \'todo\'|\'in_progress\'|\'awaiting_verify\'|\'done\'|\'dropped\', title?, outcome?, expectedRevision?, actorRole? }] }); board_digest_upsert({ scopeType?: \'global\'|\'workspace\'|\'group\', keyId?, prefix?: \'G\'|\'W\'|\'S\'|\'U\', workspaceRoot?, content }); board_digest_patch({ patches: [{ op: \'ADD\'|\'SUPERSEDE\'|\'REVOKE\', scopeType?, keyId?, prefix?, targetKeyId?, newKeyId?, workspaceRoot?, content? }] }); board_digests({ workspaceRoot?, scopeType?, status?: \'active\'|\'superseded\'|\'revoked\'|\'all\', includeGlobal?, includeWorkspace? }); describe_tools({ names? }) returns exact JSON parameter schemas for any tools.* method. workflow_advance({ stageId, status, verdict?, evidenceSummary?, failedCriteria? }) supports orthogonal verification verdicts. dispatch_job({ target, delivery?, mode?, writePaths?, title, brief, affairKey?, harness?, model? }) supports non-blocking subagent/partner delegation with path-lease conflict arbitration; manage_job({ action, jobId?, brief?, text?, writePaths? }) manages queued/active jobs; ask_lead/reply_lead/answer_worker enable worker/partner↔lead dialogue; acquire_verify_lock/release_verify_lock serialize full-repo verification per cwd; list_peers/send_to_peer/dispatch_cross_conversation enable direct partner-to-partner dialogue and depth-guarded DM↔Group cross-domain orchestration. tools.mbot_* requires mbot-control authorization (never exposes secrets or permission approval; throws [MBOT_CONTROL_FORBIDDEN] when unauthorized). wait_harness defaults to a 45_000ms chunked wait and is idempotent/re-entrant across daemon restarts (re-call wait_harness({ runIds }) on transient disconnect; never re-spawn). spawn_harness({ ..., providerId?, routeId?, accountId?, affairKey?, notifyOnComplete? }) supports explicit provider disambiguation, Smart Route selection, AGY account pinning, affair binding, and non-blocking Spawn-and-Wake completion delivery into the parent partner durable queue.',
  inputSchema: {
    type: 'object',
    properties: {
      code: {
        type: 'string',
        description: 'JavaScript async body with access to `tools.*` APIs.',
      },
    },
    required: ['code'],
    additionalProperties: false,
  },
} as const;

export type MissingSessionResolver = (token: string) => Promise<CodemodeToolsApi | undefined>;

export type MbotRuntimeHttpRequestOptions = {
  tokenOverride?: string;
};

export interface MbotRuntimeMcpServerOptions {
  tools?: CodemodeToolsApi;
  host?: string;
  port?: number;
  timeoutMs?: number;
  maxOutputBytes?: number;
  externalBaseUrl?: string;
  resolveMissingSession?: MissingSessionResolver;
}

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

function writeJson(
  res: http.ServerResponse,
  status: number,
  body: Record<string, unknown>,
  sessionId?: string,
): void {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (sessionId) headers['mcp-session-id'] = sessionId;
  res.writeHead(status, headers);
  res.end(JSON.stringify(body));
}

function readJsonBody(req: http.IncomingMessage): Promise<JsonRpcRequest> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on('data', (chunk: Buffer) => {
      total += chunk.length;
      if (total > MAX_REQUEST_BYTES) {
        req.destroy();
        reject(new Error(`Request exceeded ${MAX_REQUEST_BYTES} bytes`));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          reject(new Error('Invalid JSON-RPC request object'));
          return;
        }
        resolve(parsed as JsonRpcRequest);
      } catch (err) {
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
    req.on('error', reject);
  });
}

function parsePortFromUrl(rawUrl: string): number {
  try {
    const parsed = new URL(rawUrl);
    if (!parsed.port) return 0;
    const port = Number.parseInt(parsed.port, 10);
    return Number.isFinite(port) && port > 0 ? port : 0;
  } catch {
    return 0;
  }
}

export class MbotRuntimeMcpServer {
  readonly #options: MbotRuntimeMcpServerOptions;
  readonly #sessionId = `mbot-runtime-${crypto.randomUUID()}`;
  readonly #sessions = new Map<string, CodemodeToolsApi>();
  readonly #sockets = new Set<net.Socket>();
  #server?: http.Server;
  #url?: string;
  #port?: number;
  #externalBaseUrl?: string;
  #resolveMissingSession?: MissingSessionResolver;

  constructor(options: MbotRuntimeMcpServerOptions = {}) {
    this.#options = options;
    this.setExternalBaseUrl(options.externalBaseUrl);
    this.#resolveMissingSession = options.resolveMissingSession;
  }

  setExternalBaseUrl(baseUrl: string | undefined): void {
    const normalized = baseUrl?.trim().replace(/\/+$/, '');
    this.#externalBaseUrl = normalized ? normalized : undefined;
  }

  setMissingSessionResolver(resolver: MissingSessionResolver | undefined): void {
    this.#resolveMissingSession = resolver;
  }

  isExternalMode(): boolean {
    return this.#externalBaseUrl !== undefined;
  }

  registerSession(token: string, toolsApi: CodemodeToolsApi): void {
    const trimmed = token.trim();
    if (!trimmed) {
      throw new Error('Session token must be a non-empty string.');
    }
    this.#sessions.set(trimmed, toolsApi);
  }

  unregisterSession(token: string): boolean {
    return this.#sessions.delete(token.trim());
  }

  getSessionUrl(token: string): string {
    return `${this.getUrl()}/${encodeURIComponent(token.trim())}`;
  }

  getUrl(): string {
    if (this.#externalBaseUrl) {
      return this.#externalBaseUrl;
    }
    if (!this.#url) {
      throw new Error('MbotRuntimeMcpServer has not been started yet.');
    }
    return this.#url;
  }

  async start(): Promise<{ url: string; port: number }> {
    if (this.#externalBaseUrl) {
      return {
        url: this.#externalBaseUrl,
        port: parsePortFromUrl(this.#externalBaseUrl),
      };
    }
    if (this.#server && this.#url && this.#port !== undefined) {
      return { url: this.#url, port: this.#port };
    }
    const host = this.#options.host ?? '127.0.0.1';
    const port = this.#options.port ?? 0;

    const server = http.createServer((req, res) => {
      void this.handleHttpRequest(req, res);
    });
    server.on('connection', (socket) => {
      this.#sockets.add(socket);
      socket.on('close', () => this.#sockets.delete(socket));
    });

    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, host, () => {
        server.off('error', reject);
        resolve();
      });
    });

    const address = server.address() as net.AddressInfo;
    this.#server = server;
    this.#port = address.port;
    this.#url = `http://${host}:${address.port}/mcp`;
    return { url: this.#url, port: address.port };
  }

  async close(): Promise<void> {
    const server = this.#server;
    if (!server) return;
    this.#server = undefined;
    this.#url = undefined;
    this.#port = undefined;
    await new Promise<void>((resolve) => {
      server.closeAllConnections?.();
      for (const socket of this.#sockets) socket.destroy();
      server.close(() => resolve());
    });
  }

  #extractSessionToken(req: http.IncomingMessage): string | undefined {
    const pathname = (req.url ?? '/').split('?')[0] ?? '/';
    if (pathname.startsWith('/mcp/')) {
      const raw = pathname.slice('/mcp/'.length).split('/')[0] ?? '';
      if (raw) return decodeURIComponent(raw);
    }
    const header = req.headers['x-mbot-session-token'];
    const rawHeader = Array.isArray(header) ? header[0] : header;
    const trimmed = rawHeader?.trim();
    return trimmed ? trimmed : undefined;
  }

  async #resolveToolsApi(
    req: http.IncomingMessage,
    options?: MbotRuntimeHttpRequestOptions,
  ): Promise<{ toolsApi?: CodemodeToolsApi; unknownToken?: string }> {
    const override = options?.tokenOverride?.trim();
    const token = override ? override : this.#extractSessionToken(req);
    if (token === undefined) {
      return { toolsApi: this.#options.tools };
    }
    const bound = this.#sessions.get(token);
    if (bound) {
      return { toolsApi: bound };
    }
    if (this.#resolveMissingSession) {
      const resolved = await this.#resolveMissingSession(token);
      if (resolved) {
        if (!this.#sessions.has(token)) {
          this.#sessions.set(token, resolved);
        }
        return { toolsApi: this.#sessions.get(token) };
      }
    }
    return { unknownToken: token };
  }

  async handleHttpRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    options?: MbotRuntimeHttpRequestOptions,
  ): Promise<void> {
    if (req.method === 'DELETE') {
      res.writeHead(204);
      res.end();
      return;
    }
    if (req.method !== 'POST') {
      res.writeHead(405, { allow: ALLOWED_METHODS });
      res.end();
      return;
    }

    const { toolsApi, unknownToken } = await this.#resolveToolsApi(req, options);
    if (unknownToken !== undefined) {
      writeJson(res, 404, {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32001, message: `Unknown or expired session token: ${unknownToken}` },
      });
      return;
    }

    let rpc: JsonRpcRequest;
    try {
      rpc = await readJsonBody(req);
    } catch (err) {
      writeJson(res, 400, {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32700, message: err instanceof Error ? err.message : String(err) },
      });
      return;
    }

    await this.#dispatchRpcRequest(rpc, res, toolsApi);
  }

  async #dispatchRpcRequest(
    rpc: JsonRpcRequest,
    res: http.ServerResponse,
    toolsApi?: CodemodeToolsApi,
  ): Promise<void> {
    const id = rpc.id ?? null;
    if (rpc.method === 'initialize') {
      this.#replyInitialize(id, res);
      return;
    }
    if (rpc.method === 'notifications/initialized') {
      res.writeHead(202, { 'mcp-session-id': this.#sessionId });
      res.end();
      return;
    }
    if (rpc.method === 'ping') {
      writeJson(res, 200, { jsonrpc: '2.0', id, result: {} });
      return;
    }
    if (rpc.method === 'tools/list') {
      writeJson(res, 200, { jsonrpc: '2.0', id, result: { tools: [CODEMODE_TOOL_DESCRIPTOR] } });
      return;
    }
    if (rpc.method === 'tools/call') {
      await this.#handleToolCall(id, rpc.params ?? {}, res, toolsApi);
      return;
    }
    writeJson(res, 200, {
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Method not found: ${String(rpc.method ?? '')}` },
    });
  }

  #replyInitialize(id: string | number | null, res: http.ServerResponse): void {
    writeJson(
      res,
      200,
      {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: PROTOCOL_VERSION,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'mbot-runtime', version: '1.0.0' },
        },
      },
      this.#sessionId,
    );
  }

  async #handleToolCall(
    id: string | number | null,
    params: Record<string, unknown>,
    res: http.ServerResponse,
    toolsApi?: CodemodeToolsApi,
  ): Promise<void> {
    const replyError = (code: number, message: string): void => {
      writeJson(res, 200, { jsonrpc: '2.0', id, error: { code, message } });
    };
    if (!toolsApi) {
      replyError(-32001, 'No CodemodeToolsApi bound to this mbot-runtime request.');
      return;
    }
    const toolName = typeof params.name === 'string' ? params.name : '';
    if (toolName !== 'codemode' && toolName !== 'codem0de') {
      replyError(-32602, `Unknown tool "${toolName}". Only "codemode" is exposed.`);
      return;
    }
    const args = (params.arguments && typeof params.arguments === 'object'
      ? params.arguments
      : {}) as Record<string, unknown>;
    const code = typeof args.code === 'string' ? args.code : '';
    if (!code.trim()) {
      replyError(-32602, 'codemode requires a non-empty string "code" argument.');
      return;
    }

    const execResult = await executeCodemode({
      code,
      tools: toolsApi as unknown as Record<string, unknown>,
      timeoutMs: this.#options.timeoutMs ?? DEFAULT_RUNTIME_CODEMODE_TIMEOUT_MS,
      maxOutputBytes: this.#options.maxOutputBytes,
    });
    writeJson(res, 200, {
      jsonrpc: '2.0',
      id,
      result: {
        content: [{ type: 'text', text: execResult.output }],
        isError: !execResult.ok,
      },
    });
  }
}
