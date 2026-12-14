/**
 * Purpose: Host-side WebSocket gateway (/api/federation/ws) with Ed25519 peer auth, replay guard, and room relay.
 * Context: Authenticates joining/reconnecting peers via signed hello envelopes, streams snapshots, and handles kick/mount/submit.
 * Exports/Usage: Export FederationWsGateway, FederationWsGatewayOptions, and FederationGatewayHandlers.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true), ws, ../http/remote-access-guard.ts, ./node-identity.ts, ./federation-store.ts.
 */
import type { IncomingMessage, Server as HttpServer } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocket, WebSocketServer, type RawData } from 'ws';
import type { ChatMessageRecord, DaemonServiceFacade } from '../contracts.ts';
import {
  collectEffectiveAllowedDomains,
  isAllowedRequestHost,
  resolveRemoteAccessSettings,
} from '../http/remote-access-guard.ts';
import {
  FEDERATION_WS_PATH,
  FederationEnvelopeSchema,
  type AgentProgressEnvelope,
  type AgentReplyEnvelope,
  type FederationEnvelope,
  type FederationMountedAgentSummary,
  type FederationPeerSummary,
  type FederationSyncedMessage,
  type HelloEnvelope,
  type MessageSubmitEnvelope,
} from './federation-protocol.ts';
import type { FederatedRoomRecord, FederationStore } from './federation-store.ts';
import { deriveNodeId, EnvelopeVerifier, type NodeIdentityStore } from './node-identity.ts';

const WILDCARD_BIND_HOSTS = new Set(['0.0.0.0', '::']);
const HANDSHAKE_TIMEOUT_MS = 10_000;

export interface FederationGatewayHandlers {
  readonly getMessagesAfterSeq?: (conversationId: string, afterSeq: number) => FederationSyncedMessage[];
  readonly onMessageSubmit?: (ctx: {
    readonly room: FederatedRoomRecord;
    readonly peer: FederationPeerSummary;
    readonly envelope: MessageSubmitEnvelope;
  }) => Promise<void> | void;
  readonly onAgentProgress?: (ctx: {
    readonly room: FederatedRoomRecord;
    readonly peer: FederationPeerSummary;
    readonly envelope: AgentProgressEnvelope;
  }) => Promise<void> | void;
  readonly onAgentReply?: (ctx: {
    readonly room: FederatedRoomRecord;
    readonly peer: FederationPeerSummary;
    readonly envelope: AgentReplyEnvelope;
  }) => Promise<void> | void;
  readonly onRosterChanged?: (roomId: string) => void;
}

export interface FederationWsGatewayOptions {
  readonly facade: DaemonServiceFacade;
  readonly bindHost: string;
  readonly identityStore: NodeIdentityStore;
  readonly federationStore: FederationStore;
  readonly verifier?: EnvelopeVerifier;
  readonly handlers?: FederationGatewayHandlers;
}

interface ActivePeerSession {
  readonly roomId: string;
  readonly peerNodeId: string;
  readonly publicKeyPem: string;
  readonly ws: WebSocket;
}

function rejectUpgrade(socket: Duplex, status: number, reason: string, message: string): void {
  const body = JSON.stringify({ ok: false, error: { code: reason, message } });
  const response = `HTTP/1.1 ${status} ${reason}\r\nContent-Type: application/json; charset=utf-8\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`;
  try { socket.write(response); } finally { socket.destroy(); }
}

function rawDataToString(raw: RawData): string {
  if (typeof raw === 'string') return raw;
  if (Buffer.isBuffer(raw)) return raw.toString('utf8');
  if (Array.isArray(raw)) return Buffer.concat(raw).toString('utf8');
  return Buffer.from(raw).toString('utf8');
}

function parseEnvelope(raw: RawData): FederationEnvelope | null {
  try {
    const parsed = JSON.parse(rawDataToString(raw)) as unknown;
    const res = FederationEnvelopeSchema.safeParse(parsed);
    return res.success ? res.data : null;
  } catch {
    return null;
  }
}

function sendSignedEnvelope(
  ws: WebSocket,
  identityStore: NodeIdentityStore,
  type: string,
  fields: Record<string, unknown>,
): boolean {
  if (ws.readyState !== WebSocket.OPEN) return false;
  ws.send(JSON.stringify(identityStore.createSignedEnvelope(type, fields)));
  return true;
}

