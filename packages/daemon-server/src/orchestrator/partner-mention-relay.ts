/**
 * Purpose: Group chat partner-to-partner @mention wake relay with anti-loop maxHops protection.
 * Context: Enables group leads and teammates to wake other group members via @partnerId or @displayName in reply text
 *          (excluding fenced code blocks & inline backticks) while blocking self-mentions and ping-pong loops (Track T136).
 * Exports/Usage: Export DEFAULT_PARTNER_MENTION_MAX_HOPS, PartnerMentionRelay, PartnerMentionRelayOptions, and types.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), ../contracts.ts, ./mention-parser.ts, ./group-wake-service.ts.
 */
import { resolveScopedRuntimeConfig } from '../db/thread-runtime-config-store.ts';
import type { HarnessId } from '@multiagent/agent-bridge/contracts';
import type { ConversationMemberRecord, ConversationRecord, RegisteredPartnerRecord } from '../contracts.ts';
import { buildScopeKey, type DaemonSqliteStore } from '../db/sqlite-store.ts';
import { crossNodeTurnRegistry } from '../federation/cross-node-permission-guard.ts';
import type { CrossNodePolicy } from '../federation/federation-protocol.ts';
import { getFederationServiceForStore, registerPartnerMentionRelayForStore } from '../federation/federation-service.ts';
import type { BlackboardCoordinator } from './blackboard-coordinator.ts';
import { excludeGuideOnlyTargets } from './conversation-runtime-helpers.ts';
import { resolveEffectiveRoutingModel } from './default-startup-route-helper.ts';
import { isTrueMultiMemberGroupChat } from './group-wake-coalescer.ts';
import type { GroupWakeService } from './group-wake-service.ts';
import { extractMemberPartnerMentions, type MentionablePartner } from './mention-parser.ts';
import type { PartnerSessionPool } from './session-pool.ts';

export const DEFAULT_PARTNER_MENTION_MAX_HOPS = 2;

export interface PartnerMentionRelayTurnInput {
  readonly conversationId: string;
  readonly threadId?: string | null;
  readonly partnerId: string;
  readonly replyText: string;
  readonly suppressedNoReply: boolean;
}

export interface PartnerMentionBlockedEntry {
  readonly partnerId: string;
  readonly reason: 'self_mention' | 'guide_only' | 'max_hops_exceeded';
}

export interface PartnerMentionRelayOutcome {
  readonly dispatched: readonly string[];
  readonly blocked: readonly PartnerMentionBlockedEntry[];
  readonly hopDepth: number;
}

export interface PartnerMentionRelayOptions {
  readonly store: DaemonSqliteStore;
  readonly sessionPool: PartnerSessionPool;
  readonly blackboard: BlackboardCoordinator;
  readonly groupWakeService: GroupWakeService;
  readonly resolveEffectiveHarness: (
    conversationId: string,
    member: ConversationMemberRecord,
    threadId?: string | null,
  ) => HarnessId;
  readonly buildPromptWithThreadAnchor: (
    conversationId: string,
    threadId: string | null,
    partnerId: string,
    prompt: string,
  ) => string;
  readonly defaultStartupModelProvider?: () => string | null | undefined;
  readonly maxHops?: number;
}

function toScopePrefix(conversationId: string, threadId: string | null): string {
  return `${conversationId}::${threadId ?? 'root'}`;
}

function formatSenderLabel(partnerId: string, partner?: RegisteredPartnerRecord): string {
  const name = partner?.name?.trim();
  if (name && name.toLowerCase() !== partnerId.toLowerCase()) {
    return `@${partnerId} (${name})`;
  }
  return `@${partnerId}`;
}

function buildMentionRelayPrompt(
  senderId: string,
  senderPartner: RegisteredPartnerRecord | undefined,
  replyText: string,
  hopDepth: number,
  maxHops: number,
): string {
  const senderLabel = formatSenderLabel(senderId, senderPartner);
  return `[Group @mention from ${senderLabel} · hop ${hopDepth}/${maxHops}]\n\n${replyText.trim()}`;
}

function collectMentionCandidates(
  members: readonly ConversationMemberRecord[],
  partnerMap: ReadonlyMap<string, RegisteredPartnerRecord>,
): MentionablePartner[] {
  return members.map((member) => ({
    partnerId: member.partnerId,
    name: partnerMap.get(member.partnerId)?.name ?? null,
  }));
}

export class PartnerMentionRelay {
  readonly #options: PartnerMentionRelayOptions;
  readonly #maxHops: number;
  readonly #partnerHopByScope = new Map<string, number>();

  constructor(options: PartnerMentionRelayOptions) {
    this.#options = options;
    this.#maxHops = Math.max(0, Math.floor(options.maxHops ?? DEFAULT_PARTNER_MENTION_MAX_HOPS));
    registerPartnerMentionRelayForStore(options.store, this);
  }

  get maxHops(): number {
    return this.#maxHops;
  }

  resetChain(conversationId: string, threadId: string | null = null): void {
    const prefix = `${toScopePrefix(conversationId, threadId ?? null)}::`;
    for (const key of this.#partnerHopByScope.keys()) {
      if (key.startsWith(prefix)) this.#partnerHopByScope.delete(key);
    }
  }

