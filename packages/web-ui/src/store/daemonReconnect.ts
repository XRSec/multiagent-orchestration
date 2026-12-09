/**
 * Purpose: Bulletproof auto-reconnect coordinator and timeout race primitives for Daemon SSE recovery.
 * Context: Prevents probing deadlocks on half-open sockets, rescues wedged connecting states, and retries indefinitely.
 * Exports/Usage: Export RECONNECT_BACKOFF_MS, timeout constants, computeReconnectDelayMs, withTimeoutRace, and createReconnectCoordinator.
 * Prerequisites: ../api/daemonClient.ts, ./daemonState.ts, ./activeTurnsReconcile.ts.
 */
import type { DaemonApiClient } from '../api/daemonClient.ts';
import { DEFAULT_HEALTH_TIMEOUT_MS } from '../api/fetchWithTimeout.ts';
import { attachRecoveryListeners } from './activeTurnsReconcile.ts';
import type { DaemonState } from './daemonState.ts';

export const RECONNECT_BACKOFF_MS = [1000, 2000, 4000, 8000, 15000] as const;
export const PROBE_TIMEOUT_MS = 5_000;
export const BOOTSTRAP_TIMEOUT_MS = 12_000;
export const STUCK_CONNECTING_MS = 6_000;

export interface ReconnectCoordinatorOptions {
  scheduleTimeout?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimeoutFn?: (id: ReturnType<typeof setTimeout>) => void;
  probeTimeoutMs?: number;
  healthTimeoutMs?: number;
  stuckConnectingMs?: number;
  now?: () => number;
  onConnectedRecovery?: () => void;
  onBeforeForceProbe?: () => void;
}

export interface ReconnectCoordinator {
  isDisposed(): boolean;
  activate(): void;
  reset(): void;
  markConnecting(): void;
  schedule(): void;
  triggerNow(): Promise<void>;
  dispose(): void;
}

export function computeReconnectDelayMs(attempt: number): number {
  const idx = Math.min(Math.max(0, Math.floor(attempt)), RECONNECT_BACKOFF_MS.length - 1);
  return RECONNECT_BACKOFF_MS[idx];
}

export function toReconnectErrorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export async function withTimeoutRace<T>(
  promise: Promise<T>,
  timeoutMs: number,
  timeoutMessage: string,
): Promise<T> {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return promise;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timer = globalThis.setTimeout(() => {
      timer = null;
      reject(new Error(timeoutMessage));
    }, timeoutMs);
  });
  try {
    return await Promise.race([promise, timeoutPromise]);
  } finally {
    if (timer !== null) globalThis.clearTimeout(timer);
  }
}

interface CoordinatorMutableState {
  timer: ReturnType<typeof setTimeout> | null;
  detachListeners: (() => void) | null;
  attempt: number;
  probing: boolean;
  probeGen: number;
  connectingSinceAt: number;
  disposed: boolean;
}

interface CoordinatorDeps {
  getClient: () => DaemonApiClient;
  getState: () => DaemonState;
  setState: (updater: (prev: DaemonState) => DaemonState) => void;
  onRecover: () => Promise<void>;
  scheduleTimeout: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimeoutFn: (id: ReturnType<typeof setTimeout>) => void;
  probeTimeoutMs: number;
  healthTimeoutMs: number;
  stuckConnectingMs: number;
  nowFn: () => number;
  onConnectedRecovery?: () => void;
  onBeforeForceProbe?: () => void;
}

function clearCoordinatorTimer(st: CoordinatorMutableState, deps: CoordinatorDeps): void {
  if (st.timer !== null) {
    deps.clearTimeoutFn(st.timer);
    st.timer = null;
  }
}

function shouldRescueOnSignal(
  status: DaemonState['connectionStatus'],
  connectingSinceAt: number,
  nowMs: number,
  stuckConnectingMs: number,
): boolean {
  if (status === 'reconnecting' || status === 'offline') return true;
  if (status !== 'connecting') return false;
  return connectingSinceAt === 0 || nowMs - connectingSinceAt >= stuckConnectingMs;
}

