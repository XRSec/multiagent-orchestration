/**
 * Purpose: Per-scope serialized external store for pending and failed outbound composer messages.
 * Context: Enables 0ms composer clear with FIFO per-scope dispatch, retry idempotency, and edit pullback.
 * Exports/Usage: Export PendingOutboundStore types, createPendingOutboundStore, singleton, and React hooks.
 * Prerequisites: React 19 (useSyncExternalStore), ../types/index.ts, ./daemonStore.ts.
 */
import { useSyncExternalStore } from 'react';
import { i18n } from '../i18n/index.ts';
import { toScopeKey } from '../types/index.ts';
import type { SendMessageOptions } from './daemonStore.ts';

export type PendingOutboundStatus = 'dispatching' | 'failed';

export interface PendingOutboundItem {
  readonly clientMsgId: string;
  readonly scopeKey: string;
  readonly conversationId: string;
  readonly threadId: string | null;
  readonly displayText: string;
  readonly rawDraft: string;
  readonly payload: SendMessageOptions;
  readonly attachmentCount: number;
  readonly status: PendingOutboundStatus;
  readonly errorMessage: string | null;
  readonly createdAt: string;
}

export interface EnqueuePendingOutboundInput {
  readonly clientMsgId: string;
  readonly conversationId: string;
  readonly threadId?: string | null;
  readonly displayText?: string;
  readonly rawDraft: string;
  readonly payload: SendMessageOptions;
  readonly attachmentCount?: number;
  readonly createdAt?: string;
}

export type PendingOutboundSendFn = (payload: SendMessageOptions) => Promise<unknown>;

export interface PendingOutboundStore {
  subscribe(listener: () => void): () => void;
  getPendingOutboundItems(scopeKey: string): readonly PendingOutboundItem[];
  getPendingClientMsgIds(scopeKey: string): ReadonlySet<string>;
  enqueuePendingOutbound(input: EnqueuePendingOutboundInput): PendingOutboundItem;
  submitPendingOutbound(input: EnqueuePendingOutboundInput, sendFn: PendingOutboundSendFn): Promise<boolean>;
  markPendingOutboundSettled(scopeKey: string, clientMsgId: string): void;
  markPendingOutboundFailed(scopeKey: string, clientMsgId: string, errorMessage: string): void;
  retryPendingOutbound(scopeKey: string, clientMsgId: string, sendFn: PendingOutboundSendFn): Promise<boolean>;
  removePendingOutbound(scopeKey: string, clientMsgId: string): PendingOutboundItem | null;
}

interface StoreBacking {
  readonly itemsByScope: Map<string, readonly PendingOutboundItem[]>;
  readonly idsByScope: Map<string, ReadonlySet<string>>;
  readonly chainsByScope: Map<string, Promise<void>>;
  readonly listeners: Set<() => void>;
}

const EMPTY_ITEMS: readonly PendingOutboundItem[] = [];
const EMPTY_CLIENT_MSG_IDS: ReadonlySet<string> = new Set();

function formatErrorMessage(err: unknown): string {
  if (err instanceof Error && err.message.trim().length > 0) return err.message.trim();
  if (typeof err === 'string' && err.trim().length > 0) return err.trim();
  return i18n.t('workspace:store.sendMessageFailed');
}

function buildPendingItem(input: EnqueuePendingOutboundInput): PendingOutboundItem {
  const threadId = input.threadId ?? null;
  const scopeKey = toScopeKey(input.conversationId, threadId);
  const rawDraft = input.rawDraft;
  const displayText = (input.displayText ?? rawDraft).trim() || input.payload.content.trim();
  const attachmentCount = input.attachmentCount ?? input.payload.attachments?.length ?? 0;
  return {
    clientMsgId: input.clientMsgId,
    scopeKey,
    conversationId: input.conversationId,
    threadId,
    displayText,
    rawDraft,
    payload: input.payload,
    attachmentCount,
    status: 'dispatching',
    errorMessage: null,
    createdAt: input.createdAt ?? new Date().toISOString(),
  };
}

