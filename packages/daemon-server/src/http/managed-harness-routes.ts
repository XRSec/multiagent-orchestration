/**
 * Purpose: HTTP REST route builder for Broker-managed child harness spawn, inspection, wait, steer, and abort.
 * Context: Exposes /api/conversations/:id/managed-harnesses and /api/managed-harnesses/* endpoints for Web UI & CLI fallback.
 * Exports/Usage: Export buildManagedHarnessRoutes from './managed-harness-routes.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), zod, ../contracts.ts, and ./settings-partner-routes.ts.
 */
import { z } from 'zod';
import {
  ContinueManagedHarnessBodySchema,
  SpawnManagedHarnessBodySchema,
  SteerManagedHarnessBodySchema,
  toSlimManagedHarnessRun,
  type DaemonServiceFacade,
  type ListManagedHarnessesOptions,
  type ManagedHarnessRunRecord,
} from '../contracts.ts';
import type { HttpRouteHelpers, RouteDef } from './settings-partner-routes.ts';

const DEFAULT_CONV_HARNESS_LIMIT = 80;
const DEFAULT_GLOBAL_HARNESS_LIMIT = 50;
const MAX_HARNESS_LIMIT = 200;

type FacadeWithSlimHarnesses = DaemonServiceFacade & {
  readonly managedHarnessManager?: {
    listManagedHarnessesSlim(conversationId?: string, options?: ListManagedHarnessesOptions): ManagedHarnessRunRecord[];
  };
};

function parseListQueryOptions(url: URL, defaultLimit: number): { limit: number; offset: number; includeDetails: boolean } {
  const rawLimit = Number(url.searchParams.get('limit'));
  const limit = Number.isInteger(rawLimit) && rawLimit > 0 ? Math.min(rawLimit, MAX_HARNESS_LIMIT) : defaultLimit;
  const rawOffset = Number(url.searchParams.get('offset'));
  const offset = Number.isInteger(rawOffset) && rawOffset >= 0 ? rawOffset : 0;
  const summaryParam = url.searchParams.get('summary');
  const includeParam = url.searchParams.get('includeDetails');
  const includeDetails = (includeParam === '1' || includeParam === 'true') && summaryParam !== '1' && summaryParam !== 'true';
  return { limit, offset, includeDetails };
}

function queryManagedHarnessList(
  facade: DaemonServiceFacade,
  conversationId: string | undefined,
  url: URL,
  defaultLimit: number,
): ManagedHarnessRunRecord[] {
  const { limit, offset, includeDetails } = parseListQueryOptions(url, defaultLimit);
  if (includeDetails) {
    return facade.listManagedHarnesses(conversationId).slice(offset, offset + limit);
  }
  const slimFn = facade.listManagedHarnessesSlim ?? (facade as FacadeWithSlimHarnesses).managedHarnessManager?.listManagedHarnessesSlim?.bind((facade as FacadeWithSlimHarnesses).managedHarnessManager);
  if (slimFn) return slimFn(conversationId, { limit, offset });
  return facade.listManagedHarnesses(conversationId).slice(offset, offset + limit).map((r) => toSlimManagedHarnessRun(r));
}

const WaitManagedHarnessesBodySchema = z.object({
  runIds: z.array(z.string().trim().min(1)).min(1),
  timeoutMs: z.number().finite().positive().optional(),
});

