/**
 * Purpose: HTTP REST helpers for Daemon & Harness Broker runtime restart controls and health recovery polling.
 * Context: Companion module to daemonClient.ts so Web and Tauri desktop modes share unified runtime supervision calls.
 * Exports/Usage: Export BrokerRestartConflictError, requestRestartDaemon, requestRestartBroker, waitForDaemonHealthRecovery.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true), ./daemonClient.ts, ../types/index.ts.
 */
import { i18n } from '../i18n/index.ts';
import type { DaemonHealthSnapshot } from '../types/index.ts';
import { DaemonApiError, HUMAN_CALLER_HEADERS, normalizeBaseUrl } from './daemonClient.ts';
import { applyActiveServerAuthHeader } from './remoteServerTransport.ts';

export interface RestartDaemonResult {
  readonly restarting: boolean;
  readonly previousPid: number;
  readonly brokerPreserved: boolean;
}

export interface RestartBrokerResult {
  readonly restarted: boolean;
  readonly previousPid: number | null;
  readonly brokerPid: number | null;
  readonly activeSessions: number;
}

export interface RequestRestartBrokerOptions {
  readonly force?: boolean;
}

export interface WaitForDaemonRecoveryOptions {
  readonly previousPid?: number | null;
  readonly maxAttempts?: number;
  readonly intervalMs?: number;
  readonly initialDelayMs?: number;
  readonly probeTimeoutMs?: number;
  readonly fetchImpl?: typeof globalThis.fetch;
}

export class BrokerRestartConflictError extends DaemonApiError {
  override readonly status = 409 as const;
  override readonly code = 'ACTIVE_SESSIONS_EXIST' as const;
  readonly activeSessions: number;

  constructor(activeSessions: number, message?: string) {
    super(409, 'ACTIVE_SESSIONS_EXIST', message || i18n.t('workspace:api.brokerRestartConflict', { count: activeSessions }));
    this.name = 'BrokerRestartConflictError';
    this.activeSessions = activeSessions;
  }
}

interface ParsedEnvelope {
  readonly ok?: boolean;
  readonly data?: unknown;
  readonly error?: {
    readonly code?: string;
    readonly message?: string;
    readonly activeSessions?: number;
  };
}

async function parseResponseEnvelope(response: Response): Promise<ParsedEnvelope | null> {
  const text = await response.text();
  if (text.trim().length === 0) return null;
  try {
    const parsed = JSON.parse(text) as unknown;
    return parsed && typeof parsed === 'object' ? (parsed as ParsedEnvelope) : null;
  } catch {
    throw new DaemonApiError(response.status, 'INVALID_RESPONSE', 'Daemon returned malformed JSON.');
  }
}

function buildMutationHeaders(baseUrl: string): Headers {
  return applyActiveServerAuthHeader(
    new Headers({ ...HUMAN_CALLER_HEADERS, 'Content-Type': 'application/json' }),
    baseUrl,
  );
}

function resolveFetch(fetchImpl?: typeof globalThis.fetch): typeof globalThis.fetch {
  return fetchImpl ?? globalThis.fetch.bind(globalThis);
}

export async function requestRestartDaemon(
  baseUrl: string,
  fetchImpl?: typeof globalThis.fetch,
): Promise<RestartDaemonResult> {
  const normalized = normalizeBaseUrl(baseUrl);
  const url = `${normalized}/api/runtime/restart-daemon`;
  const response = await resolveFetch(fetchImpl)(url, {
    method: 'POST',
    credentials: 'include',
    headers: buildMutationHeaders(normalized),
    body: JSON.stringify({}),
  });
  const parsed = await parseResponseEnvelope(response);
  if (parsed?.ok === true && parsed.data && typeof parsed.data === 'object') {
    return parsed.data as RestartDaemonResult;
  }
  const code = parsed?.error?.code ?? 'HTTP_ERROR';
  const message = parsed?.error?.message ?? `HTTP ${response.status} on /api/runtime/restart-daemon`;
  throw new DaemonApiError(response.status, code, message);
}

