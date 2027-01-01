/**
 * Purpose: Lifecycle service for Antigravity Swarm-style group blackboard coalesced wakes.
 * Context: Coalesces busy group member wakes, drains one catch-up turn on settle, and powers cancel/steer HTTP actions.
 * Exports/Usage: Export GroupWakeService and GroupWakeServiceOptions from './group-wake-service.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), ../contracts.ts, ./group-wake-coalescer.ts, and ./session-pool.ts.
 */
import { resolveScopedRuntimeConfig } from '../db/thread-runtime-config-store.ts';
import type { HarnessId } from '@multiagent/agent-bridge/contracts';
import type {
  ConversationMemberRecord,
  ConversationRecord,
  GroupWakeRecord,
  GroupWakeSteerResult,
  MessageDispatchResult,
} from '../contracts.ts';
import { buildScopeKey, type DaemonSqliteStore } from '../db/sqlite-store.ts';
import type { BlackboardCoordinator } from './blackboard-coordinator.ts';
import { mapWakeKindToAction } from './conversation-runtime-helpers.ts';
import {
  buildCoalescedCatchupPrompt,
  emitGroupWakesSnapshot,
  GroupWakeCoalescer,
  isTrueMultiMemberGroupChat,
  tryCoalesceBusyGroupDispatch,
  type GroupWakeEntry,
} from './group-wake-coalescer.ts';
import type { PooledScopeSession, StreamEmitter } from './scope-turn-handler.ts';
import { reanchorAndRefreshQueuedMessages, syncCancelledQueuedMessages } from './queued-delivery-reanchor.ts';
import type { PartnerSessionPool } from './session-pool.ts';

export interface GroupWakeServiceOptions {
  readonly store: DaemonSqliteStore;
  readonly sessionPool: PartnerSessionPool;
  readonly blackboard: BlackboardCoordinator;
  readonly emitStreamEvent: StreamEmitter;
  readonly resolveEffectiveHarness: (
    conversationId: string,
    member: ConversationMemberRecord,
    threadId?: string | null,
  ) => HarnessId;
  readonly coalescer?: GroupWakeCoalescer;
}

export interface TryCoalesceBusyDispatchInput {
  readonly conversation: ConversationRecord;
  readonly threadId: string | null;
  readonly partnerId: string;
  readonly userMessageId: string;
  readonly content: string;
  readonly deliveryMode?: string;
}

export function mergePerceptionMentionsIfImplicit(
  mentions: readonly string[],
  explicitMentions: readonly string[] | undefined,
  perceptionTargets: readonly string[],
): string[] {
  if ((explicitMentions?.length ?? 0) > 0 || mentions.length === 0) return [...mentions];
  return [...new Set([...mentions, ...perceptionTargets])];
}

export class GroupWakeService {
  readonly #store: DaemonSqliteStore;
  readonly #sessionPool: PartnerSessionPool;
  readonly #blackboard: BlackboardCoordinator;
  readonly #emitStreamEvent: StreamEmitter;
  readonly #resolveEffectiveHarness: GroupWakeServiceOptions['resolveEffectiveHarness'];
  readonly #coalescer: GroupWakeCoalescer;
  readonly #drainingScopes = new Set<string>();

  constructor(options: GroupWakeServiceOptions) {
    this.#store = options.store;
    this.#sessionPool = options.sessionPool;
    this.#blackboard = options.blackboard;
    this.#emitStreamEvent = options.emitStreamEvent;
    this.#resolveEffectiveHarness = options.resolveEffectiveHarness;
    this.#coalescer = options.coalescer ?? new GroupWakeCoalescer({ db: options.store.db });
  }

