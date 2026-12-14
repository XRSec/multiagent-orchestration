/**
 * Purpose: Outbound auto-reconnecting Peer WebSocket client and multi-room manager for federation/v1.
 * Context: Connects from Peer daemon (zero inbound ports) to Host /api/federation/ws with signed envelopes and afterSeq replay.
 * Exports/Usage: Export FederationPeerClient, FederationPeerManager, PeerConnectionStatus, and handler types.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true), ws, ../contracts.ts, ./federation-protocol.ts, ./federation-store.ts.
 */
import { WebSocket, type RawData } from 'ws';
import type { ConversationRecord, DaemonServiceFacade, RegisteredPartnerRecord } from '../contracts.ts';
import {
  decodeFederationInvite, FEDERATION_WS_PATH, FederationEnvelopeSchema,
  type AgentProgressEnvelope, type AgentReplyEnvelope, type AgentWakeEnvelope,
  type CrossNodePolicy, type ErrorEnvelope, type FederationEnvelope,
  type FederationMountedAgentSummary, type FederationPeerSummary, type HelloAckEnvelope,
  type MessageBroadcastEnvelope, type MountedPartnerDescriptor, type PeerKickedEnvelope,
  type RoomSnapshotEnvelope, type SyncDeltaEnvelope,
} from './federation-protocol.ts';
import type { FederatedRoomRecord, FederationStore } from './federation-store.ts';
import { EnvelopeVerifier, type NodeIdentityStore } from './node-identity.ts';

const DEFAULT_MIN_BACKOFF_MS = 1_000;
const DEFAULT_MAX_BACKOFF_MS = 30_000;
const FATAL_HANDSHAKE_ERROR_CODES = new Set([
  'PEER_KICKED', 'INVITE_NOT_FOUND', 'INVITE_REVOKED', 'INVITE_EXPIRED', 'INVITE_EXHAUSTED',
  'INVITE_ROOM_MISMATCH', 'INVITE_REQUIRED', 'KEY_MISMATCH', 'NODE_ID_MISMATCH', 'ROOM_NOT_FOUND',
]);

export type PeerConnectionState = 'disconnected' | 'connecting' | 'connected' | 'kicked';

export interface PeerConnectionStatus {
  readonly roomId: string; readonly conversationId: string; readonly hostUrl: string; readonly hostNodeId: string;
  readonly state: PeerConnectionState; readonly lastSyncedSeq: number; readonly mountedPartnerIds: readonly string[];
  readonly lastError: string | null; readonly peers: readonly FederationPeerSummary[];
  readonly mountedAgents: readonly FederationMountedAgentSummary[];
}

export interface FederationPeerClientHandlers {
  readonly onHelloAck?: (env: HelloAckEnvelope) => Promise<void> | void;
  readonly onRoomSnapshot?: (env: RoomSnapshotEnvelope) => Promise<void> | void;
  readonly onSyncDelta?: (env: SyncDeltaEnvelope) => Promise<void> | void;
  readonly onMessageBroadcast?: (env: MessageBroadcastEnvelope) => Promise<void> | void;
  readonly onAgentWake?: (env: AgentWakeEnvelope) => Promise<void> | void;
  readonly onAgentProgress?: (env: AgentProgressEnvelope) => Promise<void> | void;
  readonly onAgentReply?: (env: AgentReplyEnvelope) => Promise<void> | void;
  readonly onPeerKicked?: (env: PeerKickedEnvelope) => Promise<void> | void;
  readonly onError?: (env: ErrorEnvelope) => Promise<void> | void;
}

export interface FederationPeerClientOptions {
  readonly room: FederatedRoomRecord; readonly identityStore: NodeIdentityStore; readonly federationStore: FederationStore;
  readonly inviteSecret?: string; readonly initialMountedPartners?: readonly MountedPartnerDescriptor[];
  readonly verifier?: EnvelopeVerifier; readonly minBackoffMs?: number; readonly maxBackoffMs?: number;
  readonly handlers?: FederationPeerClientHandlers;
}

