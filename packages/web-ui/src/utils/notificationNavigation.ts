/**
 * Purpose: Safe canonical A-152 notification target parser, thread/message pre-validator, and guarded activation navigator.
 * Context: Shared by Web Notification clicks and mobile/HTTP fallback toast taps with strict single-owner route commits.
 * Exports/Usage: Export resolveNotificationNavigationTarget, buildNotificationCanonicalUrl, activateNotificationTarget, and types.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true, verbatimModuleSyntax: true), zero .tsx imports.
 */
import type { DaemonApiClient } from '../api/daemonClient.ts';
import { i18n } from '../i18n/index.ts';
import type { DaemonState } from '../store/daemonState.ts';
import { mergeConversationMessages } from '../store/daemonState.ts';
import { applyLatestPageWithScopeLru, evictInactiveScopeMemory } from '../store/scopeMemoryLru.ts';
import { toScopeKey, type ChatMessageRecord, type MessagePageResult, type NotificationRecord, type TopicThreadRecord } from '../types/index.ts';
import { setPendingDeepLinkTarget } from './deepLinks.ts';
import { beginNotificationActivation, isNotificationSessionValid, type ActivationGuardHandle, type NotificationDispatchSession } from './notificationActivationGuard.ts';
import { buildNotificationCanonicalUrl, resolveNotificationNavigationTarget, toPendingDeepLinkTarget, type NotificationNavigationTarget } from './notificationTarget.ts';

export { buildNotificationCanonicalUrl, resolveNotificationNavigationTarget, type NotificationNavigationTarget };

const LATEST_MESSAGES_LIMIT = 30;
const MAX_REVEAL_PAGES = 20;
const OLDER_WAIT_TIMEOUT_MS = 10_000;
const OLDER_POLL_INTERVAL_MS = 15;

export interface NotificationNavigationToast { readonly kind: 'info' | 'warning' | 'error'; readonly title: string; readonly detail?: string; }

export interface NotificationNavigationStore {
  getClient?: () => DaemonApiClient;
  getState(): Pick<
    DaemonState,
    | 'activeNav' | 'activeConversationId' | 'activeThreadId' | 'conversations' | 'threadsByConv'
    | 'messagesByScope' | 'hasMoreOlderByScope' | 'loadingOlderByScope' | 'oldestRowIdByScope'
    | 'connectionStatus' | 'openSubagentPanes'
  > & { readonly daemonBaseUrl?: string };
  setState(updater: (prev: DaemonState) => DaemonState): void;
  subscribe?: (listener: () => void) => () => void;
  loadConversationScope?: (conversationId: string) => Promise<void>;
  selectConversation?: (conversationId: string | null) => Promise<void>;
  openThread?: (conversationId: string, threadId: string) => Promise<void>;
  closeThread?: () => void;
  loadOlderMessages?: (conversationId: string, threadId?: string | null) => Promise<boolean>;
}

export interface NotificationNavigationWindowLike {
  focus?: () => void;
  location?: { readonly origin?: string; readonly pathname?: string; readonly search?: string };
  history?: { pushState?: (state: unknown, title: string, url?: string | URL | null) => void };
  addEventListener?: (type: string, listener: () => void) => void;
  removeEventListener?: (type: string, listener: () => void) => void;
  dispatchEvent?: (event: Event) => boolean;
}

export type SplitNotificationSelector = (conversationId: string) => void;
let splitNotificationSelector: SplitNotificationSelector | null = null;
export function registerSplitNotificationSelector(selector: SplitNotificationSelector | null): () => void {
  splitNotificationSelector = selector;
  return () => { if (splitNotificationSelector === selector) splitNotificationSelector = null; };
}

export interface NotificationNavigationDeps {
  readonly store: NotificationNavigationStore; readonly win?: NotificationNavigationWindowLike | null;
  readonly onToast?: (toast: NotificationNavigationToast) => void; readonly guardKey?: object;
  readonly expectedSession?: NotificationDispatchSession; readonly getSessionEpoch?: () => number;
}

interface BufferedScopeHydration {
  messages: ChatMessageRecord[]; hasMore: boolean | null; oldestRowId: number | null; newestRowId: number | null; hasFetchedAny: boolean;
}

