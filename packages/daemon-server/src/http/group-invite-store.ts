/**
 * Purpose: Persisted scoped single-group invite token store with SHA-256 token hashing and timing-safe verification.
 * Context: Attached lazily to RemoteAuthSessionStore (authStore.invites) so guest invites share stateDir and clock without wiring changes.
 * Exports/Usage: Export GroupInviteStore, GroupInviteStoreOptions, GroupInviteRedeemFailureReason, and GroupInviteRedeemResult.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true), node:crypto, node:fs, node:path, ../contracts-remote-access.ts.
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  CreateGroupInviteInputSchema,
  GroupInviteRoleSchema,
  type CreateGroupInviteInput,
  type GroupInviteRole,
  type GroupInviteSummary,
} from '../contracts-remote-access.ts';

export interface PersistedGroupInviteRecord {
  readonly id: string;
  readonly tokenHash: string;
  readonly conversationId: string;
  readonly role: GroupInviteRole;
  readonly label?: string;
  readonly maxUses: number;
  usedCount: number;
  readonly createdAt: string;
  readonly expiresAt: string;
  revokedAt?: string | null;
  lastUsedAt?: string | null;
}

export interface GroupInviteStoreOptions {
  readonly stateDir?: string;
  readonly now?: () => number;
}

export type GroupInviteRedeemFailureReason =
  | 'INVITE_NOT_FOUND'
  | 'INVITE_REVOKED'
  | 'INVITE_EXPIRED'
  | 'INVITE_EXHAUSTED';

export type GroupInviteRedeemResult =
  | { readonly ok: true; readonly invite: GroupInviteSummary }
  | { readonly ok: false; readonly reason: GroupInviteRedeemFailureReason };

interface PersistedGroupInvitesFile {
  readonly version: 1;
  readonly invites: PersistedGroupInviteRecord[];
}

function sha256Digest(token: string): Buffer {
  return createHash('sha256').update(token, 'utf8').digest();
}

function sha256Hex(token: string): string {
  return sha256Digest(token).toString('hex');
}

function toInviteSummary(record: PersistedGroupInviteRecord): GroupInviteSummary {
  return {
    id: record.id,
    conversationId: record.conversationId,
    role: record.role,
    ...(record.label ? { label: record.label } : {}),
    maxUses: record.maxUses,
    usedCount: record.usedCount,
    createdAt: record.createdAt,
    expiresAt: record.expiresAt,
    revokedAt: record.revokedAt ?? null,
    lastUsedAt: record.lastUsedAt ?? null,
  };
}

function isPositiveFiniteInt(val: unknown): val is number {
  return typeof val === 'number' && Number.isInteger(val) && val >= 0;
}

function isValidPersistedInvite(raw: unknown): raw is PersistedGroupInviteRecord {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  const r = raw as Record<string, unknown>;
  const hasStrings =
    typeof r.id === 'string' && r.id.length > 0 &&
    typeof r.tokenHash === 'string' && /^[a-f0-9]{64}$/i.test(r.tokenHash) &&
    typeof r.conversationId === 'string' && r.conversationId.length > 0 &&
    typeof r.createdAt === 'string' && typeof r.expiresAt === 'string';
  if (!hasStrings) return false;
  if (!GroupInviteRoleSchema.safeParse(r.role).success) return false;
  return isPositiveFiniteInt(r.maxUses) && r.maxUses >= 1 && isPositiveFiniteInt(r.usedCount);
}

export class GroupInviteStore {
  readonly #filePath: string | null;
  readonly #now: () => number;
  readonly #invitesById = new Map<string, PersistedGroupInviteRecord>();

  constructor(options?: GroupInviteStoreOptions) {
    this.#filePath = options?.stateDir ? path.join(path.resolve(options.stateDir), 'group-invites.json') : null;
    this.#now = options?.now ?? (() => Date.now());
    this.loadFromDisk();
  }

  get filePath(): string | null {
    return this.#filePath;
  }

  createInvite(rawInput: CreateGroupInviteInput): { readonly invite: GroupInviteSummary; readonly token: string } {
    const input = CreateGroupInviteInputSchema.parse(rawInput);
    const token = randomBytes(24).toString('base64url');
    const nowMs = this.#now();
    const label = input.label && input.label.length > 0 ? input.label : undefined;
    const record: PersistedGroupInviteRecord = {
      id: `inv_${randomBytes(8).toString('hex')}`,
      tokenHash: sha256Hex(token),
      conversationId: input.conversationId,
      role: input.role,
      ...(label ? { label } : {}),
      maxUses: input.maxUses,
      usedCount: 0,
      createdAt: new Date(nowMs).toISOString(),
      expiresAt: new Date(nowMs + input.ttlMinutes * 60_000).toISOString(),
      revokedAt: null,
      lastUsedAt: null,
    };
    this.#invitesById.set(record.id, record);
    this.persistToDisk();
    return { invite: toInviteSummary(record), token };
  }

  listInvites(conversationId?: string): GroupInviteSummary[] {
    const nowMs = this.#now();
    const filterId = conversationId?.trim() || undefined;
    const active: GroupInviteSummary[] = [];
    for (const record of this.#invitesById.values()) {
      if (record.revokedAt) continue;
      if (Date.parse(record.expiresAt) <= nowMs) continue;
      if (filterId && record.conversationId !== filterId) continue;
      active.push(toInviteSummary(record));
    }
    return active.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  revokeInvite(id: string): boolean {
    const record = this.#invitesById.get(id);
    if (!record || record.revokedAt) return false;
    record.revokedAt = new Date(this.#now()).toISOString();
    this.persistToDisk();
    return true;
  }

  redeemInvite(rawToken: string): GroupInviteRedeemResult {
    const token = rawToken.trim();
    if (token.length < 8) return { ok: false, reason: 'INVITE_NOT_FOUND' };
    const matched = this.findByTokenTimingSafe(token);
    if (!matched) return { ok: false, reason: 'INVITE_NOT_FOUND' };
    if (matched.revokedAt) return { ok: false, reason: 'INVITE_REVOKED' };
    const nowMs = this.#now();
    if (Date.parse(matched.expiresAt) <= nowMs) return { ok: false, reason: 'INVITE_EXPIRED' };
    if (matched.usedCount >= matched.maxUses) return { ok: false, reason: 'INVITE_EXHAUSTED' };
    matched.usedCount += 1;
    matched.lastUsedAt = new Date(nowMs).toISOString();
    this.persistToDisk();
    return { ok: true, invite: toInviteSummary(matched) };
  }

  private findByTokenTimingSafe(token: string): PersistedGroupInviteRecord | null {
    const candidate = sha256Digest(token);
    let matched: PersistedGroupInviteRecord | null = null;
    for (const record of this.#invitesById.values()) {
      const stored = Buffer.from(record.tokenHash, 'hex');
      if (stored.length === candidate.length && timingSafeEqual(stored, candidate)) {
        matched = record;
      }
    }
    return matched;
  }

  private loadFromDisk(): void {
    if (!this.#filePath || !fs.existsSync(this.#filePath)) return;
    try {
      const parsed = JSON.parse(fs.readFileSync(this.#filePath, 'utf8')) as Partial<PersistedGroupInvitesFile>;
      if (!Array.isArray(parsed.invites)) return;
      for (const item of parsed.invites) {
        if (!isValidPersistedInvite(item)) continue;
        this.#invitesById.set(item.id, { ...item });
      }
    } catch {
      // Ignore corrupt invite store file and start fresh.
    }
  }

  private persistToDisk(): void {
    if (!this.#filePath) return;
    try {
      fs.mkdirSync(path.dirname(this.#filePath), { recursive: true });
      const payload: PersistedGroupInvitesFile = { version: 1, invites: [...this.#invitesById.values()] };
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
