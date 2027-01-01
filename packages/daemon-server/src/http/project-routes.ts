/**
 * Purpose: HTTP REST route builder for first-class project registry, worktree tree aggregation, and safe delete precheck.
 * Context: Mounted by workspace-dir-routes.ts so daemon-http-server.ts stays within size budgets (T149 / A-100).
 * Exports/Usage: Export buildProjectRoutes and BuildProjectRoutesOptions from './project-routes.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), zod, ../contracts.ts, ../projects/index.ts, ./settings-partner-routes.ts.
 */
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import type { DaemonServiceFacade } from '../contracts.ts';
import {
  ProjectService,
  ProjectStore,
  type GitCloneRunner,
  type ListProjectsResult,
} from '../projects/index.ts';
import type { HttpRouteHelpers, RouteDef } from './settings-partner-routes.ts';

const PROJECTS_LIST_CACHE_TTL_MS = 5_000;

function readProjectsStateFingerprint(facade: DaemonServiceFacade): string {
  const db = (facade as FacadeInternals).store?.db;
  const activeCount = typeof facade.listActiveTurns === 'function' ? facade.listActiveTurns().length : 0;
  if (!db || !db.isOpen) return `nodb:${activeCount}`;
  try {
    const row = db
      .prepare('SELECT COUNT(*) AS cnt, MAX(updated_at) AS max_u FROM conversations WHERE trashed_at IS NULL AND archived_at IS NULL')
      .get() as { cnt?: number; max_u?: string | null } | undefined;
    return `${row?.cnt ?? 0}:${row?.max_u ?? ''}:${activeCount}`;
  } catch {
    return `err:${activeCount}`;
  }
}

function createProjectsListCache(facade: DaemonServiceFacade, service: ProjectService) {
  let cached: { data: ListProjectsResult; fingerprint: string; expiresAt: number } | null = null;
  let inflight: Promise<ListProjectsResult> | null = null;
  const invalidate = () => { cached = null; };
  const list = async (forceRefresh: boolean): Promise<ListProjectsResult> => {
    const now = Date.now();
    const fingerprint = readProjectsStateFingerprint(facade);
    if (!forceRefresh && cached && cached.fingerprint === fingerprint && now < cached.expiresAt) {
      return cached.data;
    }
    if (!forceRefresh && inflight) return inflight;
    const task = service.listProjects().then((data) => {
      cached = { data, fingerprint: readProjectsStateFingerprint(facade), expiresAt: Date.now() + PROJECTS_LIST_CACHE_TTL_MS };
      return data;
    }).finally(() => { if (inflight === task) inflight = null; });
    inflight = task;
    return task;
  };
  return { list, invalidate };
}

export interface BuildProjectRoutesOptions {
  readonly store?: ProjectStore;
  readonly service?: ProjectService;
  readonly stateDir?: string;
  readonly cloneRunner?: GitCloneRunner;
}

type FacadeInternals = DaemonServiceFacade & {
  readonly store?: { readonly db?: DatabaseSync };
};

const CreateProjectBodySchema = z.object({
  source: z.enum(['local', 'clone']).optional(),
  name: z.string().trim().min(1).max(160).optional(),
  rootPath: z.string().trim().min(1).optional(),
  creationRoot: z.string().trim().min(1).optional(),
  repositoryUrl: z.string().trim().min(1).optional(),
  extraDirs: z.array(z.string().trim().min(1)).max(20).optional(),
  icon: z.string().trim().max(320).nullable().optional(),
  instructions: z.string().max(50_000).optional(),
  worktreeEnabled: z.boolean().optional(),
  defaultBaseBranch: z.string().trim().min(1).max(200).nullable().optional(),
  pinned: z.boolean().optional(),
  autoResolveWorktree: z.boolean().optional(),
});

const UpdateProjectBodySchema = z.object({
  name: z.string().trim().min(1).max(160).optional(),
  extraDirs: z.array(z.string().trim().min(1)).max(20).optional(),
  icon: z.string().trim().max(320).nullable().optional(),
  instructions: z.string().max(50_000).optional(),
  worktreeEnabled: z.boolean().optional(),
  defaultBaseBranch: z.string().trim().min(1).max(200).nullable().optional(),
  pinned: z.boolean().optional(),
});

const DeleteProjectBodySchema = z.object({
  alsoRemoveCleanWorktrees: z.boolean().optional(),
  forceRemoveDirtyWorktrees: z.boolean().optional(),
  archiveConversations: z.boolean().optional(),
});

const CreateProjectWorktreeBodySchema = z.object({
  branchName: z.string().trim().min(1).max(200).optional(),
  taskLabel: z.string().trim().min(1).max(200).optional(),
  baseRef: z.string().trim().min(1).max(200).optional(),
  worktreeRootDir: z.string().trim().min(1).optional(),
});

