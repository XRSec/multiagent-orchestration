/**
 * Purpose: Bounded, deduplicated macOS native notification activation bridge and profile-guarded navigator.
 * Context: Listens for mbot:notification-activation before draining pending Rust activations after authorized matching-profile bootstrap.
 * Exports/Usage: Export DesktopNotificationTarget, parseDesktopNotificationTarget, buildDesktopNotificationTarget, and installDesktopNotificationActivation.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true, verbatimModuleSyntax: true), ../store/daemonStore.ts, ../store/serverProfilesStore.ts, ./desktopBridge.ts, ./notificationNavigation.ts.
 */
import type { DaemonApiClient } from '../api/daemonClient.ts';
import type { DaemonState } from '../store/daemonState.ts';
import { daemonStore, getDaemonStoreNavCapability, type DaemonStore } from '../store/daemonStore.ts';
import { serverProfilesStore } from '../store/serverProfilesStore.ts';
import type { NotificationRecord } from '../types/index.ts';
import {
  invokeDesktopCommand, isTauriDesktopRuntime, isTauriMobileRuntime, listenDesktopEvent,
  type DesktopEventUnlistenFn, type DesktopWindowLike,
} from './desktopBridge.ts';
import {
  isAuthorizedProfileBootstrapReady,
  isDesktopNotificationActivationReady,
  type DesktopReadinessProfileStore,
} from './desktopNotificationReadiness.ts';
import { invalidateStoreActivations } from './notificationActivationGuard.ts';
import { emitNotificationToast } from './notificationDispatcher.ts';
import {
  activateNotificationTarget, resolveNotificationNavigationTarget,
  type NotificationNavigationDeps, type NotificationNavigationStore, type NotificationNavigationToast,
} from './notificationNavigation.ts';

export { isAuthorizedProfileBootstrapReady };

export const DESKTOP_NOTIFICATION_ACTIVATION_EVENT = 'mbot:notification-activation';
export const MAX_DESKTOP_NOTIFICATION_ID_LEN = 128;
export const MAX_PENDING_DESKTOP_ACTIVATIONS = 16;
export const MAX_CONSUMED_DESKTOP_ACTIVATIONS = 128;

const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const SAFE_BOUNDED_ID_RE = /^[A-Za-z0-9._-]+$/;
const installedActivationWindows = new WeakSet<object>();

export interface DesktopNotificationTarget {
  readonly profileId: string;
  readonly notificationId: string;
  readonly conversationId: string;
  readonly threadId: string | null;
  readonly messageId: string | null;
}

export interface NotificationActivationStoreLike {
  getClient?: () => DaemonApiClient;
  getState(): Pick<DaemonState, 'health' | 'connectionStatus'> & ReturnType<NotificationNavigationStore['getState']>;
  setState?: (updater: (prev: DaemonState) => DaemonState) => void;
  subscribe(listener: () => void): () => void;
  loadConversationScope?: (conversationId: string) => Promise<void>;
  setActiveNav: DaemonStore['setActiveNav'];
  selectConversation: DaemonStore['selectConversation'];
  openThread: DaemonStore['openThread'];
  closeThread: DaemonStore['closeThread'];
  loadOlderMessages: DaemonStore['loadOlderMessages'];
}

export interface DesktopNotificationActivationDeps {
  readonly store?: NotificationActivationStoreLike;
  readonly profilesStore?: DesktopReadinessProfileStore;
  readonly getActiveProfileId?: () => string;
  readonly getExpectedBaseUrl?: () => string | null | undefined;
  readonly consumePending?: () => Promise<readonly unknown[] | null>;
  readonly listenActivation?: (handler: (payload: unknown) => void) => Promise<DesktopEventUnlistenFn | null>;
  readonly activateTarget?: (notification: NotificationRecord, deps: NotificationNavigationDeps) => Promise<boolean>;
  readonly onToast?: (toast: NotificationNavigationToast) => void;
  readonly onRejected?: (reason: 'invalid_target' | 'profile_mismatch', payload: unknown) => void;
}

function normalizeBoundedId(raw: unknown): string | null {
  if (typeof raw !== 'string' || CONTROL_CHAR_RE.test(raw)) return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_DESKTOP_NOTIFICATION_ID_LEN) return null;
  if (trimmed.startsWith('.') || trimmed.includes('..') || !SAFE_BOUNDED_ID_RE.test(trimmed)) return null;
  return trimmed;
}

function normalizeOptionalBoundedId(raw: unknown): { readonly valid: true; readonly value: string | null } | { readonly valid: false } {
  if (raw === undefined || raw === null) return { valid: true, value: null };
  if (typeof raw !== 'string' || CONTROL_CHAR_RE.test(raw)) return { valid: false };
  const trimmed = raw.trim();
  if (!trimmed) return { valid: true, value: null };
  const normalized = normalizeBoundedId(trimmed);
  return normalized ? { valid: true, value: normalized } : { valid: false };
}

