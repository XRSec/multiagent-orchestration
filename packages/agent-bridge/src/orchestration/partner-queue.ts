/**
 * Purpose: Orca-style per-partner FIFO message queue, steer promotion, receipts, and provenance guard.
 * Context: Provides engine-agnostic inter-partner task delegation and queue mutation primitives.
 * Exports/Usage: Export PartnerDeliveryTarget, PartnerOrchestrationHub, and input/status types.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), node:crypto, and ../contracts.ts.
 */
import crypto from 'node:crypto';
import type {
  CallerProvenance,
  DelegationReceipt,
  ImageAttachment,
  InterruptReceipt,
  MessageDeliveryMode,
  QueuedPartnerMessage,
  SteerFallbackReason,
} from '../contracts.ts';

const PREVIEW_MAX_CHARS = 80;

export interface PartnerDeliveryTarget {
  isBusy(): boolean;
  resumeWithPrompt(text: string, attachments?: readonly ImageAttachment[]): Promise<void>;
  steerActiveTurn(text: string, attachments?: readonly ImageAttachment[]): Promise<{ outcome: 'injected' | 'fallback_queued'; reason?: SteerFallbackReason }>;
  requestSafeStop(): Promise<'requested' | 'waiting-for-safe-point' | 'no-active-turn' | 'unsupported'>;
}

export interface SendPartnerMessageInput {
  provenance: CallerProvenance;
  recipientId: string;
  text: string;
  messageId?: string;
  attachments?: readonly ImageAttachment[];
  deliveryMode?: MessageDeliveryMode;
  target?: PartnerDeliveryTarget;
  targetIsLead?: boolean;
}

export interface InterruptPartnerInput {
  provenance: CallerProvenance;
  recipientId: string;
  replacementText?: string;
  target?: PartnerDeliveryTarget;
  targetIsLead?: boolean;
}

export type QueueMutationObserver = (
  recipientId: string,
  items: readonly QueuedPartnerMessage[],
) => void;

export interface PartnerOrchestrationHubOptions {
  onQueueMutated?: QueueMutationObserver;
}

interface QueuedItemMeta {
  readonly token: symbol;
  contentVersion: number;
}

interface PartnerQueueState {
  paused: boolean;
  stopEpoch: number;
  items: QueuedPartnerMessage[];
  itemMeta: WeakMap<QueuedPartnerMessage, QueuedItemMeta>;
  activePromotions: Map<string, symbol>;
}

interface PromotionOwnership {
  readonly state: PartnerQueueState;
  readonly item: QueuedPartnerMessage;
  readonly itemToken: symbol | undefined;
  readonly contentVersion: number;
  readonly stopEpoch: number;
  readonly ownerToken: symbol;
}

function createCodedError(code: string, message: string): Error & { code: string } {
  const err = new Error(message) as Error & { code: string };
  err.code = code;
  return err;
}

function formatPreview(text: string): string {
  const singleLine = text.replace(/\s+/g, ' ').trim();
  return singleLine.length <= PREVIEW_MAX_CHARS ? singleLine : `${singleLine.slice(0, PREVIEW_MAX_CHARS - 3)}...`;
}

function buildOtherPreviews(items: readonly QueuedPartnerMessage[], excludeId?: string): string[] {
  return items.filter((item) => item.messageId !== excludeId).map((item) => formatPreview(item.text));
}

function cloneMessage(msg: QueuedPartnerMessage): QueuedPartnerMessage {
  return { ...msg, ...(msg.attachments ? { attachments: [...msg.attachments] } : {}) };
}

function createQueuedMessage(
  senderId: string, recipientId: string, text: string, deliveryMode: MessageDeliveryMode,
  attachments?: readonly ImageAttachment[], messageId?: string,
): QueuedPartnerMessage {
  const now = new Date().toISOString();
  return {
    messageId: messageId?.trim() || crypto.randomUUID(),
    senderId, recipientId, text,
    ...(attachments && attachments.length > 0 ? { attachments: [...attachments] } : {}),
    deliveryMode, createdAt: now, updatedAt: now,
  };
}

