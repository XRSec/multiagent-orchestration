/**
 * Purpose: Self-bootstrapping SQLite persistence store for federated group rooms, peers, mounted agents, and invites.
 * Context: Uses node:sqlite DatabaseSync (shared facade DB or fallback stateDir/memory) without modifying db/schema.ts.
 * Exports/Usage: Export FederationStore and federation SQLite record types.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true), node:sqlite, node:crypto, node:fs, node:path.
 */
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync, type SQLOutputValue } from 'node:sqlite';
import type {
  CrossNodePolicy,
  FederationMountedAgentSummary,
  FederationPeerSummary,
  FederationRole,
  MountedPartnerDescriptor,
} from './federation-protocol.ts';

export const DEFAULT_INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const DEFAULT_INVITE_MAX_USES = 5;

export interface FederationStoreOptions {
  readonly db?: DatabaseSync;
  readonly stateDir?: string;
  readonly dbPath?: string;
  readonly now?: () => number;
}

export interface FederatedRoomRecord {
  readonly roomId: string;
  readonly conversationId: string;
  readonly role: FederationRole;
  readonly hostNodeId: string;
  readonly hostBaseUrl: string | null;
  readonly hostPublicKeyPem: string;
  readonly hostDisplayName: string;
  readonly hostNodeAlias: string;
  readonly roomTitle: string;
  readonly trustPolicy: CrossNodePolicy;
  readonly lastSyncedSeq: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface FederatedInviteRecord {
  readonly inviteId: string;
  readonly roomId: string;
  readonly conversationId: string;
  readonly label: string | null;
  readonly maxUses: number;
  readonly usedCount: number;
  readonly createdAt: string;
  readonly expiresAt: string;
  readonly revokedAt: string | null;
  readonly lastUsedAt: string | null;
}

export type RedeemInviteResult =
  | { readonly ok: true; readonly invite: FederatedInviteRecord }
  | { readonly ok: false; readonly code: string; readonly message: string };

type SqlRow = Record<string, SQLOutputValue>;

const FEDERATION_DDL = `
CREATE TABLE IF NOT EXISTS federated_rooms (
  room_id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL UNIQUE, role TEXT NOT NULL,
  host_node_id TEXT NOT NULL, host_base_url TEXT DEFAULT NULL, host_public_key_pem TEXT NOT NULL,
  host_display_name TEXT NOT NULL DEFAULT '', host_node_alias TEXT NOT NULL DEFAULT '',
  room_title TEXT NOT NULL DEFAULT '', trust_policy TEXT NOT NULL DEFAULT 'downgrade_to_ask',
  last_synced_seq INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS federated_room_peers (
  room_id TEXT NOT NULL, peer_node_id TEXT NOT NULL, display_name TEXT NOT NULL,
  node_alias TEXT NOT NULL, public_key_pem TEXT NOT NULL,
  cross_node_policy TEXT NOT NULL DEFAULT 'downgrade_to_ask', status TEXT NOT NULL DEFAULT 'active',
  joined_at TEXT NOT NULL, last_seen_at TEXT NOT NULL, kicked_at TEXT DEFAULT NULL,
  PRIMARY KEY (room_id, peer_node_id)
);
CREATE TABLE IF NOT EXISTS federated_room_agents (
  room_id TEXT NOT NULL, owner_node_id TEXT NOT NULL, partner_id TEXT NOT NULL,
  partner_name TEXT NOT NULL, description TEXT NOT NULL DEFAULT '',
  avatar TEXT DEFAULT NULL, avatar_color TEXT DEFAULT NULL, mounted_at TEXT NOT NULL,
  PRIMARY KEY (room_id, owner_node_id, partner_id)
);
CREATE TABLE IF NOT EXISTS federated_invites (
  invite_id TEXT PRIMARY KEY, room_id TEXT NOT NULL, conversation_id TEXT NOT NULL,
  secret_hash TEXT NOT NULL UNIQUE, label TEXT DEFAULT NULL,
  max_uses INTEGER NOT NULL DEFAULT 5, used_count INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL, expires_at TEXT NOT NULL,
  revoked_at TEXT DEFAULT NULL, last_used_at TEXT DEFAULT NULL
);
CREATE INDEX IF NOT EXISTS idx_federated_invites_room ON federated_invites(room_id, created_at DESC);`;

const sha256Hex = (value: string): string => createHash('sha256').update(value, 'utf8').digest('hex');
const asStr = (val: SQLOutputValue | undefined, fallback = ''): string => (typeof val === 'string' ? val : fallback);
const asOptStr = (val: SQLOutputValue | undefined): string | null => (typeof val === 'string' ? val : null);
const makeErr = (status: number, code: string, message: string): Error => Object.assign(new Error(message), { status, code });

function mapRoomRow(row: SqlRow): FederatedRoomRecord {
  return {
    roomId: asStr(row.room_id), conversationId: asStr(row.conversation_id),
    role: asStr(row.role) as FederationRole, hostNodeId: asStr(row.host_node_id),
    hostBaseUrl: asOptStr(row.host_base_url), hostPublicKeyPem: asStr(row.host_public_key_pem),
    hostDisplayName: asStr(row.host_display_name), hostNodeAlias: asStr(row.host_node_alias),
    roomTitle: asStr(row.room_title),
    trustPolicy: (asOptStr(row.trust_policy) ?? 'downgrade_to_ask') as CrossNodePolicy,
    lastSyncedSeq: Number(row.last_synced_seq ?? 0),
    createdAt: asStr(row.created_at), updatedAt: asStr(row.updated_at),
  };
}

function mapPeerRow(row: SqlRow): FederationPeerSummary {
  return {
    peerNodeId: asStr(row.peer_node_id), displayName: asStr(row.display_name),
    nodeAlias: asStr(row.node_alias), publicKeyPem: asStr(row.public_key_pem),
    crossNodePolicy: (asOptStr(row.cross_node_policy) ?? 'downgrade_to_ask') as CrossNodePolicy,
    status: (asOptStr(row.status) ?? 'active') as 'active' | 'kicked',
    joinedAt: asStr(row.joined_at), lastSeenAt: asStr(row.last_seen_at),
  };
}

function mapAgentRow(row: SqlRow): FederationMountedAgentSummary {
  return {
    roomId: asStr(row.room_id), ownerNodeId: asStr(row.owner_node_id),
    partnerId: asStr(row.partner_id), partnerName: asStr(row.partner_name),
    description: asStr(row.description), avatar: asOptStr(row.avatar),
    avatarColor: asOptStr(row.avatar_color), mountedAt: asStr(row.mounted_at),
  };
}

function mapInviteRow(row: SqlRow): FederatedInviteRecord {
  return {
    inviteId: asStr(row.invite_id), roomId: asStr(row.room_id), conversationId: asStr(row.conversation_id),
    label: asOptStr(row.label), maxUses: Number(row.max_uses ?? 1), usedCount: Number(row.used_count ?? 0),
    createdAt: asStr(row.created_at), expiresAt: asStr(row.expires_at),
    revokedAt: asOptStr(row.revoked_at), lastUsedAt: asOptStr(row.last_used_at),
  };
}

function validateInviteCandidate(row: SqlRow | undefined, roomId: string, secretHash: string, nowMs: number): RedeemInviteResult | null {
  if (!row) return { ok: false, code: 'INVITE_NOT_FOUND', message: 'Federation invite not found.' };
  const storedHash = asStr(row.secret_hash);
  if (storedHash.length !== secretHash.length || !timingSafeEqual(Buffer.from(storedHash), Buffer.from(secretHash))) {
    return { ok: false, code: 'INVITE_NOT_FOUND', message: 'Federation invite not found.' };
  }
  if (asStr(row.room_id) !== roomId) return { ok: false, code: 'INVITE_ROOM_MISMATCH', message: 'Invite does not match target room.' };
  if (asOptStr(row.revoked_at)) return { ok: false, code: 'INVITE_REVOKED', message: 'Federation invite has been revoked.' };
  if (Date.parse(asStr(row.expires_at)) <= nowMs) return { ok: false, code: 'INVITE_EXPIRED', message: 'Federation invite has expired.' };
  if (Number(row.used_count ?? 0) >= Number(row.max_uses ?? 1)) {
    return { ok: false, code: 'INVITE_EXHAUSTED', message: 'Federation invite has reached maxUses.' };
  }
  return null;
}

export class FederationStore {
  readonly #options: FederationStoreOptions;
  readonly #now: () => number;
  #db: DatabaseSync | null = null;
  #ownsDb = false;

