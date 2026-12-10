/**
 * Purpose: HTTP REST route builder for native source-session conversation materialization.
 * Context: Exposes POST /api/conversations/:id/open-source-session for Track T87.
 * Exports/Usage: Export buildSourceSessionRoutes from './source-session-routes.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), ../contracts.ts, and ./settings-partner-routes.ts.
 */
import {
  OpenSourceSessionBodySchema,
  type DaemonServiceFacade,
  type SourceSessionTrajectoryReader,
} from '../contracts.ts';
import type { HttpRouteHelpers, RouteDef } from './settings-partner-routes.ts';

export function buildSourceSessionRoutes(
  facade: DaemonServiceFacade,
  helpers: HttpRouteHelpers,
  trajectoryReader?: SourceSessionTrajectoryReader,
): RouteDef[] {
  const { route, sendJson, readJsonBody, parseSchema } = helpers;
  return [
    route('POST', '/api/conversations/:id/open-source-session', async ({ req, res }, params) => {
      if (!facade.openSourceSession) {
        throw Object.assign(new Error('Source session opener is unavailable.'), {
          statusCode: 501,
          code: 'NOT_IMPLEMENTED',
        });
      }
      const body = parseSchema(OpenSourceSessionBodySchema, await readJsonBody(req));
      const data = await facade.openSourceSession({ groupId: params.id, ...body }, trajectoryReader);
      sendJson(res, 200, { ok: true, data });
    }),
  ];
}
