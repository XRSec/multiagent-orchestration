/**
 * Purpose: Per-profile notification ID deduplication, profile/client session guards, and single-owner async activation locks.
 * Context: Prevents slow notification A from overriding B, stale profile toasts from navigating, and back/manual nav races.
 * Exports/Usage: Export createNotificationDedupeCache, captureNotificationSession, isNotificationSessionValid, beginNotificationActivation, invalidateStoreActivations.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true, verbatimModuleSyntax: true), ./deepLinks.ts, ../api/daemonClient.ts.
 */
import type { DaemonApiClient } from '../api/daemonClient.ts';
import type { DaemonState } from '../store/daemonState.ts';
import { getPendingDeepLinkTarget, subscribeDeepLinkTarget, type ParsedWorkbenchDeepLink } from './deepLinks.ts';

const DEFAULT_MAX_PROFILES = 32;
const DEFAULT_MAX_IDS_PER_PROFILE = 512;

export interface NotificationDedupeCache {
  claim(profileKey: string, notificationId: string): boolean;
  has(profileKey: string, notificationId: string): boolean;
}

export interface NotificationDispatchSession {
  readonly profileKey: string;
  readonly client: DaemonApiClient | undefined;
  readonly sessionEpoch: number;
}

export interface GuardStoreLike {
  getClient?: () => DaemonApiClient;
  getState(): Pick<DaemonState, 'activeNav' | 'activeConversationId' | 'activeThreadId' | 'conversations'> & {
    readonly daemonBaseUrl?: string;
  };
  subscribe?: (listener: () => void) => () => void;
}

export interface GuardWindowLike {
  addEventListener?: (type: string, listener: () => void) => void;
  removeEventListener?: (type: string, listener: () => void) => void;
}

export interface BeginActivationInput {
  readonly guardKey: object;
  readonly store: GuardStoreLike;
  readonly targetConvId: string;
  readonly win?: GuardWindowLike;
  readonly expectedSession?: NotificationDispatchSession;
  readonly getSessionEpoch?: () => number;
}

export interface ActivationGuardHandle {
  isCurrent(): boolean;
  isPostCommitCurrent(): boolean;
  beginCommit(): boolean;
  updateExpectedNav(nav: DaemonState['activeNav'], convId: string | null, threadId: string | null): void;
  finish(): void;
}

interface StoreGuardRegistry {
  epoch: number;
}

interface ActivationRuntimeState {
  readonly myEpoch: number;
  readonly registry: StoreGuardRegistry;
  readonly startProfileKey: string;
  readonly startClient: DaemonApiClient | undefined;
  readonly startSessionEpoch: number | undefined;
  readonly startPending: ParsedWorkbenchDeepLink | null;
  expectedNav: DaemonState['activeNav'];
  expectedConvId: string | null;
  expectedThreadId: string | null;
  aborted: boolean;
  preCommitActive: boolean;
  cleanups: Array<() => void>;
}

const registries = new WeakMap<object, StoreGuardRegistry>();

function getRegistry(guardKey: object): StoreGuardRegistry {
  let reg = registries.get(guardKey);
  if (!reg) {
    reg = { epoch: 0 };
    registries.set(guardKey, reg);
  }
  return reg;
}

export function normalizeProfileKey(rawBaseUrl?: string | null): string {
  const clean = typeof rawBaseUrl === 'string' ? rawBaseUrl.trim().replace(/\/+$/, '') : '';
  return clean.length > 0 ? clean : '__default__';
}

export function resolveStoreProfileKey(store: GuardStoreLike): string {
  const snap = store.getState();
  const baseUrl = snap.daemonBaseUrl || store.getClient?.().baseUrl;
  return normalizeProfileKey(baseUrl);
}

