/**
 * Purpose: Paginated history loader ensuring an unloaded historical message row is hydrated into daemonStore for Cmd/Ctrl+F jumps.
 * Context: Preserves drafts, isolates server/account/conversation/thread state, and aborts stale in-flight pagination cleanly.
 * Exports/Usage: Export EnsureScopeRowLoadedInput and ensureScopeRowLoaded from './daemonStoreHistorySearch.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true), ./daemonStore.ts, ./serverProfilesStore.ts, ../types/index.ts.
 */
import type { DaemonApiClient } from '../api/daemonClient.ts';
import { toScopeKey, type MessagePageResult } from '../types/index.ts';
import { mergeConversationMessages, type DaemonState } from './daemonState.ts';
import { getDaemonStoreNavCapability, type DaemonStore } from './daemonStore.ts';
import { serverProfilesStore } from './serverProfilesStore.ts';
import { DEFAULT_MAX_RESIDENT_MESSAGES, capScopeMessagesWindow, touchScopeLruOrder } from './scopeMemoryLru.ts';

export interface EnsureScopeRowLoadedInput {
  readonly conversationId: string;
  readonly threadId: string | null;
  readonly targetRowId: number;
  readonly expectedBaseUrl: string;
  readonly expectedServerId: string;
  readonly signal?: AbortSignal;
  readonly pageLimit?: number;
}

const DEFAULT_JUMP_PAGE_LIMIT = 200;
const MAX_JUMP_PAGES = 50;

function isFreshJumpContext(store: DaemonStore, input: EnsureScopeRowLoadedInput): boolean {
  if (input.signal?.aborted) return false;
  const snap = store.getState();
  if (snap.daemonBaseUrl !== input.expectedBaseUrl) return false;
  if (serverProfilesStore.getState().activeServerId !== input.expectedServerId) return false;
  if (snap.activeConversationId !== input.conversationId) return false;
  if (input.threadId !== null && snap.activeThreadId !== input.threadId) return false;
  return true;
}

function isRowAlreadyLoaded(state: DaemonState, scopeKey: string, targetRowId: number): boolean {
  const list = state.messagesByScope[scopeKey] ?? [];
  if (list.some((m) => m.rowId === targetRowId)) return true;
  const oldest = state.oldestRowIdByScope[scopeKey] ?? list[0]?.rowId ?? null;
  return oldest !== null && oldest <= targetRowId;
}

async function fetchOlderPage(
  client: DaemonApiClient,
  conversationId: string,
  threadId: string | null,
  beforeRowId: number,
  limit: number,
  signal?: AbortSignal,
): Promise<MessagePageResult> {
  if (client.listMessagesPage) {
    return client.listMessagesPage({ conversationId, threadId, beforeRowId, limit, signal });
  }
  const messages = await client.listMessages({ conversationId, threadId, beforeRowId, limit, signal });
  return {
    messages,
    hasMore: messages.length >= limit,
    oldestRowId: messages[0]?.rowId ?? null,
    newestRowId: messages[messages.length - 1]?.rowId ?? null,
  };
}

function applyOlderJumpPage(
  prev: DaemonState,
  scopeKey: string,
  page: MessagePageResult,
  fallbackBeforeRowId: number,
  targetRowId: number,
): DaemonState {
  const merged = mergeConversationMessages(prev.messagesByScope[scopeKey] ?? [], page.messages);
  const capped = capScopeMessagesWindow(merged, DEFAULT_MAX_RESIDENT_MESSAGES, { anchor: 'oldest', targetRowId });
  const hasMore = capped.trimmedLeading ? true : page.messages.length === 0 ? false : page.hasMore;
  const nextOldest = capped.trimmedLeading
    ? (capped.messages[0]?.rowId ?? fallbackBeforeRowId)
    : (page.oldestRowId ?? capped.messages[0]?.rowId ?? fallbackBeforeRowId);
  return {
    ...prev,
    messagesByScope: { ...prev.messagesByScope, [scopeKey]: capped.messages },
    scopeLruOrder: touchScopeLruOrder(prev.scopeLruOrder, scopeKey),
    hasMoreOlderByScope: { ...prev.hasMoreOlderByScope, [scopeKey]: hasMore },
    oldestRowIdByScope: { ...prev.oldestRowIdByScope, [scopeKey]: nextOldest },
  };
}