export function parseDesktopNotificationTarget(raw: unknown): DesktopNotificationTarget | null {
  if (!raw || typeof raw !== 'object') return null;
  const rec = raw as Record<string, unknown>;
  const profileId = normalizeBoundedId(rec.profileId);
  const notificationId = normalizeBoundedId(rec.notificationId);
  const conversationId = normalizeBoundedId(rec.conversationId);
  if (!profileId || !notificationId || !conversationId) return null;
  const thread = normalizeOptionalBoundedId(rec.threadId);
  const message = normalizeOptionalBoundedId(rec.messageId);
  if (!thread.valid || !message.valid) return null;
  return { profileId, notificationId, conversationId, threadId: thread.value, messageId: message.value };
}

export function buildDesktopNotificationTarget(
  notification: NotificationRecord,
  profileId: string | null | undefined,
  currentOrigin?: string | null,
): DesktopNotificationTarget | null {
  const resolved = resolveNotificationNavigationTarget(notification, currentOrigin);
  if (!resolved) return null;
  return parseDesktopNotificationTarget({
    profileId: profileId ?? '',
    notificationId: notification.id,
    conversationId: resolved.convId,
    threadId: resolved.threadId,
    messageId: resolved.msgId,
  });
}

function toNotificationRecord(target: DesktopNotificationTarget): NotificationRecord {
  return {
    id: target.notificationId,
    kind: 'system',
    title: '',
    body: '',
    conversationId: target.conversationId,
    threadId: target.threadId,
    ...(target.messageId ? { messageId: target.messageId } : {}),
    createdAt: '',
  };
}

function createFallbackSetState(store: NotificationActivationStoreLike): NotificationNavigationStore['setState'] {
  return (updater) => {
    const prev = store.getState() as DaemonState;
    const next = updater(prev);
    if (next.activeNav !== prev.activeNav) store.setActiveNav(next.activeNav);
    if (next.activeThreadId === null && prev.activeThreadId !== null) store.closeThread();
  };
}

function createDaemonStoreNavAdapter(store: NotificationActivationStoreLike): NotificationNavigationStore {
  const cap = getDaemonStoreNavCapability(store);
  const getClient = ('getClient' in store ? store.getClient : undefined) ?? cap?.getClient;
  return {
    ...(getClient ? { getClient } : {}),
    getState: store.getState,
    setState: store.setState ?? cap?.setState ?? createFallbackSetState(store),
    subscribe: store.subscribe,
    loadConversationScope: store.loadConversationScope ?? cap?.loadConversationScope,
    selectConversation: store.selectConversation,
    openThread: store.openThread,
    closeThread: store.closeThread,
    loadOlderMessages: store.loadOlderMessages,
  };
}

function resolveTargetWindow(win?: DesktopWindowLike | null): DesktopWindowLike | null {
  if (win !== undefined) return win;
  return typeof globalThis.window === 'object' && globalThis.window !== null
    ? (globalThis.window as DesktopWindowLike)
    : null;
}

function makeDedupKey(target: DesktopNotificationTarget): string {
  return `${target.profileId}\0${target.notificationId}`;
}

function createBoundedActivationTracker() {
  const pending: DesktopNotificationTarget[] = [];
  const consumedKeys: string[] = [];
  const consumedSet = new Set<string>();

  const enqueue = (target: DesktopNotificationTarget): boolean => {
    const key = makeDedupKey(target);
    if (consumedSet.has(key) || pending.some((item) => makeDedupKey(item) === key)) return false;
    if (pending.length >= MAX_PENDING_DESKTOP_ACTIVATIONS) pending.shift();
    pending.push(target);
    return true;
  };
  const markConsumed = (target: DesktopNotificationTarget): boolean => {
    const key = makeDedupKey(target);
    if (consumedSet.has(key)) return false;
    consumedSet.add(key);
    consumedKeys.push(key);
    if (consumedKeys.length > MAX_CONSUMED_DESKTOP_ACTIVATIONS) {
      const evicted = consumedKeys.shift();
      if (evicted) consumedSet.delete(evicted);
    }
    return true;
  };
  return { enqueue, shift: () => pending.shift() ?? null, markConsumed };
}

