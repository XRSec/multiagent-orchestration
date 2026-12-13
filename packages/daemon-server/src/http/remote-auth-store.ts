/**
 * Purpose: Lightweight persisted remote session store, single-use mobile pair codes, and per-IP rate limiter.
 * Context: Powers password-only remote authentication (30-day HttpOnly sessions, 5-minute pair links) with zero new npm deps.
 * Exports/Usage: Export SESSION_COOKIE_NAME, SESSION_MAX_AGE_SEC, RemoteAuthSessionStore, and RemoteAuthSessionRecord.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true), node:crypto, node:fs, node:path.
 */
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { RemoteAuthSessionSummary } from '../contracts.ts';
import { RemoteSessionScopeSchema, type RemoteSessionScope } from '../contracts-remote-access.ts';
import { TERMINAL_WS_TICKET_TTL_MS } from '../contracts-terminal.ts';
import { GroupInviteStore } from './group-invite-store.ts';

export const SESSION_COOKIE_NAME = 'mbot_session';
export const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const SESSION_MAX_AGE_SEC = 30 * 24 * 60 * 60;
export const PAIR_CODE_TTL_MS = 5 * 60 * 1000;
export const SSE_TICKET_TTL_MS = 30_000;
export const RATE_LIMIT_MAX_FAILURES = 10;
export const RATE_LIMIT_WINDOW_MS = 5 * 60 * 1000;

export interface RemoteAuthSessionRecord {
  readonly id: string;
  readonly token: string;
  readonly userAgent: string;
  readonly remoteIp: string;
  readonly createdAt: string;
  lastSeenAt: string;
  readonly expiresAt: string;
  readonly scope?: RemoteSessionScope;
}

export interface RemotePairCodeRecord {
  readonly code: string;
  readonly createdAt: string;
  readonly expiresAt: string;
}

export interface RemoteSseTicketRecord {
  readonly ticket: string;
  readonly createdAt: string;
  readonly expiresAt: string;
}

export interface RemoteWsTicketRecord {
  readonly ticket: string;
  readonly createdAt: string;
  readonly expiresAt: string;
}

export interface RemoteAuthSessionStoreOptions {
  readonly stateDir?: string;
  readonly now?: () => number;
}

interface PersistedSessionsFile {
  readonly version: 1;
  readonly sessions: RemoteAuthSessionRecord[];
}

const SESSION_REQUIRED_NONEMPTY_KEYS = ['id', 'token'] as const;
const SESSION_REQUIRED_STRING_KEYS = ['userAgent', 'remoteIp', 'createdAt', 'lastSeenAt', 'expiresAt'] as const;

function isValidSessionRecord(raw: unknown): raw is RemoteAuthSessionRecord {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  const r = raw as Record<string, unknown>;
  const hasIds = SESSION_REQUIRED_NONEMPTY_KEYS.every((k) => typeof r[k] === 'string' && r[k].length > 0);
  const hasMeta = SESSION_REQUIRED_STRING_KEYS.every((k) => typeof r[k] === 'string');
  const hasScope = r.scope === undefined || RemoteSessionScopeSchema.safeParse(r.scope).success;
  return hasIds && hasMeta && hasScope;
}

export function toSessionSummary(record: RemoteAuthSessionRecord, currentSessionId?: string | null): RemoteAuthSessionSummary {
  return {
    id: record.id,
    userAgent: record.userAgent,
    remoteIp: record.remoteIp,
    createdAt: record.createdAt,
    lastSeenAt: record.lastSeenAt,
    expiresAt: record.expiresAt,
    ...(currentSessionId ? { current: record.id === currentSessionId } : {}),
    ...(record.scope ? { scope: record.scope } : {}),
  };
}

export class RemoteAuthSessionStore {
  readonly #stateDir: string | undefined;
  readonly #filePath: string | null;
  readonly #now: () => number;
  readonly #sessionsById = new Map<string, RemoteAuthSessionRecord>();
  readonly #sessionIdByToken = new Map<string, string>();
  readonly #pairCodes = new Map<string, RemotePairCodeRecord>();
  readonly #sseTickets = new Map<string, RemoteSseTicketRecord>();
  readonly #wsTickets = new Map<string, RemoteWsTicketRecord>();
  readonly #failuresByIp = new Map<string, number[]>();
  #invites: GroupInviteStore | null = null;

  constructor(options?: RemoteAuthSessionStoreOptions) {
    this.#stateDir = options?.stateDir;
    this.#filePath = options?.stateDir ? path.join(path.resolve(options.stateDir), 'remote-sessions.json') : null;
    this.#now = options?.now ?? (() => Date.now());
    this.loadFromDisk();
  }

  get filePath(): string | null {
    return this.#filePath;
  }