function resolveDefaultWindow(win?: NotificationNavigationWindowLike | null): NotificationNavigationWindowLike | undefined {
  if (win !== undefined) return win ?? undefined;
  return typeof globalThis.window === 'object' && globalThis.window !== null ? (globalThis.window as unknown as NotificationNavigationWindowLike) : undefined;
}

function emitInaccessibleFeedback(onToast: NotificationNavigationDeps['onToast'], detail?: string): void {
  onToast?.({ kind: 'warning', title: i18n.t('chat:deepLink.sessionNotFound'), ...(detail ? { detail } : {}) });
}

function pushCanonicalHistory(win: NotificationNavigationWindowLike | undefined, canonicalUrl: string): void {
  if (!win) return;
  const currentUrl = `${win.location?.pathname ?? ''}${win.location?.search ?? ''}`;
  if (currentUrl !== canonicalUrl) win.history?.pushState?.(null, '', canonicalUrl);
}

async function fetchMessagesPageCompat(
  client: DaemonApiClient,
  input: { conversationId: string; threadId?: string | null; beforeRowId?: number; latest?: boolean; limit?: number },
): Promise<MessagePageResult> {
  if (client.listMessagesPage) return client.listMessagesPage(input);
  const raw = await client.listMessages(input);
  const messages = Array.isArray(raw) ? raw : [];
  return {
    messages,
    hasMore: input.limit !== undefined ? messages.length >= input.limit : false,
    oldestRowId: messages[0]?.rowId ?? null,
    newestRowId: messages[messages.length - 1]?.rowId ?? null,
  };
}

function createEmptyBuffer(): BufferedScopeHydration {
  return { messages: [], hasMore: null, oldestRowId: null, newestRowId: null, hasFetchedAny: false };
}

function appendPageToBuffer(buf: BufferedScopeHydration, page: MessagePageResult): void {
  buf.hasFetchedAny = true;
  buf.messages = mergeConversationMessages(buf.messages, page.messages);
  buf.hasMore = page.messages.length === 0 ? false : page.hasMore;
  buf.oldestRowId = page.oldestRowId ?? buf.messages[0]?.rowId ?? buf.oldestRowId;
  buf.newestRowId = page.newestRowId ?? buf.messages[buf.messages.length - 1]?.rowId ?? buf.newestRowId;
}

function bufferToPageResult(buf: BufferedScopeHydration): MessagePageResult | null {
  if (!buf.hasFetchedAny) return null;
  return {
    messages: buf.messages,
    hasMore: buf.hasMore ?? false,
    oldestRowId: buf.oldestRowId ?? buf.messages[0]?.rowId ?? null,
    newestRowId: buf.newestRowId ?? buf.messages[buf.messages.length - 1]?.rowId ?? null,
  };
}

function waitForOlderFetchToSettle(
  store: NotificationNavigationStore,
  scopeKey: string,
  guard: ActivationGuardHandle,
): Promise<void> {
  if (!store.getState().loadingOlderByScope[scopeKey] || !guard.isCurrent()) return Promise.resolve();
  return new Promise<void>((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let poll: ReturnType<typeof setInterval> | null = null;
    let unsub: (() => void) | null = null;
    const done = (): void => {
      if (settled) return;
      settled = true;
      if (timer !== null) clearTimeout(timer);
      if (poll !== null) clearInterval(poll);
      unsub?.();
      resolve();
    };
    const check = (): void => {
      if (!guard.isCurrent() || !store.getState().loadingOlderByScope[scopeKey]) done();
    };
    timer = setTimeout(done, OLDER_WAIT_TIMEOUT_MS);
    if (store.subscribe) unsub = store.subscribe(check);
    else poll = setInterval(check, OLDER_POLL_INTERVAL_MS);
  });
}