export class PartnerOrchestrationHub {
  private readonly queues = new Map<string, PartnerQueueState>();
  private mutationObserver?: QueueMutationObserver;

  constructor(options: PartnerOrchestrationHubOptions = {}) {
    this.mutationObserver = options.onQueueMutated;
  }

  setMutationObserver(observer?: QueueMutationObserver): void {
    this.mutationObserver = observer;
  }

  hydrateQueue(recipientId: string, items: readonly QueuedPartnerMessage[]): void {
    if (recipientId.trim().length === 0) {
      throw createCodedError('INVALID_RECIPIENT', 'recipientId must be non-empty');
    }
    const existing = this.queues.get(recipientId);
    if (items.length === 0) {
      if (existing) {
        existing.stopEpoch += 1;
        existing.activePromotions.clear();
      }
      this.queues.delete(recipientId);
      return;
    }
    const state = this.getOrCreateState(recipientId);
    state.stopEpoch += 1;
    state.activePromotions.clear();
    state.items = items.map((item) => this.trackItem(state, cloneMessage(item)));
  }

  clearQueue(recipientId: string): number {
    const state = this.queues.get(recipientId);
    if (!state || state.items.length === 0) return 0;
    const count = state.items.length;
    state.stopEpoch += 1;
    state.activePromotions.clear();
    state.items.length = 0;
    this.notifyQueueMutated(recipientId, state);
    return count;
  }

  verifyCallerProvenance(provenance: CallerProvenance, options: { targetIsLead?: boolean } = {}): void {
    if (!provenance.attested) {
      throw createCodedError('ORCA_UNATTESTED_CALLER', `Caller "${provenance.callerId}" is not attested for partner orchestration`);
    }
    if (options.targetIsLead && provenance.callerKind === 'nested_subagent') {
      throw createCodedError('ORCA_NESTED_CALLER_FORBIDDEN', `Nested subagent "${provenance.callerId}" cannot delegate directly to lead`);
    }
  }

  async sendMessage(input: SendPartnerMessageInput): Promise<DelegationReceipt> {
    this.verifyCallerProvenance(input.provenance, { targetIsLead: input.targetIsLead });
    if (input.recipientId.trim().length === 0) {
      throw createCodedError('INVALID_RECIPIENT', 'recipientId must be non-empty');
    }
    if (input.text.length === 0 && !(input.attachments && input.attachments.length > 0)) {
      throw createCodedError('EMPTY_MESSAGE', 'Message text must be non-empty');
    }

    const deliveryMode: MessageDeliveryMode = input.deliveryMode ?? 'queue';
    const state = this.getOrCreateState(input.recipientId);

    if (!input.target || state.paused) {
      return this.enqueueAndBuildReceipt(
        state, input.provenance.callerId, input.recipientId, input.text,
        deliveryMode, undefined, input.attachments, input.messageId,
      );
    }

    if (!input.target.isBusy()) {
      return this.deliverToIdleTarget(state, input, input.target, deliveryMode);
    }

    return this.deliverToBusyTarget(input, input.target, deliveryMode);
  }

  private async deliverToIdleTarget(
    state: PartnerQueueState,
    input: SendPartnerMessageInput,
    target: PartnerDeliveryTarget,
    deliveryMode: MessageDeliveryMode,
  ): Promise<DelegationReceipt> {
    if (state.items.length === 0) {
      await target.resumeWithPrompt(input.text, input.attachments);
      const current = this.queues.get(input.recipientId);
      return {
        recipientId: input.recipientId,
        wakeKind: 'resumed',
        queueDepth: current?.items.length ?? 0,
        otherQueuedPreviews: current ? buildOtherPreviews(current.items) : [],
      };
    }
    const receipt = this.enqueueAndBuildReceipt(
      state, input.provenance.callerId, input.recipientId, input.text,
      deliveryMode, undefined, input.attachments, input.messageId,
    );
    const drained = this.drainNextForRecipient(input.recipientId);
    if (drained) {
      await target.resumeWithPrompt(drained.formattedText, drained.message.attachments);
    }
    const current = this.queues.get(input.recipientId);
    return {
      ...receipt,
      queueDepth: current?.items.length ?? 0,
      otherQueuedPreviews: current ? buildOtherPreviews(current.items, receipt.queuedMessageId) : [],
    };
  }

