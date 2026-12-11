/**
 * Purpose: Service handling Conversation Queue mutations, Dual-Option Rewind (preview + commit), and Conversation Fork.
 * Context: Coordinates PartnerOrchestrationHub queues, PartnerSessionPool, TurnSnapshotStore, WorkspaceSnapshotService, and BlackboardCoordinator.
 * Exports/Usage: Export ConversationHistoryService and ConversationHistoryServiceOptions from './conversation-history-service.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), ../contracts.ts, ../db/*, and ./workspace-snapshot-service.ts.
 */
import { randomUUID } from 'node:crypto';
import type { PartnerDeliveryTarget } from '@multiagent/agent-bridge';
import type { ImageAttachment, SteerFallbackReason } from '@multiagent/agent-bridge/contracts';
import type {
  ChatMessageRecord, ConversationQueueItem, ConversationRecord, DaemonStreamEnvelope,
  DaemonStreamPayload, ForkConversationInput, MoveConversationQueueItemInput,
  QueueItemTargetInput, QueuePromoteOutcome, RewindAffectedFile, RewindCommitInput,
  RewindCommitResult, RewindPreviewInput, RewindPreviewResult, UpdateConversationQueueItemInput,
} from '../contracts.ts';
import { buildScopeKey, type DaemonSqliteStore } from '../db/sqlite-store.ts';
import type { TurnFileSnapshotRecord, TurnSnapshotStore } from '../db/turn-snapshot-store.ts';
import type { BlackboardCoordinator } from './blackboard-coordinator.ts';
import {
  hydrateNativeForkEpochAndCursor,
  hydrateNativeRewindEpochAndCursor,
  tryNativeAgyForkForConversation,
  tryNativeAgyRewindFork,
  type ConversationForkStrategy,
} from './agy-native-fork.ts';
import {
  hydrateForkedConversationEpochs,
  rotateRewoundConversationEpochs,
} from './conversation-history-handoff.ts';
import type { PartnerSessionPool } from './session-pool.ts';
import { extractTouchedFilesFromMessages, type WorkspaceSnapshotService } from './workspace-snapshot-service.ts';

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

const INTERNAL_PROMPT_SUFFIX_RE = /\n\n<(?:companion_brief|group_blackboard|epoch_handoff|perceived_intent)\b[\s\S]*$/;

function splitPromptTextAndSuffix(text: string): { displayText: string; internalSuffix: string } {
  const match = INTERNAL_PROMPT_SUFFIX_RE.exec(text);
  if (!match) return { displayText: text, internalSuffix: '' };
  return { displayText: text.slice(0, match.index), internalSuffix: match[0] };
}

function createCodedError(status: number, code: string, message: string): Error & { status: number; code: string } {
  return Object.assign(new Error(message), { status, code });
}

function mapQueueError(err: unknown): never {
  if (err && typeof err === 'object' && 'code' in err) {
    const code = String((err as { code?: unknown }).code ?? '');
    const msg = err instanceof Error ? err.message : 'Queue operation failed.';
    if (code === 'QUEUE_MESSAGE_NOT_FOUND') throw createCodedError(404, code, msg);
    if (code === 'QUEUE_CHANGED') throw createCodedError(409, code, msg);
    if (code === 'EMPTY_MESSAGE' || code === 'INVALID_RECIPIENT') throw createCodedError(400, code, msg);
  }
  throw err;
}

function parseScopeKey(scopeKey: string): { conversationId: string; threadId: string | null; partnerId: string } | undefined {
  const firstIdx = scopeKey.indexOf('::');
  const lastIdx = scopeKey.lastIndexOf('::');
  if (firstIdx <= 0 || lastIdx <= firstIdx) return undefined;
  const conversationId = scopeKey.slice(0, firstIdx);
  const seg = scopeKey.slice(firstIdx + 2, lastIdx);
  const partnerId = scopeKey.slice(lastIdx + 2);
  if (!conversationId || !partnerId) return undefined;
  const threadId = seg === 'main' ? null : seg.startsWith('thread:') ? seg.slice('thread:'.length) : null;
  return { conversationId, threadId, partnerId };
}

