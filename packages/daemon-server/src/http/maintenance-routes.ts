/**
 * Purpose: HTTP REST route builders for GET /api/maintenance/storage and POST /api/maintenance/prune.
 * Context: Exposes read-only storage inventory diagnostics and dry-run-by-default prose-preserving prune/GC endpoints via runtime-control-routes.ts.
 * Exports/Usage: Export buildMaintenanceRoutes, MaintenanceRoutesOptions, and StoragePruneRequestSchema from './maintenance-routes.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), zod, ../contracts.ts, ../maintenance/index.ts.
 */
import { z } from 'zod';
import type { DaemonServiceFacade } from '../contracts.ts';
import type { DaemonSqliteStore } from '../db/sqlite-store.ts';
import { inspectStorageInventory, runStoragePrune } from '../maintenance/index.ts';
import type { MediaService } from '../media/media-service.ts';
import type { HttpRouteHelpers, RouteDef } from './settings-partner-routes.ts';

export const StoragePruneRequestSchema = z.object({
  dryRun: z.boolean().optional(),
  pruneStreamEvents: z.boolean().optional(),
  retainStreamEvents: z.number().int().min(0).max(1_000_000).optional(),
  pruneTurnFileSnapshots: z.boolean().optional(),
  retainSnapshotDays: z.number().min(0).max(3650).optional(),
  pruneManagedHarnessPayloads: z.boolean().optional(),
  retainRunDays: z.number().min(0).max(3650).optional(),
  pruneMessageTrajectories: z.boolean().optional(),
  retainTrajectoryDays: z.number().min(0).max(3650).optional(),
  conversationId: z.string().min(1).optional(),
  dropTrajectoryRef: z.boolean().optional(),
  gcOrphanAgyBrains: z.boolean().optional(),
  agyBrainMaxAgeDays: z.number().min(0).max(3650).optional(),
  gcOrphanClaudeArtifacts: z.boolean().optional(),
  claudeMinAgeDays: z.number().min(0).max(3650).optional(),
  includeClaudeTranscripts: z.boolean().optional(),
  gcOrphanMediaBlobs: z.boolean().optional(),
  vacuum: z.boolean().optional(),
});

export interface MaintenanceRoutesOptions {
  readonly stateDir?: string;
}

interface FacadeWithStorage {
  readonly store?: DaemonSqliteStore;
  readonly media?: MediaService;
  readonly sessionPool?: { readonly stateDir?: string };
  readonly engineService?: { readonly agyAccountPool?: { readonly stateDir?: string } };
}

function resolveStateDir(facade: DaemonServiceFacade, explicit?: string): string | undefined {
  if (explicit?.trim()) return explicit.trim();
  const candidate = facade as unknown as FacadeWithStorage;
  const fromPool = candidate.sessionPool?.stateDir ?? candidate.engineService?.agyAccountPool?.stateDir;
  if (typeof fromPool === 'string' && fromPool.trim()) return fromPool.trim();
  try {
    const healthDir = facade.getHealth().stateDir;
    if (typeof healthDir === 'string' && healthDir.trim()) return healthDir.trim();
  } catch { /* Ignore health read failure. */ }
  return undefined;
}

function isDaemonBusy(facade: DaemonServiceFacade): boolean {
  try {
    const health = facade.getHealth();
    if ((health.runningTurns ?? 0) > 0 || (health.activeManagedRuns ?? 0) > 0 || (health.activeDispatchJobs ?? 0) > 0) {
      return true;
    }
  } catch { /* Ignore health read failure. */ }
  if ((facade.listActiveTurns?.().length ?? 0) > 0) return true;
  if ((facade.listRunningManagedHarnesses?.().length ?? 0) > 0) return true;
  return false;
}

export function buildMaintenanceRoutes(
  facade: DaemonServiceFacade,
  helpers: HttpRouteHelpers,
  options?: MaintenanceRoutesOptions,
): RouteDef[] {
  const { route, sendJson, readJsonBody, parseSchema } = helpers;
  return [
    route('GET', '/api/maintenance/storage', ({ res }) => {
      const store = (facade as unknown as FacadeWithStorage).store;
      if (!store?.db) {
        sendJson(res, 501, {
          ok: false,
          error: { code: 'NOT_IMPLEMENTED', message: 'SQLite storage store is unavailable on this daemon.' },
        });
        return;
      }
      const stateDir = resolveStateDir(facade, options?.stateDir);
      sendJson(res, 200, { ok: true, data: inspectStorageInventory(store.db, stateDir) });
    }),
    route('POST', '/api/maintenance/prune', async ({ req, res }) => {
      const body = parseSchema(StoragePruneRequestSchema, await readJsonBody(req));
      const internals = facade as unknown as FacadeWithStorage;
      if (!internals.store?.db) {
        sendJson(res, 501, {
          ok: false,
          error: { code: 'NOT_IMPLEMENTED', message: 'SQLite storage store is unavailable on this daemon.' },
        });
        return;
      }
      const stateDir = resolveStateDir(facade, options?.stateDir);
      const data = await runStoragePrune({
        db: internals.store.db,
        stateDir,
        mediaService: internals.media,
        isBusy: () => isDaemonBusy(facade),
        options: body,
      });
      sendJson(res, 200, { ok: true, data });
    }),
  ];
}
