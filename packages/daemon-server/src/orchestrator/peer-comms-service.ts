/**
 * Purpose: Direct Partner<->Partner messaging and depth-guarded DM<->Group cross-domain dispatch service.
 * Context: Backs tools.list_peers, tools.send_to_peer, and tools.dispatch_cross_conversation for Track T139.
 * Exports/Usage: Export MAX_PEER_DIRECT_HOPS, MAX_CROSS_DOMAIN_DEPTH, PeerCommsService, and caller/options types.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), @multiagent/agent-bridge, ../db/sqlite-store.ts, ./session-pool.ts.
 */
import { isMemoryCurationRoutineId } from '../scheduler/memory-curation-seeder.ts';
import { resolveScopedRuntimeConfig } from '../db/thread-runtime-config-store.ts';
import path from 'node:path';
import {
  DEFAULT_PEER_COMMS_TIMEOUT_MS, type DispatchCrossConversationInput, type ListPeersInput,
  type PeerCommsToolBridge, type SendToPeerInput,
} from '@multiagent/agent-bridge';
import type { HarnessId } from '@multiagent/agent-bridge/contracts';
import type { ConversationMemberRecord, ConversationRecord, RegisteredPartnerRecord } from '../contracts.ts';
import type { DaemonSqliteStore } from '../db/sqlite-store.ts';
import type { ConversationCoordinator } from './conversation-coordinator.ts';
import { resolveEffectiveRoutingModel } from './default-startup-route-helper.ts';
import { escapeXmlAttr } from './dispatch-queue-helpers.ts';
import { canonicalizePartnerId } from './partner-registry.ts';
import type { DispatchScopeInput } from './scope-turn-handler.ts';
import type { PartnerSessionPool, TurnCompletionResult } from './session-pool.ts';

export const MAX_PEER_DIRECT_HOPS = 3;
export const MAX_CROSS_DOMAIN_DEPTH = 2;

const PEER_ROUTING_POLICY =
  'DM-first: for 1:1 requests to an external partner, omit targetConversationId and pass only targetPartnerId (or send_to_peer without conversationId) to use their 1:1 DM without polluting another group; pass a group targetConversationId only when that group\'s shared context or multi-member collaboration is genuinely required.';
const CROSS_GROUP_DM_FIRST_ADVISORY =
  'Dispatched into another group conversation. DM-first policy: if this task only needs a 1:1 interaction with one partner and does not require the target group\'s shared context, omit targetConversationId and pass only targetPartnerId next time to use their 1:1 DM.';

export interface PeerCommsCallerContext {
  readonly conversationId: string;
  readonly threadId: string | null;
  readonly partnerId: string;
  readonly isManagedChild?: boolean;
}

export interface PeerCommsServiceOptions {
  readonly store: DaemonSqliteStore;
  readonly sessionPool: PartnerSessionPool;
  readonly coordinator: ConversationCoordinator;
  readonly maxDirectHops?: number;
  readonly maxCrossDomainDepth?: number;
}

const toScopePrefix = (convId: string, threadId: string | null): string => `${convId}::${threadId ?? 'root'}`;
const toDepthKey = (convId: string, threadId: string | null, partnerId: string): string => `${toScopePrefix(convId, threadId)}::${partnerId}`;
const clearMapByPrefix = (map: Map<string, number>, prefix: string): void => {
  for (const key of map.keys()) if (key.startsWith(prefix)) map.delete(key);
};
const assertNotManagedChild = (ctx: PeerCommsCallerContext): void => {
  if (ctx.isManagedChild === true) throw new Error('[CROSS_DOMAIN_FORBIDDEN] Managed child workers cannot execute peer or cross-conversation comms.');
};

function requireWritableConv(store: DaemonSqliteStore, conversationId: string): ConversationRecord {
  const conv = store.getConversation(conversationId);
  if (!conv) throw new Error(`[CONVERSATION_NOT_FOUND] Conversation "${conversationId}" not found.`);
  if (conv.trashedAt !== null || conv.archivedAt !== null) {
    throw new Error(`[CONVERSATION_NOT_WRITABLE] Conversation "${conversationId}" is archived or trashed.`);
  }
  return conv;
}

function assertValidTargetThread(store: DaemonSqliteStore, conversationId: string, threadId: string | null): void {
  if (threadId === null) return;
  const thread = store.getThread(threadId);
  if (!thread || thread.conversationId !== conversationId) {
    throw new Error(`[CONVERSATION_NOT_FOUND] Thread "${threadId}" not found in conversation "${conversationId}".`);
  }
}

