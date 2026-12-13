/**
 * Purpose: Unit & regression tests for Track T118 (zero-alloc shallowEqual, no-op setState guard, static store actions, and lazy AudioContext).
 * Context: Verifies Orca #65441/#65483 store optimizations and Cindy #15181 AudioContext lazy lifecycle + idle auto-suspend.
 * Exports/Usage: Executed via `node --test packages/web-ui/tests/t118-store-shallow-and-lazy-audio.test.ts`.
 * Prerequisites: Node >= 22.18.0, react, react-dom/server, ../src/store/{shallowEqual,daemonStore}.ts, ../src/features/workspace-hub/workspaceHubStore.ts, ../src/utils/notificationSound.ts.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  createShallowSliceSelector,
  isShallowPatchNoOp,
  shallowEqual,
  useShallowSelector,
} from '../src/store/shallowEqual.ts';
import {
  createDaemonStore,
  daemonStoreActions,
  getStaticDaemonStoreActions,
  useDaemonStoreShallow,
} from '../src/store/daemonStore.ts';
import {
  getWorkspaceHubState,
  resetWorkspaceHubState,
  subscribeWorkspaceHubStore,
  useWorkspaceHubStoreShallow,
  workspaceHubActions,
} from '../src/features/workspace-hub/workspaceHubStore.ts';
import {
  NOTIFICATION_AUDIO_IDLE_SUSPEND_MS,
  disposeNotificationAudioContext,
  playInAppNotificationSound,
  playWebAudioNotificationTone,
  type NotificationAudioContextLike,
  type NotificationSoundWindowLike,
} from '../src/utils/notificationSound.ts';
import type { DaemonApiClient } from '../src/api/daemonClient.ts';
import type { ComposerDraftPersistence } from '../src/utils/composerDraftPersistence.ts';

function createStubDaemonClient(baseUrl = 'http://127.0.0.1:4321'): DaemonApiClient {
  return {
    baseUrl,
    createThread: async (input: { conversationId: string; threadRootId: string; title: string }) => ({
      id: 'thread-created-1',
      conversationId: input.conversationId,
      threadRootId: input.threadRootId,
      title: input.title,
      createdAt: '2026-12-12T00:00:00.000Z',
      updatedAt: '2026-12-12T00:00:00.000Z',
    }),
    listMessages: async () => [],
    listMessagesPage: async () => ({ messages: [], hasMore: false, oldestRowId: null, newestRowId: null }),
  } as unknown as DaemonApiClient;
}

function createFakeDraftPersistence(): ComposerDraftPersistence {
  return {
    readAll: () => ({}),
    getDraft: () => '',
    scheduleDraft: () => undefined,
    clearDraftNow: () => undefined,
    flush: () => undefined,
    dispose: () => undefined,
  };
}

test('shallowEqual handles primitives, NaN, -0/+0, arrays, plain objects, and zero Object.keys allocations', () => {
  assert.equal(shallowEqual(1, 1), true);
  assert.equal(shallowEqual(Number.NaN, Number.NaN), true);
  assert.equal(shallowEqual(+0, -0), false);
  assert.equal(shallowEqual('abc', 'abc'), true);
  assert.equal(shallowEqual(null, undefined), false);
  assert.equal(shallowEqual(null, {}), false);

  const shared = { nested: true };
  assert.equal(shallowEqual([1, 'x', shared], [1, 'x', shared]), true);
  assert.equal(shallowEqual([1, 2], [1, 3]), false);
  assert.equal(shallowEqual([1, 2], [1]), false);
  assert.equal(shallowEqual([1, 2], { 0: 1, 1: 2, length: 2 } as unknown), false);

  assert.equal(shallowEqual({ a: 1, b: shared }, { a: 1, b: shared }), true);
  assert.equal(shallowEqual({ a: 1 }, { a: 1, b: undefined }), false);
  assert.equal(shallowEqual({ a: 1, b: 2 }, { a: 1 }), false);
  assert.equal(shallowEqual({ a: {} }, { a: {} }), false);
  assert.equal(shallowEqual(new Date(1000), new Date(1000)), true);
  assert.equal(shallowEqual(new Date(1000), new Date(2000)), false);

  // Zero-allocation check: shallowEqual must not allocate key arrays via Object.keys
  const originalObjectKeys = Object.keys;
  let objectKeysCalls = 0;
  Object.keys = ((obj: object) => {
    objectKeysCalls += 1;
    return originalObjectKeys(obj);
  }) as typeof Object.keys;
  try {
    assert.equal(shallowEqual({ x: 1, y: 2, z: shared }, { x: 1, y: 2, z: shared }), true);
    assert.equal(shallowEqual([10, 20, 30], [10, 20, 30]), true);
    assert.equal(objectKeysCalls, 0);
  } finally {
    Object.keys = originalObjectKeys;
  }
});

test('isShallowPatchNoOp and createShallowSliceSelector / useShallowSelector preserve stable references', () => {
  const prev = { a: 1, b: 'ok', c: { id: 1 } };
  assert.equal(isShallowPatchNoOp(prev, prev), true);
  assert.equal(isShallowPatchNoOp(prev, {}), true);
  assert.equal(isShallowPatchNoOp(prev, { a: 1, c: prev.c }), true);
  assert.equal(isShallowPatchNoOp(prev, { a: 2 }), false);
  assert.equal(isShallowPatchNoOp(prev, { c: { id: 1 } }), false);
  assert.equal(isShallowPatchNoOp(prev as Record<string, unknown>, { extra: undefined }), false);

  let state = { count: 1, label: 'alpha', unrelated: 0 };
  const selectSlice = createShallowSliceSelector((s: typeof state) => ({ count: s.count, label: s.label }));
  const firstSlice = selectSlice(state);
  state = { ...state, unrelated: 42 };
  const secondSlice = selectSlice(state);
  assert.equal(secondSlice, firstSlice);

  state = { ...state, count: 2 };
  const thirdSlice = selectSlice(state);
  assert.notEqual(thirdSlice, firstSlice);
  assert.deepEqual(thirdSlice, { count: 2, label: 'alpha' });

  // Verify useShallowSelector works inside React renderToStaticMarkup
  const listeners = new Set<() => void>();
  const subscribe = (fn: () => void) => {
    listeners.add(fn);
    return () => listeners.delete(fn);
  };
  const HookProbe = () => {
    const slice = useShallowSelector(subscribe, () => state, (s) => ({ count: s.count, label: s.label }));
    return React.createElement('span', null, `${slice.count}:${slice.label}`);
  };
  const html = renderToStaticMarkup(React.createElement(HookProbe));
  assert.equal(html, '<span>2:alpha</span>');
});

test('daemonStore skips notifications on no-op updates and provides frozen static action accessors', async () => {
  const store = createDaemonStore({
    initialBaseUrl: 'http://127.0.0.1:4321',
    createClient: (url) => createStubDaemonClient(url),
    draftPersistence: createFakeDraftPersistence(),
  });
  let notifications = 0;
  const unsub = store.subscribe(() => { notifications += 1; });

  // No-op transitions emit 0 notifications
  const initialTheme = store.getState().theme;
  store.setTheme(initialTheme);
  store.closeThread();
  store.setActiveNav(store.getState().activeNav);
  assert.equal(notifications, 0);

  // Real transitions emit once, and repeated identical updates emit 0
  const nextTheme = initialTheme === 'light' ? 'dark' : 'light';
  store.setTheme(nextTheme);
  assert.equal(notifications, 1);
  store.setTheme(nextTheme);
  assert.equal(notifications, 1);

  store.setDraft('conv-1', null, 'hello');
  assert.equal(notifications, 2);
  store.setDraft('conv-1', null, 'hello');
  assert.equal(notifications, 2);

  // Static action bundle is cached, frozen, omits state/subscribe, and works destructured
  const actionsA = getStaticDaemonStoreActions(store);
  const actionsB = getStaticDaemonStoreActions(store);
  assert.equal(actionsA, actionsB);
  assert.equal(Object.isFrozen(actionsA), true);
  assert.equal('getState' in actionsA, false);
  assert.equal('subscribe' in actionsA, false);
  assert.equal('setTheme' in daemonStoreActions, true);

  const { setActiveNav, startOrOpenThread } = actionsA;
  setActiveNav('partners');
  assert.equal(store.getState().activeNav, 'partners');
  assert.equal(notifications, 3);
  setActiveNav('partners');
  assert.equal(notifications, 3);

  await startOrOpenThread({ conversationId: 'conv-1', threadRootId: 'msg-1', title: 'Topic 1' });
  assert.equal(store.getState().activeThreadId, 'thread-created-1');
  unsub();

  // useDaemonStoreShallow renders cleanly via React SSR
  const ShallowProbe = () => {
    const slice = useDaemonStoreShallow((s) => ({ nav: s.activeNav, theme: s.theme }));
    return React.createElement('div', null, `${slice.nav}:${slice.theme}`);
  };
  assert.match(renderToStaticMarkup(React.createElement(ShallowProbe)), /^<div>chat:(light|dark)<\/div>$/);
});

test('workspaceHubStore skips notifications on no-op transitions and exposes workspaceHubActions', () => {
  resetWorkspaceHubState();
  let notifications = 0;
  const unsub = subscribeWorkspaceHubStore(() => { notifications += 1; });

  // No-op calls emit 0 notifications
  resetWorkspaceHubState();
  workspaceHubActions.closeWorkspaceHub();
  workspaceHubActions.setRightSidebarMaximized(false);
  workspaceHubActions.closeRightSidebarTab('files');
  workspaceHubActions.setWorkspaceHubWidth(getWorkspaceHubState().width);
  workspaceHubActions.setWorkspaceHubSearchQuery('');
  assert.equal(notifications, 0);

  // Real transitions emit once; repeated identical calls emit 0
  const { openRightSidebarTab, setActiveRightSidebarTab, openWorkspaceHub, setWorkspaceHubSearchQuery } = workspaceHubActions;
  openRightSidebarTab('files');
  assert.equal(notifications, 1);
  openRightSidebarTab('files');
  setActiveRightSidebarTab('files');
  openWorkspaceHub('files');
  assert.equal(notifications, 1);

  setWorkspaceHubSearchQuery('daemon');
  assert.equal(notifications, 2);
  setWorkspaceHubSearchQuery('daemon');
  assert.equal(notifications, 2);

  assert.equal(Object.isFrozen(workspaceHubActions), true);

  const HubProbe = () => {
    const slice = useWorkspaceHubStoreShallow((s) => ({ tab: s.activeTab, q: s.searchQuery }));
    return React.createElement('span', null, `${slice.tab}:${slice.q}`);
  };
  assert.equal(renderToStaticMarkup(React.createElement(HubProbe)), '<span>files:daemon</span>');

  unsub();
  resetWorkspaceHubState();
});

interface MockAudioTelemetry {
  ctorCalls: number;
  instances: Array<{
    state: string;
    resumeCalls: number;
    suspendCalls: number;
    closeCalls: number;
    oscillatorStarts: number;
    close: () => Promise<void>;
  }>;
  win: NotificationSoundWindowLike;
}

function createMockAudioEnv(initialState: 'running' | 'suspended' = 'running'): MockAudioTelemetry {
  const telemetry: MockAudioTelemetry = {
    ctorCalls: 0,
    instances: [],
    win: {},
  };

  class FakeAudioContext implements NotificationAudioContextLike {
    currentTime = 1.5;
    state: string = initialState;
    destination = {};
    private record: MockAudioTelemetry['instances'][number];

    constructor() {
      telemetry.ctorCalls += 1;
      this.record = {
        state: this.state,
        resumeCalls: 0,
        suspendCalls: 0,
        closeCalls: 0,
        oscillatorStarts: 0,
        close: () => this.close(),
      };
      telemetry.instances.push(this.record);
    }

    async resume(): Promise<void> {
      this.record.resumeCalls += 1;
      this.state = 'running';
      this.record.state = 'running';
    }

    async suspend(): Promise<void> {
      this.record.suspendCalls += 1;
      this.state = 'suspended';
      this.record.state = 'suspended';
    }

    async close(): Promise<void> {
      this.record.closeCalls += 1;
      this.state = 'closed';
      this.record.state = 'closed';
    }

    createOscillator() {
      const record = this.record;
      return {
        type: 'sine',
        frequency: { setValueAtTime: () => undefined },
        connect: () => undefined,
        start: () => { record.oscillatorStarts += 1; },
        stop: () => undefined,
      };
    }

    createGain() {
      return {
        gain: { setValueAtTime: () => undefined, exponentialRampToValueAtTime: () => undefined },
        connect: () => undefined,
      };
    }
  }

  telemetry.win = {
    __TAURI_INTERNALS__: {},
    AudioContext: FakeAudioContext,
  };
  return telemetry;
}

test('notificationSound lazily instantiates AudioContext, auto-suspends on idle, resumes, recreates on closed, and disposes cleanly', async () => {
  await disposeNotificationAudioContext();
  assert.equal(NOTIFICATION_AUDIO_IDLE_SUSPEND_MS, 30_000);

  const env = createMockAudioEnv('running');
  // 0 AudioContext constructed before playback (and non-Tauri returns false without constructing)
  assert.equal(env.ctorCalls, 0);
  const nonTauri = await playInAppNotificationSound('partner_reply', { win: { AudioContext: env.win.AudioContext } });
  assert.equal(nonTauri, false);
  assert.equal(env.ctorCalls, 0);

  // Manual deterministic timer harness
  const timers = new Map<number, { fn: () => void; ms: number; cleared: boolean }>();
  let nextTimerId = 1;
  const scheduleTimeout = (fn: () => void, ms: number) => {
    const id = nextTimerId++;
    timers.set(id, { fn, ms, cleared: false });
    return id as unknown as ReturnType<typeof setTimeout>;
  };
  const clearTimeoutFn = (id: ReturnType<typeof setTimeout>) => {
    const entry = timers.get(id as unknown as number);
    if (entry) entry.cleared = true;
  };

  // First play creates exactly 1 AudioContext and schedules idle suspend
  assert.equal(playWebAudioNotificationTone('done', env.win, { idleSuspendMs: 1234, scheduleTimeout, clearTimeoutFn }), true);
  assert.equal(env.ctorCalls, 1);
  assert.equal(env.instances[0].oscillatorStarts, 2);
  assert.equal(timers.get(1)?.ms, 1234);

  // Second play before timer fires clears first timer and schedules fresh timer
  assert.equal(await playInAppNotificationSound('permission_request', {
    win: env.win,
    idleSuspendMs: 500,
    scheduleTimeout,
    clearTimeoutFn,
  }), true);
  assert.equal(env.ctorCalls, 1);
  assert.equal(timers.get(1)?.cleared, true);
  assert.equal(timers.get(2)?.ms, 500);
  assert.equal(env.instances[0].suspendCalls, 0);

  // Firing timer suspends AudioContext
  timers.get(2)?.fn();
  assert.equal(env.instances[0].suspendCalls, 1);
  assert.equal(env.instances[0].state, 'suspended');

  // Subsequent play resumes suspended context without recreating
  assert.equal(playWebAudioNotificationTone('error', env.win, { idleSuspendMs: 100, scheduleTimeout, clearTimeoutFn }), true);
  await Promise.resolve();
  assert.equal(env.ctorCalls, 1);
  assert.equal(env.instances[0].resumeCalls, 1);
  assert.equal(env.instances[0].state, 'running');

  // If context becomes closed externally, next play recreates a fresh AudioContext
  await env.instances[0].close();
  assert.equal(env.instances[0].state, 'closed');
  assert.equal(playWebAudioNotificationTone('done', env.win, { idleSuspendMs: 25, scheduleTimeout, clearTimeoutFn }), true);
  assert.equal(env.ctorCalls, 2);
  assert.equal(env.instances[1].state, 'running');

  // disposeNotificationAudioContext cancels timer, closes context, and clears cache
  await disposeNotificationAudioContext(env.win);
  assert.equal(timers.get(4)?.cleared, true);
  assert.equal(env.instances[1].closeCalls, 1);
  assert.equal(env.instances[1].state, 'closed');

  // Real short timer smoke test for idle auto-suspend
  assert.equal(playWebAudioNotificationTone('done', env.win, { idleSuspendMs: 15 }), true);
  assert.equal(env.ctorCalls, 3);
  await new Promise((resolve) => setTimeout(resolve, 45));
  assert.equal(env.instances[2].suspendCalls, 1);
  assert.equal(env.instances[2].state, 'suspended');

  await disposeNotificationAudioContext();
});
