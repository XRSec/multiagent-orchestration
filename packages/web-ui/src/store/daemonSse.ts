/**
 * Purpose: SSE EventSource connector, bounded exponential-backoff auto-reconnect, and daemon bootstrap lifecycle helpers.
 * Context: Registers named SSE listeners, probes /api/health on disconnect/online/visibility recovery, and re-runs bootstrap.
 * Exports/Usage: Export RECONNECT_BACKOFF_MS, computeReconnectDelayMs, EventSourceLike, StoreRuntime, createSseController, and runBootstrap.
 * Prerequisites: ../api/daemonClient.ts, ../api/importNormalizers.ts, ./daemonState.ts, ./storage.ts.
 */
import type { DaemonApiClient } from '../api/daemonClient.ts';
import { crossMarkImportedCandidates } from '../api/importNormalizers.ts';
import { openAuthenticatedEventSource } from '../api/remoteServerTransport.ts';
import type { ActivePartnerTurn, ConversationRecord, DaemonStreamEnvelope, DaemonStreamPayload, ImportScanResult, ManagedHarnessRunRecord, PendingPermissionsEventPayload } from '../types/index.ts';
import { applyActiveTurnsSnapshot, applyPendingPermissionsSnapshot, applyStreamEnvelope, sortConversationsDescending, type DaemonState } from './daemonState.ts';
import { applyManagedHarnessesSnapshot, coalesceManagedBatchEnvelopes, createDebouncedSseStorage, createManagedSseCommitThrottler } from './managedHarnessState.ts';
import { createFocusTurnsSync } from './activeTurnsReconcile.ts';
import { BOOTSTRAP_TIMEOUT_MS, PROBE_TIMEOUT_MS, RECONNECT_BACKOFF_MS, STUCK_CONNECTING_MS, computeReconnectDelayMs, createReconnectCoordinator, toReconnectErrorMessage, unrefTimer, withTimeoutRace } from './daemonReconnect.ts';
import { createSseDeltaBatcher, type SseDeltaBatcher } from './sseDeltaBatcher.ts';
import { applyForegroundReadForEnvelope, createForegroundReadLifecycle, isWindowForeground } from './conversationReadState.ts';
import { normalizeSnapshotTurnsWithSeq } from './turnEventSeqGuard.ts';
import { dispatchNotificationForStreamEnvelope, emitNotificationToast } from '../utils/notificationDispatcher.ts';
import { createNotificationSessionTracker, type NotificationSessionTracker } from '../utils/notificationActivationGuard.ts';
import { activateNotificationTarget } from '../utils/notificationNavigation.ts';
import { readStoredSeq, writeStoredLastReadSeq, writeStoredSeq, writeStoredSettings } from './storage.ts';
import { collectResolvedAskFromEnvelope, recordResolvedAskTicket, type ResolvedAskTicketInput } from '../features/chat/resolvedAskRegistry.ts';

export { BOOTSTRAP_TIMEOUT_MS, PROBE_TIMEOUT_MS, RECONNECT_BACKOFF_MS, STUCK_CONNECTING_MS, computeReconnectDelayMs };

const STREAM_EVENT_NAMES = [
  'turn_event', 'message_created', 'partner_skipped', 'permission_ticket',
  'handoff_updated', 'routine_triggered', 'managed_harness_updated',
  'conversation_upserted', 'conversation_deleted', 'queue_updated',
  'messages_rewound', 'workflow_updated', 'group_wake_updated', 'notification',
] as const satisfies readonly DaemonStreamPayload['type'][];

const MISSING_CONVERSATION_REFRESH_DEBOUNCE_MS = 300;

export interface EventSourceLike {
  readonly readyState: number;
  onopen: ((event: unknown) => void) | null;
  onerror: ((event: unknown) => void) | null;
  addEventListener(type: string, listener: (event: MessageEvent<string>) => void): void;
  close(): void;
}

