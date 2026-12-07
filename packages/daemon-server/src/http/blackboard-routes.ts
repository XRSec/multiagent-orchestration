/**
 * Purpose: HTTP REST route builders for SQLite Group Blackboard inspection, digests, transactions, and session ID resolution.
 * Context: Exposes /api/conversations/:id/blackboard*, /api/blackboard/transactions, /api/conversations/:id/sessions, and /api/sessions/resolve/:externalSessionId.
 * Exports/Usage: Export buildBlackboardRoutes from './blackboard-routes.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), node:sqlite, zod, ../blackboard/index.ts, ../contracts.ts, and ./settings-partner-routes.ts.
 */
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import {
  BlackboardTransactionDispatcher,
  EpochStore,
  GroupBlackboardStore,
  SessionIdResolver,
  type DigestPatch,
  type DigestScopeType,
  type DigestStatus,
} from '../blackboard/index.ts';
import {
  CompactBlackboardBodySchema,
  CreateBlackboardDigestBodySchema,
  PatchBlackboardDigestBodySchema,
  SetDistillModeInputSchema,
  SideQuestionInputSchema,
  type DaemonServiceFacade,
} from '../contracts.ts';
import type { HttpRouteHelpers, RouteDef } from './settings-partner-routes.ts';

interface FacadeWithBlackboardInternals extends DaemonServiceFacade {
  readonly blackboardStore?: GroupBlackboardStore;
  readonly store?: { readonly db?: DatabaseSync };
  readonly db?: DatabaseSync;
  readonly sessionIdResolver?: SessionIdResolver;
  readonly transactionDispatcher?: BlackboardTransactionDispatcher;
}

interface ResolvedBlackboardServices {
  readonly resolver: SessionIdResolver;
  readonly dispatcher: BlackboardTransactionDispatcher;
}

const BlackboardTransactionBodySchema = z.object({
  conversationId: z.string().trim().min(1),
  sender: z.object({
    kind: z.enum(['user', 'partner', 'system']),
    id: z.string().trim().min(1),
  }),
  content: z.string().trim().min(1),
  rawMessageId: z.string().min(1).nullable().optional(),
  cwd: z.string().min(1).nullable().optional(),
  sessionRole: z.string().min(1).optional(),
  externalSessionId: z.string().min(1).nullable().optional(),
  harness: z.string().min(1).nullable().optional(),
  toolFootprint: z.string().min(1).nullable().optional(),
});

const servicesCache = new WeakMap<DaemonServiceFacade, ResolvedBlackboardServices>();

function getBlackboardServices(facade: DaemonServiceFacade): ResolvedBlackboardServices {
  const cached = servicesCache.get(facade);
  if (cached) return cached;

  const internal = facade as FacadeWithBlackboardInternals;
  const db = internal.blackboardStore?.db ?? internal.store?.db ?? internal.db;
  if (!db) {
    throw Object.assign(new Error('Blackboard database is unavailable on this daemon facade.'), {
      status: 501,
      code: 'NOT_IMPLEMENTED',
    });
  }

  const bbStore = internal.blackboardStore ?? new GroupBlackboardStore(db);
  const services: ResolvedBlackboardServices = {
    resolver: internal.sessionIdResolver ?? new SessionIdResolver(db),
    dispatcher:
      internal.transactionDispatcher ??
      new BlackboardTransactionDispatcher({ store: bbStore, epochStore: new EpochStore(db) }),
  };
  servicesCache.set(facade, services);
  return services;
}

function resolveBlackboardStore(facade: DaemonServiceFacade): GroupBlackboardStore | undefined {
  const internal = facade as FacadeWithBlackboardInternals;
  if (internal.blackboardStore) return internal.blackboardStore;
  const db = internal.store?.db ?? internal.db;
  return db ? new GroupBlackboardStore(db) : undefined;
}

function parseOptionalScopeType(raw: string | null): DigestScopeType | undefined {
  if (!raw || !raw.trim()) return undefined;
  const val = raw.trim();
  if (val === 'global' || val === 'workspace' || val === 'group') return val;
  throw new Error(`Query parameter "scopeType" must be global, workspace, or group.`);
}

function parseOptionalDigestStatus(raw: string | null): DigestStatus | 'all' | undefined {
  if (!raw || !raw.trim()) return undefined;
  const val = raw.trim();
  if (val === 'active' || val === 'superseded' || val === 'revoked' || val === 'all') return val;
  throw new Error(`Query parameter "status" must be active, superseded, revoked, or all.`);
}

function parseOptionalInt(query: URLSearchParams, key: string, min: number): number | undefined {
  const raw = query.get(key);
  if (raw === null || raw.trim() === '') return undefined;
  const val = Number(raw);
  if (!Number.isInteger(val) || val < min) {
    throw new Error(`Query parameter "${key}" must be an integer >= ${min}.`);
  }
  return val;
}

