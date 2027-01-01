/**
 * Purpose: Reactive store, action facade, and React useSyncExternalStore hook for @multiagent/web-ui.
 * Context: Coordinates REST mutations, SSE replay/live state, and Phase 4B sidebar/import/composer workflows.
 * Exports/Usage: Export daemonStore, daemonStoreActions, getStaticDaemonStoreActions, createDaemonStore, useDaemonStore, useDaemonStoreShallow, EventSourceLike, and pure reducer re-exports.
 * Prerequisites: React 19, ../api/daemonClient.ts, ./daemonState.ts, ./daemonSse.ts, ./daemonStorePhase4.ts, ./shallowEqual.ts, ./storage.ts.
 */
import { useSyncExternalStore } from 'react';
import { getStaticStoreActions, shallowEqual, useShallowSelector } from './shallowEqual.ts';
import { createDaemonClient, normalizeBaseUrl, type DaemonApiClient } from '../api/daemonClient.ts';
import {
  isTrueMultiMemberGroupChat, toScopeKey, type ConversationRecord, type CreateConversationInput, type CreateRoutineInput,
  type CreateTaskHandoffInput, type HarnessId, type ImageAttachment, type MessageDeliveryMode,
  type MessageDispatchResult, type MessagePageResult, type PermissionRespondInput, type ReplyQuoteTarget,
  type RoutineRecord, type RoutineTriggerResult, type SessionTrajectoryResponse, type SteerSessionResult,
  type TaskHandoffRecord, type ThemeMode, type TopicThreadRecord, type UpdateRoutineInput, type WorkbenchNavTab,
} from '../types/index.ts';
import {
  applyPendingPermissionsSnapshot, applyStreamEnvelope, createInitialDaemonState,
  deriveCollaborationTitle, mergeConversationMessages, sortConversationsDescending, type DaemonState,
} from './daemonState.ts';
import { DEFAULT_MAX_RESIDENT_MESSAGES, applyLatestPageWithScopeLru, capScopeMessagesWindow, evictInactiveScopeMemory } from './scopeMemoryLru.ts';
import { createSseController, defaultEventSourceFactory, runBootstrap, type EventSourceLike, type StoreRuntime } from './daemonSse.ts';
import { applyConversationReadWithCrossAck, commitConversationRead } from './conversationReadState.ts';
import { hydrateConversationDetailNonFatal } from './activeTurnsReconcile.ts';
import { buildPhase4Actions, executeNonFatalImportScan, type CreateAndSendInput, type Phase4StoreActions } from './daemonStorePhase4.ts';
import { buildPhase5Actions, type Phase5StoreActions } from './daemonStorePhase5.ts';
import { pendingTopicChange } from './daemonStoreThreadRuntime.ts';
import { buildPhase6Actions, type Phase6StoreActions } from './daemonStorePhase6.ts';
import { buildPhase7Actions, loadConversationWorkflowNonFatal, type Phase7StoreActions } from './daemonStorePhase7.ts';
import { buildSubagentPaneActions, type SubagentStoreActions } from './daemonStoreSubagent.ts';
import { buildManagedHarnessActions, loadConversationManagedHarnessesNonFatal, type ManagedHarnessStoreActions } from './daemonStoreManagedHarness.ts';
import { buildHistoryAndQueueActions, loadConversationQueueNonFatal, type HistoryAndQueueStoreActions } from './daemonStoreHistoryActions.ts';
import { buildPartnerBundledActions, type PartnerBundledStoreActions } from './daemonStorePartnerActions.ts';
import { buildGroupBundledActions, type GroupBundledStoreActions } from './daemonStoreGroupBundledActions.ts';
import { createAgyApiProvidersActions, type AgyApiProvidersStoreActions } from './daemonStoreAgyApiProviders.ts';
import { resolveLiveOrPersistedSubagent, type ResolvedSubagentResult } from './subagentPaneSelectors.ts';
import { composerDraftPersistence, type ComposerDraftPersistence } from '../utils/composerDraftPersistence.ts';
import { resolveDefaultDaemonBaseUrl } from '../utils/desktopBridge.ts';
import {
  SIDEBAR_WIDTH_DEFAULT, SIDEBAR_WIDTH_MAX, SIDEBAR_WIDTH_MIN,
  SUBAGENT_PANE_WIDTH_DEFAULT, SUBAGENT_PANE_WIDTH_MAX, SUBAGENT_PANE_WIDTH_MIN,
  THREAD_DRAWER_WIDTH_DEFAULT, THREAD_DRAWER_WIDTH_MAX, THREAD_DRAWER_WIDTH_MIN,
  clampSidebarWidth, clampSubagentPaneWidth, clampThreadDrawerWidth, readStoredDaemonBaseUrl, readStoredLastReadSeq,
  readStoredPartnersCollapsed, readStoredPinnedConversationIds, readStoredSettings,
  readStoredSidebarCollapsed, readStoredSidebarWidth, readStoredSubagentPaneWidth,
  readStoredTheme, readStoredThreadDrawerWidth, writeStoredDaemonBaseUrl, writeStoredLastReadSeq, writeStoredTheme,
} from './storage.ts';