export interface StoreRuntime {
  getClient(): DaemonApiClient;
  setClient(next: DaemonApiClient): void;
  getState(): DaemonState;
  setState(updater: (prev: DaemonState) => DaemonState): void;
  connectSse(afterSeq?: number): void;
  disconnectSse(): void;
  reconnectNow?(): Promise<void>;
  loadConversationScope(conversationId: string): Promise<void>;
  refreshImportScan(): Promise<ImportScanResult | null>;
}

export interface SseControllerOptions {
  scheduleTimeout?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimeoutFn?: (id: ReturnType<typeof setTimeout>) => void;
  onEnvelope?: (envelope: DaemonStreamEnvelope) => void;
  disableDeltaBatching?: boolean;
  scheduleAnimationFrame?: (cb: () => void) => number;
  cancelAnimationFrame?: (id: number) => void;
  probeTimeoutMs?: number;
  healthTimeoutMs?: number;
  bootstrapTimeoutMs?: number;
  stuckConnectingMs?: number;
  now?: () => number;
  isForeground?: () => boolean;
}

const runtimeByConnectFn = new WeakMap<object, StoreRuntime>();
const runtimeByDisconnectFn = new WeakMap<object, StoreRuntime>();
const reconnectTriggerByConnectFn = new WeakMap<object, () => void>();
const markConnectingByConnectFn = new WeakMap<object, () => void>();
const bootstrapTimeoutByConnectFn = new WeakMap<object, number>();
const bootstrapGenByRt = new WeakMap<StoreRuntime, number>();

function getBootstrapGen(rt: StoreRuntime): number { return bootstrapGenByRt.get(rt) ?? 0; }
function bumpBootstrapGen(rt: StoreRuntime): number { const next = getBootstrapGen(rt) + 1; bootstrapGenByRt.set(rt, next); return next; }
function parseJsonData<T>(raw: string): T | null { try { return JSON.parse(raw) as T; } catch { return null; } }

export function defaultEventSourceFactory(url: string): EventSourceLike {
  const source = new EventSource(url, { withCredentials: true });
  let openHandler: ((event: unknown) => void) | null = null;
  let errorHandler: ((event: unknown) => void) | null = null;
  return {
    get readyState() { return source.readyState; },
    get onopen() { return openHandler; },
    set onopen(handler) { openHandler = handler; source.onopen = handler ? (ev) => handler(ev) : null; },
    get onerror() { return errorHandler; },
    set onerror(handler) { errorHandler = handler; source.onerror = handler ? (ev) => handler(ev) : null; },
    addEventListener(type, listener) { source.addEventListener(type, listener as EventListener); },
    close() { source.close(); },
  };
}

function bindStreamListeners(
  es: EventSourceLike,
  setState: (updater: (prev: DaemonState) => DaemonState) => void,
  batcher: SseDeltaBatcher,
  onActivity?: () => void,
  enqueueEnvelope: (env: DaemonStreamEnvelope) => void = (env) => batcher.enqueue(env),
): void {
  es.addEventListener('heartbeat', () => { onActivity?.(); });
  es.addEventListener('pending_permissions', (event) => {
    onActivity?.();
    const payload = parseJsonData<PendingPermissionsEventPayload>(event.data);
    if (payload && Array.isArray(payload.tickets)) {
      batcher.flush();
      setState((prev) => applyPendingPermissionsSnapshot(prev, payload.tickets));
    }
  });
  es.addEventListener('active_turns', (event) => {
    onActivity?.();
    const parsed = parseJsonData<{ turns?: ActivePartnerTurn[]; snapshotSeq?: number }>(event.data);
    if (Array.isArray(parsed?.turns)) {
      batcher.flush();
      const turns = normalizeSnapshotTurnsWithSeq(parsed.turns, parsed.snapshotSeq);
      setState((prev) => applyActiveTurnsSnapshot(prev, turns));
    }
  });
  es.addEventListener('managed_harnesses', (event) => {
    onActivity?.();
    const runs = parseJsonData<{ runs?: ManagedHarnessRunRecord[] }>(event.data)?.runs;
    if (Array.isArray(runs)) {
      batcher.flush();
      setState((prev) => applyManagedHarnessesSnapshot(prev, runs));
    }
  });
  for (const eventName of STREAM_EVENT_NAMES) {
    es.addEventListener(eventName, (event) => {
      onActivity?.();
      const envelope = parseJsonData<DaemonStreamEnvelope>(event.data);
      if (envelope) enqueueEnvelope(envelope);
    });
  }
}