function resolveNextOlderCursor(
  snap: ReturnType<NotificationNavigationStore['getState']>,
  scopeKey: string,
  buf: BufferedScopeHydration,
): number | null {
  if (buf.hasMore === false) return null;
  if (!buf.hasFetchedAny && snap.hasMoreOlderByScope[scopeKey] === false) return null;
  const storeOldest = snap.oldestRowIdByScope[scopeKey] ?? snap.messagesByScope[scopeKey]?.[0]?.rowId ?? null;
  const candidates = [storeOldest, buf.oldestRowId].filter((v): v is number => typeof v === 'number');
  if (candidates.length === 0) return null;
  const minCursor = Math.min(...candidates);
  return minCursor > 1 ? minCursor : null;
}

function hasMessageInStoreOrBuffer(
  store: NotificationNavigationStore,
  scopeKey: string,
  buf: BufferedScopeHydration,
  msgId: string,
): boolean {
  if (buf.messages.some((m) => m.id === msgId)) return true;
  return Boolean(store.getState().messagesByScope[scopeKey]?.some((m) => m.id === msgId));
}

async function prevalidateThreads(
  client: DaemonApiClient,
  target: NotificationNavigationTarget,
  store: NotificationNavigationStore,
  guard: ActivationGuardHandle,
): Promise<{ ok: boolean; threads: TopicThreadRecord[] | null }> {
  const existing = store.getState().threadsByConv[target.convId];
  if (target.threadId === null) {
    if (existing !== undefined) return { ok: true, threads: null };
    try {
      const threads = await client.listThreads(target.convId);
      return guard.isCurrent() ? { ok: true, threads } : { ok: false, threads: null };
    } catch {
      return { ok: true, threads: null };
    }
  }
  if (existing?.some((t) => t.id === target.threadId)) return { ok: true, threads: null };
  try {
    const threads = await client.listThreads(target.convId);
    if (!guard.isCurrent()) return { ok: false, threads: null };
    return { ok: threads.some((t) => t.id === target.threadId), threads };
  } catch {
    return { ok: false, threads: null };
  }
}

async function prehydrateRootIfNeeded(
  client: DaemonApiClient,
  target: NotificationNavigationTarget,
  store: NotificationNavigationStore,
  guard: ActivationGuardHandle,
): Promise<{ ok: boolean; rootPage: MessagePageResult | null }> {
  const rootKey = toScopeKey(target.convId, null);
  if (Array.isArray(store.getState().messagesByScope[rootKey])) return { ok: true, rootPage: null };
  try {
    const page = await fetchMessagesPageCompat(client, {
      conversationId: target.convId,
      threadId: null,
      latest: true,
      limit: LATEST_MESSAGES_LIMIT,
    });
    return guard.isCurrent() ? { ok: true, rootPage: page } : { ok: false, rootPage: null };
  } catch {
    return { ok: false, rootPage: null };
  }
}

function didPageAdvanceCursor(page: MessagePageResult, beforeRowId: number): boolean {
  return page.messages.length > 0 && (page.oldestRowId === null || page.oldestRowId < beforeRowId);
}

async function paginateBufferedScope(
  client: DaemonApiClient,
  target: NotificationNavigationTarget,
  targetMsgId: string,
  store: NotificationNavigationStore,
  guard: ActivationGuardHandle,
  buf: BufferedScopeHydration,
): Promise<boolean> {
  const scopeKey = toScopeKey(target.convId, target.threadId);
  for (let pageIdx = 0; pageIdx < MAX_REVEAL_PAGES; pageIdx += 1) {
    if (!guard.isCurrent()) return false;
    if (hasMessageInStoreOrBuffer(store, scopeKey, buf, targetMsgId)) return true;
    if (store.getState().loadingOlderByScope[scopeKey]) {
      await waitForOlderFetchToSettle(store, scopeKey, guard);
      continue;
    }
    const beforeRowId = resolveNextOlderCursor(store.getState(), scopeKey, buf);
    if (beforeRowId === null) break;
    const page = await fetchMessagesPageCompat(client, {
      conversationId: target.convId, threadId: target.threadId, beforeRowId, limit: LATEST_MESSAGES_LIMIT,
    });
    if (!guard.isCurrent()) return false;
    appendPageToBuffer(buf, page);
    if (!didPageAdvanceCursor(page, beforeRowId)) break;
  }
  return guard.isCurrent() && hasMessageInStoreOrBuffer(store, scopeKey, buf, targetMsgId);
}

