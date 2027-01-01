/**
 * Purpose: Scope-isolated metadata store and trusted provenance helpers for queued orchestration turns.
 * Context: Prevents shared userMessage.id collisions across multi-recipient scopes and isolates internal traffic from user queues.
 * Exports/Usage: Export QueuedTurnMeta, QueuedTurnProvenance, QueuedTurnMetadataStore, and dispatch provenance helpers.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), @multiagent/agent-bridge/contracts, ../db/sqlite-store.ts, and ./scope-turn-handler.ts.
 */
import type { CallerProvenance } from '@multiagent/agent-bridge/contracts';
import type { DaemonSqliteStore } from '../db/sqlite-store.ts';
import type { PendingQueueVisibility } from '../db/pending-queue-migration.ts';
import type { TurnRouteAttemptState } from './scope-turn-handler.ts';
import type { TurnWaiter } from './turn-trajectory.ts';

export type QueuedTurnVisibility = PendingQueueVisibility;

export interface QueuedTurnProvenance {
  readonly visibility: QueuedTurnVisibility;
  readonly displayText?: string;
  readonly internalPrefix?: string;
  readonly internalSuffix?: string;
  readonly sourceMessageId?: string;
  readonly callerId?: string;
}

export interface QueuedTurnMeta {
  handoffId?: string;
  waiters: TurnWaiter[];
  routeState?: TurnRouteAttemptState;
  provenance?: QueuedTurnProvenance;
}

interface InFlightProvenanceEntry {
  readonly text: string;
  readonly provenance: QueuedTurnProvenance;
}

export interface ResolveDispatchProvenanceInput {
  readonly conversationId: string;
  readonly promptText: string;
  readonly messageId?: string;
  readonly handoffId?: string;
  readonly provenance: CallerProvenance;
}

function findUserContentOffset(promptText: string, userContent: string): number {
  if (!userContent) return -1;
  let searchFrom = 0;
  if (promptText.startsWith('[Thread "')) {
    const anchorEnd = promptText.indexOf('"]\n\n');
    if (anchorEnd !== -1) searchFrom = anchorEnd + 4;
  }
  const idx = promptText.indexOf(userContent, searchFrom);
  return idx !== -1 ? idx : promptText.indexOf(userContent);
}

export function extractPromptWrappers(
  promptText: string,
  userContent: string,
): { internalPrefix?: string; internalSuffix?: string } {
  const idx = findUserContentOffset(promptText, userContent);
  if (idx === -1) return {};
  const prefix = promptText.slice(0, idx);
  const suffix = promptText.slice(idx + userContent.length);
  return {
    ...(prefix ? { internalPrefix: prefix } : {}),
    ...(suffix ? { internalSuffix: suffix } : {}),
  };
}

export function resolveDispatchProvenance(
  store: DaemonSqliteStore,
  input: ResolveDispatchProvenanceInput,
): QueuedTurnProvenance {
  const callerId = input.provenance.callerId;
  if (!input.handoffId && input.provenance.callerKind === 'lead' && input.messageId) {
    const dbMsg = store.getMessageById(input.messageId);
    const callerKind = dbMsg?.meta?.callerKind;
    const isUserChat =
      dbMsg !== undefined &&
      dbMsg.conversationId === input.conversationId &&
      dbMsg.senderKind === 'user' &&
      callerKind !== 'system' &&
      callerKind !== 'routine';
    if (isUserChat) {
      const wrappers = extractPromptWrappers(input.promptText, dbMsg.content);
      return {
        visibility: 'user',
        displayText: dbMsg.content,
        ...wrappers,
        sourceMessageId: dbMsg.id,
        callerId,
      };
    }
  }
  return {
    visibility: 'internal',
    ...(input.messageId ? { sourceMessageId: input.messageId } : {}),
    callerId,
  };
}

export class QueuedTurnMetadataStore {
  readonly #byScope = new Map<string, Map<string, QueuedTurnMeta>>();
  readonly #inFlightByScope = new Map<string, InFlightProvenanceEntry[]>();

  get(scopeKey: string, messageId: string): QueuedTurnMeta | undefined {
    return this.#byScope.get(scopeKey)?.get(messageId);
  }

  getProvenance(scopeKey: string, messageId: string): QueuedTurnProvenance | undefined {
    return this.#byScope.get(scopeKey)?.get(messageId)?.provenance;
  }

  setMeta(
    scopeKey: string,
    messageId: string,
    patch: {
      handoffId?: string;
      waiter?: TurnWaiter;
      routeState?: TurnRouteAttemptState;
      provenance?: QueuedTurnProvenance;
    },
  ): QueuedTurnMeta {
    let scopeMap = this.#byScope.get(scopeKey);
    if (!scopeMap) {
      scopeMap = new Map<string, QueuedTurnMeta>();
      this.#byScope.set(scopeKey, scopeMap);
    }
    const entry = scopeMap.get(messageId) ?? { waiters: [] };
    if (patch.handoffId) entry.handoffId = patch.handoffId;
    if (patch.waiter) entry.waiters.push(patch.waiter);
    if (patch.routeState) entry.routeState = patch.routeState;
    if (patch.provenance) entry.provenance = patch.provenance;
    scopeMap.set(messageId, entry);
    return entry;
  }