function findMemberByTarget(
  members: readonly ConversationMemberRecord[], partnerMap: ReadonlyMap<string, RegisteredPartnerRecord>, trimmed: string,
): ConversationMemberRecord | undefined {
  const canonicalId = canonicalizePartnerId(trimmed);
  const lower = trimmed.toLowerCase();
  return members.find((m) => m.partnerId === canonicalId)
    ?? members.find((m) => partnerMap.get(m.partnerId)?.name.trim().toLowerCase() === lower);
}

function resolvePartnerRecord(
  partners: readonly RegisteredPartnerRecord[], targetRaw: string, preferredMembers: readonly ConversationMemberRecord[] = [],
): RegisteredPartnerRecord {
  const trimmed = targetRaw.trim().replace(/^@+/, '');
  if (!trimmed) throw new Error(`[PEER_NOT_FOUND] Target partner "${targetRaw}" was not found.`);
  const partnerMap = new Map(partners.map((p) => [p.partnerId, p]));
  const preferred = preferredMembers.length > 0 ? findMemberByTarget(preferredMembers, partnerMap, trimmed) : undefined;
  const resolved = (preferred ? partnerMap.get(preferred.partnerId) : undefined)
    ?? partnerMap.get(canonicalizePartnerId(trimmed))
    ?? partners.find((p) => p.name.trim().toLowerCase() === trimmed.toLowerCase());
  if (!resolved) throw new Error(`[PEER_NOT_FOUND] Target partner "${targetRaw}" was not found.`);
  if (resolved.internalOnly || resolved.guideOnly === true) throw new Error(`[PEER_GUIDE_ONLY_FORBIDDEN] Partner "${resolved.partnerId}" is guideOnly.`);
  return resolved;
}

function resolveMemberInConv(
  conv: ConversationRecord, partners: readonly RegisteredPartnerRecord[], targetPartnerIdRaw?: string,
): { member: ConversationMemberRecord; partner?: RegisteredPartnerRecord } {
  const partnerMap = new Map(partners.map((p) => [p.partnerId, p]));
  const trimmed = targetPartnerIdRaw?.trim().replace(/^@+/, '');
  const member = trimmed ? findMemberByTarget(conv.members, partnerMap, trimmed) : (conv.members.find((m) => m.role === 'lead') ?? conv.members[0]);
  if (!member) throw new Error(`[PEER_NOT_FOUND] Target partner "${targetPartnerIdRaw ?? '(lead)'}" not found in "${conv.id}".`);
  const partner = partnerMap.get(member.partnerId);
  if (partner?.internalOnly || partner?.guideOnly === true) throw new Error(`[PEER_GUIDE_ONLY_FORBIDDEN] Partner "${member.partnerId}" is guideOnly.`);
  return { member, partner };
}

function isEphemeralOrRoutineConv(conv: ConversationRecord): boolean {
  return conv.meta?.origin === 'routine' || conv.meta?.ephemeral === true;
}

function isDedicatedPartnerDm(conv: ConversationRecord, partnerId: string): boolean {
  return conv.dedicatedPartnerId?.trim() === partnerId;
}

function isEligibleActiveDm(conv: ConversationRecord, partnerId: string): boolean {
  if (conv.kind !== 'dm' || conv.trashedAt !== null || conv.archivedAt !== null) return false;
  return !isEphemeralOrRoutineConv(conv) && conv.members.length === 1 && conv.members[0]?.partnerId === partnerId;
}

function findByCwdOrFirst(dms: readonly ConversationRecord[], cwd: string): ConversationRecord | undefined {
  const resolved = path.resolve(cwd);
  return dms.find((c) => path.resolve(c.cwd) === resolved) ?? dms[0];
}

function conversationListPriority(conv: ConversationRecord): number {
  if (isEphemeralOrRoutineConv(conv)) return 3;
  if (conv.kind === 'dm') return conv.dedicatedPartnerId?.trim() ? 0 : 1;
  return 2;
}

function formatPeerConversation(
  conv: ConversationRecord, callerConvId: string, nameOf: (id: string) => string,
): Record<string, unknown> {
  return {
    conversationId: conv.id, kind: conv.kind, title: conv.title, cwd: conv.cwd,
    archived: conv.archivedAt !== null, isCurrent: conv.id === callerConvId,
    dedicatedPartnerId: conv.dedicatedPartnerId ?? null,
    origin: typeof conv.meta?.origin === 'string' ? conv.meta.origin : null,
    members: conv.members.map((m) => ({ partnerId: m.partnerId, name: nameOf(m.partnerId), role: m.role })),
  };
}

