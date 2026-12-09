/**
 * Purpose: Frozen Remote Access settings and password-only auth wire contracts for @multiagent/daemon-server.
 * Context: Re-exported by ./contracts-settings.ts and ./contracts.ts for settings persistence, HTTP guards, and /api/auth/* routes.
 * Exports/Usage: Import RemoteAccessSettings, DEFAULT_REMOTE_ACCESS_SETTINGS, and normalization helpers from './contracts-remote-access.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true) and zod.
 */
import { z } from 'zod';

export const REMOTE_LISTEN_PORT_MIN = 1024;
export const REMOTE_LISTEN_PORT_MAX = 65_535;
export const DEFAULT_REMOTE_LISTEN_PORT = 4310;

export const REMOTE_BIND_HOSTS = ['127.0.0.1', '0.0.0.0'] as const;
export type RemoteBindHost = (typeof REMOTE_BIND_HOSTS)[number];
export const RemoteBindHostSchema = z.enum(REMOTE_BIND_HOSTS);

export const REMOTE_CONNECTION_MODES = ['local', 'remote'] as const;
export type RemoteConnectionMode = (typeof REMOTE_CONNECTION_MODES)[number];
export const RemoteConnectionModeSchema = z.enum(REMOTE_CONNECTION_MODES);

export interface RemoteServerProfileShell {
  readonly id: string;
  readonly name: string;
  readonly url: string;
  readonly updatedAt: string;
}

export const RemoteServerProfileShellSchema = z.object({
  id: z.string().trim().min(1),
  name: z.string().trim().min(1),
  url: z.string().trim().min(1),
  updatedAt: z.string().min(1),
});

export interface RemoteAccessSettings {
  readonly listenPort: number;
  readonly bindHost: RemoteBindHost;
  readonly allowedDomains: readonly string[];
  readonly publicBaseUrl: string;
  readonly password: string;
  readonly connectionMode: RemoteConnectionMode;
  readonly remoteServers: readonly RemoteServerProfileShell[];
}

export const DEFAULT_REMOTE_ACCESS_SETTINGS: RemoteAccessSettings = {
  listenPort: DEFAULT_REMOTE_LISTEN_PORT,
  bindHost: '127.0.0.1',
  allowedDomains: [],
  publicBaseUrl: '',
  password: '',
  connectionMode: 'local',
  remoteServers: [],
};

const DOMAIN_LABEL_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

function isValidDomainSuffix(hostname: string): boolean {
  if (hostname.length === 0 || hostname.length > 253) return false;
  const labels = hostname.split('.');
  return labels.every((label) => DOMAIN_LABEL_PATTERN.test(label));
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

export function normalizeAllowedDomainEntry(raw: string): string | null {
  const value = stripDomainDecorators(raw);
  if (!value) return null;
  if (value.startsWith('*.')) {
    const suffix = value.slice(2);
    return suffix.includes('.') && isValidDomainSuffix(suffix) ? `*.${suffix}` : null;
  }
  return isValidDomainSuffix(value) ? value : null;
}

export function normalizeAllowedDomains(entries: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const entry of entries) {
    const normalized = normalizeAllowedDomainEntry(entry);
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    out.push(normalized);
  }
  return out;
}

export function normalizePublicBaseUrl(raw: string): string {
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

export function isValidPublicBaseUrlOrEmpty(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return true;
  return normalizePublicBaseUrl(trimmed).length > 0;
}

export const RemoteAccessSettingsSchema = z.object({
  listenPort: z.number().int().min(REMOTE_LISTEN_PORT_MIN).max(REMOTE_LISTEN_PORT_MAX),
  bindHost: RemoteBindHostSchema,
  allowedDomains: z.array(z.string()),
  publicBaseUrl: z.string().refine(isValidPublicBaseUrlOrEmpty, {
    message: 'publicBaseUrl must be empty or a valid http/https URL.',
  }),
  password: z.string().max(256),
  connectionMode: RemoteConnectionModeSchema,
  remoteServers: z.array(RemoteServerProfileShellSchema),
});

export type UpdateRemoteAccessSettingsInput = Partial<RemoteAccessSettings>;

export const UpdateRemoteAccessSettingsInputSchema = RemoteAccessSettingsSchema.partial();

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

export interface RemoteAuthSessionSummary {
  readonly id: string;
  readonly userAgent: string;
  readonly remoteIp: string;
  readonly createdAt: string;
  readonly lastSeenAt: string;
  readonly expiresAt: string;
  readonly current?: boolean;
}

export interface RemotePairCodeResponse {
  readonly code: string;
  readonly expiresAt: string;
  readonly pairPath: string;
  readonly pairUrl: string | null;
}

export const RemoteAuthLoginInputSchema = z.object({
  password: z.string().min(1),
});

export const RemoteAuthRedeemInputSchema = z.object({
  code: z.string().trim().min(1),
});
