/**
 * Purpose: Implements the loopback-guarded HTTP REST API and SSE router for @multiagent/daemon-server.
 * Context: Exposes DaemonServiceFacade over local HTTP JSON endpoints and SSE streams for Phase 3 Cindy UI clients.
 * Exports/Usage: Import createDaemonHttpServer and isLoopbackHostHeader from './daemon-http-server.ts' or './index.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), zod, @multiagent/agent-bridge/contracts, and ../contracts.ts.
 */
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { z } from 'zod';
import { HarnessIdSchema, ImageAttachmentSchema } from '@multiagent/agent-bridge/contracts';
import {
  CreateConversationInputSchema,
  CreateRoutineInputSchema,
  CreateTaskHandoffInputSchema,
  CreateThreadInputSchema,
  ExecuteImportInputSchema,
  PostConversationMessageInputSchema,
  UpdateRoutineInputSchema,
  type DaemonServiceFacade,
} from '../contracts.ts';
import type { DaemonSqliteStore } from '../db/sqlite-store.ts';
import { TrajectoryCacheReader } from '../imports/trajectory-cache-reader.ts';
import type { ImportSourceRoots } from '../imports/types.ts';
import { createSseHub, type SseHub } from './sse-hub.ts';
import {
  buildSettingsAndPartnerCrudRoutes,
  type RouteDef,
  type RouteHandler,
  type RouteParams,
  type RouteRequestContext,
} from './settings-partner-routes.ts';
import { buildEnginesModelsAndRuntimeRoutes } from './engines-models-routes.ts';
import { buildCapabilityRoutes } from './capability-routes.ts';
import { buildBlackboardRoutes } from './blackboard-routes.ts';
import { buildWorkspaceFileRoutes } from './workspace-files-routes.ts';
import { buildSubagentSessionRoutes } from './subagent-session-routes.ts';
import { buildManagedHarnessRoutes } from './managed-harness-routes.ts';
import { buildHistoryAndQueueRoutes } from './history-and-queue-routes.ts';
import { applyCallerIdentityToCreateConversation, applyCallerIdentityToPostMessage } from './caller-identity.ts';
import { buildMbotMcpRoutes } from './mbot-mcp-routes.ts';
import { createStaticUiHandler, type StaticUiHandler } from './static-ui-handler.ts';

const MAX_JSON_BODY_BYTES = 24 * 1024 * 1024;
const LOOPBACK_BIND_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);
const HOST_HEADER_PATTERN = /^(localhost|127\.0\.0\.1|\[::1\])(?::(\d{1,5}))?$/i;

const UpdatePartnerHarnessSchema = z.object({ harness: HarnessIdSchema });
const SteerSessionBodySchema = z
  .object({
    text: z.string().max(100_000).default(''),
    attachments: z.array(ImageAttachmentSchema).max(6).optional(),
  })
  .refine((d) => d.text.trim().length > 0 || (d.attachments?.length ?? 0) > 0, {
    message: 'Steer must include non-empty text or at least one image attachment.',
  });
const RespondPermissionBodySchema = z.object({ optionId: z.string().min(1).optional(), cancelled: z.boolean().optional() });

export interface DaemonHttpServerOptions {
  host?: string;
  port?: number;
  keepaliveMs?: number;
  closeFacadeOnStop?: boolean;
  webUiDistDir?: string | false;
  importSourceRoots?: ImportSourceRoots;
}

type FacadeWithStore = DaemonServiceFacade & { readonly store?: DaemonSqliteStore };

export interface DaemonHttpServerAddress {
  host: string;
  port: number;
  baseUrl: string;
}

export interface DaemonHttpServer {
  start(): Promise<DaemonHttpServerAddress>;
  stop(): Promise<void>;
}

class HttpError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
    this.code = code;
  }
}

