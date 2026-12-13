/**
 * Purpose: HTTP REST route builders for MBot self-owned capability pool (.mbot/skills & .mbot/mcp.json).
 * Context: Exposes /api/capabilities/* CRUD, local importer, and .skill ZIP archive import/export endpoints on DaemonHttpServer.
 * Exports/Usage: Export buildCapabilityRoutes from './capability-routes.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), ../contracts.ts, and ./settings-partner-routes.ts.
 */
import type { IncomingMessage } from 'node:http';
import path from 'node:path';
import { z } from 'zod';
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
import {
  exportSkillArchiveEntry,
  importSkillArchiveEntry,
  type CapabilityDiscoveryContext,
  type ImportSkillArchiveParams,
} from '../capabilities/capability-facade-helper.ts';
import { CapabilityRegistryService } from '../capabilities/registry-service.ts';
import { discoverSkillProgressiveShards, type SkillProgressiveShards } from '../capabilities/skill-archive-codec.ts';
import type { HttpRouteHelpers, RouteDef } from './settings-partner-routes.ts';

const MAX_ARCHIVE_BODY_BYTES = 24 * 1024 * 1024;
const BASE64_RE = /^[A-Za-z0-9+/]*={0,2}$/;

const ImportSkillArchiveBodySchema = z.object({
  archiveBase64: z.string().trim().min(1),
  filename: z.string().trim().min(1).optional(),
  skillId: z.string().trim().min(1).optional(),
  overwrite: z.boolean().optional(),
  pool: z.enum(SKILL_POOL_KINDS).optional(),
  partnerId: z.string().trim().min(1).optional(),
});

function routeError(status: number, code: string, message: string): Error & { status: number; code: string } {
  return Object.assign(new Error(message), { status, code });
}

