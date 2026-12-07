/**
 * Purpose: Unit tests for SSE exponential-backoff auto-reconnect recovery and Cindy-style model/permission helpers.
 * Context: Verifies Issue 3 (model+harness switching & Full Access confirmation) and Issue 4 (daemonSse reconnect).
 * Exports/Usage: Executed via `npm --prefix packages/web-ui test` (node --test).
 * Prerequisites: Node >= 22.18.0, node:test, node:assert/strict.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import type { DaemonApiClient } from '../src/api/daemonClient.ts';
import { createInitialDaemonState, type DaemonState } from '../src/store/daemonState.ts';
import {
  RECONNECT_BACKOFF_MS,
  computeReconnectDelayMs,
  createSseController,
  runBootstrap,
  type EventSourceLike,
  type StoreRuntime,
} from '../src/store/daemonSse.ts';
import { executeNonFatalImportScan } from '../src/store/daemonStorePhase4.ts';
import {
  FALLBACK_CATALOG_MODELS,
  PERMISSION_MODE_META,
  buildModelSelectionPatch,
  resolvePermissionModeSelection,
  resolveSelectorTriggerSummary,
} from '../src/features/model-selector/modelSelectorModel.ts';

class StubEventSource implements EventSourceLike {
  readyState = 0;
  onopen: ((event: unknown) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  readonly url: string;
  closed = false;

  constructor(url: string) {
    this.url = url;
  }

  addEventListener(): void {}

  close(): void {
    this.closed = true;
    this.readyState = 2;
  }

  emitOpen(): void {
    this.readyState = 1;
    this.onopen?.({});
  }

  emitClosedError(): void {
    this.readyState = 2;
    this.onerror?.({});
  }
}

function createMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() { return map.size; },
    clear() { map.clear(); },
    getItem(k) { return map.get(k) ?? null; },
    key(i) { return Array.from(map.keys())[i] ?? null; },
    removeItem(k) { map.delete(k); },
    setItem(k, v) { map.set(k, v); },
  };
}

function createMockTimers() {
  let nextId = 1;
  const scheduled: Array<{ id: number; ms: number; fn: () => void }> = [];
  return {
    scheduled,
    scheduleTimeout: (fn: () => void, ms: number) => {
      const id = nextId++;
      scheduled.push({ id, ms, fn });
      return id as unknown as ReturnType<typeof setTimeout>;
    },
    clearTimeoutFn: (id: ReturnType<typeof setTimeout>) => {
      const idx = scheduled.findIndex((item) => item.id === (id as unknown as number));
      if (idx >= 0) scheduled.splice(idx, 1);
    },
    async flushNext(): Promise<number | null> {
      const next = scheduled.shift();
      if (!next) return null;
      next.fn();
      await new Promise((resolve) => setTimeout(resolve, 0));
      return next.ms;
    },
  };
}

test('computeReconnectDelayMs enforces bounded exponential backoff 1s..15s', () => {
  assert.deepEqual(RECONNECT_BACKOFF_MS, [1000, 2000, 4000, 8000, 15000]);
  assert.equal(computeReconnectDelayMs(-1), 1000);
  assert.equal(computeReconnectDelayMs(0), 1000);
  assert.equal(computeReconnectDelayMs(1), 2000);
  assert.equal(computeReconnectDelayMs(2), 4000);
  assert.equal(computeReconnectDelayMs(3), 8000);
  assert.equal(computeReconnectDelayMs(4), 15000);
  assert.equal(computeReconnectDelayMs(10), 15000);
});

test('createSseController recovers from closed EventSource via /api/health backoff and re-runs bootstrap', async () => {
  const prevStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', { value: createMemoryStorage(), configurable: true });
  const timers = createMockTimers();
  const sources: StubEventSource[] = [];
  let healthCalls = 0;
  let healthShouldFail = false;

  const client = {
    buildEventsUrl: (afterSeq: number) => `http://127.0.0.1:4310/api/events?afterSeq=${afterSeq}`,
    getHealth: async () => {
      healthCalls += 1;
      if (healthShouldFail) throw new Error('daemon restarting');
      return { ok: true, keepDaemonAlive: true, activeSessions: 0, latestSeq: 5, partnerCount: 1 };
    },
    listPartners: async () => [],
    listConversations: async () => [],
    listPendingPermissions: async () => [],
    listRoutines: async () => [],
  } as unknown as DaemonApiClient;

  let state: DaemonState = createInitialDaemonState({ daemonBaseUrl: 'http://127.0.0.1:4310' });
  const setState = (updater: (prev: DaemonState) => DaemonState) => { state = updater(state); };
  const sse = createSseController(() => client, () => state, setState, (u) => {
    const es = new StubEventSource(u);
    sources.push(es);
    return es;
  }, { scheduleTimeout: timers.scheduleTimeout, clearTimeoutFn: timers.clearTimeoutFn });

  const rt: StoreRuntime = {
    getClient: () => client,
    setClient: () => {},
    getState: () => state,
    setState,
    connectSse: sse.connectSse,
    disconnectSse: sse.disconnectSse,
    loadConversationScope: async () => {},
    refreshImportScan: async () => null,
  };

  try {
    await runBootstrap(rt);
    sources[0].emitOpen();
    assert.equal(state.connectionStatus, 'connected');

    healthShouldFail = true;
    sources[0].emitClosedError();
    assert.equal(state.connectionStatus, 'reconnecting');
    assert.equal(timers.scheduled.length, 1);
    assert.equal(timers.scheduled[0].ms, 1000);

    await timers.flushNext();
    assert.equal(state.connectionStatus, 'offline');
    assert.equal(timers.scheduled.length, 1);
    assert.equal(timers.scheduled[0].ms, 2000);

    healthShouldFail = false;
    await timers.flushNext();
    assert.equal(sources.length, 2);
    sources[1].emitOpen();
    assert.equal(state.connectionStatus, 'connected');
    assert.ok(healthCalls >= 3);

    sse.disconnectSse();
    assert.equal(timers.scheduled.length, 0);
  } finally {
    if (prevStorage) Object.defineProperty(globalThis, 'localStorage', prevStorage);
    else Reflect.deleteProperty(globalThis, 'localStorage');
  }
});

test('createSseController triggers immediate reconnect on window online and document visibilitychange', async () => {
  const prevWin = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const prevDoc = Object.getOwnPropertyDescriptor(globalThis, 'document');
  const winListeners = new Map<string, () => void>();
  const docListeners = new Map<string, () => void>();
  const docState = { visibilityState: 'hidden' };

  Object.defineProperty(globalThis, 'window', {
    value: {
      addEventListener: (t: string, fn: () => void) => winListeners.set(t, fn),
      removeEventListener: (t: string) => winListeners.delete(t),
    },
    configurable: true,
  });
  Object.defineProperty(globalThis, 'document', {
    value: {
      get visibilityState() { return docState.visibilityState; },
      addEventListener: (t: string, fn: () => void) => docListeners.set(t, fn),
      removeEventListener: (t: string) => docListeners.delete(t),
    },
    configurable: true,
  });

  const timers = createMockTimers();
  const sources: StubEventSource[] = [];
  let state = createInitialDaemonState({ daemonBaseUrl: 'http://127.0.0.1:4310' });
  const client = {
    buildEventsUrl: (afterSeq: number) => `http://127.0.0.1:4310/api/events?afterSeq=${afterSeq}`,
    getHealth: async () => ({ ok: true, keepDaemonAlive: true, activeSessions: 0, latestSeq: 0, partnerCount: 0 }),
  } as unknown as DaemonApiClient;

  const sse = createSseController(() => client, () => state, (u) => { state = u(state); }, (u) => {
    const es = new StubEventSource(u);
    sources.push(es);
    return es;
  }, { scheduleTimeout: timers.scheduleTimeout, clearTimeoutFn: timers.clearTimeoutFn });

  try {
    sse.connectSse(0);
    sources[0].emitClosedError();
    assert.equal(state.connectionStatus, 'reconnecting');
    assert.equal(timers.scheduled.length, 1);

    winListeners.get('online')?.();
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(sources.length, 2);
    sources[1].emitClosedError();

    docState.visibilityState = 'visible';
    docListeners.get('visibilitychange')?.();
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(sources.length, 3);
    sources[2].emitOpen();
    assert.equal(state.connectionStatus, 'connected');

    sse.disconnectSse();
    assert.equal(winListeners.size, 0);
    assert.equal(docListeners.size, 0);
  } finally {
    if (prevWin) Object.defineProperty(globalThis, 'window', prevWin);
    else Reflect.deleteProperty(globalThis, 'window');
    if (prevDoc) Object.defineProperty(globalThis, 'document', prevDoc);
    else Reflect.deleteProperty(globalThis, 'document');
  }
});

test('buildModelSelectionPatch switches modelId and owning harness seamlessly, and permission selection guards bypass', () => {
  const claudeOpus = FALLBACK_CATALOG_MODELS.find((m) => m.id === 'agy/claude-opus-5-5')!;
  const geminiHydrogen = FALLBACK_CATALOG_MODELS.find((m) => m.id === 'gemini-4-hydrogen')!;

  const toClaude = buildModelSelectionPatch(claudeOpus, 'medium', true);
  assert.deepEqual(toClaude, {
    engine: 'claude-code',
    modelId: 'agy/claude-opus-5-5',
    effortLevel: 'medium',
    ultracode: true,
  });

  const toAgy = buildModelSelectionPatch(geminiHydrogen, 'xhigh', true);
  assert.deepEqual(toAgy, {
    engine: 'agy',
    modelId: 'gemini-4-hydrogen',
    effortLevel: 'medium',
    ultracode: false,
  });

  const summary = resolveSelectorTriggerSummary('agy', 'agy/claude-opus-5-5', FALLBACK_CATALOG_MODELS);
  assert.equal(summary.effectiveEngine, 'claude-code');
  assert.equal(summary.displayName, 'Claude Opus 5.5 (CPA)');

  // Same-named models across channels must preserve owning engine to prevent cross-talk
  const dualChannelModels = [
    { ...geminiHydrogen, id: 'claude-sonnet-4-5', name: 'Claude Sonnet 4.5 (AGY)', engine: 'agy' as const },
    { ...claudeOpus, id: 'claude-sonnet-4-5', name: 'Claude Sonnet 4.5 (CC)', engine: 'claude-code' as const },
  ];
  assert.equal(resolveSelectorTriggerSummary('agy', 'claude-sonnet-4-5', dualChannelModels).effectiveEngine, 'agy');
  assert.equal(resolveSelectorTriggerSummary('claude-code', 'claude-sonnet-4-5', dualChannelModels).effectiveEngine, 'claude-code');

  assert.deepEqual(resolvePermissionModeSelection('default', 'accept-edits'), {
    appliedMode: 'accept-edits',
    needsFullAccessConfirm: false,
  });
  assert.deepEqual(resolvePermissionModeSelection('default', 'bypass'), {
    appliedMode: null,
    needsFullAccessConfirm: true,
  });
  assert.deepEqual(resolvePermissionModeSelection('bypass', 'bypass'), {
    appliedMode: 'bypass',
    needsFullAccessConfirm: false,
  });

  assert.equal(PERMISSION_MODE_META.default.label, '默认权限');
  assert.equal(PERMISSION_MODE_META.default.hint, '操作按需由你审批。');
  assert.equal(PERMISSION_MODE_META['accept-edits'].label, '允许编辑');
  assert.equal(PERMISSION_MODE_META['accept-edits'].hint, '文件编辑直接允许，其他操作按需由你审批。');
  assert.equal(PERMISSION_MODE_META.auto.label, '自动审批');
  assert.equal(PERMISSION_MODE_META.auto.hint, '操作由 AI 模型审批，可能需要额外等待；必要时由你确认。');
  assert.equal(PERMISSION_MODE_META.bypass.label, '完全访问');
  assert.equal(PERMISSION_MODE_META.bypass.hint, '常规操作直接允许，可访问工作区外文件和联网执行命令。');
});

test('runBootstrap aborts before connectSse and refreshImportScan when superseded by disconnectSse or newer runBootstrap', async () => {
  const prevStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', { value: createMemoryStorage(), configurable: true });
  let resolveHealth1!: (v: { ok: boolean; keepDaemonAlive: boolean; activeSessions: number; latestSeq: number; partnerCount: number }) => void;
  let resolveHealth2!: (v: { ok: boolean; keepDaemonAlive: boolean; activeSessions: number; latestSeq: number; partnerCount: number }) => void;
  let healthCalls = 0;
  let connectSseCalls = 0;
  let refreshScanCalls = 0;

  const client = {
    buildEventsUrl: (afterSeq: number) => `http://127.0.0.1:4310/api/events?afterSeq=${afterSeq}`,
    getHealth: () => {
      healthCalls += 1;
      return new Promise((resolve) => {
        if (healthCalls === 1) resolveHealth1 = resolve;
        else resolveHealth2 = resolve;
      });
    },
    listPartners: async () => [],
    listConversations: async () => [],
    listPendingPermissions: async () => [],
    listRoutines: async () => [],
  } as unknown as DaemonApiClient;

  let state = createInitialDaemonState({ daemonBaseUrl: 'http://127.0.0.1:4310' });
  const setState = (updater: (prev: DaemonState) => DaemonState) => { state = updater(state); };
  const sse = createSseController(() => client, () => state, setState, (u) => new StubEventSource(u));
  const rt: StoreRuntime = {
    getClient: () => client,
    setClient: () => {},
    getState: () => state,
    setState,
    connectSse: (seq) => { connectSseCalls += 1; sse.connectSse(seq); },
    disconnectSse: sse.disconnectSse,
    loadConversationScope: async () => {},
    refreshImportScan: async () => { refreshScanCalls += 1; return null; },
  };

  try {
    const first = runBootstrap(rt);
    rt.disconnectSse();
    resolveHealth1({ ok: true, keepDaemonAlive: true, activeSessions: 0, latestSeq: 1, partnerCount: 0 });
    await first;
    assert.equal(connectSseCalls, 0);
    assert.equal(refreshScanCalls, 0);

    healthCalls = 0;
    const stale = runBootstrap(rt);
    const newer = runBootstrap(rt);
    resolveHealth1({ ok: true, keepDaemonAlive: true, activeSessions: 0, latestSeq: 2, partnerCount: 0 });
    await stale;
    assert.equal(connectSseCalls, 0);
    assert.equal(refreshScanCalls, 0);

    resolveHealth2({ ok: true, keepDaemonAlive: true, activeSessions: 0, latestSeq: 3, partnerCount: 0 });
    await newer;
    assert.equal(connectSseCalls, 1);
    assert.equal(refreshScanCalls, 1);
    rt.disconnectSse();
  } finally {
    if (prevStorage) Object.defineProperty(globalThis, 'localStorage', prevStorage);
    else Reflect.deleteProperty(globalThis, 'localStorage');
  }
});

test('executeNonFatalImportScan coalesces concurrent in-flight scanImports calls per StoreRuntime', async () => {
  let scanCalls = 0;
  let resolveScan!: (v: []) => void;
  const client = {
    scanImports: () => {
      scanCalls += 1;
      return new Promise<[]>((resolve) => { resolveScan = resolve; });
    },
  } as unknown as DaemonApiClient;

  let state = createInitialDaemonState({ daemonBaseUrl: 'http://127.0.0.1:4310' });
  const rt: StoreRuntime = {
    getClient: () => client,
    setClient: () => {},
    getState: () => state,
    setState: (updater) => { state = updater(state); },
    connectSse: () => {},
    disconnectSse: () => {},
    loadConversationScope: async () => {},
    refreshImportScan: () => executeNonFatalImportScan(rt),
  };

  const p1 = executeNonFatalImportScan(rt);
  const p2 = executeNonFatalImportScan(rt);
  assert.equal(p1, p2);
  assert.equal(scanCalls, 1);

  resolveScan([]);
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.deepEqual(r1, r2);
  assert.equal(state.importScanning, false);

  const p3 = executeNonFatalImportScan(rt);
  assert.equal(scanCalls, 2);
  resolveScan([]);
  await p3;
});