export function isLoopbackHostHeader(hostHeader: string | undefined): boolean {
  if (!hostHeader) return false;
  const match = HOST_HEADER_PATTERN.exec(hostHeader.trim());
  if (!match) return false;
  if (!match[2]) return true;
  const port = Number(match[2]);
  return Number.isInteger(port) && port >= 1 && port <= 65_535;
}

function isAllowedCorsOrigin(origin: string | undefined): boolean {
  if (!origin) return false;
  if (origin === 'tauri://localhost') return true;
  try {
    const parsed = new URL(origin);
    if (parsed.protocol !== 'http:') return false;
    return parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1' || parsed.hostname === '[::1]';
  } catch {
    return false;
  }
}

function applyCorsHeaders(req: IncomingMessage, res: ServerResponse): void {
  const origin = req.headers.origin;
  if (typeof origin === 'string' && isAllowedCorsOrigin(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
  }
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Last-Event-ID, X-MBot-Caller-Kind, X-MBot-Caller-Id, Mcp-Session-Id');
  res.setHeader('Access-Control-Expose-Headers', 'Mcp-Session-Id');
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  if (res.headersSent || res.writableEnded) return;
  const payload = JSON.stringify(body);
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.end(payload);
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  for await (const chunk of req) {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk) : (chunk as Buffer);
    totalBytes += buf.byteLength;
    if (totalBytes > MAX_JSON_BODY_BYTES) {
      throw new HttpError(413, 'PAYLOAD_TOO_LARGE', 'Request body exceeds 24 MiB limit.');
    }
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (raw.length === 0) return {};
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    throw new HttpError(400, 'INVALID_JSON', 'Request body must be valid JSON.');
  }
}

function parseSchema<T>(schema: z.ZodType<T>, raw: unknown): T {
  const result = schema.safeParse(raw);
  if (result.success) return result.data;
  const summary = result.error.issues
    .map((issue) => `${issue.path.join('.') || 'body'}: ${issue.message}`)
    .join('; ');
  throw new HttpError(400, 'VALIDATION_ERROR', summary);
}

function mergeBodyWithId(raw: unknown, conversationId: string): Record<string, unknown> {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new HttpError(400, 'VALIDATION_ERROR', 'Request body must be a JSON object.');
  }
  return { ...(raw as Record<string, unknown>), conversationId };
}

function parseOptionalIntParam(query: URLSearchParams, key: string, min: number): number | undefined {
  const raw = query.get(key);
  if (raw === null || raw.trim() === '') return undefined;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min) {
    throw new HttpError(400, 'BAD_REQUEST', `Query parameter "${key}" must be an integer >= ${min}.`);
  }
  return value;
}

function toHttpError(err: unknown): HttpError {
  if (err instanceof HttpError) return err;
  if (typeof err === 'object' && err !== null) {
    const candidate = err as { status?: unknown; statusCode?: unknown; code?: unknown; message?: unknown };
    const status = typeof candidate.status === 'number' ? candidate.status : candidate.statusCode;
    if (typeof status === 'number' && status >= 400 && status < 600) {
      const code = typeof candidate.code === 'string' ? candidate.code : 'FACADE_ERROR';
      const msg = typeof candidate.message === 'string' ? candidate.message : 'Request failed.';
      return new HttpError(status, code, msg);
    }
  }
  const message = err instanceof Error ? err.message : 'Unexpected daemon server error.';
  if (/not found/i.test(message)) return new HttpError(404, 'NOT_FOUND', message);
  if (/conflict|already exists/i.test(message)) return new HttpError(409, 'CONFLICT', message);
  if (/invalid|required|must/i.test(message)) return new HttpError(400, 'BAD_REQUEST', message);
  return new HttpError(500, 'INTERNAL_ERROR', message);
}

function route(method: string, pathSpec: string, handler: RouteHandler): RouteDef {
  const paramNames: string[] = [];
  const regexBody = pathSpec.replace(/:([a-zA-Z0-9_]+)/g, (_, name: string) => {
    paramNames.push(name);
    return '([^/]+)';
  });
  return { method, pattern: new RegExp(`^${regexBody}$`), paramNames, handler };
}