export {
  SIDEBAR_WIDTH_DEFAULT, SIDEBAR_WIDTH_MAX, SIDEBAR_WIDTH_MIN, SUBAGENT_PANE_WIDTH_DEFAULT, SUBAGENT_PANE_WIDTH_MAX, SUBAGENT_PANE_WIDTH_MIN,
  THREAD_DRAWER_WIDTH_DEFAULT, THREAD_DRAWER_WIDTH_MAX, THREAD_DRAWER_WIDTH_MIN, applyPendingPermissionsSnapshot, applyStreamEnvelope,
  clampSidebarWidth, clampSubagentPaneWidth, clampThreadDrawerWidth, createInitialDaemonState, deriveCollaborationTitle,
  resolveLiveOrPersistedSubagent, type CreateAndSendInput, type DaemonState, type EventSourceLike, type ResolvedSubagentResult,
};

export interface DaemonStoreOptions {
  initialBaseUrl?: string;
  createEventSource?: (url: string) => EventSourceLike;
  createClient?: (baseUrl: string) => DaemonApiClient;
  fetch?: typeof globalThis.fetch;
  draftPersistence?: ComposerDraftPersistence;
}

export interface SendMessageOptions {
  conversationId: string;
  threadId?: string | null;
  content: string;
  clientMsgId?: string;
  mentions?: string[];
  requestedSkills?: string[];
  deliveryMode?: MessageDeliveryMode;
  attachments?: readonly ImageAttachment[];
}

export interface DaemonStore
  extends Phase4StoreActions, Phase5StoreActions, Phase6StoreActions, Phase7StoreActions, SubagentStoreActions, ManagedHarnessStoreActions, HistoryAndQueueStoreActions, PartnerBundledStoreActions, GroupBundledStoreActions, AgyApiProvidersStoreActions {
  getState(): DaemonState;
  subscribe(listener: () => void): () => void;
  bootstrap(): Promise<void>;
  reconnectNow(): Promise<void>;
  connectSse(afterSeq?: number): void;
  disconnectSse(): void;
  setDaemonBaseUrl(baseUrl: string): Promise<void>;
  setTheme(theme: ThemeMode): void;
  toggleTheme(): void;
  setActiveNav(tab: WorkbenchNavTab): void;
  selectConversation(conversationId: string | null): Promise<void>;
  markConversationRead(conversationId: string, minSeq?: number): void;
  openThread(conversationId: string, threadId: string): Promise<void>;
  closeThread(): void;
  startOrOpenThread(input: { conversationId: string; threadRootId: string; title: string }): Promise<TopicThreadRecord>;
  loadOlderMessages(conversationId: string, threadId?: string | null): Promise<boolean>;
  fetchMessageTrajectory(messageId: string): Promise<SessionTrajectoryResponse>;
  fetchSessionTrajectory(harness: string, externalSessionId: string): Promise<SessionTrajectoryResponse>;
  setDraft(conversationId: string, threadId: string | null, content: string): void;
  setReplyTarget(conversationId: string, threadId: string | null, target: ReplyQuoteTarget | null): void;
  reloadPartners(): Promise<void>;
  setPartnerHarness(partnerId: string, harness: HarnessId): Promise<void>;
  createConversation(input: CreateConversationInput): Promise<ConversationRecord>;
  sendMessage(input: SendMessageOptions): Promise<MessageDispatchResult[]>;
  steerSession(
    daemonSessionId: string,
    text: string,
    attachments?: readonly ImageAttachment[],
  ): Promise<SteerSessionResult>;
  abortSession(daemonSessionId: string): Promise<void>;
  respondPermission(requestId: string, input: PermissionRespondInput): Promise<void>;
  createHandoff(input: CreateTaskHandoffInput): Promise<TaskHandoffRecord>;
  createRoutine(input: CreateRoutineInput): Promise<RoutineRecord>;
  updateRoutine(routineId: string, patch: UpdateRoutineInput): Promise<RoutineRecord>;
  deleteRoutine(routineId: string): Promise<boolean>;
  triggerRoutineNow(routineId: string): Promise<RoutineTriggerResult>;
}