  private async deliverToBusyTarget(
    input: SendPartnerMessageInput,
    target: PartnerDeliveryTarget,
    deliveryMode: MessageDeliveryMode,
  ): Promise<DelegationReceipt> {
    if (deliveryMode === 'steer') {
      const steerRes = await target.steerActiveTurn(input.text, input.attachments);
      if (steerRes.outcome === 'injected') {
        const current = this.queues.get(input.recipientId);
        return {
          recipientId: input.recipientId,
          wakeKind: 'steered',
          queueDepth: current?.items.length ?? 0,
          otherQueuedPreviews: current ? buildOtherPreviews(current.items) : [],
        };
      }
      const currentState = this.getOrCreateState(input.recipientId);
      return this.enqueueAndBuildReceipt(
        currentState, input.provenance.callerId, input.recipientId, input.text,
        deliveryMode, steerRes.reason, input.attachments, input.messageId,
      );
    }
    const currentState = this.getOrCreateState(input.recipientId);
    return this.enqueueAndBuildReceipt(
      currentState, input.provenance.callerId, input.recipientId, input.text,
      deliveryMode, undefined, input.attachments, input.messageId,
    );
  }

  getQueueStatus(recipientId: string): { paused: boolean; items: QueuedPartnerMessage[] } {
    const state = this.queues.get(recipientId);
    return state ? { paused: state.paused, items: state.items.map(cloneMessage) } : { paused: false, items: [] };
  }

  setQueuePaused(recipientId: string, paused: boolean): boolean {
    const state = this.getOrCreateState(recipientId);
    if (paused) {
      state.stopEpoch += 1;
      state.activePromotions.clear();
    }
    state.paused = paused;
    return state.paused;
  }

  updateQueuedMessage(recipientId: string, messageId: string, newText: string): QueuedPartnerMessage {
    if (newText.length === 0) {
      throw createCodedError('EMPTY_MESSAGE', 'Updated message text must be non-empty');
    }
    const state = this.queues.get(recipientId);
    const target = state?.items.find((item) => item.messageId === messageId);
    if (!state || !target) {
      throw createCodedError('QUEUE_MESSAGE_NOT_FOUND', `Queued message "${messageId}" not found for "${recipientId}"`);
    }
    target.text = newText;
    target.updatedAt = new Date().toISOString();
    const meta = state.itemMeta.get(target);
    if (meta) meta.contentVersion += 1;
    state.activePromotions.delete(messageId);
    this.notifyQueueMutated(recipientId, state);
    return cloneMessage(target);
  }

  cancelQueuedMessage(recipientId: string, messageId: string): boolean {
    const state = this.queues.get(recipientId);
    if (!state) return false;
    const idx = state.items.findIndex((item) => item.messageId === messageId);
    if (idx === -1) return false;
    state.items.splice(idx, 1);
    state.activePromotions.delete(messageId);
    this.notifyQueueMutated(recipientId, state);
    return true;
  }

  mergeQueuedMessages(recipientId: string, firstId: string, secondId: string, separator = '\n\n'): QueuedPartnerMessage {
    const state = this.queues.get(recipientId);
    if (!state) {
      throw createCodedError('QUEUE_CHANGED', `Queue for "${recipientId}" has no queued messages`);
    }
    const firstIndex = state.items.findIndex((item) => item.messageId === firstId);
    const secondIndex = state.items.findIndex((item) => item.messageId === secondId);
    if (firstIndex === -1 || secondIndex === -1 || secondIndex !== firstIndex + 1) {
      throw createCodedError('QUEUE_CHANGED', `Cannot merge "${firstId}" and "${secondId}": messages are no longer adjacent`);
    }
    const first = state.items[firstIndex];
    const second = state.items[secondIndex];
    first.text = `${first.text}${separator}${second.text}`;
    if (first.attachments || second.attachments) {
      first.attachments = [...(first.attachments ?? []), ...(second.attachments ?? [])];
    }
    first.updatedAt = new Date().toISOString();
    const firstMeta = state.itemMeta.get(first);
    if (firstMeta) firstMeta.contentVersion += 1;
    state.items.splice(secondIndex, 1);
    state.activePromotions.delete(firstId);
    state.activePromotions.delete(secondId);
    this.notifyQueueMutated(recipientId, state);
    return cloneMessage(first);
  }

