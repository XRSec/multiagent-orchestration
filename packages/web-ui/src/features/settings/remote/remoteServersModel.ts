/**
 * Purpose: Pure helpers, connection probe, and one-click server switch flows for RemoteServersPanel.
 * Context: Coordinates serverProfilesStore, Bearer health/auth probes, Tauri setConnectionMode IPC, and daemonStore switching.
 * Exports/Usage: Export testRemoteServerConnection, switchToRemoteServer, switchToLocalServer, and pure probe formatters.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true), ../../../api/fetchWithTimeout.ts, ../../../api/remoteAuthClient.ts, ../../../store/serverProfilesStore.ts.
 */
import { fetchWithTimeout } from '../../../api/fetchWithTimeout.ts';
import { fetchRemoteAuthStatus, loginWithRemotePassword } from '../../../api/remoteAuthClient.ts';
import { daemonStore } from '../../../store/daemonStore.ts';
import {
  LOCAL_SERVER_ID,
  setActiveServerId,
  validateServerUrl,
  type SavedRemoteServerProfile,
} from '../../../store/serverProfilesStore.ts';
import {
  DEFAULT_DESKTOP_DAEMON_URL,
  isTauriDesktopRuntime,
  resolveDefaultDaemonBaseUrl,
  setConnectionMode,
  type DesktopStatusSnapshot,
} from '../../../utils/desktopBridge.ts';

export type RemoteConnectionTestStatus = 'authenticated' | 'invalid_password' | 'password_not_set' | 'unreachable';

export interface RemoteServerProbeResult {
  readonly ok: boolean;
  readonly status: RemoteConnectionTestStatus;
  readonly latencyMs: number;
  readonly version: string | null;
  readonly endpoint: string;
  readonly message: string;
}

export interface SwitchServerDeps {
  readonly isDesktop?: boolean;
  readonly fetchImpl?: typeof globalThis.fetch;
  readonly setActiveServer?: (id: string) => string;
  readonly loginRemote?: (url: string, password: string, fetchImpl?: typeof globalThis.fetch) => Promise<unknown>;
  readonly setDesktopMode?: (
    mode: 'local' | 'remote',
    remoteUrl?: string | null,
    remoteName?: string | null,
  ) => Promise<DesktopStatusSnapshot | null>;
  readonly setDaemonBaseUrl?: (url: string) => Promise<void>;
  readonly bootstrap?: () => Promise<void>;
}

const PROBE_TIMEOUT_MS = 5_000;

function resolveHostLabel(url: string): string {
  try {
    return new URL(url).host || url;
  } catch {
    return url;
  }
}

async function parseHealthVersion(response: Response): Promise<string | null> {
  try {
    const parsed = (await response.json()) as { ok?: boolean; data?: { version?: unknown } } | null;
    if (parsed?.ok === true && typeof parsed.data?.version === 'string' && parsed.data.version.trim()) {
      return parsed.data.version.trim();
    }
    return null;
  } catch {
    return null;
  }
}

async function inspectAuthFailure(
  url: string,
  authHeader: string | undefined,
  fetchFn: typeof globalThis.fetch,
  latencyMs: number,
  endpoint: string,
): Promise<RemoteServerProbeResult> {
  try {
    const auth = await fetchRemoteAuthStatus(url, fetchFn, authHeader);
    if (!auth.passwordConfigured) {
      return {
        ok: false,
        status: 'password_not_set',
        latencyMs,
        version: null,
        endpoint,
        message: '服务端未设密码（请在服务端「远程访问」配置密码后再连）。',
      };
    }
  } catch {
    // Fall back to invalid_password when /api/auth/status cannot be queried.
  }
  return {
    ok: false,
    status: 'invalid_password',
    latencyMs,
    version: null,
    endpoint,
    message: '密码错误或未通过鉴权，请核对访问密码。',
  };
}