const LATEST_MESSAGES_LIMIT = 30;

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

function queueBaseUrl(rt: StoreRuntime) { return rt.getState().daemonBaseUrl || rt.getClient().baseUrl; }
function buildThreadSelectionActions(rt: StoreRuntime): Pick<
  DaemonStore,
  'selectConversation' | 'openThread' | 'closeThread' | 'startOrOpenThread' | 'loadOlderMessages' | 'fetchMessageTrajectory' | 'fetchSessionTrajectory'
> {
  const openThread: DaemonStore['openThread'] = async (conversationId, threadId) => {
    rt.setState((prev) => ({ ...prev, activeConversationId: conversationId, activeThreadId: threadId }));
    const page = await fetchMessagesPageCompat(rt.getClient(), { conversationId, threadId, latest: true, limit: LATEST_MESSAGES_LIMIT });
    const scopeKey = toScopeKey(conversationId, threadId);
    rt.setState((prev) => applyLatestPageWithScopeLru(prev, scopeKey, page, mergeConversationMessages));
    const isGroup = isTrueMultiMemberGroupChat(rt.getState().conversations.find((c) => c.id === conversationId));
    void loadConversationQueueNonFatal(queueBaseUrl(rt), rt.setState, conversationId, threadId, undefined, isGroup);
  };
  return {
    async selectConversation(conversationId) {
      rt.setState((prev) => evictInactiveScopeMemory({
        ...prev, activeConversationId: conversationId, activeThreadId: null,
        openSubagentPanes: prev.activeConversationId === conversationId ? prev.openSubagentPanes : [],
      }, conversationId ? toScopeKey(conversationId, null) : undefined));
      if (conversationId) await rt.loadConversationScope(conversationId);
    },
    openThread,
    closeThread() {
      rt.setState((prev) => (prev.activeThreadId === null ? prev : { ...prev, activeThreadId: null }));
    },
    async startOrOpenThread(input) {
      const existing = (rt.getState().threadsByConv[input.conversationId] ?? []).find((t) => t.threadRootId === input.threadRootId);
      if (existing) { await openThread(input.conversationId, existing.id); return existing; }
      const created = await rt.getClient().createThread(input);
      rt.setState((prev) => ({ ...prev, threadsByConv: { ...prev.threadsByConv, [input.conversationId]: [...(prev.threadsByConv[input.conversationId] ?? []), created] } }));
      await openThread(input.conversationId, created.id);
      return created;
    },
    loadOlderMessages: (conversationId, threadId = null) => loadOlderScopeMessages(rt, conversationId, threadId),
    fetchMessageTrajectory: (messageId) => {
      const fn = rt.getClient().fetchMessageTrajectory;
      return fn ? fn(messageId) : Promise.resolve({ available: false, reason: 'Trajectory endpoint unavailable' });
    },
    fetchSessionTrajectory: (harness, externalSessionId) => {
      const fn = rt.getClient().fetchSessionTrajectory;
      return fn ? fn(harness, externalSessionId) : Promise.resolve({ available: false, reason: 'Trajectory endpoint unavailable' });
    },
  };
}

