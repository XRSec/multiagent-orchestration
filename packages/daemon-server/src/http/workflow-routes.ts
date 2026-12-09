/**
 * Purpose: HTTP REST route builders for read-only conversation workflow queries and lightweight run controls.
 * Context: Exposes GET /api/conversations/:id/workflow and POST /api/conversations/:id/workflow/runs/:runId/control.
 * Exports/Usage: Export buildWorkflowRoutes, RouteDefinition, and RouteHelpers from './workflow-routes.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), zod, ../contracts.ts, and ./settings-partner-routes.ts.
 */
import { z } from 'zod';
import type { DaemonServiceFacade, GroupWorkflowSnapshot } from '../contracts.ts';
import type { HttpRouteHelpers, RouteDef } from './settings-partner-routes.ts';

export type RouteDefinition = RouteDef;
export type RouteHelpers = HttpRouteHelpers;

const ControlWorkflowBodySchema = z.object({
  action: z.enum(['pause', 'resume', 'skip', 'abort']),
});

const EMPTY_WORKFLOW_SNAPSHOT: GroupWorkflowSnapshot = {
  definition: null,
  activeRun: null,
  recentRuns: [],
};

export function buildWorkflowRoutes(
  facade: DaemonServiceFacade,
  helpers: RouteHelpers,
): RouteDefinition[] {
  const { route, sendJson, readJsonBody, parseSchema } = helpers;
  return [
    route('GET', '/api/conversations/:id/workflow', ({ res }, params) => {
      const workflow = facade.workflowBlackboard
        ? facade.workflowBlackboard.getConversationWorkflow(params.id)
        : EMPTY_WORKFLOW_SNAPSHOT;
      sendJson(res, 200, { ok: true, data: workflow });
    }),
    route('POST', '/api/conversations/:id/workflow/runs/:runId/control', async ({ req, res }, params) => {
      if (!facade.workflowBlackboard) {
        throw Object.assign(new Error('Workflow blackboard is unavailable on this daemon facade.'), {
          status: 501,
          code: 'NOT_IMPLEMENTED',
        });
      }
      const body = parseSchema(ControlWorkflowBodySchema, await readJsonBody(req));
      const result = facade.workflowBlackboard.controlConversationWorkflowRun(
        params.id,
        params.runId,
        body.action,
      );
      sendJson(res, 200, { ok: true, data: result });
    }),
  ];
}
