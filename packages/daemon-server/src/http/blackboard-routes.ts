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
  parseFieldsQueryParam,
  projectBlackboardPayload,
} from '../blackboard/blackboard-projection.ts';
import {
  AffairRevisionConflictError,
  AffairRoleForbiddenError,
} from '../blackboard/group-affairs-store.ts';
import type { BlackboardProjectionPreset } from '../blackboard/workflow-types.ts';
import { BoardCrossCwdForbiddenError } from '../orchestrator/workflow-blackboard-service.ts';
import {
  CompactBlackboardBodySchema,
  CreateBlackboardDigestBodySchema,
  PatchBlackboardDigestBodySchema,
  SetDistillModeInputSchema,
  SideQuestionInputSchema,
  type DaemonServiceFacade,
} from '../contracts.ts';
import type { HttpRouteHelpers, RouteDef } from './settings-partner-routes.ts';
import { buildBtwStreamRoute } from './btw-stream-route.ts';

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
  threadId: z.string().trim().min(1).nullable().optional(),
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

const DeliverableReceiptBodySchema = z.object({
  actorId: z.string().trim().min(1),
  runId: z.string().nullable().optional(),
  summary: z.string().trim().min(1),
  files: z.array(z.string()),
  checks: z.array(z.string()),
  unresolvedRisks: z.array(z.string()).optional(),
  recordedAt: z.string(),
});

const VerificationEvidenceBodySchema = z.object({
  verifierId: z.string().trim().min(1),
  verdict: z.enum(['passed', 'failed']),
  summary: z.string().trim().min(1),
  checks: z.array(z.string()),
  failedCriteria: z.array(z.string()).optional(),
  recordedAt: z.string(),
});

