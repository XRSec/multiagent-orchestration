/**
 * Purpose: Per-scope external store coordinating queued-message editing inside the main ComposerBar input.
 * Context: Eliminates nested queue textareas by stashing the active draft, loading queued text, and coordinating focus.
 * Exports/Usage: Export ActiveQueueEditTarget, useQueueEditTarget, start/cancel/clear/save/pullBack helpers, and focus bus re-exports.
 * Prerequisites: React 19 (useSyncExternalStore), ../../store/daemonStore.ts, ../../types/index.ts, ./composerFocusBus.ts.
 */
import { useSyncExternalStore } from 'react';
import { daemonStore } from '../../store/daemonStore.ts';
import { toScopeKey, type ConversationQueueItem } from '../../types/index.ts';
import {
  cancelOtherComposerEditModes,
  registerComposerEditCanceler,
  requestComposerFocus,
  resetComposerFocusBus,
  subscribeComposerFocus,
  type ComposerFocusListener,
} from './composerFocusBus.ts';

export { requestComposerFocus, subscribeComposerFocus, type ComposerFocusListener };

export interface ActiveQueueEditTarget {
  readonly scopeKey: string;
  readonly conversationId: string;
  readonly threadId: string | null;
  readonly messageId: string;
  readonly recipientId: string;
  readonly originalText: string;
  readonly stashedDraft: string;
}

export interface StartQueueItemEditInput {
  readonly conversationId: string;
  readonly threadId: string | null;
  readonly messageId: string;
  readonly recipientId: string;
  readonly text: string;
}

export interface QueueEditDraftBridge {
  getState: () => { readonly draftsByScope: Readonly<Record<string, string>> };
  setDraft: (conversationId: string, threadId: string | null, content: string) => void;
  acquireQueueEditLease?: (
    conversationId: string,
    messageId: string,
    input: { recipientId: string; threadId?: string | null; ttlMs?: number },
  ) => Promise<{ readonly acquired?: boolean } | unknown>;
  releaseQueueEditLease?: (
    conversationId: string,
    messageId: string,
    params: { recipientId: string; threadId?: string | null },
    options?: { keepalive?: boolean },
  ) => Promise<unknown>;
}

export interface QueueEditActionStore extends QueueEditDraftBridge {
  updateQueuedMessage: (
    conversationId: string,
    messageId: string,
    input: { recipientId: string; text: string; threadId?: string | null },
  ) => Promise<unknown>;
  cancelQueuedMessage: (
    conversationId: string,
    messageId: string,
    params: { recipientId: string; threadId?: string | null },
  ) => Promise<unknown>;
}

const QUEUE_EDIT_LEASE_TTL_MS = 60_000;
const QUEUE_EDIT_LEASE_HEARTBEAT_MS = 25_000;

interface ActiveLeaseHandle {
  readonly target: ActiveQueueEditTarget;
  readonly store: QueueEditDraftBridge;
  readonly timer: ReturnType<typeof setInterval>;
}

let targetsByScope: Readonly<Record<string, ActiveQueueEditTarget>> = {};
const storeListeners = new Set<() => void>();
const leaseHandlesByScope = new Map<string, ActiveLeaseHandle>();
let pageHideListenerInstalled = false;

function stopScopeLeaseHeartbeat(scopeKey: string): ActiveLeaseHandle | null {
  const handle = leaseHandlesByScope.get(scopeKey) ?? null;
  if (!handle) return null;
  clearInterval(handle.timer);
  leaseHandlesByScope.delete(scopeKey);
  return handle;
}

function releaseLeaseBestEffort(
  target: ActiveQueueEditTarget,
  store: QueueEditDraftBridge | undefined,
  keepalive = false,
): void {
  const fn = store?.releaseQueueEditLease;
  if (!fn) return;
  void fn(
    target.conversationId,
    target.messageId,
    { recipientId: target.recipientId, threadId: target.threadId },
    keepalive ? { keepalive: true } : undefined,
  ).catch(() => {});
}

function ensurePageHideReleaseListener(): void {
  if (pageHideListenerInstalled || typeof window === 'undefined') return;
  pageHideListenerInstalled = true;
  window.addEventListener('pagehide', () => {
    for (const [scopeKey, handle] of [...leaseHandlesByScope.entries()]) {
      stopScopeLeaseHeartbeat(scopeKey);
      releaseLeaseBestEffort(handle.target, handle.store, true);
    }
  });
}

function startScopeLeaseHeartbeat(target: ActiveQueueEditTarget, store: QueueEditDraftBridge): void {
  stopScopeLeaseHeartbeat(target.scopeKey);
  const acquireFn = store.acquireQueueEditLease;
  if (!acquireFn) return;
  ensurePageHideReleaseListener();
  const refresh = () => {
    const current = targetsByScope[target.scopeKey];
    if (!current || current.messageId !== target.messageId || current.recipientId !== target.recipientId) {
      stopScopeLeaseHeartbeat(target.scopeKey);
      return;
    }
    void acquireFn(target.conversationId, target.messageId, {
      recipientId: target.recipientId,
      threadId: target.threadId,
      ttlMs: QUEUE_EDIT_LEASE_TTL_MS,
    })
      .then((res) => {
        if (res && typeof res === 'object' && 'acquired' in res && (res as { acquired?: unknown }).acquired === false) {
          stopScopeLeaseHeartbeat(target.scopeKey);
        }
      })
      .catch(() => {});
  };
  refresh();
  const timer = setInterval(refresh, QUEUE_EDIT_LEASE_HEARTBEAT_MS);
  if (typeof (timer as { unref?: () => void }).unref === 'function') (timer as { unref: () => void }).unref();
  leaseHandlesByScope.set(target.scopeKey, { target, store, timer });
}