async function fetchTargetLatestPage(
  client: DaemonApiClient,
  target: NotificationNavigationTarget,
  store: NotificationNavigationStore,
  guard: ActivationGuardHandle,
  buf: BufferedScopeHydration,
): Promise<{ ok: boolean; failedDetail?: string }> {
  const scopeKey = toScopeKey(target.convId, target.threadId);
  if (Array.isArray(store.getState().messagesByScope[scopeKey])) return { ok: true };
  try {
    const page = await fetchMessagesPageCompat(client, {
      conversationId: target.convId, threadId: target.threadId, latest: true, limit: LATEST_MESSAGES_LIMIT,
    });
    if (!guard.isCurrent()) return { ok: false };
    appendPageToBuffer(buf, page);
    return { ok: true };
  } catch {
    return { ok: false, failedDetail: target.msgId ?? target.threadId ?? target.convId };
  }
}

async function prehydrateTargetScope(
  client: DaemonApiClient,
  target: NotificationNavigationTarget,
  store: NotificationNavigationStore,
  guard: ActivationGuardHandle,
  initialRootPage: MessagePageResult | null,
): Promise<{ ok: boolean; targetPage: MessagePageResult | null; failedDetail?: string }> {
  const buf = createEmptyBuffer();
  if (target.threadId === null && initialRootPage) {
    appendPageToBuffer(buf, initialRootPage);
  } else {
    const latestRes = await fetchTargetLatestPage(client, target, store, guard, buf);
    if (!latestRes.ok) return { ok: false, targetPage: null, failedDetail: latestRes.failedDetail };
  }
  const targetMsgId = target.msgId ?? target.process ?? null;
  if (!targetMsgId) return { ok: true, targetPage: bufferToPageResult(buf) };
  try {
    const found = await paginateBufferedScope(client, target, targetMsgId, store, guard, buf);
    return found ? { ok: true, targetPage: bufferToPageResult(buf) } : { ok: false, targetPage: null, failedDetail: targetMsgId };
  } catch {
    return { ok: false, targetPage: null, failedDetail: targetMsgId };
  }
}

function commitWithClientState(
  store: NotificationNavigationStore, target: NotificationNavigationTarget,
  threads: TopicThreadRecord[] | null, rootPage: MessagePageResult | null, targetPage: MessagePageResult | null,
): void {
  const rootKey = toScopeKey(target.convId, null);
  const targetKey = toScopeKey(target.convId, target.threadId);
  store.setState((prev) => {
    let next: DaemonState = {
      ...prev, activeNav: 'chat', activeConversationId: target.convId, activeThreadId: target.threadId,
      openSubagentPanes: prev.activeConversationId === target.convId ? prev.openSubagentPanes : [],
      ...(threads ? { threadsByConv: { ...prev.threadsByConv, [target.convId]: threads } } : {}),
    };
    if (rootPage && targetKey !== rootKey) next = applyLatestPageWithScopeLru(next, rootKey, rootPage, mergeConversationMessages);
    return targetPage ? applyLatestPageWithScopeLru(next, targetKey, targetPage, mergeConversationMessages) : evictInactiveScopeMemory(next, targetKey);
  });
}

function schedulePostCommitViewportReveal(
  target: NotificationNavigationTarget, store: NotificationNavigationStore, guard: ActivationGuardHandle,
): void {
  const msgId = target.msgId ?? target.process ?? null;
  if (!msgId || typeof globalThis.requestAnimationFrame !== 'function' || typeof globalThis.document?.querySelector !== 'function') return;
  const escaped = typeof globalThis.CSS?.escape === 'function' ? globalThis.CSS.escape(msgId) : msgId;
  const selector = target.threadId !== null ? `.mbot-thread-drawer__scroll [data-message-id="${escaped}"]` : `.mbot-chat-stream [data-message-id="${escaped}"]`;
  const step = (remaining: number): void => {
    const snap = store.getState();
    const sameScope = snap.activeNav === 'chat' && snap.activeConversationId === target.convId && snap.activeThreadId === target.threadId;
    if (!guard.isPostCommitCurrent() || !sameScope) return;
    const el = globalThis.document.querySelector(selector) as { scrollIntoView?: (opts: { block: 'center' }) => void } | null;
    if (el) { el.scrollIntoView?.({ block: 'center' }); return; }
    if (remaining > 1) globalThis.requestAnimationFrame(() => step(remaining - 1));
  };
  globalThis.requestAnimationFrame(() => step(12));
}

