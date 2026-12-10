/**
 * Purpose: HTTP REST route builder for Track T77 Group Lead dispatch queue, pending worker questions, and verify lock snapshot.
 * Context: Exposes GET /api/conversations/:id/dispatch-jobs on DaemonHttpServer.
 * Exports/Usage: Export buildDispatchRoutes from './dispatch-routes.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), ../contracts.ts, and ./settings-partner-routes.ts.
 */
import type { DaemonServiceFacade, DispatchJobsSnapshot } from '../contracts.ts';
import type { HttpRouteHelpers, RouteDef } from './settings-partner-routes.ts';

function emptySnapshot(conversationId: string): DispatchJobsSnapshot {
  return {
    conversationId,
    jobs: [],
    pendingQuestions: [],
    verifyLock: null,
  };
}

export function buildDispatchRoutes(
  facade: DaemonServiceFacade,
  helpers: HttpRouteHelpers,
): RouteDef[] {
  const { route, sendJson } = helpers;
  return [
    route('GET', '/api/conversations/:id/dispatch-jobs', ({ res }, params) => {
      const snapshot = facade.getConversationDispatchJobs
        ? facade.getConversationDispatchJobs(params.id)
        : emptySnapshot(params.id);
      sendJson(res, 200, { ok: true, data: snapshot });
    }),
  ];
}
