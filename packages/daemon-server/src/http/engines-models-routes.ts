/**
 * Purpose: HTTP REST route builders for Engine Status/Quotas, Token/Provider Import, Model Catalog, and Runtime Config.
 * Context: Keeps daemon-http-server.ts compact while serving Phase 6A & 6B endpoints.
 * Exports/Usage: Export buildEnginesModelsAndRuntimeRoutes from './engines-models-routes.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), ../contracts.ts, and ./settings-partner-routes.ts.
 */
import path from 'node:path';
import {
  ClaudeFetchModelsRequestSchema,
  ClaudeProviderUpsertRequestSchema,
  ImportAntigravityTokenInputSchema,
  ImportClaudeConfigInputSchema,
  ImportLocalAntigravityTokenInputSchema,
  UpdateAgyModelsInputSchema,
  UpdateConversationInputSchema,
  UpdateConversationRuntimeConfigInputSchema,
  UpdateEnginePathsInputSchema,
  type ClaudeProviderUpsertRequest,
  type DaemonServiceFacade,
} from '../contracts.ts';
import type { EngineService } from '../engines/engine-service.ts';
import { SmartRouteStore } from '../engines/smart-route-store.ts';
import { buildAgyAccountsRoutes } from './agy-accounts-routes.ts';
import { buildAgyApiProviderRoutes } from './agy-api-providers-routes.ts';
import type { HttpRouteHelpers, RouteDef } from './settings-partner-routes.ts';
import { buildSmartRoutesRoutes } from './smart-routes-routes.ts';

type ClaudeProviderOps = Pick<
  EngineService,
  | 'listClaudeProviders'
  | 'upsertClaudeProvider'
  | 'activateClaudeProvider'
  | 'deleteClaudeProvider'
  | 'fetchClaudeProviderModels'
>;

type AgyEngineOps = Pick<EngineService, 'importLocalAntigravityToken' | 'updateAgyModels'>;

function resolveClaudeProviderOps(facade: DaemonServiceFacade): ClaudeProviderOps {
  const candidate = facade as Partial<ClaudeProviderOps> & { engineService?: EngineService };
  if (typeof candidate.listClaudeProviders === 'function') return candidate as ClaudeProviderOps;
  if (candidate.engineService) return candidate.engineService;
  throw new Error('Claude provider management is unavailable on this daemon facade.');
}

function resolveAgyEngineOps(facade: DaemonServiceFacade): AgyEngineOps {
  const candidate = facade as Partial<AgyEngineOps> & { engineService?: EngineService };
  if (typeof candidate.importLocalAntigravityToken === 'function' && typeof candidate.updateAgyModels === 'function') {
    return candidate as AgyEngineOps;
  }
  if (candidate.engineService) return candidate.engineService;
  throw new Error('Antigravity isolated engine operations are unavailable on this daemon facade.');
}

function isTruthQuery(value: string | null): boolean {
  return value === '1' || value === 'true';
}

function buildConversationLifecycleRoutes(
  facade: DaemonServiceFacade,
  helpers: HttpRouteHelpers,
): RouteDef[] {
  const { route, sendJson, readJsonBody, parseSchema } = helpers;
  return [
    route('PATCH', '/api/conversations/:id', async ({ req, res }, params) => {
      const patch = parseSchema(UpdateConversationInputSchema, await readJsonBody(req));
      sendJson(res, 200, { ok: true, data: await facade.updateConversation(params.id, patch) });
    }),
    route('DELETE', '/api/conversations/trash', async ({ res }) => {
      sendJson(res, 200, { ok: true, data: await facade.emptyConversationTrash() });
    }),
    route('DELETE', '/api/conversations/:id', async ({ res, url }, params) => {
      const permanent = isTruthQuery(url.searchParams.get('permanent'));
      sendJson(res, 200, { ok: true, data: await facade.deleteConversation(params.id, { permanent }) });
    }),
    route('PATCH', '/api/conversations/:id/runtime', async ({ req, res }, params) => {
      const patch = parseSchema(UpdateConversationRuntimeConfigInputSchema, await readJsonBody(req));
      sendJson(res, 200, { ok: true, data: await facade.updateConversationRuntimeConfig(params.id, patch) });
    }),
    route('PATCH', '/api/conversations/:id/threads/:threadId/runtime-config', async ({ req, res }, params) => {
      const patch = parseSchema(UpdateConversationRuntimeConfigInputSchema, await readJsonBody(req));
      sendJson(res, 200, { ok: true, data: await facade.updateThreadRuntimeConfig(params.id, params.threadId, patch) });
    }),
    route('PATCH', '/api/conversations/:id/runtime-config', async ({ req, res }, params) => {
      const patch = parseSchema(UpdateConversationRuntimeConfigInputSchema, await readJsonBody(req));
      sendJson(res, 200, { ok: true, data: await facade.updateConversationRuntimeConfig(params.id, patch) });
    }),
  ];
}

const smartRouteStoreCache = new WeakMap<DaemonServiceFacade, SmartRouteStore>();