function buildPartnerRoutes(facade: DaemonServiceFacade): RouteDef[] {
  return [
    route('GET', '/api/health', ({ res }) => sendJson(res, 200, { ok: true, data: facade.getHealth() })),
    route('GET', '/api/partners', ({ res }) => sendJson(res, 200, { ok: true, data: facade.listPartners() })),
    route('POST', '/api/partners/reload', async ({ res }) => sendJson(res, 200, { ok: true, data: await facade.reloadPartners() })),
    route('PATCH', '/api/partners/:partnerId/harness', async ({ req, res }, params) => {
      const body = parseSchema(UpdatePartnerHarnessSchema, await readJsonBody(req));
      sendJson(res, 200, { ok: true, data: await facade.setPartnerDefaultHarness(params.partnerId, body.harness) });
    }),
  ];
}

function normalizeTrajectoryHarness(raw: string | null): 'claude-code' | 'agy' {
  const trimmed = (raw ?? '').trim().toLowerCase();
  const normalized = trimmed === 'claude' ? 'claude-code' : trimmed === 'antigravity' ? 'agy' : trimmed;
  const parsed = HarnessIdSchema.safeParse(normalized);
  if (!parsed.success) throw new HttpError(400, 'BAD_REQUEST', 'Query parameter "harness" must be "claude-code" or "agy".');
  return parsed.data;
}

function listConversationMessages(facade: DaemonServiceFacade, conversationId: string, query: URLSearchParams): unknown {
  const rawThreadId = query.get('threadId');
  const threadId = rawThreadId && rawThreadId.length > 0 ? rawThreadId : null;
  const afterRowId = parseOptionalIntParam(query, 'afterRowId', 0);
  const beforeRowId = parseOptionalIntParam(query, 'beforeRowId', 1);
  const limit = parseOptionalIntParam(query, 'limit', 1);
  const latest = query.get('latest') === '1' || query.get('latest') === 'true';
  const paged = query.get('paged') === '1' || query.get('paged') === 'true';
  const store = (facade as FacadeWithStore).store;
  if ((beforeRowId !== undefined || latest || paged) && store) {
    return store.listMessagesPage({ conversationId, threadId, afterRowId, beforeRowId, latest, limit });
  }
  return facade.listMessages({ conversationId, threadId, afterRowId, limit });
}

function buildConversationRoutes(facade: DaemonServiceFacade): RouteDef[] {
  return [
    route('GET', '/api/conversations', ({ res, url }) => {
      const dedicatedPartnerId = url.searchParams.get('dedicatedPartnerId');
      const excludeDedicated = url.searchParams.get('excludeDedicated');
      let list = facade.listConversations();
      if (dedicatedPartnerId) list = list.filter((c) => c.dedicatedPartnerId === dedicatedPartnerId);
      else if (excludeDedicated === '1' || excludeDedicated === 'true') list = list.filter((c) => !c.dedicatedPartnerId);
      sendJson(res, 200, { ok: true, data: list });
    }),
    route('POST', '/api/conversations', async ({ req, res }) => {
      const input = parseSchema(CreateConversationInputSchema, applyCallerIdentityToCreateConversation(await readJsonBody(req), req.headers));
      let created = await facade.createConversation(input);
      const store = (facade as FacadeWithStore).store;
      if (input.dedicatedPartnerId !== undefined && created.dedicatedPartnerId !== (input.dedicatedPartnerId ?? null) && store) {
        store.setConversationDedicatedPartnerId(created.id, input.dedicatedPartnerId ?? null);
        created = facade.getConversation(created.id) ?? { ...created, dedicatedPartnerId: input.dedicatedPartnerId ?? null };
      }
      sendJson(res, 201, { ok: true, data: created });
    }),
    route('GET', '/api/conversations/:id', ({ res }, params) => {
      const conversation = facade.getConversation(params.id);
      if (!conversation) throw new HttpError(404, 'NOT_FOUND', `Conversation not found: ${params.id}`);
      sendJson(res, 200, { ok: true, data: { ...conversation, pendingPermissions: facade.listPendingPermissions(params.id) } });
    }),
    route('GET', '/api/conversations/:id/threads', ({ res }, params) => {
      sendJson(res, 200, { ok: true, data: facade.listThreads(params.id) });
    }),
    route('POST', '/api/conversations/:id/threads', async ({ req, res }, params) => {
      const input = parseSchema(CreateThreadInputSchema, mergeBodyWithId(await readJsonBody(req), params.id));
      sendJson(res, 201, { ok: true, data: facade.createThread(input) });
    }),
    route('GET', '/api/conversations/:id/messages', ({ res, url }, params) => {
      sendJson(res, 200, { ok: true, data: listConversationMessages(facade, params.id, url.searchParams) });
    }),
    route('POST', '/api/conversations/:id/messages', async ({ req, res }, params) => {
      const input = parseSchema(PostConversationMessageInputSchema, applyCallerIdentityToPostMessage(mergeBodyWithId(await readJsonBody(req), params.id), req.headers));
      sendJson(res, 200, { ok: true, data: await facade.postMessage(input) });
    }),
  ];
}

