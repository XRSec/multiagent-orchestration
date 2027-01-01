/**
 * Purpose: Cancellable readiness controller for internal workbench deep-link navigation across cold-start bootstrap, thread pre-validation, and older-page pagination.
 * Context: Coordinates authorized bootstrap readiness, profile-change/superseding guards, and atomic store+URL commit for WorkbenchLinkChip and DesktopDeepLinkHost.
 * Exports/Usage: Export OpenWorkbenchLinkOptions, openInternalWorkbenchLink, and cancelPendingWorkbenchNavigation.
 * Prerequisites: Node >= 22.18 ESM (erasableSyntaxOnly: true, verbatimModuleSyntax: true), ../store/daemonStore.ts, ../store/serverProfilesStore.ts, ./workbenchLinkChip.ts.
 */
import { normalizeBaseUrl, type DaemonApiClient } from '../api/daemonClient.ts';
import { showToast } from '../components/ui/index.ts';
import { openRightSidebarTab } from '../features/workspace-hub/workspaceHubStore.ts';
import { applyConversationDeepLinkSelection } from '../hooks/useWorkbenchUrlSync.ts';
import { i18n } from '../i18n/index.ts';
import { unrefTimer } from '../store/daemonReconnect.ts';
import { mergeConversationMessages, type DaemonState } from '../store/daemonState.ts';
import { daemonStore, getDaemonStoreNavCapability } from '../store/daemonStore.ts';
import {
  DEFAULT_MAX_RESIDENT_MESSAGES, applyLatestPageWithScopeLru, capScopeMessagesWindow, evictInactiveScopeMemory,
} from '../store/scopeMemoryLru.ts';
import { serverProfilesStore } from '../store/serverProfilesStore.ts';
import { toScopeKey, type ChatMessageRecord, type MessagePageResult, type TopicThreadRecord } from '../types/index.ts';
import { setPendingDeepLinkTarget } from './deepLinks.ts';
import { navigateToWorkbenchLink, type ParsedInternalWorkbenchLink } from './workbenchLinkChip.ts';

export interface OpenWorkbenchLinkOptions { readonly readyTimeoutMs?: number; readonly skipHistoryNavigation?: boolean }

const DEFAULT_READY_TIMEOUT_MS = 15_000;
const LATEST_MESSAGES_LIMIT = 30;
const REVEAL_PAGE_LIMIT = 60;
const MAX_REVEAL_PAGES = 50;
const OLDER_SETTLE_TIMEOUT_MS = 10_000;

interface SessionBaseline { readonly serverId: string; readonly baseUrl: string; readonly client: DaemonApiClient | undefined }
interface ReadinessRun { readonly id: number; readonly baseline: SessionBaseline; aborted: boolean; abortHandler: (() => void) | null }
interface BufferedScope { messages: ChatMessageRecord[]; hasMore: boolean; oldestRowId: number | null; hasFetchedNewPages: boolean }
interface ThreadCheckResult { readonly ok: boolean; readonly threads: TopicThreadRecord[] | null; readonly aborted: boolean }
type ReadinessWaitResult = 'ready' | 'timeout' | 'aborted';

let nextRunId = 0;
let activeRun: ReadinessRun | null = null;

function notifyInaccessibleTarget(detail: string): void {
  showToast({ kind: 'warning', title: i18n.t('chat:deepLink.sessionNotFound'), detail });
}

function captureSessionBaseline(): SessionBaseline {
  const client = getDaemonStoreNavCapability(daemonStore)?.getClient();
  const rawBase = daemonStore.getState().daemonBaseUrl || client?.baseUrl || '';
  return { serverId: serverProfilesStore.getState().activeServerId, baseUrl: normalizeBaseUrl(rawBase), client };
}

function hasProfileChanged(baseline: SessionBaseline): boolean {
  if (serverProfilesStore.getState().activeServerId !== baseline.serverId) return true;
  const client = getDaemonStoreNavCapability(daemonStore)?.getClient();
  const currentBase = normalizeBaseUrl(daemonStore.getState().daemonBaseUrl || client?.baseUrl || '');
  if (baseline.baseUrl && currentBase !== baseline.baseUrl) return true;
  return Boolean(baseline.baseUrl && baseline.client && client !== baseline.client);
}

function isRunActive(run: ReadinessRun): boolean {
  if (run.aborted || activeRun !== run) return false;
  if (hasProfileChanged(run.baseline)) {
    activeRun = null;
    run.aborted = true;
    return false;
  }
  return true;
}

