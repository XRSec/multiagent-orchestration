/**
 * Purpose: Typed HTTP REST client for @multiagent/daemon-server Git worktree isolation, pruning, and removal routes.
 * Context: Consumed by WorktreeCleanupDrawer and workspace-hub models; matches T127 backend routes verbatim.
 * Exports/Usage: Export worktree response/request types and list/create/prune/remove API helpers from './worktreeClient.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true), ./daemonClient.ts, ./fetchWithTimeout.ts, ./remoteServerTransport.ts.
 */
import { DaemonApiError, HUMAN_CALLER_HEADERS, normalizeBaseUrl } from './daemonClient.ts';
import { fetchWithTimeout } from './fetchWithTimeout.ts';
import { applyActiveServerAuthHeader } from './remoteServerTransport.ts';

const WORKTREE_REQUEST_TIMEOUT_MS = 15_000;

export interface ManagedWorktreeInfo {
  readonly path: string; readonly head: string; readonly branch: string | null;
  readonly isMain: boolean; readonly isBare: boolean; readonly isDetached: boolean;
  readonly isDirty: boolean; readonly isOrphanPreparing: boolean;
  readonly ownerPid?: number; readonly ownerAlive?: boolean;
}

export interface PreparingWorktreeMarkerInfo {
  readonly markerPath: string; readonly worktreePath: string; readonly ownerPid: number | null;
  readonly createdAt: string | null; readonly ownerAlive: boolean; readonly isOrphan: boolean;
}

export interface WorktreeListSnapshot {
  readonly repoRoot: string;
  readonly worktrees: readonly ManagedWorktreeInfo[];
  readonly orphanPreparing: readonly PreparingWorktreeMarkerInfo[];
  readonly preparingMarkers: readonly PreparingWorktreeMarkerInfo[];
}

export interface CreateWorktreeRequest {
  readonly cwd?: string; readonly repoRoot?: string; readonly taskLabel?: string;
  readonly branchName?: string; readonly baseRef?: string;
}

export interface PruneOrphanWorktreesResponse {
  readonly ok: true; readonly repoRoot: string; readonly reclaimed: readonly string[];
  readonly preserved: readonly string[]; readonly pruned: boolean;
}

export type RemoveWorktreeFailureReason = 'main_worktree' | 'dirty_worktree' | 'not_found';

export interface RemoveWorktreeRequest {
  readonly cwd?: string; readonly repoRoot?: string; readonly worktreePath: string; readonly force?: boolean;
}

export interface RemoveWorktreeResponse {
  readonly ok: boolean; readonly path?: string; readonly error?: string; readonly reason?: RemoveWorktreeFailureReason;
}

type ApiEnvelope<T> =
  | { readonly ok: true; readonly data: T }
  | { readonly ok: false; readonly error?: { readonly code?: string; readonly message?: string } };

function buildWorktreeListPath(cwd?: string): string {
  const trimmed = cwd?.trim();
  return trimmed ? `/api/workspaces/worktrees?${new URLSearchParams({ cwd: trimmed }).toString()}` : '/api/workspaces/worktrees';
}

async function parseWorktreeEnvelope<T>(response: Response, routePath: string): Promise<T> {
  const text = await response.text();
  let parsed: ApiEnvelope<T> | null = null;
  if (text.trim().length > 0) {
    try { parsed = JSON.parse(text) as ApiEnvelope<T>; }
    catch { throw new DaemonApiError(response.status, 'INVALID_RESPONSE', 'Daemon returned malformed JSON.'); }
  }
  if (parsed && typeof parsed === 'object' && 'ok' in parsed) {
    if (parsed.ok) return parsed.data;
    throw new DaemonApiError(response.status, parsed.error?.code ?? 'DAEMON_ERROR', parsed.error?.message ?? `Request failed (${response.status})`);
  }
  if (!response.ok) throw new DaemonApiError(response.status, 'HTTP_ERROR', `HTTP ${response.status} on ${routePath}`);
  throw new DaemonApiError(response.status, 'INVALID_ENVELOPE', `Missing { ok, data } envelope on ${routePath}`);
}

async function requestWorktreeJson<T>(
  baseUrl: string,
  routePath: string,
  method: 'GET' | 'POST' | 'DELETE',
  body?: unknown,
  fetchImpl?: typeof globalThis.fetch,
): Promise<T> {
  const normalizedBase = normalizeBaseUrl(baseUrl);
  const headers = applyActiveServerAuthHeader(new Headers(), normalizedBase);
  if (method !== 'GET') {
    headers.set('X-MBot-Caller-Kind', HUMAN_CALLER_HEADERS['X-MBot-Caller-Kind']);
    headers.set('X-MBot-Caller-Id', HUMAN_CALLER_HEADERS['X-MBot-Caller-Id']);
  }
  if (body !== undefined) headers.set('Content-Type', 'application/json');
  const fetchFn = fetchImpl ?? globalThis.fetch.bind(globalThis);
  const response = await fetchWithTimeout(fetchFn, `${normalizedBase}${routePath}`, {
    method,
    credentials: 'include',
    headers,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    timeoutMs: WORKTREE_REQUEST_TIMEOUT_MS,
  });
  return parseWorktreeEnvelope<T>(response, routePath);
}

export async function listWorkspaceWorktrees(
  baseUrl: string,
  cwd?: string,
  fetchImpl?: typeof globalThis.fetch,
): Promise<WorktreeListSnapshot> {
  return requestWorktreeJson<WorktreeListSnapshot>(baseUrl, buildWorktreeListPath(cwd), 'GET', undefined, fetchImpl);
}

export async function createWorkspaceWorktree(
  baseUrl: string,
  input: CreateWorktreeRequest,
  fetchImpl?: typeof globalThis.fetch,
): Promise<ManagedWorktreeInfo> {
  return requestWorktreeJson<ManagedWorktreeInfo>(baseUrl, '/api/workspaces/worktrees', 'POST', input, fetchImpl);
}

export async function pruneWorkspaceWorktrees(
  baseUrl: string,
  cwd?: string,
  fetchImpl?: typeof globalThis.fetch,
): Promise<PruneOrphanWorktreesResponse> {
  const trimmed = cwd?.trim();
  return requestWorktreeJson<PruneOrphanWorktreesResponse>(baseUrl, '/api/workspaces/worktrees/prune', 'POST', trimmed ? { cwd: trimmed } : {}, fetchImpl);
}

export async function removeWorkspaceWorktree(
  baseUrl: string,
  input: RemoveWorktreeRequest,
  fetchImpl?: typeof globalThis.fetch,
): Promise<RemoveWorktreeResponse> {
  return requestWorktreeJson<RemoveWorktreeResponse>(baseUrl, '/api/workspaces/worktrees', 'DELETE', input, fetchImpl);
}
