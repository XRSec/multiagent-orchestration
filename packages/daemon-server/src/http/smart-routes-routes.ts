/**
 * Purpose: HTTP REST route builders for Smart Routes CRUD and read-only dry-run diagnostics.
 * Context: Exposes /api/models/routes and /api/smart-routes/:id/dry-run without mutating account pool leases or RR cursors.
 * Exports/Usage: Export buildSmartRoutesRoutes and SmartRouteStoreResolver from './smart-routes-routes.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), ../contracts.ts, ../engines/smart-route-dry-run.ts, and ./settings-partner-routes.ts.
 */
import path from 'node:path';
import {
  UpsertSmartRouteInputSchema,
  type AntigravityAccountSummary,
  type AntigravityAccountsSnapshot,
  type DaemonServiceFacade,
  type SmartRouteSource,
} from '../contracts.ts';
import type { EngineService } from '../engines/engine-service.ts';
import { createEngineRouteSourceAvailabilityChecker } from '../engines/model-harness-router.ts';
import { evaluateSmartRouteDryRun, type EvaluateSmartRouteDryRunDeps } from '../engines/smart-route-dry-run.ts';
import { SmartRouteStore } from '../engines/smart-route-store.ts';
import { dt } from '../i18n/index.ts';
import type { HttpRouteHelpers, RouteDef } from './settings-partner-routes.ts';

export type SmartRouteStoreResolver = (facade: DaemonServiceFacade) => SmartRouteStore;

const fallbackStoreCache = new WeakMap<DaemonServiceFacade, SmartRouteStore>();

function fallbackResolveSmartRouteStore(facade: DaemonServiceFacade): SmartRouteStore {
  const candidate = facade as {
    smartRouteStore?: SmartRouteStore;
    dataDir?: string;
    stateDir?: string;
    engineService?: EngineService;
  };
  if (candidate.smartRouteStore) return candidate.smartRouteStore;
  const cached = fallbackStoreCache.get(facade);
  if (cached) return cached;
  const dataDir =
    typeof candidate.dataDir === 'string' && candidate.dataDir.trim().length > 0
      ? candidate.dataDir
      : typeof candidate.stateDir === 'string' && candidate.stateDir.trim().length > 0
        ? candidate.stateDir
        : candidate.engineService?.configStore?.filePath
          ? path.dirname(candidate.engineService.configStore.filePath)
          : null;
  if (!dataDir) {
    throw new Error('Smart routes storage is unavailable on this daemon facade.');
  }
  const store = new SmartRouteStore(dataDir);
  fallbackStoreCache.set(facade, store);
  return store;
}

type FacadeEngineAccess = DaemonServiceFacade & {
  engineService?: EngineService & {
    listAntigravityAccounts?: () => { readonly accounts: readonly AntigravityAccountSummary[] };
  };
  getAgyAccountsSnapshot?: () => AntigravityAccountsSnapshot;
};

function resolveReadOnlyAgyAccounts(facade: DaemonServiceFacade): readonly AntigravityAccountSummary[] {
  const candidate = facade as FacadeEngineAccess;
  const engineService = candidate.engineService;
  if (typeof engineService?.listAntigravityAccounts === 'function') {
    return engineService.listAntigravityAccounts().accounts;
  }
  if (typeof engineService?.getAgyAccountsSnapshot === 'function') {
    return engineService.getAgyAccountsSnapshot().accounts;
  }
  if (typeof candidate.getAgyAccountsSnapshot === 'function') {
    return candidate.getAgyAccountsSnapshot().accounts;
  }
  return [];
}

function describeClaudeUnavailable(engineService: EngineService | undefined, source: SmartRouteSource): string {
  const cfg = engineService?.configStore.getConfig();
  if (source.providerId && cfg) {
    const exists = cfg.claudeProviders.some((p) => p.id === source.providerId);
    if (!exists) return dt('smartRoute.routes.claudeNotFound', { providerId: source.providerId });
    if (cfg.activeClaudeProviderId !== source.providerId) {
      return dt('smartRoute.routes.claudeInactive', { name: source.providerName ?? source.providerId });
    }
  }
  return dt('smartRoute.routes.claudeNoneActive');
}