function buildTrajectoryRoutes(facade: DaemonServiceFacade, trajectoryReader: TrajectoryCacheReader): RouteDef[] {
  return [
    route('GET', '/api/messages/:id/trajectory', ({ res }, params) => {
      const store = (facade as FacadeWithStore).store;
      if (!store) throw new HttpError(501, 'NOT_IMPLEMENTED', 'Message trajectory store is unavailable.');
      const message = store.getMessageById(params.id);
      if (!message) throw new HttpError(404, 'NOT_FOUND', `Message not found: ${params.id}`);
      sendJson(res, 200, { ok: true, data: trajectoryReader.readMessageTrajectory(message) });
    }),
    route('GET', '/api/sessions/trajectory', ({ res, url }) => {
      const harness = normalizeTrajectoryHarness(url.searchParams.get('harness'));
      const externalSessionId = url.searchParams.get('externalSessionId')?.trim() ?? '';
      if (!externalSessionId) throw new HttpError(400, 'BAD_REQUEST', 'Query parameter "externalSessionId" is required.');
      const turnId = url.searchParams.get('turnId')?.trim() || undefined;
      sendJson(res, 200, { ok: true, data: trajectoryReader.readSessionTrajectory({ harness, externalSessionId, turnId }) });
    }),
  ];
}

function buildSessionAndHandoffRoutes(facade: DaemonServiceFacade): RouteDef[] {
  return [
    route('POST', '/api/sessions/:daemonSessionId/steer', async ({ req, res }, params) => {
      const body = parseSchema(SteerSessionBodySchema, await readJsonBody(req));
      sendJson(res, 200, { ok: true, data: await facade.steerSession(params.daemonSessionId, body.text ?? '', body.attachments) });
    }),
    route('POST', '/api/sessions/:daemonSessionId/abort', async ({ res }, params) => {
      await facade.abortSession(params.daemonSessionId);
      sendJson(res, 200, { ok: true, data: { aborted: true } });
    }),
    route('GET', '/api/permissions/pending', ({ res, url }) => {
      const rawConv = url.searchParams.get('conversationId');
      const conversationId = rawConv && rawConv.length > 0 ? rawConv : undefined;
      sendJson(res, 200, { ok: true, data: facade.listPendingPermissions(conversationId) });
    }),
    route('POST', '/api/permissions/:requestId/respond', async ({ req, res }, params) => {
      const body = parseSchema(RespondPermissionBodySchema, await readJsonBody(req));
      sendJson(res, 200, { ok: true, data: await facade.respondPermission(params.requestId, body) });
    }),
    route('POST', '/api/handoffs', async ({ req, res }) => {
      const input = parseSchema(CreateTaskHandoffInputSchema, await readJsonBody(req));
      sendJson(res, 201, { ok: true, data: await facade.createTaskHandoff(input) });
    }),
    route('GET', '/api/conversations/:id/handoffs', ({ res }, params) => {
      sendJson(res, 200, { ok: true, data: facade.listTaskHandoffs(params.id) });
    }),
  ];
}