export function toFederationWsUrl(hostUrl: string): string {
  const parsed = new URL(hostUrl.trim());
  parsed.protocol = parsed.protocol === 'https:' ? 'wss:' : 'ws:';
  const cleanPath = parsed.pathname.replace(/\/+$/, '');
  parsed.pathname = cleanPath.endsWith(FEDERATION_WS_PATH) ? cleanPath : `${cleanPath}${FEDERATION_WS_PATH}`;
  parsed.search = '';
  parsed.hash = '';
  return parsed.toString();
}

function parseEnvelope(raw: RawData): FederationEnvelope | null {
  try {
    const text = typeof raw === 'string' ? raw : Buffer.isBuffer(raw) ? raw.toString('utf8')
      : Array.isArray(raw) ? Buffer.concat(raw).toString('utf8') : Buffer.from(raw).toString('utf8');
    const res = FederationEnvelopeSchema.safeParse(JSON.parse(text) as unknown);
    return res.success ? res.data : null;
  } catch {
    return null;
  }
}

export class FederationPeerClient {
  readonly #roomId: string;
  readonly #conversationId: string;
  readonly #hostUrl: string;
  readonly #hostNodeId: string;
  readonly #hostPublicKeyPem: string;
  readonly #identityStore: NodeIdentityStore;
  readonly #federationStore: FederationStore;
  readonly #verifier: EnvelopeVerifier;
  readonly #minBackoffMs: number;
  readonly #maxBackoffMs: number;
  readonly #mountedPartners = new Map<string, MountedPartnerDescriptor>();
  #handlers: FederationPeerClientHandlers;
  #pendingInviteSecret: string | undefined;
  #ws: WebSocket | null = null;
  #state: PeerConnectionState = 'disconnected';
  #permanentlyKicked = false;
  #intentionallyDisconnected = false;
  #reconnectAttempt = 0;
  #reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  #lastError: string | null = null;
  #peers: FederationPeerSummary[] = [];
  #mountedAgents: FederationMountedAgentSummary[] = [];
  #connectResolve: (() => void) | null = null;
  #connectReject: ((err: Error) => void) | null = null;

  constructor(options: FederationPeerClientOptions) {
    this.#roomId = options.room.roomId;
    this.#conversationId = options.room.conversationId;
    this.#hostUrl = options.room.hostBaseUrl ?? '';
    this.#hostNodeId = options.room.hostNodeId;
    this.#hostPublicKeyPem = options.room.hostPublicKeyPem;
    this.#identityStore = options.identityStore;
    this.#federationStore = options.federationStore;
    this.#verifier = options.verifier ?? new EnvelopeVerifier();
    this.#minBackoffMs = options.minBackoffMs ?? DEFAULT_MIN_BACKOFF_MS;
    this.#maxBackoffMs = options.maxBackoffMs ?? DEFAULT_MAX_BACKOFF_MS;
    this.#pendingInviteSecret = options.inviteSecret;
    this.#handlers = options.handlers ?? {};
    for (const p of options.initialMountedPartners ?? []) this.#mountedPartners.set(p.partnerId, p);
  }

