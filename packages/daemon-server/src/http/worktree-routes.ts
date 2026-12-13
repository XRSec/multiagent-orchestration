/**
 * Purpose: HTTP REST route builder for Git worktree isolation, orphan cleanup, and safe deletion.
 * Context: Delegated from workspace-dir-routes.ts so daemon-http-server.ts stays within size budgets (T127, Cindy #15134).
 * Exports/Usage: Export buildWorktreeRoutes from './worktree-routes.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), zod, ../contracts.ts, and ../orchestrator/git-worktree-manager.ts.
 */
import { z } from 'zod';
import type { DaemonServiceFacade } from '../contracts.ts';
import {
  createIsolatedWorktree,
  listManagedWorktrees,
  listPreparingMarkers,
  reclaimOrphanPreparingWorktrees,
  removeManagedWorktree,
} from '../orchestrator/git-worktree-manager.ts';
import type { HttpRouteHelpers, RouteDef } from './settings-partner-routes.ts';
import { httpErr, resolveCwd } from './workspace-files-roots.ts';

const CreateWorktreeBodySchema = z
  .object({
    cwd: z.string().min(1).optional(),
    repoRoot: z.string().min(1).optional(),
    baseRef: z.string().min(1).optional(),
    branchName: z.string().min(1).optional(),
    taskLabel: z.string().min(1).optional(),
    worktreeRootDir: z.string().min(1).optional(),
  })
  .refine((b) => Boolean(b.taskLabel?.trim() || b.branchName?.trim()), {
    message: 'Either taskLabel or branchName must be non-empty.',
  });

const PruneWorktreesBodySchema = z.object({
  cwd: z.string().min(1).optional(),
  repoRoot: z.string().min(1).optional(),
  worktreeRootDir: z.string().min(1).optional(),
});

const DeleteWorktreeBodySchema = z.object({
  cwd: z.string().min(1).optional(),
  repoRoot: z.string().min(1).optional(),
  worktreePath: z.string().min(1).optional(),
  force: z.boolean().optional(),
});

function parseBoolParam(raw: string | null): boolean {
  return raw === '1' || raw === 'true';
}

export function buildWorktreeRoutes(
  facade: DaemonServiceFacade,
  helpers: HttpRouteHelpers,
): RouteDef[] {
  const { route, sendJson, readJsonBody, parseSchema } = helpers;
  return [
    route('GET', '/api/workspaces/worktrees', async ({ res, url }) => {
      const repoRoot = resolveCwd(facade, url.searchParams.get('cwd'));
      const worktreeRootDir = url.searchParams.get('worktreeRootDir')?.trim() || undefined;
      const [worktrees, preparingMarkers] = await Promise.all([
        listManagedWorktrees(repoRoot, { worktreeRootDir }),
        listPreparingMarkers(repoRoot, { worktreeRootDir }),
      ]);
      const orphanPreparing = preparingMarkers.filter((marker) => marker.isOrphan);
      sendJson(res, 200, { ok: true, data: { repoRoot, worktrees, orphanPreparing, preparingMarkers } });
    }),
    route('POST', '/api/workspaces/worktrees', async ({ req, res }) => {
      const input = parseSchema(CreateWorktreeBodySchema, await readJsonBody(req));
      const repoRoot = resolveCwd(facade, input.repoRoot ?? input.cwd ?? null);
      const taskLabel = input.taskLabel?.trim() || input.branchName!.trim();
      const created = await createIsolatedWorktree({
        repoRoot,
        baseRef: input.baseRef,
        branchName: input.branchName,
        taskLabel,
        worktreeRootDir: input.worktreeRootDir,
      });
      sendJson(res, 201, { ok: true, data: created });
    }),
    route('POST', '/api/workspaces/worktrees/prune', async ({ req, res, url }) => {
      const input = parseSchema(PruneWorktreesBodySchema, await readJsonBody(req));
      const repoRoot = resolveCwd(facade, input.repoRoot ?? input.cwd ?? url.searchParams.get('cwd'));
      const worktreeRootDir = input.worktreeRootDir?.trim() || url.searchParams.get('worktreeRootDir')?.trim() || undefined;
      const result = await reclaimOrphanPreparingWorktrees(repoRoot, { worktreeRootDir });
      sendJson(res, 200, { ok: true, data: result });
    }),
    route('DELETE', '/api/workspaces/worktrees', async ({ req, res, url }) => {
      const input = parseSchema(DeleteWorktreeBodySchema, await readJsonBody(req));
      const repoRoot = resolveCwd(facade, input.repoRoot ?? input.cwd ?? url.searchParams.get('cwd'));
      const worktreePath = (input.worktreePath ?? url.searchParams.get('worktreePath') ?? '').trim();
      if (!worktreePath) throw httpErr(400, 'VALIDATION_ERROR', 'worktreePath is required.');
      const force = input.force ?? parseBoolParam(url.searchParams.get('force'));
      const result = await removeManagedWorktree({ repoRoot, worktreePath, force });
      if (result.ok) {
        sendJson(res, 200, { ok: true, data: result });
        return;
      }
      const status = result.reason === 'not_found' ? 404 : 409;
      const code = (result.reason ?? 'worktree_remove_failed').toUpperCase();
      sendJson(res, status, {
        ok: false,
        error: { code, message: result.error ?? 'Failed to remove worktree.' },
        data: result,
      });
    }),
  ];
}
