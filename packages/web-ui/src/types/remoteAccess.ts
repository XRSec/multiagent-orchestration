/**
 * Purpose: Frozen Web UI contracts and pure normalizers for Remote Access settings and /api/auth/* responses.
 * Context: Mirrors @multiagent/daemon-server contracts-remote-access.ts with safe defaults for legacy settings snapshots.
 * Exports/Usage: Re-exported via src/types/settings.ts and src/types/index.ts.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true).
 */

export const REMOTE_LISTEN_PORT_MIN = 1024;
export const REMOTE_LISTEN_PORT_MAX = 65_535;
export const DEFAULT_REMOTE_LISTEN_PORT = 4310;

export const REMOTE_BIND_HOSTS = ['127.0.0.1', '0.0.0.0'] as const;
export type RemoteBindHost = (typeof REMOTE_BIND_HOSTS)[number];

export const REMOTE_CONNECTION_MODES = ['local', 'remote'] as const;
export type RemoteConnectionMode = (typeof REMOTE_CONNECTION_MODES)[number];

export interface RemoteServerProfileShell {
  readonly id: string;
  readonly name: string;
  readonly url: string;
  readonly updatedAt: string;
}

export interface RemoteAccessSettings {
  readonly listenPort: number;
  readonly bindHost: RemoteBindHost;
  readonly allowedDomains: readonly string[];
  readonly publicBaseUrl: string;
  readonly password: string;
  readonly connectionMode: RemoteConnectionMode;
  readonly remoteServers: readonly RemoteServerProfileShell[];
}

export type UpdateRemoteAccessSettingsInput = Partial<RemoteAccessSettings>;

export const DEFAULT_REMOTE_ACCESS_SETTINGS: RemoteAccessSettings = {
  listenPort: DEFAULT_REMOTE_LISTEN_PORT,
  bindHost: '127.0.0.1',
  allowedDomains: [],
  publicBaseUrl: '',
  password: '',
  connectionMode: 'local',
  remoteServers: [],
};

export interface RemoteAuthFutureShells {
  readonly remoteServerClient: 'planned';
  readonly groupGuestInvite: 'planned';
}

export interface RemoteAuthStatusResponse {
  readonly authenticated: boolean;
  readonly isLocal: boolean;
  readonly passwordConfigured: boolean;
  readonly remoteEnabled: boolean;
  readonly publicBaseUrl: string;
  readonly listenPort: number;
  readonly bindHost: RemoteBindHost;
  readonly allowedDomains: readonly string[];
  readonly futureShells: RemoteAuthFutureShells;
}

export const GROUP_INVITE_ROLES = ['read_only', 'collaborator'] as const;
export type GroupInviteRole = (typeof GROUP_INVITE_ROLES)[number];

export interface RemoteSessionScope {
  readonly conversationId: string;
  readonly role: GroupInviteRole;
  readonly inviteId?: string;
}

export interface RemoteAuthSessionSummary {
  readonly id: string;
  readonly userAgent: string;
  readonly remoteIp: string;
  readonly createdAt: string;
  readonly lastSeenAt: string;
  readonly expiresAt: string;
  readonly current?: boolean;
  readonly scope?: RemoteSessionScope;
}

export interface RemotePairCodeResponse {
  readonly code: string;
  readonly expiresAt: string;
  readonly pairPath: string;
  readonly pairUrl: string | null;
}

export interface RemoteAuthLoginResponse {
  readonly authenticated: boolean;
  readonly session?: RemoteAuthSessionSummary;
}

export interface GroupInviteSummary {
  readonly id: string;
  readonly conversationId: string;
  readonly role: GroupInviteRole;
  readonly label?: string;
  readonly maxUses: number;
  readonly usedCount: number;
  readonly createdAt: string;
  readonly expiresAt: string;
  readonly revokedAt?: string | null;
  readonly lastUsedAt?: string | null;
}

export interface GroupInviteIssueResponse {
  readonly invite: GroupInviteSummary;
  readonly token: string;
  readonly invitePath: string;
  readonly inviteUrl: string | null;
}

export interface CreateGroupInviteInput {
  readonly conversationId: string;
  readonly role?: GroupInviteRole;
  readonly ttlMinutes?: number;
  readonly maxUses?: number;
  readonly label?: string;
}

export interface RevokeOtherSessionsResponse {
  readonly revokedCount: number;
  readonly keptSessionId: string | null;
}

const DOMAIN_LABEL_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

function isValidDomainSuffix(hostname: string): boolean {
  if (hostname.length === 0 || hostname.length > 253) return false;
  return hostname.split('.').every((label) => DOMAIN_LABEL_PATTERN.test(label));
}