function resolveSmartRouteStore(facade: DaemonServiceFacade): SmartRouteStore {
  const candidate = facade as {
    smartRouteStore?: SmartRouteStore;
    dataDir?: string;
    stateDir?: string;
    engineService?: EngineService;
  };
  if (candidate.smartRouteStore) return candidate.smartRouteStore;
  const cached = smartRouteStoreCache.get(facade);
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
  smartRouteStoreCache.set(facade, store);
  return store;
}

function buildClaudeProviderRoutes(
  facade: DaemonServiceFacade,
  helpers: HttpRouteHelpers,
): RouteDef[] {
  const { route, sendJson, readJsonBody, parseSchema } = helpers;
  return [
    route('GET', '/api/engines/claude/providers', async ({ res }) => {
      sendJson(res, 200, { ok: true, data: await resolveClaudeProviderOps(facade).listClaudeProviders() });
    }),
    route('PUT', '/api/engines/claude/providers', async ({ req, res }) => {
      const input = parseSchema(ClaudeProviderUpsertRequestSchema, await readJsonBody(req)) as ClaudeProviderUpsertRequest;
      sendJson(res, 200, { ok: true, data: await resolveClaudeProviderOps(facade).upsertClaudeProvider(input) });
    }),
    route('POST', '/api/engines/claude/providers/:id/activate', async ({ res }, params) => {
      sendJson(res, 200, { ok: true, data: await resolveClaudeProviderOps(facade).activateClaudeProvider(params.id) });
    }),
    route('DELETE', '/api/engines/claude/providers/:id', async ({ res }, params) => {
      const deleted = await resolveClaudeProviderOps(facade).deleteClaudeProvider(params.id);
      const pruned = resolveSmartRouteStore(facade).pruneProviderSources(params.id);
      sendJson(res, 200, {
        ok: true,
        data: { ...deleted, prunedRouteSourcesCount: pruned.prunedCount, smartRoutes: pruned.updatedRoutes },
      });
    }),
    route('POST', '/api/engines/claude/fetch-models', async ({ req, res }) => {
      const input = parseSchema(ClaudeFetchModelsRequestSchema, await readJsonBody(req));
      sendJson(res, 200, { ok: true, data: await resolveClaudeProviderOps(facade).fetchClaudeProviderModels(input) });
    }),
  ];
}

export function buildEnginesModelsAndRuntimeRoutes(
  facade: DaemonServiceFacade,
  helpers: HttpRouteHelpers,
): RouteDef[] {
  const { route, sendJson, readJsonBody, parseSchema } = helpers;
  return [
    route('GET', '/api/engines/status', async ({ res, url }) => {
      const refresh = isTruthQuery(url.searchParams.get('refresh'));
      sendJson(res, 200, { ok: true, data: await facade.getEnginesStatus({ refresh }) });
    }),
    route('PUT', '/api/engines/status', async ({ req, res }) => {
      const input = parseSchema(UpdateEnginePathsInputSchema, await readJsonBody(req));
      sendJson(res, 200, { ok: true, data: await facade.updateEnginePaths(input) });
    }),
    route('POST', '/api/engines/antigravity/import-token', async ({ req, res }) => {
      const input = parseSchema(ImportAntigravityTokenInputSchema, await readJsonBody(req));
      sendJson(res, 200, { ok: true, data: await facade.importAntigravityToken(input) });
    }),
    route('POST', '/api/engines/antigravity/import-local', async ({ req, res }) => {
      const input = parseSchema(ImportLocalAntigravityTokenInputSchema, await readJsonBody(req));
      sendJson(res, 200, { ok: true, data: await resolveAgyEngineOps(facade).importLocalAntigravityToken(input) });
    }),
    route('POST', '/api/engines/antigravity/reset-auth', async ({ res }) => {
      sendJson(res, 200, { ok: true, data: await facade.resetAntigravityAuth() });
    }),
    route('PUT', '/api/engines/antigravity/models', async ({ req, res }) => {
      const input = parseSchema(UpdateAgyModelsInputSchema, await readJsonBody(req));
      sendJson(res, 200, { ok: true, data: await resolveAgyEngineOps(facade).updateAgyModels(input) });
    }),
    ...buildAgyAccountsRoutes(facade, helpers),
    ...buildAgyApiProviderRoutes(facade, helpers, (id) => resolveSmartRouteStore(facade).pruneProviderSources(id)),
    route('GET', '/api/engines/claude/local-providers', async ({ res }) => {
      sendJson(res, 200, { ok: true, data: await facade.listLocalClaudeProviders() });
    }),
    route('POST', '/api/engines/claude/import-config', async ({ req, res }) => {
      const input = parseSchema(ImportClaudeConfigInputSchema, await readJsonBody(req));
      sendJson(res, 200, { ok: true, data: await facade.importClaudeConfig(input) });
    }),
    ...buildClaudeProviderRoutes(facade, helpers),
    route('GET', '/api/models/catalog', async ({ res, url }) => {
      const refresh = isTruthQuery(url.searchParams.get('refresh'));
      sendJson(res, 200, { ok: true, data: await facade.getModelsCatalog({ refresh }) });
    }),
    ...buildSmartRoutesRoutes(facade, helpers, resolveSmartRouteStore),
    ...buildConversationLifecycleRoutes(facade, helpers),
  ];
}
