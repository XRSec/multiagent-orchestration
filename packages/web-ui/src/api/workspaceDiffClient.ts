/**
 * Purpose: Typed HTTP client for GET /api/files/diff in @multiagent/daemon-server.
 * Context: Powers RightSidebarDiffTab with uncommitted, branch, and turn diff payloads and multi-repo selection.
 * Exports/Usage: Export DiffScope, WorkspaceDiff* types, FetchWorkspaceDiffParams, and fetchWorkspaceDiff.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true) and ./daemonClient.ts.
 */
import { DaemonApiError, normalizeBaseUrl } from './daemonClient.ts';

export type DiffScope = 'uncommitted' | 'branch' | 'turn';
export type DiffFileStatus = 'added' | 'modified' | 'deleted' | 'renamed' | 'untracked';
export type DiffLineKind = 'context' | 'add' | 'del';

export interface WorkspaceDiffLine {
  readonly kind: DiffLineKind;
  readonly oldLine: number | null;
  readonly newLine: number | null;
  readonly text: string;
}

export interface WorkspaceDiffHunk {
  readonly header: string;
  readonly oldStart: number;
  readonly oldLines: number;
  readonly newStart: number;
  readonly newLines: number;
  readonly lines: readonly WorkspaceDiffLine[];
}

export interface WorkspaceDiffFile {
  readonly path: string;
  readonly oldPath?: string;
  readonly status: DiffFileStatus;
  readonly additions: number;
  readonly deletions: number;
  readonly binary: boolean;
  readonly truncated: boolean;
  readonly hunks: readonly WorkspaceDiffHunk[];
}

export interface WorkspaceDiffRepoInfo {
  readonly path: string;
  readonly name: string;
  readonly branch?: string;
}

export interface WorkspaceDiffStats {
  readonly filesChanged: number;
  readonly additions: number;
  readonly deletions: number;
}

export interface WorkspaceDiffResponseData {
  readonly isGitRepo: boolean;
  readonly repoRoot: string | null;
  readonly branch: string | null;
  readonly baseRef: string | null;
  readonly repos: readonly WorkspaceDiffRepoInfo[];
  readonly scope: DiffScope;
  readonly stats: WorkspaceDiffStats;
  readonly files: readonly WorkspaceDiffFile[];
}

export interface FetchWorkspaceDiffParams {
  readonly cwd?: string;
  readonly conversationId?: string;
  readonly repoRoot?: string;
  readonly scope?: DiffScope;
  readonly turnMessageId?: string;
  readonly ignoreWhitespace?: boolean;
}

type ApiEnvelope<T> =
  | { ok: true; data: T }
  | { ok: false; error?: { code?: string; message?: string } };

function buildDiffQueryString(params: FetchWorkspaceDiffParams): string {
  const qs = new URLSearchParams();
  if (params.cwd?.trim()) qs.set('cwd', params.cwd.trim());
  if (params.conversationId?.trim()) qs.set('conversationId', params.conversationId.trim());
  if (params.repoRoot?.trim()) qs.set('repoRoot', params.repoRoot.trim());
  if (params.scope) qs.set('scope', params.scope);
  if (params.turnMessageId?.trim()) qs.set('turnMessageId', params.turnMessageId.trim());
  if (params.ignoreWhitespace) qs.set('ignoreWhitespace', '1');
  const encoded = qs.toString();
  return encoded ? `?${encoded}` : '';
}

export async function fetchWorkspaceDiff(
  baseUrl: string,
  params: FetchWorkspaceDiffParams,
  signal?: AbortSignal,
): Promise<WorkspaceDiffResponseData> {
  const normalizedBase = normalizeBaseUrl(baseUrl);
  const routePath = `/api/files/diff${buildDiffQueryString(params)}`;
  const response = await globalThis.fetch(`${normalizedBase}${routePath}`, {
    method: 'GET',
    credentials: 'include',
    signal,
  });
  const text = await response.text();
  let parsed: ApiEnvelope<WorkspaceDiffResponseData> | null = null;
  if (text.trim().length > 0) {
    try {
      parsed = JSON.parse(text) as ApiEnvelope<WorkspaceDiffResponseData>;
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
