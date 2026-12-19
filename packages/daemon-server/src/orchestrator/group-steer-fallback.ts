/**
 * Purpose: Multi-member group user steer fallback identity, queue visibility, and mixed-dispatch delivery helpers.
 * Context: Preserves original userMessage.id and queue_updated SSE visibility when group steer hits INPUT_BOUNDARY_BUSY.
 * Exports/Usage: Export shouldPreserveUserMessageIdForDispatch, shouldEmitQueueUpdatedAfterDispatch, and markMixedDispatchAlreadyDelivered.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), ../contracts.ts, ../db/schema.ts, ../db/sqlite-store.ts, and ./group-wake-coalescer.ts.
 */
import type { ConversationRecord, MessageDispatchResult } from '../contracts.ts';
import { mapMessageRow, type SqlRow } from '../db/schema.ts';
import type { DaemonSqliteStore } from '../db/sqlite-store.ts';
import { isTrueMultiMemberGroupChat } from './group-wake-coalescer.ts';

export function shouldPreserveUserMessageIdForDispatch(
  conversation: Pick<ConversationRecord, 'kind' | 'dedicatedPartnerId' | 'members'>,
  deliveryMode?: string,
): boolean {
  return !isTrueMultiMemberGroupChat(conversation) || deliveryMode === 'steer';
}

export function shouldEmitQueueUpdatedAfterDispatch(
  conversation: Pick<ConversationRecord, 'kind' | 'dedicatedPartnerId' | 'members'>,
  dispatches: readonly MessageDispatchResult[],
  deliveryMode?: string,
): boolean {
  if (!dispatches.some((d) => d.action === 'queued')) return false;
  if (!isTrueMultiMemberGroupChat(conversation)) return true;
  return deliveryMode === 'steer';
}

export function markMixedDispatchAlreadyDelivered(
  store: DaemonSqliteStore,
  messageId: string,
  deliveredAt?: string,
): void {
  store.withTransaction(() => {
    const row = store.db.prepare('SELECT * FROM messages WHERE id = ?').get(messageId) as SqlRow | undefined;
    if (!row) return;
    const existing = mapMessageRow(row);
    if (existing.meta?.queuedPending === true || typeof existing.meta?.deliveredAt === 'string') return;
    const nextMeta: Record<string, unknown> = {
      ...(existing.meta ?? {}),
      deliveredAt: deliveredAt ?? existing.createdAt,
    };
    store.db.prepare('UPDATE messages SET meta_json = ? WHERE id = ?').run(JSON.stringify(nextMeta), messageId);
  });
}