  get invites(): GroupInviteStore {
    if (!this.#invites) {
      this.#invites = new GroupInviteStore({ stateDir: this.#stateDir, now: this.#now });
    }
    return this.#invites;
  }

  createSession(meta: { userAgent: string; remoteIp: string; scope?: RemoteSessionScope }): RemoteAuthSessionRecord {
    this.pruneExpiredSessions(false);
    const nowMs = this.#now();
    const nowIso = new Date(nowMs).toISOString();
    const expiresAt = new Date(nowMs + SESSION_TTL_MS).toISOString();
    const record: RemoteAuthSessionRecord = {
      id: `sess_${randomBytes(8).toString('hex')}`,
      token: randomBytes(32).toString('base64url'),
      userAgent: meta.userAgent.slice(0, 240) || 'Unknown device',
      remoteIp: meta.remoteIp.slice(0, 80) || 'unknown',
      createdAt: nowIso,
      lastSeenAt: nowIso,
      expiresAt,
      ...(meta.scope ? { scope: meta.scope } : {}),
    };
    this.#sessionsById.set(record.id, record);
    this.#sessionIdByToken.set(record.token, record.id);
    this.persistToDisk();
    return record;
  }

  validateSessionToken(token: string | undefined): RemoteAuthSessionRecord | null {
    if (!token) return null;
    const sessionId = this.#sessionIdByToken.get(token);
    if (!sessionId) return null;
    const record = this.#sessionsById.get(sessionId);
    if (!record) return null;
    const nowMs = this.#now();
    if (Date.parse(record.expiresAt) <= nowMs) {
      this.deleteSessionRecord(record);
      this.persistToDisk();
      return null;
    }
    record.lastSeenAt = new Date(nowMs).toISOString();
    return record;
  }

  revokeSessionById(id: string): boolean {
    const record = this.#sessionsById.get(id);
    if (!record) return false;
    this.deleteSessionRecord(record);
    this.persistToDisk();
    return true;
  }

  revokeSessionByToken(token: string | undefined): boolean {
    if (!token) return false;
    const sessionId = this.#sessionIdByToken.get(token);
    return sessionId ? this.revokeSessionById(sessionId) : false;
  }