export async function requestRestartBroker(
  baseUrl: string,
  options?: RequestRestartBrokerOptions,
  fetchImpl?: typeof globalThis.fetch,
): Promise<RestartBrokerResult> {
  const normalized = normalizeBaseUrl(baseUrl);
  const url = `${normalized}/api/runtime/restart-broker`;
  const response = await resolveFetch(fetchImpl)(url, {
    method: 'POST',
    credentials: 'include',
    headers: buildMutationHeaders(normalized),
    body: JSON.stringify({ force: Boolean(options?.force) }),
  });
  const parsed = await parseResponseEnvelope(response);
  if (response.status === 409 && parsed?.ok === false && parsed.error?.code === 'ACTIVE_SESSIONS_EXIST') {
    const activeSessions = typeof parsed.error.activeSessions === 'number' ? parsed.error.activeSessions : 0;
    throw new BrokerRestartConflictError(activeSessions, parsed.error.message);
  }
  if (parsed?.ok === true && parsed.data && typeof parsed.data === 'object') {
    return parsed.data as RestartBrokerResult;
  }
  const code = parsed?.error?.code ?? 'HTTP_ERROR';
  const message = parsed?.error?.message ?? `HTTP ${response.status} on /api/runtime/restart-broker`;
  throw new DaemonApiError(response.status, code, message);
}

const DEFAULT_HEALTH_PROBE_TIMEOUT_MS = 2_500;
const DEFAULT_RECOVERY_INITIAL_DELAY_MS = 150;

async function probeDaemonHealth(
  baseUrl: string,
  healthUrl: string,
  fetchFn: typeof globalThis.fetch,
  timeoutMs: number = DEFAULT_HEALTH_PROBE_TIMEOUT_MS,
): Promise<DaemonHealthSnapshot | null> {
  const controller = typeof AbortController === 'function' ? new AbortController() : undefined;
  const timer = controller && timeoutMs > 0 ? setTimeout(() => controller.abort(), timeoutMs) : undefined;
  try {
    const headers = applyActiveServerAuthHeader(new Headers(), baseUrl);
    const response = await fetchFn(healthUrl, {
      method: 'GET',
      credentials: 'include',
      headers,
      ...(controller ? { signal: controller.signal } : {}),
    });
    if (!response.ok) return null;
    const parsed = (await response.json()) as ParsedEnvelope | null;
    if (parsed?.ok === true && parsed.data && typeof parsed.data === 'object') {
      return parsed.data as DaemonHealthSnapshot;
    }
    return null;
  } catch {
    return null;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function isRecoveredHealth(
  health: DaemonHealthSnapshot,
  previousPid: number | null | undefined,
  sawOffline: boolean,
): boolean {
  if (!health.ok) return false;
  if (typeof previousPid !== 'number') return true;
  if (typeof health.daemonPid === 'number') return health.daemonPid !== previousPid;
  return sawOffline;
}

function delayMs(ms: number): Promise<void> {
  return ms > 0 ? new Promise((resolve) => setTimeout(resolve, ms)) : Promise.resolve();
}

export async function waitForDaemonHealthRecovery(
  baseUrl: string,
  options?: WaitForDaemonRecoveryOptions,
): Promise<DaemonHealthSnapshot | null> {
  const normalized = normalizeBaseUrl(baseUrl);
  const healthUrl = `${normalized}/api/health`;
  const fetchFn = resolveFetch(options?.fetchImpl);
  const maxAttempts = Math.max(1, options?.maxAttempts ?? 45);
  const intervalMs = Math.max(0, options?.intervalMs ?? 200);
  const previousPid = options?.previousPid;
  const initialDelayMs = options?.initialDelayMs ?? (intervalMs > 0 && typeof previousPid === 'number' ? DEFAULT_RECOVERY_INITIAL_DELAY_MS : 0);
  const probeTimeoutMs = options?.probeTimeoutMs ?? DEFAULT_HEALTH_PROBE_TIMEOUT_MS;
  let sawOffline = false;

  if (initialDelayMs > 0) await delayMs(initialDelayMs);
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const health = await probeDaemonHealth(normalized, healthUrl, fetchFn, probeTimeoutMs);
    if (!health) {
      sawOffline = true;
    } else if (isRecoveredHealth(health, previousPid, sawOffline)) {
      return health;
    }
    if (attempt + 1 < maxAttempts) await delayMs(intervalMs);
  }
  return null;
}
