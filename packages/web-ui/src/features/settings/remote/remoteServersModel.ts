/**
 * Purpose: Pure helpers, connection probe, and one-click server switch flows for RemoteServersPanel.
 * Context: Coordinates serverProfilesStore, Bearer health/auth probes, Tauri setConnectionMode IPC, cross-origin web navigation, and daemonStore switching.
 * Exports/Usage: Export testRemoteServerConnection, switchToRemoteServer, switchToLocalServer, and pure probe formatters.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true), ../../../api/fetchWithTimeout.ts, ../../../api/remoteAuthClient.ts, ../../../store/serverProfilesStore.ts.
 */
import { fetchWithTimeout } from '../../../api/fetchWithTimeout.ts';
import { fetchRemoteAuthStatus, loginWithRemotePassword, redeemRemotePairCode } from '../../../api/remoteAuthClient.ts';
import { daemonStore } from '../../../store/daemonStore.ts';
import {
  LOCAL_SERVER_ID,
  addServerProfile,
  serverProfilesStore,
  setActiveServerId,
  validateServerUrl,
  type SavedRemoteServerProfile,
  type ServerProfileInput,
} from '../../../store/serverProfilesStore.ts';
import { getAndroidShellMode, isAndroidShell, openAndroidRemoteHost } from '../../../utils/androidShellBridge.ts';
import { parsePairLinkInput, resolveSameOriginRemoteUrl } from '../../../utils/clientCapabilities.ts';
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
  readonly isAndroid?: () => boolean;
  readonly currentOrigin?: string | null;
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
  readonly skipAndroidLiveHandoff?: boolean;
  readonly skipWebOriginNavigation?: boolean;
  readonly openAndroidRemoteHost?: (url: string) => boolean;
  readonly navigateToUrl?: (url: string) => void;
}

const PROBE_TIMEOUT_MS = 5_000;
const LIVE_UI_PROBE_TIMEOUT_MS = 2_500;

export interface RttLatencyClassification {
  readonly tier: 'fast' | 'moderate' | 'slow';
  readonly label: string;
  readonly tone: 'ok' | 'warn' | 'danger';
}

export interface RemoteConnectionPathInfo {
  readonly kind: 'local' | 'lan' | 'tailscale' | 'remote';
  readonly label: string;
  readonly host: string;
}

export interface ActiveHostRoleSummary {
  readonly roleBadge: 'Host' | 'Client' | 'Pure Client';
  readonly roleLabel: string;
  readonly hostLabel: string;
  readonly isRemote: boolean;
}

export function describeActiveHostRole(params: {
  readonly pureClient: boolean;
  readonly activeServerId: string;
  readonly activeProfileName?: string | null;
  readonly effectiveBaseUrl: string;
  readonly connectedRemote: boolean;
}): ActiveHostRoleSummary {
  const hostFromUrl = resolveHostLabel(params.effectiveBaseUrl);
  const remoteHost = params.activeProfileName?.trim() || hostFromUrl || '远端主机';
  const isRemoteSelected = params.activeServerId !== LOCAL_SERVER_ID || params.connectedRemote;
  if (params.pureClient) {
    return isRemoteSelected
      ? { roleBadge: 'Pure Client', roleLabel: '纯客户端（已连接远端主机）', hostLabel: remoteHost, isRemote: true }
      : { roleBadge: 'Pure Client', roleLabel: '纯客户端（未连接主机）', hostLabel: '未连接', isRemote: false };
  }
  if (isRemoteSelected) {
    return { roleBadge: 'Client', roleLabel: '桌面端客户端（连接远端主机）', hostLabel: remoteHost, isRemote: true };
  }
  return { roleBadge: 'Host', roleLabel: '本机守护进程（Host）', hostLabel: '本机内置 Server', isRemote: false };
}

export function classifyRttLatency(latencyMs: number): RttLatencyClassification {
  if (!Number.isFinite(latencyMs)) {
    return { tier: 'slow', label: '-- ms', tone: 'danger' };
  }
  const ms = Math.max(0, Math.round(latencyMs));
  if (ms < 80) return { tier: 'fast', label: `${ms}ms · 极速`, tone: 'ok' };
  if (ms <= 250) return { tier: 'moderate', label: `${ms}ms · 中等`, tone: 'warn' };
  return { tier: 'slow', label: `${ms}ms · 较慢`, tone: 'danger' };
}