function emitStoreChange(): void {
  for (const listener of storeListeners) listener();
}

function subscribeQueueEditStore(listener: () => void): () => void {
  storeListeners.add(listener);
  return () => {
    storeListeners.delete(listener);
  };
}

export function getQueueEditTarget(scopeKey: string): ActiveQueueEditTarget | null {
  return targetsByScope[scopeKey] ?? null;
}

export function useQueueEditTarget(scopeKey: string): ActiveQueueEditTarget | null {
  return useSyncExternalStore(
    subscribeQueueEditStore,
    () => getQueueEditTarget(scopeKey),
    () => null,
  );
}

export function startQueueItemEdit(
  input: StartQueueItemEditInput,
  store: QueueEditDraftBridge = daemonStore,
): ActiveQueueEditTarget {
  const scopeKey = toScopeKey(input.conversationId, input.threadId);
  cancelOtherComposerEditModes('queue', scopeKey, store);
  const existing = targetsByScope[scopeKey] ?? null;
  if (existing && (existing.messageId !== input.messageId || existing.recipientId !== input.recipientId)) {
    const prevHandle = stopScopeLeaseHeartbeat(scopeKey);
    releaseLeaseBestEffort(existing, prevHandle?.store ?? store);
  }
  const stashedDraft = existing
    ? existing.stashedDraft
    : (store.getState().draftsByScope[scopeKey] ?? '');

  const nextTarget: ActiveQueueEditTarget = {
    scopeKey,
    conversationId: input.conversationId,
    threadId: input.threadId,
    messageId: input.messageId,
    recipientId: input.recipientId,
    originalText: input.text,
    stashedDraft,
  };

  store.setDraft(input.conversationId, input.threadId, input.text);
  targetsByScope = { ...targetsByScope, [scopeKey]: nextTarget };
  startScopeLeaseHeartbeat(nextTarget, store);
  emitStoreChange();
  requestComposerFocus(scopeKey);
  return nextTarget;
}

export function clearQueueItemEdit(scopeKey: string): ActiveQueueEditTarget | null {
  stopScopeLeaseHeartbeat(scopeKey);
  const existing = targetsByScope[scopeKey] ?? null;
  if (!existing) return null;
  const next = { ...targetsByScope };
  delete next[scopeKey];
  targetsByScope = next;
  emitStoreChange();
  return existing;
}

export function cancelQueueItemEdit(
  scopeKey: string,
  store: QueueEditDraftBridge = daemonStore,
): ActiveQueueEditTarget | null {
  const prevHandle = stopScopeLeaseHeartbeat(scopeKey);
  const existing = clearQueueItemEdit(scopeKey);
  if (!existing) return null;
  store.setDraft(existing.conversationId, existing.threadId, existing.stashedDraft);
  releaseLeaseBestEffort(existing, prevHandle?.store ?? store);
  return existing;
}

export async function saveActiveQueueEdit(
  scopeKey: string,
  draftText: string,
  store: QueueEditActionStore = daemonStore,
): Promise<'saved' | 'empty' | 'noop'> {
  const target = targetsByScope[scopeKey] ?? null;
  if (!target) return 'noop';
  const trimmed = draftText.trim();
  if (!trimmed) return 'empty';
  await store.updateQueuedMessage(target.conversationId, target.messageId, {
    recipientId: target.recipientId,
    text: trimmed,
    threadId: target.threadId,
  });
  store.setDraft(target.conversationId, target.threadId, target.stashedDraft);
  clearQueueItemEdit(scopeKey);
  return 'saved';
}

export async function pullBackActiveQueueEditToDraft(
  scopeKey: string,
  store: QueueEditActionStore = daemonStore,
): Promise<boolean> {
  const target = targetsByScope[scopeKey] ?? null;
  if (!target) return false;
  await store.cancelQueuedMessage(target.conversationId, target.messageId, {
    recipientId: target.recipientId,
    threadId: target.threadId,
  });
  clearQueueItemEdit(scopeKey);
  return true;
}

export function reconcileQueueEditWithItems(
  scopeKey: string,
  items: readonly Pick<ConversationQueueItem, 'messageId'>[],
): boolean {
  const target = targetsByScope[scopeKey] ?? null;
  if (!target) return false;
  if (items.some((item) => item.messageId === target.messageId)) return false;
  clearQueueItemEdit(scopeKey);
  return true;
}

export function resetQueueEditStore(): void {
  for (const scopeKey of [...leaseHandlesByScope.keys()]) stopScopeLeaseHeartbeat(scopeKey);
  targetsByScope = {};
  storeListeners.clear();
  resetComposerFocusBus();
}

registerComposerEditCanceler('queue', (scopeKey, store) => cancelQueueItemEdit(scopeKey, store) !== null);