  clearConversation(conversationId: string): void {
    const prefix = `${conversationId}::`;
    for (const key of this.#partnerHopByScope.keys()) {
      if (key.startsWith(prefix)) this.#partnerHopByScope.delete(key);
    }
  }

  private consumeSenderHop(scopePrefix: string, partnerId: string): number {
    const key = `${scopePrefix}::${partnerId}`;
    const hop = this.#partnerHopByScope.get(key) ?? 0;
    this.#partnerHopByScope.delete(key);
    return hop;
  }

  async handleTurnCompleted(input: PartnerMentionRelayTurnInput): Promise<PartnerMentionRelayOutcome> {
    const threadId = input.threadId ?? null;
    const scopePrefix = toScopePrefix(input.conversationId, threadId);
    const currentHop = this.consumeSenderHop(scopePrefix, input.partnerId);
    if (input.suppressedNoReply || !input.replyText.trim()) {
      return { dispatched: [], blocked: [], hopDepth: currentHop };
    }
    const conv = this.#options.store.getConversation(input.conversationId);
    const isFederated = Boolean(getFederationServiceForStore(this.#options.store)?.hasActiveFederationRoom(input.conversationId));
    if (!conv || conv.archivedAt !== null || conv.trashedAt !== null || (!isTrueMultiMemberGroupChat(conv) && !isFederated)) {
      return { dispatched: [], blocked: [], hopDepth: currentHop };
    }
    const senderMember = conv.members.find((m) => m.partnerId === input.partnerId);
    if (!senderMember) return { dispatched: [], blocked: [], hopDepth: currentHop };

    return this.relayMentionsForTurn({ conv, threadId, scopePrefix, senderMember, replyText: input.replyText, currentHop });
  }

  async relayFromRemoteAgent(input: {
    readonly conversationId: string; readonly threadId: string | null; readonly fromPartnerId: string; readonly fromLabel: string;
    readonly replyText: string; readonly currentHop: number; readonly targetPartnerIds: readonly string[];
    readonly callerNodeId: string; readonly callerDisplayName: string; readonly callerNodeAlias?: string; readonly peerTrustPolicy: CrossNodePolicy;
  }): Promise<string[]> {
    const nextHop = input.currentHop + 1;
    if (nextHop > this.#maxHops) return [];
    const conv = this.#options.store.getConversation(input.conversationId);
    if (!conv || conv.archivedAt !== null || conv.trashedAt !== null) return [];
    const partnerMap = new Map(this.#options.store.listPartners().map((p) => [p.partnerId, p]));
    const candidates = input.targetPartnerIds.map((id) => conv.members.find((m) => m.partnerId === id)).filter((m): m is ConversationMemberRecord => Boolean(m));
    const { targets } = excludeGuideOnlyTargets(candidates, partnerMap);
    const relayPrompt = `[Group @mention from @${input.fromLabel} · hop ${nextHop}/${this.#maxHops}]\n\n${input.replyText.trim()}`;
    const scopePrefix = toScopePrefix(conv.id, input.threadId);
    const dispatched: string[] = [];
    for (const target of targets) {
      const scopeKey = buildScopeKey(conv.id, input.threadId, target.partnerId);
      crossNodeTurnRegistry.register(scopeKey, { callerNodeId: input.callerNodeId, callerDisplayName: input.callerDisplayName, callerNodeAlias: input.callerNodeAlias, peerTrustPolicy: input.peerTrustPolicy });
      const ok = await this.dispatchMentionTarget({ conv, threadId: input.threadId, scopePrefix, senderMember: { conversationId: conv.id, partnerId: input.fromPartnerId, harness: target.harness, role: 'specialist', position: 0, lastSeenSeq: 0 }, target, targetPartner: partnerMap.get(target.partnerId), relayPrompt, nextHop });
      if (ok) dispatched.push(target.partnerId);
      else crossNodeTurnRegistry.clear(scopeKey);
    }
    return dispatched;
  }

  private resolveRelayTargets(conv: ConversationRecord, senderMember: ConversationMemberRecord, replyText: string,
    partnerMap: Map<string, RegisteredPartnerRecord>) {
    const fedService = getFederationServiceForStore(this.#options.store);
    const federated = fedService?.resolveTurnMentionRelayTargets({ conversationId: conv.id, senderPartnerId: senderMember.partnerId, replyText }) ?? null;
    const mentionedIds = federated ? federated.localTargets : extractMemberPartnerMentions(replyText, collectMentionCandidates(conv.members, partnerMap));
    const remoteTargets = federated?.remoteTargets ?? [];
    return { fedService, remoteTargets, ...this.filterRelayMembers(conv, senderMember, mentionedIds, partnerMap) };
  }

  private filterRelayMembers(conv: ConversationRecord, senderMember: ConversationMemberRecord, mentionedIds: readonly string[],
    partnerMap: Map<string, RegisteredPartnerRecord>) {
    const blocked: PartnerMentionBlockedEntry[] = [];
    const candidateMembers: ConversationMemberRecord[] = [];
    for (const targetId of mentionedIds) {
      if (targetId === senderMember.partnerId) { blocked.push({ partnerId: targetId, reason: 'self_mention' }); continue; }
      const member = conv.members.find((m) => m.partnerId === targetId);
      if (member) candidateMembers.push(member);
    }
    const { targets, skippedGuideOnly } = excludeGuideOnlyTargets(candidateMembers, partnerMap);
    for (const skipped of skippedGuideOnly) blocked.push({ partnerId: skipped.partnerId, reason: 'guide_only' });
    return { targets, blocked };
  }

  private async relayMentionsForTurn(params: {
    conv: ConversationRecord;
    threadId: string | null;
    scopePrefix: string;
    senderMember: ConversationMemberRecord;
    replyText: string;
    currentHop: number;
  }): Promise<PartnerMentionRelayOutcome> {
    const { conv, threadId, scopePrefix, senderMember, replyText, currentHop } = params;
    const partnerMap = new Map(this.#options.store.listPartners().map((p) => [p.partnerId, p]));
    const { fedService, remoteTargets, targets, blocked } = this.resolveRelayTargets(conv, senderMember, replyText, partnerMap);
    if (targets.length === 0 && remoteTargets.length === 0) return { dispatched: [], blocked, hopDepth: currentHop };
    const nextHop = currentHop + 1;
    if (nextHop > this.#maxHops) {
      const ids = [...targets.map(t => t.partnerId), ...remoteTargets.map(t => `${t.partnerId}@${t.ownerNodeAlias}`)];
      blocked.push(...ids.map(partnerId => ({ partnerId, reason: 'max_hops_exceeded' as const })));
      return { dispatched: [], blocked, hopDepth: currentHop };
    }

    const senderPartner = partnerMap.get(senderMember.partnerId);
    const relayPrompt = buildMentionRelayPrompt(senderMember.partnerId, senderPartner, replyText, nextHop, this.#maxHops);
    const dispatched: string[] = [];
    for (const target of targets) {
      const ok = await this.dispatchMentionTarget({ conv, threadId, scopePrefix, senderMember, target, targetPartner: partnerMap.get(target.partnerId), relayPrompt, nextHop });
      if (ok) dispatched.push(target.partnerId);
    }
    if (remoteTargets.length > 0 && fedService) {
      const sent = fedService.dispatchRemoteRelayWakes({ conversationId: conv.id, threadId, senderPartnerId: senderMember.partnerId, senderPartnerName: senderPartner?.name, replyText, hopCount: nextHop, targets: remoteTargets });
      if (sent > 0) dispatched.push(...remoteTargets.map(r => `${r.partnerId}@${r.ownerNodeAlias}`));
    }
    return { dispatched, blocked, hopDepth: nextHop };
  }

  private async dispatchMentionTarget(params: {
    conv: ConversationRecord;
    threadId: string | null;
    scopePrefix: string;
    senderMember: ConversationMemberRecord;
    target: ConversationMemberRecord;
    targetPartner?: RegisteredPartnerRecord;
    relayPrompt: string;
    nextHop: number;
  }): Promise<boolean> {
    const { conv, threadId, scopePrefix, senderMember, target, targetPartner, relayPrompt, nextHop } = params;
    const hopKey = `${scopePrefix}::${target.partnerId}`;
    this.#partnerHopByScope.set(hopKey, nextHop);
    try {
      const coalesced = this.#options.groupWakeService.tryCoalesceBusyDispatch({
        conversation: conv, threadId, partnerId: target.partnerId,
        userMessageId: `mention_${senderMember.partnerId}_${Date.now()}`, content: relayPrompt, deliveryMode: 'queue',
      });
      if (coalesced) return true;
      const harness = this.#options.resolveEffectiveHarness(conv.id, target, threadId);
      const anchored = this.#options.buildPromptWithThreadAnchor(conv.id, threadId, target.partnerId, relayPrompt);
      const assembled = this.#options.blackboard.assembleOutboundPromptWithMeta({
        conversationId: conv.id, threadId, partnerId: target.partnerId, harness, userText: anchored,
      });
      const routeModelId = resolveEffectiveRoutingModel({
        convModelOverride: resolveScopedRuntimeConfig(this.#options.store, conv.id, threadId)?.modelOverride,
        partnerDefaultModel: targetPartner?.defaultModel,
        defaultStartupModel: this.#options.defaultStartupModelProvider?.(),
      });
      await this.#options.sessionPool.dispatchToScope({
        conversationId: conv.id, threadId, partnerId: target.partnerId, harness, cwd: conv.cwd,
        promptText: assembled.prompt, routeModelId, rawPromptText: anchored,
        ...(assembled.forceFresh ? { forceFresh: true } : {}),
        deliveryMode: 'queue',
        provenance: { callerId: senderMember.partnerId, callerKind: senderMember.role === 'lead' ? 'lead' : 'root_worker', attested: true },
        targetIsLead: target.role === 'lead',
      });
      return true;
    } catch {
      this.#partnerHopByScope.delete(hopKey);
      return false;
    }
  }
}
