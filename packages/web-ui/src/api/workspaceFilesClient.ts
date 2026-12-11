/**
 * Purpose: Typed HTTP client and raw URL builder for @multiagent/daemon-server workspace file routes.
 * Context: Powers GlobalFileViewerHost and workspace file search/autocomplete with shared DaemonApiError handling.
 * Exports/Usage: Export WorkspaceFileKind, WorkspaceFileReadResult, WorkspaceFileAmbiguousResult, WorkspaceFileReadResponseData, isAmbiguousWorkspaceFileRead, WorkspaceFileSearchResult, buildWorkspaceFileRawUrl, readWorkspaceFile, searchWorkspaceFiles.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true) and ./daemonClient.ts.
 */
import { DaemonApiError, normalizeBaseUrl } from './daemonClient.ts';

export type WorkspaceFileKind = 'markdown' | 'code' | 'json' | 'csv' | 'html' | 'image' | 'pdf' | 'binary';

export interface WorkspaceFileReadResult {
  path: string;
  relativePath: string;
  name: string;
  ext: string;
  sizeBytes: number;
  mtimeMs: number;
  kind: WorkspaceFileKind;
  language: string;
  mimeType: string;
  truncated: boolean;
  content?: string;
  readonly ambiguous?: false;
  readonly resolvedFrom?: string;
  readonly matchedBy?: 'exact' | 'suffix' | 'basename';
}

export interface WorkspaceFileSearchItem {
  path: string;
  relativePath: string;
  name: string;
  ext: string;
  sizeBytes: number;
  mtimeMs: number;
}

export interface WorkspaceFileAmbiguousResult {
  readonly ambiguous: true;
  readonly requestedPath: string;
  readonly candidates: readonly WorkspaceFileSearchItem[];
}

export type WorkspaceFileReadResponseData = WorkspaceFileReadResult | WorkspaceFileAmbiguousResult;

export function isAmbiguousWorkspaceFileRead(
  data: WorkspaceFileReadResponseData,
): data is WorkspaceFileAmbiguousResult {
  return (data as WorkspaceFileAmbiguousResult).ambiguous === true;
}

export interface WorkspaceFileSearchResult {
  cwd: string;
  files: WorkspaceFileSearchItem[];
}

type ApiEnvelope<T> =
  | { ok: true; data: T }
  | { ok: false; error?: { code?: string; message?: string } };

async function requestFileEnvelope<T>(
  baseUrl: string,
  routePath: string,
  signal?: AbortSignal,
): Promise<T> {
  const normalizedBase = normalizeBaseUrl(baseUrl);
  const response = await globalThis.fetch(`${normalizedBase}${routePath}`, { method: 'GET', credentials: 'include', signal });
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
    const code = parsed.error?.code ?? 'DAEMON_ERROR';
    const message = parsed.error?.message ?? `Request failed (${response.status})`;
    throw new DaemonApiError(response.status, code, message);
  }
  if (!response.ok) {
    throw new DaemonApiError(response.status, 'HTTP_ERROR', `HTTP ${response.status} on ${routePath}`);
  }
  throw new DaemonApiError(response.status, 'INVALID_ENVELOPE', `Missing { ok, data } envelope on ${routePath}`);
}

export interface ReadWorkspaceFileOptions {
  signal?: AbortSignal;
  conversationId?: string;
}

export function buildWorkspaceFileRawUrl(
  baseUrl: string,
  filePath: string,
  cwd?: string,
  cacheBust?: number | string,
  conversationId?: string,
): string {
  const normalizedBase = normalizeBaseUrl(baseUrl);
  const params = new URLSearchParams();
  params.set('path', filePath);
  if (cwd && cwd.trim().length > 0) params.set('cwd', cwd.trim());
  if (conversationId && conversationId.trim().length > 0) params.set('conversationId', conversationId.trim());
  if (cacheBust !== undefined && String(cacheBust).length > 0) params.set('v', String(cacheBust));
  return `${normalizedBase}/api/files/raw?${params.toString()}`;
}

function isAbortSignalLike(value: unknown): value is AbortSignal {
  return typeof value === 'object' && value !== null && 'aborted' in value && !('conversationId' in value) && !('signal' in value);
}

export async function readWorkspaceFile(
  baseUrl: string,
  filePath: string,
  cwd?: string,
  signalOrOptions?: AbortSignal | ReadWorkspaceFileOptions,
  conversationId?: string,
): Promise<WorkspaceFileReadResponseData> {
  const signal = isAbortSignalLike(signalOrOptions) ? signalOrOptions : signalOrOptions?.signal;
  const resolvedConvId = conversationId ?? (isAbortSignalLike(signalOrOptions) ? undefined : signalOrOptions?.conversationId);
  const params = new URLSearchParams();
  params.set('path', filePath);
  if (cwd && cwd.trim().length > 0) params.set('cwd', cwd.trim());
  if (resolvedConvId && resolvedConvId.trim().length > 0) params.set('conversationId', resolvedConvId.trim());
  return requestFileEnvelope<WorkspaceFileReadResponseData>(baseUrl, `/api/files/read?${params.toString()}`, signal);
}

export async function searchWorkspaceFiles(
  baseUrl: string,
  params: { cwd?: string; conversationId?: string; q?: string; limit?: number },
  signal?: AbortSignal,
): Promise<WorkspaceFileSearchResult> {
  const qs = new URLSearchParams();
  if (params.cwd && params.cwd.trim().length > 0) qs.set('cwd', params.cwd.trim());
  if (params.conversationId && params.conversationId.trim().length > 0) qs.set('conversationId', params.conversationId.trim());
  if (params.q !== undefined && params.q.length > 0) qs.set('q', params.q);
  if (params.limit !== undefined && Number.isFinite(params.limit)) qs.set('limit', String(params.limit));
  const query = qs.toString();
  return requestFileEnvelope<WorkspaceFileSearchResult>(
    baseUrl,
    `/api/files/search${query ? `?${query}` : ''}`,
    signal,
  );
}
