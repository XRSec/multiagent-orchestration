/**
 * Purpose: Write-through SQLite binding, double-send dispatching guard, and post-reconcile queue recovery.
 * Context: Bridges PartnerOrchestrationHub in memory with PendingQueueStore and PartnerSessionPool across hot restarts.
 * Exports/Usage: Export PendingQueueRecovery and PendingQueueRecoveryOptions from './pending-queue-recovery.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), ../db/pending-queue-store.ts, ../db/sqlite-store.ts, ./session-pool.ts.
 */
import { resolveScopedRuntimeConfig } from '../db/thread-runtime-config-store.ts';
import type { HarnessId, QueuedPartnerMessage } from '@multiagent/agent-bridge/contracts';
import type { ConversationRecord, DaemonStreamEnvelope } from '../contracts.ts';
import { inferLegacyQueueVisibility } from '../db/pending-queue-migration.ts';
import {
  PendingQueueStore,
  toQueuedPartnerMessage,
  type PendingQueueItemMeta,
  type PendingQueueItemRecord,
} from '../db/pending-queue-store.ts';
import { buildScopeKey, type DaemonSqliteStore } from '../db/sqlite-store.ts';
import { extractPromptWrappers, type QueuedTurnProvenance } from './queued-turn-metadata.ts';
import type { PartnerSessionPool } from './session-pool.ts';

export interface PendingQueueRecoveryOptions {
  readonly store: DaemonSqliteStore;
  readonly pendingStore: PendingQueueStore;
  readonly sessionPool: PartnerSessionPool;
  readonly subscribeStream: (listener: (envelope: DaemonStreamEnvelope) => void) => () => void;
  readonly emitQueueUpdated: (conversationId: string, threadId: string | null) => void;
}

interface ParsedScopeKey {
  readonly conversationId: string;
  readonly threadId: string | null;
  readonly partnerId: string;
}

interface ScopeDrainCandidate {
  readonly scopeKey: string;
  readonly conversationId: string;
  readonly threadId: string | null;
  readonly partnerId: string;
  readonly harness: HarnessId;
  readonly cwd: string;
}