function closeEventSourceSafely(es: EventSourceLike | null): null {
  if (!es) return null;
  es.onopen = null;
  es.onerror = null;
  es.close();
  return null;
}

const CONNECT_TIMEOUT_MS = 10_000;
const STALE_STREAM_MS = 45_000;

interface StreamWatchdog {
  start: () => void;
  stop: () => void;
  markConnect: () => void;
  markActivity: () => void;
}

function createStreamWatchdog(
  getState: () => DaemonState,
  isDisposed: () => boolean,
  onDrop: () => void,
  disabled: boolean,
): StreamWatchdog {
  let lastActivityAt = 0;
  let connectStartedAt = 0;
  let timer: ReturnType<typeof setInterval> | null = null;
  const stop = (): void => {
    if (timer !== null) { globalThis.clearInterval(timer); timer = null; }
  };
  const start = (): void => {
    stop();
    if (disabled) return;
    timer = unrefTimer(globalThis.setInterval(() => {
      if (isDisposed()) return;
      const now = Date.now();
      const st = getState().connectionStatus;
      if (st === 'connecting' && connectStartedAt > 0 && now - connectStartedAt > CONNECT_TIMEOUT_MS) onDrop();
      else if (st === 'connected' && lastActivityAt > 0 && now - lastActivityAt > STALE_STREAM_MS) onDrop();
    }, 5_000));
  };
  return {
    start,
    stop,
    markConnect: () => { connectStartedAt = Date.now(); lastActivityAt = connectStartedAt; },
    markActivity: () => { lastActivityAt = Date.now(); },
  };
}

function extractMissingConversationId(
  envelope: DaemonStreamEnvelope,
  conversations: readonly ConversationRecord[],
): string | null {
  const { payload } = envelope;
  let conversationId: string | undefined;
  if (payload.type === 'message_created') conversationId = payload.message.conversationId || envelope.conversationId;
  else if (payload.type === 'turn_event') conversationId = envelope.conversationId;
  if (!conversationId) return null;
  return conversations.some((c) => c.id === conversationId) ? null : conversationId;
}

function applyRefreshedConversations(
  setState: (updater: (prev: DaemonState) => DaemonState) => void,
  conversations: readonly ConversationRecord[],
): void {
  const sorted = sortConversationsDescending(conversations);
  const activeConvs = sorted.filter((c) => !c.trashedAt);
  setState((prev) => ({
    ...prev,
    conversations: sorted,
    importScan: prev.importScan ? crossMarkImportedCandidates(prev.importScan, activeConvs) : null,
  }));
}

function createMissingConversationRefresher(
  getClient: () => DaemonApiClient, getState: () => DaemonState,
  setState: (updater: (prev: DaemonState) => DaemonState) => void, options?: SseControllerOptions,
) {
  const scheduleTimeout = options?.scheduleTimeout ?? ((fn, ms) => unrefTimer(globalThis.setTimeout(fn, ms)));
  const clearTimeoutFn = options?.clearTimeoutFn ?? ((id) => globalThis.clearTimeout(id));
  let timer: ReturnType<typeof setTimeout> | null = null, inFlight = false, pendingAfterInFlight = false, disposed = false;
  const clearTimer = (): void => { if (timer !== null) { clearTimeoutFn(timer); timer = null; } };
  const runRefresh = async (): Promise<void> => {
    if (disposed || inFlight) return;
    inFlight = true;
    try {
      const conversations = await getClient().listConversations();
      if (!disposed) applyRefreshedConversations(setState, conversations);
    } catch { /* Non-fatal fallback refresh; next reconnect or SSE event will retry. */ } finally {
      inFlight = false;
      if (pendingAfterInFlight && !disposed) { pendingAfterInFlight = false; schedule(); }
    }
  };
  const schedule = (): void => {
    if (disposed) return;
    if (inFlight) { pendingAfterInFlight = true; return; }
    if (timer === null) timer = scheduleTimeout(() => { timer = null; void runRefresh(); }, MISSING_CONVERSATION_REFRESH_DEBOUNCE_MS);
  };
  return {
    activate: () => { disposed = false; },
    dispose: () => { disposed = true; pendingAfterInFlight = false; clearTimer(); },
    onEnvelope: (envelope: DaemonStreamEnvelope) => { if (extractMissingConversationId(envelope, getState().conversations)) schedule(); },
  };
}

