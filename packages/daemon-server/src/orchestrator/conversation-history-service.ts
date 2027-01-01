/**
 * Purpose: Service handling Conversation Queue mutations, Dual-Option Rewind (preview + commit), and Conversation Fork.
 * Context: Coordinates PartnerOrchestrationHub queues, PartnerSessionPool, TurnSnapshotStore, WorkspaceSnapshotService, and BlackboardCoordinator.
 * Exports/Usage: Export ConversationHistoryService and ConversationHistoryServiceOptions from './conversation-history-service.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), ../contracts.ts, ../db/*, ./conversation-history-projection.ts, and ./workspace-snapshot-service.ts.
 */
import { randomUUID } from 'node:crypto';
import type {
  ChatMessageRecord, ConversationQueueItem, ConversationRecord, DaemonStreamEnvelope,
  DaemonStreamPayload, ForkConversationInput, MoveConversationQueueItemInput,
  QueueItemTargetInput, QueuePromoteOutcome, RewindCommitInput,
  RewindCommitResult, RewindPreviewInput, RewindPreviewResult, UpdateConversationQueueItemInput,
} from '../contracts.ts';
import { buildScopeKey, type DaemonSqliteStore } from '../db/sqlite-store.ts';
import { inferLegacyQueueVisibility } from '../db/pending-queue-migration.ts';
import { dt } from '../i18n/index.ts';
import { updatePendingQueuedMessageContent } from '../db/queued-message-reanchor.ts';
import { reanchorQueuedMessagesOnDelivery, syncCancelledQueuedMessages } from './queued-delivery-reanchor.ts';
import { QueueEditLeaseRegistry, type QueueEditLeaseAcquireResult, type QueueEditLeaseReleaseResult } from './queue-edit-lease.ts';
import type { TurnSnapshotStore } from '../db/turn-snapshot-store.ts';
import type { BlackboardCoordinator } from './blackboard-coordinator.ts';
import {
  hydrateNativeForkEpochAndCursor, hydrateNativeRewindEpochAndCursor,
  tryNativeAgyForkForConversation, tryNativeAgyRewindFork, type ConversationForkStrategy,
} from './agy-native-fork.ts';
import { resolveSingleMemberEffectiveForkHarness, tryNativeClaudeFork } from './claude-native-fork.ts';
import { hydrateForkedConversationEpochs, rotateRewoundConversationEpochs } from './conversation-history-handoff.ts';
import {
  SettledMessageCountCache, buildPromoteDeliveryTarget, buildTargetScopeKey, createCodedError,
  evaluateRewindFilesPlan, extractEditablePromptWrappers, installHistoryStoreInvalidationHooks,
  mapQueueError, parseScopeKey, projectConversationQueueItems, projectRewindMessageSplit,
  querySettledMessageCount, resolveDraftText, resolveVisibleMoveRawIndex,
  type ProjectedQueueEntryMeta, type RawOrchestrationQueueEntry,
} from './conversation-history-projection.ts';
import type { PartnerSessionPool } from './session-pool.ts';
import type { WorkspaceSnapshotService } from './workspace-snapshot-service.ts';

export interface ConversationHistoryServiceOptions {
  readonly store: DaemonSqliteStore;
  readonly sessionPool: PartnerSessionPool;
  readonly blackboard: BlackboardCoordinator;
  readonly snapshotStore: TurnSnapshotStore;
  readonly snapshotService: WorkspaceSnapshotService;
  readonly emitStreamEvent: (input: {
    conversationId?: string;
    threadId?: string | null;
    timestamp?: string;
    payload: DaemonStreamPayload;
  }) => DaemonStreamEnvelope;
}

export class ConversationHistoryService {
  readonly #store: DaemonSqliteStore;
  readonly #sessionPool: PartnerSessionPool;
  readonly #blackboard: BlackboardCoordinator;
  readonly #snapshotStore: TurnSnapshotStore;
  readonly #snapshotService: WorkspaceSnapshotService;
  readonly #emitStreamEvent: ConversationHistoryServiceOptions['emitStreamEvent'];
  readonly #settledCountCache = new SettledMessageCountCache();
  readonly #editLeases: QueueEditLeaseRegistry;

