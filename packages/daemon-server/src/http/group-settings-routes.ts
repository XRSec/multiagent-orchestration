/**
 * Purpose: HTTP REST route builders for Track T36 group conversation settings and member management.
 * Context: Exposes PATCH group-settings and POST/PATCH/DELETE members endpoints while keeping daemon-http-server.ts compact.
 * Exports/Usage: Export buildGroupSettingsRoutes from './http/group-settings-routes.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), ../contracts.ts, and ./settings-partner-routes.ts.
 */
import type { ServerResponse } from 'node:http';
import {
  AddGroupMemberInputSchema,
  GroupSettingsError,
  RestoreBundledGroupsInputSchema,
  UpdateGroupMemberInputSchema,
  UpdateGroupSettingsInputSchema,
  type DaemonBundledGroupsFacade,
  type DaemonGroupSettingsFacade,
  type DaemonServiceFacade,
} from '../contracts.ts';
import type { HttpRouteHelpers, RouteDef, RouteHandler } from './settings-partner-routes.ts';

function requireGroupSettings(facade: DaemonServiceFacade): DaemonGroupSettingsFacade {
  if (facade.groupSettings) return facade.groupSettings;
  throw new GroupSettingsError(501, 'NOT_IMPLEMENTED', 'Group settings facade is unavailable on this daemon.');
}

function requireBundledGroups(facade: DaemonServiceFacade): DaemonBundledGroupsFacade {
  if (facade.bundledGroups) return facade.bundledGroups;
  throw new GroupSettingsError(501, 'NOT_IMPLEMENTED', 'Bundled groups facade is unavailable on this daemon.');
}

function handleGroupSettingsError(res: ServerResponse, sendJson: HttpRouteHelpers['sendJson'], err: unknown): void {
  if (err instanceof GroupSettingsError) {
    sendJson(res, err.status, { ok: false, error: { code: err.code, message: err.message } });
    return;
  }
  throw err;
}

function wrapRoute(sendJson: HttpRouteHelpers['sendJson'], fn: RouteHandler): RouteHandler {
  return async (ctx, params) => {
    try {
      await fn(ctx, params);
    } catch (err: unknown) {
      handleGroupSettingsError(ctx.res, sendJson, err);
    }
  };
}

function buildMemberRoutes(
  facade: DaemonServiceFacade,
  { route, sendJson, readJsonBody, parseSchema }: HttpRouteHelpers,
): RouteDef[] {
  return [
    route(
      'PATCH',
      '/api/conversations/:id/group-settings',
      wrapRoute(sendJson, async ({ req, res }, params) => {
        const gs = requireGroupSettings(facade);
        const body = parseSchema(UpdateGroupSettingsInputSchema, await readJsonBody(req));
        sendJson(res, 200, { ok: true, data: await gs.updateGroupSettings(params.id, body) });
      }),
    ),
    route(
      'POST',
      '/api/conversations/:id/members',
      wrapRoute(sendJson, async ({ req, res }, params) => {
        const gs = requireGroupSettings(facade);
        const body = parseSchema(AddGroupMemberInputSchema, await readJsonBody(req));
        sendJson(res, 200, { ok: true, data: await gs.addGroupMember(params.id, body) });
      }),
    ),
    route(
      'PATCH',
      '/api/conversations/:id/members/:partnerId',
      wrapRoute(sendJson, async ({ req, res }, params) => {
        const gs = requireGroupSettings(facade);
        const body = parseSchema(UpdateGroupMemberInputSchema, await readJsonBody(req));
        sendJson(res, 200, { ok: true, data: await gs.updateGroupMember(params.id, params.partnerId, body) });
      }),
    ),
    route(
      'DELETE',
      '/api/conversations/:id/members/:partnerId',
      wrapRoute(sendJson, async ({ res }, params) => {
        const gs = requireGroupSettings(facade);
        sendJson(res, 200, { ok: true, data: await gs.removeGroupMember(params.id, params.partnerId) });
      }),
    ),
  ];
}

function buildBundledGroupRoutes(
  facade: DaemonServiceFacade,
  { route, sendJson, readJsonBody, parseSchema }: HttpRouteHelpers,
): RouteDef[] {
  return [
    route(
      'GET',
      '/api/groups/bundled',
      wrapRoute(sendJson, async ({ res }) => {
        const bg = requireBundledGroups(facade);
        sendJson(res, 200, { ok: true, data: await bg.listBundledGroups() });
      }),
    ),
    route(
      'POST',
      '/api/groups/restore-bundled',
      wrapRoute(sendJson, async ({ req, res }) => {
        const bg = requireBundledGroups(facade);
        const body = parseSchema(RestoreBundledGroupsInputSchema, await readJsonBody(req));
        sendJson(res, 200, { ok: true, data: await bg.restoreBundledGroups(body) });
      }),
    ),
  ];
}

export function buildGroupSettingsRoutes(
  facade: DaemonServiceFacade,
  helpers: HttpRouteHelpers,
): RouteDef[] {
  return [...buildMemberRoutes(facade, helpers), ...buildBundledGroupRoutes(facade, helpers)];
}