function parseRemoteUrlHost(rawUrl: string): { hostname: string; host: string; protocol: string } {
  const trimmed = rawUrl.trim();
  if (!trimmed) return { hostname: '', host: '', protocol: '' };
  try {
    const candidate = trimmed.includes('://') ? trimmed : `http://${trimmed}`;
    const parsed = new URL(candidate);
    const hostname = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
    return { hostname, host: parsed.host || hostname, protocol: parsed.protocol };
  } catch {
    return { hostname: trimmed.toLowerCase(), host: trimmed, protocol: '' };
  }
}

function parseIpv4Octets(hostname: string): readonly [number, number, number, number] | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(hostname);
  if (!m) return null;
  const parts = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])] as const;
  return parts.every((n) => n >= 0 && n <= 255) ? parts : null;
}

function isLocalHostname(hostname: string, octets: readonly [number, number, number, number] | null): boolean {
  if (hostname === 'localhost' || hostname.endsWith('.localhost')) return true;
  if (hostname === '::1' || hostname === '0.0.0.0') return true;
  return octets !== null && octets[0] === 127;
}

function isTailscaleHostname(hostname: string, octets: readonly [number, number, number, number] | null): boolean {
  if (hostname.endsWith('.ts.net')) return true;
  return octets !== null && octets[0] === 100 && octets[1] >= 64 && octets[1] <= 127;
}

function isLanHostname(hostname: string, octets: readonly [number, number, number, number] | null): boolean {
  if (hostname.endsWith('.local')) return true;
  if (!octets) return false;
  if (octets[0] === 10) return true;
  if (octets[0] === 192 && octets[1] === 168) return true;
  return octets[0] === 172 && octets[1] >= 16 && octets[1] <= 31;
}

export function describeRemoteConnectionPath(url: string): RemoteConnectionPathInfo {
  const { hostname, host, protocol } = parseRemoteUrlHost(url);
  if (!hostname) return { kind: 'remote', label: '未知节点', host: '' };
  const octets = parseIpv4Octets(hostname);
  if (isLocalHostname(hostname, octets)) return { kind: 'local', label: '本机回环', host };
  if (isTailscaleHostname(hostname, octets)) return { kind: 'tailscale', label: 'Tailscale', host };
  if (isLanHostname(hostname, octets)) return { kind: 'lan', label: '局域网 LAN', host };
  return { kind: 'remote', label: protocol === 'https:' ? '公网 HTTPS' : '远程 HTTP', host };
}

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

export async function canServeRemoteLiveUi(
  url: string,
  fetchImpl?: typeof globalThis.fetch,
): Promise<boolean> {
  const checked = validateServerUrl(url);
  if (!checked.valid) return false;
  const fetchFn = fetchImpl ?? globalThis.fetch?.bind(globalThis);
  if (!fetchFn) return false;
  try {
    const res = await fetchWithTimeout(fetchFn, `${checked.url}/`, {
      method: 'GET',
      credentials: 'include',
      headers: { Accept: 'text/html' },
      timeoutMs: LIVE_UI_PROBE_TIMEOUT_MS,
    });
    if (!res.ok) return false;
    return (res.headers.get('content-type') ?? '').toLowerCase().includes('text/html');
  } catch {
    return false;
  }
}

function isAlreadyOnLiveRemoteOrigin(
  targetUrl: string,
  shellMode: string | null,
  currentOrigin?: string | null,
): boolean {
  if (shellMode !== 'live-remote') return false;
  const origin = currentOrigin ?? (typeof window !== 'undefined' ? window.location?.origin : null);
  return typeof origin === 'string' && origin.replace(/\/+$/, '') === targetUrl;
}

export async function handoffAndroidLiveUiIfSupported(
  url: string,
  deps?: {
    readonly fetchImpl?: typeof globalThis.fetch;
    readonly isAndroid?: () => boolean;
    readonly getShellMode?: () => string | null;
    readonly openRemoteHost?: (targetUrl: string) => boolean;
    readonly currentOrigin?: string | null;
  },
): Promise<'handed_off' | 'already_live' | 'fallback_bundled' | 'not_android'> {
  if (!(deps?.isAndroid ?? isAndroidShell)()) return 'not_android';
  const checked = validateServerUrl(url);
  if (!checked.valid) return 'fallback_bundled';
  const shellMode = (deps?.getShellMode ?? getAndroidShellMode)();
  if (isAlreadyOnLiveRemoteOrigin(checked.url, shellMode, deps?.currentOrigin)) return 'already_live';
  if (!(await canServeRemoteLiveUi(checked.url, deps?.fetchImpl))) return 'fallback_bundled';
  return (deps?.openRemoteHost ?? openAndroidRemoteHost)(checked.url) ? 'handed_off' : 'fallback_bundled';
}