  moveQueuedMessage(recipientId: string, messageId: string, newIndex: number): QueuedPartnerMessage[] {
    const state = this.queues.get(recipientId);
    const currentIndex = state?.items.findIndex((item) => item.messageId === messageId) ?? -1;
    if (!state || currentIndex === -1) {
      throw createCodedError('QUEUE_MESSAGE_NOT_FOUND', `Queued message "${messageId}" not found for "${recipientId}"`);
    }
    const clampedIndex = Math.max(0, Math.min(state.items.length - 1, Math.trunc(newIndex)));
    const [moved] = state.items.splice(currentIndex, 1);
    state.items.splice(clampedIndex, 0, moved);
    this.notifyQueueMutated(recipientId, state);
    return state.items.map(cloneMessage);
  }

  async promoteQueuedToSteer(
    recipientId: string,
    messageId: string,
    target: PartnerDeliveryTarget,
  ): Promise<{ outcome: 'injected' | 'fallback_queued'; reason?: SteerFallbackReason }> {
    const ownership = this.acquirePromotionOwnership(recipientId, messageId);
    const promptText = ownership.item.text;
    const promptAttachments = ownership.item.attachments ? [...ownership.item.attachments] : undefined;
    try {
      const result = await target.steerActiveTurn(promptText, promptAttachments);
      const currentIdx = this.revalidatePromotionIndex(recipientId, messageId, ownership);
      const currentItem = ownership.state.items[currentIdx];
      if (result.outcome === 'injected') {
        ownership.state.items.splice(currentIdx, 1);
      } else {
        currentItem.deliveryMode = 'steer';
        currentItem.updatedAt = new Date().toISOString();
      }
      this.releasePromotionOwnership(ownership, messageId);
      this.notifyQueueMutated(recipientId, ownership.state);
      return result;
    } finally {
      this.releasePromotionOwnership(ownership, messageId);
    }
  }

  async interruptPartner(input: InterruptPartnerInput): Promise<InterruptReceipt> {
    this.verifyCallerProvenance(input.provenance, { targetIsLead: input.targetIsLead });
    const state = this.getOrCreateState(input.recipientId);
    state.paused = true;
    state.stopEpoch += 1;
    state.activePromotions.clear();

    const stopOutcome = input.target ? await input.target.requestSafeStop() : 'no-active-turn';
    let replacementMessageId: string | undefined;
    let currentState = this.queues.get(input.recipientId);
    if (input.replacementText !== undefined && input.replacementText.length > 0) {
      currentState = this.getOrCreateState(input.recipientId);
      const replacement = this.trackItem(
        currentState,
        createQueuedMessage(input.provenance.callerId, input.recipientId, input.replacementText, 'queue'),
      );
      currentState.items.push(replacement);
      replacementMessageId = replacement.messageId;
      this.notifyQueueMutated(input.recipientId, currentState);
    }

    return {
      recipientId: input.recipientId,
      stopOutcome,
      ...(replacementMessageId ? { replacementMessageId } : {}),
      queuePaused: currentState?.paused ?? false,
    };
  }

  drainNextForRecipient(recipientId: string): { message: QueuedPartnerMessage; formattedText: string } | undefined {
    const state = this.queues.get(recipientId);
    if (!state || state.paused || state.items.length === 0) return undefined;
    const message = state.items.shift();
    if (!message) return undefined;
    state.activePromotions.delete(message.messageId);
    this.notifyQueueMutated(recipientId, state);
    const remaining = state.items.length;
    const formattedText =
      remaining > 0
        ? `${message.text}\n\n(Queue note: ${remaining} more message(s) waiting in FIFO queue.)`
        : message.text;
    return { message: cloneMessage(message), formattedText };
  }

