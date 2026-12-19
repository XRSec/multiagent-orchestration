/** Purpose: Persist topic overrides and update just the matching thread record.
 * Context: Serialize rapid slider and model changes per topic on one daemon connection.
 * Usage: buildThreadRuntimeActions from the Phase 6 store. */
import type { TopicThreadRecord, UpdateConversationRuntimeConfigInput } from '../types/index.ts';
import type { StoreRuntime } from './daemonSse.ts';

export interface ThreadRuntimeActions {
  patchThreadRuntime(conversationId: string, threadId: string, patch: UpdateConversationRuntimeConfigInput): Promise<TopicThreadRecord>;
}

function mergeThread(rows: TopicThreadRecord[], updated: TopicThreadRecord) {
  if (!rows.some((row) => row.id === updated.id)) return [...rows, updated];
  return rows.map((row) => row.id === updated.id ? { ...updated, updatedAt: row.updatedAt > updated.updatedAt ? row.updatedAt : updated.updatedAt } : row);
}

const pendingByStore = new WeakMap<StoreRuntime, Map<string, Promise<TopicThreadRecord>>>();

export function pendingTopicChange(rt: StoreRuntime, threadId?: string | null) {
  return threadId ? pendingByStore.get(rt)?.get(threadId) : undefined;
}

export function buildThreadRuntimeActions(rt: StoreRuntime): ThreadRuntimeActions {
  const pending = new Map<string, Promise<TopicThreadRecord>>();
  pendingByStore.set(rt, pending);
  return {
    patchThreadRuntime(conversationId, threadId, patch) {
      const client = rt.getClient();
      const save = async () => {
        if (!client.updateThreadRuntimeConfig) throw new Error('Thread runtime configuration unavailable');
        const updated = await client.updateThreadRuntimeConfig(conversationId, threadId, patch);
        if (updated.conversationId !== conversationId || updated.id !== threadId) throw new Error('Thread runtime scope mismatch');
        if (client !== rt.getClient()) throw new Error('Daemon connection changed');
        rt.setState((prev) => ({ ...prev, threadsByConv: {
          ...prev.threadsByConv, [conversationId]: mergeThread(prev.threadsByConv[conversationId] ?? [], updated),
        } }));
        return updated;
      };
      const previous = pending.get(threadId);
      const result = previous ? previous.then(save, save) : save();
      pending.set(threadId, result);
      return result.finally(() => { if (pending.get(threadId) === result) pending.delete(threadId); });
    },
  };
}