function oldestKnownRow(s: DaemonState, key: string) { return s.oldestRowIdByScope[key] ?? s.messagesByScope[key]?.[0]?.rowId ?? null; }
async function loadOlderScopeMessages(
  rt: StoreRuntime,
  conversationId: string, threadId: string | null,
): Promise<boolean> {
  const scopeKey = toScopeKey(conversationId, threadId), snap = rt.getState();
  if (snap.loadingOlderByScope[scopeKey] || snap.hasMoreOlderByScope[scopeKey] === false) return false;
  const beforeRowId = oldestKnownRow(snap, scopeKey);
  if (beforeRowId === null || beforeRowId <= 1) {
    rt.setState((prev) => ({ ...prev, hasMoreOlderByScope: { ...prev.hasMoreOlderByScope, [scopeKey]: false } }));
    return false;
  }
  rt.setState((prev) => ({ ...prev, loadingOlderByScope: { ...prev.loadingOlderByScope, [scopeKey]: true } }));
  try {
    const page = await fetchMessagesPageCompat(rt.getClient(), {
      conversationId, threadId, beforeRowId, limit: LATEST_MESSAGES_LIMIT,
    });
    rt.setState((prev) => {
      const merged = mergeConversationMessages(prev.messagesByScope[scopeKey] ?? [], page.messages);
      const capped = capScopeMessagesWindow(merged, DEFAULT_MAX_RESIDENT_MESSAGES, { anchor: 'oldest' });
      const hasMore = page.messages.length === 0 ? false : page.hasMore;
      const nextOldest = page.oldestRowId ?? capped.messages[0]?.rowId ?? beforeRowId;
      return {
        ...prev,
        messagesByScope: { ...prev.messagesByScope, [scopeKey]: capped.messages },
        hasMoreOlderByScope: { ...prev.hasMoreOlderByScope, [scopeKey]: hasMore },
        oldestRowIdByScope: { ...prev.oldestRowIdByScope, [scopeKey]: nextOldest },
        loadingOlderByScope: { ...prev.loadingOlderByScope, [scopeKey]: false },
      };
    });
    return page.messages.length > 0;
  } catch (err) {
    rt.setState((prev) => ({ ...prev, loadingOlderByScope: { ...prev.loadingOlderByScope, [scopeKey]: false } }));
    throw err;
  }
}

function buildConversationActions(rt: StoreRuntime, drafts: ComposerDraftPersistence): Pick<
  DaemonStore,
  'selectConversation' | 'openThread' | 'closeThread' | 'startOrOpenThread' | 'loadOlderMessages' | 'fetchMessageTrajectory' | 'fetchSessionTrajectory' | 'createConversation' | 'sendMessage'
> {
  return {
    ...buildThreadSelectionActions(rt),
    async createConversation(input) {
      const created = await rt.getClient().createConversation(input);
      rt.setState((prev) => ({
        ...prev,
        conversations: sortConversationsDescending([created, ...prev.conversations.filter((c) => c.id !== created.id)]),
        activeConversationId: created.id,
        activeThreadId: null,
        activeNav: 'chat',
        openSubagentPanes: [],
      }));
      await rt.loadConversationScope(created.id);
      return created;
    },
    async sendMessage(input) {
      const scopeKey = toScopeKey(input.conversationId, input.threadId ?? null);
      const pending = pendingTopicChange(rt, input.threadId);
      if (pending) await pending;
      const result = await rt.getClient().postMessage({ ...input, threadId: input.threadId ?? null });
      if ((rt.getState().draftsByScope[scopeKey] ?? '') === input.content) drafts.clearDraftNow(scopeKey);
      rt.setState((prev) => ({
        ...prev,
        ...((prev.draftsByScope[scopeKey] ?? '') === input.content ? { draftsByScope: { ...prev.draftsByScope, [scopeKey]: '' }, replyTargetByScope: { ...prev.replyTargetByScope, [scopeKey]: null } } : {}),
        messagesByScope: { ...prev.messagesByScope, [scopeKey]: mergeConversationMessages(prev.messagesByScope[scopeKey] ?? [], [result.userMessage]) },
        lastDispatchesByScope: { ...prev.lastDispatchesByScope, [scopeKey]: result.dispatches },
      }));
      return result.dispatches;
    },
  };
}

function buildRoutineMutationActions(rt: StoreRuntime): Pick<
  DaemonStore,
  'createRoutine' | 'updateRoutine' | 'deleteRoutine' | 'triggerRoutineNow'
> {
  return {
    async createRoutine(input) {
      const created = await rt.getClient().createRoutine(input);
      rt.setState((prev) => ({ ...prev, routines: [...prev.routines, created] }));
      return created;
    },
    async updateRoutine(routineId, patch) {
      const updated = await rt.getClient().updateRoutine(routineId, patch);
      rt.setState((prev) => ({ ...prev, routines: prev.routines.map((r) => (r.id === routineId ? updated : r)) }));
      return updated;
    },
    async deleteRoutine(routineId) {
      const res = await rt.getClient().deleteRoutine(routineId);
      if (res.deleted) rt.setState((prev) => ({ ...prev, routines: prev.routines.filter((r) => r.id !== routineId) }));
      return res.deleted;
    },
    async triggerRoutineNow(routineId) {
      const result = await rt.getClient().triggerRoutineNow(routineId);
      rt.setState((prev) => ({ ...prev, routines: prev.routines.map((r) => (r.id === routineId ? result.routine : r)) }));
      return result;
    },
  };
}

