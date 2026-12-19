/**
 * Purpose: HTTP REST route builders for Workbench Settings and writable Partner CRUD endpoints.
 * Context: Keeps daemon-http-server.ts within file size limits while exposing /api/settings and /api/partners/* mutations.
 * Exports/Usage: Export buildSettingsAndPartnerCrudRoutes and HttpRouteHelpers from './settings-partner-routes.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), zod, and ../contracts.ts.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { z } from 'zod';
import {
  RestoreBundledPartnersInputSchema,
  UpdateWorkbenchSettingsInputSchema,
  UpsertPartnerWithGrantsInputSchema,
  type DaemonServiceFacade,
} from '../contracts.ts';

export interface RouteRequestContext {
  req: IncomingMessage;
  res: ServerResponse;
  url: URL;
}

export type RouteParams = Record<string, string>;
export type RouteHandler = (ctx: RouteRequestContext, params: RouteParams) => Promise<void> | void;

export interface RouteDef {
  method: string;
  pattern: RegExp;
  paramNames: readonly string[];
  handler: RouteHandler;
}

export interface HttpRouteHelpers {
  route(method: string, pathSpec: string, handler: RouteHandler): RouteDef;
  sendJson(res: ServerResponse, status: number, body: unknown): void;
  readJsonBody(req: IncomingMessage): Promise<unknown>;
  parseSchema<T, Input = T>(schema: z.ZodType<T, z.ZodTypeDef, Input>, raw: unknown): T;
}

export function buildSettingsAndPartnerCrudRoutes(
  facade: DaemonServiceFacade,
  helpers: HttpRouteHelpers,
): RouteDef[] {
  const { route, sendJson, readJsonBody, parseSchema } = helpers;
  return [
    route('GET', '/api/settings', ({ res }) => {
      sendJson(res, 200, { ok: true, data: facade.getSettings() });
    }),
    route('PUT', '/api/settings', async ({ req, res }) => {
      const input = parseSchema(UpdateWorkbenchSettingsInputSchema, await readJsonBody(req));
      sendJson(res, 200, { ok: true, data: facade.updateSettings(input) });
    }),
    route('GET', '/api/partners/bundled', async ({ res }) => {
      sendJson(res, 200, { ok: true, data: await facade.listBundledPartners() });
    }),
    route('POST', '/api/partners/restore-bundled', async ({ req, res }) => {
      const input = parseSchema(RestoreBundledPartnersInputSchema, await readJsonBody(req));
      sendJson(res, 200, { ok: true, data: await facade.restoreBundledPartners(input) });
    }),
    route('GET', '/api/partners/:id/detail', async ({ res }, params) => {
      sendJson(res, 200, { ok: true, data: await facade.getPartnerDetail(params.id) });
    }),
    route('POST', '/api/partners', async ({ req, res }) => {
      const input = parseSchema(UpsertPartnerWithGrantsInputSchema, await readJsonBody(req));
      sendJson(res, 201, { ok: true, data: await facade.createPartner(input) });
    }),
    route('PUT', '/api/partners/:id', async ({ req, res }, params) => {
      const input = parseSchema(UpsertPartnerWithGrantsInputSchema, await readJsonBody(req));
      sendJson(res, 200, { ok: true, data: await facade.updatePartner(params.id, input) });
    }),
    route('DELETE', '/api/partners/:id', async ({ res }, params) => {
      sendJson(res, 200, { ok: true, data: await facade.deletePartner(params.id) });
    }),
  ];
}
