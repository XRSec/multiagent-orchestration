/**
 * Purpose: HTTP REST route builders for Track T104/T141 unified media library, remote URL scan/import, and immutable blob serving.
 * Context: Exposes /api/media/images, /api/media/blobs/:filename, /api/media/scan-icons, and /api/media/import-url.
 * Exports/Usage: Export buildMediaRoutes from './http/media-routes.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), ../contracts.ts, and ./settings-partner-routes.ts.
 */
import type { ServerResponse } from 'node:http';
import {
  ImportMediaFromUrlInputSchema,
  MediaError,
  ScanMediaIconsInputSchema,
  UploadMediaImageInputSchema,
  type DaemonMediaFacade,
  type DaemonServiceFacade,
} from '../contracts.ts';
import type { HttpRouteHelpers, RouteDef, RouteHandler } from './settings-partner-routes.ts';

function requireMediaFacade(facade: DaemonServiceFacade): DaemonMediaFacade {
  if (facade.media) return facade.media;
  throw new MediaError(501, 'NOT_IMPLEMENTED', 'Media service is unavailable on this daemon.');
}

function handleMediaError(res: ServerResponse, sendJson: HttpRouteHelpers['sendJson'], err: unknown): void {
  if (err instanceof MediaError) {
    sendJson(res, err.status, {
      ok: false,
      error: { code: err.code, message: err.message, ...(err.refCount !== undefined ? { refCount: err.refCount } : {}) },
    });
    return;
  }
  throw err;
}

function wrapMediaRoute(sendJson: HttpRouteHelpers['sendJson'], fn: RouteHandler): RouteHandler {
  return async (ctx, params) => {
    try {
      await fn(ctx, params);
    } catch (err: unknown) {
      handleMediaError(ctx.res, sendJson, err);
    }
  };
}

function buildRemoteMediaRoutes(facade: DaemonServiceFacade, helpers: HttpRouteHelpers): RouteDef[] {
  const { route, sendJson, readJsonBody, parseSchema } = helpers;
  return [
    route(
      'POST',
      '/api/media/scan-icons',
      wrapMediaRoute(sendJson, async ({ req, res }) => {
        const media = requireMediaFacade(facade);
        if (!media.scanMediaIcons) {
          throw new MediaError(501, 'NOT_IMPLEMENTED', 'Media icon scanning is unavailable on this daemon.');
        }
        const body = parseSchema(ScanMediaIconsInputSchema, await readJsonBody(req));
        sendJson(res, 200, { ok: true, data: await media.scanMediaIcons(body) });
      }),
    ),
    route(
      'POST',
      '/api/media/import-url',
      wrapMediaRoute(sendJson, async ({ req, res }) => {
        const media = requireMediaFacade(facade);
        if (!media.importMediaFromUrl) {
          throw new MediaError(501, 'NOT_IMPLEMENTED', 'Remote media import is unavailable on this daemon.');
        }
        const body = parseSchema(ImportMediaFromUrlInputSchema, await readJsonBody(req));
        const result = await media.importMediaFromUrl(body);
        sendJson(res, result.saved ? 201 : 200, { ok: true, data: result });
      }),
    ),
  ];
}

export function buildMediaRoutes(facade: DaemonServiceFacade, helpers: HttpRouteHelpers): RouteDef[] {
  const { route, sendJson, readJsonBody, parseSchema } = helpers;
  return [
    route('GET', '/api/media/images', wrapMediaRoute(sendJson, ({ res }) => {
      sendJson(res, 200, { ok: true, data: { images: requireMediaFacade(facade).listMediaImages() } });
    })),
    route('POST', '/api/media/images', wrapMediaRoute(sendJson, async ({ req, res }) => {
      const body = parseSchema(UploadMediaImageInputSchema, await readJsonBody(req));
      sendJson(res, 201, { ok: true, data: await requireMediaFacade(facade).uploadMediaImage(body) });
    })),
    route('GET', '/api/media/blobs/:filename', wrapMediaRoute(sendJson, async ({ res }, params) => {
      const blob = await requireMediaFacade(facade).readMediaBlob(params.filename);
      res.statusCode = 200;
      res.setHeader('Content-Type', blob.mimeType);
      res.setHeader('Content-Length', String(blob.bytes.byteLength));
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
      res.end(blob.bytes);
    })),
    route('DELETE', '/api/media/images/:hash', wrapMediaRoute(sendJson, async ({ res }, params) => {
      sendJson(res, 200, { ok: true, data: await requireMediaFacade(facade).deleteMediaImage(params.hash) });
    })),
    ...buildRemoteMediaRoutes(facade, helpers),
  ];
}