function findMatchingActiveDm(
  conversations: readonly ConversationRecord[], partnerId: string, callerCwd: string, requestedCwd?: string,
): ConversationRecord | undefined {
  const dms = conversations.filter((c) => isEligibleActiveDm(c, partnerId));
  if (dms.length === 0) return undefined;
  const dedicated = dms.filter((c) => isDedicatedPartnerDm(c, partnerId));
  if (requestedCwd?.trim()) {
    const targetCwd = path.resolve(requestedCwd);
    const matchesCwd = (c: ConversationRecord) => path.resolve(c.cwd) === targetCwd;
    return dedicated.find(matchesCwd) ?? dms.find(matchesCwd);
  }
  return dedicated.length > 0 ? findByCwdOrFirst(dedicated, callerCwd) : findByCwdOrFirst(dms, callerCwd);
}

async function waitTurnWithTimeout(promise: Promise<TurnCompletionResult>, timeoutMs: number): Promise<{ timedOut: true } | { timedOut: false; result: TurnCompletionResult }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    promise.then((result) => ({ timedOut: false as const, result })),
    new Promise<{ timedOut: true }>((resolve) => { timer = setTimeout(() => resolve({ timedOut: true }), timeoutMs); }),
  ]).finally(() => { if (timer) clearTimeout(timer); });
}

function assertCurationIsolated(id: string, conv: ConversationRecord): void {
  if (id === 'memory-curator' || (conv.meta?.origin === 'routine' && isMemoryCurationRoutineId(String(conv.meta.initiatorId ?? '')))) {
    throw new Error('[CURATION_CROSS_DOMAIN_FORBIDDEN] Memory routines cannot send messages.');
  }
}

export class PeerCommsService {
  readonly #store: DaemonSqliteStore;
  readonly #sessionPool: PartnerSessionPool;
  readonly #coordinator: ConversationCoordinator;
  readonly #maxDirectHops: number;
  readonly #maxCrossDomainDepth: number;
  readonly #directHopByScope = new Map<string, number>();
  readonly #crossDepthByScope = new Map<string, number>();

  constructor(options: PeerCommsServiceOptions) {
    this.#store = options.store;
    this.#sessionPool = options.sessionPool;
    this.#coordinator = options.coordinator;
    this.#maxDirectHops = Math.max(1, Math.floor(options.maxDirectHops ?? MAX_PEER_DIRECT_HOPS));
    this.#maxCrossDomainDepth = Math.max(1, Math.floor(options.maxCrossDomainDepth ?? MAX_CROSS_DOMAIN_DEPTH));
  }

