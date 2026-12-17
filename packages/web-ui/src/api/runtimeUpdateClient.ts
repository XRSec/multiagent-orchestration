/**
 * Purpose: Typed HTTP REST client for server version/git status inspection and explicit non-HMR server update/rebuild-restart actions.
 * Context: Consumed by ServerUpdateSection in Settings (Daemon) for both remote HTTP servers and standalone local servers.
 * Exports/Usage: Export RuntimeUpdate* types, fetchRuntimeUpdateStatus, and triggerRuntimeUpdate.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true), ./daemonClient.ts, ./remoteServerTransport.ts.
 */
import { DaemonApiError, HUMAN_CALLER_HEADERS, normalizeBaseUrl } from './daemonClient.ts';
import { applyActiveServerAuthHeader } from './remoteServerTransport.ts';

export type RuntimeUpdateStepName = 'git_status' | 'git_pull' | 'build_ui' | 'restart_daemon';
export type RuntimeUpdateStepStatus = 'ok' | 'skipped' | 'failed';

export interface RuntimeUpdateStepResult {
  readonly step: RuntimeUpdateStepName;
  readonly status: RuntimeUpdateStepStatus;
  readonly durationMs: number;
  readonly summary?: string;
}

export interface RuntimeUpdateRecord {
  readonly startedAt: string;
  readonly completedAt: string;
  readonly status: 'succeeded' | 'failed';
  readonly steps: readonly RuntimeUpdateStepResult[];
  readonly previousCommit: string | null;
  readonly nextCommit: string | null;
  readonly error?: string | null;
}

export interface RuntimeUpdateStatusSnapshot {
  readonly version: string;
  readonly hostname: string;
  readonly platform: string;
  readonly nodeVersion: string;
  readonly gitBranch: string | null;
  readonly gitCommit: string | null;
  readonly gitDirty: boolean;
  readonly webUiBuiltAt: string | null;
  readonly updating: boolean;
  readonly lastUpdate: RuntimeUpdateRecord | null;
}

export interface TriggerRuntimeUpdateInput {
  readonly pull?: boolean;
  readonly buildUi?: boolean;
  readonly restart?: boolean;
}

export interface TriggerRuntimeUpdateResult {
  readonly ok: true;
  readonly status: 'succeeded';
  readonly previousCommit: string | null;
  readonly nextCommit: string | null;
  readonly restarted: boolean;
  readonly brokerPreserved: boolean;
  readonly steps: readonly RuntimeUpdateStepResult[];
  readonly lastUpdate: RuntimeUpdateRecord;
}

interface UpdateEnvelope<T> {
  readonly ok?: boolean;
  readonly data?: T;
  readonly error?: { readonly code?: string; readonly message?: string };
}

function resolveFetch(fetchImpl?: typeof globalThis.fetch): typeof globalThis.fetch {
  return fetchImpl ?? globalThis.fetch.bind(globalThis);
}

function parseEnvelope<T>(text: string, status: number, routePath: string): T {
  let parsed: UpdateEnvelope<T> | null = null;
  if (text.trim().length > 0) {
    try {
      parsed = JSON.parse(text) as UpdateEnvelope<T>;
    } catch {
      throw new DaemonApiError(status, 'INVALID_RESPONSE', 'Daemon returned malformed JSON.');
    }
  }
  if (parsed?.ok === true && parsed.data !== undefined) return parsed.data;
  const code = parsed?.error?.code ?? 'HTTP_ERROR';
  const message = parsed?.error?.message ?? `HTTP ${status} on ${routePath}`;
  throw new DaemonApiError(status, code, message);
}

export async function fetchRuntimeUpdateStatus(
  baseUrl: string,
  fetchImpl?: typeof globalThis.fetch,
): Promise<RuntimeUpdateStatusSnapshot> {
  const normalized = normalizeBaseUrl(baseUrl);
  const headers = applyActiveServerAuthHeader(new Headers(), normalized);
  const response = await resolveFetch(fetchImpl)(`${normalized}/api/runtime/update-status`, {
    method: 'GET',
    credentials: 'include',
    headers,
  });
  return parseEnvelope<RuntimeUpdateStatusSnapshot>(await response.text(), response.status, '/api/runtime/update-status');
}

export async function triggerRuntimeUpdate(
  baseUrl: string,
  input: TriggerRuntimeUpdateInput,
  fetchImpl?: typeof globalThis.fetch,
): Promise<TriggerRuntimeUpdateResult> {
  const normalized = normalizeBaseUrl(baseUrl);
  const headers = applyActiveServerAuthHeader(
    new Headers({ ...HUMAN_CALLER_HEADERS, 'Content-Type': 'application/json' }),
    normalized,
  );
  const response = await resolveFetch(fetchImpl)(`${normalized}/api/runtime/update`, {
    method: 'POST',
    credentials: 'include',
    headers,
    body: JSON.stringify({
      ...(input.pull !== undefined ? { pull: input.pull } : {}),
      ...(input.buildUi !== undefined ? { buildUi: input.buildUi } : {}),
      ...(input.restart !== undefined ? { restart: input.restart } : {}),
    }),
  });
  return parseEnvelope<TriggerRuntimeUpdateResult>(await response.text(), response.status, '/api/runtime/update');
}