async function activateWithClient(
  client: DaemonApiClient, target: NotificationNavigationTarget,
  deps: NotificationNavigationDeps, win: NotificationNavigationWindowLike | undefined, guard: ActivationGuardHandle,
): Promise<boolean> {
  const threadCheck = await prevalidateThreads(client, target, deps.store, guard);
  if (!threadCheck.ok) { if (guard.isCurrent()) emitInaccessibleFeedback(deps.onToast, target.threadId ?? target.convId); return false; }
  const rootRes = await prehydrateRootIfNeeded(client, target, deps.store, guard);
  if (!rootRes.ok) { if (guard.isCurrent()) emitInaccessibleFeedback(deps.onToast, target.convId); return false; }
  const scopeRes = await prehydrateTargetScope(client, target, deps.store, guard, rootRes.rootPage);
  if (!scopeRes.ok) { if (guard.isCurrent()) emitInaccessibleFeedback(deps.onToast, scopeRes.failedDetail ?? target.convId); return false; }
  if (!guard.beginCommit()) return false;
  setPendingDeepLinkTarget(toPendingDeepLinkTarget(target));
  pushCanonicalHistory(win, buildNotificationCanonicalUrl(target));
  commitWithClientState(deps.store, target, threadCheck.threads, rootRes.rootPage, scopeRes.targetPage);
  schedulePostCommitViewportReveal(target, deps.store, guard);
  return true;
}

async function paginateFallbackStore(
  target: NotificationNavigationTarget,
  targetMsgId: string,
  store: NotificationNavigationStore,
  guard: ActivationGuardHandle,
): Promise<boolean> {
  const scopeKey = toScopeKey(target.convId, target.threadId);
  for (let page = 0; page < MAX_REVEAL_PAGES; page += 1) {
    if (!guard.isCurrent()) return false;
    if (store.getState().messagesByScope[scopeKey]?.some((m) => m.id === targetMsgId)) return true;
    const snap = store.getState();
    if (snap.loadingOlderByScope[scopeKey]) {
      await waitForOlderFetchToSettle(store, scopeKey, guard);
      continue;
    }
    if (snap.hasMoreOlderByScope[scopeKey] === false || !store.loadOlderMessages) break;
    if (!(await store.loadOlderMessages(target.convId, target.threadId))) break;
  }
  return guard.isCurrent() && Boolean(store.getState().messagesByScope[scopeKey]?.some((m) => m.id === targetMsgId));
}

async function selectFallbackConversation(
  convId: string, store: NotificationNavigationStore, guard: ActivationGuardHandle,
): Promise<boolean> {
  const snap = store.getState();
  if (snap.activeConversationId === convId) return true;
  guard.updateExpectedNav(snap.activeNav, convId, null);
  if (store.selectConversation) await store.selectConversation(convId);
  else if (store.loadConversationScope) await store.loadConversationScope(convId);
  return guard.isCurrent();
}

async function ensureFallbackScopeSelected(
  target: NotificationNavigationTarget, store: NotificationNavigationStore, guard: ActivationGuardHandle,
): Promise<boolean> {
  if (!(await selectFallbackConversation(target.convId, store, guard))) return false;
  const nav = store.getState().activeNav;
  if (target.threadId === null) {
    if (store.getState().activeThreadId !== null) {
      guard.updateExpectedNav(nav, target.convId, null);
      store.closeThread?.();
    }
    return guard.isCurrent();
  }
  guard.updateExpectedNav(nav, target.convId, target.threadId);
  if (store.openThread) await store.openThread(target.convId, target.threadId);
  if (!guard.isCurrent()) return false;
  const cachedThreads = store.getState().threadsByConv[target.convId];
  return !cachedThreads || cachedThreads.some((t) => t.id === target.threadId);
}

function resolveFailureDetail(target: NotificationNavigationTarget): string {
  return target.msgId ?? target.process ?? target.threadId ?? target.convId;
}