function buildManagedHarnessActionRoutes(
  facade: DaemonServiceFacade,
  helpers: HttpRouteHelpers,
): RouteDef[] {
  const { route, sendJson, readJsonBody, parseSchema } = helpers;
  return [
    route('POST', '/api/managed-harnesses/wait', async ({ req, res }) => {
      const body = parseSchema(WaitManagedHarnessesBodySchema, await readJsonBody(req));
      const runs = await facade.waitManagedHarnesses(body.runIds, body.timeoutMs);
      sendJson(res, 200, { ok: true, data: { runs } });
    }),
    route('GET', '/api/managed-harnesses/:runId', ({ res }, params) => {
      const run = facade.getManagedHarness(params.runId);
      if (!run) throw new Error(`Managed harness run "${params.runId}" not found.`);
      sendJson(res, 200, { ok: true, data: { run } });
    }),
    route('POST', '/api/managed-harnesses/:runId/steer', async ({ req, res }, params) => {
      const body = parseSchema(SteerManagedHarnessBodySchema, await readJsonBody(req));
      const opts = body.attachments?.length ? { attachments: body.attachments } : undefined;
      const result = await facade.steerManagedHarness(params.runId, body.text ?? '', opts);
      sendJson(res, 200, { ok: true, data: result });
    }),
    route('POST', '/api/managed-harnesses/:runId/continue', async ({ req, res }, params) => {
      if (!facade.continueManagedHarness) throw new Error('Managed harness continuation is unavailable.');
      const body = parseSchema(ContinueManagedHarnessBodySchema, await readJsonBody(req));
      const opts = {
        ...(body.model !== undefined ? { model: body.model } : {}),
        ...(body.effort !== undefined ? { effort: body.effort } : {}),
        ...(body.harness !== undefined ? { harness: body.harness } : {}),
        ...(body.routeId !== undefined ? { routeId: body.routeId } : {}),
        ...(body.providerId !== undefined ? { providerId: body.providerId } : {}),
        ...(body.accountId !== undefined ? { accountId: body.accountId } : {}),
        ...(body.notifyOnComplete !== undefined ? { notifyOnComplete: body.notifyOnComplete } : {}),
        ...(body.attachments?.length ? { attachments: body.attachments } : {}),
      };
      const hasOpts = Object.keys(opts).length > 0;
      sendJson(res, 200, { ok: true, data: await facade.continueManagedHarness(params.runId, body.text ?? '', hasOpts ? opts : undefined) });
    }),
    route('POST', '/api/managed-harnesses/:runId/abort', async ({ res }, params) => {
      const run = await facade.abortManagedHarness(params.runId);
      sendJson(res, 200, { ok: true, data: { run } });
    }),
  ];
}

export function buildManagedHarnessRoutes(
  facade: DaemonServiceFacade,
  helpers: HttpRouteHelpers,
): RouteDef[] {
  const { route, sendJson, readJsonBody, parseSchema } = helpers;
  return [
    route('GET', '/api/conversations/:id/managed-harnesses', ({ res, url }, params) => {
      sendJson(res, 200, { ok: true, data: { runs: queryManagedHarnessList(facade, params.id, url, DEFAULT_CONV_HARNESS_LIMIT) } });
    }),
    route('POST', '/api/conversations/:id/managed-harnesses', async ({ req, res }, params) => {
      const body = parseSchema(SpawnManagedHarnessBodySchema, await readJsonBody(req));
      const run = await facade.spawnManagedHarness({ ...body, parentConversationId: params.id });
      const reg = body.callback ? facade.getCallbackRegistrationByRunId?.(run.runId) : undefined;
      sendJson(res, 201, { ok: true, data: { run, ...(reg ?? {}) } });
    }),
    route('GET', '/api/managed-harnesses', ({ res, url }) => {
      const convId = url.searchParams.get('conversationId')?.trim() || undefined;
      sendJson(res, 200, { ok: true, data: { runs: queryManagedHarnessList(facade, convId, url, DEFAULT_GLOBAL_HARNESS_LIMIT) } });
    }),
    route('POST', '/api/managed-harnesses', async ({ req, res }) => {
      const body = parseSchema(SpawnManagedHarnessBodySchema, await readJsonBody(req));
      const run = await facade.spawnManagedHarness({
        ...body,
        parentConversationId: body.parentConversationId ?? 'standalone',
      });
      const reg = body.callback ? facade.getCallbackRegistrationByRunId?.(run.runId) : undefined;
      sendJson(res, 201, { ok: true, data: { run, ...(reg ?? {}) } });
    }),
    ...buildManagedHarnessActionRoutes(facade, helpers),
  ];
}