function attachManagedEventSource(params: {
  es: EventSourceLike; setState: (updater: (prev: DaemonState) => DaemonState) => void;
  watchdog: StreamWatchdog; resetReconnect: () => void; onError: () => void; batcher: SseDeltaBatcher;
  enqueueEnvelope?: (env: DaemonStreamEnvelope) => void;
}): EventSourceLike {
  const { es } = params;
  params.watchdog.markConnect();
  params.setState((prev) => ({ ...prev, connectionStatus: 'connecting' }));
  es.onopen = () => {
    params.watchdog.markActivity(); params.resetReconnect();
    params.setState((prev) => ({ ...prev, connectionStatus: 'connected', lastError: null }));
  };
  es.onerror = params.onError;
  bindStreamListeners(es, params.setState, params.batcher, params.watchdog.markActivity, params.enqueueEnvelope);
  params.watchdog.start();
  return es;
}

function createControllerDeltaBatcher(
  setState: (updater: (prev: DaemonState) => DaemonState) => void,
  onEnvelope: (envelope: DaemonStreamEnvelope) => void,
  storage: ReturnType<typeof createDebouncedSseStorage>,
  options?: SseControllerOptions,
): SseDeltaBatcher {
  const synchronous = Boolean(options?.disableDeltaBatching || (options?.scheduleTimeout && !options?.scheduleAnimationFrame));
  const isForeground = options?.isForeground ?? isWindowForeground;
  return createSseDeltaBatcher((rawBatch) => {
    const batch = coalesceManagedBatchEnvelopes(rawBatch);
    let nextReadMap: Record<string, number> | null = null;
    let seqWrite: { baseUrl: string; seq: number } | null = null;
    const resolvedAsks: ResolvedAskTicketInput[] = [];
    setState((prev) => {
      let next = prev;
      for (const env of batch) { collectResolvedAskFromEnvelope(env, next.permissionsByConv, resolvedAsks); next = applyForegroundReadForEnvelope(applyStreamEnvelope(next, env), env, isForeground); }
      if (next.latestSeq !== prev.latestSeq) seqWrite = { baseUrl: next.daemonBaseUrl, seq: next.latestSeq };
      if (next.lastReadSeqByConv !== prev.lastReadSeqByConv) nextReadMap = next.lastReadSeqByConv;
      return next;
    });
    for (const item of resolvedAsks) recordResolvedAskTicket(item);
    if (seqWrite) storage.scheduleSeq((seqWrite as { baseUrl: string; seq: number }).baseUrl, (seqWrite as { baseUrl: string; seq: number }).seq);
    if (nextReadMap) storage.scheduleLastRead(nextReadMap);
    for (const env of batch) onEnvelope(env);
  }, {
    synchronous, scheduleFrame: options?.scheduleAnimationFrame, cancelFrame: options?.cancelAnimationFrame,
  });
}

function registerControllerHooks(
  connectSse: (afterSeq?: number) => void,
  reconnect: ReturnType<typeof createReconnectCoordinator>,
  bootstrapTimeoutMs?: number,
): void {
  reconnectTriggerByConnectFn.set(connectSse, () => { reconnect.activate(); reconnect.schedule(); });
  markConnectingByConnectFn.set(connectSse, () => { reconnect.markConnecting(); });
  if (bootstrapTimeoutMs !== undefined) bootstrapTimeoutByConnectFn.set(connectSse, bootstrapTimeoutMs);
}