  revokeOtherSessions(keepSessionId?: string | null): number {
    let revokedCount = 0;
    for (const record of [...this.#sessionsById.values()]) {
      if (keepSessionId && record.id === keepSessionId) continue;
      this.deleteSessionRecord(record);
      revokedCount += 1;
    }
    if (revokedCount > 0) this.persistToDisk();
    return revokedCount;
  }

  listSessions(currentSessionId?: string | null): RemoteAuthSessionSummary[] {
    this.pruneExpiredSessions(true);
    return [...this.#sessionsById.values()]
      .sort((a, b) => b.lastSeenAt.localeCompare(a.lastSeenAt))
      .map((record) => toSessionSummary(record, currentSessionId));
  }

  createPairCode(): RemotePairCodeRecord {
    this.pruneExpiredPairCodes();
    const nowMs = this.#now();
    const record: RemotePairCodeRecord = {
      code: randomBytes(18).toString('base64url'),
      createdAt: new Date(nowMs).toISOString(),
      expiresAt: new Date(nowMs + PAIR_CODE_TTL_MS).toISOString(),
    };
    this.#pairCodes.set(record.code, record);
    return record;
  }

  consumePairCode(code: string): boolean {
    this.pruneExpiredPairCodes();
    const trimmed = code.trim();
    if (!trimmed) return false;
    const record = this.#pairCodes.get(trimmed);
    if (!record) return false;
    this.#pairCodes.delete(trimmed);
    return Date.parse(record.expiresAt) > this.#now();
  }

  createSseTicket(): RemoteSseTicketRecord {
    this.pruneExpiredSseTickets();
    const nowMs = this.#now();
    const record: RemoteSseTicketRecord = {
      ticket: randomBytes(24).toString('base64url'),
      createdAt: new Date(nowMs).toISOString(),
      expiresAt: new Date(nowMs + SSE_TICKET_TTL_MS).toISOString(),
    };
    this.#sseTickets.set(record.ticket, record);
    return record;
  }

  consumeSseTicket(ticket: string | undefined): boolean {
    this.pruneExpiredSseTickets();
    const trimmed = ticket?.trim() ?? '';
    if (!trimmed) return false;
    const record = this.#sseTickets.get(trimmed);
    if (!record) return false;
    this.#sseTickets.delete(trimmed);
    return Date.parse(record.expiresAt) > this.#now();
  }

  createWsTicket(): RemoteWsTicketRecord {
    this.pruneExpiredTickets(this.#wsTickets);
    const nowMs = this.#now();
    const record: RemoteWsTicketRecord = {
      ticket: randomBytes(24).toString('base64url'),
      createdAt: new Date(nowMs).toISOString(),
      expiresAt: new Date(nowMs + TERMINAL_WS_TICKET_TTL_MS).toISOString(),
    };
    this.#wsTickets.set(record.ticket, record);
    return record;
  }

  consumeWsTicket(ticket: string | undefined): boolean {
    this.pruneExpiredTickets(this.#wsTickets);
    const trimmed = ticket?.trim() ?? '';
    if (!trimmed) return false;
    const record = this.#wsTickets.get(trimmed);
    if (!record) return false;
    this.#wsTickets.delete(trimmed);
    return Date.parse(record.expiresAt) > this.#now();
  }

  checkRateLimit(ip: string): { allowed: boolean; retryAfterSec: number } {
    const key = ip || 'unknown';
    const nowMs = this.#now();
    const recent = (this.#failuresByIp.get(key) ?? []).filter((ts) => nowMs - ts < RATE_LIMIT_WINDOW_MS);
    if (recent.length === 0) {
      this.#failuresByIp.delete(key);
      return { allowed: true, retryAfterSec: 0 };
    }
    this.#failuresByIp.set(key, recent);
    if (recent.length < RATE_LIMIT_MAX_FAILURES) return { allowed: true, retryAfterSec: 0 };
    const oldest = recent[0];
    const retryAfterSec = Math.max(1, Math.ceil((RATE_LIMIT_WINDOW_MS - (nowMs - oldest)) / 1000));
    return { allowed: false, retryAfterSec };
  }

  recordLoginFailure(ip: string): void {
    const key = ip || 'unknown';
    const nowMs = this.#now();
    const recent = (this.#failuresByIp.get(key) ?? []).filter((ts) => nowMs - ts < RATE_LIMIT_WINDOW_MS);
    recent.push(nowMs);
    this.#failuresByIp.set(key, recent);
  }

  clearLoginFailures(ip: string): void {
    this.#failuresByIp.delete(ip || 'unknown');
  }

  private deleteSessionRecord(record: RemoteAuthSessionRecord): void {
    this.#sessionsById.delete(record.id);
    this.#sessionIdByToken.delete(record.token);
  }

  private pruneExpiredSessions(persistIfChanged: boolean): void {
    const nowMs = this.#now();
    let changed = false;
    for (const record of this.#sessionsById.values()) {
      if (Date.parse(record.expiresAt) <= nowMs) {
        this.deleteSessionRecord(record);
        changed = true;
      }
    }
    if (changed && persistIfChanged) this.persistToDisk();
  }

  private pruneExpiredPairCodes(): void {
    const nowMs = this.#now();
    for (const [code, record] of this.#pairCodes.entries()) {
      if (Date.parse(record.expiresAt) <= nowMs) this.#pairCodes.delete(code);
    }
  }

  private pruneExpiredSseTickets(): void {
    this.pruneExpiredTickets(this.#sseTickets);
  }

  private pruneExpiredTickets(map: Map<string, { readonly expiresAt: string }>): void {
    const nowMs = this.#now();
    for (const [ticket, record] of map.entries()) {
      if (Date.parse(record.expiresAt) <= nowMs) map.delete(ticket);
    }
  }

  private loadFromDisk(): void {
    if (!this.#filePath || !fs.existsSync(this.#filePath)) return;
    try {
      const parsed = JSON.parse(fs.readFileSync(this.#filePath, 'utf8')) as Partial<PersistedSessionsFile>;
      if (!Array.isArray(parsed.sessions)) return;
      const nowMs = this.#now();
      for (const item of parsed.sessions) {
        if (!isValidSessionRecord(item) || Date.parse(item.expiresAt) <= nowMs) continue;
        this.#sessionsById.set(item.id, { ...item });
        this.#sessionIdByToken.set(item.token, item.id);
      }
    } catch {
      // Ignore corrupt session store file and start fresh.
    }
  }

  private persistToDisk(): void {
    if (!this.#filePath) return;
    try {
      fs.mkdirSync(path.dirname(this.#filePath), { recursive: true });
      const payload: PersistedSessionsFile = { version: 1, sessions: [...this.#sessionsById.values()] };
      const tmpPath = `${this.#filePath}.tmp.${process.pid}.${Date.now()}`;
      fs.writeFileSync(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
      try {
        fs.chmodSync(tmpPath, 0o600);
      } catch {
        // Best-effort chmod on non-POSIX filesystems.
      }
      fs.renameSync(tmpPath, this.#filePath);
    } catch {
      // Avoid crashing request flow on transient persistence failures.
    }
  }
}