function resolveTimeoutMs(options?: OpenWorkbenchLinkOptions): number {
  const raw = options?.readyTimeoutMs;
  if (raw === undefined || !Number.isFinite(raw)) return DEFAULT_READY_TIMEOUT_MS;
  return Math.max(0, raw);
}

function waitForAuthorizedBootstrap(run: ReadinessRun, timeoutMs: number): Promise<ReadinessWaitResult> {
  if (!isRunActive(run)) return Promise.resolve('aborted');
  if (daemonStore.getState().connectionStatus === 'connected') return Promise.resolve('ready');
  if (timeoutMs <= 0) return Promise.resolve('timeout');
  return new Promise<ReadinessWaitResult>((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let unsubStore: (() => void) | null = null;
    let unsubProfiles: (() => void) | null = null;
    const settle = (result: ReadinessWaitResult): void => {
      if (settled) return;
      settled = true;
      if (timer !== null) { clearTimeout(timer); timer = null; }
      unsubStore?.(); unsubStore = null;
      unsubProfiles?.(); unsubProfiles = null;
      if (run.abortHandler === onAbort) run.abortHandler = null;
      resolve(result);
    };
    const onAbort = (): void => settle('aborted');
    const check = (): void => {
      if (!isRunActive(run)) settle('aborted');
      else if (daemonStore.getState().connectionStatus === 'connected') settle('ready');
    };
    run.abortHandler = onAbort;
    timer = unrefTimer(setTimeout(() => settle('timeout'), timeoutMs));
    unsubStore = daemonStore.subscribe(check);
    unsubProfiles = serverProfilesStore.subscribe(check);
  });
}