  setHandlers(handlers: FederationPeerClientHandlers): void { this.#handlers = { ...this.#handlers, ...handlers }; }

  getStatus(): PeerConnectionStatus {
    const room = this.#federationStore.getRoomByRoomId(this.#roomId);
    return {
      roomId: this.#roomId, conversationId: this.#conversationId, hostUrl: this.#hostUrl, hostNodeId: this.#hostNodeId,
      state: this.#state, lastSyncedSeq: room?.lastSyncedSeq ?? 0, mountedPartnerIds: [...this.#mountedPartners.keys()],
      lastError: this.#lastError, peers: [...this.#peers], mountedAgents: [...this.#mountedAgents],
    };
  }

  sendSigned(type: string, fields: Record<string, unknown>): boolean {
    if (!this.#ws || this.#ws.readyState !== WebSocket.OPEN) return false;
    this.#ws.send(JSON.stringify(this.#identityStore.createSignedEnvelope(type, fields)));
    return true;
  }

  mountPartners(partners: readonly MountedPartnerDescriptor[]): boolean {
    for (const p of partners) this.#mountedPartners.set(p.partnerId, p);
    return this.sendSigned('partner_mount', { roomId: this.#roomId, partners: [...partners] });
  }

  unmountPartners(partnerIds: readonly string[]): boolean {
    for (const id of partnerIds) this.#mountedPartners.delete(id);
    if (partnerIds.length === 0) return false;
    return this.sendSigned('partner_unmount', { roomId: this.#roomId, partnerIds: [...partnerIds] });
  }

  syncMountedPartners(nextPartners: readonly MountedPartnerDescriptor[]): void {
    const nextIds = new Set(nextPartners.map((p) => p.partnerId));
    const removedIds = [...this.#mountedPartners.keys()].filter((id) => !nextIds.has(id));
    if (removedIds.length > 0) this.unmountPartners(removedIds);
    if (nextPartners.length > 0) this.mountPartners(nextPartners);
  }

  connect(): Promise<void> {
    if (this.#permanentlyKicked) {
      return Promise.reject(Object.assign(new Error('Peer has been kicked from this room.'), { status: 403, code: 'PEER_KICKED' }));
    }
    if (this.#state === 'connected' && this.#ws?.readyState === WebSocket.OPEN) return Promise.resolve();
    this.#intentionallyDisconnected = false;
    this.#clearReconnectTimer();
    return new Promise<void>((resolve, reject) => {
      this.#connectResolve = resolve;
      this.#connectReject = reject;
      this.#openSocket();
    });
  }

  disconnect(): void {
    this.#intentionallyDisconnected = true;
    this.#clearReconnectTimer();
    this.#rejectPendingConnect(new Error('Disconnected by peer client.'));
    if (this.#ws) {
      try { this.#ws.close(1000, 'Client disconnected'); } catch { /* ignore */ }
      this.#ws = null;
    }
    if (!this.#permanentlyKicked) this.#state = 'disconnected';
  }

  #clearReconnectTimer(): void {
    if (this.#reconnectTimer) { clearTimeout(this.#reconnectTimer); this.#reconnectTimer = undefined; }
  }

  #resolvePendingConnect(): void {
    const res = this.#connectResolve;
    this.#connectResolve = null;
    this.#connectReject = null;
    res?.();
  }

  #rejectPendingConnect(err: Error): void {
    const rej = this.#connectReject;
    this.#connectResolve = null;
    this.#connectReject = null;
    rej?.(err);
  }

  #scheduleReconnect(): void {
    if (this.#permanentlyKicked || this.#intentionallyDisconnected || this.#reconnectTimer) return;
    const base = Math.min(this.#maxBackoffMs, this.#minBackoffMs * Math.pow(2, this.#reconnectAttempt));
    const delayMs = Math.round(base * (0.85 + Math.random() * 0.3));
    this.#reconnectAttempt += 1;
    this.#reconnectTimer = setTimeout(() => {
      this.#reconnectTimer = undefined;
      if (!this.#permanentlyKicked && !this.#intentionallyDisconnected) this.#openSocket();
    }, delayMs);
    this.#reconnectTimer.unref();
  }

  #openSocket(): void {
    if (this.#permanentlyKicked || this.#intentionallyDisconnected) return;
    this.#state = 'connecting';
    const ws = new WebSocket(toFederationWsUrl(this.#hostUrl));
    this.#ws = ws;
    ws.on('open', () => {
      const id = this.#identityStore.getPublicIdentity();
      const room = this.#federationStore.getRoomByRoomId(this.#roomId);
      this.sendSigned('hello', {
        roomId: this.#roomId, senderDisplayName: id.displayName, senderNodeAlias: id.nodeAlias,
        publicKeyPem: id.publicKeyPem, afterSeq: room?.lastSyncedSeq ?? 0,
        ...(this.#pendingInviteSecret ? { inviteSecret: this.#pendingInviteSecret } : {}),
        mountedPartners: [...this.#mountedPartners.values()],
      });
    });
    ws.on('message', (raw) => this.#onRawMessage(ws, raw));
    ws.on('error', (err) => {
      this.#lastError = err instanceof Error ? err.message : String(err);
      this.#rejectPendingConnect(Object.assign(new Error(this.#lastError), { status: 502, code: 'HOST_CONNECT_FAILED' }));
    });
    ws.on('close', () => {
      if (this.#ws === ws) this.#ws = null;
      if (!this.#permanentlyKicked) this.#state = 'disconnected';
      this.#rejectPendingConnect(Object.assign(new Error(this.#lastError ?? 'Host closed WebSocket connection.'), { status: 502, code: 'WS_CLOSED' }));
      this.#scheduleReconnect();
    });
  }

  #onRawMessage(ws: WebSocket, raw: RawData): void {
    if (this.#ws !== ws) return;
    const env = parseEnvelope(raw);
    if (!env || env.senderNodeId !== this.#hostNodeId) return;
    const sigCheck = this.#verifier.verify(env, this.#hostPublicKeyPem);
    if (!sigCheck.ok) { this.#lastError = sigCheck.message; return; }
    this.#dispatchServerEnvelope(env);
  }

  #handleControlEnvelope(env: FederationEnvelope): boolean {
    if (env.type === 'hello_ack') {
      this.#state = 'connected';
      this.#pendingInviteSecret = undefined;
      this.#reconnectAttempt = 0;
      this.#lastError = null;
      this.#resolvePendingConnect();
      void this.#handlers.onHelloAck?.(env);
      return true;
    }
    if (env.type === 'peer_kicked') {
      this.#permanentlyKicked = true;
      this.#state = 'kicked';
      this.#lastError = env.reason ?? 'Removed by host.';
      this.#clearReconnectTimer();
      this.#rejectPendingConnect(Object.assign(new Error(this.#lastError), { status: 403, code: 'PEER_KICKED' }));
      try { this.#ws?.close(1008, 'Peer kicked'); } catch { /* ignore */ }
      void this.#handlers.onPeerKicked?.(env);
      return true;
    }
    if (env.type === 'error') { this.#handleErrorEnvelope(env); return true; }
    if (env.type === 'ping') { this.sendSigned('pong', { ts: env.ts }); return true; }
    return false;
  }

  #handleErrorEnvelope(env: ErrorEnvelope): void {
    this.#lastError = `${env.code}: ${env.message}`;
    if (FATAL_HANDSHAKE_ERROR_CODES.has(env.code)) {
      if (env.code === 'PEER_KICKED') { this.#permanentlyKicked = true; this.#state = 'kicked'; }
      this.#intentionallyDisconnected = true;
      this.#clearReconnectTimer();
      this.#rejectPendingConnect(Object.assign(new Error(env.message), { status: 403, code: env.code }));
    }
    void this.#handlers.onError?.(env);
  }

  #dispatchServerEnvelope(env: FederationEnvelope): void {
    if (this.#handleControlEnvelope(env)) return;
    if (env.type === 'room_snapshot' || env.type === 'sync_delta') {
      if (env.peers) this.#peers = [...env.peers];
      if (env.mountedAgents) this.#mountedAgents = [...env.mountedAgents];
      if (env.latestSeq > 0) this.#federationStore.updateLastSyncedSeq(this.#roomId, env.latestSeq);
      if (env.type === 'room_snapshot') void this.#handlers.onRoomSnapshot?.(env);
      else void this.#handlers.onSyncDelta?.(env);
      return;
    }
    if (env.type === 'message_broadcast') {
      this.#federationStore.updateLastSyncedSeq(this.#roomId, env.message.streamSeq);
      void this.#handlers.onMessageBroadcast?.(env);
      return;
    }
    const eventMap: Record<string, ((e: never) => void) | undefined> = {
      agent_wake: this.#handlers.onAgentWake,
      agent_progress: this.#handlers.onAgentProgress,
      agent_reply: this.#handlers.onAgentReply,
    };
    eventMap[env.type]?.(env as never);
  }
}

export interface FederationPeerManagerOptions {
  readonly facade: DaemonServiceFacade; readonly identityStore: NodeIdentityStore;
  readonly federationStore: FederationStore; readonly stateDir?: string;
  readonly minBackoffMs?: number; readonly maxBackoffMs?: number; readonly handlers?: FederationPeerClientHandlers;
}

function toPartnerDescriptors(partners: readonly RegisteredPartnerRecord[], partnerIds: readonly string[]): MountedPartnerDescriptor[] {
  const byId = new Map(partners.map((p) => [p.partnerId, p]));
  return partnerIds.map((id) => {
    const found = byId.get(id);
    if (!found) throw Object.assign(new Error(`Local partner not found: ${id}`), { status: 400, code: 'PARTNER_NOT_FOUND' });
    return { partnerId: found.partnerId, name: found.name, description: found.description, avatar: found.avatar ?? null, avatarColor: found.avatarColor ?? null };
  });
}

type FacadeWithInternalStore = DaemonServiceFacade & { readonly store?: { createConversation?: (rec: Record<string, unknown>) => ConversationRecord } };

async function ensurePeerMirroredConversation(
  facade: DaemonServiceFacade,
  params: { readonly conversationId: string; readonly roomId: string; readonly roomTitle: string; readonly hostNodeId: string; readonly cwd: string; readonly mountPartnerIds: readonly string[] },
): Promise<void> {
  if (facade.getConversation(params.conversationId)) return;
  const meta = { federation: { role: 'peer', roomId: params.roomId, hostNodeId: params.hostNodeId } };
  if (params.mountPartnerIds.length > 0) {
    await facade.createConversation({
      id: params.conversationId, kind: 'group', title: params.roomTitle || 'Federated Group',
      replyMode: 'mentioned', cwd: params.cwd, keepAlive: true, partnerIds: [...params.mountPartnerIds], meta,
    });
    return;
  }
  const internalStore = (facade as FacadeWithInternalStore).store;
  if (internalStore?.createConversation) {
    const now = new Date().toISOString();
    internalStore.createConversation({
      id: params.conversationId, kind: 'group', title: params.roomTitle || 'Federated Group', replyMode: 'mentioned',
      cwd: params.cwd, keepAlive: true, members: [], meta, archivedAt: null, trashedAt: null, createdAt: now, updatedAt: now,
    });
  }
}

export class FederationPeerManager {
  readonly #facade: DaemonServiceFacade;
  readonly #identityStore: NodeIdentityStore;
  readonly #federationStore: FederationStore;
  readonly #stateDir: string | undefined;
  readonly #minBackoffMs: number | undefined;
  readonly #maxBackoffMs: number | undefined;
  readonly #clients = new Map<string, FederationPeerClient>();
  #handlers: FederationPeerClientHandlers;

  constructor(options: FederationPeerManagerOptions) {
    this.#facade = options.facade;
    this.#identityStore = options.identityStore;
    this.#federationStore = options.federationStore;
    this.#stateDir = options.stateDir;
    this.#minBackoffMs = options.minBackoffMs;
    this.#maxBackoffMs = options.maxBackoffMs;
    this.#handlers = options.handlers ?? {};
  }

  setHandlers(handlers: FederationPeerClientHandlers): void {
    this.#handlers = { ...this.#handlers, ...handlers };
    for (const client of this.#clients.values()) client.setHandlers(this.#handlers);
  }

  getClientByRoomId(roomId: string): FederationPeerClient | undefined { return this.#clients.get(roomId); }

  getClientByConversationId(conversationId: string): FederationPeerClient | undefined {
    const room = this.#federationStore.getRoomByConversationId(conversationId);
    return room ? this.#clients.get(room.roomId) : undefined;
  }

  getStatusForRoom(roomId: string): PeerConnectionStatus | null { return this.#clients.get(roomId)?.getStatus() ?? null; }

  async joinRoom(input: {
    readonly inviteTokenOrUrl: string; readonly mountPartnerIds?: readonly string[];
    readonly trustPolicy?: CrossNodePolicy; readonly cwd?: string;
  }): Promise<{ readonly room: FederatedRoomRecord; readonly status: PeerConnectionStatus }> {
    const invite = decodeFederationInvite(input.inviteTokenOrUrl);
    const mountPartnerIds = input.mountPartnerIds ?? [];
    const mountedDescriptors = toPartnerDescriptors(this.#facade.listPartners(), mountPartnerIds);
    const existedBefore = Boolean(this.#federationStore.getRoomByRoomId(invite.roomId));
    const room = this.#federationStore.upsertPeerRoom({
      roomId: invite.roomId, conversationId: invite.conversationId, hostNodeId: invite.hostNodeId,
      hostBaseUrl: invite.hostUrl, hostPublicKeyPem: invite.hostPublicKeyPem, hostDisplayName: invite.hostDisplayName,
      roomTitle: invite.roomTitle, trustPolicy: input.trustPolicy ?? 'downgrade_to_ask',
    });
    const client = this.#connectNewClient(room, invite.inviteSecret, mountedDescriptors, existedBefore);
    await this.#awaitClientJoin(client, room.roomId, existedBefore);
    const selfId = this.#identityStore.getPublicIdentity().nodeId;
    this.#federationStore.unmountAgentsByOwner(room.roomId, selfId);
    if (mountedDescriptors.length > 0) this.#federationStore.upsertMountedAgents(room.roomId, selfId, mountedDescriptors);
    await ensurePeerMirroredConversation(this.#facade, {
      conversationId: invite.conversationId, roomId: invite.roomId, roomTitle: invite.roomTitle,
      hostNodeId: invite.hostNodeId, cwd: input.cwd ?? this.#stateDir ?? process.cwd(), mountPartnerIds,
    });
    return { room: this.#federationStore.getRoomByRoomId(room.roomId)!, status: client.getStatus() };
  }

  #connectNewClient(
    room: FederatedRoomRecord,
    inviteSecret: string,
    mountedDescriptors: readonly MountedPartnerDescriptor[],
    _existedBefore: boolean,
  ): FederationPeerClient {
    this.#clients.get(room.roomId)?.disconnect();
    const client = new FederationPeerClient({
      room, identityStore: this.#identityStore, federationStore: this.#federationStore,
      inviteSecret, initialMountedPartners: mountedDescriptors,
      minBackoffMs: this.#minBackoffMs, maxBackoffMs: this.#maxBackoffMs, handlers: this.#handlers,
    });
    this.#clients.set(room.roomId, client);
    return client;
  }

  async #awaitClientJoin(client: FederationPeerClient, roomId: string, existedBefore: boolean): Promise<void> {
    try {
      await client.connect();
    } catch (err) {
      this.#clients.delete(roomId);
      if (!existedBefore) this.#federationStore.deleteRoom(roomId);
      throw err;
    }
  }

  reconnectRoom(room: FederatedRoomRecord): FederationPeerClient {
    const existing = this.#clients.get(room.roomId);
    if (existing) return existing;
    const selfId = this.#identityStore.getPublicIdentity().nodeId;
    const initialMountedPartners = this.#federationStore
      .listMountedAgents(room.roomId)
      .filter((a) => a.ownerNodeId === selfId)
      .map((a) => ({
        partnerId: a.partnerId,
        name: a.partnerName,
        description: a.description,
        avatar: a.avatar ?? null,
        avatarColor: a.avatarColor ?? null,
      }));
    const client = new FederationPeerClient({
      room, identityStore: this.#identityStore, federationStore: this.#federationStore,
      initialMountedPartners, minBackoffMs: this.#minBackoffMs, maxBackoffMs: this.#maxBackoffMs, handlers: this.#handlers,
    });
    this.#clients.set(room.roomId, client);
    void client.connect().catch(() => { /* backoff reconnect continues unless fatal */ });
    return client;
  }

  disconnectRoom(roomId: string): void {
    const client = this.#clients.get(roomId);
    if (client) { client.disconnect(); this.#clients.delete(roomId); }
  }

  disposeAll(): void {
    for (const client of this.#clients.values()) client.disconnect();
    this.#clients.clear();
  }
}
