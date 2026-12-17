/**
 * Purpose: Pure view-model helpers for Remote Access settings (port validation, URL preview, device role resolution, and local-daemon mutation guards).
 * Context: Keeps UI components concise and testable without DOM dependencies while preventing remote port edits from mutating local desktop daemon config.
 * Exports/Usage: Export RemoteDeviceRole, RemoteSettingsTab, isConnectedToRemoteHost, shouldMutateLocalDesktopDaemon, resolveCurrentDeviceRole, resolveDefaultRemoteTab, and form/session helpers.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true) and ../../../types/index.ts.
 */
import { i18n } from '../../../i18n/index.ts';
import {
  REMOTE_LISTEN_PORT_MAX,
  REMOTE_LISTEN_PORT_MIN,
  normalizePublicBaseUrlInput,
  type RemoteAccessSettings,
  type RemoteAuthSessionSummary,
  type RemoteBindHost,
} from '../../../types/index.ts';

const PASSWORD_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789!@#$%^&*_-';
const LOCAL_SERVER_PROFILE_ID = 'local';

export type RemoteDeviceRole =
  | 'local_host'
  | 'remote_client'
  | 'pure_client_disconnected'
  | 'pure_client_connected';

export type RemoteSettingsTab = 'client' | 'server';

export interface DeviceRoleResolutionInput {
  readonly canHostLocal: boolean;
  readonly activeServerId?: string | null;
  readonly daemonBaseUrl: string;
  readonly activeServerName?: string | null;
  readonly isConnectedRemote?: boolean;
}

export interface ResolvedDeviceRoleInfo {
  readonly role: RemoteDeviceRole;
  readonly badgeLabel: 'Host' | 'Client' | 'Pure Client';
  readonly title: string;
  readonly subtitle: string;
  readonly targetLabel: string;
  readonly isRemoteTarget: boolean;
}

export interface LocalDesktopMutationGuardInput {
  readonly isDesktopRuntime: boolean;
  readonly daemonBaseUrl: string;
  readonly activeServerId?: string | null;
}

function isLoopbackHostname(hostname: string): boolean {
  const normalized = hostname.trim().replace(/^\[|\]$/g, '').toLowerCase();
  if (!normalized) return false;
  if (normalized === 'localhost' || normalized.endsWith('.localhost')) return true;
  if (normalized === '::1' || normalized === '0.0.0.0') return true;
  if (normalized === 'tauri.localhost' || normalized.endsWith('.tauri.localhost')) return true;
  return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(normalized);
}

function parseRemoteTargetUrl(rawUrl: string): { isHttp: boolean; host: string; isLoopback: boolean } | null {
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed === 'null') return null;
  try {
    const candidate = trimmed.includes('://') ? trimmed : `http://${trimmed}`;
    const parsed = new URL(candidate);
    const isHttp = parsed.protocol === 'http:' || parsed.protocol === 'https:';
    if (!isHttp || !parsed.hostname) return null;
    return {
      isHttp,
      host: parsed.host || parsed.hostname,
      isLoopback: isLoopbackHostname(parsed.hostname),
    };
  } catch {
    return null;
  }
}

export function isConnectedToRemoteHost(daemonBaseUrl: string, activeServerId?: string | null): boolean {
  const normalizedServerId = activeServerId?.trim() ?? '';
  if (normalizedServerId.length > 0 && normalizedServerId !== LOCAL_SERVER_PROFILE_ID) {
    return true;
  }
  const parsed = parseRemoteTargetUrl(daemonBaseUrl);
  return parsed !== null && !parsed.isLoopback;
}

export function shouldMutateLocalDesktopDaemon(input: LocalDesktopMutationGuardInput): boolean {
  if (!input.isDesktopRuntime) return false;
  return !isConnectedToRemoteHost(input.daemonBaseUrl, input.activeServerId);
}

export function extractRemoteHostDisplay(daemonBaseUrl: string, activeServerName?: string | null): string {
  const named = activeServerName?.trim();
  if (named) return named;
  const parsed = parseRemoteTargetUrl(daemonBaseUrl);
  if (parsed?.host) return parsed.host;
  const trimmed = daemonBaseUrl.trim();
  return trimmed || i18n.t('settings:remote.page.remoteHostFallback');
}

export function resolveCurrentDeviceRole(input: DeviceRoleResolutionInput): ResolvedDeviceRoleInfo {
  const remoteFlag = input.isConnectedRemote ?? isConnectedToRemoteHost(input.daemonBaseUrl, input.activeServerId);
  const host = extractRemoteHostDisplay(input.daemonBaseUrl, input.activeServerName);
  if (!input.canHostLocal) {
    if (remoteFlag) {
      return { role: 'pure_client_connected', badgeLabel: 'Pure Client', title: i18n.t('settings:remote.role.pureConnectedTitle', { host }), subtitle: i18n.t('settings:remote.role.pureConnectedSub'), targetLabel: host, isRemoteTarget: true };
    }
    return { role: 'pure_client_disconnected', badgeLabel: 'Pure Client', title: i18n.t('settings:remote.role.pureDisconnectedTitle'), subtitle: i18n.t('settings:remote.role.pureDisconnectedSub'), targetLabel: i18n.t('settings:remote.role.pureDisconnectedTarget'), isRemoteTarget: false };
  }
  if (remoteFlag) {
    return { role: 'remote_client', badgeLabel: 'Client', title: i18n.t('settings:remote.role.remoteClientTitle', { host }), subtitle: i18n.t('settings:remote.role.remoteClientSub'), targetLabel: host, isRemoteTarget: true };
  }
  return { role: 'local_host', badgeLabel: 'Host', title: i18n.t('settings:remote.role.localHostTitle'), subtitle: i18n.t('settings:remote.role.localHostSub'), targetLabel: i18n.t('settings:remote.role.localHostTarget'), isRemoteTarget: false };
}

