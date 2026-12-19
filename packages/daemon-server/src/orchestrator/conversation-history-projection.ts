/**
 * Purpose: Pure history projection, pagination, queue mapping, and write-invalidated settled-message-count cache.
 * Context: Extracted from conversation-history-service.ts to cut hotspot size and eliminate duplicate DB/projection work (Cindy #15188, T3Code #54266).
 * Exports/Usage: Export SettledMessageCountCache, querySettledMessageCount, countSettledMessages, projectConversationQueueItems, paginateHistoryMessages, projectRewindMessageSplit, and pure scope/error helpers.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), node:sqlite, ../contracts.ts, ../db/sqlite-store.ts, and ../db/turn-snapshot-store.ts.
 */
import type { DatabaseSync } from 'node:sqlite';
import type { PartnerDeliveryTarget } from '@multiagent/agent-bridge';
import type { ImageAttachment, SteerFallbackReason } from '@multiagent/agent-bridge/contracts';
import type {
  ChatMessageRecord,
  ConversationQueueItem,
  ConversationRecord,
  MessagesPageResult,
  RewindAffectedFile,
} from '../contracts.ts';
import { buildScopeKey, type DaemonSqliteStore } from '../db/sqlite-store.ts';
import type { TurnSnapshotStore } from '../db/turn-snapshot-store.ts';
import { dt } from '../i18n/index.ts';
import type { PartnerSessionPool } from './session-pool.ts';
import type { QueuedTurnProvenance } from './queued-turn-metadata.ts';
import { extractTouchedFilesFromMessages, type WorkspaceSnapshotService } from './workspace-snapshot-service.ts';

const INTERNAL_PROMPT_SUFFIX_RE =
  /\n\n<(?:companion_brief|group_blackboard|group_roster|affairs|workflow_state|epoch_handoff|perceived_intent|requested_skills|referenced_chat_messages|partner_companion_memory|partner_group_private_memory)\b[\s\S]*$/;

