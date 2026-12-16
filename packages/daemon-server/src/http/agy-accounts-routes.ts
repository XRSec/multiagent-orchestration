/**
 * Purpose: HTTP REST route builders for Track T28 multi-Antigravity account pool management and browser login.
 * Context: Mounted under /api/engines/antigravity/* via buildEnginesModelsAndRuntimeRoutes to keep daemon-http-server.ts compact.
 * Exports/Usage: Export buildAgyAccountsRoutes from './agy-accounts-routes.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), ../contracts.ts, and ./settings-partner-routes.ts.
 */
import {
  ImportAgyTokensBodySchema,
  ImportLocalAgyAccountsBodySchema,
  ReorderAgyAccountsBodySchema,
  StartAgyBrowserLoginBodySchema,
  StartAgyHeadlessLoginBodySchema,
  SubmitAgyHeadlessLoginCodeBodySchema,
  UpdateAgyAccountBodySchema,
  UpdateAgyAllocationsBodySchema,
  UpdateAgyPoolBodySchema,
  type AgyAccountLogoutResult,
  type AgyHeadlessLoginCompleteResult,
  type AgyHeadlessLoginStartResult,
  type AntigravityAccountsSnapshot,
  type DaemonServiceFacade,
  type UpdateAgyAllocationsInput,
} from '../contracts.ts';
import type { EngineService } from '../engines/engine-service.ts';
import type { HttpRouteHelpers, RouteDef } from './settings-partner-routes.ts';

type AgyAccountBaseOps = Pick<
  EngineService,
  | 'getAgyAccountsSnapshot'
  | 'importAgyTokens'
  | 'importLocalAgyAccounts'
  | 'startAgyBrowserLogin'
  | 'cancelAgyBrowserLogin'
  | 'updateAgyAccount'
  | 'deleteAgyAccount'
  | 'updateAgyPoolStrategy'
  | 'refreshAgyAccountUsage'
>;

type AgyAccountOps = AgyAccountBaseOps & {
  updateAllocations: (input: UpdateAgyAllocationsInput) => AntigravityAccountsSnapshot;
  startAgyHeadlessLogin: (input?: { label?: string; timeoutMs?: number }) => Promise<AgyHeadlessLoginStartResult>;
  completeAgyHeadlessLogin: (input: { sessionId?: string; code: string }) => Promise<AgyHeadlessLoginCompleteResult>;
  cancelAgyHeadlessLogin: () => { cancelled: boolean; snapshot: AntigravityAccountsSnapshot };
  logoutAgyAccount: (id: string) => Promise<AgyAccountLogoutResult>;
  reorderAgyAccounts: (orderedIds: readonly string[]) => AntigravityAccountsSnapshot;
};

type AgyAccountOpsCandidate = Partial<AgyAccountOps> & {
  engineService?: EngineService;
};

function createUnavailablePoolError(): Error {
  return Object.assign(new Error('Antigravity account pool is unavailable on this daemon facade.'), {
    status: 501,
    code: 'NOT_IMPLEMENTED',
  });
}

function resolveAllocationUpdater(
  target: AgyAccountBaseOps & { updateAllocations?: AgyAccountOps['updateAllocations'] },
  engineService?: EngineService,
): AgyAccountOps['updateAllocations'] {
  if (typeof target.updateAllocations === 'function') {
    return (input) => target.updateAllocations!(input);
  }
  const poolHost = engineService ?? (target as Partial<EngineService>);
  if (poolHost.agyAccountPool && poolHost.agyBrowserLogin) {
    return (input) => poolHost.agyAccountPool!.updateAllocations(input, poolHost.agyBrowserLogin!.getStatus());
  }
  return () => {
    throw createUnavailablePoolError();
  };
}