function resolveDraftText(messages: readonly ChatMessageRecord[], target: ChatMessageRecord): string {
  if (target.senderKind === 'user') return target.content;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i].rowId <= target.rowId && messages[i].senderKind === 'user') return messages[i].content;
  }
  return '';
}

function buildTargetScopeKey(conversationId: string, recipientId: string, threadId: string | null): { scopeKey: string; partnerId: string } {
  if (!recipientId.includes('::')) {
    return { scopeKey: buildScopeKey(conversationId, threadId, recipientId), partnerId: recipientId };
  }
  const parsed = parseScopeKey(recipientId);
  if (!parsed || parsed.conversationId !== conversationId) {
    throw createCodedError(400, 'INVALID_RECIPIENT', `Recipient "${recipientId}" does not belong to conversation ${conversationId}.`);
  }
  return { scopeKey: recipientId, partnerId: parsed.partnerId };
}

export class ConversationHistoryService {
  readonly #store: DaemonSqliteStore;
  readonly #sessionPool: PartnerSessionPool;
  readonly #blackboard: BlackboardCoordinator;
  readonly #snapshotStore: TurnSnapshotStore;
  readonly #snapshotService: WorkspaceSnapshotService;
  readonly #emitStreamEvent: ConversationHistoryServiceOptions['emitStreamEvent'];

  constructor(options: ConversationHistoryServiceOptions) {
    this.#store = options.store;
    this.#sessionPool = options.sessionPool;
    this.#blackboard = options.blackboard;
    this.#snapshotStore = options.snapshotStore;
    this.#snapshotService = options.snapshotService;
    this.#emitStreamEvent = options.emitStreamEvent;
    this.installQueueDrainHook();
  }