async function evaluateHealthResponse(params: {
  url: string;
  endpoint: string;
  authHeader: string | undefined;
  healthRes: Response;
  latencyMs: number;
  fetchFn: typeof globalThis.fetch;
}): Promise<RemoteServerProbeResult> {
  const { url, endpoint, authHeader, healthRes, latencyMs, fetchFn } = params;
  if (healthRes.status === 401 || healthRes.status === 403) {
    return inspectAuthFailure(url, authHeader, fetchFn, latencyMs, endpoint);
  }
  if (!healthRes.ok) {
    return { ok: false, status: 'unreachable', latencyMs, version: null, endpoint, message: `无法连接：服务端返回 HTTP ${healthRes.status}。` };
  }
  const version = await parseHealthVersion(healthRes);
  const authStatus = await fetchRemoteAuthStatus(url, fetchFn, authHeader).catch(() => null);
  if (authStatus && !authStatus.isLocal && !authStatus.passwordConfigured) {
    return { ok: false, status: 'password_not_set', latencyMs, version, endpoint, message: `已连接 ${endpoint}，但服务端未设密码。` };
  }
  if (authStatus && !authStatus.authenticated) {
    return { ok: false, status: 'invalid_password', latencyMs, version, endpoint, message: '密码错误或未认证。' };
  }
  const verLabel = version ? `v${version.replace(/^v/i, '')} · ` : '';
  return { ok: true, status: 'authenticated', latencyMs, version, endpoint, message: `已认证 · ${verLabel}${latencyMs}ms` };
}

export async function testRemoteServerConnection(
  input: { readonly url: string; readonly password?: string },
  deps?: { readonly fetchImpl?: typeof globalThis.fetch; readonly now?: () => number },
): Promise<RemoteServerProbeResult> {
  const checked = validateServerUrl(input.url);
  if (!checked.valid) {
    return { ok: false, status: 'unreachable', latencyMs: 0, version: null, endpoint: input.url.trim(), message: checked.error };
  }
  const fetchFn = deps?.fetchImpl ?? globalThis.fetch.bind(globalThis);
  const now = deps?.now ?? (() => Date.now());
  const endpoint = resolveHostLabel(checked.url);
  const authHeader = input.password && input.password.length > 0 ? `Bearer ${input.password}` : undefined;
  const headers = new Headers();
  if (authHeader) headers.set('Authorization', authHeader);
  const startedAt = now();
  try {
    const healthRes = await fetchWithTimeout(fetchFn, `${checked.url}/api/health`, {
      method: 'GET', credentials: 'include', headers, timeoutMs: PROBE_TIMEOUT_MS,
    });
    const latencyMs = Math.max(1, Math.round(now() - startedAt));
    return evaluateHealthResponse({ url: checked.url, endpoint, authHeader, healthRes, latencyMs, fetchFn });
  } catch (err) {
    const latencyMs = Math.max(0, Math.round(now() - startedAt));
    const detail = err instanceof Error ? err.message : String(err);
    return { ok: false, status: 'unreachable', latencyMs, version: null, endpoint, message: `无法连接（${detail}）` };
  }
}

export async function switchToRemoteServer(
  profile: SavedRemoteServerProfile,
  deps?: SwitchServerDeps,
): Promise<void> {
  const activate = deps?.setActiveServer ?? setActiveServerId;
  activate(profile.id);
  if (profile.password.length > 0) {
    const login = deps?.loginRemote ?? loginWithRemotePassword;
    await login(profile.url, profile.password, deps?.fetchImpl).catch(() => null);
  }
  const isDesktop = deps?.isDesktop ?? isTauriDesktopRuntime();
  if (isDesktop) {
    const setMode = deps?.setDesktopMode ?? setConnectionMode;
    await setMode('remote', profile.url, profile.name);
  }
  const applyBaseUrl = deps?.setDaemonBaseUrl ?? ((url: string) => daemonStore.setDaemonBaseUrl(url));
  const runBootstrap = deps?.bootstrap ?? (() => daemonStore.bootstrap());
  await applyBaseUrl(profile.url);
  await runBootstrap();
}

export async function switchToLocalServer(deps?: SwitchServerDeps): Promise<string> {
  const activate = deps?.setActiveServer ?? setActiveServerId;
  activate(LOCAL_SERVER_ID);
  const isDesktop = deps?.isDesktop ?? isTauriDesktopRuntime();
  let targetUrl = resolveDefaultDaemonBaseUrl('');
  if (isDesktop) {
    const setMode = deps?.setDesktopMode ?? setConnectionMode;
    const status = await setMode('local', null, null);
    targetUrl = status?.daemonUrl?.trim() || DEFAULT_DESKTOP_DAEMON_URL;
  }
  const applyBaseUrl = deps?.setDaemonBaseUrl ?? ((url: string) => daemonStore.setDaemonBaseUrl(url));
  const runBootstrap = deps?.bootstrap ?? (() => daemonStore.bootstrap());
  await applyBaseUrl(targetUrl);
  await runBootstrap();
  return targetUrl;
}