function startManagedStream(
  p: Omit<Parameters<typeof attachManagedEventSource>[0], 'es'> & {
    client: DaemonApiClient; afterSeq: number; fallbackBaseUrl: string;
    makeEventSource: (url: string) => EventSourceLike; onAssigned: (es: EventSourceLike | null) => void;
  },
): () => void {
  p.setState((prev) => (prev.connectionStatus === 'connecting' ? prev : { ...prev, connectionStatus: 'connecting' }));
  return openAuthenticatedEventSource({
    eventsUrl: p.client.buildEventsUrl(p.afterSeq), baseUrl: p.client.baseUrl || p.fallbackBaseUrl, makeEventSource: p.makeEventSource,
    onOpened: (es) => p.onAssigned(attachManagedEventSource({ es, ...p })),
    onTicketError: () => { p.onAssigned(null); p.onError(); },
  });
}

function dispatchSseNotification(
  env: DaemonStreamEnvelope, getClient: () => DaemonApiClient, getState: () => DaemonState,
  setState: (updater: (prev: DaemonState) => DaemonState) => void, connectSse: (afterSeq?: number) => void,
  notifTracker: NotificationSessionTracker,
): void {
  const claimed = notifTracker.claimAndCapture(env);
  if (!claimed) return;
  const snap = getState();
  void dispatchNotificationForStreamEnvelope(env, {
    activeConversationId: snap.activeConversationId, activeThreadId: snap.activeThreadId,
    isSettingsOpen: snap.activeNav === 'settings' || snap.activeNav === 'partners' || snap.activeNav === 'routines',
    onActivateNotification: (notification) => {
      const rt = runtimeByConnectFn.get(connectSse);
      const stableGetState = rt ? rt.getState : getState;
      return activateNotificationTarget(notification, {
        store: { getClient, getState: stableGetState, setState, loadConversationScope: rt?.loadConversationScope },
        onToast: (toast) => { emitNotificationToast(toast); },
        guardKey: stableGetState, expectedSession: claimed.session, getSessionEpoch: claimed.getSessionEpoch,
      });
    },
  });
}

function createSseControllerInfra(
  getClient: () => DaemonApiClient, getState: () => DaemonState,
  setState: (updater: (prev: DaemonState) => DaemonState) => void,
  connectSseRef: () => (afterSeq?: number) => void,
  options?: SseControllerOptions,
) {
  const scheduleTimeout = options?.scheduleTimeout ?? ((fn, ms) => unrefTimer(globalThis.setTimeout(fn, ms)));
  const clearTimeoutFn = options?.clearTimeoutFn ?? ((id) => globalThis.clearTimeout(id));
  const storage = createDebouncedSseStorage({ synchronous: Boolean(options?.disableDeltaBatching), scheduleTimeout, clearTimeoutFn, writeSeq: writeStoredSeq, writeLastRead: writeStoredLastReadSeq });
  const notifTracker = createNotificationSessionTracker(getClient, getState);
  const missingConvRefresher = createMissingConversationRefresher(getClient, getState, setState, options);
  const focusSync = createFocusTurnsSync({ getClient, getState, setState });
  const fgRead = createForegroundReadLifecycle(getState, setState);
  const deltaBatcher = createControllerDeltaBatcher(setState, (env) => {
    missingConvRefresher.onEnvelope(env);
    dispatchSseNotification(env, getClient, getState, setState, connectSseRef(), notifTracker);
    options?.onEnvelope?.(env);
  }, storage, options);
  const managedThrottler = createManagedSseCommitThrottler({
    throttleMs: options?.disableDeltaBatching ? 0 : 250, getState, scheduleTimeout, clearTimeoutFn,
    onCommit: (env) => deltaBatcher.enqueue(env),
  });
  return { storage, notifTracker, missingConvRefresher, focusSync, fgRead, deltaBatcher, managedThrottler };
}

