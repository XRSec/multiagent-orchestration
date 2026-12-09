/**
 * Purpose: HTTP REST route builders for Track T32 Pillar A Antigravity Gemini API custom providers.
 * Context: Mounted under /api/engines/antigravity/api-providers* via buildEnginesModelsAndRuntimeRoutes.
 * Exports/Usage: Export buildAgyApiProviderRoutes from './agy-api-providers-routes.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), ../contracts.ts, and ./settings-partner-routes.ts.
 */
import {
  AgyApiFetchModelsRequestSchema,
  AgyApiProviderToggleRequestSchema,
  AgyApiProviderUpsertRequestSchema,
  type DaemonServiceFacade,
  type SmartRouteRecord,
} from '../contracts.ts';
import type { EngineService } from '../engines/engine-service.ts';
import type { HttpRouteHelpers, RouteDef } from './settings-partner-routes.ts';

type AgyApiProviderOps = Pick<
  EngineService,
  | 'listAgyApiProviders'
  | 'upsertAgyApiProvider'
  | 'toggleAgyApiProvider'
  | 'deleteAgyApiProvider'
  | 'fetchAgyApiProviderModels'
>;

function resolveAgyApiProviderOps(facade: DaemonServiceFacade): AgyApiProviderOps {
  const candidate = facade as Partial<AgyApiProviderOps> & { engineService?: EngineService };
  if (typeof candidate.listAgyApiProviders === 'function') {
    return candidate as AgyApiProviderOps;
  }
  if (candidate.engineService) {
    return candidate.engineService;
  }
  throw Object.assign(new Error('Antigravity API provider management is unavailable on this daemon facade.'), {
    status: 501,
    code: 'NOT_IMPLEMENTED',
  });
}

export function buildAgyApiProviderRoutes(
  facade: DaemonServiceFacade,
  helpers: HttpRouteHelpers,
  pruneProviderSources: (providerId: string) => { updatedRoutes: SmartRouteRecord[]; prunedCount: number },
): RouteDef[] {
  const { route, sendJson, readJsonBody, parseSchema } = helpers;
  return [
    route('GET', '/api/engines/antigravity/api-providers', ({ res }) => {
      sendJson(res, 200, { ok: true, data: resolveAgyApiProviderOps(facade).listAgyApiProviders() });
    }),
    route('PUT', '/api/engines/antigravity/api-providers', async ({ req, res }) => {
      const input = parseSchema(AgyApiProviderUpsertRequestSchema, await readJsonBody(req));
      sendJson(res, 200, { ok: true, data: await resolveAgyApiProviderOps(facade).upsertAgyApiProvider(input) });
    }),
    route('POST', '/api/engines/antigravity/api-providers/fetch-models', async ({ req, res }) => {
      const input = parseSchema(AgyApiFetchModelsRequestSchema, await readJsonBody(req));
      sendJson(res, 200, { ok: true, data: await resolveAgyApiProviderOps(facade).fetchAgyApiProviderModels(input) });
    }),
    route('POST', '/api/engines/antigravity/api-providers/:id/toggle', async ({ req, res }, params) => {
      const body = parseSchema(AgyApiProviderToggleRequestSchema, await readJsonBody(req));
      sendJson(res, 200, { ok: true, data: await resolveAgyApiProviderOps(facade).toggleAgyApiProvider(params.id, body.enabled) });
    }),
    route('DELETE', '/api/engines/antigravity/api-providers/:id', async ({ res }, params) => {
      const deleted = await resolveAgyApiProviderOps(facade).deleteAgyApiProvider(params.id);
      const pruned = pruneProviderSources(params.id);
      sendJson(res, 200, {
        ok: true,
        data: { providers: deleted.providers, smartRoutes: pruned.updatedRoutes, catalog: deleted.catalog },
      });
    }),
  ];
}