function resolveOptionalOp<T extends (...args: never[]) => unknown>(
  target: Record<string, unknown>,
  engineService: EngineService | undefined,
  key: string,
): T {
  if (typeof target[key] === 'function') {
    return ((...args: unknown[]) => (target[key] as (...a: unknown[]) => unknown)(...args)) as unknown as T;
  }
  const esRec = engineService as unknown as Record<string, unknown> | undefined;
  if (esRec && typeof esRec[key] === 'function') {
    return ((...args: unknown[]) => (esRec[key] as (...a: unknown[]) => unknown).apply(engineService, args)) as unknown as T;
  }
  return (() => {
    throw createUnavailablePoolError();
  }) as unknown as T;
}

function bindAgyOps(
  target: AgyAccountBaseOps & Partial<AgyAccountOps>,
  engineService?: EngineService,
): AgyAccountOps {
  const rec = target as unknown as Record<string, unknown>;
  return {
    getAgyAccountsSnapshot: () => target.getAgyAccountsSnapshot(),
    importAgyTokens: (input) => target.importAgyTokens(input),
    importLocalAgyAccounts: (input) => target.importLocalAgyAccounts(input),
    startAgyBrowserLogin: (input) => target.startAgyBrowserLogin(input),
    cancelAgyBrowserLogin: () => target.cancelAgyBrowserLogin(),
    updateAgyAccount: (id, patch) => target.updateAgyAccount(id, patch),
    deleteAgyAccount: (id) => target.deleteAgyAccount(id),
    updateAgyPoolStrategy: (strategy) => target.updateAgyPoolStrategy(strategy),
    refreshAgyAccountUsage: (id, options) => target.refreshAgyAccountUsage(id, options),
    updateAllocations: resolveAllocationUpdater(target, engineService),
    startAgyHeadlessLogin: resolveOptionalOp(rec, engineService, 'startAgyHeadlessLogin'),
    completeAgyHeadlessLogin: resolveOptionalOp(rec, engineService, 'completeAgyHeadlessLogin'),
    cancelAgyHeadlessLogin: resolveOptionalOp(rec, engineService, 'cancelAgyHeadlessLogin'),
    logoutAgyAccount: resolveOptionalOp(rec, engineService, 'logoutAgyAccount'),
    reorderAgyAccounts: resolveOptionalOp(rec, engineService, 'reorderAgyAccounts'),
  };
}

function resolveAgyAccountOps(facade: DaemonServiceFacade): AgyAccountOps {
  const candidate = facade as AgyAccountOpsCandidate;
  if (typeof candidate.getAgyAccountsSnapshot === 'function') {
    return bindAgyOps(candidate as AgyAccountBaseOps & { updateAllocations?: AgyAccountOps['updateAllocations'] }, candidate.engineService);
  }
  if (candidate.engineService) {
    return bindAgyOps(candidate.engineService, candidate.engineService);
  }
  throw createUnavailablePoolError();
}

function buildAgyAccountCrudRoutes(
  facade: DaemonServiceFacade,
  helpers: HttpRouteHelpers,
): RouteDef[] {
  const { route, sendJson, readJsonBody, parseSchema } = helpers;
  return [
    route('GET', '/api/engines/antigravity/accounts', ({ res }) => {
      sendJson(res, 200, { ok: true, data: resolveAgyAccountOps(facade).getAgyAccountsSnapshot() });
    }),
    route('POST', '/api/engines/antigravity/accounts/import-token', async ({ req, res }) => {
      const input = parseSchema(ImportAgyTokensBodySchema, await readJsonBody(req));
      sendJson(res, 200, { ok: true, data: await resolveAgyAccountOps(facade).importAgyTokens(input) });
    }),
    route('POST', '/api/engines/antigravity/accounts/import-local', async ({ req, res }) => {
      const input = parseSchema(ImportLocalAgyAccountsBodySchema, await readJsonBody(req));
      sendJson(res, 200, { ok: true, data: await resolveAgyAccountOps(facade).importLocalAgyAccounts(input) });
    }),
    route('PUT', '/api/engines/antigravity/accounts/order', async ({ req, res }) => {
      const body = parseSchema(ReorderAgyAccountsBodySchema, await readJsonBody(req));
      const snapshot = resolveAgyAccountOps(facade).reorderAgyAccounts(body.orderedIds);
      sendJson(res, 200, { ok: true, data: snapshot, snapshot });
    }),
    route('PATCH', '/api/engines/antigravity/accounts/:id', async ({ req, res }, params) => {
      const patch = parseSchema(UpdateAgyAccountBodySchema, await readJsonBody(req));
      sendJson(res, 200, { ok: true, data: resolveAgyAccountOps(facade).updateAgyAccount(params.id, patch) });
    }),
    route('DELETE', '/api/engines/antigravity/accounts/:id', ({ res }, params) => {
      sendJson(res, 200, { ok: true, data: resolveAgyAccountOps(facade).deleteAgyAccount(params.id) });
    }),
  ];
}

