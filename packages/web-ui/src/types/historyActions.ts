/**
 * Purpose: Frozen Track T12 Web UI DTOs and SSE stream payload types for queue control, rewind, and fork.
 * Context: Mirrors @multiagent/daemon-server queue, rewind, and fork REST/SSE contracts cleanly.
 * Exports/Usage: Re-exported from src/types/index.ts for historyAndQueueClient, daemonState, daemonStore, and UI components.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true, verbatimModuleSyntax: true).
 */
import type { ConversationRecord } from './index.ts';

export type QueueDeliveryMode = 'queue' | 'steer';

export interface ConversationQueueItem {
  messageId: string;
  conversationId: string;
  threadId: string | null;
  recipientId: string;
  senderId: string;
  text: string;
  deliveryMode: QueueDeliveryMode;
  position: number;
  createdAt: string;
  updatedAt: string;
}

export interface ConversationQueueListResponse {
  items: ConversationQueueItem[];
}

export interface UpdateQueuedMessageInput {
  recipientId: string;
  text: string;
  threadId?: string | null;
}

export interface UpdateQueuedMessageResult {
  item: ConversationQueueItem;
  items: ConversationQueueItem[];
}

export interface CancelQueuedMessageResult {
  cancelled: boolean;
  items: ConversationQueueItem[];
}

export type PromoteQueuedMessageOutcome = 'injected' | 'fallback_queued' | 'promoted';

export interface PromoteQueuedMessageInput {
  recipientId: string;
  threadId?: string | null;
}

export interface PromoteQueuedMessageResult {
  outcome: PromoteQueuedMessageOutcome;
  items: ConversationQueueItem[];
}

export interface MoveQueuedMessageInput {
  recipientId: string;
  newIndex: number;
  threadId?: string | null;
}

export interface MoveQueuedMessageResult {
  items: ConversationQueueItem[];
}

export type RewindAffectedFileStatus = 'modified' | 'added' | 'deleted' | 'unknown';

export interface RewindAffectedFile {
  path: string;
  status: RewindAffectedFileStatus;
}

export interface RewindPreviewInput {
  targetMessageId: string;
  includeTarget?: boolean;
  threadId?: string | null;
}

export interface RewindPreviewResult {
  conversationId: string;
  targetMessageId: string;
  includeTarget: boolean;
  messagesToRemove: number;
  affectedFiles: RewindAffectedFile[];
  canRestoreFiles: boolean;
  unavailableReason?: string;
  draftText: string;
}

export interface RewindCommitInput {
  targetMessageId: string;
  includeTarget?: boolean;
  restoreFiles: boolean;
  abortActive?: boolean;
  threadId?: string | null;
}

export interface RewindCommitResult {
  conversationId: string;
  threadId: string | null;
  targetMessageId: string;
  includeTarget: boolean;
  removedMessageIds: string[];
  removedCount: number;
  restoredFiles: string[];
  draftText: string;
}

export interface ForkConversationInput {
  targetMessageId: string;
  title?: string;
  threadId?: string | null;
}

export interface ForkConversationResult {
  conversation: ConversationRecord;
}

export interface QueueUpdatedStreamPayload {
  type: 'queue_updated';
  conversationId: string;
  threadId: string | null;
  items: ConversationQueueItem[];
}

export interface MessagesRewoundStreamPayload {
  type: 'messages_rewound';
  conversationId: string;
  threadId: string | null;
  targetMessageId: string;
  includeTarget: boolean;
  removedMessageIds: string[];
  restoredFiles: string[];
}
