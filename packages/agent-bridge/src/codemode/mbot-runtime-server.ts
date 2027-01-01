/**
 * Purpose: Loopback/embedded HTTP JSON-RPC Meta-MCP server ("mbot-runtime") exposing only the static mbot_codemode tool.
 * Context: Compute-Lease runtime gateway that never emits notifications/tools/list_changed and runs isolated mbot_codemode scripts.
 * Exports/Usage: Export MbotRuntimeMcpServer, MBOT_RUNTIME_TOOL_NAME, MBOT_CODEMODE_TOOL_DESCRIPTOR, CODEMODE_TOOL_DESCRIPTOR, DEFAULT_RUNTIME_CODEMODE_TIMEOUT_MS, and request/session types.
 * Prerequisites: Node >= 22.18.0 (node:http, node:crypto, erasableSyntaxOnly TS), ./sandbox.ts, and ./tools-api.ts.
 */
import crypto from 'node:crypto';
import http from 'node:http';
import type net from 'node:net';
import { executeCodemode } from './sandbox.ts';
import type { CurationTools } from './curation-tools.ts';
import {
  MAX_MCP_CALL_TIMEOUT_MS,
  runWithRenewableCodemodeDeadline,
} from './mcp-progress-timeout.ts';
import {
  normalizeMcpToolArguments,
  parseJsonWithSafe64BitInts,
} from './mcp-json-args.ts';
import type { CodemodeToolsApi as GeneralTools } from './tools-api.ts';

const PROTOCOL_VERSION = '2025-11-25';
const MAX_REQUEST_BYTES = 1024 * 1024;
const ALLOWED_METHODS = 'POST, DELETE';
type CodemodeToolsApi = GeneralTools | CurationTools;
export const DEFAULT_RUNTIME_CODEMODE_TIMEOUT_MS = 65_000;
export const MBOT_RUNTIME_TOOL_NAME = 'mbot_codemode';