export function createSseController(
  getClient: () => DaemonApiClient, getState: () => DaemonState,
  setState: (updater: (prev: DaemonState) => DaemonState) => void,
  makeEventSource: (url: string) => EventSourceLike, options?: SseControllerOptions,
): { connectSse: (afterSeq?: number) => void; disconnectSse: () => void; reconnectNow: () => Promise<void> } {
  let eventSource: EventSourceLike | null = null, cancelPending: (() => void) | null = null, unbindLifecycle: (() => void) | null = null;
  const infra = createSseControllerInfra(getClient, getState, setState, () => connectSse, options);
  const { storage, notifTracker, missingConvRefresher, focusSync, fgRead, deltaBatcher, managedThrottler } = infra;
  const closeCurrentStream = (): void => { cancelPending?.(); cancelPending = null; managedThrottler.flush(); deltaBatcher.flush(); storage.flush(); watchdog.stop(); eventSource = closeEventSourceSafely(eventSource); };
  const onRecover = async () => {
    const rt = runtimeByConnectFn.get(connectSse);
    if (rt) await runBootstrap(rt, options?.bootstrapTimeoutMs); else connectSse(getState().latestSeq);
  };
  const reconnect = createReconnectCoordinator(getClient, getState, setState, onRecover, {
    ...options, onConnectedRecovery: () => { fgRead.syncNow(); void focusSync.trigger(); }, onBeforeForceProbe: closeCurrentStream,
  });
  const triggerStreamDrop = (): void => {
    if (reconnect.isDisposed()) return;
    closeCurrentStream(); setState((prev) => ({ ...prev, connectionStatus: 'reconnecting' })); reconnect.schedule();
  };
  const watchdog = createStreamWatchdog(getState, reconnect.isDisposed, triggerStreamDrop, Boolean(options?.scheduleTimeout));
  const resolveGuardKey = (): object => runtimeByConnectFn.get(connectSse)?.getState ?? getState;
  const connectSse = (afterSeq?: number): void => {
    notifTracker.onConnect(resolveGuardKey()); fgRead.activate(); focusSync.activate(); reconnect.activate(); reconnect.reset(); reconnect.markConnecting(); missingConvRefresher.activate();
    if (!unbindLifecycle) unbindLifecycle = storage.bindLifecycle();
    closeCurrentStream();
    cancelPending = startManagedStream({
      client: getClient(), afterSeq: afterSeq ?? getState().latestSeq, fallbackBaseUrl: getState().daemonBaseUrl, makeEventSource, setState,
      watchdog, resetReconnect: reconnect.reset, onError: triggerStreamDrop, batcher: deltaBatcher, enqueueEnvelope: (env) => managedThrottler.enqueue(env),
      onAssigned: (es) => { cancelPending = null; eventSource = es; },
    });
  };
  registerControllerHooks(connectSse, reconnect, options?.bootstrapTimeoutMs);
  const reconnectNow = async (): Promise<void> => { fgRead.activate(); focusSync.activate(); missingConvRefresher.activate(); await reconnect.triggerNow(); };
  const disconnectSse = (): void => {
    notifTracker.onDisconnect(resolveGuardKey()); closeCurrentStream(); managedThrottler.dispose(); storage.dispose(); unbindLifecycle?.(); unbindLifecycle = null;
    fgRead.dispose(); reconnect.dispose(); focusSync.dispose(); missingConvRefresher.dispose();
    const rt = runtimeByConnectFn.get(connectSse) ?? runtimeByDisconnectFn.get(disconnectSse);
    if (rt) bumpBootstrapGen(rt);
  };
  return { connectSse, disconnectSse, reconnectNow };
}

import { hydrateModelSources } from './hydrateModelSources.ts';