function readBlackboardWithWorkspace(facade: DaemonServiceFacade, conversationId: string, workspaceRoot?: string) {
  const snapshot = facade.getConversationBlackboard(conversationId);
  if (!workspaceRoot && snapshot.digests.workspace !== undefined) return snapshot;
  const bbStore = resolveBlackboardStore(facade);
  if (!bbStore) return snapshot;
  const workspace = bbStore.listDigests({ conversationId, workspaceRoot, scopeType: 'workspace', status: 'active' });
  return { ...snapshot, digests: { ...snapshot.digests, workspace } };
}

function queryBlackboardDigests(facade: DaemonServiceFacade, conversationId: string, query: URLSearchParams) {
  const scopeType = parseOptionalScopeType(query.get('scopeType'));
  const status = parseOptionalDigestStatus(query.get('status'));
  const workspaceRoot = query.get('workspaceRoot')?.trim() || undefined;
  const includeGlobal = query.get('includeGlobal') !== 'false';
  const includeWorkspace = query.get('includeWorkspace') !== 'false';
  const bbStore = resolveBlackboardStore(facade);
  if (bbStore) {
    facade.getConversationBlackboard(conversationId);
    return bbStore.listDigests({ conversationId, workspaceRoot, scopeType, status, includeGlobal, includeWorkspace });
  }
  const snap = facade.getConversationBlackboard(conversationId);
  const combined = [...snap.digests.global, ...(snap.digests.workspace ?? []), ...snap.digests.group];
  return scopeType ? combined.filter((d) => d.scopeType === scopeType) : combined;
}

function executeCreateDigest(
  facade: DaemonServiceFacade,
  conversationId: string,
  body: z.input<typeof CreateBlackboardDigestBodySchema>,
) {
  const bbStore = body.workspaceRoot ? resolveBlackboardStore(facade) : undefined;
  if (bbStore && body.workspaceRoot) {
    facade.getConversationBlackboard(conversationId);
    const patch: DigestPatch = {
      op: 'ADD',
      scopeType: body.scopeType ?? 'group',
      ...(body.prefix ? { prefix: body.prefix } : {}),
      ...(body.keyId ? { keyId: body.keyId } : {}),
      workspaceRoot: body.workspaceRoot,
      content: body.content,
    };
    return bbStore.applyDigestPatches(conversationId, [patch]);
  }
  return facade.createBlackboardDigest({
    conversationId,
    scopeType: body.scopeType ?? 'group',
    prefix: body.prefix,
    keyId: body.keyId,
    workspaceRoot: body.workspaceRoot,
    content: body.content,
  });
}

function executePatchDigest(
  facade: DaemonServiceFacade,
  conversationId: string,
  keyId: string,
  body: z.input<typeof PatchBlackboardDigestBodySchema>,
) {
  const bbStore = body.workspaceRoot ? resolveBlackboardStore(facade) : undefined;
  if (bbStore && body.workspaceRoot) {
    facade.getConversationBlackboard(conversationId);
    const patch: DigestPatch = body.op === 'REVOKE'
      ? { op: 'REVOKE', targetKeyId: keyId, ...(body.scopeType ? { scopeType: body.scopeType } : {}), workspaceRoot: body.workspaceRoot }
      : {
          op: 'SUPERSEDE',
          targetKeyId: keyId,
          content: body.content ?? '',
          ...(body.scopeType ? { scopeType: body.scopeType } : {}),
          ...(body.newKeyId ? { newKeyId: body.newKeyId } : {}),
          workspaceRoot: body.workspaceRoot,
        };
    return bbStore.applyDigestPatches(conversationId, [patch]);
  }
  return facade.patchBlackboardDigest({
    conversationId, keyId, op: body.op, scopeType: body.scopeType,
    newKeyId: body.newKeyId, workspaceRoot: body.workspaceRoot, content: body.content,
  });
}