export const MBOT_CODEMODE_TOOL_DESCRIPTOR = {
  name: MBOT_RUNTIME_TOOL_NAME,
  description: [
    'Execute restricted JavaScript in an isolated MBot runtime sandbox with session-bound tools.* APIs (use `return` or `console.log` to return output):',
    '[Discovery & Skills] list_skills() -> { skills }, load_skill({ id?, name?, resourcePath? }) -> { id, resourcePath, skillRoot, filePath, content }, read_skill({ id?, name?, resourcePath? }), search_tools({ query?, namespace? }) -> { tools }, describe_namespace({ namespace }) -> { namespace, transport, tools }, call_mcp({ server, tool, args?, arguments? }), describe_tools({ names? }) -> { tools: [...] } (returns exact JSON parameter schemas and return shapes for any tools.* method).',
    '[Blackboard] board_read({ preset?: \'worker_brief\' | \'verifier_audit\' | \'affairs_only\' | \'distiller\' | \'compact\' | \'full\', conversationId?, cwd?, fields?, excludeFields?, entryLimit? }) allows same-cwd cross-session reads and restricts cross-cwd reads to @default/mbot-control ([BOARD_CROSS_CWD_FORBIDDEN]); preset=\'affairs_only\' returns bucketed object { affairs: { inProgress, awaitingVerify, todo } } (not an array) without done/dropped (pass fields: [\'affairs.done\'] or preset: \'full\' for history). board_affairs_patch({ conversationId?, patches: [{ action: \'ADD\'|\'UPDATE\'|\'DONE\'|\'DROP\', affairKey?, status?: \'todo\'|\'in_progress\'|\'awaiting_verify\'|\'done\'|\'dropped\', title?, outcome?, owner?, assignee?, workflowRunId?, stage?, dependsOn?, fromEntries?, files?, expectedRevision?, actorRole?, verdict?, deliverable?: { summary, files?, checks?, unresolvedRisks?, actorId?, runId? }, evidence?: { verdict: \'passed\'|\'failed\', summary, checks?, failedCriteria?, verifierId? } }] }); board_digest_upsert({ scopeType?: \'global\'|\'workspace\'|\'group\', keyId?, prefix?: \'G\'|\'W\'|\'S\'|\'U\', workspaceRoot?, content }); board_digest_patch({ patches: [{ op: \'ADD\'|\'SUPERSEDE\'|\'REVOKE\', scopeType?, keyId?, prefix?, targetKeyId?, newKeyId?, workspaceRoot?, content? }] }); board_digests({ workspaceRoot?, scopeType?, status?: \'active\'|\'superseded\'|\'revoked\'|\'all\', includeGlobal?, includeWorkspace? }); board_page({ beforeSeq?, limit?, includeArchived? }); board_search({ query, limit?, includeArchived? }); board_raw({ entrySeq?, rawMessageId? }); board_compact({ force? }); peer_activity({ cwd?, partnerId?, excludeConversationId?, limit? }).',
    '[Workflow] workflow_activate({ workflowId?, name?, stages?, affairId?, initialNote? }), workflow_advance({ runId?, stageId, status: \'pending\'|\'running\'|\'completed\'|\'skipped\'|\'failed\', note?, nextStageId?, verdict?: \'passed\'|\'failed\', evidenceSummary?, failedCriteria? }) (supports orthogonal verification verdicts; accepts alias \'done\' -> \'completed\'), workflow_control({ runId?, action: \'pause\'|\'resume\'|\'skip\'|\'abort\' }).',
    '[Dispatch & Comms] dispatch_job({ target, delivery?, mode?: \'read_only\'|\'write\', writePaths?, title, brief, affairKey?, harness?, model?, permissionMode?, waveId?, wakePolicy?, repoRoot?, forceRetry? }) (non-blocking delegation with path-lease arbitration), manage_job({ action, jobId?, brief?, text?, writePaths? }), ask_lead({ jobId?, question, context?, options? }), reply_lead({ jobId?, summary, status?, touchedFiles? }), answer_worker({ questionId, answer, grantPaths? }), acquire_verify_lock({ label?, ttlMs?, repoRoot? }), release_verify_lock({ token, repoRoot? }) (serialize full-repo verification per cwd), list_peers({ scope?: \'group\'|\'all\'|\'conversations\', includeArchived? }) -> { caller, routingPolicy?, groupMembers?: [{ partnerId, name, role }], allPartners?: [{ partnerId, name, dmConversationId }], conversations? } (DM-first order; items use partnerId, not id), send_to_peer({ target, message, conversationId?, threadId?, deliveryMode?: \'queue\'|\'steer\', replyExpected? }) (in-group peer chat, or omit conversationId for external 1:1 DM), dispatch_cross_conversation({ targetPartnerId?, targetConversationId?, message, title?, cwd?, threadId?, deliveryMode?: \'queue\'|\'steer\', waitForReply?, timeoutMs? }) (DM-first depth-guarded cross-domain orchestration: for 1:1 requests to an external partner, omit targetConversationId and pass only targetPartnerId to use/create their 1:1 DM; pass another group\'s targetConversationId ONLY when that group\'s shared context or multi-member collaboration is genuinely required).',
    '[Harnesses] spawn_harness({ prompt, harness?, role?, title?, cwd?, model?, providerId?, routeId?, accountId?, effort?, permissionMode?, systemPrompt?, agentName?, affairKey?, waveId?, wakePolicy?, wait?, timeoutMs?, notifyOnComplete? }) (provider disambiguation, Smart Route selection, AGY account pinning, affair binding, wave coalescing, and non-blocking Spawn-and-Wake completion delivery into parent partner durable queue; omitting permissionMode inherits active conversation/partner mode e.g. bypass, while "accept-edits"/"default" restricts the child and triggers approval prompts), wait_harness({ runIds, runId?, timeoutMs? }) (defaults to 45_000ms and clamps <= 55_000ms chunked wait so calls return before sandbox timeout; idempotent/re-entrant across daemon restarts — re-call on timeout/disconnect, never re-spawn), list_harnesses(), read_harness({ runId }), message_harness({ runId, text, model?, routeId?, effort?, harness?, notifyOnComplete? }), steer_harness({ runId, text }), abort_harness({ runId }).',
    '[Read-Only CLI] run_readonly_cmd({ command, args?, cwd?, timeoutMs? }) (pass bare binary in "command" and split flags/paths into "args": [...]; allowed binaries: read-only git, rg, grep, find, ls, wc, stat, head, tail, cat, or repo tools/ & scripts/ node scripts — no python3/sh/bash; confined to workspaceRoot and configured extraDirs).',
    '[MBot Control] mbot_list_partners(), mbot_get_partner({ partnerId }), mbot_upsert_partner({ mode: \'create\'|\'edit\', partnerId?, partner: { id?, name, description, modelTier, nativeTools, soulMarkdown, defaultHarness?, defaultModel?, defaultEffort?, defaultPermissionMode?, skills?, skillGrants?, mcpConfig?, delegatesTo?, mbotControlEnabled?, tags? } }), mbot_delete_partner({ partnerId }), mbot_get_settings(), mbot_update_settings({ patch }), mbot_list_smart_routes(), mbot_dispatch_conversation({ message, partnerId?, conversationId?, title?, cwd? }), mbot_get_status({ conversationId?, runId? }?), mbot_get_workflow({ conversationId }), mbot_upsert_workflow({ conversationId, workflow: { id?, name, description?, enabled?, activationHint?, stages: [{ id, label, ownerPartnerId?, description?, optional? }] } }), mbot_delete_workflow({ conversationId }) (requires mbot-control authorization; never exposes secrets or permission approval; throws [MBOT_CONTROL_FORBIDDEN] when unauthorized).',
  ].join('\n'),
  inputSchema: {
    type: 'object',
    properties: {
      code: {
        type: 'string',
        description: 'JavaScript async body with access to `tools.*` APIs (use `return` or `console.log`).',
      },
    },
    required: ['code'],
    additionalProperties: false,
  },
} as const;

