/**
 * Purpose: HTTP REST route builders for integrated terminal lifecycle and single-use WebSocket ticket issuance.
 * Context: Exposes /api/terminals/* endpoints behind daemon-http-server Host/Origin/RemoteAuth middleware.
 * Exports/Usage: Export buildTerminalRoutes from './terminal-routes.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true), ../contracts-terminal.ts, ../terminal/pty-manager.ts.
 */
import {
  CreateTerminalInputSchema,
  TERMINAL_WS_TICKET_TTL_MS,
  type TerminalWsTicketResponse,
} from '../contracts-terminal.ts';
import type { PtyManager } from '../terminal/pty-manager.ts';
import type { RemoteAuthSessionStore } from './remote-auth-store.ts';
import type { HttpRouteHelpers, RouteDef } from './settings-partner-routes.ts';

export function buildTerminalRoutes(
  ptyManager: PtyManager,
  helpers: HttpRouteHelpers,
  authStore: RemoteAuthSessionStore,
): RouteDef[] {
  const { route, sendJson, readJsonBody, parseSchema } = helpers;
  return [
    route('GET', '/api/terminals/shells', ({ res }) => {
      sendJson(res, 200, { ok: true, data: ptyManager.getShells() });
    }),
    route('GET', '/api/terminals', ({ res, url }) => {
      const rawConvId = url.searchParams.get('conversationId');
      const conversationId = rawConvId && rawConvId.trim().length > 0 ? rawConvId.trim() : undefined;
      sendJson(res, 200, { ok: true, data: ptyManager.listSessions(conversationId) });
    }),
    route('POST', '/api/terminals', async ({ req, res }) => {
      const input = parseSchema(CreateTerminalInputSchema, await readJsonBody(req));
      const session = await ptyManager.createSession(input);
      sendJson(res, 201, { ok: true, data: session });
    }),
    route('POST', '/api/terminals/ws-ticket', ({ res }) => {
      const issued = authStore.createWsTicket();
      const data: TerminalWsTicketResponse = {
        ticket: issued.ticket,
        expiresAt: issued.expiresAt,
        ttlMs: TERMINAL_WS_TICKET_TTL_MS,
      };
      sendJson(res, 200, { ok: true, data });
    }),
    route('POST', '/api/terminals/:id/restart', async ({ res }, params) => {
      const session = await ptyManager.restartSession(params.id);
      sendJson(res, 200, { ok: true, data: session });
    }),
    route('DELETE', '/api/terminals/:id', ({ res }, params) => {
      const deleted = ptyManager.killSession(params.id);
      if (!deleted) {
        sendJson(res, 404, { ok: false, error: { code: 'NOT_FOUND', message: `Terminal session not found: ${params.id}` } });
        return;
      }
      sendJson(res, 200, { ok: true, data: { deleted: true, id: params.id } });
    }),
  ];
}