function touchDedupeProfile(byProfile: Map<string, Set<string>>, profileKey: string, maxProfiles: number): Set<string> {
  const existing = byProfile.get(profileKey);
  if (existing) {
    byProfile.delete(profileKey);
    byProfile.set(profileKey, existing);
    return existing;
  }
  if (byProfile.size >= maxProfiles) {
    const oldest = byProfile.keys().next().value;
    if (oldest !== undefined) byProfile.delete(oldest);
  }
  const created = new Set<string>();
  byProfile.set(profileKey, created);
  return created;
}

export function createNotificationDedupeCache(
  maxProfiles = DEFAULT_MAX_PROFILES,
  maxIdsPerProfile = DEFAULT_MAX_IDS_PER_PROFILE,
): NotificationDedupeCache {
  const byProfile = new Map<string, Set<string>>();
  return {
    claim(profileKey, notificationId) {
      const id = typeof notificationId === 'string' ? notificationId.trim() : '';
      if (!id) return true;
      const seen = touchDedupeProfile(byProfile, normalizeProfileKey(profileKey), maxProfiles);
      if (seen.has(id)) return false;
      seen.add(id);
      if (seen.size > maxIdsPerProfile) {
        const oldestId = seen.values().next().value;
        if (oldestId !== undefined) seen.delete(oldestId);
      }
      return true;
    },
    has(profileKey, notificationId) {
      const id = typeof notificationId === 'string' ? notificationId.trim() : '';
      return id ? (byProfile.get(normalizeProfileKey(profileKey))?.has(id) ?? false) : false;
    },
  };
}

export function captureNotificationSession(
  getClient: (() => DaemonApiClient) | undefined,
  getState: () => Pick<DaemonState, 'daemonBaseUrl'>,
  sessionEpoch = 0,
): NotificationDispatchSession {
  const client = getClient?.();
  return {
    profileKey: normalizeProfileKey(getState().daemonBaseUrl || client?.baseUrl),
    client,
    sessionEpoch,
  };
}

export function isNotificationSessionValid(
  expected: NotificationDispatchSession | undefined,
  store: GuardStoreLike,
  currentSessionEpoch?: number,
): boolean {
  if (!expected) return true;
  if (currentSessionEpoch !== undefined && currentSessionEpoch !== expected.sessionEpoch) return false;
  if (resolveStoreProfileKey(store) !== expected.profileKey) return false;
  return expected.client === undefined || store.getClient?.() === expected.client;
}

export interface NotificationSessionTracker {
  claimAndCapture(envelope: {
    readonly isReplay?: boolean;
    readonly payload: { readonly type: string; readonly notification?: { readonly id: string } };
  }): { readonly session: NotificationDispatchSession; readonly getSessionEpoch: () => number } | null;
  onConnect(guardKey?: object): void;
  onDisconnect(guardKey?: object): void;
  getEpoch(): number;
}

export function createNotificationSessionTracker(
  getClient: () => DaemonApiClient,
  getState: () => Pick<DaemonState, 'daemonBaseUrl'>,
): NotificationSessionTracker {
  const dedupe = createNotificationDedupeCache();
  let epoch = 0;
  let lastClient: DaemonApiClient | undefined = getClient();
  let lastProfileKey = normalizeProfileKey(getState().daemonBaseUrl || lastClient?.baseUrl);

  return {
    claimAndCapture(envelope) {
      if (envelope.isReplay === true || envelope.payload.type !== 'notification' || !envelope.payload.notification) {
        return null;
      }
      const session = captureNotificationSession(getClient, getState, epoch);
      if (!dedupe.claim(session.profileKey, envelope.payload.notification.id)) return null;
      return { session, getSessionEpoch: () => epoch };
    },
    onConnect(guardKey) {
      const client = getClient();
      const profileKey = normalizeProfileKey(getState().daemonBaseUrl || client?.baseUrl);
      if (client !== lastClient || profileKey !== lastProfileKey) {
        epoch += 1;
        lastClient = client;
        lastProfileKey = profileKey;
        if (guardKey) invalidateStoreActivations(guardKey);
      }
    },
    onDisconnect(guardKey) {
      epoch += 1;
      if (guardKey) invalidateStoreActivations(guardKey);
    },
    getEpoch: () => epoch,
  };
}

