/**
 * Purpose: Conversation-scoped active-turn reconciliation and focus/visibility dual-channel sync for @multiagent/web-ui.
 * Context: Prevents stale "running" turn indicators after tab sleep, SSE drops, or daemon reloads by reconciling REST snapshots.
 * Exports/Usage: Export DEFAULT_FOCUS_SYNC_COOLDOWN_MS, reconcileConversationActiveTurns, createFocusTurnsSync, and attachRecoveryListeners.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true), ../api/daemonClient.ts, ./daemonState.ts.
 */
import type { DaemonApiClient } from '../api/daemonClient.ts';
import {
  toScopeKey,
  type ActivePartnerTurn,
  type ChatMessageRecord,
  type ConversationDetailRecord,
  type ScopeKey,
} from '../types/index.ts';
import { mergeConversationMessages, type DaemonState } from './daemonState.ts';
import { isTurnAlreadyPersistedInScope, normalizeSnapshotTurnsWithSeq } from './turnEventSeqGuard.ts';
import { reconcileActiveTurnSegments } from './turnSegments.ts';

export const DEFAULT_FOCUS_SYNC_COOLDOWN_MS = 1500;

type DetailSyncClient = Partial<Pick<DaemonApiClient, 'getConversation' | 'listMessages' | 'listMessagesPage'>>;

export interface FocusTurnsSyncOptions {
  client?: DetailSyncClient;
  getClient?: () => DetailSyncClient;
  getState: () => DaemonState;
  setState: (updater: (prev: DaemonState) => DaemonState) => void;
  cooldownMs?: number;
  now?: () => number;
  onRunningTurnVanished?: (conversationId: string) => Promise<void> | void;
}

export interface FocusTurnsSyncController {
  activate(): void;
  trigger(): Promise<boolean>;
  dispose(): void;
}

function pickPreservedErrorTurns(
  byPartner: Record<string, ActivePartnerTurn>,
  serverTurnIds: ReadonlySet<string>,
): Record<string, ActivePartnerTurn> {
  const kept: Record<string, ActivePartnerTurn> = {};
  for (const [partnerId, turn] of Object.entries(byPartner)) {
    if (turn.status === 'error' && !serverTurnIds.has(turn.turnId)) {
      kept[partnerId] = turn;
    }
  }
  return kept;
}

export function reconcileConversationActiveTurns(
  state: DaemonState,
  conversationId: string,
  turns: readonly ActivePartnerTurn[],
): DaemonState {
  const prefix = `${conversationId}::`;
  const matchingTurns = turns.filter((turn) => {
    if (!turn || turn.conversationId !== conversationId || !turn.partnerId) return false;
    return !isTurnAlreadyPersistedInScope(state.messagesByScope[toScopeKey(turn.conversationId, turn.threadId ?? null)], turn.turnId);
  });
  const serverTurnIds = new Set(matchingTurns.map((turn) => turn.turnId));
  const hasConvScopes = Object.keys(state.activeTurnsByScope).some((key) => key.startsWith(prefix));
  if (!hasConvScopes && matchingTurns.length === 0) return state;

  const nextByScope: Record<ScopeKey, Record<string, ActivePartnerTurn>> = {};
  for (const [scopeKey, byPartner] of Object.entries(state.activeTurnsByScope)) {
    if (!scopeKey.startsWith(prefix)) {
      nextByScope[scopeKey] = byPartner;
      continue;
    }
    const keptErrors = pickPreservedErrorTurns(byPartner, serverTurnIds);
    if (Object.keys(keptErrors).length > 0) nextByScope[scopeKey] = keptErrors;
  }
  for (const turn of matchingTurns) {
    const scopeKey = toScopeKey(turn.conversationId, turn.threadId ?? null);
    const existing = state.activeTurnsByScope[scopeKey]?.[turn.partnerId];
    const reconciled = reconcileActiveTurnSegments(turn, existing);
    nextByScope[scopeKey] = { ...(nextByScope[scopeKey] ?? {}), [turn.partnerId]: reconciled };
  }
  return { ...state, activeTurnsByScope: nextByScope };
}

export function hasDisappearedRunningTurn(
  state: DaemonState,
  conversationId: string,
  serverTurns: readonly ActivePartnerTurn[],
): boolean {
  const prefix = `${conversationId}::`;
  const serverTurnIds = new Set(
    serverTurns.filter((turn) => turn.conversationId === conversationId).map((turn) => turn.turnId),
  );
  for (const [scopeKey, byPartner] of Object.entries(state.activeTurnsByScope)) {
    if (!scopeKey.startsWith(prefix)) continue;
    for (const turn of Object.values(byPartner)) {
      if (turn.status === 'running' && !serverTurnIds.has(turn.turnId)) return true;
    }
  }
  return false;
}

export function applyConversationDetailSnapshot(
  state: DaemonState,
  conversationId: string,
  detail: ConversationDetailRecord,
): DaemonState {
  let next = state;
  if (Array.isArray(detail.pendingPermissions)) {
    const pending = detail.pendingPermissions.filter((ticket) => ticket.status === 'pending');
    next = { ...next, permissionsByConv: { ...next.permissionsByConv, [conversationId]: pending } };
  }
  if (Array.isArray(detail.activeTurns)) {
    const fallbackSeq = (detail as { snapshotSeq?: number }).snapshotSeq;
    next = reconcileConversationActiveTurns(next, conversationId, normalizeSnapshotTurnsWithSeq(detail.activeTurns, fallbackSeq));
  }
  return next;
}