function setScopeLoadingOlder(
  store: DaemonStore,
  setState: (updater: (prev: DaemonState) => DaemonState) => void,
  input: EnsureScopeRowLoadedInput,
  scopeKey: string,
  loading: boolean,
): void {
  const snap = store.getState();
  if (snap.daemonBaseUrl !== input.expectedBaseUrl) return;
  if (serverProfilesStore.getState().activeServerId !== input.expectedServerId) return;
  setState((prev) => (prev.loadingOlderByScope[scopeKey] === loading
    ? prev
    : { ...prev, loadingOlderByScope: { ...prev.loadingOlderByScope, [scopeKey]: loading } }));
}

async function ensureRowLoadedViaAction(
  store: DaemonStore, input: EnsureScopeRowLoadedInput, scopeKey: string,
): Promise<boolean> {
  while (isFreshJumpContext(store, input) && !isRowAlreadyLoaded(store.getState(), scopeKey, input.targetRowId)) {
    if (!(await store.loadOlderMessages(input.conversationId, input.threadId))) break;
  }
  return isFreshJumpContext(store, input) && isRowAlreadyLoaded(store.getState(), scopeKey, input.targetRowId);
}

function nextOlderCursor(snap: DaemonState, scopeKey: string, targetRowId: number): number | null {
  if (isRowAlreadyLoaded(snap, scopeKey, targetRowId)) return null;
  if (snap.hasMoreOlderByScope[scopeKey] === false) return null;
  const cursor = snap.oldestRowIdByScope[scopeKey] ?? snap.messagesByScope[scopeKey]?.[0]?.rowId ?? null;
  return cursor !== null && cursor > 1 ? cursor : null;
}

async function runJumpPaginationLoop(
  store: DaemonStore, input: EnsureScopeRowLoadedInput, scopeKey: string,
  cap: NonNullable<ReturnType<typeof getDaemonStoreNavCapability>>, pageLimit: number,
): Promise<boolean> {
  for (let i = 0; i < MAX_JUMP_PAGES; i += 1) {
    if (!isFreshJumpContext(store, input)) return false;
    const cursor = nextOlderCursor(store.getState(), scopeKey, input.targetRowId);
    if (cursor === null) break;
    const page = await fetchOlderPage(cap.getClient(), input.conversationId, input.threadId, cursor, pageLimit, input.signal);
    if (!isFreshJumpContext(store, input)) return false;
    cap.setState((prev) => applyOlderJumpPage(prev, scopeKey, page, cursor, input.targetRowId));
    if (page.messages.length === 0 || !page.hasMore) break;
  }
  return isFreshJumpContext(store, input) && isRowAlreadyLoaded(store.getState(), scopeKey, input.targetRowId);
}

export async function ensureScopeRowLoaded(store: DaemonStore, input: EnsureScopeRowLoadedInput): Promise<boolean> {
  if (!isFreshJumpContext(store, input)) return false;
  const scopeKey = toScopeKey(input.conversationId, input.threadId);
  const initial = store.getState();
  if (isRowAlreadyLoaded(initial, scopeKey, input.targetRowId)) return true;
  if (initial.hasMoreOlderByScope[scopeKey] === false) return false;
  const cap = getDaemonStoreNavCapability(store);
  if (!cap) return ensureRowLoadedViaAction(store, input, scopeKey);
  const pageLimit = Math.max(30, Math.min(500, input.pageLimit ?? DEFAULT_JUMP_PAGE_LIMIT));
  setScopeLoadingOlder(store, cap.setState, input, scopeKey, true);
  try {
    return await runJumpPaginationLoop(store, input, scopeKey, cap, pageLimit);
  } finally {
    setScopeLoadingOlder(store, cap.setState, input, scopeKey, false);
  }
}