function buildPartnerAndRoutineActions(rt: StoreRuntime): Pick<
  DaemonStore,
  | 'reloadPartners' | 'setPartnerHarness' | 'steerSession' | 'abortSession'
  | 'respondPermission' | 'createHandoff' | 'createRoutine' | 'updateRoutine' | 'deleteRoutine' | 'triggerRoutineNow'
> {
  return {
    async reloadPartners() {
      const partners = await rt.getClient().reloadPartners();
      rt.setState((prev) => ({
        ...prev,
        partners,
        partnerSoulCache: {},
        partnerDetailsById: {},
      }));
    },
    async setPartnerHarness(partnerId, harness) {
      const updated = await rt.getClient().setPartnerDefaultHarness(partnerId, harness);
      rt.setState((prev) => ({ ...prev, partners: prev.partners.map((p) => (p.partnerId === partnerId ? updated : p)) }));
    },
    steerSession: (daemonSessionId, text, attachments) =>
      rt.getClient().steerSession(daemonSessionId, text, attachments),
    async abortSession(daemonSessionId) { await rt.getClient().abortSession(daemonSessionId); },
    async respondPermission(requestId, input) {
      const resolved = await rt.getClient().respondPermission(requestId, input);
      rt.setState((prev) => ({
        ...prev,
        permissionsByConv: { ...prev.permissionsByConv, [resolved.conversationId]: (prev.permissionsByConv[resolved.conversationId] ?? []).filter((t) => t.requestId !== resolved.requestId) },
      }));
    },
    async createHandoff(input) {
      const created = await rt.getClient().createTaskHandoff(input);
      rt.setState((prev) => ({ ...prev, handoffsByConv: { ...prev.handoffsByConv, [created.conversationId]: [...(prev.handoffsByConv[created.conversationId] ?? []), created] } }));
      return created;
    },
    ...buildRoutineMutationActions(rt),
  };
}

async function hydrateConversationScope(
  client: DaemonApiClient,
  getState: () => DaemonState,
  setState: (updater: (prev: DaemonState) => DaemonState) => void,
  conversationId: string,
  fetchFn?: typeof globalThis.fetch,
): Promise<void> {
  const [threads, rootPage, handoffs] = await Promise.all([
    client.listThreads(conversationId),
    fetchMessagesPageCompat(client, { conversationId, threadId: null, latest: true, limit: LATEST_MESSAGES_LIMIT }),
    client.listTaskHandoffs(conversationId),
    hydrateConversationDetailNonFatal(client, setState, conversationId),
  ]);
  const current = getState();
  const rootScope = toScopeKey(conversationId, null);
  const maxRootSeq = rootPage.messages.reduce((acc, m) => Math.max(acc, m.streamSeq), 0);
  let nextReadMap: Record<string, number> | null = null;
  setState((prev) => {
    const hydrated = applyLatestPageWithScopeLru({
      ...prev,
      threadsByConv: { ...prev.threadsByConv, [conversationId]: Array.isArray(threads) ? threads : [] },
      handoffsByConv: { ...prev.handoffsByConv, [conversationId]: handoffs },
    }, rootScope, rootPage, mergeConversationMessages);
    const next = applyConversationReadWithCrossAck(hydrated, conversationId, maxRootSeq);
    if (next.lastReadSeqByConv !== prev.lastReadSeqByConv) nextReadMap = next.lastReadSeqByConv;
    return next;
  });
  if (nextReadMap) writeStoredLastReadSeq(nextReadMap);
  void loadConversationManagedHarnessesNonFatal(current.daemonBaseUrl || client.baseUrl, setState, conversationId);
  const isGroup = isTrueMultiMemberGroupChat(current.conversations.find((c) => c.id === conversationId));
  void loadConversationQueueNonFatal(current.daemonBaseUrl || client.baseUrl, setState, conversationId, null, fetchFn, isGroup);
  void loadConversationWorkflowNonFatal(client, setState, conversationId);
}

