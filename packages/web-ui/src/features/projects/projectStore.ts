/**
 * Purpose: Lightweight reactive store (useSyncExternalStore) for first-class workspace projects and modal state.
 * Context: Caches GET /api/projects results, defaultCreationRoot, and coordinates create/edit/delete/worktree mutations.
 * Exports/Usage: Export projectStore, useProjectStore, ProjectStoreState, and ProjectEditorModalState.
 * Prerequisites: React 19, ../../api/projectsClient.ts, ../../api/worktreeClient.ts, ../../store/daemonStore.ts.
 */
import { useSyncExternalStore } from 'react';
import {
  createProject as apiCreateProject,
  createProjectWorktree as apiCreateProjectWorktree,
  deleteProject as apiDeleteProject,
  listProjects as apiListProjects,
  updateProject as apiUpdateProject,
  type CreateProjectInput,
  type CreateProjectWorktreeInput,
  type DeleteProjectOptions,
  type DeleteProjectResult,
  type ProjectSummary,
  type ProjectTreeEntry,
  type ProjectsClientOptions,
  type UpdateProjectInput,
} from '../../api/projectsClient.ts';
import { removeWorkspaceWorktree } from '../../api/worktreeClient.ts';
import { compareLocaleText, i18n } from '../../i18n/index.ts';
import { daemonStore } from '../../store/daemonStore.ts';

export type ProjectEditorModalState =
  | { readonly open: false }
  | { readonly open: true; readonly mode: 'create'; readonly initialRootPath?: string }
  | { readonly open: true; readonly mode: 'edit'; readonly project: ProjectSummary };

export type ProjectDeleteModalState =
  | { readonly open: false }
  | { readonly open: true; readonly project: ProjectSummary };

export type ProjectWorktreeModalState =
  | { readonly open: false }
  | { readonly open: true; readonly project: ProjectSummary };

export interface ProjectStoreState {
  readonly projects: readonly ProjectSummary[];
  readonly defaultCreationRoot: string;
  readonly loading: boolean;
  readonly loaded: boolean;
  readonly error: string | null;
  readonly editorModal: ProjectEditorModalState;
  readonly deleteModal: ProjectDeleteModalState;
  readonly worktreeModal: ProjectWorktreeModalState;
}

const INITIAL_STATE: ProjectStoreState = {
  projects: [],
  defaultCreationRoot: '',
  loading: false,
  loaded: false,
  error: null,
  editorModal: { open: false },
  deleteModal: { open: false },
  worktreeModal: { open: false },
};

let state: ProjectStoreState = INITIAL_STATE;
const listeners = new Set<() => void>();
let inflightRefresh: Promise<readonly ProjectSummary[]> | null = null;

function emitChange(): void {
  for (const listener of listeners) listener();
}

function setState(updater: (prev: ProjectStoreState) => ProjectStoreState): void {
  const next = updater(state);
  if (next === state) return;
  state = next;
  emitChange();
}

function resolveClientOptions(options?: ProjectsClientOptions): ProjectsClientOptions {
  if (options?.baseUrl !== undefined) return options;
  return { ...options, baseUrl: daemonStore.getState().daemonBaseUrl };
}

function upsertProjectInList(list: readonly ProjectSummary[], item: ProjectSummary): ProjectSummary[] {
  const idx = list.findIndex((p) => p.id === item.id || p.rootPath === item.rootPath);
  const next = idx >= 0
    ? list.map((p, i) => (i === idx ? item : p))
    : [item, ...list];
  next.sort((a, b) => Number(b.pinned) - Number(a.pinned) || compareLocaleText(b.updatedAt, a.updatedAt));
  return next;
}

