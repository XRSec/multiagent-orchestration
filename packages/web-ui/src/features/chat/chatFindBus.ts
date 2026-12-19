/**
 * Purpose: Lightweight external coordination bus for in-conversation Cmd/Ctrl+F and sidebar Find-in-Chat triggers.
 * Context: Routes shortcuts to either main chat or focused Topic ThreadDrawer without duplicate highlight collisions.
 * Exports/Usage: Export chatFindBus helpers and resolveChatFindTargetScope from './chatFindBus.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true), ../../types/index.ts.
 */
import { toScopeKey } from '../../types/index.ts';

export interface ChatFindBusSnapshot {
  readonly activeScopeKey: string | null;
  readonly openRequestSeq: number;
  readonly requestedScopeKey: string | null;
}

const listeners = new Set<() => void>();
let snapshot: ChatFindBusSnapshot = {
  activeScopeKey: null,
  openRequestSeq: 0,
  requestedScopeKey: null,
};

function notify(): void {
  for (const listener of listeners) listener();
}

export function subscribeChatFindBus(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function getChatFindBusSnapshot(): ChatFindBusSnapshot {
  return snapshot;
}

export function requestOpenChatFind(scopeKey?: string | null): void {
  snapshot = {
    ...snapshot,
    openRequestSeq: snapshot.openRequestSeq + 1,
    requestedScopeKey: scopeKey ?? null,
  };
  notify();
}

export function claimActiveChatFindScope(scopeKey: string): void {
  if (snapshot.activeScopeKey === scopeKey && snapshot.requestedScopeKey === null) return;
  snapshot = {
    ...snapshot,
    activeScopeKey: scopeKey,
    requestedScopeKey: snapshot.requestedScopeKey === scopeKey ? null : snapshot.requestedScopeKey,
  };
  notify();
}

export function releaseActiveChatFindScope(scopeKey: string): void {
  if (snapshot.activeScopeKey !== scopeKey && snapshot.requestedScopeKey !== scopeKey) return;
  snapshot = {
    ...snapshot,
    activeScopeKey: snapshot.activeScopeKey === scopeKey ? null : snapshot.activeScopeKey,
    requestedScopeKey: snapshot.requestedScopeKey === scopeKey ? null : snapshot.requestedScopeKey,
  };
  notify();
}

export function clearPendingChatFindRequest(seq: number): void {
  if (snapshot.openRequestSeq !== seq || snapshot.requestedScopeKey === null) return;
  snapshot = { ...snapshot, requestedScopeKey: null };
  notify();
}

export function resetChatFindBus(): void {
  snapshot = { activeScopeKey: null, openRequestSeq: 0, requestedScopeKey: null };
  notify();
}

interface ClosestTargetLike {
  closest?: (selector: string) => { dataset?: { chatFindScope?: string } } | null;
}

export function resolveChatFindTargetScope(
  eventTarget: unknown,
  activeConversationId: string | null,
  activeThreadId: string | null,
  doc?: { querySelector?: (sel: string) => unknown; activeElement?: unknown } | null,
): string | null {
  if (!activeConversationId) return null;
  const mainScopeKey = toScopeKey(activeConversationId, null);
  const convPrefix = `${activeConversationId}::`;
  const target = (eventTarget ?? doc?.activeElement) as ClosestTargetLike | null | undefined;
  if (target && typeof target.closest === 'function') {
    const scopeHost = target.closest('[data-chat-find-scope]');
    const scoped = scopeHost?.dataset?.chatFindScope;
    if (scoped && scoped.startsWith(convPrefix)) return scoped;
    if (activeThreadId && target.closest('.mbot-thread-drawer')) {
      return toScopeKey(activeConversationId, activeThreadId);
    }
  }
  const escapedMain = typeof CSS !== 'undefined' && typeof CSS.escape === 'function' ? CSS.escape(mainScopeKey) : mainScopeKey;
  if (doc && typeof doc.querySelector === 'function' && doc.querySelector(`[data-chat-find-scope="${escapedMain}"]`)) {
    return mainScopeKey;
  }
  return activeThreadId ? toScopeKey(activeConversationId, activeThreadId) : mainScopeKey;
}