function requireBodyId(id: string | undefined, kind: string): string {
  if (!id || !id.trim()) throw new Error(`${kind} id is required in request body.`);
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

function enrichSkillSummary<T extends { readonly filePath: string }>(skill: T): T & SkillProgressiveShards {
  return { ...skill, ...discoverSkillProgressiveShards(path.dirname(skill.filePath)) };
}

function resolveCapabilityContext(facade: DaemonServiceFacade): CapabilityDiscoveryContext {
  const candidate = facade as DaemonServiceFacade & {
    readonly sessionPool?: CapabilityDiscoveryContext;
    readonly capabilityRegistry?: CapabilityRegistryService;
  };
  if (candidate.sessionPool?.capabilityRegistry && candidate.sessionPool.registry) {
    return candidate.sessionPool;
  }
  const capabilityRegistry = candidate.capabilityRegistry ?? (() => {
    const stateDir = facade.getHealth?.().stateDir;
    if (!stateDir) throw routeError(501, 'NOT_IMPLEMENTED', 'Capability registry is unavailable on this daemon.');
    return new CapabilityRegistryService(stateDir);
  })();
  return {
    stateDir: capabilityRegistry.mbotDir,
    capabilityRegistry,
    registry: { partnersRootDir: '', statePartnersDir: '', workspaceRoot: '' },
  };
}

async function readRawRequestBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  for await (const chunk of req) {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk) : (chunk as Buffer);
    totalBytes += buf.byteLength;
    if (totalBytes > MAX_ARCHIVE_BODY_BYTES) {
      throw routeError(413, 'PAYLOAD_TOO_LARGE', 'Request body exceeds 24 MiB limit.');
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

function decodeArchiveBase64(rawBase64: string): Buffer {
  const stripped = rawBase64.replace(/^data:[^;,]+;base64,/i, '').replace(/\s+/g, '');
  if (!stripped || stripped.length % 4 === 1 || !BASE64_RE.test(stripped)) {
    throw routeError(400, 'INVALID_BASE64', 'archiveBase64 must be valid non-empty base64 data.');
  }
  const decoded = Buffer.from(stripped, 'base64');
  if (decoded.byteLength === 0) {
    throw routeError(400, 'INVALID_BASE64', 'archiveBase64 decoded to an empty buffer.');
  }
  return decoded;
}

function parseImportArchiveRequest(
  req: IncomingMessage,
  url: URL,
  rawBuf: Buffer,
  parseSchema: HttpRouteHelpers['parseSchema'],
): ImportSkillArchiveParams {
  if (rawBuf.byteLength === 0) {
    throw routeError(400, 'BAD_REQUEST', 'Archive request body must not be empty.');
  }
  const contentType = String(req.headers['content-type'] ?? '').toLowerCase();
  const looksJson = contentType.includes('application/json') || contentType.includes('+json')
    || (!contentType && rawBuf.toString('utf8', 0, Math.min(32, rawBuf.byteLength)).trimStart().startsWith('{'));
  if (looksJson) {
    let parsedJson: unknown;
    try { parsedJson = JSON.parse(rawBuf.toString('utf8')); } catch {
      throw routeError(400, 'INVALID_JSON', 'Request body must be valid JSON.');
    }
    const body = parseSchema(ImportSkillArchiveBodySchema, parsedJson);
    return {
      archiveBuffer: decodeArchiveBase64(body.archiveBase64),
      filename: body.filename,
      skillId: body.skillId,
      overwrite: body.overwrite,
      pool: body.pool,
      partnerId: body.partnerId,
    };
  }
  const headerFilename = typeof req.headers['x-skill-filename'] === 'string'
    ? req.headers['x-skill-filename'].trim() || undefined
    : undefined;
  const overwriteRaw = url.searchParams.get('overwrite');
  return {
    archiveBuffer: rawBuf,
    filename: readOptionalQueryParam(url.searchParams, 'filename') ?? headerFilename,
    skillId: readOptionalQueryParam(url.searchParams, 'skillId') ?? readOptionalQueryParam(url.searchParams, 'id'),
    overwrite: overwriteRaw === '1' || overwriteRaw === 'true',
    pool: readOptionalPoolParam(url.searchParams),
    partnerId: readOptionalQueryParam(url.searchParams, 'partnerId'),
  };
}

function buildArchiveCapabilityRoutes(facade: DaemonServiceFacade, helpers: HttpRouteHelpers): RouteDef[] {
  const { route, sendJson, parseSchema } = helpers;
  return [
    route('POST', '/api/capabilities/skills/import-archive', async ({ req, res, url }) => {
      const rawBuf = await readRawRequestBody(req);
      const params = parseImportArchiveRequest(req, url, rawBuf, parseSchema);
      const installed = await importSkillArchiveEntry(resolveCapabilityContext(facade), params);
      sendJson(res, 200, { ok: true, data: installed });
    }),
    route('GET', '/api/capabilities/skills/:id/export-archive', ({ res, url }, params) => {
      const pool = readOptionalPoolParam(url.searchParams);
      const format = readOptionalQueryParam(url.searchParams, 'format') ?? 'zip';
      if (format !== 'zip' && format !== 'json') {
        throw routeError(400, 'BAD_REQUEST', `Invalid export format "${format}": expected "zip" or "json".`);
      }
      const wrapRaw = readOptionalQueryParam(url.searchParams, 'wrap');
      const wrapInRootDir = wrapRaw === '0' || wrapRaw === 'false' ? false : true;
      const exported = exportSkillArchiveEntry(resolveCapabilityContext(facade), {
        id: params.id, pool, wrapInRootDir,
      });
      if (format === 'json') {
        sendJson(res, 200, {
          ok: true,
          data: {
            id: exported.skillId,
            filename: exported.filename,
            contentType: 'application/zip',
            sizeBytes: exported.archive.byteLength,
            archiveBase64: exported.archive.toString('base64'),
            ...exported.shards,
          },
        });
        return;
      }
      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/zip');
      res.setHeader('Content-Disposition', `attachment; filename="${exported.filename}"`);
      res.setHeader('Content-Length', String(exported.archive.byteLength));
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.end(exported.archive);
    }),
  ];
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
    ...buildArchiveCapabilityRoutes(facade, helpers),
    route('GET', '/api/capabilities/skills/:id', ({ res, url }, params) => {
      const pool = readOptionalPoolParam(url.searchParams);
      const skill = facade.getCapabilitySkill(params.id, pool ? { pool } : undefined);
      if (!skill) throw new Error(`Skill not found: ${params.id}`);
      sendJson(res, 200, { ok: true, data: enrichSkillSummary(skill) });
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
      const snapshot = facade.listCapabilities();
      sendJson(res, 200, {
        ok: true,
        data: {
          ...snapshot,
          skills: snapshot.skills.map(enrichSkillSummary),
          ...(snapshot.botSkills ? { botSkills: snapshot.botSkills.map(enrichSkillSummary) } : {}),
        },
      });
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
