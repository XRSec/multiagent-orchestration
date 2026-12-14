/**
 * Purpose: Bidirectional Host<->Peer federation orchestration for message relay, remote agent wakes, progress, and idempotent replies.
 * Context: Bridges FederationWsGateway, FederationPeerManager, and DaemonServiceFacade without bloating hotspot orchestrator files.
 * Exports/Usage: Export FederationService, getFederationServiceForFacade, getFederationServiceForStore, registerPartnerMentionRelayForStore.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true), node:crypto, ../contracts.ts, ./federated-routing.ts, ./cross-node-permission-guard.ts.
 */
import { randomUUID } from 'node:crypto';
import type { ChatMessageRecord, ConversationMemberRecord, ConversationRecord, DaemonServiceFacade, DaemonStreamEnvelope, MessageDispatchResult, RegisteredPartnerRecord } from '../contracts.ts';
import { buildScopeKey, type DaemonSqliteStore } from '../db/sqlite-store.ts';
import { crossNodeTurnRegistry, enforceCrossNodePolicyOnPendingTicket, resolveEffectiveCrossNodePermissionPolicy, type EffectiveCrossNodePermissionPolicy } from './cross-node-permission-guard.ts';
import {
  buildFederatedActorMeta, buildFederatedGroupRosterBlock, emitSanitizedRemoteProgressEvents,
  injectFederatedRosterAfterCacheBoundary, mapChatRecordToSyncedMessage, mirrorFederatedMessagesToPeerStore,
  persistHostMessageViaBridge, resolveFederatedMentionTargets, sanitizeFederationProcessSummary, trackBoundedId,
  type FederatedMentionResolution, type FederatedRemoteTarget, type MirrorStoreBridge,
} from './federated-routing.ts';
import type { FederationPeerManager } from './federation-peer-client.ts';
import type {
  AgentProgressEnvelope, AgentReplyEnvelope, AgentWakeEnvelope, FederationMountedAgentSummary,
  FederationPeerSummary, FederationProcessSummary, FederationSyncedMessage, MessageSubmitEnvelope,
} from './federation-protocol.ts';
import type { FederatedRoomRecord, FederationStore } from './federation-store.ts';
import type { FederationWsGateway } from './federation-ws-gateway.ts';
import type { NodeIdentityStore } from './node-identity.ts';

export const FEDERATION_DEFAULT_MAX_HOPS = 2;

export interface LocalAgentWakeExecutionInput {
  readonly room: FederatedRoomRecord; readonly wake: AgentWakeEnvelope;
  readonly effectivePolicy: EffectiveCrossNodePermissionPolicy; readonly rosterBlock: string;
  readonly reportProgress: (update: { status: 'running' | 'streaming'; textDelta?: string; processSummary?: FederationProcessSummary }) => void;
}
export interface LocalAgentWakeExecutionResult { readonly replyText: string; readonly processSummary?: FederationProcessSummary; readonly error?: string; }
export interface FederationServiceOptions {
  readonly facade: DaemonServiceFacade; readonly identityStore: NodeIdentityStore; readonly federationStore: FederationStore;
  readonly gateway?: FederationWsGateway; readonly peerManager: FederationPeerManager; readonly maxHops?: number;
  readonly executeLocalAgentWake?: (input: LocalAgentWakeExecutionInput) => Promise<LocalAgentWakeExecutionResult>;
}
export interface HostPostRoutingPlan { readonly room: FederatedRoomRecord; readonly federated: FederatedMentionResolution; readonly suppressFallbackLocalWake: boolean; }
export interface PartnerMentionRelayBridge {
  relayFromRemoteAgent(input: {
    readonly conversationId: string; readonly threadId: string | null; readonly fromPartnerId: string; readonly fromLabel: string;
    readonly replyText: string; readonly currentHop: number; readonly targetPartnerIds: readonly string[];
    readonly callerNodeId: string; readonly callerDisplayName: string; readonly callerNodeAlias?: string;
    readonly peerTrustPolicy: FederationPeerSummary['crossNodePolicy'];
  }): Promise<string[]>;
}

interface PendingDispatchMeta { readonly roomId: string; readonly conversationId: string; readonly partnerId: string; readonly ownerNodeId: string; readonly hopCount: number; }
interface FacadeInternals {
  readonly store?: DaemonSqliteStore;
  readonly coordinator?: {
    readonly appendChatMessage?: (input: { conversationId: string; threadId?: string | null; senderKind: 'user' | 'partner' | 'system'; senderId: string; content: string; mentions?: string[]; clientMsgId?: string; turnId?: string; meta?: Record<string, unknown> }) => { message: ChatMessageRecord; deduplicated: boolean };
    readonly broadcastMessageCreated?: (message: ChatMessageRecord) => DaemonStreamEnvelope;
    readonly emitStreamEvent?: (input: { conversationId?: string; threadId?: string | null; timestamp?: string; payload: Record<string, unknown> }) => DaemonStreamEnvelope;
  };
  readonly sessionPool?: {
    readonly dispatchAndWait?: (input: Record<string, unknown>) => Promise<{ replyText: string; suppressedNoReply?: boolean }>;
    readonly listConversationSessions?: (convId: string) => ReadonlyArray<{ scopeKey: string; partnerId: string; handle: { updateSessionConfig: (p: Record<string, unknown>) => Promise<void> } }>;
  };
}

