/**
 * Purpose: HTTP REST route builders for Track T12 Conversation Queue controls, Dual-Option Rewind, and Conversation Fork.
 * Context: Mounts /api/conversations/:id/queue*, /api/conversations/:id/rewind*, and /api/conversations/:id/fork on daemon-http-server.ts.
 * Exports/Usage: Export buildHistoryAndQueueRoutes from './history-and-queue-routes.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), ../contracts.ts, and ./settings-partner-routes.ts.
 */
import {
  ForkConversationBodySchema,
  MoveQueueMessageBodySchema,
  QueueTargetBodySchema,
  RewindCommitBodySchema,
  RewindPreviewBodySchema,
  UpdateQueueMessageBodySchema,
  type DaemonServiceFacade,
} from '../contracts.ts';
import type { HttpRouteHelpers, RouteDef } from './settings-partner-routes.ts';

function parseQueryThreadId(query: URLSearchParams): string | null {
  const raw = query.get('threadId');
  return raw && raw.trim().length > 0 ? raw.trim() : null;
}

function buildQueueRoutes(facade: DaemonServiceFacade, helpers: HttpRouteHelpers): RouteDef[] {
  const { route, sendJson, readJsonBody, parseSchema } = helpers;
  return [
    route('GET', '/api/conversations/:id/queue', ({ res, url }, params) => {
      const items = facade.listConversationQueue(params.id, parseQueryThreadId(url.searchParams));
      sendJson(res, 200, { ok: true, data: { items } });
    }),
    route('PATCH', '/api/conversations/:id/queue/:messageId', async ({ req, res }, params) => {
      const body = parseSchema(UpdateQueueMessageBodySchema, await readJsonBody(req));
      const data = facade.updateConversationQueueItem(params.id, params.messageId, body);
      sendJson(res, 200, { ok: true, data });
    }),
    route('DELETE', '/api/conversations/:id/queue/:messageId', ({ res, url }, params) => {
      const recipientId = url.searchParams.get('recipientId')?.trim() ?? '';
      if (!recipientId) {
        throw Object.assign(new Error('Query parameter "recipientId" is required.'), { status: 400, code: 'BAD_REQUEST' });
      }
      const data = facade.cancelConversationQueueItem(params.id, params.messageId, {
        recipientId,
        threadId: parseQueryThreadId(url.searchParams),
      });
      sendJson(res, 200, { ok: true, data });
    }),
    route('POST', '/api/conversations/:id/queue/:messageId/promote', async ({ req, res }, params) => {
      const body = parseSchema(QueueTargetBodySchema, await readJsonBody(req));
      const data = await facade.promoteConversationQueueItem(params.id, params.messageId, body);
      sendJson(res, 200, { ok: true, data });
    }),
    route('POST', '/api/conversations/:id/queue/:messageId/move', async ({ req, res }, params) => {
      const body = parseSchema(MoveQueueMessageBodySchema, await readJsonBody(req));
      const data = facade.moveConversationQueueItem(params.id, params.messageId, body);
      sendJson(res, 200, { ok: true, data });
    }),
  ];
}

function buildRewindAndForkRoutes(facade: DaemonServiceFacade, helpers: HttpRouteHelpers): RouteDef[] {
  const { route, sendJson, readJsonBody, parseSchema } = helpers;
  return [
    route('POST', '/api/conversations/:id/rewind/preview', async ({ req, res }, params) => {
      const body = parseSchema(RewindPreviewBodySchema, await readJsonBody(req));
      const data = await facade.previewConversationRewind(params.id, body);
      sendJson(res, 200, { ok: true, data });
    }),
    route('POST', '/api/conversations/:id/rewind', async ({ req, res }, params) => {
      const body = parseSchema(RewindCommitBodySchema, await readJsonBody(req));
      const data = await facade.commitConversationRewind(params.id, body);
      sendJson(res, 200, { ok: true, data });
    }),
    route('POST', '/api/conversations/:id/fork', async ({ req, res }, params) => {
      const body = parseSchema(ForkConversationBodySchema, await readJsonBody(req));
      const data = await facade.forkConversation(params.id, body);
      sendJson(res, 201, { ok: true, data });
    }),
  ];
}

export function buildHistoryAndQueueRoutes(facade: DaemonServiceFacade, helpers: HttpRouteHelpers): RouteDef[] {
  return [...buildQueueRoutes(facade, helpers), ...buildRewindAndForkRoutes(facade, helpers)];
}
