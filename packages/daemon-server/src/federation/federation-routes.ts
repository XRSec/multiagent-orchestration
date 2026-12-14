/**
 * Purpose: HTTP REST routes and lifecycle attachment for federation identity, invites, join, peers, and mounting.
 * Context: Exposes /api/federation/* routes and /api/federation/ws upgrade attachment without bloating daemon-http-server.ts.
 * Exports/Usage: Export createFederationHttpAttachment, getFederationAttachmentForFacade, and attachment option/result types.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true), zod, node:sqlite, ../contracts.ts, ./federation-*.ts.
 */
import type { IncomingMessage, Server as HttpServer } from 'node:http';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import type { DaemonServiceFacade, RegisteredPartnerRecord } from '../contracts.ts';
import type { HttpRouteHelpers, RouteDef } from '../http/settings-partner-routes.ts';
import { FederationPeerManager, type PeerConnectionStatus } from './federation-peer-client.ts';
import {
  buildFederationInviteUrl, CrossNodePolicySchema, encodeFederationInvite,
  type FederationMountedAgentSummary, type FederationPeerSummary, type MountedPartnerDescriptor,
} from './federation-protocol.ts';
import { FederationService } from './federation-service.ts';
import { FederationStore, type FederatedRoomRecord } from './federation-store.ts';
import { FederationWsGateway } from './federation-ws-gateway.ts';
import { NodeIdentityStore } from './node-identity.ts';

export interface FederationHttpAttachmentOptions {
  readonly facade: DaemonServiceFacade; readonly routeHelpers: HttpRouteHelpers; readonly bindHost: string;
  readonly stateDir?: string; readonly getBaseUrl?: () => string | undefined;
  readonly minBackoffMs?: number; readonly maxBackoffMs?: number;
}

export interface FederationHttpAttachment {
  readonly routes: RouteDef[];
  readonly identityStore: NodeIdentityStore;
  readonly federationStore: FederationStore;
  readonly gateway: FederationWsGateway;
  readonly peerManager: FederationPeerManager;
  readonly service: FederationService;
  attachUpgrade(httpServer: HttpServer): void;
  dispose(): void;
}

interface AttachmentContext {
  readonly facade: DaemonServiceFacade;
  readonly identityStore: NodeIdentityStore;
  readonly federationStore: FederationStore;
  readonly gateway: FederationWsGateway;
  readonly peerManager: FederationPeerManager;
  readonly getBaseUrl?: () => string | undefined;
}

type FacadeWithDb = DaemonServiceFacade & { readonly store?: { readonly db?: DatabaseSync } };
const FACADE_ATTACHMENTS = new WeakMap<DaemonServiceFacade, FederationHttpAttachment>();

export function getFederationAttachmentForFacade(facade: DaemonServiceFacade): FederationHttpAttachment | undefined {
  return FACADE_ATTACHMENTS.get(facade);
}

const UpdateIdentityBodySchema = z.object({
  displayName: z.string().trim().min(1).max(64).optional(),
  nodeAlias: z.string().trim().min(1).max(32).optional(),
});

const CreateInviteBodySchema = z.object({
  conversationId: z.string().min(1),
  label: z.string().trim().min(1).max(120).optional(),
  maxUses: z.number().int().min(1).max(1000).optional(),
  ttlMs: z.number().int().min(1_000).max(365 * 24 * 60 * 60 * 1000).optional(),
  hostUrl: z.string().url().optional(),
});

const JoinRoomBodySchema = z.object({
  invite: z.string().min(1).optional(),
  inviteToken: z.string().min(1).optional(),
  inviteUrl: z.string().min(1).optional(),
  mountPartnerIds: z.array(z.string().min(1)).max(32).optional(),
  trustPolicy: CrossNodePolicySchema.optional(),
  cwd: z.string().trim().min(1).optional(),
}).refine((d) => Boolean(d.invite || d.inviteToken || d.inviteUrl), {
  message: 'Request must provide "invite", "inviteToken", or "inviteUrl".',
});

const MountPartnersBodySchema = z.object({ partnerIds: z.array(z.string().min(1)).max(32) });
const UpdateTrustPolicyBodySchema = z.object({ peerNodeId: z.string().min(1).optional(), policy: CrossNodePolicySchema });

const httpErr = (status: number, code: string, message: string): Error => Object.assign(new Error(message), { status, code });