function describeAgyUnavailable(engineService: EngineService | undefined, source: SmartRouteSource): string {
  if (!source.providerId) return dt('smartRoute.unavailable.agyPoolEmpty');
  const provider = engineService?.getStoredAgyApiProvider?.(source.providerId);
  if (!provider) return dt('smartRoute.routes.agyNotFound', { providerId: source.providerId });
  const name = source.providerName ?? provider.name;
  if (!provider.enabled) return dt('smartRoute.routes.agyDisabled', { name });
  if (!provider.apiKey.trim()) return dt('smartRoute.routes.agyMissingKey', { name });
  return dt('smartRoute.routes.agyUnavailable', { name });
}

function buildUnavailableReasonDescriber(engineService?: EngineService): (source: SmartRouteSource) => string {
  return (source) => {
    if (source.engine === 'claude-code') return describeClaudeUnavailable(engineService, source);
    if (source.engine === 'agy') return describeAgyUnavailable(engineService, source);
    return dt('smartRoute.routes.sourceUnavailable');
  };
}

function resolveDryRunDeps(facade: DaemonServiceFacade): EvaluateSmartRouteDryRunDeps {
  const engineService = (facade as FacadeEngineAccess).engineService;
  return {
    agyAccounts: resolveReadOnlyAgyAccounts(facade),
    isSourceAvailable: createEngineRouteSourceAvailabilityChecker(engineService),
    describeUnavailableReason: buildUnavailableReasonDescriber(engineService),
  };
}

function runDryRunForRouteId(
  facade: DaemonServiceFacade,
  resolveStore: SmartRouteStoreResolver,
  routeId: string,
) {
  const store = resolveStore(facade);
  const routeRecord = store.getRoute(routeId);
  if (!routeRecord) {
    throw Object.assign(new Error(`Smart route not found: ${routeId}`), { status: 404, code: 'NOT_FOUND' });
  }
  return evaluateSmartRouteDryRun(routeRecord, resolveDryRunDeps(facade));
}

export function buildSmartRoutesRoutes(
  facade: DaemonServiceFacade,
  helpers: HttpRouteHelpers,
  resolveSmartRouteStore: SmartRouteStoreResolver = fallbackResolveSmartRouteStore,
): RouteDef[] {
  const { route, sendJson, readJsonBody, parseSchema } = helpers;
  return [
    route('GET', '/api/models/routes', ({ res }) => {
      const store = resolveSmartRouteStore(facade);
      sendJson(res, 200, { ok: true, data: { routes: store.listRoutes() } });
    }),
    route('PUT', '/api/models/routes', async ({ req, res }) => {
      const input = parseSchema(UpsertSmartRouteInputSchema, await readJsonBody(req));
      const store = resolveSmartRouteStore(facade);
      const routeRecord = store.upsertRoute(input);
      sendJson(res, 200, { ok: true, data: { route: routeRecord, routes: store.listRoutes() } });
    }),
    route('DELETE', '/api/models/routes/:id', ({ res }, params) => {
      const store = resolveSmartRouteStore(facade);
      const deleted = store.deleteRoute(params.id);
      if (!deleted) {
        throw Object.assign(new Error(`Smart route not found: ${params.id}`), { status: 404, code: 'NOT_FOUND' });
      }
      sendJson(res, 200, { ok: true, data: { deleted: true, routes: store.listRoutes() } });
    }),
    route('POST', '/api/smart-routes/:id/dry-run', ({ res }, params) => {
      sendJson(res, 200, { ok: true, data: runDryRunForRouteId(facade, resolveSmartRouteStore, params.id) });
    }),
    route('POST', '/api/models/routes/:id/dry-run', ({ res }, params) => {
      sendJson(res, 200, { ok: true, data: runDryRunForRouteId(facade, resolveSmartRouteStore, params.id) });
    }),
  ];
}
