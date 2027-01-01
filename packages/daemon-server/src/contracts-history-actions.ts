/**
 * Purpose: Frozen Track T12 wire contracts for Conversation Queue editing/promotion, Dual-Option Rewind, and Conversation Fork.
 * Context: Split from ./contracts.ts to stay within the <= 500 line file limit while preserving strict DaemonServiceFacade typing.
 * Exports/Usage: Re-exported via './contracts.ts'; defines Zod schemas, DTOs, and DaemonHistoryActionsFacade.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), zod, and ./contracts.ts.
 */
import { z } from 'zod';
import type { ConversationRecord, MessageDispatchResult } from './contracts.ts';

export interface ConversationQueueItem {
  readonly messageId: string;
  readonly conversationId: string;
  readonly threadId: string | null;
  readonly recipientId: string;
  readonly senderId: string;
  readonly text: string;
  readonly deliveryMode: 'queue' | 'steer';
  readonly position: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export type RewindAffectedFileStatus = 'modified' | 'added' | 'deleted' | 'unknown';

export interface RewindAffectedFile {
  readonly path: string;
  readonly status: RewindAffectedFileStatus;
}

export interface RewindPreviewResult {
  readonly conversationId: string;
  readonly targetMessageId: string;
  readonly includeTarget: boolean;
  readonly messagesToRemove: number;
  readonly affectedFiles: readonly RewindAffectedFile[];
  readonly canRestoreFiles: boolean;
  readonly unavailableReason?: string;
  readonly draftText: string;
}

export interface RewindPreviewInput {
  readonly targetMessageId: string;
  readonly includeTarget?: boolean;
  readonly threadId?: string | null;
}

export interface RewindCommitInput {
  readonly targetMessageId: string;
  readonly includeTarget?: boolean;
  readonly restoreFiles: boolean;
  readonly abortActive?: boolean;
  readonly threadId?: string | null;
}

export interface RewindCommitResult {
  readonly conversationId: string;
  readonly threadId: string | null;
  readonly targetMessageId: string;
  readonly includeTarget: boolean;
  readonly removedMessageIds: readonly string[];
  readonly removedCount: number;
  readonly restoredFiles: readonly string[];
  readonly draftText: string;
}

export interface ForkConversationInput {
  readonly targetMessageId: string;
  readonly title?: string;
  readonly threadId?: string | null;
}

export interface UpdateConversationQueueItemInput {
  readonly recipientId: string;
  readonly text: string;
  readonly threadId?: string | null;
}

export interface QueueItemTargetInput {
  readonly recipientId: string;
  readonly threadId?: string | null;
}

export interface MoveConversationQueueItemInput {
  readonly recipientId: string;
  readonly newIndex: number;
  readonly threadId?: string | null;
}

export type QueuePromoteOutcome = 'injected' | 'fallback_queued' | 'promoted';

export interface GroupWakeRecord {
  readonly conversationId: string;
  readonly threadId: string | null;
  readonly partnerId: string;
  readonly latestUserMessageId: string;
  readonly pendingMessageIds?: readonly string[];
  readonly count: number;
  readonly latestContentPreview: string;
  readonly updatedAt: string;
}

export interface GroupWakeSteerResult {
  readonly promoted: boolean;
  readonly result: MessageDispatchResult | null;
  readonly wakes: GroupWakeRecord[];
}

export const GroupWakeSteerBodySchema = z.object({
  threadId: z.string().min(1).nullable().optional(),
});

export const UpdateQueueMessageBodySchema = z.object({
  recipientId: z.string().trim().min(1),
  text: z.string().trim().min(1).max(100_000),
  threadId: z.string().min(1).nullable().optional(),
});

export const QueueTargetBodySchema = z.object({
  recipientId: z.string().trim().min(1),
  threadId: z.string().min(1).nullable().optional(),
});

export const MoveQueueMessageBodySchema = z.object({
  recipientId: z.string().trim().min(1),
  newIndex: z.number().int().min(0),
  threadId: z.string().min(1).nullable().optional(),
});

export const QueueEditLeaseBodySchema = z.object({
  recipientId: z.string().trim().min(1),
  threadId: z.string().min(1).nullable().optional(),
  ttlMs: z.number().int().min(1000).max(120_000).optional(),
});

export interface QueueEditLeaseInput extends QueueItemTargetInput {
  readonly ttlMs?: number;
}

export interface QueueEditLeaseAcquireResult {
  readonly acquired: boolean;
  readonly messageId: string;
  readonly expiresAt?: string;
  readonly ttlMs?: number;
}

export interface QueueEditLeaseReleaseResult {
  readonly released: boolean;
  readonly messageId: string;
}

export const RewindPreviewBodySchema = z.object({
  targetMessageId: z.string().min(1),
  includeTarget: z.boolean().optional(),
  threadId: z.string().min(1).nullable().optional(),
});

export const RewindCommitBodySchema = z.object({
  targetMessageId: z.string().min(1),
  includeTarget: z.boolean().optional(),
  restoreFiles: z.boolean(),
  abortActive: z.boolean().optional(),
  threadId: z.string().min(1).nullable().optional(),
});

export const ForkConversationBodySchema = z.object({
  targetMessageId: z.string().min(1),
  title: z.string().trim().min(1).max(200).optional(),
  threadId: z.string().min(1).nullable().optional(),
});

export interface DaemonHistoryActionsFacade {
  listConversationQueue(conversationId: string, threadId?: string | null): ConversationQueueItem[];
  updateConversationQueueItem(
    conversationId: string,
    messageId: string,
    input: UpdateConversationQueueItemInput,
  ): { item: ConversationQueueItem; items: ConversationQueueItem[] };
  cancelConversationQueueItem(
    conversationId: string,
    messageId: string,
    input: QueueItemTargetInput,
  ): { cancelled: boolean; items: ConversationQueueItem[] };
  promoteConversationQueueItem(
    conversationId: string,
    messageId: string,
    input: QueueItemTargetInput,
  ): Promise<{ outcome: QueuePromoteOutcome; items: ConversationQueueItem[] }>;
  moveConversationQueueItem(
    conversationId: string,
    messageId: string,
    input: MoveConversationQueueItemInput,
  ): { items: ConversationQueueItem[] };
  acquireQueueEditLease?(
    conversationId: string,
    messageId: string,
    input: QueueEditLeaseInput,
  ): QueueEditLeaseAcquireResult;
  releaseQueueEditLease?(
    conversationId: string,
    messageId: string,
    input: QueueItemTargetInput,
  ): QueueEditLeaseReleaseResult;
  previewConversationRewind(conversationId: string, input: RewindPreviewInput): Promise<RewindPreviewResult>;
  commitConversationRewind(conversationId: string, input: RewindCommitInput): Promise<RewindCommitResult>;
  forkConversation(
    conversationId: string,
    input: ForkConversationInput,
  ): Promise<{ conversation: ConversationRecord; forkStrategy?: 'native-turn' | 'native-latest' | 'epoch-handoff' }>;
  listGroupWakes(conversationId: string, threadId?: string | null): GroupWakeRecord[];
  cancelGroupWake(
    conversationId: string,
    partnerId: string,
    threadId?: string | null,
  ): { cancelled: boolean; wakes: GroupWakeRecord[] };
  steerGroupWake(
    conversationId: string,
    partnerId: string,
    threadId?: string | null,
  ): Promise<GroupWakeSteerResult>;
}