function buildRoutineAndEventRoutes(facade: DaemonServiceFacade, sseHub: SseHub): RouteDef[] {
  return [
    route('GET', '/api/routines', ({ res }) => {
      sendJson(res, 200, { ok: true, data: facade.listRoutines() });
    }),
    route('POST', '/api/routines', async ({ req, res }) => {
      const input = parseSchema(CreateRoutineInputSchema, await readJsonBody(req));
      sendJson(res, 201, { ok: true, data: facade.createRoutine(input) });
    }),
    route('PATCH', '/api/routines/:id', async ({ req, res }, params) => {
      const patch = parseSchema(UpdateRoutineInputSchema, await readJsonBody(req));
      sendJson(res, 200, { ok: true, data: facade.updateRoutine(params.id, patch) });
    }),
    route('DELETE', '/api/routines/:id', ({ res }, params) => {
      sendJson(res, 200, { ok: true, data: { deleted: facade.deleteRoutine(params.id) } });
    }),
    route('POST', '/api/routines/:id/run', async ({ res }, params) => {
      sendJson(res, 200, { ok: true, data: await facade.triggerRoutineNow(params.id) });
    }),
    route('GET', '/api/events', ({ req, res, url }) => {
      parseOptionalIntParam(url.searchParams, 'afterSeq', 0);
      sseHub.handleStreamRequest(req, res, facade, url.searchParams);
    }),
  ];
}

function buildImportRoutes(facade: DaemonServiceFacade): RouteDef[] {
  return [
    route('GET', '/api/imports/scan', ({ res }) => sendJson(res, 200, { ok: true, data: facade.scanImports() })),
    route('POST', '/api/imports/execute', async ({ req, res }) => sendJson(res, 200, { ok: true, data: await facade.executeImport(parseSchema(ExecuteImportInputSchema, await readJsonBody(req))) })),
  ];
}

function matchRoute(
  routes: readonly RouteDef[],
  method: string,
  pathname: string,
): { handler: RouteHandler; params: RouteParams } | undefined {
  for (const candidate of routes) {
    if (candidate.method !== method) continue;
    const match = candidate.pattern.exec(pathname);
    if (!match) continue;
    const params: RouteParams = {};
    for (let i = 0; i < candidate.paramNames.length; i += 1) {
      try {
        params[candidate.paramNames[i]] = decodeURIComponent(match[i + 1]);
      } catch {
        throw new HttpError(400, 'BAD_REQUEST', 'Malformed URL path parameter.');
      }
    }
    return { handler: candidate.handler, params };
  }
  return undefined;
}

async function handleRequest(
  req: IncomingMessage,
  res: ServerResponse,
  routes: readonly RouteDef[],
  staticUiHandler: StaticUiHandler,
): Promise<void> {
  if (!isLoopbackHostHeader(req.headers.host)) {
    sendJson(res, 403, {
      ok: false,
      error: { code: 'FORBIDDEN_HOST', message: 'Forbidden Host header; loopback access only.' },
    });
    return;
  }

  applyCorsHeaders(req, res);
  if (req.method === 'OPTIONS') {
    res.statusCode = 204;
    res.end();
    return;
  }

  const method = req.method ?? 'GET';
  const url = new URL(req.url ?? '/', `http://${req.headers.host ?? '127.0.0.1'}`);
  const matched = matchRoute(routes, method, url.pathname);
  if (!matched) {
    if (staticUiHandler(req, res, url.pathname)) return;
    sendJson(res, 404, { ok: false, error: { code: 'NOT_FOUND', message: `Route not found: ${method} ${url.pathname}` } });
    return;
  }
  await matched.handler({ req, res, url } satisfies RouteRequestContext, matched.params);
}