function mapChatRecordToSynced(msg: ChatMessageRecord): FederationSyncedMessage {
  return {
    id: msg.id,
    streamSeq: msg.streamSeq,
    conversationId: msg.conversationId,
    threadId: msg.threadId,
    senderKind: msg.senderKind,
    senderId: msg.senderId,
    content: msg.content,
    mentions: [...msg.mentions],
    ...(msg.clientMsgId ? { clientMsgId: msg.clientMsgId } : {}),
    createdAt: msg.createdAt,
    ...(msg.meta ? { meta: msg.meta } : {}),
  };
}

function defaultGetMessagesAfterSeq(facade: DaemonServiceFacade, conversationId: string, afterSeq: number): FederationSyncedMessage[] {
  try {
    return facade
      .listMessages({ conversationId })
      .filter((m) => m.streamSeq > afterSeq)
      .map(mapChatRecordToSynced);
  } catch {
    return [];
  }
}

function isAllowedUpgradeHost(req: IncomingMessage, facade: DaemonServiceFacade, bindHost: string): boolean {
  const remoteAccess = resolveRemoteAccessSettings(facade);
  const allowedDomains = collectEffectiveAllowedDomains(remoteAccess);
  const allowPrivateIps = WILDCARD_BIND_HOSTS.has(remoteAccess.bindHost) || WILDCARD_BIND_HOSTS.has(bindHost);
  return isAllowedRequestHost(req, allowedDomains, { allowPrivateIps });
}

function syncHelloMountedPartners(
  store: FederationStore,
  msg: HelloEnvelope,
): void {
  if (msg.mountedPartners === undefined) return;
  store.unmountAgentsByOwner(msg.roomId, msg.senderNodeId);
  if (msg.mountedPartners.length > 0) {
    store.upsertMountedAgents(msg.roomId, msg.senderNodeId, msg.mountedPartners);
  }
}

function authenticatePeerRegistration(
  store: FederationStore,
  msg: HelloEnvelope,
): { readonly ok: true; readonly peer: FederationPeerSummary } | { readonly ok: false; readonly code: string; readonly message: string } {
  const existing = store.getPeer(msg.roomId, msg.senderNodeId);
  if (existing?.status === 'kicked') {
    return { ok: false, code: 'PEER_KICKED', message: 'Peer has been kicked from this room.' };
  }
  if (msg.inviteSecret) {
    const redeemed = store.redeemInvite(msg.roomId, msg.inviteSecret);
    if (!redeemed.ok) return redeemed;
    const peer = store.upsertPeer({
      roomId: msg.roomId,
      peerNodeId: msg.senderNodeId,
      displayName: msg.senderDisplayName,
      nodeAlias: msg.senderNodeAlias,
      publicKeyPem: msg.publicKeyPem,
    });
    return { ok: true, peer };
  }
  if (!existing) {
    return { ok: false, code: 'INVITE_REQUIRED', message: 'First join requires a valid federation invite secret.' };
  }
  if (existing.publicKeyPem !== msg.publicKeyPem) {
    return { ok: false, code: 'KEY_MISMATCH', message: 'Peer public key does not match registered identity.' };
  }
  const peer = store.upsertPeer({
    roomId: msg.roomId,
    peerNodeId: msg.senderNodeId,
    displayName: msg.senderDisplayName,
    nodeAlias: msg.senderNodeAlias,
    publicKeyPem: msg.publicKeyPem,
  });
  return { ok: true, peer };
}

export class FederationWsGateway {
  readonly #facade: DaemonServiceFacade;
  readonly #bindHost: string;
  readonly #identityStore: NodeIdentityStore;
  readonly #federationStore: FederationStore;
  readonly #verifier: EnvelopeVerifier;
  readonly #wss = new WebSocketServer({ noServer: true });
  readonly #activePeers = new Map<string, ActivePeerSession>();
  #handlers: FederationGatewayHandlers;
  #attachedServer: HttpServer | undefined;

  constructor(options: FederationWsGatewayOptions) {
    this.#facade = options.facade;
    this.#bindHost = options.bindHost;
    this.#identityStore = options.identityStore;
    this.#federationStore = options.federationStore;
    this.#verifier = options.verifier ?? new EnvelopeVerifier();
    this.#handlers = options.handlers ?? {};
  }

  setHandlers(handlers: FederationGatewayHandlers): void {
    this.#handlers = { ...this.#handlers, ...handlers };
  }