  private acquirePromotionOwnership(recipientId: string, messageId: string): PromotionOwnership {
    const state = this.queues.get(recipientId);
    const idx = state?.items.findIndex((item) => item.messageId === messageId) ?? -1;
    if (!state || idx === -1) {
      throw createCodedError('QUEUE_MESSAGE_NOT_FOUND', `Queued message "${messageId}" not found for "${recipientId}"`);
    }
    if (state.activePromotions.has(messageId)) {
      throw createCodedError(
        'QUEUE_CHANGED',
        `Queued message "${messageId}" already has an active steer promotion for "${recipientId}"`,
      );
    }
    const item = state.items[idx];
    const meta = state.itemMeta.get(item);
    const ownerToken = Symbol('promote-owner');
    state.activePromotions.set(messageId, ownerToken);
    return {
      state, item, itemToken: meta?.token, contentVersion: meta?.contentVersion ?? 0,
      stopEpoch: state.stopEpoch, ownerToken,
    };
  }

  private releasePromotionOwnership(ownership: PromotionOwnership, messageId: string): void {
    if (ownership.state.activePromotions.get(messageId) === ownership.ownerToken) {
      ownership.state.activePromotions.delete(messageId);
    }
  }

  private revalidatePromotionIndex(recipientId: string, messageId: string, ownership: PromotionOwnership): number {
    const currentState = this.queues.get(recipientId);
    if (
      currentState !== ownership.state ||
      currentState.stopEpoch !== ownership.stopEpoch ||
      currentState.activePromotions.get(messageId) !== ownership.ownerToken
    ) {
      throw createCodedError('QUEUE_CHANGED', `Queued message "${messageId}" lifecycle changed during steer promotion for "${recipientId}"`);
    }
    const currentIdx = currentState.items.findIndex(
      (candidate) =>
        candidate === ownership.item &&
        candidate.messageId === messageId &&
        currentState.itemMeta.get(candidate)?.token === ownership.itemToken,
    );
    if (currentIdx === -1) {
      throw createCodedError('QUEUE_CHANGED', `Queued message "${messageId}" was removed during steer promotion for "${recipientId}"`);
    }
    const currentVersion = currentState.itemMeta.get(currentState.items[currentIdx])?.contentVersion ?? 0;
    if (currentVersion !== ownership.contentVersion) {
      throw createCodedError('QUEUE_CHANGED', `Queued message "${messageId}" was modified during steer promotion for "${recipientId}"`);
    }
    return currentIdx;
  }

  private trackItem(state: PartnerQueueState, msg: QueuedPartnerMessage): QueuedPartnerMessage {
    state.itemMeta.set(msg, { token: Symbol('queued-item'), contentVersion: 0 });
    return msg;
  }

  private notifyQueueMutated(recipientId: string, state: PartnerQueueState): void {
    const observer = this.mutationObserver;
    if (!observer) return;
    observer(recipientId, state.items.map(cloneMessage));
  }

  private getOrCreateState(recipientId: string): PartnerQueueState {
    let state = this.queues.get(recipientId);
    if (!state) {
      state = { paused: false, stopEpoch: 0, items: [], itemMeta: new WeakMap(), activePromotions: new Map() };
      this.queues.set(recipientId, state);
    }
    return state;
  }

  private enqueueAndBuildReceipt(
    state: PartnerQueueState,
    senderId: string,
    recipientId: string,
    text: string,
    deliveryMode: MessageDeliveryMode,
    steerFallbackReason?: SteerFallbackReason,
    attachments?: readonly ImageAttachment[],
    messageId?: string,
  ): DelegationReceipt {
    const msg = this.trackItem(state, createQueuedMessage(senderId, recipientId, text, deliveryMode, attachments, messageId));
    state.items.push(msg);
    this.notifyQueueMutated(recipientId, state);
    return {
      recipientId,
      wakeKind: 'queued',
      queuedMessageId: msg.messageId,
      ...(steerFallbackReason ? { steerFallbackReason } : {}),
      queueDepth: state.items.length,
      otherQueuedPreviews: buildOtherPreviews(state.items, msg.messageId),
    };
  }
}