async function runHealthProbeCycle(
  st: CoordinatorMutableState,
  deps: CoordinatorDeps,
  myGen: number,
  onFailure: () => void,
): Promise<void> {
  const isAborted = (): boolean => st.disposed || st.probeGen !== myGen;
  deps.setState((prev) => (prev.connectionStatus === 'connected' ? prev : { ...prev, connectionStatus: 'reconnecting' }));
  try {
    await withTimeoutRace(
      deps.getClient().getHealth({ timeoutMs: deps.healthTimeoutMs }),
      deps.probeTimeoutMs,
      `Health probe timed out after ${deps.probeTimeoutMs}ms`,
    );
    if (isAborted()) return;
    st.attempt = 0;
    await deps.onRecover();
    if (isAborted()) return;
    const statusAfter = deps.getState().connectionStatus;
    if (statusAfter === 'offline' || statusAfter === 'reconnecting') onFailure();
  } catch (err) {
    if (isAborted()) return;
    deps.setState((prev) => ({ ...prev, connectionStatus: 'offline', lastError: toReconnectErrorMessage(err) }));
    onFailure();
  }
}

function createCoordinatorActions(st: CoordinatorMutableState, deps: CoordinatorDeps) {
  const schedule = (): void => {
    if (st.disposed || st.timer !== null) return;
    st.timer = deps.scheduleTimeout(() => {
      st.timer = null;
      void probeAndRecover(false);
    }, computeReconnectDelayMs(st.attempt));
  };
  const probeAndRecover = async (force: boolean): Promise<void> => {
    if (st.disposed || (st.probing && !force)) return;
    const myGen = ++st.probeGen;
    st.probing = true;
    try {
      await runHealthProbeCycle(st, deps, myGen, () => {
        st.attempt += 1;
        schedule();
      });
    } finally {
      if (st.probeGen === myGen) st.probing = false;
    }
  };
  const onRecoverySignal = (): void => {
    if (st.disposed) return;
    const status = deps.getState().connectionStatus;
    if (status === 'connected') { deps.onConnectedRecovery?.(); return; }
    if (!shouldRescueOnSignal(status, st.connectingSinceAt, deps.nowFn(), deps.stuckConnectingMs)) return;
    void triggerNow();
  };
  const ensureListeners = (): void => {
    if (!st.detachListeners) st.detachListeners = attachRecoveryListeners(onRecoverySignal);
  };
  const triggerNow = async (): Promise<void> => {
    st.disposed = false;
    ensureListeners();
    clearCoordinatorTimer(st, deps);
    st.attempt = 0;
    deps.onBeforeForceProbe?.();
    await probeAndRecover(true);
  };
  return { schedule, triggerNow, ensureListeners };
}

export function createReconnectCoordinator(
  getClient: () => DaemonApiClient,
  getState: () => DaemonState,
  setState: (updater: (prev: DaemonState) => DaemonState) => void,
  onRecover: () => Promise<void>,
  options?: ReconnectCoordinatorOptions,
): ReconnectCoordinator {
  const probeTimeoutMs = options?.probeTimeoutMs ?? PROBE_TIMEOUT_MS;
  const deps: CoordinatorDeps = {
    getClient,
    getState,
    setState,
    onRecover,
    scheduleTimeout: options?.scheduleTimeout ?? ((fn, ms) => globalThis.setTimeout(fn, ms)),
    clearTimeoutFn: options?.clearTimeoutFn ?? ((id) => globalThis.clearTimeout(id)),
    probeTimeoutMs,
    healthTimeoutMs: options?.healthTimeoutMs ?? Math.min(DEFAULT_HEALTH_TIMEOUT_MS, probeTimeoutMs),
    stuckConnectingMs: options?.stuckConnectingMs ?? STUCK_CONNECTING_MS,
    nowFn: options?.now ?? (() => Date.now()),
    onConnectedRecovery: options?.onConnectedRecovery,
    onBeforeForceProbe: options?.onBeforeForceProbe,
  };
  const st: CoordinatorMutableState = {
    timer: null, detachListeners: null, attempt: 0, probing: false, probeGen: 0, connectingSinceAt: 0, disposed: false,
  };
  const actions = createCoordinatorActions(st, deps);

  return {
    isDisposed: () => st.disposed,
    activate: () => { st.disposed = false; actions.ensureListeners(); },
    reset: () => { st.attempt = 0; st.connectingSinceAt = 0; clearCoordinatorTimer(st, deps); },
    markConnecting: () => { st.connectingSinceAt = deps.nowFn(); },
    schedule: actions.schedule,
    triggerNow: actions.triggerNow,
    dispose: () => {
      st.disposed = true;
      st.probeGen += 1;
      st.probing = false;
      st.connectingSinceAt = 0;
      clearCoordinatorTimer(st, deps);
      st.detachListeners?.();
      st.detachListeners = null;
    },
  };
}