function shouldNavigateCrossOriginWeb(params: {
  readonly targetUrl: string;
  readonly isDesktop: boolean;
  readonly isAndroid: boolean;
  readonly currentOrigin?: string | null;
}): boolean {
  if (params.isDesktop || params.isAndroid) return false;
  const current = (params.currentOrigin ?? resolveSameOriginRemoteUrl()).trim().replace(/\/+$/, '');
  if (!current) return false;
  try {
    return new URL(params.targetUrl).origin !== new URL(current).origin;
  } catch {
    return false;
  }
}

function navigateWebWindow(url: string): void {
  const loc = typeof globalThis.window === 'object' ? globalThis.window?.location : undefined;
  if (typeof loc?.assign === 'function') loc.assign(url);
}

function tryCrossOriginWebNavigation(targetUrl: string, isDesktop: boolean, deps?: SwitchServerDeps): boolean {
  if (deps?.skipWebOriginNavigation) return false;
  const isAndroid = (deps?.isAndroid ?? isAndroidShell)();
  if (!shouldNavigateCrossOriginWeb({ targetUrl, isDesktop, isAndroid, currentOrigin: deps?.currentOrigin })) return false;
  (deps?.navigateToUrl ?? navigateWebWindow)(targetUrl);
  return true;
}

async function syncRemoteCredentialsAndDesktop(
  profile: SavedRemoteServerProfile,
  isDesktop: boolean,
  deps?: SwitchServerDeps,
): Promise<void> {
  if (profile.password.length > 0) {
    const login = deps?.loginRemote ?? loginWithRemotePassword;
    await login(profile.url, profile.password, deps?.fetchImpl).catch(() => null);
  }
  if (isDesktop) {
    const setMode = deps?.setDesktopMode ?? setConnectionMode;
    await setMode('remote', profile.url, profile.name);
  }
}

export async function switchToRemoteServer(
  profile: SavedRemoteServerProfile,
  deps?: SwitchServerDeps,
): Promise<void> {
  const activate = deps?.setActiveServer ?? setActiveServerId;
  activate(profile.id);
  const isDesktop = deps?.isDesktop ?? isTauriDesktopRuntime();
  if (tryCrossOriginWebNavigation(profile.url, isDesktop, deps)) return;
  await syncRemoteCredentialsAndDesktop(profile, isDesktop, deps);
  const applyBaseUrl = deps?.setDaemonBaseUrl ?? ((url: string) => daemonStore.setDaemonBaseUrl(url));
  const runBootstrap = deps?.bootstrap ?? (() => daemonStore.bootstrap());
  await applyBaseUrl(profile.url);
  await runBootstrap();
  if (!deps?.skipAndroidLiveHandoff) {
    await handoffAndroidLiveUiIfSupported(profile.url, { fetchImpl: deps?.fetchImpl, openRemoteHost: deps?.openAndroidRemoteHost });
  }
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

export interface ConnectPairLinkDeps extends SwitchServerDeps {
  readonly redeemPairCode?: (baseUrl: string, code: string, fetchImpl?: typeof globalThis.fetch) => Promise<unknown>;
  readonly getProfiles?: () => readonly SavedRemoteServerProfile[];
  readonly addProfile?: (input: ServerProfileInput) => SavedRemoteServerProfile;
}

export async function connectWithPairLink(
  rawInput: string,
  deps?: ConnectPairLinkDeps,
): Promise<SavedRemoteServerProfile> {
  const parsed = parsePairLinkInput(rawInput);
  if (!parsed) {
    throw new Error('请输入有效的 5 分钟免密授权链接（例如 http://host:7026/?pair=<code>）。');
  }
  const redeem = deps?.redeemPairCode ?? redeemRemotePairCode;
  await redeem(parsed.baseUrl, parsed.pairCode, deps?.fetchImpl);
  const existingProfiles = deps?.getProfiles ? deps.getProfiles() : serverProfilesStore.getState().profiles;
  const matched = existingProfiles.find((item) => item.url === parsed.baseUrl);
  const profile =
    matched ??
    (deps?.addProfile ?? addServerProfile)({
      name: resolveHostLabel(parsed.baseUrl),
      url: parsed.baseUrl,
      password: '',
    });
  await switchToRemoteServer(profile, deps);
  return profile;
}