function createInitialStoreState(initialBase: string, drafts: ComposerDraftPersistence): DaemonState {
  return {
    ...createInitialDaemonState({
      daemonBaseUrl: initialBase, theme: readStoredTheme(), lastReadSeqByConv: readStoredLastReadSeq(),
      sidebarCollapsed: readStoredSidebarCollapsed(), sidebarWidth: readStoredSidebarWidth(),
      partnersSectionCollapsed: readStoredPartnersCollapsed(), pinnedConversationIds: readStoredPinnedConversationIds(),
      threadDrawerWidth: readStoredThreadDrawerWidth(), subagentPaneWidth: readStoredSubagentPaneWidth(), settings: readStoredSettings(),
    }),
    draftsByScope: drafts.readAll(),
  };
}

function createStoreRuntime(options?: DaemonStoreOptions): {
  rt: StoreRuntime; listeners: Set<() => void>; makeClient: (baseUrl: string) => DaemonApiClient; drafts: ComposerDraftPersistence;
} {
  const initialBase = options?.initialBaseUrl !== undefined ? normalizeBaseUrl(options.initialBaseUrl) : readStoredDaemonBaseUrl();
  const makeClient = options?.createClient ?? ((url: string) => createDaemonClient(url));
  const makeEventSource = options?.createEventSource ?? defaultEventSourceFactory;
  const drafts = options?.draftPersistence ?? composerDraftPersistence;
  let client = makeClient(initialBase);
  let state = createInitialStoreState(initialBase, drafts);
  const listeners = new Set<() => void>();
  const setState = (updater: (prev: DaemonState) => DaemonState): void => {
    const next = updater(state);
    if (Object.is(state, next) || shallowEqual(state, next)) return;
    state = next;
    for (const listener of listeners) listener();
  };
  const sse = createSseController(() => client, () => state, setState, makeEventSource);
  const rt: StoreRuntime = {
    getClient: () => client,
    setClient: (next) => { client = next; },
    getState: () => state,
    setState,
    connectSse: sse.connectSse,
    disconnectSse: sse.disconnectSse,
    reconnectNow: sse.reconnectNow,
    refreshImportScan: () => executeNonFatalImportScan(rt),
    loadConversationScope: (id) => hydrateConversationScope(client, () => state, setState, id, options?.fetch),
  };
  return { rt, listeners, makeClient, drafts };
}

async function runFullBootstrap(rt: StoreRuntime, refreshSmartRoutes: () => Promise<unknown>): Promise<void> {
  await runBootstrap(rt);
  if (rt.getState().health !== null && rt.getState().connectionStatus !== 'offline') await refreshSmartRoutes().catch(() => null);
}

function resetStateForBaseUrl(prev: DaemonState, normalized: string, drafts: ComposerDraftPersistence): DaemonState {
  return {
    ...createInitialDaemonState({
      daemonBaseUrl: normalized, theme: prev.theme, lastReadSeqByConv: prev.lastReadSeqByConv,
      sidebarCollapsed: prev.sidebarCollapsed, sidebarWidth: prev.sidebarWidth,
      partnersSectionCollapsed: prev.partnersSectionCollapsed, pinnedConversationIds: prev.pinnedConversationIds,
      threadDrawerWidth: prev.threadDrawerWidth, subagentPaneWidth: prev.subagentPaneWidth, settings: prev.settings,
    }),
    draftsByScope: drafts.readAll(),
  };
}

