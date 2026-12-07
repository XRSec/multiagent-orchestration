/**
 * Purpose: SSE EventSource connector, bounded exponential-backoff auto-reconnect, and daemon bootstrap lifecycle helpers.
 * Context: Registers named SSE listeners, probes /api/health on disconnect/online/visibility recovery, and re-runs bootstrap.
 * Exports/Usage: Export RECONNECT_BACKOFF_MS, computeReconnectDelayMs, EventSourceLike, StoreRuntime, createSseController, and runBootstrap.
 * Prerequisites: ../api/daemonClient.ts, ../api/importNormalizers.ts, ./daemonState.ts, ./storage.ts.
 */
import type { DaemonApiClient } from '../api/daemonClient.ts';
import { crossMarkImportedCandidates } from '../api/importNormalizers.ts';
import type {
  ActivePartnerTurn,
  ConversationRecord,
  DaemonStreamEnvelope,
  DaemonStreamPayload,
  ImportScanResult,
  ManagedHarnessRunRecord,
  PendingPermissionsEventPayload,
} from '../types/index.ts';
import {
  applyActiveTurnsSnapshot,
  applyPendingPermissionsSnapshot,
  applyStreamEnvelope,
  sortConversationsDescending,
  type DaemonState,
} from './daemonState.ts';
import { applyManagedHarnessesSnapshot } from './managedHarnessState.ts';
import { readStoredSeq, writeStoredSeq, writeStoredSettings } from './storage.ts';

export const RECONNECT_BACKOFF_MS = [1000, 2000, 4000, 8000, 15000] as const;

const STREAM_EVENT_NAMES = [
  'turn_event',
  'message_created',
  'partner_skipped',
  'permission_ticket',
  'handoff_updated',
  'routine_triggered',
  'managed_harness_updated',
  'conversation_upserted',
  'conversation_deleted',
  'queue_updated',
  'messages_rewound',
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
  loadConversationScope(conversationId: string): Promise<void>;
  refreshImportScan(): Promise<ImportScanResult | null>;
}

export interface SseControllerOptions {
  scheduleTimeout?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimeoutFn?: (id: ReturnType<typeof setTimeout>) => void;
  onEnvelope?: (envelope: DaemonStreamEnvelope) => void;
}

const runtimeByConnectFn = new WeakMap<object, StoreRuntime>();
const runtimeByDisconnectFn = new WeakMap<object, StoreRuntime>();
const reconnectTriggerByConnectFn = new WeakMap<object, () => void>();
const bootstrapGenByRt = new WeakMap<StoreRuntime, number>();

function getBootstrapGen(rt: StoreRuntime): number {
  return bootstrapGenByRt.get(rt) ?? 0;
}

function bumpBootstrapGen(rt: StoreRuntime): number {
  const next = getBootstrapGen(rt) + 1;
  bootstrapGenByRt.set(rt, next);
  return next;
}

export function computeReconnectDelayMs(attempt: number): number {
  const idx = Math.min(Math.max(0, Math.floor(attempt)), RECONNECT_BACKOFF_MS.length - 1);
  return RECONNECT_BACKOFF_MS[idx];
}

function toErrorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function parseJsonData<T>(raw: string): T | null {
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

export function defaultEventSourceFactory(url: string): EventSourceLike {
  const source = new EventSource(url);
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

function attachRecoveryListeners(onRecoverableSignal: () => void): () => void {
  const hasWindow = typeof window !== 'undefined' && typeof window.addEventListener === 'function';
  const hasDoc = typeof document !== 'undefined' && typeof document.addEventListener === 'function';
  const handleOnline = () => onRecoverableSignal();
  const handleVisibility = () => {
    if (typeof document !== 'undefined' && document.visibilityState === 'visible') onRecoverableSignal();
  };
  const handleFocus = () => onRecoverableSignal();
  if (hasWindow) {
    window.addEventListener('online', handleOnline);
    window.addEventListener('focus', handleFocus);
  }
  if (hasDoc) document.addEventListener('visibilitychange', handleVisibility);
  return () => {
    if (hasWindow) {
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('focus', handleFocus);
    }
    if (hasDoc) document.removeEventListener('visibilitychange', handleVisibility);
  };
}

function bindStreamListeners(
  es: EventSourceLike,
  setState: (updater: (prev: DaemonState) => DaemonState) => void,
  onActivity?: () => void,
  onEnvelope?: (envelope: DaemonStreamEnvelope) => void,
): void {
  es.addEventListener('heartbeat', () => { onActivity?.(); });
  es.addEventListener('pending_permissions', (event) => {
    onActivity?.();
    const payload = parseJsonData<PendingPermissionsEventPayload>(event.data);
    if (payload && Array.isArray(payload.tickets)) setState((prev) => applyPendingPermissionsSnapshot(prev, payload.tickets));
  });
  es.addEventListener('active_turns', (event) => {
    onActivity?.();
    const turns = parseJsonData<{ turns?: ActivePartnerTurn[] }>(event.data)?.turns;
    if (Array.isArray(turns)) setState((prev) => applyActiveTurnsSnapshot(prev, turns));
  });
  es.addEventListener('managed_harnesses', (event) => {
    onActivity?.();
    const runs = parseJsonData<{ runs?: ManagedHarnessRunRecord[] }>(event.data)?.runs;
    if (Array.isArray(runs)) setState((prev) => applyManagedHarnessesSnapshot(prev, runs));
  });
  for (const eventName of STREAM_EVENT_NAMES) {
    es.addEventListener(eventName, (event) => {
      onActivity?.();
      const envelope = parseJsonData<DaemonStreamEnvelope>(event.data);
      if (!envelope) return;
      setState((prev) => { const next = applyStreamEnvelope(prev, envelope); writeStoredSeq(next.daemonBaseUrl, next.latestSeq); return next; });
      onEnvelope?.(envelope);
    });
  }
}

async function probeHealthAndRecover(
  getClient: () => DaemonApiClient,
  setState: (updater: (prev: DaemonState) => DaemonState) => void,
  onRecover: () => Promise<void>,
  isDisposed: () => boolean,
  onSuccess: () => void,
  onFailure: () => void,
): Promise<void> {
  setState((prev) => (prev.connectionStatus === 'connected' ? prev : { ...prev, connectionStatus: 'reconnecting' }));
  try {
    await getClient().getHealth();
    if (isDisposed()) return;
    onSuccess();
    await onRecover();
  } catch (err) {
    if (isDisposed()) return;
    setState((prev) => ({ ...prev, connectionStatus: 'offline', lastError: toErrorMessage(err) }));
    onFailure();
  }
}

function createReconnectCoordinator(
  getClient: () => DaemonApiClient,
  getState: () => DaemonState,
  setState: (updater: (prev: DaemonState) => DaemonState) => void,
  onRecover: () => Promise<void>,
  options?: SseControllerOptions,
) {
  const scheduleTimeout = options?.scheduleTimeout ?? ((fn, ms) => globalThis.setTimeout(fn, ms));
  const clearTimeoutFn = options?.clearTimeoutFn ?? ((id) => globalThis.clearTimeout(id));
  let timer: ReturnType<typeof setTimeout> | null = null;
  let detachListeners: (() => void) | null = null;
  let attempt = 0;
  let probing = false;
  let disposed = false;

  const clearTimer = (): void => {
    if (timer !== null) { clearTimeoutFn(timer); timer = null; }
  };
  const schedule = (): void => {
    if (disposed || timer !== null) return;
    timer = scheduleTimeout(() => { timer = null; void probeAndRecover(); }, computeReconnectDelayMs(attempt));
  };
  const probeAndRecover = async (): Promise<void> => {
    if (disposed || probing) return;
    probing = true;
    try {
      await probeHealthAndRecover(getClient, setState, onRecover, () => disposed, () => { attempt = 0; }, () => { attempt += 1; schedule(); });
    } finally {
      probing = false;
    }
  };
  const triggerNow = (): void => {
    const st = getState().connectionStatus;
    if (disposed || (st !== 'reconnecting' && st !== 'offline')) return;
    clearTimer();
    attempt = 0;
    void probeAndRecover();
  };

  return {
    isDisposed: () => disposed,
    activate: () => { disposed = false; if (!detachListeners) detachListeners = attachRecoveryListeners(triggerNow); },
    reset: () => { attempt = 0; clearTimer(); },
    schedule,
    dispose: () => { disposed = true; clearTimer(); detachListeners?.(); detachListeners = null; },
  };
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
    timer = globalThis.setInterval(() => {
      if (isDisposed()) return;
      const now = Date.now();
      const st = getState().connectionStatus;
      if (st === 'connecting' && connectStartedAt > 0 && now - connectStartedAt > CONNECT_TIMEOUT_MS) onDrop();
      else if (st === 'connected' && lastActivityAt > 0 && now - lastActivityAt > STALE_STREAM_MS) onDrop();
    }, 5_000);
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
  getClient: () => DaemonApiClient,
  getState: () => DaemonState,
  setState: (updater: (prev: DaemonState) => DaemonState) => void,
  options?: SseControllerOptions,
) {
  const scheduleTimeout = options?.scheduleTimeout ?? ((fn, ms) => globalThis.setTimeout(fn, ms));
  const clearTimeoutFn = options?.clearTimeoutFn ?? ((id) => globalThis.clearTimeout(id));
  let timer: ReturnType<typeof setTimeout> | null = null;
  let inFlight = false;
  let pendingAfterInFlight = false;
  let disposed = false;

  const clearTimer = (): void => {
    if (timer !== null) { clearTimeoutFn(timer); timer = null; }
  };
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
    if (timer !== null) return;
    timer = scheduleTimeout(() => { timer = null; void runRefresh(); }, MISSING_CONVERSATION_REFRESH_DEBOUNCE_MS);
  };
  return {
    activate: () => { disposed = false; },
    dispose: () => { disposed = true; pendingAfterInFlight = false; clearTimer(); },
    onEnvelope: (envelope: DaemonStreamEnvelope) => {
      if (extractMissingConversationId(envelope, getState().conversations)) schedule();
    },
  };
}

function openManagedEventSource(params: {
  url: string;
  makeEventSource: (url: string) => EventSourceLike;
  setState: (updater: (prev: DaemonState) => DaemonState) => void;
  watchdog: StreamWatchdog;
  resetReconnect: () => void;
  onError: () => void;
  onEnvelope: (envelope: DaemonStreamEnvelope) => void;
}): EventSourceLike {
  const es = params.makeEventSource(params.url);
  params.watchdog.markConnect();
  params.setState((prev) => ({ ...prev, connectionStatus: 'connecting' }));
  es.onopen = () => {
    params.watchdog.markActivity();
    params.resetReconnect();
    params.setState((prev) => ({ ...prev, connectionStatus: 'connected', lastError: null }));
  };
  es.onerror = params.onError;
  bindStreamListeners(es, params.setState, params.watchdog.markActivity, params.onEnvelope);
  params.watchdog.start();
  return es;
}

export function createSseController(
  getClient: () => DaemonApiClient,
  getState: () => DaemonState,
  setState: (updater: (prev: DaemonState) => DaemonState) => void,
  makeEventSource: (url: string) => EventSourceLike,
  options?: SseControllerOptions,
): { connectSse: (afterSeq?: number) => void; disconnectSse: () => void } {
  let eventSource: EventSourceLike | null = null;
  const missingConvRefresher = createMissingConversationRefresher(getClient, getState, setState, options);
  const onRecover = async () => {
    const rt = runtimeByConnectFn.get(connectSse);
    if (rt) await runBootstrap(rt);
    else connectSse(getState().latestSeq);
  };
  const reconnect = createReconnectCoordinator(getClient, getState, setState, onRecover, options);
  const triggerStreamDrop = (): void => {
    if (reconnect.isDisposed()) return;
    watchdog.stop();
    eventSource = closeEventSourceSafely(eventSource);
    setState((prev) => ({ ...prev, connectionStatus: 'reconnecting' }));
    reconnect.schedule();
  };
  const watchdog = createStreamWatchdog(getState, reconnect.isDisposed, triggerStreamDrop, Boolean(options?.scheduleTimeout));
  const connectSse = (afterSeq?: number): void => {
    reconnect.activate();
    reconnect.reset();
    missingConvRefresher.activate();
    watchdog.stop();
    eventSource = closeEventSourceSafely(eventSource);
    const url = getClient().buildEventsUrl(afterSeq ?? getState().latestSeq);
    eventSource = openManagedEventSource({
      url, makeEventSource, setState, watchdog, resetReconnect: reconnect.reset,
      onError: triggerStreamDrop,
      onEnvelope: (env) => { missingConvRefresher.onEnvelope(env); options?.onEnvelope?.(env); },
    });
  };
  reconnectTriggerByConnectFn.set(connectSse, () => { reconnect.activate(); reconnect.schedule(); });
  const disconnectSse = (): void => {
    watchdog.stop();
    reconnect.dispose();
    missingConvRefresher.dispose();
    eventSource = closeEventSourceSafely(eventSource);
    const rt = runtimeByConnectFn.get(connectSse) ?? runtimeByDisconnectFn.get(disconnectSse);
    if (rt) bumpBootstrapGen(rt);
  };
  return { connectSse, disconnectSse };
}

async function hydrateSettingsNonFatal(rt: StoreRuntime, isStale: () => boolean): Promise<void> {
  const client = rt.getClient();
  const tasks: Array<Promise<void>> = [];
  if (client.getSettings) {
    tasks.push(
      client.getSettings().then((settings) => {
        if (isStale()) return;
        writeStoredSettings(settings);
        rt.setState((prev) => ({ ...prev, settings }));
      }).catch(() => undefined),
    );
  }
  if (client.getEnginesStatus) {
    tasks.push(
      client.getEnginesStatus(false).then((enginesStatus) => {
        if (isStale()) return;
        rt.setState((prev) => ({ ...prev, enginesStatus }));
      }).catch(() => undefined),
    );
  }
  if (client.getModelsCatalog) {
    tasks.push(
      client.getModelsCatalog(false).then((modelsCatalog) => {
        if (isStale()) return;
        rt.setState((prev) => ({ ...prev, modelsCatalog }));
      }).catch(() => undefined),
    );
  }
  if (tasks.length > 0) await Promise.all(tasks);
}

export async function runBootstrap(rt: StoreRuntime): Promise<void> {
  runtimeByConnectFn.set(rt.connectSse, rt);
  runtimeByDisconnectFn.set(rt.disconnectSse, rt);
  const gen = bumpBootstrapGen(rt);
  const isStale = (): boolean => getBootstrapGen(rt) !== gen;
  rt.setState((prev) => ({ ...prev, connectionStatus: 'connecting', lastError: null }));
  try {
    const client = rt.getClient();
    const health = await client.getHealth();
    if (isStale()) return;
    let cursor = readStoredSeq(rt.getState().daemonBaseUrl);
    if (health.latestSeq < cursor) {
      cursor = 0;
      writeStoredSeq(rt.getState().daemonBaseUrl, 0);
    }
    const [partners, conversations, pendingPermissions, routines] = await Promise.all([
      client.listPartners(), client.listConversations(), client.listPendingPermissions(), client.listRoutines(),
    ]);
    if (isStale()) return;
    await hydrateSettingsNonFatal(rt, isStale);
    if (isStale()) return;
    const sorted = sortConversationsDescending(conversations);
    const currentId = rt.getState().activeConversationId;
    const selectedId = currentId && sorted.some((c) => c.id === currentId) ? currentId : (sorted[0]?.id ?? null);
    rt.setState((prev) => applyPendingPermissionsSnapshot({
      ...prev, health, latestSeq: cursor, partners, conversations: sorted, routines, activeConversationId: selectedId,
      importScan: prev.importScan ? crossMarkImportedCandidates(prev.importScan, sorted) : null,
    }, pendingPermissions));
    if (selectedId) await rt.loadConversationScope(selectedId);
    if (isStale()) return;
    rt.connectSse(cursor);
    void rt.refreshImportScan().catch(() => null);
  } catch (err) {
    if (isStale()) return;
    rt.setState((prev) => ({ ...prev, connectionStatus: 'offline', lastError: toErrorMessage(err) }));
    reconnectTriggerByConnectFn.get(rt.connectSse)?.();
  }
}