  tryCoalesceBusyDispatch(input: TryCoalesceBusyDispatchInput): MessageDispatchResult | null {
    const scopeKey = buildScopeKey(input.conversation.id, input.threadId, input.partnerId);
    const activeDaemonSessionId =
      this.#sessionPool.getBusyScopeDaemonSessionId(input.conversation.id, input.threadId, input.partnerId) ??
      (this.#drainingScopes.has(scopeKey) ? 'draining' : undefined);
    return tryCoalesceBusyGroupDispatch({
      coalescer: this.#coalescer,
      conversation: input.conversation,
      threadId: input.threadId,
      partnerId: input.partnerId,
      userMessageId: input.userMessageId,
      content: input.content,
      deliveryMode: input.deliveryMode,
      activeDaemonSessionId,
      emitStreamEvent: this.#emitStreamEvent,
    });
  }

  listGroupWakes(conversationId: string, threadId: string | null = null): GroupWakeRecord[] {
    this.requireConversation(conversationId);
    return this.#coalescer.listPendingWakes(conversationId, threadId ?? null);
  }

  cancelGroupWake(
    conversationId: string,
    partnerId: string,
    threadId: string | null = null,
  ): { cancelled: boolean; wakes: GroupWakeRecord[] } {
    this.requireConversation(conversationId);
    const normalizedThreadId = threadId ?? null;
    const entry = this.#coalescer.getPendingWake(conversationId, normalizedThreadId, partnerId);
    const cancelled = this.#coalescer.cancelPendingWake(conversationId, normalizedThreadId, partnerId);
    if (cancelled) {
      emitGroupWakesSnapshot(this.#coalescer, this.#emitStreamEvent, conversationId, normalizedThreadId);
      if (entry) {
        const stillPendingIds = new Set(
          this.#coalescer.listPendingWakes(conversationId, normalizedThreadId).flatMap((w) => w.pendingMessageIds),
        );
        const removableIds = entry.pendingMessageIds.filter((id) => !stillPendingIds.has(id));
        syncCancelledQueuedMessages(this.#store, this.#emitStreamEvent, removableIds);
      }
    }
    return {
      cancelled,
      wakes: this.#coalescer.listPendingWakes(conversationId, normalizedThreadId),
    };
  }

  async steerGroupWake(
    conversationId: string,
    partnerId: string,
    threadId: string | null = null,
  ): Promise<GroupWakeSteerResult> {
    const conv = this.requireConversation(conversationId);
    const normalizedThreadId = threadId ?? null;
    const entry = this.#coalescer.consumePendingWake(conversationId, normalizedThreadId, partnerId);
    if (!entry) {
      return {
        promoted: false,
        result: null,
        wakes: this.#coalescer.listPendingWakes(conversationId, normalizedThreadId),
      };
    }
    emitGroupWakesSnapshot(this.#coalescer, this.#emitStreamEvent, conversationId, normalizedThreadId);
    const member = conv.members.find((m) => m.partnerId === partnerId);
    if (!member) {
      return {
        promoted: false,
        result: null,
        wakes: this.#coalescer.listPendingWakes(conversationId, normalizedThreadId),
      };
    }
    const result = await this.dispatchWakeEntry(conv, member, entry, 'steer');
    return {
      promoted: true,
      result,
      wakes: this.#coalescer.listPendingWakes(conversationId, normalizedThreadId),
    };
  }

  async recoverPendingWakes(): Promise<{ recovered: number; deferred: number; pruned: number }> {
    const pending = this.#coalescer.listAllPendingWakes();
    let recovered = 0;
    let deferred = 0;
    let pruned = 0;
    for (const entry of pending) {
      const outcome = await this.recoverSingleWake(entry);
      if (outcome === 'recovered') recovered += 1;
      else if (outcome === 'deferred') deferred += 1;
      else if (outcome === 'pruned') pruned += 1;
    }
    return { recovered, deferred, pruned };
  }

  private async recoverSingleWake(entry: GroupWakeEntry): Promise<'recovered' | 'deferred' | 'pruned' | 'failed'> {
    const target = this.resolveWakeTarget(entry.conversationId, entry.partnerId);
    if (!target || !this.isThreadValidForWake(entry.conversationId, entry.threadId)) {
      this.#coalescer.cancelPendingWake(entry.conversationId, entry.threadId, entry.partnerId);
      emitGroupWakesSnapshot(this.#coalescer, this.#emitStreamEvent, entry.conversationId, entry.threadId);
      return 'pruned';
    }
    const scopeKey = buildScopeKey(entry.conversationId, entry.threadId, entry.partnerId);
    const busy =
      Boolean(this.#sessionPool.getBusyScopeDaemonSessionId(entry.conversationId, entry.threadId, entry.partnerId)) ||
      this.#drainingScopes.has(scopeKey);
    if (busy) return 'deferred';
    const consumed = this.#coalescer.consumePendingWake(entry.conversationId, entry.threadId, entry.partnerId);
    if (!consumed) return 'pruned';
    emitGroupWakesSnapshot(this.#coalescer, this.#emitStreamEvent, entry.conversationId, entry.threadId);
    this.#drainingScopes.add(scopeKey);
    try {
      await this.dispatchWakeEntry(target.conv, target.member, consumed, 'queue');
      return 'recovered';
    } catch {
      return 'failed';
    } finally {
      this.#drainingScopes.delete(scopeKey);
    }
  }

  private isThreadValidForWake(conversationId: string, threadId: string | null): boolean {
    if (threadId === null) return true;
    const thread = this.#store.getThread(threadId);
    return Boolean(thread && thread.conversationId === conversationId);
  }

  async drainPendingWakeOnSettle(pooled: PooledScopeSession): Promise<void> {
    if (!this.canDrainSettledScope(pooled)) return;
    const target = this.resolveWakeTarget(pooled.conversationId, pooled.partnerId);
    if (!target) return;
    const entry = this.#coalescer.consumePendingWake(pooled.conversationId, pooled.threadId, pooled.partnerId);
    if (!entry) return;
    emitGroupWakesSnapshot(this.#coalescer, this.#emitStreamEvent, pooled.conversationId, pooled.threadId);
    this.#drainingScopes.add(pooled.scopeKey);
    try {
      await this.#blackboard.awaitPendingRollovers(pooled.conversationId);
      await this.dispatchWakeEntry(target.conv, target.member, entry, 'queue');
    } catch {
      // Isolated catch-up wake failure must not crash background turn settle loop.
    } finally {
      this.#drainingScopes.delete(pooled.scopeKey);
    }
  }

  private canDrainSettledScope(pooled: PooledScopeSession): boolean {
    if (pooled.activeTurn !== null || pooled.draining) return false;
    if (this.#drainingScopes.has(pooled.scopeKey)) return false;
    const state = pooled.handle.getState().state;
    return !['running', 'closed'].includes(state);
  }

  private resolveWakeTarget(
    conversationId: string,
    partnerId: string,
  ): { conv: ConversationRecord; member: ConversationMemberRecord } | null {
    const conv = this.#store.getConversation(conversationId);
    if (!conv || conv.trashedAt !== null) return null;
    if (!isTrueMultiMemberGroupChat(conv)) return null;
    const member = conv.members.find((m) => m.partnerId === partnerId);
    return member ? { conv, member } : null;
  }

  clearConversation(conversationId: string): void {
    const pending = this.#coalescer.listPendingWakes(conversationId);
    this.#coalescer.clearConversation(conversationId);
    const threadIds = new Set<string | null>(pending.map((w) => w.threadId));
    for (const threadId of threadIds) {
      emitGroupWakesSnapshot(this.#coalescer, this.#emitStreamEvent, conversationId, threadId);
    }
  }

  private requireConversation(conversationId: string): ConversationRecord {
    const conv = this.#store.getConversation(conversationId);
    if (!conv) throw new Error(`Conversation not found: ${conversationId}`);
    return conv;
  }

  private async dispatchWakeEntry(
    conv: ConversationRecord,
    member: ConversationMemberRecord,
    entry: GroupWakeEntry,
    deliveryMode: 'queue' | 'steer',
  ): Promise<MessageDispatchResult> {
    const harness = this.#resolveEffectiveHarness(conv.id, member, entry.threadId);
    const userText = buildCoalescedCatchupPrompt(entry);
    const assembled = this.#blackboard.assembleOutboundPromptWithMeta({
      conversationId: conv.id,
      threadId: entry.threadId,
      partnerId: member.partnerId,
      harness,
      userText,
    });
    await reanchorAndRefreshQueuedMessages({
      store: this.#store,
      emitStreamEvent: this.#emitStreamEvent,
      messageIds: entry.pendingMessageIds,
    });
    const receipt = await this.#sessionPool.dispatchToScope({
      conversationId: conv.id,
      threadId: entry.threadId,
      partnerId: member.partnerId,
      harness,
      cwd: conv.cwd,
      promptText: assembled.prompt,
      routeModelId: resolveScopedRuntimeConfig(this.#store, conv.id, entry.threadId)?.modelOverride,
      rawPromptText: userText,
      ...(assembled.forceFresh ? { forceFresh: true } : {}),
      deliveryMode,
      provenance: { callerId: 'operator', callerKind: 'lead', attested: true },
      targetIsLead: member.role === 'lead',
    });
    return { partnerId: member.partnerId, action: mapWakeKindToAction(receipt.wakeKind), receipt };
  }
}