  constructor(options: FederationStoreOptions = {}) {
    this.#options = options;
    this.#now = options.now ?? (() => Date.now());
  }

  #resolveDbPath(): string {
    if (this.#options.dbPath) return this.#options.dbPath;
    if (this.#options.stateDir) return path.join(path.resolve(this.#options.stateDir), 'federation.sqlite');
    return ':memory:';
  }

  #ensureDb(): DatabaseSync {
    if (this.#db && this.#db.isOpen) return this.#db;
    if (this.#options.db && this.#options.db.isOpen) {
      this.#db = this.#options.db;
      this.#ownsDb = false;
    } else {
      const dbPath = this.#resolveDbPath();
      if (dbPath !== ':memory:') fs.mkdirSync(path.dirname(dbPath), { recursive: true });
      this.#db = new DatabaseSync(dbPath);
      this.#ownsDb = true;
      if (dbPath !== ':memory:') {
        this.#db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;');
      }
    }
    this.#db.exec('PRAGMA busy_timeout = 5000;');
    this.#db.exec(FEDERATION_DDL);
    return this.#db;
  }

  #withTx<T>(fn: (db: DatabaseSync) => T): T {
    const db = this.#ensureDb();
    db.exec('BEGIN IMMEDIATE;');
    try {
      const out = fn(db);
      db.exec('COMMIT;');
      return out;
    } catch (err) {
      try { db.exec('ROLLBACK;'); } catch { /* ignore */ }
      throw err;
    }
  }

