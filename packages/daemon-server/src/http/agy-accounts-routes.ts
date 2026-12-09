/**
 * Purpose: HTTP REST route builders for Track T28 multi-Antigravity account pool management and browser login.
 * Context: Mounted under /api/engines/antigravity/* via buildEnginesModelsAndRuntimeRoutes to keep daemon-http-server.ts compact.
 * Exports/Usage: Export buildAgyAccountsRoutes from './agy-accounts-routes.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), ../contracts.ts, and ./settings-partner-routes.ts.
 */
import {
  ImportAgyTokensBodySchema,
  ImportLocalAgyAccountsBodySchema,
  StartAgyBrowserLoginBodySchema,
  UpdateAgyAccountBodySchema,
  UpdateAgyAllocationsBodySchema,
  UpdateAgyPoolBodySchema,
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

function bindAgyOps(
  target: AgyAccountBaseOps & { updateAllocations?: AgyAccountOps['updateAllocations'] },
  engineService?: EngineService,
): AgyAccountOps {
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
    route('POST', '/api/engines/antigravity/accounts/login/cancel', ({ res }) => {
      sendJson(res, 200, { ok: true, data: resolveAgyAccountOps(facade).cancelAgyBrowserLogin() });
    }),
    route('POST', '/api/engines/antigravity/accounts/login', async ({ req, res }) => {
      const input = parseSchema(StartAgyBrowserLoginBodySchema, await readJsonBody(req));
      sendJson(res, 200, { ok: true, data: await resolveAgyAccountOps(facade).startAgyBrowserLogin(input) });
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