  constructor(options: ConversationHistoryServiceOptions) {
    this.#store = options.store;
    this.#sessionPool = options.sessionPool;
    this.#blackboard = options.blackboard;
    this.#snapshotStore = options.snapshotStore;
    this.#snapshotService = options.snapshotService;
    this.#emitStreamEvent = options.emitStreamEvent;
    this.#editLeases = new QueueEditLeaseRegistry({ onReleased: (scopeKey) => { this.#sessionPool.drainScopeIfIdle(scopeKey); } });
    this.installQueueDrainHook();
    installHistoryStoreInvalidationHooks(this.#store, this.#settledCountCache);
  }

  private installQueueDrainHook(): void {
    const hub = this.#sessionPool.orchestration;
    const originalDrain = hub.drainNextForRecipient.bind(hub);
    hub.drainNextForRecipient = (recipientId: string) => {
      if (this.#editLeases.isDrainPaused(recipientId, hub.getQueueStatus(recipientId).items)) return undefined;
      const drained = originalDrain(recipientId);
      if (drained) {
        const parsed = parseScopeKey(recipientId);
        if (parsed) {
          this.#settledCountCache.invalidate(parsed.conversationId, parsed.threadId);
          this.emitQueueUpdated(parsed.conversationId, parsed.threadId);
        }
      }
      return drained;
    };
  }

  invalidateHistoryCache(conversationId?: string, threadId?: string | null): void {
    if (conversationId) this.#settledCountCache.invalidate(conversationId, threadId);
    else this.#settledCountCache.clear();
  }

  getSettledMessageCount(conversationId: string, threadId: string | null = null): number {
    return this.#settledCountCache.getOrCompute(conversationId, threadId, () =>
      querySettledMessageCount(this.#store.db, conversationId, threadId),
    );
  }

  private requireConversation(conversationId: string): ConversationRecord {
    const conv = this.#store.getConversation(conversationId);
    if (!conv) throw createCodedError(404, 'NOT_FOUND', `Conversation not found: ${conversationId}`);
    return conv;
  }

  private requireTargetMessage(conversationId: string, targetMessageId: string, threadId?: string | null): ChatMessageRecord {
    const msg = this.#store.getMessageById(targetMessageId);
    if (!msg || msg.conversationId !== conversationId) {
      throw createCodedError(404, 'NOT_FOUND', `Message not found in conversation ${conversationId}: ${targetMessageId}`);
    }
    if (threadId !== undefined && msg.threadId !== (threadId ?? null)) {
      throw createCodedError(404, 'NOT_FOUND', `Message ${targetMessageId} does not belong to thread ${threadId ?? 'main'}.`);
    }
    return msg;
  }

  private resolveQueueEntryMeta(
    conversationId: string,
    scopeKey: string,
    entry: RawOrchestrationQueueEntry,
  ): ProjectedQueueEntryMeta {
    const prov = this.#sessionPool.queuedMeta?.getProvenance(scopeKey, entry.messageId);
    if (prov) {
      return prov.visibility === 'user' ? { visible: true, displayText: prov.displayText } : { visible: false };
    }
    const dbMsg = this.#store.getMessageById(entry.messageId);
    if (dbMsg) {
      const callerKind = dbMsg.meta?.callerKind;
      const isUser = dbMsg.conversationId === conversationId && dbMsg.senderKind === 'user' && callerKind !== 'system' && callerKind !== 'routine';
      return isUser ? { visible: true, displayText: dbMsg.content } : { visible: false };
    }
    return { visible: inferLegacyQueueVisibility(entry.senderId, entry.text) === 'user' };
  }

  private requireVisibleQueueEntry(conversationId: string, scopeKey: string, messageId: string): RawOrchestrationQueueEntry {
    const existing = this.#sessionPool.orchestration.getQueueStatus(scopeKey).items.find((i) => i.messageId === messageId);
    if (!existing || !this.resolveQueueEntryMeta(conversationId, scopeKey, existing).visible) {
      throw createCodedError(404, 'QUEUE_MESSAGE_NOT_FOUND', `Queued message not found: ${messageId}`);
    }
    return existing;
  }

  private findOtherQueuedScopes(
    conv: ConversationRecord,
    threadId: string | null,
    excludeScopeKey: string,
    messageId: string,
  ): Array<{ scopeKey: string; displayText?: string }> {
    const others: Array<{ scopeKey: string; displayText?: string }> = [];
    for (const member of conv.members) {
      const scopeKey = buildScopeKey(conv.id, threadId, member.partnerId);
      if (scopeKey === excludeScopeKey) continue;
      const entry = this.#sessionPool.orchestration.getQueueStatus(scopeKey).items.find((i) => i.messageId === messageId);
      if (!entry) continue;
      const meta = this.resolveQueueEntryMeta(conv.id, scopeKey, entry);
      if (meta.visible) others.push({ scopeKey, displayText: meta.displayText });
    }
    return others;
  }

  private projectQueueForConversation(conv: ConversationRecord, threadId: string | null): ConversationQueueItem[] {
    return projectConversationQueueItems(
      conv,
      threadId,
      (scopeKey) => this.#sessionPool.orchestration.getQueueStatus(scopeKey).items,
      (scopeKey, entry) => this.resolveQueueEntryMeta(conv.id, scopeKey, entry),
    );
  }

  private emitQueueUpdatedForConv(conv: ConversationRecord, threadId: string | null): ConversationQueueItem[] {
    const items = this.projectQueueForConversation(conv, threadId);
    this.#emitStreamEvent({
      conversationId: conv.id,
      threadId,
      payload: { type: 'queue_updated', conversationId: conv.id, threadId, items },
    });
    return items;
  }