  get maxDirectHops(): number { return this.#maxDirectHops; }
  get maxCrossDomainDepth(): number { return this.#maxCrossDomainDepth; }

  resetDepth(conversationId: string, threadId: string | null = null): void {
    const prefix = `${toScopePrefix(conversationId, threadId ?? null)}::`;
    clearMapByPrefix(this.#directHopByScope, prefix);
    clearMapByPrefix(this.#crossDepthByScope, prefix);
  }

  clearConversation(conversationId: string): void {
    const prefix = `${conversationId}::`;
    clearMapByPrefix(this.#directHopByScope, prefix);
    clearMapByPrefix(this.#crossDepthByScope, prefix);
  }

  createToolBridge(ctx: PeerCommsCallerContext): PeerCommsToolBridge {
    return {
      listPeers: (input) => this.listPeers(ctx, input),
      sendToPeer: (input) => this.sendToPeer(ctx, input),
      dispatchCrossConversation: (input) => this.dispatchCrossConversation(ctx, input),
    };
  }

  listPeers(ctx: PeerCommsCallerContext, input: ListPeersInput = {}): Record<string, unknown> {
    const callerConv = this.#store.getConversation(ctx.conversationId);
    if (!callerConv) throw new Error(`[CONVERSATION_NOT_FOUND] Conversation "${ctx.conversationId}" not found.`);
    const callerPartnerId = canonicalizePartnerId(ctx.partnerId);
    const partners = this.#store.listPartners();
    const partnerMap = new Map(partners.map((p) => [p.partnerId, p]));
    const scope = input.scope ?? 'all';
    const includeArchived = input.includeArchived === true;
    const caller = { partnerId: callerPartnerId, conversationId: callerConv.id };
    const nameOf = (id: string) => partnerMap.get(id)?.name ?? id;

    const groupMembers = callerConv.members.map((m) => ({
      partnerId: m.partnerId, name: nameOf(m.partnerId), description: partnerMap.get(m.partnerId)?.description ?? '',
      role: m.role, harness: m.harness, guideOnly: partnerMap.get(m.partnerId)?.guideOnly === true, isSelf: m.partnerId === callerPartnerId,
    }));
    if (scope === 'group') return { caller, groupMembers };
    const allConvs = this.#store.listConversations();
    const conversations = allConvs
      .filter((c) => c.trashedAt === null && (includeArchived || c.archivedAt === null))
      .sort((a, b) => conversationListPriority(a) - conversationListPriority(b))
      .map((c) => formatPeerConversation(c, callerConv.id, nameOf));
    if (scope === 'conversations') return { caller, routingPolicy: PEER_ROUTING_POLICY, conversations };
    const allPartners = partners.filter((p) => p.guideOnly !== true && !p.internalOnly).map((p) => ({
      partnerId: p.partnerId, name: p.name, description: p.description, defaultHarness: p.defaultHarness,
      isSelf: p.partnerId === callerPartnerId,
      dmConversationId: findMatchingActiveDm(allConvs, p.partnerId, callerConv.cwd)?.id ?? null,
    }));
    return { caller, routingPolicy: PEER_ROUTING_POLICY, groupMembers, allPartners, conversations };
  }

  async sendToPeer(ctx: PeerCommsCallerContext, input: SendToPeerInput): Promise<Record<string, unknown>> {
    assertNotManagedChild(ctx);
    const callerConv = requireWritableConv(this.#store, ctx.conversationId);
    assertCurationIsolated(canonicalizePartnerId(ctx.partnerId), callerConv);
    const callerPartnerId = canonicalizePartnerId(ctx.partnerId);
    const targetPartner = resolvePartnerRecord(this.#store.listPartners(), input.target, callerConv.members);
    const targetConvId = input.conversationId?.trim();
    const targetMember = callerConv.members.find((m) => m.partnerId === targetPartner.partnerId);

    if ((targetConvId && targetConvId !== callerConv.id) || !targetMember) {
      return this.dispatchCrossConversation(ctx, {
        ...(targetConvId ? { targetConversationId: targetConvId } : {}), targetPartnerId: targetPartner.partnerId, message: input.message,
        ...(input.threadId !== undefined ? { threadId: input.threadId } : {}), ...(input.deliveryMode ? { deliveryMode: input.deliveryMode } : {}),
      });
    }
    if (targetPartner.partnerId === callerPartnerId) {
      throw new Error(`[PEER_SELF_MESSAGE_FORBIDDEN] Partner "${callerPartnerId}" cannot message itself.`);
    }
    return this.#sendDirectGroupPeer({ ctx, callerConv, callerPartnerId, targetMember, targetPartner, input });
  }

  #nextHop(depths: Map<string, number>, ctx: PeerCommsCallerContext, partnerId: string) {
    return (depths.get(toDepthKey(ctx.conversationId, ctx.threadId, partnerId)) ?? 0) + 1;
  }

  async #sendDirectGroupPeer(params: {
    ctx: PeerCommsCallerContext; callerConv: ConversationRecord; callerPartnerId: string;
    targetMember: ConversationMemberRecord; targetPartner: RegisteredPartnerRecord; input: SendToPeerInput;
  }): Promise<Record<string, unknown>> {
    const { ctx, callerConv, callerPartnerId, targetMember, targetPartner, input } = params;
    const threadId = input.threadId !== undefined ? input.threadId : ctx.threadId;
    assertValidTargetThread(this.#store, callerConv.id, threadId);
    const nextHop = this.#nextHop(this.#directHopByScope, ctx, callerPartnerId);
    if (nextHop > this.#maxDirectHops) {
      throw new Error(`[PEER_MAX_HOPS_EXCEEDED] Direct peer hop ${nextHop} exceeds max (${this.#maxDirectHops}).`);
    }
    const targetKey = toDepthKey(callerConv.id, threadId, targetPartner.partnerId);
    const prevHop = this.#directHopByScope.get(targetKey);
    this.#directHopByScope.set(targetKey, nextHop);
    const deliveryMode = input.deliveryMode ?? 'queue';
    const peerPrompt = `<peer_message from="@${escapeXmlAttr(callerPartnerId)}" hop="${nextHop}/${this.#maxDirectHops}" reply_expected="${input.replyExpected === true}">\n${input.message.trim()}\n</peer_message>`;

    try {
      const coalesced = this.#coordinator.groupWakeService.tryCoalesceBusyDispatch({
        conversation: callerConv, threadId, partnerId: targetPartner.partnerId,
        userMessageId: `peer_${callerPartnerId}_${Date.now()}`, content: peerPrompt, deliveryMode,
      });
      const callerMember = callerConv.members.find((m) => m.partnerId === callerPartnerId);
      const wakeKind = coalesced
        ? (coalesced.receipt?.wakeKind ?? 'queued')
        : (await this.#sessionPool.dispatchToScope(this.#buildScopeDispatchInput({
            conv: callerConv, threadId, targetMember, targetPartner, rawPrompt: peerPrompt,
            callerId: callerPartnerId, callerKind: callerMember?.role === 'lead' ? 'lead' : 'root_worker',
            deliveryMode,
          }))).wakeKind;
      return {
        dispatched: true, mode: 'direct_peer', conversationId: callerConv.id, threadId, fromPartnerId: callerPartnerId,
        targetPartnerId: targetPartner.partnerId, hop: nextHop, maxDirectHops: this.#maxDirectHops, wakeKind, coalesced: Boolean(coalesced),
      };
    } catch (error) {
      if (prevHop === undefined) this.#directHopByScope.delete(targetKey); else this.#directHopByScope.set(targetKey, prevHop);
      throw error;
    }
  }

  async dispatchCrossConversation(ctx: PeerCommsCallerContext, input: DispatchCrossConversationInput): Promise<Record<string, unknown>> {
    assertNotManagedChild(ctx);
    const callerConv = requireWritableConv(this.#store, ctx.conversationId);
    assertCurationIsolated(canonicalizePartnerId(ctx.partnerId), callerConv);
    const callerPartnerId = canonicalizePartnerId(ctx.partnerId);
    const nextDepth = this.#nextHop(this.#crossDepthByScope, ctx, callerPartnerId);
    if (nextDepth > this.#maxCrossDomainDepth) {
      throw new Error(`[CROSS_DOMAIN_MAX_DEPTH] Cross-conversation depth ${nextDepth} exceeds max (${this.#maxCrossDomainDepth}).`);
    }
    const { targetConv, targetMember, targetPartner } = await this.#resolveCrossDomainTarget(callerConv, input);
    if (targetConv.id === callerConv.id && targetMember.partnerId === callerPartnerId) {
      throw new Error(`[PEER_SELF_MESSAGE_FORBIDDEN] Partner "${callerPartnerId}" cannot message itself.`);
    }
    const targetThreadId = input.threadId !== undefined ? input.threadId : null;
    assertValidTargetThread(this.#store, targetConv.id, targetThreadId);

    const targetKey = toDepthKey(targetConv.id, targetThreadId, targetMember.partnerId);
    const prevDepth = this.#crossDepthByScope.get(targetKey);
    this.#crossDepthByScope.set(targetKey, nextDepth);
    const promptBody = `<cross_domain_dispatch from_conversation="${escapeXmlAttr(callerConv.id)}" from_partner="${escapeXmlAttr(callerPartnerId)}" depth="${nextDepth}/${this.#maxCrossDomainDepth}">\n${input.message.trim()}\n</cross_domain_dispatch>`;

    try {
      const appended = this.#coordinator.appendChatMessage({
        conversationId: targetConv.id, threadId: targetThreadId, senderKind: 'system', senderId: callerPartnerId,
        content: promptBody, meta: { crossDomain: { fromConversationId: callerConv.id, fromPartnerId: callerPartnerId, depth: nextDepth } },
      });
      const callerMember = callerConv.members.find((m) => m.partnerId === callerPartnerId);
      const scopeInput = this.#buildScopeDispatchInput({
        conv: targetConv, threadId: targetThreadId, targetMember, targetPartner, rawPrompt: promptBody,
        callerId: callerPartnerId, callerKind: callerMember?.role === 'lead' ? 'lead' : 'root_worker',
        deliveryMode: input.deliveryMode ?? 'queue', messageId: appended.message.id,
      });
      const crossGroup = callerConv.kind === 'group' && targetConv.kind === 'group' && targetConv.id !== callerConv.id;
      return await this.#executeCrossDispatch(scopeInput, targetConv, targetMember.partnerId, nextDepth, input, crossGroup);
    } catch (error) {
      if (prevDepth === undefined) this.#crossDepthByScope.delete(targetKey); else this.#crossDepthByScope.set(targetKey, prevDepth);
      throw error;
    }
  }

  async #executeCrossDispatch(
    scopeInput: DispatchScopeInput, targetConv: ConversationRecord, targetPartnerId: string,
    depth: number, input: DispatchCrossConversationInput, crossGroup: boolean,
  ): Promise<Record<string, unknown>> {
    const base = {
      dispatched: true, mode: 'cross_domain', targetConversationId: targetConv.id, targetKind: targetConv.kind,
      targetPartnerId, depth, ...(crossGroup ? { routingAdvisory: CROSS_GROUP_DM_FIRST_ADVISORY } : {}),
    };
    if (input.waitForReply === true) {
      const waited = await waitTurnWithTimeout(this.#sessionPool.dispatchAndWait(scopeInput), input.timeoutMs ?? DEFAULT_PEER_COMMS_TIMEOUT_MS);
      if (waited.timedOut) return { ...base, wakeKind: 'queued', timedOut: true };
      return { ...base, wakeKind: 'woken', replyText: waited.result.replyText, suppressedNoReply: waited.result.suppressedNoReply, timedOut: false };
    }
    const receipt = await this.#sessionPool.dispatchToScope(scopeInput);
    return { ...base, wakeKind: receipt.wakeKind };
  }

  async #resolveCrossDomainTarget(callerConv: ConversationRecord, input: DispatchCrossConversationInput): Promise<{
    targetConv: ConversationRecord; targetMember: ConversationMemberRecord; targetPartner?: RegisteredPartnerRecord;
  }> {
    const partners = this.#store.listPartners();
    if (input.targetConversationId) {
      const targetConv = requireWritableConv(this.#store, input.targetConversationId);
      const { member, partner } = resolveMemberInConv(targetConv, partners, input.targetPartnerId);
      return { targetConv, targetMember: member, targetPartner: partner };
    }
    const targetPartner = resolvePartnerRecord(partners, input.targetPartnerId ?? '');
    const existingDm = findMatchingActiveDm(this.#store.listConversations(), targetPartner.partnerId, callerConv.cwd, input.cwd);
    const targetConv = existingDm ?? await this.#coordinator.createConversation({
      kind: 'dm', title: input.title ?? targetPartner.name, cwd: input.cwd ?? callerConv.cwd,
      members: [{ partnerId: targetPartner.partnerId, harness: targetPartner.defaultHarness, role: 'lead' }],
    });
    return { targetConv, targetMember: targetConv.members[0]!, targetPartner };
  }

  #buildScopeDispatchInput(params: {
    conv: ConversationRecord; threadId: string | null; targetMember: ConversationMemberRecord; targetPartner?: RegisteredPartnerRecord;
    rawPrompt: string; callerId: string; callerKind: 'lead' | 'root_worker'; deliveryMode: 'queue' | 'steer'; messageId?: string;
  }): DispatchScopeInput {
    const config = resolveScopedRuntimeConfig(this.#store, params.conv.id, params.threadId);
    const routeModelId = resolveEffectiveRoutingModel({ convModelOverride: config?.modelOverride, partnerDefaultModel: params.targetPartner?.defaultModel });
    const harness: HarnessId = this.#sessionPool.getActiveRouteHarness(params.conv.id, params.threadId, params.targetMember.partnerId, routeModelId)
      ?? config?.harness ?? params.targetMember.harness;
    const assembled = this.#coordinator.blackboard.assembleOutboundPromptWithMeta({
      conversationId: params.conv.id, threadId: params.threadId, partnerId: params.targetMember.partnerId, harness, userText: params.rawPrompt,
    });
    return {
      conversationId: params.conv.id, threadId: params.threadId, partnerId: params.targetMember.partnerId, harness, cwd: params.conv.cwd,
      promptText: assembled.prompt, rawPromptText: params.rawPrompt, routeModelId,
      ...(assembled.forceFresh ? { forceFresh: true } : {}), ...(params.messageId ? { messageId: params.messageId } : {}),
      deliveryMode: params.deliveryMode, provenance: { callerId: params.callerId, callerKind: params.callerKind, attested: true },
      targetIsLead: params.targetMember.role === 'lead',
    };
  }
}