function buildConversationBlackboardRoutes(
  facade: DaemonServiceFacade,
  helpers: HttpRouteHelpers,
): RouteDef[] {
  const { route, sendJson, readJsonBody, parseSchema } = helpers;
  return [
    route('GET', '/api/conversations/:id/blackboard', ({ res, url }, params) => {
      const workspaceRoot = url.searchParams.get('workspaceRoot')?.trim() || undefined;
      sendJson(res, 200, { ok: true, data: readBlackboardWithWorkspace(facade, params.id, workspaceRoot) });
    }),
    route('GET', '/api/conversations/:id/companion', ({ res }, params) => {
      sendJson(res, 200, { ok: true, data: facade.getConversationCompanionSnapshot(params.id) });
    }),
    route('GET', '/api/conversations/:id/expert-runtime', ({ res }, params) => {
      sendJson(res, 200, { ok: true, data: facade.getConversationExpertRuntime(params.id) });
    }),
    route('POST', '/api/conversations/:id/btw', async ({ req, res }, params) => {
      const body = parseSchema(SideQuestionInputSchema, await readJsonBody(req));
      sendJson(res, 200, { ok: true, data: await facade.askSideQuestion(params.id, body) });
    }),
    route('PATCH', '/api/conversations/:id/distill-mode', async ({ req, res }, params) => {
      const body = parseSchema(SetDistillModeInputSchema, await readJsonBody(req));
      const result = await facade.setConversationDistillMode(params.id, { distillMode: body.distillMode, manual: body.manual ?? true });
      sendJson(res, 200, { ok: true, data: result });
    }),
    route('GET', '/api/conversations/:id/blackboard/entries', ({ res, url }, params) => {
      const beforeSeq = parseOptionalInt(url.searchParams, 'beforeSeq', 1);
      const limit = parseOptionalInt(url.searchParams, 'limit', 1);
      const includeArchived = url.searchParams.get('includeArchived') === 'true';
      sendJson(res, 200, { ok: true, data: facade.pageBlackboardEntries({ conversationId: params.id, beforeSeq, limit, includeArchived }) });
    }),
  ];
}

function buildBlackboardDigestRoutes(
  facade: DaemonServiceFacade,
  helpers: HttpRouteHelpers,
): RouteDef[] {
  const { route, sendJson, readJsonBody, parseSchema } = helpers;
  return [
    route('GET', '/api/conversations/:id/blackboard/digests', ({ res, url }, params) => {
      sendJson(res, 200, { ok: true, data: queryBlackboardDigests(facade, params.id, url.searchParams) });
    }),
    route('POST', '/api/conversations/:id/blackboard/digests', async ({ req, res }, params) => {
      const body = parseSchema(CreateBlackboardDigestBodySchema, await readJsonBody(req));
      sendJson(res, 201, { ok: true, data: executeCreateDigest(facade, params.id, body) });
    }),
    route('PATCH', '/api/conversations/:id/blackboard/digests/:keyId', async ({ req, res }, params) => {
      const body = parseSchema(PatchBlackboardDigestBodySchema, await readJsonBody(req));
      sendJson(res, 200, { ok: true, data: executePatchDigest(facade, params.id, params.keyId, body) });
    }),
    route('POST', '/api/conversations/:id/blackboard/compact', async ({ req, res }, params) => {
      const body = parseSchema(CompactBlackboardBodySchema, await readJsonBody(req));
      sendJson(res, 200, { ok: true, data: await facade.compactConversationBlackboard(params.id, { force: body.force ?? true }) });
    }),
  ];
}

function buildTransactionAndSessionRoutes(
  facade: DaemonServiceFacade,
  helpers: HttpRouteHelpers,
): RouteDef[] {
  const { route, sendJson, readJsonBody, parseSchema } = helpers;
  return [
    route('POST', '/api/blackboard/transactions', async ({ req, res }) => {
      const body = parseSchema(BlackboardTransactionBodySchema, await readJsonBody(req));
      const { dispatcher } = getBlackboardServices(facade);
      const result = await dispatcher.dispatch(body);
      sendJson(res, result.accepted ? 201 : 200, { ok: true, data: result });
    }),
    route('GET', '/api/conversations/:id/sessions', ({ res }, params) => {
      const { resolver } = getBlackboardServices(facade);
      const sessions = resolver.resolveConversationSessions(params.id);
      sendJson(res, 200, { ok: true, data: { conversationId: params.id, sessions } });
    }),
    route('GET', '/api/sessions/resolve/:externalSessionId', ({ res }, params) => {
      const { resolver } = getBlackboardServices(facade);
      const session = resolver.resolveByExternalSessionId(params.externalSessionId);
      if (!session) {
        sendJson(res, 404, {
          ok: false,
          error: {
            code: 'NOT_FOUND',
            message: `Session not found for externalSessionId: ${params.externalSessionId}`,
          },
        });
        return;
      }
      sendJson(res, 200, { ok: true, data: { session } });
    }),
  ];
}

export function buildBlackboardRoutes(
  facade: DaemonServiceFacade,
  helpers: HttpRouteHelpers,
): RouteDef[] {
  return [
    ...buildConversationBlackboardRoutes(facade, helpers),
    ...buildBlackboardDigestRoutes(facade, helpers),
    ...buildTransactionAndSessionRoutes(facade, helpers),
  ];
}