function parseScopeKey(scopeKey: string): ParsedScopeKey | undefined {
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

function groupRowsByScope(rows: readonly PendingQueueItemRecord[]): Map<string, PendingQueueItemRecord[]> {
  const grouped = new Map<string, PendingQueueItemRecord[]>();
  for (const row of rows) {
    let list = grouped.get(row.scopeKey);
    if (!list) {
      list = [];
      grouped.set(row.scopeKey, list);
    }
    list.push(row);
  }
  return grouped;
}

export class PendingQueueRecovery {
  readonly #opts: PendingQueueRecoveryOptions;
  readonly #activeDispatchingByScope = new Map<string, string>();
  #unsubscribeStream?: () => void;
  #bound = false;

  constructor(options: PendingQueueRecoveryOptions) {
    this.#opts = options;
  }

  bind(): void {
    if (this.#bound) return;
    this.#bound = true;
    const hub = this.#opts.sessionPool.orchestration;
    hub.setMutationObserver((scopeKey, items) => {
      this.#opts.pendingStore.replaceScopeQueue(scopeKey, items, (item) => this.#resolvePersistMeta(scopeKey, item));
    });
    const prevDrain = hub.drainNextForRecipient.bind(hub);
    hub.drainNextForRecipient = (recipientId: string) => {
      const drained = prevDrain(recipientId);
      if (drained) {
        this.#activeDispatchingByScope.set(recipientId, drained.message.messageId);
        this.#opts.pendingStore.markDispatching(
          recipientId,
          drained.message,
          this.#resolvePersistMeta(recipientId, drained.message),
        );
      }
      return drained;
    };
    this.#unsubscribeStream = this.#opts.subscribeStream((env) => this.#handleStreamEnvelope(env));
  }

  dispose(): void {
    this.#unsubscribeStream?.();
    this.#unsubscribeStream = undefined;
    this.#opts.sessionPool.orchestration.setMutationObserver(undefined);
    this.#activeDispatchingByScope.clear();
  }

  async recoverPendingQueues(): Promise<number> {
    const grouped = groupRowsByScope(this.#opts.pendingStore.listAll());
    if (grouped.size === 0) return 0;
    const drainCandidates: ScopeDrainCandidate[] = [];
    const queueEmitTargets = new Map<string, { conversationId: string; threadId: string | null }>();
    let recoveredCount = 0;

    for (const [scopeKey, rows] of grouped.entries()) {
      const result = this.#recoverSingleScope(scopeKey, rows);
      if (!result) continue;
      recoveredCount += result.hydratedCount;
      if (result.hydratedCount > 0) {
        const key = `${result.conversationId}::${result.threadId ?? ''}`;
        queueEmitTargets.set(key, { conversationId: result.conversationId, threadId: result.threadId });
      }
      if (result.drainCandidate) drainCandidates.push(result.drainCandidate);
    }
    for (const target of queueEmitTargets.values()) {
      this.#opts.emitQueueUpdated(target.conversationId, target.threadId);
    }
    for (const candidate of drainCandidates) {
      await this.#drainCandidate(candidate);
    }
    return recoveredCount;
  }

  #resolveDrainHarness(conv: ConversationRecord, parsed: ParsedScopeKey) {
    const member = conv.members.find((m) => m.partnerId === parsed.partnerId);
    const partner = this.#opts.store.getPartner(parsed.partnerId);
    if (!member && !partner) {
      return null;
    }
    const persisted = this.#opts.store.getPartnerScopeSession(conv.id, parsed.threadId, parsed.partnerId);
    const runtime = parsed.threadId ? resolveScopedRuntimeConfig(this.#opts.store, conv.id, parsed.threadId) : conv.runtimeConfig;
    return persisted?.harness ?? runtime?.harness ?? member?.harness ?? partner?.defaultHarness ?? 'claude-code';
  }

  #recoverSingleScope(
    scopeKey: string,
    rows: readonly PendingQueueItemRecord[],
  ): { conversationId: string; threadId: string | null; hydratedCount: number; drainCandidate?: ScopeDrainCandidate } | null {
    const parsed = parseScopeKey(scopeKey);
    const conv = parsed ? this.#opts.store.getConversation(parsed.conversationId) : undefined;
    if (!parsed || !conv || conv.trashedAt !== null) {
      this.#opts.pendingStore.clearScope(scopeKey);
      return null;
    }
    if (parsed.threadId !== null && this.#opts.store.getThread(parsed.threadId)?.conversationId !== conv.id) {
      this.#opts.pendingStore.clearScope(scopeKey);
      return null;
    }
    const harness = this.#resolveDrainHarness(conv, parsed);
    if (!harness) {
      this.#opts.pendingStore.clearScope(scopeKey);
      return null;
    }
    const isRunning = this.#isScopeRunning(conv.id, scopeKey);
    const finalQueued = this.#reconcileScopeRows(scopeKey, rows, isRunning);
    this.#opts.sessionPool.orchestration.hydrateQueue(scopeKey, finalQueued);
    if (finalQueued.length === 0 || isRunning) {
      return { conversationId: conv.id, threadId: parsed.threadId, hydratedCount: finalQueued.length };
    }
    return {
      conversationId: conv.id,
      threadId: parsed.threadId,
      hydratedCount: finalQueued.length,
      drainCandidate: {
        scopeKey,
        conversationId: conv.id,
        threadId: parsed.threadId,
        partnerId: parsed.partnerId,
        harness,
        cwd: conv.cwd,
      },
    };
  }

  #reconcileScopeRows(
    scopeKey: string,
    rows: readonly PendingQueueItemRecord[],
    isRunning: boolean,
  ): QueuedPartnerMessage[] {
    const inFlightId = this.#activeDispatchingByScope.get(scopeKey);
    const dispatchingRows: PendingQueueItemRecord[] = [];
    const queuedRows: PendingQueueItemRecord[] = [];
    for (const row of rows) {
      if (row.messageId === inFlightId) continue;
      if (row.state === 'dispatching') dispatchingRows.push(row);
      else queuedRows.push(row);
    }
    if (isRunning) {
      for (const row of dispatchingRows) this.#opts.pendingStore.deleteScopeMessage(scopeKey, row.messageId);
      for (const row of queuedRows) this.#hydrateRecoveredRowMetadata(scopeKey, row);
      return queuedRows.map(toQueuedPartnerMessage);
    }
    const combinedRows = [...dispatchingRows, ...queuedRows];
    const combined = combinedRows.map(toQueuedPartnerMessage);
    if (dispatchingRows.length > 0) {
      const metaById = new Map<string, PendingQueueItemMeta>(
        combinedRows.map((row) => [
          row.messageId,
          { visibility: row.visibility, ...(row.displayText !== undefined ? { displayText: row.displayText } : {}) },
        ]),
      );
      this.#opts.pendingStore.replaceScopeQueue(scopeKey, combined, (item) => metaById.get(item.messageId));
    }
    for (const row of combinedRows) this.#hydrateRecoveredRowMetadata(scopeKey, row);
    return combined;
  }

  #resolvePersistMeta(scopeKey: string, item: QueuedPartnerMessage): PendingQueueItemMeta {
    const prov = this.#opts.sessionPool.queuedMeta?.bindProvenance(scopeKey, item.messageId, item.text);
    if (prov) {
      return {
        visibility: prov.visibility,
        ...(prov.displayText !== undefined ? { displayText: prov.displayText } : {}),
      };
    }
    const dbMsg = this.#opts.store.getMessageById(item.messageId);
    if (dbMsg) {
      const callerKind = dbMsg.meta?.callerKind;
      const isUser = dbMsg.senderKind === 'user' && callerKind !== 'system' && callerKind !== 'routine';
      return { visibility: isUser ? 'user' : 'internal', ...(isUser ? { displayText: dbMsg.content } : {}) };
    }
    return { visibility: inferLegacyQueueVisibility(item.senderId, item.text) };
  }

  #hydrateRecoveredRowMetadata(scopeKey: string, row: PendingQueueItemRecord): void {
    const dbMsg = this.#opts.store.getMessageById(row.messageId);
    let visibility = row.visibility;
    let displayText = row.displayText;
    if (dbMsg) {
      const callerKind = dbMsg.meta?.callerKind;
      const isUser = dbMsg.senderKind === 'user' && callerKind !== 'system' && callerKind !== 'routine';
      visibility = isUser ? 'user' : 'internal';
      displayText = isUser ? (row.displayText ?? dbMsg.content) : undefined;
    }
    const wrappers = visibility === 'user' && displayText !== undefined ? extractPromptWrappers(row.text, displayText) : {};
    const prov: QueuedTurnProvenance = {
      visibility,
      ...(displayText !== undefined ? { displayText } : {}),
      ...wrappers,
      callerId: row.senderId,
    };
    this.#opts.sessionPool.queuedMeta?.setProvenance(scopeKey, row.messageId, prov);
  }

  #isScopeRunning(conversationId: string, scopeKey: string): boolean {
    const live = this.#opts.sessionPool
      .listConversationSessions(conversationId)
      .find((s) => s.scopeKey === scopeKey);
    if (!live) return false;
    return live.activeTurn !== null || live.draining || live.handle.getState().state === 'running';
  }

  async #drainCandidate(candidate: ScopeDrainCandidate): Promise<void> {
    try {
      if (this.#opts.sessionPool.drainScopeIfIdle(candidate.scopeKey)) return;
      await this.#opts.sessionPool.ensureScopeSession({
        conversationId: candidate.conversationId,
        threadId: candidate.threadId,
        partnerId: candidate.partnerId,
        harness: candidate.harness,
        cwd: candidate.cwd,
      });
      this.#opts.sessionPool.drainScopeIfIdle(candidate.scopeKey);
    } catch {
      // Keep hydrated items queued if scope session cannot be opened yet.
    }
  }

  #handleStreamEnvelope(envelope: DaemonStreamEnvelope): void {
    if (envelope.payload.type !== 'turn_event') return;
    const ev = envelope.payload.event;
    if (ev.kind !== 'turn_started' && ev.kind !== 'turn_completed' && ev.kind !== 'turn_error') return;
    const scopeRecord = this.#opts.store.getPartnerScopeSessionByDaemonId(envelope.payload.daemonSessionId);
    const scopeKey = scopeRecord?.scopeKey
      ?? (envelope.conversationId ? buildScopeKey(envelope.conversationId, envelope.threadId ?? null, ev.partnerId) : undefined);
    if (!scopeKey) return;
    const activeMsgId = this.#activeDispatchingByScope.get(scopeKey);
    if (!activeMsgId) return;
    this.#activeDispatchingByScope.delete(scopeKey);
    this.#opts.pendingStore.deleteScopeMessage(scopeKey, activeMsgId);
  }
}