async function prevalidateFallbackThreads(
  target: NotificationNavigationTarget, deps: NotificationNavigationDeps, guard: ActivationGuardHandle,
): Promise<boolean> {
  if (target.threadId === null) return true;
  if (!deps.store.getState().threadsByConv[target.convId] && deps.store.loadConversationScope) {
    await deps.store.loadConversationScope(target.convId);
    if (!guard.isCurrent()) return false;
  }
  const cached = deps.store.getState().threadsByConv[target.convId];
  if (cached && !cached.some((t) => t.id === target.threadId)) {
    emitInaccessibleFeedback(deps.onToast, target.threadId);
    return false;
  }
  return true;
}

async function verifyFallbackScopeAndMessages(
  target: NotificationNavigationTarget, deps: NotificationNavigationDeps, guard: ActivationGuardHandle,
): Promise<boolean> {
  if (!(await ensureFallbackScopeSelected(target, deps.store, guard))) {
    if (guard.isCurrent()) emitInaccessibleFeedback(deps.onToast, target.threadId ?? target.convId);
    return false;
  }
  const targetMsgId = target.msgId ?? target.process ?? null;
  if (targetMsgId && !(await paginateFallbackStore(target, targetMsgId, deps.store, guard))) {
    if (guard.isCurrent()) emitInaccessibleFeedback(deps.onToast, targetMsgId);
    return false;
  }
  return true;
}

async function activateWithoutClient(
  target: NotificationNavigationTarget, deps: NotificationNavigationDeps,
  win: NotificationNavigationWindowLike | undefined, guard: ActivationGuardHandle,
): Promise<boolean> {
  try {
    if (!(await prevalidateFallbackThreads(target, deps, guard))) return false;
    if (!(await verifyFallbackScopeAndMessages(target, deps, guard))) return false;
  } catch {
    if (guard.isCurrent()) emitInaccessibleFeedback(deps.onToast, resolveFailureDetail(target));
    return false;
  }
  if (!guard.beginCommit()) return false;
  if (deps.store.getState().activeNav !== 'chat') {
    deps.store.setState((prev) => (prev.activeNav === 'chat' ? prev : { ...prev, activeNav: 'chat' }));
  }
  setPendingDeepLinkTarget(toPendingDeepLinkTarget(target));
  pushCanonicalHistory(win, buildNotificationCanonicalUrl(target));
  schedulePostCommitViewportReveal(target, deps.store, guard);
  return true;
}

function precheckNotificationActivation(
  notification: NotificationRecord,
  deps: NotificationNavigationDeps,
  win: NotificationNavigationWindowLike | undefined,
): NotificationNavigationTarget | null {
  const detail = notification.conversationId?.trim() || undefined;
  if (!isNotificationSessionValid(deps.expectedSession, deps.store, deps.getSessionEpoch?.())) {
    emitInaccessibleFeedback(deps.onToast, detail);
    return null;
  }
  const target = resolveNotificationNavigationTarget(notification, win?.location?.origin);
  if (!target) {
    if (notification.deepLink?.trim() || detail) emitInaccessibleFeedback(deps.onToast, detail);
    return null;
  }
  if (!deps.store.getState().conversations.some((c) => c.id === target.convId)) {
    emitInaccessibleFeedback(deps.onToast, target.convId);
    return null;
  }
  return target;
}

export async function activateNotificationTarget(
  notification: NotificationRecord, deps: NotificationNavigationDeps,
): Promise<boolean> {
  const win = resolveDefaultWindow(deps.win);
  const target = precheckNotificationActivation(notification, deps, win);
  if (!target) return false;
  win?.focus?.();
  const guard = beginNotificationActivation({
    guardKey: deps.guardKey ?? deps.store.getState, store: deps.store, targetConvId: target.convId,
    win, expectedSession: deps.expectedSession, getSessionEpoch: deps.getSessionEpoch,
  });
  try {
    const client = deps.store.getClient?.();
    const ok = client ? await activateWithClient(client, target, deps, win, guard) : await activateWithoutClient(target, deps, win, guard);
    if (ok) splitNotificationSelector?.(target.convId);
    return ok;
  } finally {
    guard.finish();
  }
}