export interface RawOrchestrationQueueEntry {
  readonly messageId: string;
  readonly senderId: string;
  readonly text: string;
  readonly deliveryMode: 'queue' | 'steer';
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface ProjectedQueueEntryMeta {
  readonly visible: boolean;
  readonly displayText?: string;
}

export function splitPromptTextAndSuffix(text: string): { displayText: string; internalSuffix: string } {
  const match = INTERNAL_PROMPT_SUFFIX_RE.exec(text);
  if (!match) return { displayText: text, internalSuffix: '' };
  return { displayText: text.slice(0, match.index), internalSuffix: match[0] };
}

export function extractEditablePromptWrappers(
  rawText: string,
  provenance?: QueuedTurnProvenance,
): { internalPrefix: string; internalSuffix: string } {
  if (provenance && (provenance.internalPrefix !== undefined || provenance.internalSuffix !== undefined)) {
    return {
      internalPrefix: provenance.internalPrefix ?? '',
      internalSuffix: provenance.internalSuffix ?? '',
    };
  }
  const { internalSuffix } = splitPromptTextAndSuffix(rawText);
  return { internalPrefix: '', internalSuffix };
}

export function resolveVisibleMoveRawIndex(
  entries: readonly RawOrchestrationQueueEntry[],
  isVisible: (entry: RawOrchestrationQueueEntry) => boolean,
  requestedVisibleIndex: number,
): number {
  const visibleRawIndices: number[] = [];
  for (let i = 0; i < entries.length; i += 1) {
    if (isVisible(entries[i])) visibleRawIndices.push(i);
  }
  if (visibleRawIndices.length === 0) return Math.max(0, Math.trunc(requestedVisibleIndex));
  const clamped = Math.max(0, Math.min(visibleRawIndices.length - 1, Math.trunc(requestedVisibleIndex)));
  return visibleRawIndices[clamped];
}

export function createCodedError(status: number, code: string, message: string): Error & { status: number; code: string } {
  return Object.assign(new Error(message), { status, code });
}

export function mapQueueError(err: unknown): never {
  if (err && typeof err === 'object' && 'code' in err) {
    const code = String((err as { code?: unknown }).code ?? '');
    const msg = err instanceof Error ? err.message : 'Queue operation failed.';
    if (code === 'QUEUE_MESSAGE_NOT_FOUND') throw createCodedError(404, code, msg);
    if (code === 'QUEUE_CHANGED') throw createCodedError(409, code, msg);
    if (code === 'EMPTY_MESSAGE' || code === 'INVALID_RECIPIENT') throw createCodedError(400, code, msg);
  }
  throw err;
}

export function parseScopeKey(scopeKey: string): { conversationId: string; threadId: string | null; partnerId: string } | undefined {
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

export function buildTargetScopeKey(
  conversationId: string,
  recipientId: string,
  threadId: string | null,
): { scopeKey: string; partnerId: string } {
  if (!recipientId.includes('::')) {
    return { scopeKey: buildScopeKey(conversationId, threadId, recipientId), partnerId: recipientId };
  }
  const parsed = parseScopeKey(recipientId);
  if (!parsed || parsed.conversationId !== conversationId) {
    throw createCodedError(400, 'INVALID_RECIPIENT', `Recipient "${recipientId}" does not belong to conversation ${conversationId}.`);
  }
  return { scopeKey: recipientId, partnerId: parsed.partnerId };
}

export function projectConversationQueueItems(
  conversation: ConversationRecord,
  threadId: string | null,
  getQueueItems: (scopeKey: string) => readonly RawOrchestrationQueueEntry[],
  resolveEntryMeta?: (scopeKey: string, entry: RawOrchestrationQueueEntry) => ProjectedQueueEntryMeta,
): ConversationQueueItem[] {
  const items: ConversationQueueItem[] = [];
  for (const member of conversation.members) {
    const scopeKey = buildScopeKey(conversation.id, threadId, member.partnerId);
    const entries = getQueueItems(scopeKey);
    let visiblePos = 0;
    for (const m of entries) {
      const meta = resolveEntryMeta?.(scopeKey, m);
      if (meta && !meta.visible) continue;
      items.push({
        messageId: m.messageId,
        conversationId: conversation.id,
        threadId,
        recipientId: member.partnerId,
        senderId: m.senderId,
        text: meta?.displayText ?? splitPromptTextAndSuffix(m.text).displayText,
        deliveryMode: m.deliveryMode,
        position: visiblePos,
        createdAt: m.createdAt,
        updatedAt: m.updatedAt,
      });
      visiblePos += 1;
    }
  }
  return items;
}

export function resolveDraftText(messages: readonly ChatMessageRecord[], target: ChatMessageRecord): string {
  if (target.senderKind === 'user') return target.content;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i].rowId <= target.rowId && messages[i].senderKind === 'user') return messages[i].content;
  }
  return '';
}

export function collectFallbackTouchedFiles(params: {
  conversationId: string;
  cwd: string;
  removedMessages: readonly ChatMessageRecord[];
  snapshotStore: TurnSnapshotStore;
}): RewindAffectedFile[] {
  const removedIds = new Set<string>();
  for (const m of params.removedMessages) {
    removedIds.add(m.id);
    if (m.turnId) removedIds.add(m.turnId);
  }
  const bbFiles = params.snapshotStore.listBlackboardTouchedFiles(
    params.conversationId,
    removedIds,
    params.removedMessages[0]?.createdAt, params.removedMessages[0]?.threadId,
  );
  const msgFiles = extractTouchedFilesFromMessages(params.removedMessages, params.cwd);
  return [...new Set([...msgFiles, ...bbFiles])].sort().map((p) => ({ path: p, status: 'unknown' }));
}

export function countSettledMessages(messages: readonly ChatMessageRecord[]): number {
  let settled = 0;
  for (const msg of messages) {
    if (msg.meta?.queuedPending !== true) settled += 1;
  }
  return settled;
}

