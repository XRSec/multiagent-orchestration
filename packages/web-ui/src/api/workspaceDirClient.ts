/**
 * Purpose: Typed HTTP client for @multiagent/daemon-server directory browsing (`GET /api/workspace/directories`).
 * Context: Powers DirectoryPickerModal across Web and Desktop Remote modes with remote Bearer auth and DaemonApiError mapping.
 * Exports/Usage: Export WorkspaceDirectoryEntry, WorkspaceDirectoriesResult, and listWorkspaceDirectories.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true), ./daemonClient.ts, ./remoteServerTransport.ts.
 */
import { DaemonApiError, normalizeBaseUrl } from './daemonClient.ts';
import { applyActiveServerAuthHeader } from './remoteServerTransport.ts';

export interface WorkspaceDirectoryEntry {
  readonly name: string;
  readonly path: string;
}

export interface WorkspaceDirectoriesResult {
  readonly path: string;
  readonly parentPath: string | null;
  readonly homePath: string;
  readonly directories: readonly WorkspaceDirectoryEntry[];
  readonly truncated: boolean;
  readonly recentDirs: readonly string[];
}

export interface ListWorkspaceDirectoriesOptions {
  readonly path?: string;
  readonly includeHidden?: boolean;
  readonly signal?: AbortSignal;
  readonly fetchImpl?: typeof globalThis.fetch;
}

type ApiEnvelope<T> =
  | { ok: true; data: T }
  | { ok: false; error?: { code?: string; message?: string } };

function buildDirectoriesRoutePath(options?: ListWorkspaceDirectoriesOptions): string {
  const params = new URLSearchParams();
  const trimmedPath = options?.path?.trim();
  if (trimmedPath) params.set('path', trimmedPath);
  if (options?.includeHidden) params.set('includeHidden', '1');
  const query = params.toString();
  return `/api/workspace/directories${query ? `?${query}` : ''}`;
}

async function parseDirectoriesEnvelope(
  response: Response,
  routePath: string,
): Promise<WorkspaceDirectoriesResult> {
  const text = await response.text();
  let parsed: ApiEnvelope<WorkspaceDirectoriesResult> | null = null;
  if (text.trim().length > 0) {
    try {
      parsed = JSON.parse(text) as ApiEnvelope<WorkspaceDirectoriesResult>;
    } catch {
      throw new DaemonApiError(response.status, 'INVALID_RESPONSE', 'Daemon returned malformed JSON.');
    }
  }
  if (parsed && typeof parsed === 'object' && 'ok' in parsed) {
    if (parsed.ok) return parsed.data;
    const code = parsed.error?.code ?? 'DAEMON_ERROR';
    const message = parsed.error?.message ?? `Request failed (${response.status})`;
    throw new DaemonApiError(response.status, code, message);
  }
  if (!response.ok) {
    throw new DaemonApiError(response.status, 'HTTP_ERROR', `HTTP ${response.status} on ${routePath}`);
  }
  throw new DaemonApiError(response.status, 'INVALID_ENVELOPE', `Missing { ok, data } envelope on ${routePath}`);
}

export async function listWorkspaceDirectories(
  baseUrl: string,
  options?: ListWorkspaceDirectoriesOptions,
): Promise<WorkspaceDirectoriesResult> {
  const normalizedBase = normalizeBaseUrl(baseUrl);
  const routePath = buildDirectoriesRoutePath(options);
  const headers = applyActiveServerAuthHeader(new Headers(), normalizedBase);
  const fetchFn = options?.fetchImpl ?? globalThis.fetch.bind(globalThis);
  const response = await fetchFn(`${normalizedBase}${routePath}`, {
    method: 'GET',
    credentials: 'include',
    headers,
    signal: options?.signal,
  });
  return parseDirectoriesEnvelope(response, routePath);
}