function buildCoreStoreControls(
  rt: StoreRuntime,
  makeClient: (baseUrl: string) => DaemonApiClient,
  refreshSmartRoutes: () => Promise<unknown>,
  drafts: ComposerDraftPersistence,
): Pick<DaemonStore, 'setDaemonBaseUrl' | 'setTheme' | 'toggleTheme' | 'setActiveNav' | 'setDraft' | 'setReplyTarget'> {
  return {
    async setDaemonBaseUrl(baseUrl) {
      const normalized = normalizeBaseUrl(resolveDefaultDaemonBaseUrl(baseUrl));
      writeStoredDaemonBaseUrl(normalized);
      rt.disconnectSse();
      rt.setClient(makeClient(normalized));
      rt.setState((prev) => resetStateForBaseUrl(prev, normalized, drafts));
      await runFullBootstrap(rt, refreshSmartRoutes);
    },
    setTheme(theme) {
      writeStoredTheme(theme);
      rt.setState((prev) => (prev.theme === theme ? prev : { ...prev, theme }));
    },
    toggleTheme() {
      const nextTheme: ThemeMode = rt.getState().theme === 'light' ? 'dark' : 'light';
      writeStoredTheme(nextTheme);
      rt.setState((prev) => ({ ...prev, theme: nextTheme }));
    },
    setActiveNav(activeNav) {
      rt.setState((prev) => {
        if (prev.activeNav === activeNav) return prev;
        const nextTab = activeNav === 'partners' ? 'partners' : activeNav === 'routines' ? 'routines' : prev.activeSettingsTab;
        return { ...prev, activeNav, activeSettingsTab: nextTab };
      });
    },
    setDraft(conversationId, threadId, content) {
      const scopeKey = toScopeKey(conversationId, threadId);
      drafts.scheduleDraft(scopeKey, content);
      rt.setState((prev) => (prev.draftsByScope[scopeKey] === content ? prev : { ...prev, draftsByScope: { ...prev.draftsByScope, [scopeKey]: content } }));
    },
    setReplyTarget(conversationId, threadId, target) {
      const scopeKey = toScopeKey(conversationId, threadId);
      rt.setState((prev) => (prev.replyTargetByScope[scopeKey] === target && scopeKey in prev.replyTargetByScope
        ? prev
        : { ...prev, replyTargetByScope: { ...prev.replyTargetByScope, [scopeKey]: target } }));
    },
  };
}

const navCapabilityByStore = new WeakMap<object, Pick<StoreRuntime, 'getClient' | 'setState' | 'loadConversationScope'>>();
export const getDaemonStoreNavCapability = (store: object): Pick<StoreRuntime, 'getClient' | 'setState' | 'loadConversationScope'> | null =>
  navCapabilityByStore.get(store) ?? null;

export function createDaemonStore(options?: DaemonStoreOptions): DaemonStore {
  const { rt, listeners, makeClient, drafts } = createStoreRuntime(options);
  const convActions = buildConversationActions(rt, drafts);
  const phase6Actions = buildPhase6Actions(rt);
  const store: DaemonStore = {
    getState: rt.getState,
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    bootstrap: () => runFullBootstrap(rt, phase6Actions.refreshSmartRoutes),
    reconnectNow: () => (rt.reconnectNow ? rt.reconnectNow() : runFullBootstrap(rt, phase6Actions.refreshSmartRoutes)),
    connectSse: rt.connectSse,
    disconnectSse: rt.disconnectSse,
    markConversationRead: (conversationId, minSeq) => commitConversationRead(rt.setState, conversationId, minSeq),
    ...buildCoreStoreControls(rt, makeClient, phase6Actions.refreshSmartRoutes, drafts),
    ...convActions,
    ...buildPartnerAndRoutineActions(rt),
    ...buildPhase4Actions(rt, { selectConversation: convActions.selectConversation, createConversation: convActions.createConversation, sendMessage: convActions.sendMessage }),
    ...buildPhase5Actions(rt), ...phase6Actions, ...buildPhase7Actions(rt), ...buildSubagentPaneActions(rt), ...buildManagedHarnessActions(rt), ...buildHistoryAndQueueActions(rt, options?.fetch), ...buildPartnerBundledActions(rt, options?.fetch), ...buildGroupBundledActions(rt, options?.fetch), ...createAgyApiProvidersActions(rt, phase6Actions.refreshModelsCatalog),
  };
  navCapabilityByStore.set(store, { getClient: rt.getClient, setState: rt.setState, loadConversationScope: rt.loadConversationScope });
  return store;
}

export const daemonStore = createDaemonStore();
export type DaemonStoreActions = Omit<DaemonStore, 'getState' | 'subscribe'>;
export function getStaticDaemonStoreActions(store: DaemonStore = daemonStore): DaemonStoreActions {
  return getStaticStoreActions(store, ['getState', 'subscribe']);
}
export const daemonStoreActions: DaemonStoreActions = getStaticDaemonStoreActions(daemonStore);

export function useDaemonStore<T>(selector: (state: DaemonState) => T): T {
  return useSyncExternalStore(daemonStore.subscribe, () => selector(daemonStore.getState()), () => selector(daemonStore.getState()));
}

export function useDaemonStoreShallow<T>(selector: (state: DaemonState) => T): T {
  return useShallowSelector(daemonStore.subscribe, daemonStore.getState, selector);
}

const hmr = (import.meta as ImportMeta & { hot?: { dispose(cb: () => void): void } }).hot;
hmr?.dispose(() => { daemonStore.disconnectSse(); globalThis.window?.location?.reload(); });