  emitQueueUpdated(conversationId: string, threadId: string | null): void {
    const conv = this.#store.getConversation(conversationId);
    if (conv) this.emitQueueUpdatedForConv(conv, threadId);
  }

  emitQueueUpdatedForDaemonSession(daemonSessionId: string): void {
    const scope = this.#store.getPartnerScopeSessionByDaemonId(daemonSessionId);
    if (scope) this.emitQueueUpdated(scope.conversationId, scope.threadId);
  }

  listConversationQueue(conversationId: string, threadId: string | null = null): ConversationQueueItem[] {
    return this.projectQueueForConversation(this.requireConversation(conversationId), threadId);
  }

  updateConversationQueueItem(
    conversationId: string,
    messageId: string,
    input: UpdateConversationQueueItemInput,
  ): { item: ConversationQueueItem; items: ConversationQueueItem[] } {
    const conv = this.requireConversation(conversationId);
    const threadId = input.threadId ?? null;
    const { scopeKey, partnerId } = buildTargetScopeKey(conversationId, input.recipientId, threadId);
    if (input.text.length === 0) throw createCodedError(400, 'EMPTY_MESSAGE', 'Updated message text must be non-empty');
    const existing = this.requireVisibleQueueEntry(conversationId, scopeKey, messageId);
    const prov = this.#sessionPool.queuedMeta?.getProvenance(scopeKey, messageId);
    const wrappers = extractEditablePromptWrappers(existing.text, prov);
    this.#sessionPool.queuedMeta?.updateDisplayText(scopeKey, messageId, input.text);
    try {
      this.#sessionPool.orchestration.updateQueuedMessage(scopeKey, messageId, `${wrappers.internalPrefix}${input.text}${wrappers.internalSuffix}`);
      if (this.findOtherQueuedScopes(conv, threadId, scopeKey, messageId).length === 0) {
        updatePendingQueuedMessageContent(this.#store.db, messageId, input.text);
      }
    } catch (err) {
      mapQueueError(err);
    }
    this.#settledCountCache.invalidate(conversationId, threadId);
    const initialItems = this.emitQueueUpdatedForConv(conv, threadId);
    const item = initialItems.find((i) => i.messageId === messageId && i.recipientId === partnerId);
    if (!item) throw createCodedError(404, 'QUEUE_MESSAGE_NOT_FOUND', `Queued message not found: ${messageId}`);
    const released = this.#editLeases.release(scopeKey, messageId);
    const items = released ? this.projectQueueForConversation(conv, threadId) : initialItems;
    return { item, items };
  }

  acquireQueueEditLease(conversationId: string, messageId: string, input: QueueItemTargetInput & { readonly ttlMs?: number }): QueueEditLeaseAcquireResult {
    this.requireConversation(conversationId);
    const { scopeKey } = buildTargetScopeKey(conversationId, input.recipientId, input.threadId ?? null);
    const existing = this.#sessionPool.orchestration.getQueueStatus(scopeKey).items.find((i) => i.messageId === messageId);
    if (!existing || !this.resolveQueueEntryMeta(conversationId, scopeKey, existing).visible) return { acquired: false, messageId };
    return this.#editLeases.acquire(scopeKey, messageId, input.ttlMs);
  }

  releaseQueueEditLease(conversationId: string, messageId: string, input: QueueItemTargetInput): QueueEditLeaseReleaseResult {
    this.requireConversation(conversationId);
    const { scopeKey } = buildTargetScopeKey(conversationId, input.recipientId, input.threadId ?? null);
    return { released: this.#editLeases.release(scopeKey, messageId), messageId };
  }

  cancelConversationQueueItem(
    conversationId: string,
    messageId: string,
    input: QueueItemTargetInput,
  ): { cancelled: boolean; items: ConversationQueueItem[] } {
    const conv = this.requireConversation(conversationId);
    const threadId = input.threadId ?? null;
    const { scopeKey } = buildTargetScopeKey(conversationId, input.recipientId, threadId);
    const existing = this.#sessionPool.orchestration.getQueueStatus(scopeKey).items.find((i) => i.messageId === messageId);
    if (!existing || !this.resolveQueueEntryMeta(conversationId, scopeKey, existing).visible) {
      return { cancelled: false, items: this.projectQueueForConversation(conv, threadId) };
    }
    const cancelled = this.#sessionPool.orchestration.cancelQueuedMessage(scopeKey, messageId);
    if (!cancelled) return { cancelled, items: this.projectQueueForConversation(conv, threadId) };
    this.#sessionPool.queuedMeta?.delete(scopeKey, messageId);
    const remainingScopes = this.findOtherQueuedScopes(conv, threadId, scopeKey, messageId);
    if (remainingScopes.length === 0) {
      syncCancelledQueuedMessages(this.#store, this.#emitStreamEvent, [messageId]);
    } else if (remainingScopes.length === 1 && remainingScopes[0].displayText !== undefined) {
      updatePendingQueuedMessageContent(this.#store.db, messageId, remainingScopes[0].displayText);
    }
    this.#settledCountCache.invalidate(conversationId, threadId);
    this.#editLeases.release(scopeKey, messageId);
    return { cancelled, items: this.emitQueueUpdatedForConv(conv, threadId) };
  }

  async promoteConversationQueueItem(
    conversationId: string,
    messageId: string,
    input: QueueItemTargetInput,
  ): Promise<{ outcome: QueuePromoteOutcome; items: ConversationQueueItem[] }> {
    const conv = this.requireConversation(conversationId);
    const threadId = input.threadId ?? null;
    const { scopeKey, partnerId } = buildTargetScopeKey(conversationId, input.recipientId, threadId);
    this.requireVisibleQueueEntry(conversationId, scopeKey, messageId);
    this.#editLeases.release(scopeKey, messageId, { resumeDrain: false });
    const activeTurn = this.#sessionPool
      .listActiveTurnSnapshots(conversationId)
      .find((t) => t.partnerId === partnerId && t.threadId === threadId);
    const target = buildPromoteDeliveryTarget(this.#sessionPool, activeTurn?.daemonSessionId);
    let outcome: QueuePromoteOutcome = 'promoted';
    try {
      const steerRes = await this.#sessionPool.orchestration.promoteQueuedToSteer(scopeKey, messageId, target);
      if (activeTurn) {
        outcome = steerRes.outcome;
        if (steerRes.outcome === 'fallback_queued') this.moveVisibleItemInScope(conversationId, scopeKey, messageId, 0);
      } else {
        this.moveVisibleItemInScope(conversationId, scopeKey, messageId, 0);
      }
    } catch (err) {
      mapQueueError(err);
    }
    if (outcome === 'injected') {
      this.#sessionPool.queuedMeta?.delete(scopeKey, messageId);
      reanchorQueuedMessagesOnDelivery({ store: this.#store, emitStreamEvent: this.#emitStreamEvent, messageIds: [messageId] });
      this.#settledCountCache.invalidate(conversationId, threadId);
    }
    return { outcome, items: this.emitQueueUpdatedForConv(conv, threadId) };
  }

  private moveVisibleItemInScope(conversationId: string, scopeKey: string, messageId: string, visibleIndex: number): void {
    const entries = this.#sessionPool.orchestration.getQueueStatus(scopeKey).items;
    const rawIdx = resolveVisibleMoveRawIndex(entries, (e) => this.resolveQueueEntryMeta(conversationId, scopeKey, e).visible, visibleIndex);
    this.#sessionPool.orchestration.moveQueuedMessage(scopeKey, messageId, rawIdx);
  }

  moveConversationQueueItem(
    conversationId: string,
    messageId: string,
    input: MoveConversationQueueItemInput,
  ): { items: ConversationQueueItem[] } {
    const conv = this.requireConversation(conversationId);
    const threadId = input.threadId ?? null;
    const { scopeKey } = buildTargetScopeKey(conversationId, input.recipientId, threadId);
    this.requireVisibleQueueEntry(conversationId, scopeKey, messageId);
    try {
      this.moveVisibleItemInScope(conversationId, scopeKey, messageId, input.newIndex);
    } catch (err) {
      mapQueueError(err);
    }
    return { items: this.emitQueueUpdatedForConv(conv, threadId) };
  }

  async previewConversationRewind(conversationId: string, input: RewindPreviewInput): Promise<RewindPreviewResult> {
    const conv = this.requireConversation(conversationId);
    const target = this.requireTargetMessage(conversationId, input.targetMessageId, input.threadId);
    const includeTarget = input.includeTarget ?? false;
    const threadId = input.threadId !== undefined ? input.threadId : target.threadId;
    const scopeMessages = this.#snapshotStore.listMessagesInScope(conversationId, threadId);
    const { removedMessages, settledCount } = projectRewindMessageSplit(scopeMessages, target.rowId, includeTarget);
    this.#settledCountCache.set(conversationId, threadId, settledCount);
    const draftText = resolveDraftText(scopeMessages, target);
    const { affectedFiles, canRestoreFiles, unavailableReason } = await evaluateRewindFilesPlan({
      conv, threadId, target, includeTarget, removedMessages,
      snapshotStore: this.#snapshotStore, snapshotService: this.#snapshotService,
    });
    return {
      conversationId, targetMessageId: target.id, includeTarget,
      messagesToRemove: removedMessages.length, affectedFiles, canRestoreFiles,
      ...(unavailableReason ? { unavailableReason } : {}), draftText,
    };
  }

  private applyRewindTruncationTransaction(params: {
    conv: ConversationRecord; threadId: string | null; targetRowId: number; includeTarget: boolean;
    rewindFork: Awaited<ReturnType<typeof tryNativeAgyRewindFork>>;
  }): { removedMessageIds: string[] } {
    const { conv, threadId, targetRowId, includeTarget, rewindFork } = params;
    return this.#store.withTransaction(() => {
      const res = this.#snapshotStore.truncateConversationAtMessage({
        conversationId: conv.id, threadId, targetRowId, includeTarget,
      });
      if (rewindFork.usedNativeFork) {
        hydrateNativeRewindEpochAndCursor({
          blackboard: this.#sessionPool.blackboardStore, epochStore: this.#blackboard.epochStore,
          conversationId: conv.id, threadId, partnerId: conv.members[0].partnerId, externalSessionId: rewindFork.externalSessionId,
        });
      } else {
        rotateRewoundConversationEpochs({
          blackboard: this.#sessionPool.blackboardStore, epochStore: this.#blackboard.epochStore,
          conversationId: conv.id, threadId, members: conv.members,
        });
      }
      this.#sessionPool.blackboardStore.projectBlackboardJson(conv.id);
      return res;
    });
  }

  async commitConversationRewind(conversationId: string, input: RewindCommitInput): Promise<RewindCommitResult> {
    const conv = this.requireConversation(conversationId);
    const target = this.requireTargetMessage(conversationId, input.targetMessageId, input.threadId);
    const includeTarget = input.includeTarget ?? false;
    const threadId = input.threadId !== undefined ? input.threadId : target.threadId;
    await this.abortActiveTurnsIfAllowed(conv, threadId, input.abortActive === true);
    this.clearScopeQueues(conv, threadId);
    await this.#blackboard.awaitPendingRollovers(conversationId);

    const scopeMessages = this.#snapshotStore.listMessagesInScope(conversationId, threadId);
    const draftText = resolveDraftText(scopeMessages, target);
    const snapshot = this.#snapshotStore.findCutoffSnapshot(conversationId, threadId, target, includeTarget);
    const rewindFork = await tryNativeAgyRewindFork({
      conversation: conv, targetMessage: target, includeTarget, scopeMessages, threadId,
      store: this.#store, sessionPool: this.#sessionPool,
    });
    if (!rewindFork.usedNativeFork) await this.closeScopeSessionsAndClearBindings(conv, threadId);

    const { removedMessageIds } = this.applyRewindTruncationTransaction({
      conv, threadId, targetRowId: target.rowId, includeTarget, rewindFork,
    });
    this.#settledCountCache.invalidate(conversationId, threadId);
    const restoredFiles = input.restoreFiles && snapshot?.isGit
      ? await this.#snapshotService.restoreFromSnapshot(conv.cwd, snapshot)
      : [];
    const updatedConv = this.#store.getConversation(conversationId) ?? conv;
    this.#emitStreamEvent({ conversationId, payload: { type: 'conversation_upserted', conversation: updatedConv } });
    this.#emitStreamEvent({
      conversationId, threadId,
      payload: { type: 'messages_rewound', conversationId, threadId, targetMessageId: target.id, includeTarget, removedMessageIds, restoredFiles },
    });
    return {
      conversationId, threadId, targetMessageId: target.id, includeTarget,
      removedMessageIds, removedCount: removedMessageIds.length, restoredFiles, draftText,
    };
  }

  private createForkedConversationTx(params: {
    source: ConversationRecord; sourceThreadId: string | null; target: ChatMessageRecord; title: string;
  }): { conversation: ConversationRecord; latestEntrySeq: number } {
    const newConvId = `conv_${randomUUID()}`;
    const now = new Date().toISOString();
    return this.#store.withTransaction(() => {
      const conversation = this.#store.createConversation({
        id: newConvId, kind: params.source.kind, title: params.title, replyMode: params.source.replyMode,
        cwd: params.source.cwd, keepAlive: params.source.keepAlive, dedicatedPartnerId: null,
        members: params.source.members.map((m) => ({ ...m, conversationId: newConvId, lastSeenSeq: 0 })),
        ...(params.source.runtimeConfig ? { runtimeConfig: { ...params.source.runtimeConfig, updatedAt: now } } : {}),
        archivedAt: null, trashedAt: null, createdAt: now, updatedAt: now,
      });
      const copied = this.#snapshotStore.copyForkedConversationData({
        sourceConversationId: params.source.id, sourceThreadId: params.sourceThreadId,
        targetRowId: params.target.rowId, targetCreatedAt: params.target.createdAt, newConversationId: newConvId,
      });
      return { conversation, latestEntrySeq: copied.latestEntrySeq };
    });
  }

  async forkConversation(
    conversationId: string,
    input: ForkConversationInput,
  ): Promise<{ conversation: ConversationRecord; forkStrategy: ConversationForkStrategy }> {
    const source = this.requireConversation(conversationId);
    if (source.trashedAt !== null) throw createCodedError(409, 'CONVERSATION_TRASHED', dt('orchestrator.conversationTrashed'));
    if (source.kind === 'group' && !source.dedicatedPartnerId) throw createCodedError(400, 'GROUP_FORK_UNSUPPORTED', dt('orchestrator.groupForkUnsupported'));
    const target = this.requireTargetMessage(conversationId, input.targetMessageId, input.threadId);
    const threadId = input.threadId !== undefined ? input.threadId : target.threadId;
    const scopeMessages = this.#snapshotStore.listMessagesInScope(conversationId, threadId);
    const title = input.title?.trim() || dt('orchestrator.forkTitlePrefix', { title: source.title });
    const { conversation, latestEntrySeq } = this.createForkedConversationTx({ source, sourceThreadId: threadId, target, title });
    const effectiveForkHarness = resolveSingleMemberEffectiveForkHarness({ source, threadId, store: this.#store, sessionPool: this.#sessionPool });
    const nativeBranch = effectiveForkHarness === 'claude-code' ? tryNativeClaudeFork : tryNativeAgyForkForConversation;
    const nativeFork = await nativeBranch({
      source, targetMessage: target, scopeMessages, newConversationId: conversation.id, threadId,
      store: this.#store, sessionPool: this.#sessionPool,
    });
    this.#store.withTransaction(() => {
      if (nativeFork.usedNativeFork) {
        hydrateNativeForkEpochAndCursor({
          blackboard: this.#sessionPool.blackboardStore, epochStore: this.#blackboard.epochStore,
          conversationId: conversation.id, partnerId: conversation.members[0].partnerId,
          externalSessionId: nativeFork.externalSessionId, latestEntrySeq,
          harness: effectiveForkHarness ?? conversation.members[0].harness,
        });
      } else {
        hydrateForkedConversationEpochs({
          blackboard: this.#sessionPool.blackboardStore, epochStore: this.#blackboard.epochStore,
          conversationId: conversation.id, members: conversation.members, latestEntrySeq,
        });
      }
      this.#sessionPool.blackboardStore.projectBlackboardJson(conversation.id);
    });
    this.#emitStreamEvent({ conversationId: conversation.id, payload: { type: 'conversation_upserted', conversation } });
    return { conversation, forkStrategy: nativeFork.forkStrategy };
  }

  private async abortActiveTurnsIfAllowed(conv: ConversationRecord, threadId: string | null, abortActive: boolean): Promise<void> {
    const active = this.#sessionPool.listActiveTurnSnapshots(conv.id).filter((t) => t.threadId === threadId);
    if (active.length === 0) return;
    if (!abortActive) throw createCodedError(409, 'SESSION_RUNNING', dt('orchestrator.rewindActiveTurnError'));
    this.clearScopeQueues(conv, threadId);
    await Promise.allSettled(active.map((t) => this.#sessionPool.abortSession(t.daemonSessionId)));
  }

  clearConversation(conversationId: string): void {
    this.#editLeases.clearConversation(conversationId);
    this.#settledCountCache.invalidate(conversationId);
  }

  private clearScopeQueues(conv: ConversationRecord, threadId: string | null): void {
    let changed = false;
    for (const member of conv.members) {
      const scopeKey = buildScopeKey(conv.id, threadId, member.partnerId);
      this.#editLeases.release(scopeKey, undefined, { resumeDrain: false });
      for (const item of this.#sessionPool.orchestration.getQueueStatus(scopeKey).items) {
        if (this.#sessionPool.orchestration.cancelQueuedMessage(scopeKey, item.messageId)) {
          this.#sessionPool.queuedMeta?.delete(scopeKey, item.messageId);
          changed = true;
        }
      }
    }
    if (changed) { this.#settledCountCache.invalidate(conv.id, threadId); this.emitQueueUpdatedForConv(conv, threadId); }
  }

  private async closeScopeSessionsAndClearBindings(conv: ConversationRecord, threadId: string | null): Promise<void> {
    for (const member of conv.members) {
      const scopeKey = buildScopeKey(conv.id, threadId, member.partnerId);
      await this.#sessionPool.closeScopeSession(scopeKey);
      this.#sessionPool.clearScopeExternalSessionBinding(conv.id, member.partnerId, member.harness, threadId);
    }
  }
}