export function invalidateStoreActivations(guardKey: object): void {
  getRegistry(guardKey).epoch += 1;
}

function checkActivationProfileAndScope(rt: ActivationRuntimeState, input: BeginActivationInput): boolean {
  const { store, targetConvId, expectedSession, getSessionEpoch } = input;
  if (resolveStoreProfileKey(store) !== rt.startProfileKey) return false;
  if (rt.startClient !== undefined && store.getClient?.() !== rt.startClient) return false;
  if (rt.startSessionEpoch !== undefined && getSessionEpoch?.() !== rt.startSessionEpoch) return false;
  if (!isNotificationSessionValid(expectedSession, store, getSessionEpoch?.())) return false;
  return store.getState().conversations.some((c) => c.id === targetConvId);
}

function checkActivationPreCommitCurrent(rt: ActivationRuntimeState, input: BeginActivationInput): boolean {
  if (rt.aborted || rt.registry.epoch !== rt.myEpoch) return false;
  if (!checkActivationProfileAndScope(rt, input)) return false;
  const snap = input.store.getState();
  const navMatch =
    snap.activeNav === rt.expectedNav &&
    snap.activeConversationId === rt.expectedConvId &&
    snap.activeThreadId === rt.expectedThreadId;
  if (!navMatch) return false;
  return !rt.preCommitActive || getPendingDeepLinkTarget() === rt.startPending;
}

function attachActivationObservers(
  rt: ActivationRuntimeState,
  input: BeginActivationInput,
  abortFn: () => void,
): void {
  const { win, store } = input;
  const onPopState = (): void => { abortFn(); };
  win?.addEventListener?.('popstate', onPopState);
  if (win?.removeEventListener) rt.cleanups.push(() => win.removeEventListener?.('popstate', onPopState));
  rt.cleanups.push(subscribeDeepLinkTarget(() => {
    if (rt.preCommitActive && getPendingDeepLinkTarget() !== rt.startPending) abortFn();
  }));
  if (store.subscribe) {
    rt.cleanups.push(store.subscribe(() => {
      if (rt.preCommitActive && !checkActivationPreCommitCurrent(rt, input)) abortFn();
    }));
  }
}

export function beginNotificationActivation(input: BeginActivationInput): ActivationGuardHandle {
  const registry = getRegistry(input.guardKey);
  const initialSnap = input.store.getState();
  const rt: ActivationRuntimeState = {
    myEpoch: (registry.epoch += 1),
    registry,
    startProfileKey: resolveStoreProfileKey(input.store),
    startClient: input.store.getClient?.(),
    startSessionEpoch: input.getSessionEpoch?.(),
    startPending: getPendingDeepLinkTarget(),
    expectedNav: initialSnap.activeNav,
    expectedConvId: initialSnap.activeConversationId,
    expectedThreadId: initialSnap.activeThreadId,
    aborted: false,
    preCommitActive: true,
    cleanups: [],
  };
  const detach = (): void => {
    rt.preCommitActive = false;
    for (const fn of rt.cleanups) fn();
    rt.cleanups = [];
  };
  const abort = (): void => {
    if (rt.aborted) return;
    rt.aborted = true;
    if (rt.registry.epoch === rt.myEpoch) rt.registry.epoch += 1;
    detach();
  };
  attachActivationObservers(rt, input, abort);
  return {
    isCurrent: () => checkActivationPreCommitCurrent(rt, input),
    isPostCommitCurrent: () => !rt.aborted && rt.registry.epoch === rt.myEpoch && checkActivationProfileAndScope(rt, input),
    beginCommit: () => {
      const ok = checkActivationPreCommitCurrent(rt, input);
      detach();
      return ok;
    },
    updateExpectedNav: (nav, convId, threadId) => {
      rt.expectedNav = nav;
      rt.expectedConvId = convId;
      rt.expectedThreadId = threadId;
    },
    finish: detach,
  };
}
