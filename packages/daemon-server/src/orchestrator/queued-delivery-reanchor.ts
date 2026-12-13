/**
 * Purpose: Orchestration helpers for queued-message re-anchoring on session entry, snapshot refresh, and cancel sync.
 * Context: Keeps scope-session-lifecycle.ts, conversation-history-service.ts, and group-wake-service.ts under 500 lines.
 * Exports/Usage: Export reanchorQueuedMessagesOnDelivery, reanchorAndRefreshQueuedMessages, and syncCancelledQueuedMessages.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), ../db/queued-message-reanchor.ts, ../db/turn-snapshot-store.ts, and ./workspace-snapshot-service.ts.
 */
import type { ChatMessageRecord, DaemonStreamEnvelope, DaemonStreamPayload } from '../contracts.ts';
import {
  deletePendingQueuedMessage,
  reanchorMessageToLatest,
} from '../db/queued-message-reanchor.ts';
import type { DaemonSqliteStore } from '../db/sqlite-store.ts';
import { TurnSnapshotStore } from '../db/turn-snapshot-store.ts';
import { WorkspaceSnapshotService } from './workspace-snapshot-service.ts';

type StreamEmitterFn = (input: {
  conversationId?: string;
  threadId?: string | null;
  timestamp?: string;
  payload: DaemonStreamPayload;
}) => DaemonStreamEnvelope;

function emitReanchoredMessageCreated(
  emitStreamEvent: StreamEmitterFn,
  message: ChatMessageRecord,
): void {
  emitStreamEvent({
    conversationId: message.conversationId,
    threadId: message.threadId,
    timestamp: message.createdAt,
    payload: { type: 'message_created', message },
  });
}

export function reanchorQueuedMessagesOnDelivery(deps: {
  readonly store: DaemonSqliteStore;
  readonly emitStreamEvent: StreamEmitterFn;
  readonly messageIds: readonly string[];
  readonly deliveredAt?: string;
}): ChatMessageRecord[] {
  if (deps.messageIds.length === 0 || !deps.store.db.isOpen) return [];
  const deliveredAt = deps.deliveredAt ?? new Date().toISOString();
  const reanchored: ChatMessageRecord[] = [];
  for (const messageId of deps.messageIds) {
    if (!messageId) continue;
    const updated = reanchorMessageToLatest(deps.store.db, deps.store, { messageId, deliveredAt });
    if (!updated) continue;
    reanchored.push(updated);
    emitReanchoredMessageCreated(deps.emitStreamEvent, updated);
  }
  return reanchored;
}

async function refreshSnapshotForReanchoredMessage(
  store: DaemonSqliteStore,
  message: ChatMessageRecord,
): Promise<void> {
  const conv = store.getConversation(message.conversationId);
  if (!conv) return;
  const snapshotStore = new TurnSnapshotStore(store.db);
  const existingSnapshot = snapshotStore.getSnapshot(message.conversationId, message.id);
  if (!existingSnapshot) return;
  const snapshotService = new WorkspaceSnapshotService(snapshotStore);
  const extraDirs = Array.isArray(conv.meta?.extraDirs)
    ? conv.meta.extraDirs.filter((d): d is string => typeof d === 'string')
    : undefined;
  await snapshotService.capturePreTurnSnapshot({
    conversationId: message.conversationId,
    threadId: message.threadId,
    userMessageId: message.id,
    messageRowId: message.rowId,
    cwd: conv.cwd,
    ...(extraDirs ? { extraDirs } : {}),
  });
}

export async function refreshReanchoredSnapshots(
  store: DaemonSqliteStore,
  reanchored: readonly ChatMessageRecord[],
): Promise<void> {
  if (reanchored.length === 0 || !store.db.isOpen) return;
  for (const msg of reanchored) {
    try {
      await refreshSnapshotForReanchoredMessage(store, msg);
    } catch {
      // Best-effort snapshot refresh must never block queued turn delivery.
    }
  }
}

export async function reanchorAndRefreshQueuedMessages(deps: {
  readonly store: DaemonSqliteStore;
  readonly emitStreamEvent: StreamEmitterFn;
  readonly messageIds: readonly string[];
  readonly deliveredAt?: string;
}): Promise<ChatMessageRecord[]> {
  const reanchored = reanchorQueuedMessagesOnDelivery(deps);
  await refreshReanchoredSnapshots(deps.store, reanchored);
  return reanchored;
}

export function syncCancelledQueuedMessages(
  store: DaemonSqliteStore,
  emitStreamEvent: StreamEmitterFn,
  messageIds: readonly string[],
): ChatMessageRecord[] {
  if (!store.db.isOpen) return [];
  const removed: ChatMessageRecord[] = [];
  for (const messageId of messageIds) {
    if (!messageId) continue;
    const deleted = deletePendingQueuedMessage(store.db, messageId);
    if (deleted) removed.push(deleted);
  }
  if (removed.length === 0) return removed;
  const first = removed[0];
  emitStreamEvent({
    conversationId: first.conversationId,
    threadId: first.threadId,
    payload: {
      type: 'messages_rewound',
      conversationId: first.conversationId,
      threadId: first.threadId,
      targetMessageId: first.id,
      includeTarget: true,
      removedMessageIds: removed.map((m) => m.id),
      restoredFiles: [],
    },
  });
  return removed;
}