  #peerKey(roomId: string, peerNodeId: string): string {
    return `${roomId}::${peerNodeId}`;
  }

  isPeerOnline(roomId: string, peerNodeId: string): boolean {
    const entry = this.#activePeers.get(this.#peerKey(roomId, peerNodeId));
    return Boolean(entry && entry.ws.readyState === WebSocket.OPEN);
  }

  getOnlinePeerNodeIds(roomId: string): string[] {
    const out: string[] = [];
    for (const entry of this.#activePeers.values()) {
      if (entry.roomId === roomId && entry.ws.readyState === WebSocket.OPEN) {
        out.push(entry.peerNodeId);
      }
    }
    return out;
  }

  sendToPeer(roomId: string, peerNodeId: string, type: string, fields: Record<string, unknown>): boolean {
    const entry = this.#activePeers.get(this.#peerKey(roomId, peerNodeId));
    if (!entry) return false;
    return sendSignedEnvelope(entry.ws, this.#identityStore, type, fields);
  }

  broadcastToRoom(roomId: string, type: string, fields: Record<string, unknown>, excludeNodeId?: string): number {
    let sent = 0;
    for (const entry of this.#activePeers.values()) {
      if (entry.roomId !== roomId || entry.peerNodeId === excludeNodeId) continue;
      if (sendSignedEnvelope(entry.ws, this.#identityStore, type, fields)) sent += 1;
    }
    return sent;
  }

  #buildAnnotatedRoster(roomId: string, hostNodeId: string): {
    readonly peers: FederationPeerSummary[];
    readonly mountedAgents: FederationMountedAgentSummary[];
  } {
    const peers = this.#federationStore.listPeers(roomId).map((p) => ({
      ...p,
      online: this.isPeerOnline(roomId, p.peerNodeId),
    }));
    const mountedAgents = this.#federationStore.listMountedAgents(roomId).map((a) => ({
      ...a,
      online: a.ownerNodeId === hostNodeId || this.isPeerOnline(roomId, a.ownerNodeId),
    }));
    return { peers, mountedAgents };
  }

  broadcastRosterDelta(roomId: string, excludeNodeId?: string): void {
    const room = this.#federationStore.getRoomByRoomId(roomId);
    if (!room) return;
    const { peers, mountedAgents } = this.#buildAnnotatedRoster(roomId, room.hostNodeId);
    const messages = this.#readMessagesAfterSeq(room.conversationId, Number.MAX_SAFE_INTEGER);
    const latestSeq = messages.reduce((acc, m) => Math.max(acc, m.streamSeq), 0);
    this.broadcastToRoom(roomId, 'sync_delta', {
      roomId,
      conversationId: room.conversationId,
      latestSeq,
      messages: [],
      peers,
      mountedAgents,
    }, excludeNodeId);
  }

  kickPeer(roomId: string, peerNodeId: string, reason = 'Removed by room host.'): { readonly kicked: boolean; readonly removedAgents: number } {
    const result = this.#federationStore.kickPeer(roomId, peerNodeId);
    const key = this.#peerKey(roomId, peerNodeId);
    const active = this.#activePeers.get(key);
    if (active) {
      sendSignedEnvelope(active.ws, this.#identityStore, 'peer_kicked', { roomId, targetNodeId: peerNodeId, reason });
      this.#activePeers.delete(key);
      try { active.ws.close(1008, reason); } catch { /* ignore */ }
    }
    this.broadcastRosterDelta(roomId);
    this.#handlers.onRosterChanged?.(roomId);
    return result;
  }

  #readMessagesAfterSeq(conversationId: string, afterSeq: number): FederationSyncedMessage[] {
    if (this.#handlers.getMessagesAfterSeq) {
      return this.#handlers.getMessagesAfterSeq(conversationId, afterSeq);
    }
    return defaultGetMessagesAfterSeq(this.#facade, conversationId, afterSeq);
  }

  #verifyAndAuthenticateHello(msg: HelloEnvelope):
    | { readonly ok: true; readonly room: FederatedRoomRecord; readonly peer: FederationPeerSummary }
    | { readonly ok: false; readonly code: string; readonly message: string } {
    if (deriveNodeId(msg.publicKeyPem) !== msg.senderNodeId) {
      return { ok: false, code: 'NODE_ID_MISMATCH', message: 'senderNodeId does not match SHA-256 of publicKeyPem.' };
    }
    const sigCheck = this.#verifier.verify(msg, msg.publicKeyPem);
    if (!sigCheck.ok) return sigCheck;
    const room = this.#federationStore.getRoomByRoomId(msg.roomId);
    if (!room || room.role !== 'host') {
      return { ok: false, code: 'ROOM_NOT_FOUND', message: `Host room not found: ${msg.roomId}` };
    }
    const peerAuth = authenticatePeerRegistration(this.#federationStore, msg);
    if (!peerAuth.ok) return peerAuth;
    syncHelloMountedPartners(this.#federationStore, msg);
    return { ok: true, room, peer: peerAuth.peer };
  }

  #sendWelcomeAndSnapshot(ws: WebSocket, room: FederatedRoomRecord, peer: FederationPeerSummary, afterSeq: number): void {
    const host = this.#identityStore.getPublicIdentity();
    const missedMessages = this.#readMessagesAfterSeq(room.conversationId, afterSeq);
    const allLatest = this.#readMessagesAfterSeq(room.conversationId, 0);
    const latestSeq = allLatest.reduce((acc, m) => Math.max(acc, m.streamSeq), 0);
    sendSignedEnvelope(ws, this.#identityStore, 'hello_ack', {
      roomId: room.roomId,
      conversationId: room.conversationId,
      hostNodeId: host.nodeId,
      hostDisplayName: host.displayName,
      hostNodeAlias: host.nodeAlias,
      hostPublicKeyPem: host.publicKeyPem,
      roomTitle: room.roomTitle,
      latestSeq,
      crossNodePolicy: peer.crossNodePolicy,
    });
    const { peers, mountedAgents } = this.#buildAnnotatedRoster(room.roomId, host.nodeId);
    sendSignedEnvelope(ws, this.#identityStore, 'room_snapshot', {
      roomId: room.roomId,
      conversationId: room.conversationId,
      latestSeq,
      peers,
      mountedAgents,
      messages: missedMessages,
    });
  }

  #dispatchAuthedMessage(session: ActivePeerSession, env: FederationEnvelope): void {
    const room = this.#federationStore.getRoomByRoomId(session.roomId);
    const peer = this.#federationStore.getPeer(session.roomId, session.peerNodeId);
    if (!room || !peer || peer.status === 'kicked') {
      sendSignedEnvelope(session.ws, this.#identityStore, 'peer_kicked', { roomId: session.roomId, targetNodeId: session.peerNodeId });
      session.ws.close(1008, 'Peer is no longer active');
      return;
    }
    this.#routeSessionEnvelope(session, room, peer, env);
  }

  #routeSessionEnvelope(
    session: ActivePeerSession,
    room: FederatedRoomRecord,
    peer: FederationPeerSummary,
    env: FederationEnvelope,
  ): void {
    if (env.type === 'ping') { sendSignedEnvelope(session.ws, this.#identityStore, 'pong', { ts: env.ts }); return; }
    if (env.type === 'partner_mount') {
      this.#federationStore.upsertMountedAgents(room.roomId, peer.peerNodeId, env.partners);
      this.broadcastRosterDelta(room.roomId, peer.peerNodeId);
      this.#handlers.onRosterChanged?.(room.roomId);
      return;
    }
    if (env.type === 'partner_unmount') {
      this.#federationStore.unmountAgentsByOwner(room.roomId, peer.peerNodeId, env.partnerIds);
      this.broadcastRosterDelta(room.roomId, peer.peerNodeId);
      this.#handlers.onRosterChanged?.(room.roomId);
      return;
    }
    if (env.type === 'message_submit') void this.#handlers.onMessageSubmit?.({ room, peer, envelope: env });
    else if (env.type === 'agent_progress') void this.#handlers.onAgentProgress?.({ room, peer, envelope: env });
    else if (env.type === 'agent_reply') void this.#handlers.onAgentReply?.({ room, peer, envelope: env });
  }

  #acceptHelloFrame(ws: WebSocket, env: FederationEnvelope): ActivePeerSession | null {
    if (env.type !== 'hello') {
      sendSignedEnvelope(ws, this.#identityStore, 'error', { code: 'HELLO_REQUIRED', message: 'First frame must be hello.' });
      ws.close(1008, 'Hello required');
      return null;
    }
    const auth = this.#verifyAndAuthenticateHello(env);
    if (!auth.ok) {
      sendSignedEnvelope(ws, this.#identityStore, 'error', { code: auth.code, message: auth.message, refEnvelopeId: env.envelopeId });
      ws.close(1008, auth.message);
      return null;
    }
    const key = this.#peerKey(auth.room.roomId, auth.peer.peerNodeId);
    const prev = this.#activePeers.get(key);
    if (prev && prev.ws !== ws) {
      this.#activePeers.delete(key);
      try { prev.ws.close(1000, 'Replaced by newer peer connection'); } catch { /* ignore */ }
    }
    const session: ActivePeerSession = { roomId: auth.room.roomId, peerNodeId: auth.peer.peerNodeId, publicKeyPem: auth.peer.publicKeyPem, ws };
    this.#activePeers.set(key, session);
    this.#sendWelcomeAndSnapshot(ws, auth.room, auth.peer, env.afterSeq ?? 0);
    this.broadcastRosterDelta(auth.room.roomId, auth.peer.peerNodeId);
    this.#handlers.onRosterChanged?.(auth.room.roomId);
    return session;
  }

  #processAuthenticatedFrame(session: ActivePeerSession, env: FederationEnvelope): void {
    if (env.senderNodeId !== session.peerNodeId) {
      sendSignedEnvelope(session.ws, this.#identityStore, 'error', { code: 'SENDER_MISMATCH', message: 'senderNodeId mismatch.', refEnvelopeId: env.envelopeId });
      return;
    }
    const sigCheck = this.#verifier.verify(env, session.publicKeyPem);
    if (!sigCheck.ok) {
      sendSignedEnvelope(session.ws, this.#identityStore, 'error', { code: sigCheck.code, message: sigCheck.message, refEnvelopeId: env.envelopeId });
      return;
    }
    this.#dispatchAuthedMessage(session, env);
  }

  #handleSocketConnection(ws: WebSocket): void {
    let session: ActivePeerSession | null = null;
    const handshakeTimer = setTimeout(() => {
      if (!session && ws.readyState === WebSocket.OPEN) {
        sendSignedEnvelope(ws, this.#identityStore, 'error', { code: 'HANDSHAKE_TIMEOUT', message: 'Expected hello envelope.' });
        ws.close(1008, 'Handshake timeout');
      }
    }, HANDSHAKE_TIMEOUT_MS);
    handshakeTimer.unref();

    ws.on('message', (raw) => {
      const env = parseEnvelope(raw);
      if (!env) {
        sendSignedEnvelope(ws, this.#identityStore, 'error', { code: 'INVALID_ENVELOPE', message: 'Malformed federation envelope.' });
        return;
      }
      if (!session) {
        clearTimeout(handshakeTimer);
        session = this.#acceptHelloFrame(ws, env);
        return;
      }
      this.#processAuthenticatedFrame(session, env);
    });

    const cleanup = (): void => {
      clearTimeout(handshakeTimer);
      if (!session) return;
      const key = this.#peerKey(session.roomId, session.peerNodeId);
      if (this.#activePeers.get(key)?.ws === ws) {
        this.#activePeers.delete(key);
        this.broadcastRosterDelta(session.roomId, session.peerNodeId);
        this.#handlers.onRosterChanged?.(session.roomId);
      }
    };
    ws.once('close', cleanup);
    ws.once('error', cleanup);
  }

  readonly #handleUpgrade = (req: IncomingMessage, socket: Duplex, head: Buffer): void => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (url.pathname !== FEDERATION_WS_PATH) return;
    if (!isAllowedUpgradeHost(req, this.#facade, this.#bindHost)) {
      rejectUpgrade(socket, 403, 'FORBIDDEN_HOST', 'Forbidden Host header on federation WebSocket upgrade.');
      return;
    }
    this.#wss.handleUpgrade(req, socket, head, (ws) => this.#handleSocketConnection(ws));
  };

  attachUpgrade(httpServer: HttpServer): void {
    this.#attachedServer = httpServer;
    httpServer.on('upgrade', this.#handleUpgrade);
  }

  dispose(): void {
    if (this.#attachedServer) {
      this.#attachedServer.off('upgrade', this.#handleUpgrade);
      this.#attachedServer = undefined;
    }
    for (const entry of this.#activePeers.values()) {
      try { entry.ws.terminate(); } catch { /* ignore */ }
    }
    this.#activePeers.clear();
    this.#wss.close();
  }
}