  close(): void {
    if (this.#ownsDb && this.#db && this.#db.isOpen) this.#db.close();
    this.#db = null;
    this.#ownsDb = false;
  }

  ensureHostRoom(input: {
    readonly conversationId: string; readonly hostNodeId: string; readonly hostPublicKeyPem: string;
    readonly hostDisplayName?: string; readonly hostNodeAlias?: string; readonly roomTitle?: string; readonly roomId?: string;
  }): FederatedRoomRecord {
    const existing = this.getRoomByConversationId(input.conversationId);
    if (existing) return existing;
    const db = this.#ensureDb();
    const now = new Date(this.#now()).toISOString();
    const roomId = input.roomId ?? `room_${randomUUID()}`;
    db.prepare(
      `INSERT INTO federated_rooms
       (room_id, conversation_id, role, host_node_id, host_base_url, host_public_key_pem, host_display_name, host_node_alias, room_title, trust_policy, last_synced_seq, created_at, updated_at)
       VALUES (?, ?, 'host', ?, NULL, ?, ?, ?, ?, 'downgrade_to_ask', 0, ?, ?)`,
    ).run(roomId, input.conversationId, input.hostNodeId, input.hostPublicKeyPem, input.hostDisplayName ?? '', input.hostNodeAlias ?? '', input.roomTitle ?? '', now, now);
    return this.getRoomByRoomId(roomId)!;
  }

  upsertPeerRoom(input: {
    readonly roomId: string; readonly conversationId: string; readonly hostNodeId: string;
    readonly hostBaseUrl: string; readonly hostPublicKeyPem: string; readonly hostDisplayName?: string;
    readonly hostNodeAlias?: string; readonly roomTitle?: string; readonly trustPolicy?: CrossNodePolicy; readonly lastSyncedSeq?: number;
  }): FederatedRoomRecord {
    const db = this.#ensureDb();
    const now = new Date(this.#now()).toISOString();
    db.prepare(
      `INSERT INTO federated_rooms
       (room_id, conversation_id, role, host_node_id, host_base_url, host_public_key_pem, host_display_name, host_node_alias, room_title, trust_policy, last_synced_seq, created_at, updated_at)
       VALUES (?, ?, 'peer', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(room_id) DO UPDATE SET
         host_base_url = excluded.host_base_url, host_public_key_pem = excluded.host_public_key_pem,
         host_display_name = excluded.host_display_name, host_node_alias = excluded.host_node_alias,
         room_title = excluded.room_title, trust_policy = excluded.trust_policy,
         last_synced_seq = MAX(federated_rooms.last_synced_seq, excluded.last_synced_seq), updated_at = excluded.updated_at`,
    ).run(
      input.roomId, input.conversationId, input.hostNodeId, input.hostBaseUrl, input.hostPublicKeyPem,
      input.hostDisplayName ?? '', input.hostNodeAlias ?? '', input.roomTitle ?? '',
      input.trustPolicy ?? 'downgrade_to_ask', input.lastSyncedSeq ?? 0, now, now,
    );
    return this.getRoomByRoomId(input.roomId)!;
  }

  getRoomByConversationId(conversationId: string): FederatedRoomRecord | undefined {
    const row = this.#ensureDb().prepare('SELECT * FROM federated_rooms WHERE conversation_id = ?').get(conversationId) as SqlRow | undefined;
    return row ? mapRoomRow(row) : undefined;
  }

  getRoomByRoomId(roomId: string): FederatedRoomRecord | undefined {
    const row = this.#ensureDb().prepare('SELECT * FROM federated_rooms WHERE room_id = ?').get(roomId) as SqlRow | undefined;
    return row ? mapRoomRow(row) : undefined;
  }

  listRooms(): FederatedRoomRecord[] {
    return (this.#ensureDb().prepare('SELECT * FROM federated_rooms ORDER BY updated_at DESC').all() as SqlRow[]).map(mapRoomRow);
  }

  deleteRoom(roomId: string): boolean {
    return this.#withTx((db) => {
      db.prepare('DELETE FROM federated_room_agents WHERE room_id = ?').run(roomId);
      db.prepare('DELETE FROM federated_room_peers WHERE room_id = ?').run(roomId);
      db.prepare('DELETE FROM federated_invites WHERE room_id = ?').run(roomId);
      return Number(db.prepare('DELETE FROM federated_rooms WHERE room_id = ?').run(roomId).changes) > 0;
    });
  }

  updateLastSyncedSeq(roomId: string, seq: number): void {
    const now = new Date(this.#now()).toISOString();
    this.#ensureDb().prepare('UPDATE federated_rooms SET last_synced_seq = MAX(last_synced_seq, ?), updated_at = ? WHERE room_id = ?').run(seq, now, roomId);
  }

  updateRoomTrustPolicy(roomId: string, policy: CrossNodePolicy): FederatedRoomRecord {
    const now = new Date(this.#now()).toISOString();
    const res = this.#ensureDb().prepare('UPDATE federated_rooms SET trust_policy = ?, updated_at = ? WHERE room_id = ?').run(policy, now, roomId);
    if (Number(res.changes) === 0) throw makeErr(404, 'FEDERATION_ROOM_NOT_FOUND', `Federated room not found: ${roomId}`);
    return this.getRoomByRoomId(roomId)!;
  }

  createInvite(input: {
    readonly roomId: string; readonly conversationId: string; readonly label?: string; readonly maxUses?: number; readonly ttlMs?: number;
  }): { readonly invite: FederatedInviteRecord; readonly secret: string } {
    const db = this.#ensureDb();
    const inviteId = `inv_${randomBytes(8).toString('hex')}`;
    const secret = randomBytes(24).toString('base64url');
    const nowMs = this.#now();
    const createdAt = new Date(nowMs).toISOString();
    const expiresAt = new Date(nowMs + (input.ttlMs ?? DEFAULT_INVITE_TTL_MS)).toISOString();
    const maxUses = Math.max(1, input.maxUses ?? DEFAULT_INVITE_MAX_USES);
    db.prepare(
      `INSERT INTO federated_invites
       (invite_id, room_id, conversation_id, secret_hash, label, max_uses, used_count, created_at, expires_at, revoked_at, last_used_at)
       VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, NULL, NULL)`,
    ).run(inviteId, input.roomId, input.conversationId, sha256Hex(secret), input.label ?? null, maxUses, createdAt, expiresAt);
    return { invite: mapInviteRow(db.prepare('SELECT * FROM federated_invites WHERE invite_id = ?').get(inviteId) as SqlRow), secret };
  }

  redeemInvite(roomId: string, secret: string): RedeemInviteResult {
    const secretHash = sha256Hex(secret);
    return this.#withTx((db) => {
      const row = db.prepare('SELECT * FROM federated_invites WHERE secret_hash = ?').get(secretHash) as SqlRow | undefined;
      const nowMs = this.#now();
      const failure = validateInviteCandidate(row, roomId, secretHash, nowMs);
      if (failure) return failure;
      const inviteId = asStr(row!.invite_id);
      db.prepare('UPDATE federated_invites SET used_count = used_count + 1, last_used_at = ? WHERE invite_id = ?')
        .run(new Date(nowMs).toISOString(), inviteId);
      const updated = db.prepare('SELECT * FROM federated_invites WHERE invite_id = ?').get(inviteId) as SqlRow;
      return { ok: true, invite: mapInviteRow(updated) };
    });
  }

  listInvites(roomId?: string): FederatedInviteRecord[] {
    const db = this.#ensureDb();
    const rows = roomId
      ? (db.prepare('SELECT * FROM federated_invites WHERE room_id = ? ORDER BY created_at DESC').all(roomId) as SqlRow[])
      : (db.prepare('SELECT * FROM federated_invites ORDER BY created_at DESC').all() as SqlRow[]);
    return rows.map(mapInviteRow);
  }

  revokeInvite(inviteId: string): boolean {
    const now = new Date(this.#now()).toISOString();
    const res = this.#ensureDb().prepare('UPDATE federated_invites SET revoked_at = COALESCE(revoked_at, ?) WHERE invite_id = ?').run(now, inviteId);
    return Number(res.changes) > 0;
  }

  upsertPeer(input: {
    readonly roomId: string; readonly peerNodeId: string; readonly displayName: string; readonly nodeAlias: string;
    readonly publicKeyPem: string; readonly crossNodePolicy?: CrossNodePolicy; readonly status?: 'active' | 'kicked';
  }): FederationPeerSummary {
    const now = new Date(this.#now()).toISOString();
    this.#ensureDb().prepare(
      `INSERT INTO federated_room_peers
       (room_id, peer_node_id, display_name, node_alias, public_key_pem, cross_node_policy, status, joined_at, last_seen_at, kicked_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
       ON CONFLICT(room_id, peer_node_id) DO UPDATE SET
         display_name = excluded.display_name, node_alias = excluded.node_alias, public_key_pem = excluded.public_key_pem,
         cross_node_policy = COALESCE(?, federated_room_peers.cross_node_policy),
         status = COALESCE(?, federated_room_peers.status), last_seen_at = excluded.last_seen_at`,
    ).run(
      input.roomId, input.peerNodeId, input.displayName, input.nodeAlias, input.publicKeyPem,
      input.crossNodePolicy ?? 'downgrade_to_ask', input.status ?? 'active', now, now,
      input.crossNodePolicy ?? null, input.status ?? null,
    );
    return this.getPeer(input.roomId, input.peerNodeId)!;
  }

  getPeer(roomId: string, peerNodeId: string): FederationPeerSummary | undefined {
    const row = this.#ensureDb().prepare('SELECT * FROM federated_room_peers WHERE room_id = ? AND peer_node_id = ?').get(roomId, peerNodeId) as SqlRow | undefined;
    return row ? mapPeerRow(row) : undefined;
  }

  listPeers(roomId: string, options?: { readonly includeKicked?: boolean }): FederationPeerSummary[] {
    const sql = options?.includeKicked
      ? 'SELECT * FROM federated_room_peers WHERE room_id = ? ORDER BY joined_at ASC'
      : "SELECT * FROM federated_room_peers WHERE room_id = ? AND status = 'active' ORDER BY joined_at ASC";
    return (this.#ensureDb().prepare(sql).all(roomId) as SqlRow[]).map(mapPeerRow);
  }

  updatePeerPolicy(roomId: string, peerNodeId: string, policy: CrossNodePolicy): FederationPeerSummary {
    const res = this.#ensureDb().prepare('UPDATE federated_room_peers SET cross_node_policy = ? WHERE room_id = ? AND peer_node_id = ?')
      .run(policy, roomId, peerNodeId);
    if (Number(res.changes) === 0) throw makeErr(404, 'PEER_NOT_FOUND', `Peer ${peerNodeId} not found in room ${roomId}`);
    return this.getPeer(roomId, peerNodeId)!;
  }

  kickPeer(roomId: string, peerNodeId: string): { readonly kicked: boolean; readonly removedAgents: number } {
    return this.#withTx((db) => {
      const now = new Date(this.#now()).toISOString();
      const peerRes = db.prepare("UPDATE federated_room_peers SET status = 'kicked', kicked_at = ? WHERE room_id = ? AND peer_node_id = ?").run(now, roomId, peerNodeId);
      const agentRes = db.prepare('DELETE FROM federated_room_agents WHERE room_id = ? AND owner_node_id = ?').run(roomId, peerNodeId);
      return { kicked: Number(peerRes.changes) > 0, removedAgents: Number(agentRes.changes) };
    });
  }

  upsertMountedAgents(roomId: string, ownerNodeId: string, partners: readonly MountedPartnerDescriptor[]): FederationMountedAgentSummary[] {
    return this.#withTx((db) => {
      const now = new Date(this.#now()).toISOString();
      const stmt = db.prepare(
        `INSERT INTO federated_room_agents (room_id, owner_node_id, partner_id, partner_name, description, avatar, avatar_color, mounted_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(room_id, owner_node_id, partner_id) DO UPDATE SET
           partner_name = excluded.partner_name, description = excluded.description,
           avatar = excluded.avatar, avatar_color = excluded.avatar_color, mounted_at = excluded.mounted_at`,
      );
      for (const p of partners) {
        stmt.run(roomId, ownerNodeId, p.partnerId, p.name, p.description ?? '', p.avatar ?? null, p.avatarColor ?? null, now);
      }
      return this.listMountedAgents(roomId).filter((a) => a.ownerNodeId === ownerNodeId);
    });
  }

  unmountAgentsByOwner(roomId: string, ownerNodeId: string, partnerIds?: readonly string[]): number {
    const db = this.#ensureDb();
    if (!partnerIds || partnerIds.length === 0) {
      return Number(db.prepare('DELETE FROM federated_room_agents WHERE room_id = ? AND owner_node_id = ?').run(roomId, ownerNodeId).changes);
    }
    const placeholders = partnerIds.map(() => '?').join(', ');
    return Number(
      db.prepare(`DELETE FROM federated_room_agents WHERE room_id = ? AND owner_node_id = ? AND partner_id IN (${placeholders})`)
        .run(roomId, ownerNodeId, ...partnerIds).changes,
    );
  }

  listMountedAgents(roomId: string): FederationMountedAgentSummary[] {
    return (this.#ensureDb().prepare('SELECT * FROM federated_room_agents WHERE room_id = ? ORDER BY mounted_at ASC').all(roomId) as SqlRow[]).map(mapAgentRow);
  }
}