const PatchAffairsBodySchema = z.object({
  patches: z
    .array(
      z.object({
        action: z.enum(['ADD', 'UPDATE', 'DONE', 'DROP']),
        affairKey: z.string().trim().min(1).optional(),
        status: z.enum(['todo', 'in_progress', 'awaiting_verify', 'done', 'dropped']).optional(),
        title: z.string().trim().min(1).optional(),
        outcome: z.string().nullable().optional(),
        owner: z.string().nullable().optional(),
        assignee: z.string().nullable().optional(),
        workflowRunId: z.string().nullable().optional(),
        stage: z.string().nullable().optional(),
        dependsOn: z.array(z.string()).optional(),
        fromEntries: z.array(z.string()).optional(),
        files: z.array(z.string()).optional(),
        expectedRevision: z.number().int().min(1).optional(),
        actorRole: z.enum(['companion', 'lead', 'worker', 'verifier', 'admin']).optional(),
        verdict: z.enum(['pending', 'passed', 'failed']).optional(),
        deliverable: DeliverableReceiptBodySchema.optional(),
        evidence: VerificationEvidenceBodySchema.optional(),
      }),
    )
    .min(1)
    .max(12),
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

function parseOptionalPreset(raw: string | null): BlackboardProjectionPreset | undefined {
  if (!raw || !raw.trim()) return undefined;
  const val = raw.trim();
  if (val === 'compact' || val === 'affairs_only' || val === 'worker_brief' || val === 'verifier_audit' || val === 'distiller' || val === 'full') return val;
  throw new Error('Query parameter "preset" must be compact, affairs_only, worker_brief, verifier_audit, distiller, or full.');
}

function requireWorkflowBlackboard(facade: DaemonServiceFacade) {
  if (!facade.workflowBlackboard) {
    throw Object.assign(new Error('Workflow & affairs blackboard is unavailable on this daemon facade.'), {
      status: 501,
      code: 'NOT_IMPLEMENTED',
    });
  }
  return facade.workflowBlackboard;
}

function enrichBlackboardSnapshot<T extends { affairs?: unknown; workflow?: unknown }>(
  facade: DaemonServiceFacade,
  conversationId: string,
  snapshot: T,
): T {
  const wb = facade.workflowBlackboard;
  if (!wb) return snapshot;
  const next: Record<string, unknown> = { ...snapshot };
  if (snapshot.affairs === undefined && typeof wb.getConversationAffairs === 'function') {
    next.affairs = wb.getConversationAffairs(conversationId);
  }
  if (snapshot.workflow === undefined && typeof wb.getConversationWorkflow === 'function') {
    next.workflow = wb.getConversationWorkflow(conversationId);
  }
  return next as T;
}

const FORBIDDEN_ERROR_RULES = [
  { ctor: AffairRoleForbiddenError, code: 'AFFAIR_ROLE_FORBIDDEN' },
  { ctor: BoardCrossCwdForbiddenError, code: 'BOARD_CROSS_CWD_FORBIDDEN' },
] as const;

function extractErrorDetails(err: unknown): { message: string; code?: unknown; latestRecord?: unknown } {
  const rec = err && typeof err === 'object' ? (err as { code?: unknown; latestRecord?: unknown; message?: unknown }) : null;
  const message = err instanceof Error ? err.message : typeof rec?.message === 'string' ? rec.message : 'Request failed.';
  return { message, code: rec?.code, latestRecord: rec?.latestRecord };
}

function handleBlackboardRouteError(sendJson: HttpRouteHelpers['sendJson'], res: Parameters<HttpRouteHelpers['sendJson']>[0], err: unknown): boolean {
  const { message, code, latestRecord: recLatest } = extractErrorDetails(err);
  if (err instanceof AffairRevisionConflictError || code === 'REVISION_CONFLICT' || message.includes('[REVISION_CONFLICT]')) {
    const latestRecord = err instanceof AffairRevisionConflictError ? err.latestRecord : recLatest;
    const conflictField = err instanceof AffairRevisionConflictError ? err.conflictField : undefined;
    sendJson(res, 409, {
      ok: false,
      error: message,
      code: 'REVISION_CONFLICT',
      ...(conflictField ? { conflictField } : {}),
      latestRecord,
    });
    return true;
  }
  const forbidden = FORBIDDEN_ERROR_RULES.find((rule) => err instanceof rule.ctor || code === rule.code);
  if (forbidden) {
    sendJson(res, 403, { ok: false, error: message, code: forbidden.code });
    return true;
  }
  return false;
}

const optQueryStr = (query: URLSearchParams, key: string): string | undefined => query.get(key)?.trim() || undefined;

function parseBlackboardReadQuery(query: URLSearchParams) {
  const fields = parseFieldsQueryParam(query.get('fields'));
  const excludeFields = parseFieldsQueryParam(query.get('excludeFields'));
  const preset = parseOptionalPreset(query.get('preset'));
  const entryLimit = parseOptionalInt(query, 'entryLimit', 1);
  const callerConversationId = optQueryStr(query, 'callerConversationId');
  const hasFilter = [fields, excludeFields, preset, entryLimit, callerConversationId].some((v) => v !== undefined);
  return {
    workspaceRoot: optQueryStr(query, 'workspaceRoot'),
    fields,
    excludeFields,
    preset,
    entryLimit,
    callerConversationId,
    callerPartnerId: optQueryStr(query, 'callerPartnerId'),
    callerCwd: optQueryStr(query, 'callerCwd'),
    hasFilter,
  };
}

function readBlackboardResponse(facade: DaemonServiceFacade, conversationId: string, query: URLSearchParams) {
  const q = parseBlackboardReadQuery(query);
  const readFiltered = facade.workflowBlackboard?.readBlackboardFiltered;
  if (q.hasFilter && typeof readFiltered === 'function') {
    return readFiltered.call(facade.workflowBlackboard, {
      conversationId,
      fields: q.fields,
      excludeFields: q.excludeFields,
      preset: q.preset,
      entryLimit: q.entryLimit,
      ...(q.callerConversationId ? { callerConversationId: q.callerConversationId } : {}),
      ...(q.callerPartnerId ? { callerPartnerId: q.callerPartnerId } : {}),
      ...(q.callerCwd ? { callerCwd: q.callerCwd } : {}),
    });
  }
  const enriched = enrichBlackboardSnapshot(facade, conversationId, readBlackboardWithWorkspace(facade, conversationId, q.workspaceRoot));
  if (!q.hasFilter) return enriched;
  const limited = q.entryLimit !== undefined ? { ...enriched, entries: enriched.entries.slice(-q.entryLimit) } : enriched;
  return projectBlackboardPayload(limited as unknown as Record<string, unknown>, {
    fields: q.fields,
    excludeFields: q.excludeFields,
    preset: q.preset,
  });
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
      try {
        sendJson(res, 200, { ok: true, data: readBlackboardResponse(facade, params.id, url.searchParams) });
      } catch (err) {
        if (!handleBlackboardRouteError(sendJson, res, err)) throw err;
      }
    }),
    route('GET', '/api/conversations/:id/blackboard/affairs', ({ res }, params) => {
      const affairs = requireWorkflowBlackboard(facade).getConversationAffairs(params.id);
      sendJson(res, 200, { ok: true, data: { conversationId: params.id, affairs } });
    }),
    route('POST', '/api/conversations/:id/blackboard/affairs/patch', async ({ req, res }, params) => {
      try {
        const body = parseSchema(PatchAffairsBodySchema, await readJsonBody(req));
        const result = requireWorkflowBlackboard(facade).patchConversationAffairs(params.id, body.patches);
        sendJson(res, 200, { ok: true, data: { conversationId: params.id, affairs: result.affairs, applied: result.applied } });
      } catch (err) {
        if (!handleBlackboardRouteError(sendJson, res, err)) throw err;
      }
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
    buildBtwStreamRoute(facade, helpers),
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