function buildAgyPoolAndLoginRoutes(
  facade: DaemonServiceFacade,
  helpers: HttpRouteHelpers,
): RouteDef[] {
  const { route, sendJson, readJsonBody, parseSchema } = helpers;
  return [
    route('POST', '/api/engines/antigravity/accounts/login/headless/start', async ({ req, res }) => {
      const input = parseSchema(StartAgyHeadlessLoginBodySchema, await readJsonBody(req));
      sendJson(res, 200, { ok: true, data: await resolveAgyAccountOps(facade).startAgyHeadlessLogin(input) });
    }),
    route('POST', '/api/engines/antigravity/accounts/login/headless/complete', async ({ req, res }) => {
      const input = parseSchema(SubmitAgyHeadlessLoginCodeBodySchema, await readJsonBody(req));
      sendJson(res, 200, { ok: true, data: await resolveAgyAccountOps(facade).completeAgyHeadlessLogin(input) });
    }),
    route('POST', '/api/engines/antigravity/accounts/login/headless/cancel', ({ res }) => {
      sendJson(res, 200, { ok: true, data: resolveAgyAccountOps(facade).cancelAgyHeadlessLogin() });
    }),
    route('POST', '/api/engines/antigravity/accounts/login/cancel', ({ res }) => {
      sendJson(res, 200, { ok: true, data: resolveAgyAccountOps(facade).cancelAgyBrowserLogin() });
    }),
    route('POST', '/api/engines/antigravity/accounts/login', async ({ req, res }) => {
      const input = parseSchema(StartAgyBrowserLoginBodySchema, await readJsonBody(req));
      sendJson(res, 200, { ok: true, data: await resolveAgyAccountOps(facade).startAgyBrowserLogin(input) });
    }),
    route('POST', '/api/engines/antigravity/accounts/:id/logout', async ({ res }, params) => {
      sendJson(res, 200, { ok: true, data: await resolveAgyAccountOps(facade).logoutAgyAccount(params.id) });
    }),
    route('PATCH', '/api/engines/antigravity/pool', async ({ req, res }) => {
      const body = parseSchema(UpdateAgyPoolBodySchema, await readJsonBody(req));
      sendJson(res, 200, { ok: true, data: resolveAgyAccountOps(facade).updateAgyPoolStrategy(body.strategy) });
    }),
    route('PUT', '/api/engines/antigravity/allocations', async ({ req, res }) => {
      const body = parseSchema(UpdateAgyAllocationsBodySchema, await readJsonBody(req));
      const snapshot = resolveAgyAccountOps(facade).updateAllocations(body);
      sendJson(res, 200, { ok: true, data: snapshot, snapshot });
    }),
    ...(['refresh-usage', 'usage', 'refresh'] as const).map((suffix) =>
      route('POST', `/api/engines/antigravity/accounts/:id/${suffix}`, async ({ res, url }, params) => {
        const force = url.searchParams.get('force') !== 'false';
        sendJson(res, 200, { ok: true, data: await resolveAgyAccountOps(facade).refreshAgyAccountUsage(params.id, { force }) });
      }),
    ),
  ];
}

export function buildAgyAccountsRoutes(
  facade: DaemonServiceFacade,
  helpers: HttpRouteHelpers,
): RouteDef[] {
  return [
    ...buildAgyAccountCrudRoutes(facade, helpers),
    ...buildAgyPoolAndLoginRoutes(facade, helpers),
  ];
}