async function hydrateSettingsNonFatal(rt: StoreRuntime, isStale: () => boolean): Promise<void> {
  const client = rt.getClient();
  const tasks: Array<Promise<void>> = [];
  if (client.getSettings) {
    tasks.push(client.getSettings().then((settings) => {
      if (isStale()) return;
      writeStoredSettings(settings); rt.setState((prev) => ({ ...prev, settings }));
    }).catch(() => undefined));
  }
  if (client.getEnginesStatus) {
    tasks.push(client.getEnginesStatus(false).then((enginesStatus) => {
      if (!isStale()) rt.setState((prev) => ({ ...prev, enginesStatus }));
    }).catch(() => undefined));
  }
  tasks.push(hydrateModelSources(rt, isStale));
  if (tasks.length > 0) await Promise.all(tasks);
}

function resolveBootstrapCursor(baseUrl: string, healthLatestSeq: number, stateLatestSeq = 0): { cursor: number; regressed: boolean } {
  const known = Math.max(readStoredSeq(baseUrl), stateLatestSeq);
  if (healthLatestSeq < known) {
    writeStoredSeq(baseUrl, 0);
    return { cursor: 0, regressed: true };
  }
  return { cursor: known, regressed: false };
}

function pickSelectedConversationId(currentId: string | null, sorted: readonly ConversationRecord[]): string | null {
  return currentId && sorted.some((c) => c.id === currentId) ? currentId : (sorted[0]?.id ?? null);
}

async function executeBootstrapSequence(rt: StoreRuntime, isStale: () => boolean): Promise<void> {
  const client = rt.getClient();
  const health = await client.getHealth();
  if (isStale()) return;
  const { cursor, regressed } = resolveBootstrapCursor(rt.getState().daemonBaseUrl, health.latestSeq, rt.getState().latestSeq);
  const [partners, conversations, pendingPermissions, routines] = await Promise.all([
    client.listPartners(), client.listConversations(), client.listPendingPermissions(), client.listRoutines(),
  ]);
  if (isStale()) return;
  await hydrateSettingsNonFatal(rt, isStale);
  if (isStale()) return;
  const sorted = sortConversationsDescending(conversations);
  const selectedId = pickSelectedConversationId(rt.getState().activeConversationId, sorted);
  rt.setState((prev) => applyPendingPermissionsSnapshot({
    ...prev, health, latestSeq: regressed ? 0 : Math.max(prev.latestSeq, cursor), ...(regressed ? { activeTurnsByScope: {} } : {}),
    partners, conversations: sorted, routines, activeConversationId: selectedId,
    importScan: prev.importScan ? crossMarkImportedCandidates(prev.importScan, sorted) : null,
  }, pendingPermissions));
  if (selectedId) await rt.loadConversationScope(selectedId);
  if (isStale()) return;
  rt.connectSse(regressed ? 0 : Math.max(cursor, rt.getState().latestSeq));
  void rt.refreshImportScan().catch(() => null);
}

export async function runBootstrap(rt: StoreRuntime, bootstrapTimeoutMs?: number): Promise<void> {
  runtimeByConnectFn.set(rt.connectSse, rt);
  runtimeByDisconnectFn.set(rt.disconnectSse, rt);
  const gen = bumpBootstrapGen(rt);
  const isStale = (): boolean => getBootstrapGen(rt) !== gen;
  markConnectingByConnectFn.get(rt.connectSse)?.();
  rt.setState((prev) => ({ ...prev, connectionStatus: 'connecting', lastError: null }));
  const effectiveTimeout = bootstrapTimeoutMs ?? bootstrapTimeoutByConnectFn.get(rt.connectSse) ?? BOOTSTRAP_TIMEOUT_MS;
  try {
    await withTimeoutRace(
      executeBootstrapSequence(rt, isStale),
      effectiveTimeout,
      `Bootstrap timed out after ${effectiveTimeout}ms`,
    );
  } catch (err) {
    if (isStale()) return;
    bumpBootstrapGen(rt);
    rt.setState((prev) => ({ ...prev, connectionStatus: 'offline', lastError: toReconnectErrorMessage(err) }));
    reconnectTriggerByConnectFn.get(rt.connectSse)?.();
  }
}