const FACADE_SERVICES = new WeakMap<DaemonServiceFacade, FederationService>();
const STORE_SERVICES = new WeakMap<object, FederationService>();
const STORE_RELAYS = new WeakMap<object, PartnerMentionRelayBridge>();

export const getFederationServiceForFacade = (facade: DaemonServiceFacade): FederationService | undefined => FACADE_SERVICES.get(facade);
export const getFederationServiceForStore = (store: object | undefined): FederationService | undefined => (store ? STORE_SERVICES.get(store) : undefined);
export const registerPartnerMentionRelayForStore = (store: object, relay: PartnerMentionRelayBridge): void => { STORE_RELAYS.set(store, relay); };

export class FederationService {
  readonly #facade: DaemonServiceFacade;
  readonly #identityStore: NodeIdentityStore;
  readonly #federationStore: FederationStore;
  readonly #gateway: FederationWsGateway | undefined;
  readonly #peerManager: FederationPeerManager;
  readonly #maxHops: number;
  readonly #executeLocalAgentWake?: FederationServiceOptions['executeLocalAgentWake'];
  readonly #seenReplyDispatchIds = new Set<string>();
  readonly #broadcastedMsgIds = new Set<string>();
  readonly #locallyHandledDispatchIds = new Set<string>();
  readonly #pendingDispatches = new Map<string, PendingDispatchMeta>();
  readonly #activePeerPolicies = new Map<string, EffectiveCrossNodePermissionPolicy>();
  readonly #activeLocalWakeDispatchByScope = new Map<string, string>();
  #unsubscribeStream: (() => void) | undefined;