function writeScopeItems(backing: StoreBacking, scopeKey: string, nextItems: readonly PendingOutboundItem[]): void {
  if (nextItems.length === 0) {
    backing.itemsByScope.delete(scopeKey);
    backing.idsByScope.delete(scopeKey);
  } else {
    backing.itemsByScope.set(scopeKey, nextItems);
    backing.idsByScope.set(scopeKey, new Set(nextItems.map((item) => item.clientMsgId)));
  }
  for (const listener of backing.listeners) listener();
}

function findItem(backing: StoreBacking, scopeKey: string, clientMsgId: string): PendingOutboundItem | undefined {
  return (backing.itemsByScope.get(scopeKey) ?? EMPTY_ITEMS).find((item) => item.clientMsgId === clientMsgId);
}

function enqueueItem(backing: StoreBacking, input: EnqueuePendingOutboundInput): PendingOutboundItem {
  const item = buildPendingItem(input);
  const current = backing.itemsByScope.get(item.scopeKey) ?? EMPTY_ITEMS;
  const existing = current.find((entry) => entry.clientMsgId === item.clientMsgId);
  if (existing) return existing;
  writeScopeItems(backing, item.scopeKey, [...current, item]);
  return item;
}

function settleItem(backing: StoreBacking, scopeKey: string, clientMsgId: string): void {
  const current = backing.itemsByScope.get(scopeKey);
  if (!current) return;
  const next = current.filter((item) => item.clientMsgId !== clientMsgId);
  if (next.length !== current.length) writeScopeItems(backing, scopeKey, next);
}

function failItem(backing: StoreBacking, scopeKey: string, clientMsgId: string, errorMessage: string): void {
  const current = backing.itemsByScope.get(scopeKey);
  if (!current) return;
  let updated = false;
  const next = current.map((item) => {
    if (item.clientMsgId !== clientMsgId) return item;
    updated = true;
    return { ...item, status: 'failed' as const, errorMessage };
  });
  if (updated) writeScopeItems(backing, scopeKey, next);
}

function removeItem(backing: StoreBacking, scopeKey: string, clientMsgId: string): PendingOutboundItem | null {
  const current = backing.itemsByScope.get(scopeKey);
  if (!current) return null;
  const target = current.find((item) => item.clientMsgId === clientMsgId) ?? null;
  if (!target) return null;
  writeScopeItems(backing, scopeKey, current.filter((item) => item.clientMsgId !== clientMsgId));
  return target;
}

function resetItemForRetry(backing: StoreBacking, scopeKey: string, clientMsgId: string): PendingOutboundItem | null {
  const current = backing.itemsByScope.get(scopeKey);
  if (!current) return null;
  let matched: PendingOutboundItem | null = null;
  const next = current.map((item) => {
    if (item.clientMsgId !== clientMsgId) return item;
    matched = { ...item, status: 'dispatching', errorMessage: null };
    return matched;
  });
  if (!matched) return null;
  writeScopeItems(backing, scopeKey, next);
  return matched;
}

function scheduleScopeDispatch(
  backing: StoreBacking,
  scopeKey: string,
  clientMsgId: string,
  sendFn: PendingOutboundSendFn,
): Promise<boolean> {
  const prev = backing.chainsByScope.get(scopeKey) ?? Promise.resolve();
  const run = async (): Promise<boolean> => {
    const active = findItem(backing, scopeKey, clientMsgId);
    if (!active) return false;
    try {
      await sendFn(active.payload);
      settleItem(backing, scopeKey, clientMsgId);
      return true;
    } catch (err) {
      failItem(backing, scopeKey, clientMsgId, formatErrorMessage(err));
      return false;
    }
  };
  const outcome = prev.catch(() => undefined).then(run);
  const tail = outcome.then(() => undefined, () => undefined).finally(() => {
    if (backing.chainsByScope.get(scopeKey) === tail) backing.chainsByScope.delete(scopeKey);
  });
  backing.chainsByScope.set(scopeKey, tail);
  return outcome;
}