export function resolveDefaultRemoteTab(role: RemoteDeviceRole): RemoteSettingsTab {
  return role === 'local_host' ? 'server' : 'client';
}

export interface ValidatedNetworkPatch {
  readonly listenPort: number;
  readonly bindHost: RemoteBindHost;
  readonly allowedDomains: readonly string[];
  readonly publicBaseUrl: string;
}

export interface NetworkPersistDeps {
  readonly isDesktopRuntime?: boolean;
  readonly setLocalDaemonPort?: (port: number) => Promise<{ daemonUrl?: string | null } | null>;
  readonly restartLocalDaemon?: () => Promise<unknown>;
  readonly requestRestartRemoteDaemon?: (baseUrl: string) => Promise<unknown>;
  readonly waitForRecovery?: (baseUrl: string, opts: { previousPid: number | null }) => Promise<{ daemonPid?: number | null } | null>;
  readonly saveSettings?: (patch: { remoteAccess: ValidatedNetworkPatch }) => Promise<unknown>;
  readonly setDaemonBaseUrl?: (baseUrl: string) => Promise<void>;
  readonly bootstrap?: () => Promise<void>;
}

export function validateNetworkForm(
  portInput: string,
  bindHost: RemoteBindHost,
  allowedDomains: readonly string[],
  publicBaseUrl: string,
): { ok: true; patch: ValidatedNetworkPatch } | { ok: false; error: string } {
  const portCheck = validateListenPortInput(portInput);
  if (!portCheck.valid) return { ok: false, error: portCheck.error };
  const trimmedPublic = publicBaseUrl.trim();
  const normalizedPublic = normalizePublicBaseUrlInput(trimmedPublic);
  if (trimmedPublic && !normalizedPublic) {
    return { ok: false, error: i18n.t('settings:remote.model.invalidPublicUrlErr') };
  }
  return { ok: true, patch: { listenPort: portCheck.port, bindHost, allowedDomains, publicBaseUrl: normalizedPublic } };
}

export function validateListenPortInput(raw: string): { valid: true; port: number } | { valid: false; error: string } {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    return { valid: false, error: i18n.t('settings:remote.model.portIntegerErr', { min: REMOTE_LISTEN_PORT_MIN, max: REMOTE_LISTEN_PORT_MAX }) };
  }
  const port = Number(trimmed);
  if (!Number.isInteger(port) || port < REMOTE_LISTEN_PORT_MIN || port > REMOTE_LISTEN_PORT_MAX) {
    return { valid: false, error: i18n.t('settings:remote.model.portRangeErr', { min: REMOTE_LISTEN_PORT_MIN, max: REMOTE_LISTEN_PORT_MAX }) };
  }
  return { valid: true, port };
}

export function resolveEffectiveRemoteUrl(remote: Pick<RemoteAccessSettings, 'publicBaseUrl' | 'listenPort'>): {
  readonly url: string;
  readonly isPublic: boolean;
} {
  const normalizedPublic = normalizePublicBaseUrlInput(remote.publicBaseUrl);
  if (normalizedPublic) return { url: normalizedPublic, isPublic: true };
  return { url: `http://127.0.0.1:${remote.listenPort}`, isPublic: false };
}

export function generateStrongRemotePassword(length = 20): string {
  const safeLen = Math.max(12, Math.min(64, Math.floor(length)));
  const bytes = new Uint8Array(safeLen);
  if (typeof globalThis.crypto?.getRandomValues === 'function') {
    globalThis.crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < safeLen; i += 1) bytes[i] = Math.floor(Math.random() * 256);
  }
  let out = '';
  for (let i = 0; i < safeLen; i += 1) {
    out += PASSWORD_ALPHABET[bytes[i] % PASSWORD_ALPHABET.length];
  }
  return out;
}

export function summarizeDeviceAgent(userAgent: string): string {
  const ua = userAgent.toLowerCase();
  if (ua.includes('iphone')) return 'iPhone';
  if (ua.includes('ipad')) return 'iPad';
  if (ua.includes('android')) return i18n.t('settings:remote.model.uaAndroid');
  if (ua.includes('macintosh') || ua.includes('mac os')) return i18n.t('settings:remote.model.uaMac');
  if (ua.includes('windows')) return i18n.t('settings:remote.model.uaWindows');
  if (ua.includes('linux')) return i18n.t('settings:remote.model.uaLinux');
  return userAgent.slice(0, 48) || i18n.t('settings:remote.model.uaRemoteDevice');
}

export function formatSessionTimestamp(iso: string): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return iso;
  const date = new Date(ms);
  const mm = String(date.getMonth() + 1).padStart(2, '0');
  const dd = String(date.getDate()).padStart(2, '0');
  const hh = String(date.getHours()).padStart(2, '0');
  const min = String(date.getMinutes()).padStart(2, '0');
  return `${mm}-${dd} ${hh}:${min}`;
}

export function formatSessionMetaLine(session: RemoteAuthSessionSummary): string {
  return i18n.t('settings:remote.model.sessionMetaLine', { ip: session.remoteIp, time: formatSessionTimestamp(session.lastSeenAt) });
}