  private installQueueDrainHook(): void {
    const hub = this.#sessionPool.orchestration;
    const originalDrain = hub.drainNextForRecipient.bind(hub);
    hub.drainNextForRecipient = (recipientId: string) => {
      const drained = originalDrain(recipientId);
      if (drained) {
        const parsed = parseScopeKey(recipientId);
        if (parsed) this.emitQueueUpdated(parsed.conversationId, parsed.threadId);
      }
      return drained;
    };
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

  emitQueueUpdated(conversationId: string, threadId: string | null): void {
    if (!this.#store.getConversation(conversationId)) return;
    const items = this.listConversationQueue(conversationId, threadId);
    this.#emitStreamEvent({ conversationId, threadId, payload: { type: 'queue_updated', conversationId, threadId, items } });
  }

  emitQueueUpdatedForDaemonSession(daemonSessionId: string): void {
    const scope = this.#store.getPartnerScopeSessionByDaemonId(daemonSessionId);
    if (scope) this.emitQueueUpdated(scope.conversationId, scope.threadId);
  }

  listConversationQueue(conversationId: string, threadId: string | null = null): ConversationQueueItem[] {
    const conv = this.requireConversation(conversationId);
    const items: ConversationQueueItem[] = [];
    for (const member of conv.members) {
      const scopeKey = buildScopeKey(conversationId, threadId, member.partnerId);
      const status = this.#sessionPool.orchestration.getQueueStatus(scopeKey);
      status.items.forEach((m, position) => {
        items.push({
          messageId: m.messageId,
          conversationId,
          threadId,
          recipientId: member.partnerId,
          senderId: m.senderId,
          text: splitPromptTextAndSuffix(m.text).displayText,
          deliveryMode: m.deliveryMode,
          position,
          createdAt: m.createdAt,
          updatedAt: m.updatedAt,
        });
      });
    }
    return items;
  }

  updateConversationQueueItem(
    conversationId: string,
    messageId: string,
    input: UpdateConversationQueueItemInput,
  ): { item: ConversationQueueItem; items: ConversationQueueItem[] } {
    this.requireConversation(conversationId);
    const threadId = input.threadId ?? null;
    const { scopeKey } = buildTargetScopeKey(conversationId, input.recipientId, threadId);
    const existing = this.#sessionPool.orchestration.getQueueStatus(scopeKey).items.find((i) => i.messageId === messageId);
    const suffix = existing ? splitPromptTextAndSuffix(existing.text).internalSuffix : '';
    try {
      this.#sessionPool.orchestration.updateQueuedMessage(scopeKey, messageId, `${input.text}${suffix}`);
    } catch (err) {
      mapQueueError(err);
    }
    this.emitQueueUpdated(conversationId, threadId);
    const items = this.listConversationQueue(conversationId, threadId);
    const item = items.find((i) => i.messageId === messageId);
    if (!item) throw createCodedError(404, 'QUEUE_MESSAGE_NOT_FOUND', `Queued message not found: ${messageId}`);
    return { item, items };
  }

  cancelConversationQueueItem(
    conversationId: string,
    messageId: string,
    input: QueueItemTargetInput,
  ): { cancelled: boolean; items: ConversationQueueItem[] } {
    this.requireConversation(conversationId);
    const threadId = input.threadId ?? null;
    const { scopeKey } = buildTargetScopeKey(conversationId, input.recipientId, threadId);
    const cancelled = this.#sessionPool.orchestration.cancelQueuedMessage(scopeKey, messageId);
    if (cancelled) this.emitQueueUpdated(conversationId, threadId);
    return { cancelled, items: this.listConversationQueue(conversationId, threadId) };
  }

  async promoteConversationQueueItem(
    conversationId: string,
    messageId: string,
    input: QueueItemTargetInput,
  ): Promise<{ outcome: QueuePromoteOutcome; items: ConversationQueueItem[] }> {
    this.requireConversation(conversationId);
    const threadId = input.threadId ?? null;
    const { scopeKey, partnerId } = buildTargetScopeKey(conversationId, input.recipientId, threadId);
    const activeTurn = this.#sessionPool
      .listActiveTurnSnapshots(conversationId)
      .find((t) => t.partnerId === partnerId && t.threadId === threadId);
    const target = this.buildPromoteDeliveryTarget(activeTurn?.daemonSessionId);
    let outcome: QueuePromoteOutcome = 'promoted';
    try {
      const steerRes = await this.#sessionPool.orchestration.promoteQueuedToSteer(scopeKey, messageId, target);
      if (activeTurn) {
        outcome = steerRes.outcome;
        if (steerRes.outcome === 'fallback_queued') this.#sessionPool.orchestration.moveQueuedMessage(scopeKey, messageId, 0);
      } else {
        this.#sessionPool.orchestration.moveQueuedMessage(scopeKey, messageId, 0);
        outcome = 'promoted';
      }
    } catch (err) {
      mapQueueError(err);
    }
    this.emitQueueUpdated(conversationId, threadId);
    return { outcome, items: this.listConversationQueue(conversationId, threadId) };
  }

  moveConversationQueueItem(
    conversationId: string,
    messageId: string,
    input: MoveConversationQueueItemInput,
  ): { items: ConversationQueueItem[] } {
    this.requireConversation(conversationId);
    const threadId = input.threadId ?? null;
    const { scopeKey } = buildTargetScopeKey(conversationId, input.recipientId, threadId);
    try {
      this.#sessionPool.orchestration.moveQueuedMessage(scopeKey, messageId, input.newIndex);
    } catch (err) {
      mapQueueError(err);
    }
    this.emitQueueUpdated(conversationId, threadId);
    return { items: this.listConversationQueue(conversationId, threadId) };
  }

  async previewConversationRewind(conversationId: string, input: RewindPreviewInput): Promise<RewindPreviewResult> {
    const conv = this.requireConversation(conversationId);
    const target = this.requireTargetMessage(conversationId, input.targetMessageId, input.threadId);
    const includeTarget = input.includeTarget ?? false;
    const threadId = input.threadId !== undefined ? input.threadId : target.threadId;
    const scopeMessages = this.#snapshotStore.listMessagesInScope(conversationId, threadId);
    const removedMessages = scopeMessages.filter((m) => (includeTarget ? m.rowId >= target.rowId : m.rowId > target.rowId));
    const draftText = resolveDraftText(scopeMessages, target);
    const { affectedFiles, canRestoreFiles, unavailableReason } = await this.evaluateRewindFiles(
      conv, threadId, target, includeTarget, removedMessages,
    );
    return {
      conversationId,
      targetMessageId: target.id,
      includeTarget,
      messagesToRemove: removedMessages.length,
      affectedFiles,
      canRestoreFiles,
      ...(unavailableReason ? { unavailableReason } : {}),
      draftText,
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
          conversationId: conv.id, partnerId: conv.members[0].partnerId, externalSessionId: rewindFork.externalSessionId,
        });
      } else if (threadId === null) {
        rotateRewoundConversationEpochs({
          blackboard: this.#sessionPool.blackboardStore, epochStore: this.#blackboard.epochStore,
          conversationId: conv.id, members: conv.members,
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
    await this.abortActiveTurnsIfAllowed(conversationId, threadId, input.abortActive === true);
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

  async forkConversation(
    conversationId: string,
    input: ForkConversationInput,
  ): Promise<{ conversation: ConversationRecord; forkStrategy: ConversationForkStrategy }> {
    const source = this.requireConversation(conversationId);
    const target = this.requireTargetMessage(conversationId, input.targetMessageId, input.threadId);
    const threadId = input.threadId !== undefined ? input.threadId : target.threadId;
    const scopeMessages = this.#snapshotStore.listMessagesInScope(conversationId, threadId);
    const newConvId = `conv_${randomUUID()}`;
    const now = new Date().toISOString();
    const title = input.title?.trim() || `分支 · ${source.title}`;

    const { conversation, latestEntrySeq } = this.#store.withTransaction(() => {
      const created = this.#store.createConversation({
        id: newConvId, kind: source.kind, title, replyMode: source.replyMode, cwd: source.cwd,
        keepAlive: source.keepAlive, dedicatedPartnerId: source.dedicatedPartnerId ?? null,
        members: source.members.map((m) => ({ ...m, conversationId: newConvId, lastSeenSeq: 0 })),
        ...(source.runtimeConfig ? { runtimeConfig: { ...source.runtimeConfig, updatedAt: now } } : {}),
        archivedAt: null, trashedAt: null, createdAt: now, updatedAt: now,
      });
      const copied = this.#snapshotStore.copyForkedConversationData({
        sourceConversationId: conversationId, sourceThreadId: threadId,
        targetRowId: target.rowId, targetCreatedAt: target.createdAt, newConversationId: newConvId,
      });
      return { conversation: created, latestEntrySeq: copied.latestEntrySeq };
    });

    const nativeFork = await tryNativeAgyForkForConversation({
      source, targetMessage: target, scopeMessages, newConversationId: newConvId, threadId,
      store: this.#store, sessionPool: this.#sessionPool,
    });
    this.#store.withTransaction(() => {
      if (nativeFork.usedNativeFork) {
        hydrateNativeForkEpochAndCursor({
          blackboard: this.#sessionPool.blackboardStore, epochStore: this.#blackboard.epochStore,
          conversationId: newConvId, partnerId: conversation.members[0].partnerId,
          externalSessionId: nativeFork.externalSessionId, latestEntrySeq,
        });
      } else {
        hydrateForkedConversationEpochs({
          blackboard: this.#sessionPool.blackboardStore, epochStore: this.#blackboard.epochStore,
          conversationId: newConvId, members: conversation.members, latestEntrySeq,
        });
      }
      this.#sessionPool.blackboardStore.projectBlackboardJson(newConvId);
    });
    this.#emitStreamEvent({ conversationId: conversation.id, payload: { type: 'conversation_upserted', conversation } });
    return { conversation, forkStrategy: nativeFork.forkStrategy };
  }

  private buildPromoteDeliveryTarget(daemonSessionId?: string): PartnerDeliveryTarget {
    return {
      isBusy: () => Boolean(daemonSessionId),
      resumeWithPrompt: async () => {},
      steerActiveTurn: async (text: string, attachments?: readonly ImageAttachment[]) => {
        if (!daemonSessionId) return { outcome: 'fallback_queued', reason: 'STEER_UNSUPPORTED' satisfies SteerFallbackReason };
        if (this.#sessionPool.isBrokerBacked && this.#sessionPool.brokerClient) {
          return this.#sessionPool.brokerClient.request<{ outcome: 'injected' | 'fallback_queued'; reason?: SteerFallbackReason }>('session.steer', {
            daemonSessionId, text, ...(attachments?.length ? { attachments } : {}),
          });
        }
        const handle = this.#sessionPool.daemon.getSession(daemonSessionId);
        if (!handle) return { outcome: 'fallback_queued', reason: 'STEER_UNSUPPORTED' satisfies SteerFallbackReason };
        return handle.steer(attachments?.length ? { text, attachments } : { text });
      },
      requestSafeStop: async () => 'no-active-turn',
    };
  }

  private async evaluateRewindFiles(
    conv: ConversationRecord,
    threadId: string | null,
    target: ChatMessageRecord,
    includeTarget: boolean,
    removedMessages: readonly ChatMessageRecord[],
  ): Promise<{ affectedFiles: RewindAffectedFile[]; canRestoreFiles: boolean; unavailableReason?: string }> {
    if (removedMessages.length === 0) {
      return { affectedFiles: [], canRestoreFiles: false, unavailableReason: '目标消息之后没有可回退的消息。' };
    }
    const snapshot = this.#snapshotStore.findCutoffSnapshot(conv.id, threadId, target, includeTarget);
    const isGit = await this.#snapshotService.isGitWorkspace(conv.cwd);
    if (!isGit) {
      const files = this.collectFallbackTouchedFiles(conv.id, conv.cwd, removedMessages);
      return { affectedFiles: files, canRestoreFiles: false, unavailableReason: '当前工作区不是 Git 仓库，无法还原文件。' };
    }
    if (!snapshot || !snapshot.isGit) {
      const files = this.collectFallbackTouchedFiles(conv.id, conv.cwd, removedMessages);
      return { affectedFiles: files, canRestoreFiles: false, unavailableReason: '未找到该回合的磁盘快照，仅支持回退对话记录。' };
    }
    const { affectedFiles } = await this.#snapshotService.computeRestorePlan(conv.cwd, snapshot);
    if (affectedFiles.length === 0) {
      return { affectedFiles: [], canRestoreFiles: false, unavailableReason: '回退范围内没有检测到文件变更。' };
    }
    return { affectedFiles, canRestoreFiles: true };
  }

  private collectFallbackTouchedFiles(conversationId: string, cwd: string, removedMessages: readonly ChatMessageRecord[]): RewindAffectedFile[] {
    const removedIds = new Set<string>();
    for (const m of removedMessages) { removedIds.add(m.id); if (m.turnId) removedIds.add(m.turnId); }
    const bbFiles = this.#snapshotStore.listBlackboardTouchedFiles(conversationId, removedIds, removedMessages[0]?.createdAt);
    const msgFiles = extractTouchedFilesFromMessages(removedMessages, cwd);
    return [...new Set([...msgFiles, ...bbFiles])].sort().map((p) => ({ path: p, status: 'unknown' }));
  }

  private async abortActiveTurnsIfAllowed(conversationId: string, threadId: string | null, abortActive: boolean): Promise<void> {
    const active = this.#sessionPool.listActiveTurnSnapshots(conversationId).filter((t) => t.threadId === threadId);
    if (active.length === 0) return;
    if (!abortActive) {
      throw createCodedError(409, 'SESSION_RUNNING', '当前会话仍有正在执行的回合，请先中止或确认强制回退。');
    }
    const conv = this.#store.getConversation(conversationId);
    if (conv) this.clearScopeQueues(conv, threadId);
    await Promise.allSettled(active.map((t) => this.#sessionPool.abortSession(t.daemonSessionId)));
  }

  private clearScopeQueues(conv: ConversationRecord, threadId: string | null): void {
    let changed = false;
    for (const member of conv.members) {
      const scopeKey = buildScopeKey(conv.id, threadId, member.partnerId);
      const status = this.#sessionPool.orchestration.getQueueStatus(scopeKey);
      for (const item of status.items) {
        if (this.#sessionPool.orchestration.cancelQueuedMessage(scopeKey, item.messageId)) changed = true;
      }
    }
    if (changed) this.emitQueueUpdated(conv.id, threadId);
  }

  private async closeScopeSessionsAndClearBindings(conv: ConversationRecord, threadId: string | null): Promise<void> {
    for (const member of conv.members) {
      const scopeKey = buildScopeKey(conv.id, threadId, member.partnerId);
      await this.#sessionPool.closeScopeSession(scopeKey);
      this.#sessionPool.clearScopeExternalSessionBinding(conv.id, member.partnerId, member.harness, threadId);
    }
  }
}