function resolveSharedDb(facade: DaemonServiceFacade): DatabaseSync | undefined {
  const db = (facade as FacadeWithDb).store?.db;
  return db && db.isOpen ? db : undefined;
}

function resolveHostBaseUrl(facade: DaemonServiceFacade, explicitUrl: string | undefined, getBaseUrl?: () => string | undefined): string {
  if (explicitUrl?.trim()) return explicitUrl.trim().replace(/\/+$/, '');
  try {
    const pub = facade.getSettings().remoteAccess?.publicBaseUrl?.trim();
    if (pub) return pub.replace(/\/+$/, '');
  } catch { /* ignore */ }
  const bound = getBaseUrl?.()?.trim();
  if (bound) return bound.replace(/\/+$/, '');
  try { return `http://127.0.0.1:${facade.getHealth().listenPort ?? 3000}`; } catch { return 'http://127.0.0.1:3000'; }
}

function toDescriptorMap(partners: readonly RegisteredPartnerRecord[]): Map<string, MountedPartnerDescriptor> {
  return new Map(partners.map((p) => [p.partnerId, {
    partnerId: p.partnerId, name: p.name, description: p.description, avatar: p.avatar ?? null, avatarColor: p.avatarColor ?? null,
  }]));
}

function resolveSelectedDescriptors(facade: DaemonServiceFacade, partnerIds: readonly string[]): MountedPartnerDescriptor[] {
  const byId = toDescriptorMap(facade.listPartners());
  return partnerIds.map((id) => {
    const desc = byId.get(id);
    if (!desc) throw httpErr(400, 'PARTNER_NOT_FOUND', `Local partner not found: ${id}`);
    return desc;
  });
}

function seedHostMemberAgents(facade: DaemonServiceFacade, store: FederationStore, room: FederatedRoomRecord, hostNodeId: string): void {
  if (store.listMountedAgents(room.roomId).some((a) => a.ownerNodeId === hostNodeId)) return;
  const conv = facade.getConversation(room.conversationId);
  if (!conv || conv.members.length === 0) return;
  const byId = toDescriptorMap(facade.listPartners());
  const descriptors = conv.members.map((m) => byId.get(m.partnerId) ?? { partnerId: m.partnerId, name: m.partnerId });
  store.upsertMountedAgents(room.roomId, hostNodeId, descriptors);
}

function requireRoomByConversation(store: FederationStore, convId: string): FederatedRoomRecord {
  const room = store.getRoomByConversationId(convId);
  if (!room) throw httpErr(404, 'FEDERATION_ROOM_NOT_FOUND', `Federated room not found for conversation: ${convId}`);
  return room;
}

async function handleCreateInvite(ctx: AttachmentContext, req: IncomingMessage, helpers: HttpRouteHelpers) {
  const body = helpers.parseSchema(CreateInviteBodySchema, await helpers.readJsonBody(req));
  const conv = ctx.facade.getConversation(body.conversationId);
  if (!conv) throw httpErr(404, 'NOT_FOUND', `Conversation not found: ${body.conversationId}`);
  const id = ctx.identityStore.getPublicIdentity();
  const room = ctx.federationStore.ensureHostRoom({
    conversationId: body.conversationId, hostNodeId: id.nodeId, hostPublicKeyPem: id.publicKeyPem,
    hostDisplayName: id.displayName, hostNodeAlias: id.nodeAlias, roomTitle: conv.title,
  });
  seedHostMemberAgents(ctx.facade, ctx.federationStore, room, id.nodeId);
  const { invite, secret } = ctx.federationStore.createInvite({
    roomId: room.roomId, conversationId: body.conversationId, label: body.label, maxUses: body.maxUses, ttlMs: body.ttlMs,
  });
  const hostUrl = resolveHostBaseUrl(ctx.facade, body.hostUrl, ctx.getBaseUrl);
  const inviteToken = encodeFederationInvite({
    v: 1, roomId: room.roomId, conversationId: body.conversationId, roomTitle: conv.title, hostUrl,
    hostNodeId: id.nodeId, hostDisplayName: id.displayName, hostPublicKeyPem: id.publicKeyPem,
    inviteSecret: secret, expiresAt: invite.expiresAt,
  });
  return { invite, inviteToken, inviteUrl: buildFederationInviteUrl(hostUrl, inviteToken), room };
}