  constructor(options: FederationServiceOptions) {
    this.#facade = options.facade; this.#identityStore = options.identityStore; this.#federationStore = options.federationStore;
    this.#gateway = options.gateway; this.#peerManager = options.peerManager;
    this.#maxHops = Math.max(0, Math.floor(options.maxHops ?? FEDERATION_DEFAULT_MAX_HOPS));
    this.#executeLocalAgentWake = options.executeLocalAgentWake;
    FACADE_SERVICES.set(this.#facade, this);
    const store = (this.#facade as unknown as FacadeInternals).store;
    if (store) STORE_SERVICES.set(store, this);
  }

  wire(): this {
    this.#gateway?.setHandlers({
      onMessageSubmit: (ctx) => this.handleInboundMessageSubmit(ctx),
      onAgentProgress: (ctx) => this.handleInboundAgentProgress(ctx),
      onAgentReply: (ctx) => this.handleInboundAgentReply(ctx),
    });
    this.#peerManager.setHandlers({
      onRoomSnapshot: (env) => this.#mirrorMessages(env.roomId, env.messages, env.latestSeq),
      onSyncDelta: (env) => this.#mirrorMessages(env.roomId, env.messages, env.latestSeq),
      onMessageBroadcast: (env) => this.#mirrorMessages(env.roomId, [env.message], env.message.streamSeq),
      onAgentWake: (env) => this.handleInboundAgentWake(env),
    });
    if (!this.#unsubscribeStream && typeof this.#facade.subscribeStream === 'function') {
      try {
        const unsub = this.#facade.subscribeStream((env) => this.#onLocalStreamEnvelope(env));
        this.#unsubscribeStream = typeof unsub === 'function' ? unsub : undefined;
      } catch {
        this.#unsubscribeStream = undefined;
      }
    }
    return this;
  }

  dispose(): void {
    if (typeof this.#unsubscribeStream === 'function') this.#unsubscribeStream();
    this.#unsubscribeStream = undefined;
    this.#pendingDispatches.clear(); this.#activePeerPolicies.clear(); this.#activeLocalWakeDispatchByScope.clear();
    FACADE_SERVICES.delete(this.#facade);
    const store = (this.#facade as unknown as FacadeInternals).store;
    if (store) STORE_SERVICES.delete(store);
  }

  hasActiveFederationRoom(conversationId: string): boolean { return Boolean(this.#federationStore.getRoomByConversationId(conversationId)); }

  #buildAnnotatedMembers(roomId: string, conv: ConversationRecord | undefined) {
    const id = this.#identityStore.getPublicIdentity();
    const partners = this.#facade.listPartners();
    const partnerMap = new Map(partners.map((p) => [p.partnerId, p]));
    const localMembers = (conv?.members ?? []).map((m) => ({ partnerId: m.partnerId, name: partnerMap.get(m.partnerId)?.name ?? m.partnerId, role: m.role }));
    const peers: FederationPeerSummary[] = this.#federationStore.listPeers(roomId).map((p) => ({ ...p, online: this.#gateway?.isPeerOnline(roomId, p.peerNodeId) ?? false }));
    const remoteAgents: FederationMountedAgentSummary[] = this.#federationStore.listMountedAgents(roomId).map((a) => ({
      ...a, online: a.ownerNodeId === id.nodeId || (this.#gateway?.isPeerOnline(roomId, a.ownerNodeId) ?? false),
    }));
    return { localMembers, partners, remoteAgents, peers };
  }

  buildFederatedRosterForConversation(conversationId: string): string {
    const room = this.#federationStore.getRoomByConversationId(conversationId);
    if (!room) return '';
    const id = this.#identityStore.getPublicIdentity();
    if (room.role === 'host') {
      const state = this.#buildAnnotatedMembers(room.roomId, this.#facade.getConversation(conversationId));
      return buildFederatedGroupRosterBlock({ localNodeId: id.nodeId, localNodeAlias: id.nodeAlias, localDisplayName: id.displayName, ...state });
    }
    const status = this.#peerManager.getStatusForRoom(room.roomId);
    const partners = this.#facade.listPartners();
    const partnerMap = new Map(partners.map((p) => [p.partnerId, p]));
    const mounted = status?.mountedAgents ?? this.#federationStore.listMountedAgents(room.roomId);
    const localMembers = mounted.filter((a) => a.ownerNodeId === id.nodeId).map((a) => ({ partnerId: a.partnerId, name: partnerMap.get(a.partnerId)?.name ?? a.partnerName }));
    return buildFederatedGroupRosterBlock({
      localNodeId: id.nodeId, localNodeAlias: id.nodeAlias, localDisplayName: id.displayName,
      localMembers, partners, remoteAgents: mounted, peers: status?.peers ?? [],
    });
  }

  tryHandlePeerPostMessage(input: {
    readonly conversation: ConversationRecord; readonly threadId: string | null;
    readonly content: string; readonly mentions: readonly string[]; readonly clientMsgId?: string;
  }): { readonly userMessage: ChatMessageRecord; readonly dispatches: MessageDispatchResult[] } | null {
    const room = this.#federationStore.getRoomByConversationId(input.conversation.id);
    if (!room || room.role !== 'peer') return null;
    const id = this.#identityStore.getPublicIdentity();
    const client = this.#peerManager.getClientByRoomId(room.roomId) ?? this.#peerManager.reconnectRoom(room);
    const clientMsgId = input.clientMsgId?.trim() || `peer_${id.nodeId}_${randomUUID()}`;
    const sent = client.sendSigned('message_submit', {
      roomId: room.roomId, conversationId: room.conversationId, clientMsgId,
      senderDisplayName: id.displayName, senderNodeAlias: id.nodeAlias, content: input.content,
      ...(input.threadId !== undefined ? { threadId: input.threadId } : {}),
      ...(input.mentions.length > 0 ? { mentions: [...input.mentions] } : {}),
    });
    if (!sent) throw Object.assign(new Error('Federation host WebSocket is disconnected.'), { status: 503, code: 'FEDERATION_HOST_DISCONNECTED' });
    const userMessage: ChatMessageRecord = {
      rowId: 0, id: `pending_${clientMsgId}`, streamSeq: room.lastSyncedSeq, conversationId: input.conversation.id,
      threadId: input.threadId, senderKind: 'user', senderId: id.nodeId, content: input.content,
      mentions: [...input.mentions], clientMsgId, createdAt: new Date().toISOString(),
      meta: { actor: buildFederatedActorMeta({ actorId: `human:${id.nodeId}`, actorKind: 'human', nodeId: id.nodeId, displayName: id.displayName, nodeAlias: id.nodeAlias, isLocalHost: true }), federation: { pendingSync: true, roomId: room.roomId } },
    };
    return { userMessage, dispatches: [] };
  }

  prepareHostPostMessage(input: {
    readonly conversation: ConversationRecord; readonly content: string;
    readonly explicitMentions?: readonly string[]; readonly baseMeta?: Record<string, unknown>;
  }): { readonly meta?: Record<string, unknown>; readonly routing?: HostPostRoutingPlan } {
    const room = this.#federationStore.getRoomByConversationId(input.conversation.id);
    if (!room || room.role !== 'host') return { meta: input.baseMeta };
    const id = this.#identityStore.getPublicIdentity();
    const { localMembers, remoteAgents, peers } = this.#buildAnnotatedMembers(room.roomId, input.conversation);
    const federated = resolveFederatedMentionTargets({
      content: input.content, explicitMentions: input.explicitMentions, localNodeId: id.nodeId,
      localNodeAlias: id.nodeAlias, localMembers, remoteAgents, peers,
    });
    const meta = { ...(input.baseMeta ?? {}), actor: buildFederatedActorMeta({ actorId: `human:${id.nodeId}`, actorKind: 'human', nodeId: id.nodeId, displayName: id.displayName, nodeAlias: id.nodeAlias, isLocalHost: true }) };
    const suppressFallbackLocalWake = federated.localTargets.length === 0 && (federated.remoteTargets.length > 0 || federated.ambiguous.length > 0);
    return { meta, routing: { room, federated, suppressFallbackLocalWake } };
  }

  async afterHostPostMessageBroadcast(input: {
    readonly conversation: ConversationRecord; readonly userMessage: ChatMessageRecord;
    readonly content: string; readonly routing?: HostPostRoutingPlan;
  }): Promise<void> {
    if (!input.routing) return;
    trackBoundedId(this.#broadcastedMsgIds, input.userMessage.id);
    this.#gateway?.broadcastToRoom(input.routing.room.roomId, 'message_broadcast', {
      roomId: input.routing.room.roomId, conversationId: input.routing.room.conversationId, message: mapChatRecordToSyncedMessage(input.userMessage),
    });
    if (input.routing.federated.remoteTargets.length === 0) return;
    const id = this.#identityStore.getPublicIdentity();
    this.#dispatchRemoteAgentWakes({
      room: input.routing.room, conversationId: input.conversation.id, threadId: input.userMessage.threadId,
      callerNodeId: id.nodeId, callerDisplayName: id.displayName, callerKind: 'human',
      promptText: input.content, hopCount: 0, targets: input.routing.federated.remoteTargets,
    });
  }

  resolveTurnMentionRelayTargets(input: { readonly conversationId: string; readonly senderPartnerId: string; readonly replyText: string }): FederatedMentionResolution | null {
    const room = this.#federationStore.getRoomByConversationId(input.conversationId);
    if (!room || room.role !== 'host') return null;
    const id = this.#identityStore.getPublicIdentity();
    const state = this.#buildAnnotatedMembers(room.roomId, this.#facade.getConversation(input.conversationId));
    return resolveFederatedMentionTargets({
      content: input.replyText, localNodeId: id.nodeId, localNodeAlias: id.nodeAlias,
      localMembers: state.localMembers.filter((m) => m.partnerId !== input.senderPartnerId),
      remoteAgents: state.remoteAgents, peers: state.peers,
    });
  }

  dispatchRemoteRelayWakes(input: {
    readonly conversationId: string; readonly threadId: string | null; readonly senderPartnerId: string;
    readonly senderPartnerName?: string; readonly replyText: string; readonly hopCount: number; readonly targets: readonly FederatedRemoteTarget[];
  }): number {
    const room = this.#federationStore.getRoomByConversationId(input.conversationId);
    if (!room || room.role !== 'host' || input.hopCount > this.#maxHops) return 0;
    const id = this.#identityStore.getPublicIdentity();
    const label = input.senderPartnerName?.trim() || input.senderPartnerId;
    return this.#dispatchRemoteAgentWakes({
      room, conversationId: input.conversationId, threadId: input.threadId, callerNodeId: id.nodeId,
      callerDisplayName: `${label}@${id.nodeAlias}`, callerKind: 'agent',
      promptText: `[Group @mention from @${input.senderPartnerId} (${label}) · hop ${input.hopCount}/${this.#maxHops}]\n\n${input.replyText.trim()}`,
      hopCount: input.hopCount, targets: input.targets,
    });
  }

  #dispatchRemoteAgentWakes(input: {
    readonly room: FederatedRoomRecord; readonly conversationId: string; readonly threadId: string | null;
    readonly callerNodeId: string; readonly callerDisplayName: string; readonly callerKind: 'human' | 'agent';
    readonly promptText: string; readonly hopCount: number; readonly targets: readonly FederatedRemoteTarget[];
  }): number {
    const historyContext = this.#readRecentSyncedHistory(input.conversationId, 12);
    let sent = 0;
    for (const target of input.targets) {
      const dispatchId = `fed_${randomUUID()}`;
      this.#pendingDispatches.set(dispatchId, { roomId: input.room.roomId, conversationId: input.conversationId, partnerId: target.partnerId, ownerNodeId: target.ownerNodeId, hopCount: input.hopCount });
      const ok = this.#gateway?.sendToPeer(input.room.roomId, target.ownerNodeId, 'agent_wake', {
        roomId: input.room.roomId, conversationId: input.conversationId, dispatchId, targetPartnerId: target.partnerId,
        callerNodeId: input.callerNodeId, callerDisplayName: input.callerDisplayName, callerKind: input.callerKind,
        promptText: input.promptText, ...(input.threadId !== undefined ? { threadId: input.threadId } : {}),
        hopCount: input.hopCount, ...(historyContext.length > 0 ? { historyContext } : {}),
      }) ?? false;
      if (ok) sent += 1; else this.#pendingDispatches.delete(dispatchId);
    }
    return sent;
  }

  #readRecentSyncedHistory(conversationId: string, limit: number): FederationSyncedMessage[] {
    try { return this.#facade.listMessages({ conversationId, limit }).slice(-limit).map(mapChatRecordToSyncedMessage); } catch { return []; }
  }

  async handleInboundMessageSubmit(ctx: { readonly room: FederatedRoomRecord; readonly peer: FederationPeerSummary; readonly envelope: MessageSubmitEnvelope }): Promise<void> {
    if (ctx.room.role !== 'host') return;
    const { room, peer, envelope } = ctx;
    const id = this.#identityStore.getPublicIdentity();
    const conv = this.#facade.getConversation(room.conversationId);
    const { localMembers, remoteAgents, peers } = this.#buildAnnotatedMembers(room.roomId, conv);
    const federated = resolveFederatedMentionTargets({ content: envelope.content, explicitMentions: envelope.mentions, localNodeId: id.nodeId, localNodeAlias: id.nodeAlias, localMembers, remoteAgents, peers });
    const actor = buildFederatedActorMeta({ actorId: `human:${peer.peerNodeId}`, actorKind: 'human', nodeId: peer.peerNodeId, displayName: envelope.senderDisplayName || peer.displayName, nodeAlias: envelope.senderNodeAlias || peer.nodeAlias, isLocalHost: false });
    const { message, deduplicated } = persistHostMessageViaBridge(this.#facade as unknown as MirrorStoreBridge, {
      conversationId: room.conversationId, threadId: envelope.threadId ?? null, senderKind: 'user', senderId: peer.peerNodeId,
      content: envelope.content, mentions: [...federated.localTargets, ...federated.remoteTargets.map((r) => `${r.partnerId}@${r.ownerNodeAlias}`)],
      clientMsgId: envelope.clientMsgId, meta: { actor },
    });
    if (deduplicated) return;
    trackBoundedId(this.#broadcastedMsgIds, message.id);
    this.#gateway?.broadcastToRoom(room.roomId, 'message_broadcast', { roomId: room.roomId, conversationId: room.conversationId, message: mapChatRecordToSyncedMessage(message) });
    this.#dispatchRemoteAgentWakes({ room, conversationId: room.conversationId, threadId: envelope.threadId ?? null, callerNodeId: peer.peerNodeId, callerDisplayName: envelope.senderDisplayName || peer.displayName, callerKind: 'human', promptText: envelope.content, hopCount: 0, targets: federated.remoteTargets });
    await this.#dispatchHostLocalTargetsFromPeer(conv, peer, envelope, federated.localTargets);
  }

  async #dispatchHostLocalTargetsFromPeer(
    conv: ConversationRecord | undefined, peer: FederationPeerSummary, envelope: MessageSubmitEnvelope, localTargets: readonly string[],
  ): Promise<void> {
    if (!conv || localTargets.length === 0) return;
    const pool = (this.#facade as unknown as FacadeInternals).sessionPool;
    if (!pool?.dispatchAndWait) return;
    const id = this.#identityStore.getPublicIdentity();
    const policy = resolveEffectiveCrossNodePermissionPolicy({ callerNodeId: peer.peerNodeId, localNodeId: id.nodeId, peerTrustPolicy: peer.crossNodePolicy, conversationPermissionMode: conv.runtimeConfig?.permissionMode });
    const roster = this.buildFederatedRosterForConversation(conv.id);
    const promptBase = roster ? `${envelope.content}\n\n${roster}` : envelope.content;
    const partnerMap = new Map(this.#facade.listPartners().map((p) => [p.partnerId, p]));
    for (const partnerId of localTargets) {
      const member = conv.members.find((m) => m.partnerId === partnerId);
      if (!member || partnerMap.get(partnerId)?.guideOnly) continue;
      const scopeKey = buildScopeKey(conv.id, envelope.threadId ?? null, partnerId);
      crossNodeTurnRegistry.register(scopeKey, { callerNodeId: peer.peerNodeId, callerDisplayName: envelope.senderDisplayName || peer.displayName, callerNodeAlias: envelope.senderNodeAlias || peer.nodeAlias, peerTrustPolicy: peer.crossNodePolicy });
      this.#activePeerPolicies.set(scopeKey, policy);
      void this.#runLocalPoolTurn(pool, { conv, member, threadId: envelope.threadId ?? null, promptBase, scopeKey, callerId: peer.peerNodeId, policy });
    }
  }

  async #runLocalPoolTurn(pool: NonNullable<FacadeInternals['sessionPool']>, opts: {
    readonly conv: ConversationRecord; readonly member: ConversationMemberRecord; readonly threadId: string | null;
    readonly promptBase: string; readonly scopeKey: string; readonly callerId: string; readonly policy: EffectiveCrossNodePermissionPolicy;
  }): Promise<void> {
    try {
      await this.#applyTemporaryPermissionDowngrade(pool, opts.conv.id, opts.scopeKey, opts.policy);
      await pool.dispatchAndWait?.({ conversationId: opts.conv.id, threadId: opts.threadId, partnerId: opts.member.partnerId, harness: opts.member.harness, cwd: opts.conv.cwd, promptText: opts.promptBase, deliveryMode: 'queue', provenance: { callerId: opts.callerId, callerKind: 'lead', attested: true }, targetIsLead: opts.member.role === 'lead' });
    } finally {
      crossNodeTurnRegistry.clear(opts.scopeKey);
      this.#activePeerPolicies.delete(opts.scopeKey);
    }
  }

  async #applyTemporaryPermissionDowngrade(pool: NonNullable<FacadeInternals['sessionPool']>, conversationId: string, scopeKey: string, policy: EffectiveCrossNodePermissionPolicy): Promise<void> {
    if (policy.effectivePolicy === 'trust_peer' || policy.effectivePolicy === 'local_passthrough') return;
    const session = pool.listConversationSessions?.(conversationId).find((s) => s.scopeKey === scopeKey);
    if (session) await session.handle.updateSessionConfig({ permissionMode: 'default' }).catch(() => {});
  }

  handleInboundAgentProgress(ctx: { readonly room: FederatedRoomRecord; readonly peer: FederationPeerSummary; readonly envelope: AgentProgressEnvelope }): void {
    if (ctx.room.role !== 'host') return;
    const coordinator = (this.#facade as unknown as FacadeInternals).coordinator;
    emitSanitizedRemoteProgressEvents(
      coordinator?.emitStreamEvent ? (input) => coordinator.emitStreamEvent!(input) : undefined,
      ctx.envelope,
    );
  }

  async handleInboundAgentReply(ctx: { readonly room: FederatedRoomRecord; readonly peer: FederationPeerSummary; readonly envelope: AgentReplyEnvelope }): Promise<void> {
    if (ctx.room.role !== 'host') return;
    const { room, peer, envelope } = ctx;
    if (this.#seenReplyDispatchIds.has(envelope.dispatchId)) return;
    trackBoundedId(this.#seenReplyDispatchIds, envelope.dispatchId);
    const pending = this.#pendingDispatches.get(envelope.dispatchId);
    this.#pendingDispatches.delete(envelope.dispatchId);
    const replyContent = envelope.error ? `[Remote Error] ${envelope.error}` : envelope.content;
    if (!envelope.error && (!replyContent.trim() || replyContent.trim() === 'NO_REPLY')) return;
    const sanitizedSummary = sanitizeFederationProcessSummary(envelope.processSummary);
    const actor = buildFederatedActorMeta({ actorId: `agent:${envelope.partnerId}@${peer.peerNodeId}`, actorKind: 'agent', nodeId: peer.peerNodeId, displayName: envelope.partnerName || envelope.partnerId, nodeAlias: peer.nodeAlias, isLocalHost: false });
    const federation = { dispatchId: envelope.dispatchId, ownerNodeId: peer.peerNodeId, ownerNodeAlias: peer.nodeAlias, ownerDisplayName: peer.displayName, partnerId: envelope.partnerId, partnerName: envelope.partnerName, ...(sanitizedSummary ? { processSummary: sanitizedSummary } : {}) };
    const { message, deduplicated } = persistHostMessageViaBridge(this.#facade as unknown as MirrorStoreBridge, {
      conversationId: room.conversationId, threadId: envelope.threadId ?? null, senderKind: 'partner', senderId: envelope.partnerId,
      content: replyContent, clientMsgId: `fed_reply:${envelope.dispatchId}`,
      meta: { actor, federation, ...(envelope.error ? { kind: 'turn_error' } : {}) },
    });
    if (deduplicated) return;
    trackBoundedId(this.#broadcastedMsgIds, message.id);
    this.#gateway?.broadcastToRoom(room.roomId, 'message_broadcast', { roomId: room.roomId, conversationId: room.conversationId, message: mapChatRecordToSyncedMessage(message) });
    if (!envelope.error) await this.#relayAfterRemoteAgentReply(room, peer, envelope, pending?.hopCount ?? 0);
  }

  async #relayAfterRemoteAgentReply(room: FederatedRoomRecord, peer: FederationPeerSummary, envelope: AgentReplyEnvelope, currentHop: number): Promise<void> {
    const nextHop = currentHop + 1;
    if (nextHop > this.#maxHops) return;
    const id = this.#identityStore.getPublicIdentity();
    const { localMembers, remoteAgents, peers } = this.#buildAnnotatedMembers(room.roomId, this.#facade.getConversation(room.conversationId));
    const resolved = resolveFederatedMentionTargets({
      content: envelope.content, localNodeId: id.nodeId, localNodeAlias: id.nodeAlias, localMembers, peers,
      remoteAgents: remoteAgents.filter((a) => !(a.ownerNodeId === peer.peerNodeId && a.partnerId === envelope.partnerId)),
    });
    if (resolved.remoteTargets.length > 0) {
      this.#dispatchRemoteAgentWakes({
        room, conversationId: room.conversationId, threadId: envelope.threadId ?? null, callerNodeId: peer.peerNodeId,
        callerDisplayName: `${envelope.partnerName}@${peer.nodeAlias}`, callerKind: 'agent', hopCount: nextHop, targets: resolved.remoteTargets,
        promptText: `[Group @mention from @${envelope.partnerId}@${peer.nodeAlias} (${envelope.partnerName}) · hop ${nextHop}/${this.#maxHops}]\n\n${envelope.content.trim()}`,
      });
    }
    const store = (this.#facade as unknown as FacadeInternals).store;
    const relay = store ? STORE_RELAYS.get(store) : undefined;
    if (relay && resolved.localTargets.length > 0) {
      await relay.relayFromRemoteAgent({
        conversationId: room.conversationId, threadId: envelope.threadId ?? null, fromPartnerId: envelope.partnerId,
        fromLabel: `${envelope.partnerName}@${peer.nodeAlias}`, replyText: envelope.content, currentHop,
        targetPartnerIds: resolved.localTargets, callerNodeId: peer.peerNodeId,
        callerDisplayName: `${envelope.partnerName}@${peer.nodeAlias}`, callerNodeAlias: peer.nodeAlias, peerTrustPolicy: peer.crossNodePolicy,
      });
    }
  }

  async handleInboundAgentWake(wake: AgentWakeEnvelope): Promise<void> {
    const room = this.#federationStore.getRoomByRoomId(wake.roomId);
    const client = room?.role === 'peer' ? this.#peerManager.getClientByRoomId(room.roomId) : undefined;
    if (!room || !client) return;
    const id = this.#identityStore.getPublicIdentity();
    const partner = this.#facade.listPartners().find((p) => p.partnerId === wake.targetPartnerId);
    const mounted = client.getStatus().mountedPartnerIds.includes(wake.targetPartnerId) || this.#federationStore.listMountedAgents(room.roomId).some((a) => a.ownerNodeId === id.nodeId && a.partnerId === wake.targetPartnerId);
    if (!mounted || !partner) {
      client.sendSigned('agent_reply', { roomId: room.roomId, conversationId: wake.conversationId, dispatchId: wake.dispatchId, partnerId: wake.targetPartnerId, partnerName: partner?.name ?? wake.targetPartnerId, content: '', threadId: wake.threadId ?? null, error: `Partner not mounted on peer: ${wake.targetPartnerId}` });
      return;
    }
    await this.#executeAndReplyAgentWake(room, client, wake, partner, id.nodeId);
  }

  async #executeAndReplyAgentWake(
    room: FederatedRoomRecord, client: NonNullable<ReturnType<FederationPeerManager['getClientByRoomId']>>,
    wake: AgentWakeEnvelope, partner: RegisteredPartnerRecord, localNodeId: string,
  ): Promise<void> {
    const effectivePolicy = resolveEffectiveCrossNodePermissionPolicy({
      callerNodeId: wake.callerNodeId, localNodeId, peerTrustPolicy: room.trustPolicy,
      conversationPermissionMode: this.#facade.getConversation(wake.conversationId)?.runtimeConfig?.permissionMode,
    });
    const scopeKey = buildScopeKey(wake.conversationId, wake.threadId ?? null, wake.targetPartnerId);
    crossNodeTurnRegistry.register(scopeKey, { callerNodeId: wake.callerNodeId, callerDisplayName: wake.callerDisplayName, peerTrustPolicy: room.trustPolicy, dispatchId: wake.dispatchId });
    this.#activePeerPolicies.set(scopeKey, effectivePolicy);
    const rosterBlock = this.buildFederatedRosterForConversation(wake.conversationId);
    const reportProgress: LocalAgentWakeExecutionInput['reportProgress'] = (u) => {
      const sanitized = sanitizeFederationProcessSummary(u.processSummary);
      client.sendSigned('agent_progress', { roomId: room.roomId, conversationId: wake.conversationId, dispatchId: wake.dispatchId, partnerId: wake.targetPartnerId, status: u.status, ...(u.textDelta ? { textDelta: u.textDelta } : {}), ...(sanitized ? { processSummary: sanitized } : {}) });
    };
    try {
      const res = this.#executeLocalAgentWake
        ? await this.#executeLocalAgentWake({ room, wake, effectivePolicy, rosterBlock, reportProgress })
        : await this.#defaultExecuteLocalAgentWake({ room, wake, effectivePolicy, rosterBlock, reportProgress }, partner);
      const summary = sanitizeFederationProcessSummary(res.processSummary);
      client.sendSigned('agent_reply', { roomId: room.roomId, conversationId: wake.conversationId, dispatchId: wake.dispatchId, partnerId: wake.targetPartnerId, partnerName: partner.name, content: res.replyText, threadId: wake.threadId ?? null, ...(summary ? { processSummary: summary } : {}), ...(res.error ? { error: res.error } : {}) });
    } catch (err) {
      client.sendSigned('agent_reply', { roomId: room.roomId, conversationId: wake.conversationId, dispatchId: wake.dispatchId, partnerId: wake.targetPartnerId, partnerName: partner.name, content: '', threadId: wake.threadId ?? null, error: err instanceof Error ? err.message : String(err) });
    } finally {
      crossNodeTurnRegistry.clear(scopeKey);
      this.#activePeerPolicies.delete(scopeKey);
    }
  }

  async #defaultExecuteLocalAgentWake(input: LocalAgentWakeExecutionInput, partner: RegisteredPartnerRecord): Promise<LocalAgentWakeExecutionResult> {
    const pool = (this.#facade as unknown as FacadeInternals).sessionPool;
    const conv = this.#facade.getConversation(input.wake.conversationId);
    if (!pool?.dispatchAndWait || !conv) throw new Error('Peer runtime sessionPool is unavailable for agent_wake.');
    const scopeKey = buildScopeKey(input.wake.conversationId, input.wake.threadId ?? null, input.wake.targetPartnerId);
    await this.#applyTemporaryPermissionDowngrade(pool, conv.id, scopeKey, input.effectivePolicy);
    this.#activeLocalWakeDispatchByScope.set(scopeKey, input.wake.dispatchId);
    try {
      const res = await pool.dispatchAndWait({
        conversationId: conv.id, threadId: input.wake.threadId ?? null, partnerId: partner.partnerId, harness: partner.defaultHarness,
        cwd: conv.cwd, promptText: injectFederatedRosterAfterCacheBoundary(input.wake.promptText, input.rosterBlock), deliveryMode: 'queue',
        provenance: { callerId: input.wake.callerNodeId, callerKind: input.wake.callerKind === 'agent' ? 'root_worker' : 'lead', attested: true },
      });
      return { replyText: res.suppressedNoReply ? 'NO_REPLY' : res.replyText, processSummary: { label: `${partner.name} completed` } };
    } finally {
      this.#activeLocalWakeDispatchByScope.delete(scopeKey);
    }
  }

  #mirrorMessages(roomId: string, messages: readonly FederationSyncedMessage[], latestSeq: number): void {
    const room = this.#federationStore.getRoomByRoomId(roomId);
    if (!room || room.role !== 'peer') return;
    const localNodeId = this.#identityStore.getPublicIdentity().nodeId;
    mirrorFederatedMessagesToPeerStore(this.#facade as unknown as MirrorStoreBridge, room, messages, localNodeId, this.#locallyHandledDispatchIds);
    const maxSeq = messages.reduce((acc, m) => Math.max(acc, m.streamSeq), latestSeq);
    if (maxSeq > 0) this.#federationStore.updateLastSyncedSeq(roomId, maxSeq);
  }

  #onLocalStreamEnvelope(env: DaemonStreamEnvelope): void {
    if (env.payload.type === 'permission_ticket') {
      const ticket = env.payload.ticket;
      enforceCrossNodePolicyOnPendingTicket(ticket, this.#activePeerPolicies.get(buildScopeKey(ticket.conversationId, ticket.threadId, ticket.partnerId)), (id, input) => this.#facade.respondPermission(id, input));
      return;
    }
    if (env.payload.type !== 'message_created') return;
    const msg = env.payload.message;
    if (msg.senderKind === 'partner') {
      const activeDispatchId = this.#activeLocalWakeDispatchByScope.get(buildScopeKey(msg.conversationId, msg.threadId, msg.senderId));
      if (activeDispatchId) trackBoundedId(this.#locallyHandledDispatchIds, activeDispatchId);
    }
    if (this.#broadcastedMsgIds.has(msg.id)) return;
    const room = this.#federationStore.getRoomByConversationId(msg.conversationId);
    if (!room || room.role !== 'host' || msg.senderKind !== 'partner') return;
    const id = this.#identityStore.getPublicIdentity();
    const fedMeta = msg.meta?.federation as Record<string, unknown> | undefined;
    if (typeof fedMeta?.ownerNodeId === 'string' && fedMeta.ownerNodeId !== id.nodeId) return;
    trackBoundedId(this.#broadcastedMsgIds, msg.id);
    const partnerName = this.#facade.listPartners().find((p) => p.partnerId === msg.senderId)?.name ?? msg.senderId;
    const synced = mapChatRecordToSyncedMessage({
      ...msg,
      meta: {
        ...(msg.meta ?? {}),
        actor: msg.meta?.actor ?? buildFederatedActorMeta({ actorId: `agent:${msg.senderId}@${id.nodeId}`, actorKind: 'agent', nodeId: id.nodeId, displayName: partnerName, nodeAlias: id.nodeAlias, isLocalHost: true }),
        federation: { ...(fedMeta ?? {}), ownerNodeId: id.nodeId, ownerNodeAlias: id.nodeAlias, ownerDisplayName: id.displayName, partnerId: msg.senderId, partnerName },
      },
    });
    this.#gateway?.broadcastToRoom(room.roomId, 'message_broadcast', { roomId: room.roomId, conversationId: room.conversationId, message: synced });
  }
}