export const projectStore = {
  getState(): ProjectStoreState {
    return state;
  },

  subscribe(listener: () => void): () => void {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  },

  openCreateModal(initialRootPath?: string): void {
    setState((prev) => ({
      ...prev,
      editorModal: { open: true, mode: 'create', ...(initialRootPath ? { initialRootPath } : {}) },
    }));
  },

  openEditModal(project: ProjectSummary): void {
    setState((prev) => ({ ...prev, editorModal: { open: true, mode: 'edit', project } }));
  },

  closeEditorModal(): void {
    setState((prev) => (prev.editorModal.open ? { ...prev, editorModal: { open: false } } : prev));
  },

  openDeleteModal(project: ProjectSummary): void {
    setState((prev) => ({ ...prev, deleteModal: { open: true, project } }));
  },

  closeDeleteModal(): void {
    setState((prev) => (prev.deleteModal.open ? { ...prev, deleteModal: { open: false } } : prev));
  },

  openWorktreeModal(project: ProjectSummary): void {
    setState((prev) => ({ ...prev, worktreeModal: { open: true, project } }));
  },

  closeWorktreeModal(): void {
    setState((prev) => (prev.worktreeModal.open ? { ...prev, worktreeModal: { open: false } } : prev));
  },

  async refreshProjects(options?: ProjectsClientOptions): Promise<readonly ProjectSummary[]> {
    if (inflightRefresh && !options?.fetchImpl) return inflightRefresh;
    setState((prev) => ({ ...prev, loading: true, error: null }));
    const task = apiListProjects(resolveClientOptions(options))
      .then((res) => {
        setState((prev) => ({
          ...prev,
          projects: res.projects,
          defaultCreationRoot: res.defaultCreationRoot,
          loading: false,
          loaded: true,
          error: null,
        }));
        return res.projects;
      })
      .catch((err) => {
        const msg = err instanceof Error ? err.message : String(err);
        setState((prev) => ({ ...prev, loading: false, error: msg }));
        return state.projects;
      })
      .finally(() => {
        if (inflightRefresh === task) inflightRefresh = null;
      });
    if (!options?.fetchImpl) inflightRefresh = task;
    return task;
  },

  async createProject(input: CreateProjectInput, options?: ProjectsClientOptions): Promise<ProjectSummary> {
    const created = await apiCreateProject(input, resolveClientOptions(options));
    setState((prev) => ({ ...prev, projects: upsertProjectInList(prev.projects, created), loaded: true }));
    return created;
  },

  async updateProject(
    id: string,
    patch: UpdateProjectInput,
    options?: ProjectsClientOptions,
  ): Promise<ProjectSummary> {
    const updated = await apiUpdateProject(id, patch, resolveClientOptions(options));
    setState((prev) => ({ ...prev, projects: upsertProjectInList(prev.projects, updated) }));
    return updated;
  },

  async deleteProject(
    id: string,
    deleteOptions: DeleteProjectOptions = {},
    options?: ProjectsClientOptions,
  ): Promise<DeleteProjectResult> {
    const result = await apiDeleteProject(id, deleteOptions, resolveClientOptions(options));
    setState((prev) => ({
      ...prev,
      projects: prev.projects.filter((p) => p.id !== id && p.rootPath !== result.rootPath),
    }));
    void this.refreshProjects(options);
    return result;
  },

  async createWorktree(
    projectId: string,
    input: CreateProjectWorktreeInput,
    options?: ProjectsClientOptions,
  ): Promise<ProjectTreeEntry> {
    const entry = await apiCreateProjectWorktree(projectId, input, resolveClientOptions(options));
    await this.refreshProjects(options);
    return entry;
  },

  async removeWorktree(
    repoRoot: string,
    worktreePath: string,
    force = false,
    options?: ProjectsClientOptions,
  ): Promise<void> {
    const resolved = resolveClientOptions(options);
    const res = await removeWorkspaceWorktree(
      resolved.baseUrl ?? '',
      { repoRoot, worktreePath, force },
      resolved.fetchImpl,
    );
    if (!res.ok) {
      throw new Error(res.error || i18n.t('routines:projects.worktree.removeFailed'));
    }
    await this.refreshProjects(options);
  },

  resetForTests(): void {
    inflightRefresh = null;
    state = INITIAL_STATE;
    emitChange();
  },
};

export function useProjectStore(): ProjectStoreState;
export function useProjectStore<T>(selector: (state: ProjectStoreState) => T): T;
export function useProjectStore<T>(selector?: (state: ProjectStoreState) => T): T | ProjectStoreState {
  return useSyncExternalStore(
    projectStore.subscribe,
    () => (selector ? selector(projectStore.getState()) : projectStore.getState()),
    () => (selector ? selector(projectStore.getState()) : projectStore.getState()),
  );
}
