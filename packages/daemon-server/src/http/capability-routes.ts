/**
 * Purpose: HTTP REST route builders for MBot self-owned capability pool (.mbot/skills & .mbot/mcp.json).
 * Context: Exposes /api/capabilities/* CRUD and lock-free local importer endpoints on DaemonHttpServer.
 * Exports/Usage: Export buildCapabilityRoutes from './capability-routes.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), ../contracts.ts, and ./settings-partner-routes.ts.
 */
import {
  ImportDiscoveredSkillBodySchema,
  ImportLocalCapabilitiesBodySchema,
  ImportPluginBodySchema,
  SKILL_POOL_KINDS,
  UpsertCapabilityMcpBodySchema,
  UpsertCapabilitySkillBodySchema,
  type DaemonServiceFacade,
  type SkillPoolKind,
} from '../contracts.ts';
import type { HttpRouteHelpers, RouteDef } from './settings-partner-routes.ts';

function requireBodyId(id: string | undefined, kind: string): string {
  if (!id || !id.trim()) {
    throw new Error(`${kind} id is required in request body.`);
  }
  return id.trim();
}

function readOptionalQueryParam(query: URLSearchParams, key: string): string | undefined {
  const raw = query.get(key);
  if (raw === null) return undefined;
  if (raw.includes('\0')) throw new Error(`Invalid query parameter "${key}".`);
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function readOptionalPoolParam(query: URLSearchParams): SkillPoolKind | undefined {
  const raw = readOptionalQueryParam(query, 'pool');
  if (!raw) return undefined;
  if ((SKILL_POOL_KINDS as readonly string[]).includes(raw)) return raw as SkillPoolKind;
  throw new Error(`Invalid pool "${raw}": expected "global" or "bot".`);
}

function buildSkillCapabilityRoutes(facade: DaemonServiceFacade, helpers: HttpRouteHelpers): RouteDef[] {
  const { route, sendJson, readJsonBody, parseSchema } = helpers;
  return [
    route('GET', '/api/capabilities/skills', async ({ res, url }) => {
      const cwd = readOptionalQueryParam(url.searchParams, 'cwd');
      const partnerId = readOptionalQueryParam(url.searchParams, 'partnerId');
      const items = await facade.listDiscoveredSkills({
        ...(cwd ? { cwd } : {}),
        ...(partnerId ? { partnerId } : {}),
      });
      sendJson(res, 200, { ok: true, data: { items } });
    }),
    route('GET', '/api/capabilities/skills/updates', ({ res, url }) => {
      const rawForce = url.searchParams.get('force');
      const force = rawForce === '1' || rawForce === 'true';
      sendJson(res, 200, { ok: true, data: facade.checkSkillUpdates({ force }) });
    }),
    route('GET', '/api/capabilities/skills/:id', ({ res, url }, params) => {
      const pool = readOptionalPoolParam(url.searchParams);
      const skill = facade.getCapabilitySkill(params.id, pool ? { pool } : undefined);
      if (!skill) throw new Error(`Skill not found: ${params.id}`);
      sendJson(res, 200, { ok: true, data: skill });
    }),
    route('POST', '/api/capabilities/skills/import', async ({ req, res }) => {
      const body = parseSchema(ImportDiscoveredSkillBodySchema, await readJsonBody(req));
      const skill = await facade.importDiscoveredSkill(body);
      sendJson(res, 200, { ok: true, data: { skill } });
    }),
    route('POST', '/api/capabilities/skills/:id/sync-update', ({ res }, params) => {
      sendJson(res, 200, { ok: true, data: facade.syncSkillUpdate(params.id) });
    }),
    route('POST', '/api/capabilities/skills', async ({ req, res }) => {
      const body = parseSchema(UpsertCapabilitySkillBodySchema, await readJsonBody(req));
      const id = requireBodyId(body.id, 'Skill');
      sendJson(res, 201, {
        ok: true,
        data: facade.upsertCapabilitySkill({ id, content: body.content, pool: body.pool, partnerId: body.partnerId }),
      });
    }),
    route('PUT', '/api/capabilities/skills/:id', async ({ req, res }, params) => {
      const body = parseSchema(UpsertCapabilitySkillBodySchema, await readJsonBody(req));
      sendJson(res, 200, {
        ok: true,
        data: facade.upsertCapabilitySkill({ id: params.id, content: body.content, pool: body.pool, partnerId: body.partnerId }),
      });
    }),
    route('DELETE', '/api/capabilities/skills/:id', ({ res, url }, params) => {
      const pool = readOptionalPoolParam(url.searchParams);
      const deleted = facade.deleteCapabilitySkill(params.id, pool ? { pool } : undefined);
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
    route('GET', '/api/capabilities/plugins', ({ res }) => {
      sendJson(res, 200, { ok: true, data: facade.listDiscoveredPlugins() });
    }),
    route('POST', '/api/capabilities/plugins/import', async ({ req, res }) => {
      const body = parseSchema(ImportPluginBodySchema, await readJsonBody(req));
      sendJson(res, 200, { ok: true, data: await facade.importDiscoveredPlugin(body) });
    }),
    route('POST', '/api/capabilities/import-local', async ({ req, res }) => {
      const body = parseSchema(ImportLocalCapabilitiesBodySchema, await readJsonBody(req));
      if (body.mode === 'scan') {
        sendJson(res, 200, { ok: true, data: { candidates: facade.scanLocalCapabilities() } });
        return;
      }
      sendJson(res, 200, {
        ok: true,
        data: facade.importLocalCapabilities({
          skillIds: body.skillIds, mcpIds: body.mcpIds, overwrite: body.overwrite,
          pool: body.pool, partnerId: body.partnerId, candidates: body.candidates,
        }),
      });
    }),
  ];
}
