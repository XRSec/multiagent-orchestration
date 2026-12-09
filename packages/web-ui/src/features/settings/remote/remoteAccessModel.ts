/**
 * Purpose: Pure view-model helpers for the Remote Access settings tab (port validation, URL preview, strong password generator, session labels).
 * Context: Keeps UI components concise and testable without DOM dependencies.
 * Exports/Usage: Export validateListenPortInput, resolveEffectiveRemoteUrl, generateStrongRemotePassword, summarizeDeviceAgent, and formatExpiryCountdown.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true) and ../../../types/index.ts.
 */
import {
  REMOTE_LISTEN_PORT_MAX,
  REMOTE_LISTEN_PORT_MIN,
  normalizePublicBaseUrlInput,
  type RemoteAccessSettings,
  type RemoteAuthSessionSummary,
} from '../../../types/index.ts';

const PASSWORD_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789!@#$%^&*_-';

export function validateListenPortInput(raw: string): { valid: true; port: number } | { valid: false; error: string } {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    return { valid: false, error: `端口必须为 ${REMOTE_LISTEN_PORT_MIN}–${REMOTE_LISTEN_PORT_MAX} 的整数。` };
  }
  const port = Number(trimmed);
  if (!Number.isInteger(port) || port < REMOTE_LISTEN_PORT_MIN || port > REMOTE_LISTEN_PORT_MAX) {
    return { valid: false, error: `端口范围必须为 ${REMOTE_LISTEN_PORT_MIN}–${REMOTE_LISTEN_PORT_MAX}。` };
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
  if (ua.includes('android')) return 'Android 设备';
  if (ua.includes('macintosh') || ua.includes('mac os')) return 'macOS 浏览器';
  if (ua.includes('windows')) return 'Windows 浏览器';
  if (ua.includes('linux')) return 'Linux 浏览器';
  return userAgent.slice(0, 48) || '远程设备';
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
  return `${session.remoteIp} · 最近活跃 ${formatSessionTimestamp(session.lastSeenAt)}`;
}