function attachPreCommitGuard(run: ReadinessRun): () => void {
  const snap = daemonStore.getState();
  const expected = { nav: snap.activeNav, convId: snap.activeConversationId, threadId: snap.activeThreadId };
  const abortRun = (): void => {
    if (run.aborted) return;
    run.aborted = true;
    if (activeRun === run) activeRun = null;
  };
  const checkNavAndProfile = (): void => {
    if (!isRunActive(run)) { abortRun(); return; }
    const cur = daemonStore.getState();
    if (
      cur.connectionStatus !== 'connected' ||
      cur.activeNav !== expected.nav ||
      cur.activeConversationId !== expected.convId ||
      cur.activeThreadId !== expected.threadId
    ) {
      abortRun();
    }
  };
  const win = typeof globalThis.window === 'object' ? globalThis.window : null;
  const onPop = (): void => abortRun();
  win?.addEventListener?.('popstate', onPop);
  const unsubStore = daemonStore.subscribe(checkNavAndProfile);
  const unsubProfiles = serverProfilesStore.subscribe(checkNavAndProfile);
  const detach = (): void => {
    win?.removeEventListener?.('popstate', onPop);
    unsubStore();
    unsubProfiles();
    if (run.abortHandler === detach) run.abortHandler = null;
  };
  run.abortHandler = detach;
  return detach;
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

async function validateTargetThread(
  run: ReadinessRun,
  client: DaemonApiClient | undefined,
  convId: string,
  threadId: string | null,
): Promise<ThreadCheckResult> {
  if (!threadId) return { ok: true, threads: null, aborted: false };
  const cached = daemonStore.getState().threadsByConv[convId];
  if (cached?.some((t) => t.id === threadId)) return { ok: true, threads: null, aborted: false };
  if (!client) return { ok: !cached, threads: null, aborted: false };
  try {
    const threads = await client.listThreads(convId);
    if (!isRunActive(run)) return { ok: false, threads: null, aborted: true };
    return { ok: threads.some((t) => t.id === threadId), threads, aborted: false };
  } catch {
    return { ok: false, threads: null, aborted: !isRunActive(run) };
  }
}

function handleUnavailableThread(threadId: string): void {
  if (daemonStore.getState().activeThreadId !== null) daemonStore.closeThread();
  setPendingDeepLinkTarget(null);
  notifyInaccessibleTarget(threadId);
}

async function prehydrateRootIfNeeded(
  run: ReadinessRun, client: DaemonApiClient, convId: string,
): Promise<{ ok: boolean; rootPage: MessagePageResult | null; aborted: boolean }> {
  const rootKey = toScopeKey(convId, null);
  if (Array.isArray(daemonStore.getState().messagesByScope[rootKey])) return { ok: true, rootPage: null, aborted: false };
  try {
    const rootPage = await fetchMessagesPageCompat(client, { conversationId: convId, threadId: null, latest: true, limit: LATEST_MESSAGES_LIMIT });
    if (!isRunActive(run)) return { ok: false, rootPage: null, aborted: true };
    return { ok: true, rootPage, aborted: false };
  } catch {
    return { ok: false, rootPage: null, aborted: !isRunActive(run) };
  }
}

function waitForOlderLoadToSettle(run: ReadinessRun, scopeKey: string): Promise<void> {
  if (!daemonStore.getState().loadingOlderByScope[scopeKey] || !isRunActive(run)) return Promise.resolve();
  return new Promise<void>((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let unsub: (() => void) | null = null;
    const prevAbort = run.abortHandler;
    const done = (): void => {
      if (settled) return;
      settled = true;
      if (timer !== null) { clearTimeout(timer); timer = null; }
      unsub?.(); unsub = null;
      if (run.abortHandler === onAbort) run.abortHandler = prevAbort;
      resolve();
    };
    const onAbort = (): void => { done(); prevAbort?.(); };
    run.abortHandler = onAbort;
    timer = unrefTimer(setTimeout(done, OLDER_SETTLE_TIMEOUT_MS));
    unsub = daemonStore.subscribe(() => {
      if (!isRunActive(run) || !daemonStore.getState().loadingOlderByScope[scopeKey]) done();
    });
  });
}

function seedBufferFromPage(page: MessagePageResult, hasFetchedNewPages: boolean): BufferedScope {
  return {
    messages: [...page.messages],
    hasMore: page.hasMore,
    oldestRowId: page.oldestRowId ?? page.messages[0]?.rowId ?? null,
    hasFetchedNewPages,
  };
}

function readCachedBufferedScope(scopeKey: string): BufferedScope | null {
  const snap = daemonStore.getState();
  const cached = snap.messagesByScope[scopeKey];
  if (!Array.isArray(cached)) return null;
  return {
    messages: cached,
    hasMore: snap.hasMoreOlderByScope[scopeKey] ?? true,
    oldestRowId: snap.oldestRowIdByScope[scopeKey] ?? cached[0]?.rowId ?? null,
    hasFetchedNewPages: false,
  };
}

async function initBufferedScope(
  run: ReadinessRun, client: DaemonApiClient, link: ParsedInternalWorkbenchLink, rootPage: MessagePageResult | null,
): Promise<BufferedScope | null> {
  const threadId = link.threadId ?? null, scopeKey = toScopeKey(link.convId, threadId);
  if (daemonStore.getState().loadingOlderByScope[scopeKey]) {
    await waitForOlderLoadToSettle(run, scopeKey);
    if (!isRunActive(run)) return null;
  }
  const cachedBuf = readCachedBufferedScope(scopeKey);
  if (cachedBuf) return cachedBuf;
  if (threadId === null && rootPage) return seedBufferFromPage(rootPage, true);
  const page = await fetchMessagesPageCompat(client, { conversationId: link.convId, threadId, latest: true, limit: LATEST_MESSAGES_LIMIT });
  return isRunActive(run) ? seedBufferFromPage(page, true) : null;
}

function mergeOlderPageIntoBuffer(buf: BufferedScope, page: MessagePageResult, prevOldest: number): boolean {
  buf.hasFetchedNewPages = true;
  buf.messages = mergeConversationMessages(buf.messages, page.messages);
  buf.hasMore = page.messages.length === 0 ? false : page.hasMore;
  buf.oldestRowId = page.oldestRowId ?? buf.messages[0]?.rowId ?? prevOldest;
  return page.messages.length > 0 && (page.oldestRowId === null || page.oldestRowId < prevOldest);
}

function canFetchMoreOlder(buf: BufferedScope): number | null {
  return buf.hasMore && buf.oldestRowId !== null && buf.oldestRowId > 1 ? buf.oldestRowId : null;
}

async function paginateBufferForTarget(
  run: ReadinessRun,
  client: DaemonApiClient,
  link: ParsedInternalWorkbenchLink,
  buf: BufferedScope,
  targetMsgId: string,
): Promise<'found' | 'missing' | 'aborted'> {
  const threadId = link.threadId ?? null;
  for (let i = 0; i < MAX_REVEAL_PAGES; i += 1) {
    if (!isRunActive(run)) return 'aborted';
    if (buf.messages.some((m) => m.id === targetMsgId)) return 'found';
    const prevOldest = canFetchMoreOlder(buf);
    if (prevOldest === null) break;
    const page = await fetchMessagesPageCompat(client, {
      conversationId: link.convId, threadId, beforeRowId: prevOldest, limit: REVEAL_PAGE_LIMIT,
    });
    if (!isRunActive(run)) return 'aborted';
    if (!mergeOlderPageIntoBuffer(buf, page, prevOldest)) break;
  }
  return !isRunActive(run) ? 'aborted' : buf.messages.some((m) => m.id === targetMsgId) ? 'found' : 'missing';
}

function toPageResult(buf: BufferedScope, targetMsgId: string | null): MessagePageResult | null {
  if (!buf.hasFetchedNewPages) return null;
  const capped = capScopeMessagesWindow(buf.messages, DEFAULT_MAX_RESIDENT_MESSAGES, { anchor: 'newest', targetMsgId });
  return {
    messages: capped.messages,
    hasMore: capped.trimmedLeading ? true : buf.hasMore,
    oldestRowId: capped.messages[0]?.rowId ?? buf.oldestRowId ?? null,
    newestRowId: capped.messages[capped.messages.length - 1]?.rowId ?? null,
  };
}

function commitWithNavCapability(
  link: ParsedInternalWorkbenchLink,
  threads: TopicThreadRecord[] | null,
  rootPage: MessagePageResult | null,
  targetPage: MessagePageResult | null,
): void {
  const navCap = getDaemonStoreNavCapability(daemonStore);
  if (!navCap) return;
  const threadId = link.threadId ?? null;
  const rootKey = toScopeKey(link.convId, null);
  const targetKey = toScopeKey(link.convId, threadId);
  const isMainChatLink = !link.subagentToolCallId && !link.managedRunId && !link.isCompanion;
  const targetMsgId = link.msgId ?? link.processMsgId;
  navCap.setState((prev) => {
    let next: DaemonState = {
      ...prev,
      activeNav: 'chat',
      activeConversationId: link.convId,
      activeThreadId: threadId,
      openSubagentPanes: prev.activeConversationId === link.convId && !isMainChatLink ? prev.openSubagentPanes : [],
      ...(threads ? { threadsByConv: { ...prev.threadsByConv, [link.convId]: threads } } : {}),
    };
    if (rootPage && targetKey !== rootKey) {
      next = applyLatestPageWithScopeLru(next, rootKey, rootPage, mergeConversationMessages);
    }
    return targetPage
      ? applyLatestPageWithScopeLru(next, targetKey, targetPage, mergeConversationMessages, targetMsgId)
      : evictInactiveScopeMemory(next, targetKey);
  });
  if (threadId) openRightSidebarTab('thread');
}

async function runFallbackSelection(link: ParsedInternalWorkbenchLink): Promise<void> {
  await applyConversationDeepLinkSelection({
    convId: link.convId, msgId: link.msgId, threadId: link.threadId,
    subagentToolCallId: link.subagentToolCallId, managedRunId: link.managedRunId, isCompanion: link.isCompanion,
    ...(link.processMsgId ? { process: link.processMsgId } : {}),
  });
}

async function resolveBufferTarget(
  run: ReadinessRun, client: DaemonApiClient, link: ParsedInternalWorkbenchLink, buf: BufferedScope,
): Promise<boolean> {
  const targetMsgId = link.msgId ?? link.processMsgId;
  if (!targetMsgId) return true;
  const status = await paginateBufferForTarget(run, client, link, buf, targetMsgId);
  if (status === 'found') return true;
  if (status === 'missing' && isRunActive(run)) {
    setPendingDeepLinkTarget(null);
    notifyInaccessibleTarget(targetMsgId);
  }
  return false;
}

function commitPendingTargetInPlace(link: ParsedInternalWorkbenchLink): void {
  setPendingDeepLinkTarget({
    convId: link.convId,
    msgId: link.msgId,
    threadId: link.threadId,
    subagentToolCallId: link.subagentToolCallId,
    managedRunId: link.managedRunId,
    isCompanion: link.isCompanion,
    ...(link.processMsgId ? { process: link.processMsgId } : {}),
  });
}

async function hydrateAndCommitWithClient(
  run: ReadinessRun, client: DaemonApiClient, link: ParsedInternalWorkbenchLink,
  threads: TopicThreadRecord[] | null, detachGuard: () => void, skipHistoryNavigation: boolean,
): Promise<boolean> {
  const rootRes = await prehydrateRootIfNeeded(run, client, link.convId);
  if (!rootRes.ok) {
    if (!rootRes.aborted && isRunActive(run)) notifyInaccessibleTarget(link.convId);
    return false;
  }
  const buf = await initBufferedScope(run, client, link, rootRes.rootPage);
  if (!buf || !(await resolveBufferTarget(run, client, link, buf)) || !isRunActive(run)) return false;
  detachGuard();
  if (activeRun === run) activeRun = null;
  const pageResult = toPageResult(buf, link.msgId ?? link.processMsgId);
  commitWithNavCapability(link, threads, rootRes.rootPage, pageResult);
  if (skipHistoryNavigation) commitPendingTargetInPlace(link);
  else navigateToWorkbenchLink(link);
  return true;
}

function resolveLinkFallbackDetail(link: ParsedInternalWorkbenchLink): string {
  return link.msgId ?? link.processMsgId ?? link.threadId ?? link.convId;
}

async function awaitReadinessAndConversation(
  run: ReadinessRun, link: ParsedInternalWorkbenchLink, timeoutMs: number,
): Promise<boolean> {
  const waitResult = await waitForAuthorizedBootstrap(run, timeoutMs);
  if (waitResult === 'timeout') {
    if (activeRun === run) activeRun = null;
    notifyInaccessibleTarget(resolveLinkFallbackDetail(link));
    return false;
  }
  if (waitResult !== 'ready' || !isRunActive(run)) return false;
  if (daemonStore.getState().conversations.some((c) => c.id === link.convId)) return true;
  if (activeRun === run) activeRun = null;
  notifyInaccessibleTarget(link.convId);
  return false;
}

async function hydrateAndNavigate(
  run: ReadinessRun, link: ParsedInternalWorkbenchLink, detachGuard: () => void, skipHistoryNavigation: boolean,
): Promise<boolean> {
  const client = getDaemonStoreNavCapability(daemonStore)?.getClient();
  const threadRes = await validateTargetThread(run, client, link.convId, link.threadId);
  if (!threadRes.ok) {
    if (!threadRes.aborted && isRunActive(run) && link.threadId) handleUnavailableThread(link.threadId);
    return false;
  }
  if (client) return hydrateAndCommitWithClient(run, client, link, threadRes.threads, detachGuard, skipHistoryNavigation);
  if (!isRunActive(run)) return false;
  detachGuard();
  if (activeRun === run) activeRun = null;
  await runFallbackSelection(link);
  if (skipHistoryNavigation) commitPendingTargetInPlace(link);
  else navigateToWorkbenchLink(link);
  return true;
}

async function executeReadinessPipeline(
  run: ReadinessRun,
  link: ParsedInternalWorkbenchLink,
  timeoutMs: number,
  skipHistoryNavigation: boolean,
): Promise<boolean> {
  if (!(await awaitReadinessAndConversation(run, link, timeoutMs))) return false;
  const detachGuard = attachPreCommitGuard(run);
  try {
    return await hydrateAndNavigate(run, link, detachGuard, skipHistoryNavigation);
  } catch {
    if (isRunActive(run)) { setPendingDeepLinkTarget(null); notifyInaccessibleTarget(resolveLinkFallbackDetail(link)); }
    return false;
  } finally {
    detachGuard();
    if (activeRun === run) activeRun = null;
  }
}

export function cancelPendingWorkbenchNavigation(): void {
  nextRunId += 1;
  const prev = activeRun;
  activeRun = null;
  if (!prev) return;
  prev.aborted = true;
  const handler = prev.abortHandler;
  prev.abortHandler = null;
  handler?.();
}

function startReadinessRun(
  link: ParsedInternalWorkbenchLink, options: OpenWorkbenchLinkOptions | undefined, defaultSkipHistory: boolean,
): Promise<boolean> {
  cancelPendingWorkbenchNavigation();
  const state = daemonStore.getState();
  if (!state.conversations.some((c) => c.id === link.convId) && state.connectionStatus === 'connected') {
    notifyInaccessibleTarget(link.convId);
    return Promise.resolve(false);
  }
  const run: ReadinessRun = { id: ++nextRunId, baseline: captureSessionBaseline(), aborted: false, abortHandler: null };
  activeRun = run;
  return executeReadinessPipeline(run, link, resolveTimeoutMs(options), options?.skipHistoryNavigation ?? defaultSkipHistory);
}

export const revealChatRouteFromUrl = (
  link: ParsedInternalWorkbenchLink, options?: OpenWorkbenchLinkOptions,
): Promise<boolean> => startReadinessRun(link, options, true);

export function openInternalWorkbenchLink(link: ParsedInternalWorkbenchLink, options?: OpenWorkbenchLinkOptions): boolean {
  const state = daemonStore.getState();
  if (!state.conversations.some((c) => c.id === link.convId) && state.connectionStatus === 'connected') {
    cancelPendingWorkbenchNavigation();
    notifyInaccessibleTarget(link.convId);
    return false;
  }
  void startReadinessRun(link, options, false);
  return true;
}