export function projectRewindMessageSplit(
  scopeMessages: readonly ChatMessageRecord[],
  targetRowId: number,
  includeTarget: boolean,
): { keptMessages: ChatMessageRecord[]; removedMessages: ChatMessageRecord[]; settledCount: number } {
  const keptMessages: ChatMessageRecord[] = [];
  const removedMessages: ChatMessageRecord[] = [];
  let settledCount = 0;
  for (const msg of scopeMessages) {
    if (msg.meta?.queuedPending !== true) settledCount += 1;
    const removed = includeTarget ? msg.rowId >= targetRowId : msg.rowId > targetRowId;
    if (removed) removedMessages.push(msg);
    else keptMessages.push(msg);
  }
  return { keptMessages, removedMessages, settledCount };
}

function historyPageLimit(limit?: number) {
  return Math.max(1, Math.min(limit ?? 200, 1000));
}

export function paginateHistoryMessages(
  messages: readonly ChatMessageRecord[],
  options: { afterRowId?: number; beforeRowId?: number; latest?: boolean; limit?: number } = {},
): MessagesPageResult {
  const limit = historyPageLimit(options.limit);
  let filtered = messages;
  if (options.afterRowId !== undefined) {
    filtered = filtered.filter((m) => m.rowId > options.afterRowId!);
  }
  if (options.beforeRowId !== undefined) {
    filtered = filtered.filter((m) => m.rowId < options.beforeRowId!);
  }
  const reverseMode = options.beforeRowId !== undefined || options.latest === true;
  const hasMore = filtered.length > limit;
  const sliced = reverseMode ? filtered.slice(-limit) : filtered.slice(0, limit);
  return {
    messages: sliced,
    hasMore,
    oldestRowId: sliced[0]?.rowId ?? null,
    newestRowId: sliced[sliced.length - 1]?.rowId ?? null,
  };
}

export function querySettledMessageCount(db: DatabaseSync, conversationId: string, threadId: string | null): number {
  const threadClause = threadId === null ? 'thread_id IS NULL' : 'thread_id = ?';
  const sql = `SELECT COUNT(*) AS cnt FROM messages WHERE conversation_id = ? AND ${threadClause} AND (meta_json IS NULL OR NOT json_valid(meta_json) OR json_extract(meta_json, '$.queuedPending') IS NOT 1)`;
  const row = (threadId === null ? db.prepare(sql).get(conversationId) : db.prepare(sql).get(conversationId, threadId)) as
    | { cnt?: number }
    | undefined;
  return Number(row?.cnt ?? 0);
}

export function buildHistoryScopeCacheKey(conversationId: string, threadId: string | null): string {
  return `${conversationId}::${threadId ?? 'main'}`;
}

export class SettledMessageCountCache {
  readonly #entries = new Map<string, { count: number; revision: string | number }>();

  get size(): number {
    return this.#entries.size;
  }

  get(conversationId: string, threadId: string | null, revision?: string | number): number | undefined {
    const entry = this.#entries.get(buildHistoryScopeCacheKey(conversationId, threadId));
    if (!entry) return undefined;
    if (revision !== undefined && entry.revision !== revision) return undefined;
    return entry.count;
  }

  set(conversationId: string, threadId: string | null, count: number, revision: string | number = 0): number {
    this.#entries.set(buildHistoryScopeCacheKey(conversationId, threadId), { count, revision });
    return count;
  }

  getOrCompute(
    conversationId: string,
    threadId: string | null,
    compute: () => number,
    revision: string | number = 0,
  ): number {
    const cached = this.get(conversationId, threadId, revision);
    if (cached !== undefined) return cached;
    return this.set(conversationId, threadId, compute(), revision);
  }

