/**
 * Purpose: Typed HTTP REST client for @multiagent/daemon-server first-class project registry, worktree trees, and delete precheck.
 * Context: Mirrors packages/daemon-server/src/http/project-routes.ts and project-service.ts with remote Bearer auth and DaemonApiError mapping.
 * Exports/Usage: Export project DTO types and listProjects, createProject, updateProject, getProjectTrees, getProjectDeletePreview, deleteProject, createProjectWorktree.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true), ./daemonClient.ts, ./fetchWithTimeout.ts, ./remoteServerTransport.ts.
 */
import { DaemonApiError, HUMAN_CALLER_HEADERS, normalizeBaseUrl } from './daemonClient.ts';
import { fetchWithTimeout } from './fetchWithTimeout.ts';
import { applyActiveServerAuthHeader } from './remoteServerTransport.ts';

const PROJECT_REQUEST_TIMEOUT_MS = 20_000;
const CLONE_PROJECT_TIMEOUT_MS = 120_000;

export interface ProjectRecord {
  readonly id: string;
  readonly name: string;
  readonly rootPath: string;
  readonly extraDirs: readonly string[];
  readonly icon: string | null;
  readonly instructions: string;
  readonly worktreeEnabled: boolean;
  readonly defaultBaseBranch: string | null;
  readonly pinned: boolean;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface ProjectTreeEntry {
  readonly path: string;
  readonly name: string;
  readonly branch: string | null;
  readonly head: string;
  readonly isMain: boolean;
  readonly isDirty: boolean;
  readonly isOrphanPreparing: boolean;
  readonly conversationCount: number;
  readonly activeTurnCount: number;
}

export type ProjectAutoIconKind = 'local' | 'website' | 'github' | 'none';

export interface ProjectAutoIconMeta {
  readonly icon: string | null;
  readonly candidateIcon: string | null;
  readonly source: string;
  readonly kind: ProjectAutoIconKind;
  readonly candidate: boolean;
  readonly checkedAt: number;
}

export interface ProjectSummary extends ProjectRecord {
  readonly registered: boolean;
  readonly trees: readonly ProjectTreeEntry[];
  readonly conversationCount: number;
  readonly runningConversationCount: number;
  readonly reused?: boolean;
  readonly autoIcon?: string | null;
  readonly autoIconMeta?: ProjectAutoIconMeta | null;
}

export interface ListProjectsResult {
  readonly projects: readonly ProjectSummary[];
  readonly defaultCreationRoot: string;
}

export interface CreateProjectInput {
  readonly source?: 'local' | 'clone';
  readonly name?: string;
  readonly rootPath?: string;
  readonly creationRoot?: string;
  readonly repositoryUrl?: string;
  readonly extraDirs?: readonly string[];
  readonly icon?: string | null;
  readonly instructions?: string;
  readonly worktreeEnabled?: boolean;
  readonly defaultBaseBranch?: string | null;
  readonly pinned?: boolean;
  readonly autoResolveWorktree?: boolean;
}

export interface UpdateProjectInput {
  readonly name?: string;
  readonly extraDirs?: readonly string[];
  readonly icon?: string | null;
  readonly instructions?: string;
  readonly worktreeEnabled?: boolean;
  readonly defaultBaseBranch?: string | null;
  readonly pinned?: boolean;
}

export interface DeletePreviewWorktreeItem {
  readonly path: string;
  readonly branch: string | null;
  readonly isMain: boolean;
  readonly isDirty: boolean;
}

export interface ProjectDeletePreview {
  readonly project: ProjectSummary;
  readonly runningConversationCount: number;
  readonly conversationCount: number;
  readonly attachedRoutineCount: number;
  readonly worktrees: readonly DeletePreviewWorktreeItem[];
  readonly dirtyWorktreeCount: number;
  readonly cleanManagedWorktreeCount: number;
}

export interface DeleteProjectOptions {
  readonly alsoRemoveCleanWorktrees?: boolean;
  readonly forceRemoveDirtyWorktrees?: boolean;
  readonly archiveConversations?: boolean;
}

export interface DeleteProjectResult {
  readonly ok: true;
  readonly deletedId: string;
  readonly rootPath: string;
  readonly rootPathPreserved: true;
  readonly removedWorktrees: readonly string[];
  readonly archivedConversationIds: readonly string[];
}

export interface CreateProjectWorktreeInput {
  readonly branchName?: string;
  readonly taskLabel?: string;
  readonly baseRef?: string;
  readonly worktreeRootDir?: string;
}

export interface ProjectTreesResult {
  readonly projectId: string;
  readonly rootPath: string;
  readonly trees: readonly ProjectTreeEntry[];
}

export interface LinkedWorktreeStatusEntry {
  readonly path: string;
  readonly name: string;
  readonly branch: string | null;
  readonly isMain: boolean;
  readonly isDirty: boolean;
  readonly activeSessionCount: number;
  readonly sessionCount: number;
}

export interface ProjectGitStatusResult {
  readonly isGitRepo: boolean;
  readonly isInsideWorktree: boolean;
  readonly repoRoot: string | null;
  readonly currentBranch: string | null;
  readonly branches: readonly string[];
  readonly dirtyFileCount: number;
  readonly linkedWorktrees: readonly LinkedWorktreeStatusEntry[];
}

export type ConversationWorktreeStatusReason =
  | 'not_worktree'
  | 'exists'
  | 'missing_dir_branch_present'
  | 'missing_dir_branch_absent'
  | 'missing_repo';

export interface ConversationWorktreeStatusResult {
  readonly conversationId: string;
  readonly isWorktreeConversation: boolean;
  readonly exists: boolean;
  readonly canRestore: boolean;
  readonly worktreePath: string;
  readonly projectRootPath: string | null;
  readonly branch: string | null;
  readonly branchExists: boolean;
  readonly reason: ConversationWorktreeStatusReason;
}

export interface RestoreConversationWorktreeResult {
  readonly ok: true;
  readonly conversationId: string;
  readonly worktreePath: string;
  readonly projectRootPath: string;
  readonly branch: string;
  readonly restoredFromExistingBranch: boolean;
  readonly copiedIncludeFiles: readonly string[];
}

export interface ProjectsClientOptions {
  readonly baseUrl?: string;
  readonly fetchImpl?: typeof globalThis.fetch;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
}

type ApiEnvelope<T> =
  | { readonly ok: true; readonly data: T }
  | { readonly ok: false; readonly error?: { readonly code?: string; readonly message?: string } };

async function parseProjectEnvelope<T>(response: Response, routePath: string): Promise<T> {
  const text = await response.text();
  let parsed: ApiEnvelope<T> | null = null;
  if (text.trim().length > 0) {
    try {
      parsed = JSON.parse(text) as ApiEnvelope<T>;
    } catch {
      throw new DaemonApiError(response.status, 'INVALID_RESPONSE', 'Daemon returned malformed JSON.');
    }
  }
  if (parsed && typeof parsed === 'object' && 'ok' in parsed) {
    if (parsed.ok) return parsed.data;
    throw new DaemonApiError(
      response.status,
      parsed.error?.code ?? 'DAEMON_ERROR',
      parsed.error?.message ?? `Request failed (${response.status})`,
    );
  }
  if (!response.ok) {
    throw new DaemonApiError(response.status, 'HTTP_ERROR', `HTTP ${response.status} on ${routePath}`);
  }
  throw new DaemonApiError(response.status, 'INVALID_ENVELOPE', `Missing { ok, data } envelope on ${routePath}`);
}

async function requestProjectJson<T>(
  routePath: string,
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
  body?: unknown,
  options?: ProjectsClientOptions,
): Promise<T> {
  const normalizedBase = normalizeBaseUrl(options?.baseUrl);
  const headers = applyActiveServerAuthHeader(new Headers(), normalizedBase);
  if (method !== 'GET') {
    headers.set('X-MBot-Caller-Kind', HUMAN_CALLER_HEADERS['X-MBot-Caller-Kind']);
    headers.set('X-MBot-Caller-Id', HUMAN_CALLER_HEADERS['X-MBot-Caller-Id']);
  }
  if (body !== undefined) headers.set('Content-Type', 'application/json');
  const fetchFn = options?.fetchImpl ?? globalThis.fetch.bind(globalThis);
  const response = await fetchWithTimeout(fetchFn, `${normalizedBase}${routePath}`, {
    method,
    credentials: 'include',
    headers,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    ...(options?.signal ? { signal: options.signal } : {}),
    timeoutMs: options?.timeoutMs ?? PROJECT_REQUEST_TIMEOUT_MS,
  });
  return parseProjectEnvelope<T>(response, routePath);
}

export function listProjects(options?: ProjectsClientOptions): Promise<ListProjectsResult> {
  return requestProjectJson<ListProjectsResult>('/api/projects', 'GET', undefined, options);
}

export function createProject(
  input: CreateProjectInput,
  options?: ProjectsClientOptions,
): Promise<ProjectSummary> {
  const isClone = input.source === 'clone' || Boolean(input.repositoryUrl?.trim());
  const resolvedOpts = isClone && options?.timeoutMs === undefined
    ? { ...options, timeoutMs: CLONE_PROJECT_TIMEOUT_MS }
    : options;
  return requestProjectJson<ProjectSummary>('/api/projects', 'POST', input, resolvedOpts);
}

export function updateProject(
  id: string,
  patch: UpdateProjectInput,
  options?: ProjectsClientOptions,
): Promise<ProjectSummary> {
  return requestProjectJson<ProjectSummary>(`/api/projects/${encodeURIComponent(id)}`, 'PATCH', patch, options);
}

export function getProjectTrees(
  id: string,
  options?: ProjectsClientOptions,
): Promise<ProjectTreesResult> {
  return requestProjectJson<ProjectTreesResult>(`/api/projects/${encodeURIComponent(id)}/trees`, 'GET', undefined, options);
}

export function getProjectDeletePreview(
  id: string,
  options?: ProjectsClientOptions,
): Promise<ProjectDeletePreview> {
  return requestProjectJson<ProjectDeletePreview>(
    `/api/projects/${encodeURIComponent(id)}/delete-preview`,
    'GET',
    undefined,
    options,
  );
}

export function deleteProject(
  id: string,
  deleteOptions: DeleteProjectOptions = {},
  options?: ProjectsClientOptions,
): Promise<DeleteProjectResult> {
  return requestProjectJson<DeleteProjectResult>(
    `/api/projects/${encodeURIComponent(id)}`,
    'DELETE',
    deleteOptions,
    options,
  );
}

export function createProjectWorktree(
  id: string,
  input: CreateProjectWorktreeInput,
  options?: ProjectsClientOptions,
): Promise<ProjectTreeEntry> {
  return requestProjectJson<ProjectTreeEntry>(
    `/api/projects/${encodeURIComponent(id)}/worktrees`,
    'POST',
    input,
    options,
  );
}

export function getProjectGitStatus(
  cwd: string,
  options?: ProjectsClientOptions,
): Promise<ProjectGitStatusResult> {
  return requestProjectJson<ProjectGitStatusResult>(
    `/api/projects/git-status?cwd=${encodeURIComponent(cwd)}`,
    'GET',
    undefined,
    options,
  );
}

export function getProjectAutoIcon(
  rootPath: string,
  options?: ProjectsClientOptions & { readonly refresh?: boolean; readonly preview?: boolean },
): Promise<ProjectAutoIconMeta> {
  const params = new URLSearchParams({ rootPath });
  if (options?.refresh) params.set('refresh', '1');
  if (options?.preview) params.set('preview', '1');
  return requestProjectJson<ProjectAutoIconMeta>(
    `/api/projects/auto-icon?${params.toString()}`,
    'GET',
    undefined,
    options,
  );
}

export function getConversationWorktreeStatus(
  conversationId: string,
  options?: ProjectsClientOptions,
): Promise<ConversationWorktreeStatusResult> {
  return requestProjectJson<ConversationWorktreeStatusResult>(
    `/api/conversations/${encodeURIComponent(conversationId)}/worktree-status`,
    'GET',
    undefined,
    options,
  );
}

export function restoreConversationWorktree(
  conversationId: string,
  options?: ProjectsClientOptions,
): Promise<RestoreConversationWorktreeResult> {
  return requestProjectJson<RestoreConversationWorktreeResult>(
    `/api/conversations/${encodeURIComponent(conversationId)}/worktree-restore`,
    'POST',
    undefined,
    options,
  );
}