function buildRoomStatePayload(room: FederatedRoomRecord | undefined, ctx: AttachmentContext): {
  readonly federated: boolean; readonly room: FederatedRoomRecord | null;
  readonly peers: readonly FederationPeerSummary[]; readonly mountedAgents: readonly FederationMountedAgentSummary[];
  readonly connectionStatus: PeerConnectionStatus | null;
} {
  if (!room) return { federated: false, room: null, peers: [], mountedAgents: [], connectionStatus: null };
  const id = ctx.identityStore.getPublicIdentity();
  if (room.role === 'host') {
    const peers = ctx.federationStore.listPeers(room.roomId).map((p) => ({ ...p, online: ctx.gateway.isPeerOnline(room.roomId, p.peerNodeId) }));
    const mountedAgents = ctx.federationStore.listMountedAgents(room.roomId).map((a) => ({
      ...a, online: a.ownerNodeId === id.nodeId || ctx.gateway.isPeerOnline(room.roomId, a.ownerNodeId),
    }));
    return { federated: true, room, peers, mountedAgents, connectionStatus: null };
  }
  const connectionStatus = ctx.peerManager.getStatusForRoom(room.roomId);
  return {
    federated: true, room, peers: connectionStatus?.peers ?? [],
    mountedAgents: connectionStatus?.mountedAgents ?? ctx.federationStore.listMountedAgents(room.roomId), connectionStatus,
  };
}

function handleRemovePeer(ctx: AttachmentContext, convId: string, peerNodeId: string): unknown {
  const room = requireRoomByConversation(ctx.federationStore, convId);
  if (room.role === 'peer') {
    const selfId = ctx.identityStore.getPublicIdentity().nodeId;
    if (peerNodeId === selfId || peerNodeId === 'self') {
      ctx.peerManager.disconnectRoom(room.roomId);
      return { left: true, roomId: room.roomId };
    }
    throw httpErr(403, 'ONLY_HOST_CAN_KICK', 'Only the room host can kick peers.');
  }
  const kicked = ctx.gateway.kickPeer(room.roomId, peerNodeId);
  if (!kicked.kicked) throw httpErr(404, 'PEER_NOT_FOUND', `Peer ${peerNodeId} not found in room.`);
  return kicked;
}

async function handleMountPartners(ctx: AttachmentContext, convId: string, req: IncomingMessage, helpers: HttpRouteHelpers) {
  const room = requireRoomByConversation(ctx.federationStore, convId);
  const body = helpers.parseSchema(MountPartnersBodySchema, await helpers.readJsonBody(req));
  const descriptors = resolveSelectedDescriptors(ctx.facade, body.partnerIds);
  const selfId = ctx.identityStore.getPublicIdentity().nodeId;
  ctx.federationStore.unmountAgentsByOwner(room.roomId, selfId);
  if (descriptors.length > 0) ctx.federationStore.upsertMountedAgents(room.roomId, selfId, descriptors);
  if (room.role === 'peer') {
    const client = ctx.peerManager.getClientByRoomId(room.roomId) ?? ctx.peerManager.reconnectRoom(room);
    client.syncMountedPartners(descriptors);
  } else {
    ctx.gateway.broadcastRosterDelta(room.roomId);
  }
  return { roomId: room.roomId, mountedAgents: ctx.federationStore.listMountedAgents(room.roomId) };
}

async function handleTrustPolicy(ctx: AttachmentContext, convId: string, req: IncomingMessage, helpers: HttpRouteHelpers) {
  const room = requireRoomByConversation(ctx.federationStore, convId);
  const body = helpers.parseSchema(UpdateTrustPolicyBodySchema, await helpers.readJsonBody(req));
  if (room.role === 'peer') return ctx.federationStore.updateRoomTrustPolicy(room.roomId, body.policy);
  if (!body.peerNodeId) throw httpErr(400, 'BAD_REQUEST', 'Host trust-policy update requires "peerNodeId".');
  const updatedPeer = ctx.federationStore.updatePeerPolicy(room.roomId, body.peerNodeId, body.policy);
  ctx.gateway.broadcastRosterDelta(room.roomId);
  return updatedPeer;
}