  invalidate(conversationId: string, threadId?: string | null): void {
    if (threadId !== undefined) {
      this.#entries.delete(buildHistoryScopeCacheKey(conversationId, threadId));
      return;
    }
    const prefix = `${conversationId}::`;
    for (const key of this.#entries.keys()) {
      if (key.startsWith(prefix)) this.#entries.delete(key);
    }
  }

  clear(): void {
    this.#entries.clear();
  }
}

export function installHistoryStoreInvalidationHooks(store: DaemonSqliteStore, cache: SettledMessageCountCache): void {
  const origAppend = store.appendMessage.bind(store);
  store.appendMessage = (input) => {
    const res = origAppend(input);
    if (!res.deduplicated) cache.invalidate(res.message.conversationId, res.message.threadId);
    return res;
  };
  const origDelete = store.deleteConversationCascade.bind(store);
  store.deleteConversationCascade = (conversationId) => {
    cache.invalidate(conversationId);
    return origDelete(conversationId);
  };
}

export function buildPromoteDeliveryTarget(sessionPool: PartnerSessionPool, daemonSessionId?: string): PartnerDeliveryTarget {
  return {
    isBusy: () => Boolean(daemonSessionId),
    resumeWithPrompt: async () => {},
    steerActiveTurn: async (text: string, attachments?: readonly ImageAttachment[]) => {
      if (!daemonSessionId) return { outcome: 'fallback_queued', reason: 'STEER_UNSUPPORTED' satisfies SteerFallbackReason };
      if (sessionPool.isBrokerBacked && sessionPool.brokerClient) {
        return sessionPool.brokerClient.request<{ outcome: 'injected' | 'fallback_queued'; reason?: SteerFallbackReason }>('session.steer', {
          daemonSessionId, text, ...(attachments?.length ? { attachments } : {}),
        });
      }
      const handle = sessionPool.daemon.getSession(daemonSessionId);
      if (!handle) return { outcome: 'fallback_queued', reason: 'STEER_UNSUPPORTED' satisfies SteerFallbackReason };
      return handle.steer(attachments?.length ? { text, attachments } : { text });
    },
    requestSafeStop: async () => 'no-active-turn',
  };
}

export async function evaluateRewindFilesPlan(params: {
  conv: ConversationRecord;
  threadId: string | null;
  target: ChatMessageRecord;
  includeTarget: boolean;
  removedMessages: readonly ChatMessageRecord[];
  snapshotStore: TurnSnapshotStore;
  snapshotService: WorkspaceSnapshotService;
}): Promise<{ affectedFiles: RewindAffectedFile[]; canRestoreFiles: boolean; unavailableReason?: string }> {
  const { conv, threadId, target, includeTarget, removedMessages, snapshotStore, snapshotService } = params;
  if (removedMessages.length === 0) {
    return { affectedFiles: [], canRestoreFiles: false, unavailableReason: dt('orchestrator.rewind.noFollowingMessages') };
  }
  const snapshot = snapshotStore.findCutoffSnapshot(conv.id, threadId, target, includeTarget);
  const isGit = await snapshotService.isGitWorkspace(conv.cwd);
  if (!isGit) {
    const files = collectFallbackTouchedFiles({ conversationId: conv.id, cwd: conv.cwd, removedMessages, snapshotStore });
    return { affectedFiles: files, canRestoreFiles: false, unavailableReason: dt('orchestrator.rewind.notGitWorkspace') };
  }
  if (!snapshot || !snapshot.isGit) {
    const files = collectFallbackTouchedFiles({ conversationId: conv.id, cwd: conv.cwd, removedMessages, snapshotStore });
    return { affectedFiles: files, canRestoreFiles: false, unavailableReason: dt('orchestrator.rewind.noSnapshot') };
  }
  const { affectedFiles } = await snapshotService.computeRestorePlan(conv.cwd, snapshot);
  if (affectedFiles.length === 0) {
    return { affectedFiles: [], canRestoreFiles: false, unavailableReason: dt('orchestrator.rewind.noFileChanges') };
  }
  return { affectedFiles, canRestoreFiles: true };
}