export async function hydrateConversationDetailNonFatal(
  client: DetailSyncClient,
  setState: (updater: (prev: DaemonState) => DaemonState) => void,
  conversationId: string,
): Promise<void> {
  if (typeof client.getConversation !== 'function') return;
  try {
    const detail = await client.getConversation(conversationId);
    if (!detail) return;
    setState((prev) => applyConversationDetailSnapshot(prev, conversationId, detail));
  } catch {
    // Non-fatal: tests or partial backends without detail activeTurns fall back to SSE stream state.
  }
}

export function attachRecoveryListeners(onRecoverableSignal: () => void): () => void {
  const hasWindow = typeof window !== 'undefined' && typeof window.addEventListener === 'function';
  const hasDoc = typeof document !== 'undefined' && typeof document.addEventListener === 'function';
  const handleOnline = () => onRecoverableSignal();
  const handleVisibility = () => {
    if (typeof document !== 'undefined' && document.visibilityState === 'visible') onRecoverableSignal();
  };
  const handleFocus = () => onRecoverableSignal();
  if (hasWindow) {
    window.addEventListener('online', handleOnline);
    window.addEventListener('focus', handleFocus);
  }
  if (hasDoc) document.addEventListener('visibilitychange', handleVisibility);
  return () => {
    if (hasWindow) {
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('focus', handleFocus);
    }
    if (hasDoc) document.removeEventListener('visibilitychange', handleVisibility);
  };
}

async function fetchLatestMessagesForScope(
  client: DetailSyncClient,
  conversationId: string,
  threadId: string | null,
): Promise<ChatMessageRecord[] | null> {
  const input = { conversationId, threadId, latest: true, limit: 30 };
  try {
    if (typeof client.listMessagesPage === 'function') {
      const page = await client.listMessagesPage(input);
      return Array.isArray(page?.messages) ? page.messages : null;
    }
    if (typeof client.listMessages === 'function') {
      const list = await client.listMessages(input);
      return Array.isArray(list) ? list : null;
    }
    return null;
  } catch {
    return null;
  }
}

function mergeFetchedScopePages(
  prev: DaemonState,
  conversationId: string,
  pages: ReadonlyArray<{ tid: string | null; messages: ChatMessageRecord[] | null }>,
): DaemonState {
  let nextMessagesByScope = prev.messagesByScope;
  for (const { tid, messages } of pages) {
    if (!messages || messages.length === 0) continue;
    const scopeKey = toScopeKey(conversationId, tid);
    const merged = mergeConversationMessages(nextMessagesByScope[scopeKey] ?? [], messages);
    if (nextMessagesByScope === prev.messagesByScope) nextMessagesByScope = { ...prev.messagesByScope };
    nextMessagesByScope[scopeKey] = merged;
  }
  return nextMessagesByScope === prev.messagesByScope ? prev : { ...prev, messagesByScope: nextMessagesByScope };
}

export async function refreshConversationLatestMessagesNonFatal(
  client: DetailSyncClient,
  setState: (updater: (prev: DaemonState) => DaemonState) => void,
  getState: () => DaemonState,
  conversationId: string,
): Promise<void> {
  const state = getState();
  const activeThreadId = state.activeConversationId === conversationId ? state.activeThreadId : null;
  const scopes: Array<string | null> = activeThreadId ? [null, activeThreadId] : [null];
  const pages = await Promise.all(
    scopes.map(async (tid) => ({ tid, messages: await fetchLatestMessagesForScope(client, conversationId, tid) })),
  );
  setState((prev) => mergeFetchedScopePages(prev, conversationId, pages));
}

async function executeFocusSyncPass(
  options: FocusTurnsSyncOptions,
  client: DetailSyncClient,
  convId: string,
  isDisposed: () => boolean,
): Promise<boolean> {
  const detail = await client.getConversation?.(convId);
  if (isDisposed() || !detail) return false;
  const vanished = Array.isArray(detail.activeTurns) && hasDisappearedRunningTurn(options.getState(), convId, detail.activeTurns);
  options.setState((prev) => applyConversationDetailSnapshot(prev, convId, detail));
  if (!vanished || isDisposed() || options.getState().activeConversationId !== convId) return true;
  if (options.onRunningTurnVanished) await options.onRunningTurnVanished(convId);
  else await refreshConversationLatestMessagesNonFatal(client, options.setState, options.getState, convId);
  return true;
}

export function createFocusTurnsSync(options: FocusTurnsSyncOptions): FocusTurnsSyncController {
  const cooldownMs = options.cooldownMs ?? DEFAULT_FOCUS_SYNC_COOLDOWN_MS;
  const now = options.now ?? (() => Date.now());
  const resolveClient = () => options.getClient?.() ?? options.client;
  let lastSyncAt: number | null = null;
  let inFlight = false;
  let disposed = false;

  const trigger = async (): Promise<boolean> => {
    if (disposed || inFlight) return false;
    const convId = options.getState().activeConversationId;
    const client = resolveClient();
    if (!convId || typeof client?.getConversation !== 'function') return false;
    const ts = now();
    if (lastSyncAt !== null && ts - lastSyncAt < cooldownMs) return false;
    lastSyncAt = ts;
    inFlight = true;
    try {
      return await executeFocusSyncPass(options, client, convId, () => disposed);
    } catch {
      return false;
    } finally {
      inFlight = false;
    }
  };

  return {
    activate: () => { disposed = false; },
    trigger,
    dispose: () => { disposed = true; },
  };
}
