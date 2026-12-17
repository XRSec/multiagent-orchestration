/**
 * Purpose: SSE streaming route builder for POST /api/conversations/:id/btw/stream.
 * Context: Streams meta -> tool -> delta -> done (or error) events and aborts underlying side-question turns immediately on disconnect.
 * Exports/Usage: Export buildBtwStreamRoute from './btw-stream-route.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), ../contracts.ts, ./settings-partner-routes.ts.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { SideQuestionInputSchema, type DaemonServiceFacade } from '../contracts.ts';
import type { HttpRouteHelpers, RouteDef } from './settings-partner-routes.ts';

function writeSseHeaders(res: ServerResponse): void {
  res.statusCode = 200;
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders?.();
}

function writeSseEvent(res: ServerResponse, event: string, data: unknown): void {
  if (res.writableEnded || res.destroyed) return;
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

function extractStreamError(err: unknown): { readonly code: string; readonly message: string } {
  if (err && typeof err === 'object') {
    const rec = err as { code?: unknown; message?: unknown };
    const code = typeof rec.code === 'string' && rec.code.trim() ? rec.code : 'SIDE_QUESTION_FAILED';
    const message = err instanceof Error ? err.message : typeof rec.message === 'string' ? rec.message : 'Side question failed.';
    return { code, message };
  }
  return { code: 'SIDE_QUESTION_FAILED', message: String(err || 'Side question failed.') };
}

function attachDisconnectAbort(req: IncomingMessage, res: ServerResponse, controller: AbortController): () => void {
  const onDisconnect = () => {
    if (!res.writableEnded) controller.abort();
  };
  res.on('close', onDisconnect);
  req.on('aborted', onDisconnect);
  if (!req.closed) req.on('close', onDisconnect);
  return () => {
    res.off('close', onDisconnect);
    req.off('aborted', onDisconnect);
    req.off('close', onDisconnect);
  };
}

export function buildBtwStreamRoute(facade: DaemonServiceFacade, helpers: HttpRouteHelpers): RouteDef {
  const { route, readJsonBody, parseSchema } = helpers;
  return route('POST', '/api/conversations/:id/btw/stream', async ({ req, res }, params) => {
    const body = parseSchema(SideQuestionInputSchema, await readJsonBody(req));
    if (typeof facade.getConversation === 'function' && !facade.getConversation(params.id)) {
      throw Object.assign(new Error(`Conversation not found: ${params.id}`), { status: 404, code: 'NOT_FOUND' });
    }
    writeSseHeaders(res);
    const abortController = new AbortController();
    const detach = attachDisconnectAbort(req, res, abortController);
    try {
      const result = typeof facade.askSideQuestionStream === 'function'
        ? await facade.askSideQuestionStream(params.id, body, {
            signal: abortController.signal,
            onMeta: (meta) => writeSseEvent(res, 'meta', meta),
            onToolStep: (step) => writeSseEvent(res, 'tool', step),
            onDelta: (delta) => { if (delta) writeSseEvent(res, 'delta', { delta }); },
          })
        : await facade.askSideQuestion(params.id, body);
      if (!abortController.signal.aborted) writeSseEvent(res, 'done', result);
    } catch (err) {
      if (!abortController.signal.aborted) writeSseEvent(res, 'error', extractStreamError(err));
    } finally {
      detach();
      if (!res.writableEnded && !res.destroyed) res.end();
    }
  });
}