function parseBoolParam(raw: string | null): boolean | undefined {
  if (raw === null) return undefined;
  if (raw === '1' || raw === 'true') return true;
  if (raw === '0' || raw === 'false') return false;
  return undefined;
}

function readStateDirSafely(facade: DaemonServiceFacade, explicit?: string): string | undefined {
  if (explicit?.trim()) return explicit.trim();
  try {
    return facade.getHealth().stateDir;
  } catch {
    return undefined;
  }
}

function resolveProjectService(
  facade: DaemonServiceFacade,
  options?: BuildProjectRoutesOptions,
): ProjectService {
  if (options?.service) return options.service;
  const stateDir = readStateDirSafely(facade, options?.stateDir);
  const sharedDb = (facade as FacadeInternals).store?.db;
  const db = sharedDb && sharedDb.isOpen ? sharedDb : undefined;
  const store = options?.store ?? new ProjectStore({
    ...(db ? { db } : {}),
    ...(stateDir ? { stateDir } : {}),
  });
  return new ProjectService({
    facade,
    store,
    stateDir,
    cloneRunner: options?.cloneRunner,
  });
}

export function buildProjectRoutes(
  facade: DaemonServiceFacade,
  helpers: HttpRouteHelpers,
  options?: BuildProjectRoutesOptions,
): RouteDef[] {
  const { route, sendJson, readJsonBody, parseSchema } = helpers;
  const service = resolveProjectService(facade, options);
  const projectsCache = createProjectsListCache(facade, service);

  return [
    route('GET', '/api/projects', async ({ res, url }) => {
      const refresh = parseBoolParam(url.searchParams.get('refresh')) ?? false;
      sendJson(res, 200, { ok: true, data: await projectsCache.list(refresh) });
    }),
    route('GET', '/api/projects/git-status', async ({ res, url }) => {
      sendJson(res, 200, { ok: true, data: await service.getGitStatus(url.searchParams.get('cwd')) });
    }),
    route('GET', '/api/projects/auto-icon', async ({ res, url }) => {
      const data = await service.getProjectAutoIcon(url.searchParams.get('rootPath') ?? '', {
        refresh: parseBoolParam(url.searchParams.get('refresh')) ?? false,
        preview: parseBoolParam(url.searchParams.get('preview')) ?? false,
      });
      sendJson(res, 200, { ok: true, data });
    }),
    route('POST', '/api/projects', async ({ req, res }) => {
      const input = parseSchema(CreateProjectBodySchema, await readJsonBody(req));
      const data = await service.createProject(input);
      projectsCache.invalidate();
      sendJson(res, data.reused ? 200 : 201, { ok: true, data });
    }),
    route('GET', '/api/projects/:id/trees', async ({ res }, params) => {
      sendJson(res, 200, { ok: true, data: await service.getProjectTrees(params.id) });
    }),
    route('PATCH', '/api/projects/:id', async ({ req, res }, params) => {
      const input = parseSchema(UpdateProjectBodySchema, await readJsonBody(req));
      const data = await service.updateProject(params.id, input);
      projectsCache.invalidate();
      sendJson(res, 200, { ok: true, data });
    }),
    route('GET', '/api/projects/:id/delete-preview', async ({ res }, params) => {
      sendJson(res, 200, { ok: true, data: await service.getDeletePreview(params.id) });
    }),
    route('DELETE', '/api/projects/:id', async ({ req, res, url }, params) => {
      const body = parseSchema(DeleteProjectBodySchema, await readJsonBody(req));
      const data = await service.deleteProject(params.id, {
        alsoRemoveCleanWorktrees: body.alsoRemoveCleanWorktrees ?? parseBoolParam(url.searchParams.get('alsoRemoveCleanWorktrees')),
        forceRemoveDirtyWorktrees: body.forceRemoveDirtyWorktrees ?? parseBoolParam(url.searchParams.get('forceRemoveDirtyWorktrees')),
        archiveConversations: body.archiveConversations ?? parseBoolParam(url.searchParams.get('archiveConversations')),
      });
      projectsCache.invalidate();
      sendJson(res, 200, { ok: true, data });
    }),
    route('POST', '/api/projects/:id/worktrees', async ({ req, res }, params) => {
      const input = parseSchema(CreateProjectWorktreeBodySchema, await readJsonBody(req));
      const data = await service.createProjectWorktree(params.id, input);
      projectsCache.invalidate();
      sendJson(res, 201, { ok: true, data });
    }),
    route('GET', '/api/conversations/:id/worktree-status', async ({ res }, params) => {
      sendJson(res, 200, { ok: true, data: await service.getConversationWorktreeStatus(params.id) });
    }),
    route('POST', '/api/conversations/:id/worktree-restore', async ({ res }, params) => {
      const data = await service.restoreConversationWorktree(params.id);
      projectsCache.invalidate();
      sendJson(res, 200, { ok: true, data });
    }),
  ];
}