function resolveActivationDeps(targetWin: DesktopWindowLike, deps?: DesktopNotificationActivationDeps) {
  const store = deps?.store ?? daemonStore;
  const profilesStore = deps?.profilesStore ?? serverProfilesStore;
  const hasCustomProfileGetter = Boolean(deps?.getActiveProfileId);
  const getActiveProfileId = deps?.getActiveProfileId ?? (() => profilesStore.getState().activeServerId);
  const getClient = ('getClient' in store ? store.getClient : undefined) ?? getDaemonStoreNavCapability(store)?.getClient;
  const isReady = (): boolean => isDesktopNotificationActivationReady({
    state: store.getState(),
    clientBaseUrl: getClient?.()?.baseUrl,
    activeProfileId: getActiveProfileId(),
    profilesState: profilesStore.getState(),
    enforceProfileRecord: !hasCustomProfileGetter || Boolean(deps?.profilesStore),
    expectedBaseUrl: deps?.getExpectedBaseUrl?.(),
  });
  return {
    store,
    profilesStore,
    getActiveProfileId,
    isReady,
    consumePending: deps?.consumePending ?? (() => invokeDesktopCommand<unknown[]>('consume_pending_notification_activations', undefined, targetWin)),
    listenActivation: deps?.listenActivation ?? ((handler: (p: unknown) => void) => listenDesktopEvent<unknown>(DESKTOP_NOTIFICATION_ACTIVATION_EVENT, handler, targetWin)),
    activateTarget: deps?.activateTarget ?? activateNotificationTarget,
    onToast: deps?.onToast ?? ((toast: NotificationNavigationToast) => { emitNotificationToast(toast); }),
    onRejected: deps?.onRejected,
  };
}

type ResolvedActivationDeps = ReturnType<typeof resolveActivationDeps>;

function processReadyActivation(
  item: DesktopNotificationTarget,
  targetWin: DesktopWindowLike,
  resolved: ResolvedActivationDeps,
  navStore: NotificationNavigationStore,
  tracker: ReturnType<typeof createBoundedActivationTracker>,
): void {
  if (!resolved.isReady()) return;
  if (item.profileId !== resolved.getActiveProfileId()) {
    resolved.onRejected?.('profile_mismatch', item);
    return;
  }
  if (!tracker.markConsumed(item)) return;
  void resolved.activateTarget(toNotificationRecord(item), {
    store: navStore,
    win: targetWin as NotificationNavigationDeps['win'],
    onToast: resolved.onToast,
    guardKey: resolved.store.getState,
  }).catch(() => false);
}

function createActivationRunner(
  targetWin: DesktopWindowLike,
  resolved: ResolvedActivationDeps,
  listenPromise: Promise<DesktopEventUnlistenFn | null>,
  tracker: ReturnType<typeof createBoundedActivationTracker>,
  isDisposed: () => boolean,
) {
  const navStore = createDaemonStoreNavAdapter(resolved.store);
  let drainedForReady = false;
  let chain: Promise<void> = Promise.resolve();

  const ingest = (raw: unknown): void => {
    const parsed = parseDesktopNotificationTarget(raw);
    if (!parsed) { resolved.onRejected?.('invalid_target', raw); return; }
    tracker.enqueue(parsed);
  };

  const drainIfNeeded = async (): Promise<void> => {
    if (drainedForReady) return;
    drainedForReady = true;
    const drained = await resolved.consumePending().catch(() => null);
    if (isDisposed() || !drained) return;
    for (const raw of drained) ingest(raw);
  };

  const step = async (): Promise<void> => {
    const unlisten = await listenPromise;
    if (!unlisten || isDisposed()) return;
    if (!resolved.isReady()) { drainedForReady = false; return; }
    await drainIfNeeded();
    while (!isDisposed() && resolved.isReady()) {
      const next = tracker.shift();
      if (!next) break;
      processReadyActivation(next, targetWin, resolved, navStore, tracker);
    }
  };

  return {
    ingest,
    resetDrain: () => { drainedForReady = false; },
    schedule: (): Promise<void> => { chain = chain.then(step, step); return chain; },
  };
}

export async function installDesktopNotificationActivation(
  win?: DesktopWindowLike | null,
  deps?: DesktopNotificationActivationDeps,
): Promise<(() => void) | null> {
  const targetWin = resolveTargetWindow(win);
  if (!targetWin || !isTauriDesktopRuntime(targetWin) || isTauriMobileRuntime(targetWin) || installedActivationWindows.has(targetWin)) {
    return null;
  }
  installedActivationWindows.add(targetWin);
  const resolved = resolveActivationDeps(targetWin, deps);
  let disposed = false;
  let runner: ReturnType<typeof createActivationRunner> | null = null;
  const listenPromise = resolved.listenActivation((payload) => {
    if (disposed || !runner) return;
    runner.ingest(payload);
    void runner.schedule();
  });
  runner = createActivationRunner(targetWin, resolved, listenPromise, createBoundedActivationTracker(), () => disposed);
  const onChange = (): void => {
    if (!runner) return;
    if (!resolved.isReady()) {
      runner.resetDrain();
      invalidateStoreActivations(resolved.store.getState);
      return;
    }
    void runner.schedule();
  };
  const unsubStore = resolved.store.subscribe(onChange);
  const unsubProfile = resolved.profilesStore.subscribe(onChange);
  const unlisten = await listenPromise;
  if (disposed || !unlisten) {
    unlisten?.();
    unsubProfile();
    unsubStore();
    installedActivationWindows.delete(targetWin);
    return null;
  }
  await runner.schedule();
  return () => { disposed = true; installedActivationWindows.delete(targetWin); unsubProfile(); unsubStore(); unlisten(); };
}