function buildFederationRoutes(ctx: AttachmentContext, helpers: HttpRouteHelpers): RouteDef[] {
  const { route, sendJson, readJsonBody, parseSchema } = helpers;
  return [
    route('GET', '/api/federation/identity', ({ res }) => sendJson(res, 200, { ok: true, data: ctx.identityStore.getPublicIdentity() })),
    route('PUT', '/api/federation/identity', async ({ req, res }) => {
      const body = parseSchema(UpdateIdentityBodySchema, await readJsonBody(req));
      sendJson(res, 200, { ok: true, data: ctx.identityStore.updateIdentity(body) });
    }),
    route('POST', '/api/federation/invites', async ({ req, res }) => sendJson(res, 201, { ok: true, data: await handleCreateInvite(ctx, req, helpers) })),
    route('GET', '/api/federation/invites', ({ res, url }) => {
      const convId = url.searchParams.get('conversationId')?.trim();
      const roomId = convId ? ctx.federationStore.getRoomByConversationId(convId)?.roomId : url.searchParams.get('roomId')?.trim();
      const data = convId && !roomId ? [] : ctx.federationStore.listInvites(roomId || undefined);
      sendJson(res, 200, { ok: true, data });
    }),
    route('DELETE', '/api/federation/invites/:inviteId', ({ res }, params) => {
      if (!ctx.federationStore.revokeInvite(params.inviteId)) throw httpErr(404, 'INVITE_NOT_FOUND', `Federation invite not found: ${params.inviteId}`);
      sendJson(res, 200, { ok: true, data: { revoked: true, inviteId: params.inviteId } });
    }),
    route('POST', '/api/federation/join', async ({ req, res }) => {
      const body = parseSchema(JoinRoomBodySchema, await readJsonBody(req));
      const data = await ctx.peerManager.joinRoom({ inviteTokenOrUrl: (body.invite ?? body.inviteToken ?? body.inviteUrl)!, mountPartnerIds: body.mountPartnerIds, trustPolicy: body.trustPolicy, cwd: body.cwd });
      sendJson(res, 200, { ok: true, data });
    }),
    route('GET', '/api/federation/rooms/:convId', ({ res }, params) => sendJson(res, 200, { ok: true, data: buildRoomStatePayload(ctx.federationStore.getRoomByConversationId(params.convId), ctx) })),
    route('DELETE', '/api/federation/rooms/:convId/peers/:peerNodeId', ({ res }, params) => sendJson(res, 200, { ok: true, data: handleRemovePeer(ctx, params.convId, params.peerNodeId) })),
    route('POST', '/api/federation/rooms/:convId/mount-partners', async ({ req, res }, params) => sendJson(res, 200, { ok: true, data: await handleMountPartners(ctx, params.convId, req, helpers) })),
    route('PUT', '/api/federation/rooms/:convId/trust-policy', async ({ req, res }, params) => sendJson(res, 200, { ok: true, data: await handleTrustPolicy(ctx, params.convId, req, helpers) })),
  ];
}

export function createFederationHttpAttachment(options: FederationHttpAttachmentOptions): FederationHttpAttachment {
  const sharedDb = resolveSharedDb(options.facade);
  const identityStore = new NodeIdentityStore({ stateDir: options.stateDir });
  const federationStore = new FederationStore({ db: sharedDb, stateDir: sharedDb ? undefined : options.stateDir });
  const gateway = new FederationWsGateway({ facade: options.facade, bindHost: options.bindHost, identityStore, federationStore });
  const peerManager = new FederationPeerManager({
    facade: options.facade, identityStore, federationStore, stateDir: options.stateDir,
    minBackoffMs: options.minBackoffMs, maxBackoffMs: options.maxBackoffMs,
  });
  const ctx: AttachmentContext = { facade: options.facade, identityStore, federationStore, gateway, peerManager, getBaseUrl: options.getBaseUrl };
  const service = new FederationService({ facade: options.facade, identityStore, federationStore, gateway, peerManager }).wire();
  const attachment: FederationHttpAttachment = {
    routes: buildFederationRoutes(ctx, options.routeHelpers),
    identityStore,
    federationStore,
    gateway,
    peerManager,
    service,
    attachUpgrade(httpServer) { gateway.attachUpgrade(httpServer); },
    dispose() {
      service.dispose();
      peerManager.disposeAll();
      gateway.dispose();
      federationStore.close();
      FACADE_ATTACHMENTS.delete(options.facade);
    },
  };
  FACADE_ATTACHMENTS.set(options.facade, attachment);
  return attachment;
}
