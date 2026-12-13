/**
 * Purpose: Domain orchestration service for first-class projects, dual-source creation, multi-worktree aggregation, and safe delete precheck.
 * Context: Bridges ProjectStore (SQLite), worktree-path-folding, project-repository-url, git-worktree-manager, and DaemonServiceFacade.
 * Exports/Usage: Export ProjectService, ProjectTreeEntry, ProjectSummary, ProjectDeletePreview, and related input/result contracts.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), ../contracts.ts, ../orchestrator/git-worktree-manager.ts, and sibling ./project-* modules.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { ConversationRecord, DaemonServiceFacade } from '../contracts.ts';
import type { RemoteMediaFetcherDeps } from '../media/remote-media-fetcher.ts';
import {
  ProjectAutoIconCache, resolveProjectAutoIconForSummary, resolveProjectAutoIconMeta,
  type AutoIconMediaUploader, type ProjectAutoIconMeta,
} from './project-auto-icon.ts';
import {
  getConversationWorktreeStatus, getProjectGitStatus, restoreConversationWorktree,
  type ConversationWorktreeStatusResult, type ProjectGitStatusResult, type RestoreConversationWorktreeResult,
} from './worktree-include-and-restore.ts';
import {
  createIsolatedWorktree, listManagedWorktrees, removeManagedWorktree, type ManagedWorktreeInfo,
} from '../orchestrator/git-worktree-manager.ts';
import { expandTildeDir, isGroupDedicatedWorkspacePath, isHomeDirPath, isPrivateMbotManagedPath } from '../orchestrator/group-workspace-dir.ts';
import {
  allocateExclusiveDirectory, cloneGitRepository, parseAndValidateGitRepositoryUrl,
  sanitizeProjectFolderName, type GitCloneRunner,
} from './project-repository-url.ts';
import { ProjectStore, type ProjectRecord } from './project-store.ts';
import {
  foldWorktreePath, inspectProjectCandidatePath, resolveProjectRootForConversation, toCanonicalLocalPath,
} from './worktree-path-folding.ts';

export interface ProjectTreeEntry {
  readonly path: string; readonly name: string; readonly branch: string | null; readonly head: string;
  readonly isMain: boolean; readonly isDirty: boolean; readonly isOrphanPreparing: boolean;
  readonly conversationCount: number; readonly activeTurnCount: number;
}
export interface ProjectSummary extends ProjectRecord {
  readonly registered: boolean; readonly trees: readonly ProjectTreeEntry[];
  readonly conversationCount: number; readonly runningConversationCount: number; readonly reused?: boolean;
  readonly autoIcon?: string | null; readonly autoIconMeta?: ProjectAutoIconMeta | null;
}
export interface ListProjectsResult { readonly projects: readonly ProjectSummary[]; readonly defaultCreationRoot: string; }
export interface CreateProjectInput {
  readonly source?: 'local' | 'clone'; readonly name?: string; readonly rootPath?: string; readonly creationRoot?: string;
  readonly repositoryUrl?: string; readonly extraDirs?: readonly string[]; readonly icon?: string | null;
  readonly instructions?: string; readonly worktreeEnabled?: boolean; readonly defaultBaseBranch?: string | null;
  readonly pinned?: boolean; readonly autoResolveWorktree?: boolean;
}
export interface UpdateProjectInput {
  readonly name?: string; readonly extraDirs?: readonly string[]; readonly icon?: string | null;
  readonly instructions?: string; readonly worktreeEnabled?: boolean; readonly defaultBaseBranch?: string | null; readonly pinned?: boolean;
}
export interface DeletePreviewWorktreeItem { readonly path: string; readonly branch: string | null; readonly isMain: boolean; readonly isDirty: boolean; }
export interface ProjectDeletePreview {
  readonly project: ProjectSummary; readonly runningConversationCount: number; readonly conversationCount: number;
  readonly attachedRoutineCount: number; readonly worktrees: readonly DeletePreviewWorktreeItem[];
  readonly dirtyWorktreeCount: number; readonly cleanManagedWorktreeCount: number;
}
export interface DeleteProjectOptions { readonly alsoRemoveCleanWorktrees?: boolean; readonly forceRemoveDirtyWorktrees?: boolean; readonly archiveConversations?: boolean; }
export interface DeleteProjectResult {
  readonly ok: true; readonly deletedId: string; readonly rootPath: string; readonly rootPathPreserved: true;
  readonly removedWorktrees: readonly string[]; readonly archivedConversationIds: readonly string[];
}
export interface CreateProjectWorktreeInput { readonly branchName?: string; readonly taskLabel?: string; readonly baseRef?: string; readonly worktreeRootDir?: string; }
export interface ProjectServiceOptions {
  readonly facade: DaemonServiceFacade; readonly store: ProjectStore;
  readonly stateDir?: string; readonly cloneRunner?: GitCloneRunner;
  readonly media?: AutoIconMediaUploader | null;
  readonly autoIconCache?: ProjectAutoIconCache;
  readonly autoIconDeps?: RemoteMediaFetcherDeps;
  readonly allowAutoIconNetwork?: boolean;
  readonly now?: () => number;
}

type FacadeArchiveCompat = DaemonServiceFacade & { setConversationArchived?: (id: string, archived: boolean) => Promise<unknown> | unknown };
interface ResolvedConvBucket { readonly conv: ConversationRecord; readonly projectRootPath: string; readonly executionPath: string; }

function svcErr(status: number, code: string, message: string, extra?: Record<string, unknown>): Error {
  return Object.assign(new Error(message), { status, code, ...(extra ?? {}) });
}

async function assertExistingDirectories(dirs: readonly string[] | undefined): Promise<void> {
  if (!dirs || dirs.length === 0) return;
  for (const raw of dirs) {
    const canonical = toCanonicalLocalPath(raw);
    let stat: fs.Stats;
    try { stat = await fs.promises.stat(canonical); } catch { throw svcErr(400, 'INVALID_EXTRA_DIR', `Directory does not exist: ${canonical}`); }
    if (!stat.isDirectory()) throw svcErr(400, 'INVALID_EXTRA_DIR', `Path is not a directory: ${canonical}`);
  }
}

async function assertExistingTargetDirectory(targetPath: string): Promise<string> {
  const canonical = toCanonicalLocalPath(targetPath);
  let stat: fs.Stats;
  try { stat = await fs.promises.stat(canonical); } catch { throw svcErr(404, 'NOT_FOUND', `Project directory not found: ${canonical}`); }
  if (!stat.isDirectory()) throw svcErr(400, 'NOT_A_DIRECTORY', `Project path is not a directory: ${canonical}`);
  return canonical;
}

function deduplicateProjectName(baseName: string, existing: readonly ProjectRecord[]): string {
  const cleanBase = baseName.trim() || 'project';
  const taken = new Set(existing.map((p) => p.name.trim().toLowerCase()));
  if (!taken.has(cleanBase.toLowerCase())) return cleanBase;
  for (let suffix = 2; suffix <= 500; suffix += 1) {
    const candidate = `${cleanBase}-${suffix}`;
    if (!taken.has(candidate.toLowerCase())) return candidate;
  }
  return `${cleanBase}-${Date.now()}`;
}

async function safeListManagedWorktrees(repoRoot: string): Promise<ManagedWorktreeInfo[] | null> {
  try { return await listManagedWorktrees(repoRoot); } catch { return null; }
}

function countTurnsByConversation(facade: DaemonServiceFacade): Map<string, number> {
  const counts = new Map<string, number>();
  if (typeof facade.listActiveTurns !== 'function') return counts;
  for (const turn of facade.listActiveTurns()) counts.set(turn.conversationId, (counts.get(turn.conversationId) ?? 0) + 1);
  return counts;
}

function makeSyntheticTree(treePath: string, name: string, isMain: boolean): ProjectTreeEntry {
  return { path: treePath, name, branch: null, head: '', isMain, isDirty: false, isOrphanPreparing: false, conversationCount: 0, activeTurnCount: 0 };
}

function buildInitialTrees(projectRootPath: string, managed: readonly ManagedWorktreeInfo[] | null): ProjectTreeEntry[] {
  if (!managed || managed.length === 0) return [makeSyntheticTree(projectRootPath, 'main', true)];
  return managed.map((wt) => ({
    path: toCanonicalLocalPath(wt.path), name: wt.isMain ? 'main' : path.basename(wt.path),
    branch: wt.branch, head: wt.head, isMain: wt.isMain, isDirty: wt.isDirty,
    isOrphanPreparing: wt.isOrphanPreparing, conversationCount: 0, activeTurnCount: 0,
  }));
}

function aggregateTrees(
  projectRootPath: string, managed: readonly ManagedWorktreeInfo[] | null,
  buckets: readonly ResolvedConvBucket[], turnsByConv: ReadonlyMap<string, number>,
): { readonly trees: ProjectTreeEntry[]; readonly runningConversationCount: number } {
  const treeMap = new Map<string, { entry: ProjectTreeEntry; convCount: number; turnCount: number }>();
  for (const entry of buildInitialTrees(projectRootPath, managed)) treeMap.set(entry.path, { entry, convCount: 0, turnCount: 0 });
  const mainKey = Array.from(treeMap.keys()).find((k) => treeMap.get(k)!.entry.isMain) ?? projectRootPath;
  let runningConversationCount = 0;

  for (const bucket of buckets) {
    const turns = turnsByConv.get(bucket.conv.id) ?? 0;
    if (turns > 0) runningConversationCount += 1;
    let target = treeMap.get(bucket.executionPath);
    if (!target && bucket.executionPath !== projectRootPath && foldWorktreePath(bucket.executionPath)) {
      target = { entry: makeSyntheticTree(bucket.executionPath, path.basename(bucket.executionPath), false), convCount: 0, turnCount: 0 };
      treeMap.set(bucket.executionPath, target);
    }
    const resolved = target ?? treeMap.get(mainKey)!;
    resolved.convCount += 1;
    resolved.turnCount += turns;
  }
  const trees = Array.from(treeMap.values()).map((item) => ({ ...item.entry, conversationCount: item.convCount, activeTurnCount: item.turnCount }));
  return { trees, runningConversationCount };
}

export class ProjectService {
  readonly #facade: DaemonServiceFacade;
  readonly #store: ProjectStore;
  readonly #stateDir: string | undefined;
  readonly #cloneRunner: GitCloneRunner | undefined;
  readonly #media: AutoIconMediaUploader | null | undefined;
  readonly #autoIconCache: ProjectAutoIconCache;
  readonly #autoIconDeps: RemoteMediaFetcherDeps | undefined;
  readonly #allowAutoIconNetwork: boolean;
  readonly #now: (() => number) | undefined;

  constructor(options: ProjectServiceOptions) {
    this.#facade = options.facade;
    this.#store = options.store;
    this.#stateDir = options.stateDir;
    this.#cloneRunner = options.cloneRunner;
    this.#media = options.media ?? options.facade.media;
    this.#autoIconCache = options.autoIconCache ?? new ProjectAutoIconCache({ stateDir: options.stateDir });
    this.#autoIconDeps = options.autoIconDeps;
    this.#allowAutoIconNetwork = options.allowAutoIconNetwork ?? true;
    this.#now = options.now;
  }

  #listActiveConversations(): ConversationRecord[] {
    return this.#facade.listConversations().filter((c) => c.trashedAt === null && c.archivedAt === null);
  }

  async #resolveCustomWorktreeMap(registered: readonly ProjectRecord[]): Promise<Map<string, string>> {
    const wtToRepo = new Map<string, string>();
    await Promise.all(registered.map(async (proj) => {
      const managed = await safeListManagedWorktrees(proj.rootPath);
      if (!managed) return;
      for (const wt of managed) wtToRepo.set(toCanonicalLocalPath(wt.path), proj.rootPath);
    }));
    return wtToRepo;
  }

  #bucketConversations(conversations: readonly ConversationRecord[], customWtToRepo: ReadonlyMap<string, string>): ResolvedConvBucket[] {
    const buckets: ResolvedConvBucket[] = [];
    for (const conv of conversations) {
      const resolved = resolveProjectRootForConversation(conv, this.#stateDir);
      if (!resolved.projectRootPath || !resolved.executionPath) continue;
      const mappedRepo = customWtToRepo.get(resolved.executionPath) ?? customWtToRepo.get(resolved.projectRootPath);
      buckets.push({ conv, projectRootPath: mappedRepo ?? resolved.projectRootPath, executionPath: resolved.executionPath });
    }
    return buckets;
  }

  async #bucketsForSingleProject(record: ProjectRecord): Promise<ResolvedConvBucket[]> {
    const wtMap = await this.#resolveCustomWorktreeMap([record]);
    return this.#bucketConversations(this.#listActiveConversations(), wtMap).filter((b) => b.projectRootPath === record.rootPath);
  }

  async #buildProjectSummary(
    record: ProjectRecord, registered: boolean, buckets: readonly ResolvedConvBucket[],
    turnsByConv: ReadonlyMap<string, number>, reused?: boolean,
  ): Promise<ProjectSummary> {
    const [managed, iconState] = await Promise.all([
      safeListManagedWorktrees(record.rootPath),
      resolveProjectAutoIconForSummary({
        rootPath: record.rootPath, manualIcon: record.icon, media: this.#media, cache: this.#autoIconCache,
        allowNetwork: this.#allowAutoIconNetwork, now: this.#now, ...this.#autoIconDeps,
      }),
    ]);
    const { trees, runningConversationCount } = aggregateTrees(record.rootPath, managed, buckets, turnsByConv);
    return {
      ...record, registered, trees, conversationCount: buckets.length, runningConversationCount,
      autoIcon: iconState.autoIcon, autoIconMeta: iconState.autoIconMeta, ...(reused !== undefined ? { reused } : {}),
    };
  }

  #buildDiscoveredRecord(rootPath: string, buckets: readonly ResolvedConvBucket[]): ProjectRecord {
    const latest = buckets.reduce((max, b) => (b.conv.updatedAt > max ? b.conv.updatedAt : max), '') || new Date().toISOString();
    return {
      id: `discovered:${rootPath}`, name: path.basename(rootPath) || rootPath, rootPath,
      extraDirs: [], icon: null, instructions: '', worktreeEnabled: false,
      defaultBaseBranch: null, pinned: false, createdAt: latest, updatedAt: latest,
    };
  }

  async listProjects(): Promise<ListProjectsResult> {
    const registered = this.#store.listProjects();
    const customWtToRepo = await this.#resolveCustomWorktreeMap(registered);
    const buckets = this.#bucketConversations(this.#listActiveConversations(), customWtToRepo);
    const turnsByConv = countTurnsByConversation(this.#facade);
    const bucketsByRoot = new Map<string, ResolvedConvBucket[]>();
    for (const b of buckets) {
      const list = bucketsByRoot.get(b.projectRootPath) ?? [];
      list.push(b);
      bucketsByRoot.set(b.projectRootPath, list);
    }
    const registeredRoots = new Set(registered.map((p) => p.rootPath));
    const summaries: ProjectSummary[] = [];
    for (const proj of registered) {
      summaries.push(await this.#buildProjectSummary(proj, true, bucketsByRoot.get(proj.rootPath) ?? [], turnsByConv));
    }
    for (const [rootPath, rootBuckets] of bucketsByRoot.entries()) {
      if (registeredRoots.has(rootPath)) continue;
      summaries.push(await this.#buildProjectSummary(this.#buildDiscoveredRecord(rootPath, rootBuckets), false, rootBuckets, turnsByConv));
    }
    summaries.sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.updatedAt.localeCompare(a.updatedAt));
    return { projects: summaries, defaultCreationRoot: this.#store.inferDefaultCreationRoot(Array.from(bucketsByRoot.keys())) };
  }

  async #resolveProjectByIdOrRoot(idOrRootPath: string): Promise<ProjectSummary> {
    const trimmed = idOrRootPath.trim();
    if (!trimmed) throw svcErr(400, 'VALIDATION_ERROR', 'Project identifier is required.');
    const stripped = trimmed.startsWith('discovered:') ? trimmed.slice('discovered:'.length) : trimmed;
    const all = await this.listProjects();
    const direct = all.projects.find((p) => p.id === trimmed || p.rootPath === stripped);
    if (direct) return direct;
    const canonical = toCanonicalLocalPath(stripped);
    const byCanonical = all.projects.find((p) => p.rootPath === canonical);
    if (byCanonical) return byCanonical;
    throw svcErr(404, 'NOT_FOUND', `Project not found: ${idOrRootPath}`);
  }

  async getProjectTrees(idOrRootPath: string): Promise<{ readonly projectId: string; readonly rootPath: string; readonly trees: readonly ProjectTreeEntry[] }> {
    const project = await this.#resolveProjectByIdOrRoot(idOrRootPath);
    return { projectId: project.id, rootPath: project.rootPath, trees: project.trees };
  }

  #resolveCreationRoot(rawCreationRoot?: string): string {
    const trimmed = rawCreationRoot?.trim();
    if (!trimmed) return this.#store.inferDefaultCreationRoot();
    if (trimmed.includes('\0')) throw svcErr(400, 'INVALID_PATH', 'creationRoot contains invalid null byte.');
    const resolved = path.resolve(expandTildeDir(trimmed));
    if (isHomeDirPath(resolved) || isGroupDedicatedWorkspacePath(resolved, this.#stateDir)) {
      throw svcErr(400, 'INVALID_PATH', 'creationRoot cannot be home directory or managed group workspace.');
    }
    return resolved;
  }

  async #createFromClone(input: CreateProjectInput): Promise<ProjectSummary> {
    const parsed = parseAndValidateGitRepositoryUrl(input.repositoryUrl ?? '');
    const existing = this.#store.listProjects();
    const projectName = deduplicateProjectName(input.name?.trim() || parsed.defaultProjectName, existing);
    const creationRoot = this.#resolveCreationRoot(input.creationRoot);
    const takenFolders = new Set(existing.map((p) => path.basename(p.rootPath)));
    const allocated = await allocateExclusiveDirectory(creationRoot, sanitizeProjectFolderName(projectName, parsed.defaultProjectName), takenFolders);
    try {
      await cloneGitRepository({ repositoryUrl: parsed.normalizedUrl, destinationDir: allocated.path, cloneRunner: this.#cloneRunner });
    } catch (err) {
      await fs.promises.rm(allocated.path, { recursive: true, force: true }).catch(() => undefined);
      throw err;
    }
    const created = this.#store.createProject({
      name: projectName, rootPath: allocated.path, extraDirs: input.extraDirs, icon: input.icon,
      instructions: input.instructions, worktreeEnabled: input.worktreeEnabled,
      defaultBaseBranch: input.defaultBaseBranch, pinned: input.pinned,
    });
    return this.#buildProjectSummary(created, true, [], countTurnsByConversation(this.#facade), false);
  }

  async #resolveLocalTargetRoot(input: CreateProjectInput): Promise<string> {
    if (!input.rootPath?.trim()) {
      const requestedName = input.name?.trim();
      if (!requestedName) throw svcErr(400, 'VALIDATION_ERROR', 'Either rootPath or name is required to create a local project.');
      return (await allocateExclusiveDirectory(this.#resolveCreationRoot(input.creationRoot), requestedName)).path;
    }
    const inspection = await inspectProjectCandidatePath(input.rootPath, { stateDir: this.#stateDir });
    if (inspection.isHomeDir) throw svcErr(400, 'HOME_DIR_FORBIDDEN', 'Home directory cannot be registered as a project.');
    if (inspection.isGroupWorkspace) throw svcErr(400, 'GROUP_WORKSPACE_FORBIDDEN', 'Managed group workspace directory cannot be registered as a project.');
    if (inspection.isChildWorktree) {
      if (input.autoResolveWorktree && inspection.suggestedBaseRepoPath) return assertExistingTargetDirectory(inspection.suggestedBaseRepoPath);
      const hint = inspection.suggestedBaseRepoPath ? ` Use main repository root instead: ${inspection.suggestedBaseRepoPath}` : '';
      throw svcErr(400, 'CHILD_WORKTREE_FORBIDDEN', `Cannot register a child worktree directory directly as a project.${hint}`, { suggestedBaseRepoPath: inspection.suggestedBaseRepoPath });
    }
    return assertExistingTargetDirectory(inspection.canonicalPath);
  }

  async createProject(input: CreateProjectInput): Promise<ProjectSummary> {
    await assertExistingDirectories(input.extraDirs);
    const source = input.source ?? (input.repositoryUrl?.trim() ? 'clone' : 'local');
    if (source === 'clone') return this.#createFromClone(input);
    const targetRoot = await this.#resolveLocalTargetRoot(input);
    const existing = this.#store.getProjectByRootPath(targetRoot);
    if (existing) {
      return this.#buildProjectSummary(existing, true, await this.#bucketsForSingleProject(existing), countTurnsByConversation(this.#facade), true);
    }
    const projectName = deduplicateProjectName(input.name?.trim() || path.basename(targetRoot) || 'project', this.#store.listProjects());
    const created = this.#store.createProject({
      name: projectName, rootPath: targetRoot, extraDirs: input.extraDirs, icon: input.icon,
      instructions: input.instructions, worktreeEnabled: input.worktreeEnabled,
      defaultBaseBranch: input.defaultBaseBranch, pinned: input.pinned,
    });
    return this.#buildProjectSummary(created, true, await this.#bucketsForSingleProject(created), countTurnsByConversation(this.#facade), false);
  }

  async updateProject(id: string, patch: UpdateProjectInput): Promise<ProjectSummary> {
    await assertExistingDirectories(patch.extraDirs);
    const updated = this.#store.updateProject(id, patch);
    return this.#buildProjectSummary(updated, true, await this.#bucketsForSingleProject(updated), countTurnsByConversation(this.#facade));
  }

  async getDeletePreview(idOrRootPath: string): Promise<ProjectDeletePreview> {
    const project = await this.#resolveProjectByIdOrRoot(idOrRootPath);
    const projectBuckets = await this.#bucketsForSingleProject(project);
    const convIds = new Set(projectBuckets.map((b) => b.conv.id));
    const routines = typeof this.#facade.listRoutines === 'function' ? this.#facade.listRoutines() : [];
    const attachedRoutineCount = routines.filter((r) => convIds.has(r.conversationId)).length;
    const worktrees: DeletePreviewWorktreeItem[] = project.trees.map((t) => ({ path: t.path, branch: t.branch, isMain: t.isMain, isDirty: t.isDirty }));
    const nonMain = worktrees.filter((w) => !w.isMain);
    return {
      project, runningConversationCount: project.runningConversationCount, conversationCount: projectBuckets.length,
      attachedRoutineCount, worktrees, dirtyWorktreeCount: nonMain.filter((w) => w.isDirty).length,
      cleanManagedWorktreeCount: nonMain.filter((w) => !w.isDirty).length,
    };
  }

  async #archiveProjectConversations(convs: readonly ConversationRecord[]): Promise<string[]> {
    const compat = this.#facade as FacadeArchiveCompat;
    const archivedIds: string[] = [];
    for (const conv of convs) {
      if (typeof compat.setConversationArchived === 'function') {
        await compat.setConversationArchived(conv.id, true);
        archivedIds.push(conv.id);
      } else if (typeof compat.updateConversation === 'function') {
        await compat.updateConversation(conv.id, { archived: true });
        archivedIds.push(conv.id);
      }
    }
    return archivedIds;
  }

  async #removeRequestedWorktrees(repoRoot: string, options: DeleteProjectOptions): Promise<string[]> {
    if (!options.alsoRemoveCleanWorktrees && !options.forceRemoveDirtyWorktrees) return [];
    const managed = await safeListManagedWorktrees(repoRoot);
    if (!managed) return [];
    const removed: string[] = [];
    for (const wt of managed) {
      if (wt.isMain) continue;
      if ((!wt.isDirty && options.alsoRemoveCleanWorktrees) || (wt.isDirty && options.forceRemoveDirtyWorktrees)) {
        const res = await removeManagedWorktree({ repoRoot, worktreePath: wt.path, force: wt.isDirty });
        if (res.ok && res.path) removed.push(res.path);
      }
    }
    return removed;
  }

  async deleteProject(id: string, options: DeleteProjectOptions = {}): Promise<DeleteProjectResult> {
    const existing = this.#store.getProjectByIdOrRootPath(id);
    if (!existing) throw svcErr(404, 'NOT_FOUND', `Project not found: ${id}`);
    const projectConvs = (await this.#bucketsForSingleProject(existing)).map((b) => b.conv);
    const removedWorktrees = await this.#removeRequestedWorktrees(existing.rootPath, options);
    const archivedConversationIds = options.archiveConversations ? await this.#archiveProjectConversations(projectConvs) : [];
    this.#store.deleteProject(existing.id);
    return { ok: true, deletedId: existing.id, rootPath: existing.rootPath, rootPathPreserved: true, removedWorktrees, archivedConversationIds };
  }

  async createProjectWorktree(idOrRootPath: string, input: CreateProjectWorktreeInput): Promise<ProjectTreeEntry> {
    const project = await this.#resolveProjectByIdOrRoot(idOrRootPath);
    const taskLabel = input.taskLabel?.trim() || input.branchName?.trim() || 'worktree';
    const created = await createIsolatedWorktree({
      repoRoot: project.rootPath, baseRef: input.baseRef?.trim() || project.defaultBaseBranch || undefined,
      branchName: input.branchName, taskLabel, worktreeRootDir: input.worktreeRootDir,
    });
    return {
      path: toCanonicalLocalPath(created.path), name: path.basename(created.path), branch: created.branch,
      head: created.head, isMain: created.isMain, isDirty: created.isDirty,
      isOrphanPreparing: created.isOrphanPreparing, conversationCount: 0, activeTurnCount: 0,
    };
  }

  async #isKnownProjectRoot(canonicalRoot: string): Promise<boolean> {
    const registered = this.#store.listProjects();
    if (registered.some((p) => toCanonicalLocalPath(p.rootPath) === canonicalRoot)) return true;
    const customWtToRepo = await this.#resolveCustomWorktreeMap(registered);
    return this.#bucketConversations(this.#listActiveConversations(), customWtToRepo)
      .some((b) => toCanonicalLocalPath(b.projectRootPath) === canonicalRoot);
  }

  async getProjectAutoIcon(
    rawRootPath: string,
    options?: { readonly refresh?: boolean; readonly preview?: boolean },
  ): Promise<ProjectAutoIconMeta> {
    const trimmed = rawRootPath?.trim() ?? '';
    if (!trimmed || trimmed.includes('\0')) throw svcErr(400, 'INVALID_PATH', 'Query parameter "rootPath" is required.');
    if (isHomeDirPath(trimmed)) throw svcErr(403, 'HOME_DIR_FORBIDDEN', 'Home directory is not allowed.');
    if (isPrivateMbotManagedPath(trimmed, this.#stateDir)) throw svcErr(403, 'PRIVATE_PATH_FORBIDDEN', 'Private MBot directory is not allowed.');
    const resolved = path.resolve(expandTildeDir(trimmed));
    const canonical = await assertExistingTargetDirectory(resolved);
    if (isHomeDirPath(canonical)) throw svcErr(403, 'HOME_DIR_FORBIDDEN', 'Home directory is not allowed.');
    if (isPrivateMbotManagedPath(canonical, this.#stateDir)) throw svcErr(403, 'PRIVATE_PATH_FORBIDDEN', 'Private MBot directory is not allowed.');
    const preview = Boolean(options?.preview);
    if (!preview && !(await this.#isKnownProjectRoot(canonical))) {
      throw svcErr(403, 'UNKNOWN_PROJECT_PATH', `Path does not match any known project: ${canonical}`);
    }
    return resolveProjectAutoIconMeta({
      rootPath: canonical, media: this.#media, cache: this.#autoIconCache,
      allowNetwork: preview ? false : this.#allowAutoIconNetwork,
      refresh: Boolean(options?.refresh), skipCacheWrite: preview, now: this.#now, ...this.#autoIconDeps,
    });
  }

  async getGitStatus(cwd: string | null | undefined): Promise<ProjectGitStatusResult> {
    return getProjectGitStatus(this.#facade, cwd, this.#stateDir);
  }

  async getConversationWorktreeStatus(conversationId: string): Promise<ConversationWorktreeStatusResult> {
    return getConversationWorktreeStatus(this.#facade, conversationId);
  }

  async restoreConversationWorktree(conversationId: string): Promise<RestoreConversationWorktreeResult> {
    return restoreConversationWorktree(this.#facade, this.#store, conversationId);
  }
}