function stripDomainDecorators(raw: string): string | null {
  let value = raw.trim().toLowerCase();
  if (!value) return null;
  if (value.includes('://')) {
    try {
      return new URL(value).hostname.toLowerCase().replace(/\.+$/, '') || null;
    } catch {
      return null;
    }
  }
  const slashIdx = value.indexOf('/');
  if (slashIdx >= 0) value = value.slice(0, slashIdx);
  const colonIdx = value.indexOf(':');
  if (colonIdx >= 0 && !value.startsWith('[')) value = value.slice(0, colonIdx);
  return value.replace(/\.+$/, '') || null;
}

export function normalizeAllowedDomainInput(raw: string): string | null {
  const value = stripDomainDecorators(raw);
  if (!value) return null;
  if (value.startsWith('*.')) {
    const suffix = value.slice(2);
    return suffix.includes('.') && isValidDomainSuffix(suffix) ? `*.${suffix}` : null;
  }
  return isValidDomainSuffix(value) ? value : null;
}

export function normalizeAllowedDomainsList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const normalized = normalizeAllowedDomainInput(item);
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    out.push(normalized);
  }
  return out;
}

export function normalizePublicBaseUrlInput(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    if (parsed.username || parsed.password) return '';
    const pathname = parsed.pathname.replace(/\/+$/, '');
    return `${parsed.origin}${pathname}`;
  } catch {
    return '';
  }
}

function normalizeListenPort(raw: unknown, fallback: number): number {
  if (typeof raw !== 'number' || !Number.isInteger(raw)) return fallback;
  if (raw < REMOTE_LISTEN_PORT_MIN || raw > REMOTE_LISTEN_PORT_MAX) return fallback;
  return raw;
}

function readStringField(rec: Record<string, unknown>, key: string, trim = true): string {
  const value = rec[key];
  if (typeof value !== 'string') return '';
  return trim ? value.trim() : value;
}

function parseRemoteServerProfile(item: unknown): RemoteServerProfileShell | null {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
  const rec = item as Record<string, unknown>;
  const id = readStringField(rec, 'id');
  const name = readStringField(rec, 'name');
  const url = readStringField(rec, 'url');
  const updatedAt = readStringField(rec, 'updatedAt', false);
  return id && name && url && updatedAt ? { id, name, url, updatedAt } : null;
}

function normalizeRemoteServers(raw: unknown): RemoteServerProfileShell[] {
  if (!Array.isArray(raw)) return [];
  const out: RemoteServerProfileShell[] = [];
  for (const item of raw) {
    const parsed = parseRemoteServerProfile(item);
    if (parsed) out.push(parsed);
  }
  return out;
}

function resolveBindHost(next: unknown, fallback: RemoteBindHost): RemoteBindHost {
  return next === '0.0.0.0' || next === '127.0.0.1' ? next : fallback;
}

function resolveConnectionMode(next: unknown, fallback: RemoteConnectionMode): RemoteConnectionMode {
  return next === 'remote' || next === 'local' ? next : fallback;
}

export function normalizeRemoteAccessSettings(raw: unknown): RemoteAccessSettings {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ...DEFAULT_REMOTE_ACCESS_SETTINGS, allowedDomains: [], remoteServers: [] };
  }
  const obj = raw as Record<string, unknown>;
  return {
    listenPort: normalizeListenPort(obj.listenPort, DEFAULT_REMOTE_LISTEN_PORT),
    bindHost: resolveBindHost(obj.bindHost, '127.0.0.1'),
    allowedDomains: normalizeAllowedDomainsList(obj.allowedDomains),
    publicBaseUrl: normalizePublicBaseUrlInput(obj.publicBaseUrl),
    password: typeof obj.password === 'string' ? obj.password : '',
    connectionMode: resolveConnectionMode(obj.connectionMode, 'local'),
    remoteServers: normalizeRemoteServers(obj.remoteServers),
  };
}

export function mergeRemoteAccessSettings(
  current: RemoteAccessSettings | undefined,
  patch?: UpdateRemoteAccessSettingsInput,
): RemoteAccessSettings {
  const base = normalizeRemoteAccessSettings(current);
  if (!patch || typeof patch !== 'object') return base;
  return {
    listenPort: patch.listenPort !== undefined ? normalizeListenPort(patch.listenPort, base.listenPort) : base.listenPort,
    bindHost: resolveBindHost(patch.bindHost, base.bindHost),
    allowedDomains:
      patch.allowedDomains !== undefined ? normalizeAllowedDomainsList(patch.allowedDomains) : [...base.allowedDomains],
    publicBaseUrl:
      patch.publicBaseUrl !== undefined ? normalizePublicBaseUrlInput(patch.publicBaseUrl) : base.publicBaseUrl,
    password: typeof patch.password === 'string' ? patch.password : base.password,
    connectionMode: resolveConnectionMode(patch.connectionMode, base.connectionMode),
    remoteServers:
      patch.remoteServers !== undefined ? normalizeRemoteServers(patch.remoteServers) : [...base.remoteServers],
  };
}