  setProvenance(scopeKey: string, messageId: string, provenance: QueuedTurnProvenance): void {
    this.setMeta(scopeKey, messageId, { provenance });
  }

  updateDisplayText(scopeKey: string, messageId: string, displayText: string): void {
    const existing = this.get(scopeKey, messageId);
    const prevProv = existing?.provenance;
    this.setProvenance(scopeKey, messageId, {
      ...(prevProv ?? { visibility: 'user' }),
      visibility: prevProv?.visibility ?? 'user',
      displayText,
    });
  }

  take(scopeKey: string, messageId: string): QueuedTurnMeta | undefined {
    const scopeMap = this.#byScope.get(scopeKey);
    if (!scopeMap) return undefined;
    const entry = scopeMap.get(messageId);
    if (!entry) return undefined;
    scopeMap.delete(messageId);
    if (scopeMap.size === 0) this.#byScope.delete(scopeKey);
    return entry;
  }

  delete(scopeKey: string, messageId: string): void {
    const scopeMap = this.#byScope.get(scopeKey);
    if (!scopeMap) return;
    scopeMap.delete(messageId);
    if (scopeMap.size === 0) this.#byScope.delete(scopeKey);
  }

  clearScope(scopeKey: string): void {
    this.#byScope.delete(scopeKey);
    this.#inFlightByScope.delete(scopeKey);
  }

  clearConversation(conversationId: string): string[] {
    const prefix = `${conversationId}::`;
    const cleared = new Set<string>();
    for (const key of [...this.#byScope.keys()]) {
      if (key.startsWith(prefix)) { this.#byScope.delete(key); cleared.add(key); }
    }
    for (const key of [...this.#inFlightByScope.keys()]) {
      if (key.startsWith(prefix)) { this.#inFlightByScope.delete(key); cleared.add(key); }
    }
    return [...cleared];
  }

  pushInFlightProvenance(scopeKey: string, text: string, provenance: QueuedTurnProvenance): () => void {
    let list = this.#inFlightByScope.get(scopeKey);
    if (!list) {
      list = [];
      this.#inFlightByScope.set(scopeKey, list);
    }
    const entry: InFlightProvenanceEntry = { text, provenance };
    list.push(entry);
    return () => {
      const current = this.#inFlightByScope.get(scopeKey);
      if (!current) return;
      const idx = current.indexOf(entry);
      if (idx !== -1) current.splice(idx, 1);
      if (current.length === 0) this.#inFlightByScope.delete(scopeKey);
    };
  }

  bindProvenance(scopeKey: string, messageId: string, text: string): QueuedTurnProvenance | undefined {
    const existing = this.getProvenance(scopeKey, messageId);
    if (existing) return existing;
    const list = this.#inFlightByScope.get(scopeKey);
    if (!list || list.length === 0) return undefined;
    const exactIdx = list.findIndex((e) => e.text === text);
    const idx = exactIdx !== -1 ? exactIdx : list.length === 1 ? 0 : -1;
    if (idx === -1) return undefined;
    const [consumed] = list.splice(idx, 1);
    if (list.length === 0) this.#inFlightByScope.delete(scopeKey);
    this.setProvenance(scopeKey, messageId, consumed.provenance);
    return consumed.provenance;
  }
}

export function prepareQueuedDispatchProvenance(
  store: DaemonSqliteStore,
  scopeKey: string,
  input: ResolveDispatchProvenanceInput,
  metadataStore: QueuedTurnMetadataStore,
  isMessageQueuedInScope: (scopeKey: string, messageId: string) => boolean,
): { provenance: QueuedTurnProvenance; release: () => void } {
  const provenance = resolveDispatchProvenance(store, input);
  if (input.messageId) {
    const messageId = input.messageId;
    metadataStore.setProvenance(scopeKey, messageId, provenance);
    return {
      provenance,
      release: () => {
        if (!isMessageQueuedInScope(scopeKey, messageId)) {
          metadataStore.delete(scopeKey, messageId);
        }
      },
    };
  }
  const releaseInFlight = metadataStore.pushInFlightProvenance(scopeKey, input.promptText, provenance);
  return { provenance, release: releaseInFlight };
}

export async function withQueuedDispatchProvenance<T>(
  store: DaemonSqliteStore,
  scopeKey: string,
  input: ResolveDispatchProvenanceInput,
  metadataStore: QueuedTurnMetadataStore,
  isMessageQueuedInScope: (scopeKey: string, messageId: string) => boolean,
  fn: () => Promise<T>,
): Promise<T> {
  const { release } = prepareQueuedDispatchProvenance(store, scopeKey, input, metadataStore, isMessageQueuedInScope);
  try {
    return await fn();
  } finally {
    release();
  }
}