function formatBaseUrl(host: string, port: number): string {
  const formattedHost = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
  return `http://${formattedHost}:${port}`;
}

async function listenHttpServer(
  httpServer: ReturnType<typeof createServer>,
  host: string,
  port: number,
): Promise<DaemonHttpServerAddress> {
  await new Promise<void>((resolve, reject) => {
    httpServer.once('error', reject);
    httpServer.listen(port, host, () => {
      httpServer.off('error', reject);
      resolve();
    });
  });
  const address = httpServer.address() as AddressInfo;
  return { host, port: address.port, baseUrl: formatBaseUrl(host, address.port) };
}

async function closeHttpServer(httpServer: ReturnType<typeof createServer>): Promise<void> {
  httpServer.closeIdleConnections?.();
  if (!httpServer.listening) return;
  await new Promise<void>((resolve, reject) => {
    httpServer.close((err) => (err ? reject(err) : resolve()));
  });
}

export function createDaemonHttpServer(facade: DaemonServiceFacade, options?: DaemonHttpServerOptions): DaemonHttpServer {
  const bindHost = options?.host ?? '127.0.0.1';
  if (!LOOPBACK_BIND_HOSTS.has(bindHost)) {
    throw new Error(`Daemon HTTP server must bind to a loopback host, received: ${bindHost}`);
  }
  const requestedPort = options?.port ?? 0;
  const closeFacadeOnStop = options?.closeFacadeOnStop ?? false;
  const sseHub = createSseHub({ keepaliveMs: options?.keepaliveMs });
  const staticUiHandler = createStaticUiHandler(options?.webUiDistDir);
  const trajectoryReader = new TrajectoryCacheReader({ roots: options?.importSourceRoots });
  const routeHelpers = { route, sendJson, readJsonBody, parseSchema };
  const routes: RouteDef[] = [
    ...buildPartnerRoutes(facade),
    ...buildSettingsAndPartnerCrudRoutes(facade, routeHelpers),
    ...buildEnginesModelsAndRuntimeRoutes(facade, routeHelpers),
    ...buildCapabilityRoutes(facade, routeHelpers),
    ...buildBlackboardRoutes(facade, routeHelpers),
    ...buildWorkspaceFileRoutes(facade, routeHelpers),
    ...buildSubagentSessionRoutes(facade, routeHelpers, { claudeProjectsDir: options?.importSourceRoots?.claudeProjectsDir }),
    ...buildManagedHarnessRoutes(facade, routeHelpers),
    ...buildHistoryAndQueueRoutes(facade, routeHelpers),
    ...buildConversationRoutes(facade),
    ...buildTrajectoryRoutes(facade, trajectoryReader),
    ...buildSessionAndHandoffRoutes(facade),
    ...buildRoutineAndEventRoutes(facade, sseHub),
    ...buildImportRoutes(facade),
    ...buildMbotMcpRoutes(facade, routeHelpers),
  ];
  const httpServer = createServer((req, res) => {
    void handleRequest(req, res, routes, staticUiHandler).catch((err: unknown) => {
      const httpErr = toHttpError(err);
      sendJson(res, httpErr.status, { ok: false, error: { code: httpErr.code, message: httpErr.message } });
    });
  });
  let boundAddress: DaemonHttpServerAddress | undefined;

  return {
    async start() {
      if (!boundAddress) boundAddress = await listenHttpServer(httpServer, bindHost, requestedPort);
      return boundAddress;
    },
    async stop() {
      sseHub.closeAllClients();
      await closeHttpServer(httpServer);
      boundAddress = undefined;
      if (closeFacadeOnStop) await facade.close();
    },
  };
}