export const CODEMODE_TOOL_DESCRIPTOR = MBOT_CODEMODE_TOOL_DESCRIPTOR;

function runtimeDescriptor(toolsApi?: CodemodeToolsApi) {
  return toolsApi && 'curation_read_delta' in toolsApi
    ? { ...MBOT_CODEMODE_TOOL_DESCRIPTOR, description: 'Use tools.describe_tools() and only the five bound curation_* tools.' }
    : MBOT_CODEMODE_TOOL_DESCRIPTOR;
}

export type MissingSessionResolver = (token: string) => Promise<CodemodeToolsApi | undefined>;

export type MbotRuntimeHttpRequestOptions = {
  tokenOverride?: string;
};

export interface MbotRuntimeMcpServerOptions {
  tools?: CodemodeToolsApi;
  host?: string;
  port?: number;
  timeoutMs?: number;
  maxMcpTimeoutMs?: number;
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
        const parsed = parseJsonWithSafe64BitInts(Buffer.concat(chunks).toString('utf8'));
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
      writeJson(res, 200, { jsonrpc: '2.0', id, result: { tools: [runtimeDescriptor(toolsApi)] } });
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
    if (toolName !== MBOT_RUNTIME_TOOL_NAME) {
      replyError(-32602, `Unknown tool "${toolName}". Only "${MBOT_RUNTIME_TOOL_NAME}" is exposed.`);
      return;
    }
    const args = normalizeMcpToolArguments(params.arguments);
    const code =
      typeof args.code === 'string' && args.code.trim().length > 0
        ? args.code
        : typeof args.script === 'string'
          ? args.script
          : '';
    if (!code.trim()) {
      replyError(-32602, `${MBOT_RUNTIME_TOOL_NAME} requires a non-empty string "code" argument.`);
      return;
    }

    const baseTimeoutMs = this.#options.timeoutMs ?? DEFAULT_RUNTIME_CODEMODE_TIMEOUT_MS;
    const maxMcpTimeoutMs = this.#options.maxMcpTimeoutMs ?? Math.max(baseTimeoutMs, MAX_MCP_CALL_TIMEOUT_MS);
    const execResult = /\bcall_mcp\b/.test(code)
      ? await runWithRenewableCodemodeDeadline({
          baseTimeoutMs,
          maxMcpTimeoutMs,
          tools: toolsApi as unknown as Record<string, unknown>,
          execute: (wrappedTools, sandboxTimeoutMs) =>
            executeCodemode({
              code,
              tools: wrappedTools,
              timeoutMs: sandboxTimeoutMs,
              maxOutputBytes: this.#options.maxOutputBytes,
            }),
          onTimeoutResult: (ms) => ({
            ok: false,
            output: `Error: codemode execution timed out after ${ms}ms`,
            logs: [],
            truncated: false,
            error: `codemode execution timed out after ${ms}ms`,
          }),
        })
      : await executeCodemode({
          code,
          tools: toolsApi as unknown as Record<string, unknown>,
          timeoutMs: baseTimeoutMs,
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
