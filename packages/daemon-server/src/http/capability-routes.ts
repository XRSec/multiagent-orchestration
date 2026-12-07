/**
 * Purpose: HTTP REST route builders for MBot self-owned capability pool (.mbot/skills & .mbot/mcp.json).
 * Context: Exposes /api/capabilities/* CRUD and lock-free local importer endpoints on DaemonHttpServer.
 * Exports/Usage: Export buildCapabilityRoutes from './capability-routes.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), ../contracts.ts, and ./settings-partner-routes.ts.
 */
import {
  ImportLocalCapabilitiesBodySchema,
  UpsertCapabilityMcpBodySchema,
  UpsertCapabilitySkillBodySchema,
  type DaemonServiceFacade,
} from '../contracts.ts';
import type { HttpRouteHelpers, RouteDef } from './settings-partner-routes.ts';

function requireBodyId(id: string | undefined, kind: string): string {
  if (!id || !id.trim()) {
    throw new Error(`${kind} id is required in request body.`);
  }
  return id.trim();
}

function buildSkillCapabilityRoutes(facade: DaemonServiceFacade, helpers: HttpRouteHelpers): RouteDef[] {
  const { route, sendJson, readJsonBody, parseSchema } = helpers;
  return [
    route('GET', '/api/capabilities/skills/:id', ({ res }, params) => {
      const skill = facade.getCapabilitySkill(params.id);
      if (!skill) throw new Error(`Skill not found: ${params.id}`);
      sendJson(res, 200, { ok: true, data: skill });
    }),
    route('POST', '/api/capabilities/skills', async ({ req, res }) => {
      const body = parseSchema(UpsertCapabilitySkillBodySchema, await readJsonBody(req));
      const id = requireBodyId(body.id, 'Skill');
      sendJson(res, 201, { ok: true, data: facade.upsertCapabilitySkill({ id, content: body.content }) });
    }),
    route('PUT', '/api/capabilities/skills/:id', async ({ req, res }, params) => {
      const body = parseSchema(UpsertCapabilitySkillBodySchema, await readJsonBody(req));
      sendJson(res, 200, { ok: true, data: facade.upsertCapabilitySkill({ id: params.id, content: body.content }) });
    }),
    route('DELETE', '/api/capabilities/skills/:id', ({ res }, params) => {
      const deleted = facade.deleteCapabilitySkill(params.id);
      if (!deleted) throw new Error(`Skill not found: ${params.id}`);
      sendJson(res, 200, { ok: true, data: { deleted: true, id: params.id } });
    }),
  ];
}

function buildMcpCapabilityRoutes(facade: DaemonServiceFacade, helpers: HttpRouteHelpers): RouteDef[] {
  const { route, sendJson, readJsonBody, parseSchema } = helpers;
  return [
    route('POST', '/api/capabilities/mcp', async ({ req, res }) => {
      const body = parseSchema(UpsertCapabilityMcpBodySchema, await readJsonBody(req));
      const id = requireBodyId(body.id, 'MCP server');
      sendJson(res, 201, {
        ok: true,
        data: facade.upsertCapabilityMcp({
          id, spec: body.spec, enabled: body.enabled, description: body.description, source: body.source,
        }),
      });
    }),
    route('PUT', '/api/capabilities/mcp/:id', async ({ req, res }, params) => {
      const body = parseSchema(UpsertCapabilityMcpBodySchema, await readJsonBody(req));
      sendJson(res, 200, {
        ok: true,
        data: facade.upsertCapabilityMcp({
          id: params.id, spec: body.spec, enabled: body.enabled, description: body.description, source: body.source,
        }),
      });
    }),
    route('DELETE', '/api/capabilities/mcp/:id', ({ res }, params) => {
      const deleted = facade.deleteCapabilityMcp(params.id);
      if (!deleted) throw new Error(`MCP server not found: ${params.id}`);
      sendJson(res, 200, { ok: true, data: { deleted: true, id: params.id } });
    }),
  ];
}

export function buildCapabilityRoutes(
  facade: DaemonServiceFacade,
  helpers: HttpRouteHelpers,
): RouteDef[] {
  const { route, sendJson, readJsonBody, parseSchema } = helpers;
  return [
    route('GET', '/api/capabilities', ({ res }) => {
      sendJson(res, 200, { ok: true, data: facade.listCapabilities() });
    }),
    ...buildSkillCapabilityRoutes(facade, helpers),
    ...buildMcpCapabilityRoutes(facade, helpers),
    route('POST', '/api/capabilities/import-local', async ({ req, res }) => {
      const body = parseSchema(ImportLocalCapabilitiesBodySchema, await readJsonBody(req));
      if (body.mode === 'scan') {
        sendJson(res, 200, { ok: true, data: { candidates: facade.scanLocalCapabilities() } });
        return;
      }
      sendJson(res, 200, {
        ok: true,
        data: facade.importLocalCapabilities({
          skillIds: body.skillIds, mcpIds: body.mcpIds, overwrite: body.overwrite, candidates: body.candidates,
        }),
      });
    }),
  ];
}