export function createPendingOutboundStore(): PendingOutboundStore {
  const backing: StoreBacking = {
    itemsByScope: new Map(),
    idsByScope: new Map(),
    chainsByScope: new Map(),
    listeners: new Set(),
  };
  return {
    subscribe(listener) {
      backing.listeners.add(listener);
      return () => { backing.listeners.delete(listener); };
    },
    getPendingOutboundItems: (scopeKey) => backing.itemsByScope.get(scopeKey) ?? EMPTY_ITEMS,
    getPendingClientMsgIds: (scopeKey) => backing.idsByScope.get(scopeKey) ?? EMPTY_CLIENT_MSG_IDS,
    enqueuePendingOutbound: (input) => enqueueItem(backing, input),
    submitPendingOutbound: (input, sendFn) => {
      const item = enqueueItem(backing, input);
      return scheduleScopeDispatch(backing, item.scopeKey, item.clientMsgId, sendFn);
    },
    markPendingOutboundSettled: (scopeKey, clientMsgId) => settleItem(backing, scopeKey, clientMsgId),
    markPendingOutboundFailed: (scopeKey, clientMsgId, errorMessage) => failItem(backing, scopeKey, clientMsgId, errorMessage),
    retryPendingOutbound: (scopeKey, clientMsgId, sendFn) => {
      const item = resetItemForRetry(backing, scopeKey, clientMsgId);
      if (!item) return Promise.resolve(false);
      return scheduleScopeDispatch(backing, scopeKey, item.clientMsgId, sendFn);
    },
    removePendingOutbound: (scopeKey, clientMsgId) => removeItem(backing, scopeKey, clientMsgId),
  };
}

export const pendingOutboundStore = createPendingOutboundStore();

export const enqueuePendingOutbound = (input: EnqueuePendingOutboundInput) => pendingOutboundStore.enqueuePendingOutbound(input);
export const submitPendingOutbound = (input: EnqueuePendingOutboundInput, sendFn: PendingOutboundSendFn) => pendingOutboundStore.submitPendingOutbound(input, sendFn);
export const markPendingOutboundSettled = (scopeKey: string, clientMsgId: string) => pendingOutboundStore.markPendingOutboundSettled(scopeKey, clientMsgId);
export const markPendingOutboundFailed = (scopeKey: string, clientMsgId: string, errorMessage: string) => pendingOutboundStore.markPendingOutboundFailed(scopeKey, clientMsgId, errorMessage);
export const retryPendingOutbound = (scopeKey: string, clientMsgId: string, sendFn: PendingOutboundSendFn) => pendingOutboundStore.retryPendingOutbound(scopeKey, clientMsgId, sendFn);
export const removePendingOutbound = (scopeKey: string, clientMsgId: string) => pendingOutboundStore.removePendingOutbound(scopeKey, clientMsgId);
export const getPendingOutboundItems = (scopeKey: string) => pendingOutboundStore.getPendingOutboundItems(scopeKey);
export const getPendingClientMsgIds = (scopeKey: string) => pendingOutboundStore.getPendingClientMsgIds(scopeKey);

export function usePendingOutboundItems(scopeKey: string): readonly PendingOutboundItem[] {
  return useSyncExternalStore(
    pendingOutboundStore.subscribe,
    () => pendingOutboundStore.getPendingOutboundItems(scopeKey),
    () => EMPTY_ITEMS,
  );
}

export function usePendingClientMsgIds(scopeKey: string): ReadonlySet<string> {
  return useSyncExternalStore(
    pendingOutboundStore.subscribe,
    () => pendingOutboundStore.getPendingClientMsgIds(scopeKey),
    () => EMPTY_CLIENT_MSG_IDS,
  );
}
