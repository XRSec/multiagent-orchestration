/**
 * Purpose: Lightweight external coordination bus for in-conversation Cmd/Ctrl+F and sidebar Find-in-Chat triggers.
 * Context: Routes shortcuts to either main chat or focused Topic ThreadDrawer without duplicate highlight collisions.
 * Exports/Usage: Export chatFindBus helpers and resolveChatFindTargetScope from './chatFindBus.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true), ../../types/index.ts.
 */
import { toScopeKey } from '../../types/index.ts';
import { getSplitVisibleConversationIds } from '../../store/splitPaneModel.ts';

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

function resolveVisibleChatIds(activeConversationId: string | null, visibleConversationIds?: readonly string[]): string[] {
  const visibleIds = visibleConversationIds ? [...visibleConversationIds] : getSplitVisibleConversationIds(activeConversationId);
  if (activeConversationId && !visibleIds.includes(activeConversationId)) visibleIds.unshift(activeConversationId);
  return visibleIds;
}

function resolveScopedTargetFromElement(
  target: ClosestTargetLike | null | undefined,
  visibleIds: readonly string[],
  fallbackConvId: string,
  activeThreadId: string | null,
): string | null {
  if (!target || typeof target.closest !== 'function') return null;
  const scoped = target.closest('[data-chat-find-scope]')?.dataset?.chatFindScope;
  if (scoped && visibleIds.some((id) => scoped.startsWith(`${id}::`))) return scoped;
  if (activeThreadId && target.closest('.mbot-thread-drawer')) return toScopeKey(fallbackConvId, activeThreadId);
  return null;
}

function hasMainScopeElement(doc: { querySelector?: (sel: string) => unknown } | null | undefined, mainScopeKey: string): boolean {
  if (!doc || typeof doc.querySelector !== 'function') return false;
  const escaped = typeof CSS !== 'undefined' && typeof CSS.escape === 'function' ? CSS.escape(mainScopeKey) : mainScopeKey;
  return Boolean(doc.querySelector(`[data-chat-find-scope="${escaped}"]`));
}

export function resolveChatFindTargetScope(
  eventTarget: unknown,
  activeConversationId: string | null,
  activeThreadId: string | null,
  doc?: { querySelector?: (sel: string) => unknown; activeElement?: unknown } | null,
  visibleConversationIds?: readonly string[],
): string | null {
  const visibleIds = resolveVisibleChatIds(activeConversationId, visibleConversationIds);
  if (visibleIds.length === 0) return null;
  const fallbackConvId = activeConversationId ?? visibleIds[0];
  const fromEl = resolveScopedTargetFromElement(
    (eventTarget ?? doc?.activeElement) as ClosestTargetLike | null | undefined,
    visibleIds,
    fallbackConvId,
    activeThreadId,
  );
  if (fromEl) return fromEl;
  const mainScopeKey = toScopeKey(fallbackConvId, null);
  if (hasMainScopeElement(doc, mainScopeKey)) return mainScopeKey;
  return activeThreadId ? toScopeKey(fallbackConvId, activeThreadId) : mainScopeKey;
}
