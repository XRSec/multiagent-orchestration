/**
 * Purpose: HTTP REST route builder for Task Callback deliveries, Castor health probe, test dispatch, and retry.
 * Context: Exposes /api/callbacks/* management endpoints on DaemonHttpServer without bloating daemon-http-server.ts.
 * Exports/Usage: Export buildCallbackRoutes from './callback-routes.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly & verbatimModuleSyntax), ../contracts.ts, ./settings-partner-routes.ts.
 */
import {
  CastorProbeInputSchema,
  TestCallbackRequestSchema,
  type DaemonServiceFacade,
} from '../contracts.ts';
import type { HttpRouteHelpers, RouteDef } from './settings-partner-routes.ts';

function parseLimitQuery(raw: string | null, fallback = 10): number {
  if (!raw || raw.trim() === '') return fallback;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 100) {
    throw Object.assign(new Error('Query parameter "limit" must be an integer between 1 and 100.'), {
      status: 400,
      code: 'BAD_REQUEST',
    });
  }
  return parsed;
}

export function buildCallbackRoutes(
  facade: DaemonServiceFacade,
  helpers: HttpRouteHelpers,
): RouteDef[] {
  const { route, sendJson, readJsonBody, parseSchema } = helpers;
  return [
    route('GET', '/api/callbacks/deliveries', ({ res, url }) => {
      const limit = parseLimitQuery(url.searchParams.get('limit'), 10);
      const deliveries = facade.listCallbackDeliveries ? facade.listCallbackDeliveries(limit) : [];
      sendJson(res, 200, { ok: true, data: { deliveries } });
    }),
    route('POST', '/api/callbacks/castor/probe', async ({ req, res }) => {
      if (!facade.probeCastorCallback) {
        throw Object.assign(new Error('Castor callback probe is unavailable.'), { status: 501, code: 'NOT_IMPLEMENTED' });
      }
      const rawBody = await readJsonBody(req);
      const input = parseSchema(CastorProbeInputSchema, rawBody);
      const result = await facade.probeCastorCallback(input);
      sendJson(res, 200, { ok: true, data: result });
    }),
    route('POST', '/api/callbacks/test', async ({ req, res }) => {
      if (!facade.testCallback) {
        throw Object.assign(new Error('Task callback test is unavailable.'), { status: 501, code: 'NOT_IMPLEMENTED' });
      }
      const input = parseSchema(TestCallbackRequestSchema, await readJsonBody(req));
      const delivery = await facade.testCallback(input);
      sendJson(res, 200, { ok: true, data: { delivery } });
    }),
    route('POST', '/api/callbacks/deliveries/:id/retry', async ({ res }, params) => {
      if (!facade.retryCallbackDelivery) {
        throw Object.assign(new Error('Callback delivery retry is unavailable.'), { status: 501, code: 'NOT_IMPLEMENTED' });
      }
      const delivery = await facade.retryCallbackDelivery(params.id);
      sendJson(res, 200, { ok: true, data: { delivery } });
    }),
  ];
}
