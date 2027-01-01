/**
 * Purpose: Unit tests for desktopBridge notch/sound IPC wrappers, notificationSound synthesizer, and desktopPortSync notch navigation.
 * Context: Verifies Web silence guard, Desktop IPC/WebAudio fallback, event listener safety, and idempotent mbot:notch-navigate routing.
 * Exports/Usage: Executed via `node --test packages/web-ui/tests/desktop-notch-sound.test.ts`.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true), desktopBridge.ts, desktopPortSync.ts, notificationSound.ts.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { i18n } from '../src/i18n/index.ts';
import type { NotificationKind } from '../src/types/index.ts';
import {
  DEFAULT_DESKTOP_DAEMON_URL,
  listenDesktopEvent,
  playDesktopNotificationSound,
  setNotchIslandEnabled,
  showNotchNotification,
  syncNotchRecentConversations,
  type DesktopNotchRecentItem,
  type DesktopWindowLike,
} from '../src/utils/desktopBridge.ts';
import {
  MAX_NOTCH_RECENT_ITEMS,
  buildNotchRecentConversations,
  formatNotchTimeLabel,
  installDesktopNotchRecentSync,
  type NotchRecentSourceState,
} from '../src/utils/desktopNotchRecentSync.ts';
import {
  bootstrapWithDesktopPortSync,
  installDesktopNotchNavigateListener,
} from '../src/utils/desktopPortSync.ts';
import {
  playInAppNotificationSound,
  playWebAudioNotificationTone,
  resolveNotificationSoundTone,
  type NotificationAudioContextLike,
  type NotificationSoundWindowLike,
} from '../src/utils/notificationSound.ts';

function createFakeAudioHarness() {
  const scheduled: Array<{ type?: string; freq: number; start: number; stop: number; peak: number }> = [];
  let instances = 0;

  class FakeAudioContext implements NotificationAudioContextLike {
    currentTime = 10;
    state = 'suspended';
    destination = { kind: 'speakers' };
    resumed = false;
    constructor() {
      instances += 1;
    }
    async resume() {
      this.resumed = true;
      this.state = 'running';
    }
    createOscillator() {
      const record = { type: undefined as string | undefined, freq: 0, start: 0, stop: 0, peak: 0 };
      return {
        set type(v: string | undefined) { record.type = v; },
        get type() { return record.type; },
        frequency: {
          setValueAtTime(val: number) { record.freq = val; },
        },
        connect(dest: unknown) {
          const maybePeak = (dest as { __peak?: () => number }).__peak?.() ?? 0;
          if (maybePeak > 0) record.peak = maybePeak;
          return dest;
        },
        start(when = 0) { record.start = when; },
        stop(when = 0) {
          record.stop = when;
          scheduled.push(record);
        },
      };
    }
    createGain() {
      let peak = 0;
      return {
        __peak: () => peak,
        gain: {
          setValueAtTime() {},
          exponentialRampToValueAtTime(val: number) {
            if (val > peak) peak = val;
          },
        },
        connect(dest: unknown) { return dest; },
      };
    }
  }

  return { FakeAudioContext, scheduled, getInstances: () => instances };
}

describe('desktopBridge notch & sound IPC wrappers', () => {
  it('invokes set_notch_island_enabled, show_notch_notification, and play_notification_sound safely', async () => {
    const calls: Array<{ command: string; args?: Record<string, unknown> }> = [];
    const win: DesktopWindowLike = {
      __TAURI__: {
        core: {
          invoke: async <T = unknown>(command: string, args?: Record<string, unknown>) => {
            calls.push({ command, args });
            if (command === 'set_notch_island_enabled') {
              return {
                daemonUrl: DEFAULT_DESKTOP_DAEMON_URL,
                daemonStatus: 'running',
                managedByDesktop: true,
                keepDaemonAlive: true,
                workspaceRoot: null,
                platform: 'macos',
                notchIslandEnabled: args?.enabled === true,
              } as T;
            }
            return true as T;
          },
        },
      },
    };

    const status = await setNotchIslandEnabled(false, win);
    assert.equal(status?.notchIslandEnabled, false);
    assert.equal(
      await showNotchNotification({ kind: 'partner_reply', title: 'Alpha', body: 'Done', conversationId: 'c1' }, win),
      true,
    );
    assert.equal(await playDesktopNotificationSound('confirm', win), true);

    assert.deepEqual(calls, [
      { command: 'set_notch_island_enabled', args: { enabled: false } },
      {
        command: 'show_notch_notification',
        args: { kind: 'partner_reply', title: 'Alpha', body: 'Done', conversationId: 'c1', threadId: null },
      },
      { command: 'play_notification_sound', args: { tone: 'confirm' } },
    ]);

    assert.equal(await showNotchNotification({ kind: 'system', title: 'T', body: 'B' }, {}), false);
    assert.equal(await playDesktopNotificationSound('error', {}), false);
  });

  it('listenDesktopEvent safely returns null when unavailable and forwards payloads when available', async () => {
    assert.equal(await listenDesktopEvent('mbot:notch-navigate', () => undefined, {}), null);
    assert.equal(
      await listenDesktopEvent('mbot:notch-navigate', () => undefined, {
        __TAURI__: { event: { listen: async () => { throw new Error('boom'); } } },
      }),
      null,
    );

    const received: Array<{ conversationId?: string }> = [];
    let unlistened = false;
    const handlers: Array<(event: { payload: { conversationId?: string } }) => void> = [];
    const win: DesktopWindowLike = {
      __TAURI__: {
        event: {
          listen: async <T>(_event: string, handler: (e: { payload: T }) => void) => {
            handlers.push(handler as (e: { payload: { conversationId?: string } }) => void);
            return () => { unlistened = true; };
          },
        },
      },
    };

    const unlisten = await listenDesktopEvent<{ conversationId?: string }>(
      'mbot:notch-navigate',
      (payload) => received.push(payload),
      win,
    );
    assert.ok(unlisten);
    handlers[0]?.({ payload: { conversationId: 'conv-42' } });
    assert.deepEqual(received, [{ conversationId: 'conv-42' }]);
    unlisten();
    assert.equal(unlistened, true);
  });
});

describe('notificationSound tone mapping, WebAudio synthesis, and strict Web guard', () => {
  it('maps all 5 NotificationKind values to exact tones', () => {
    const expected: Record<NotificationKind, 'done' | 'confirm' | 'error'> = {
      partner_reply: 'done',
      routine: 'done',
      system: 'done',
      permission_request: 'confirm',
      turn_error: 'error',
    };
    for (const [kind, tone] of Object.entries(expected)) {
      assert.equal(resolveNotificationSoundTone(kind as NotificationKind), tone);
    }
  });

  it('synthesizes distinct Web Audio chimes for done, confirm, and error and handles missing/throwing AudioContext', () => {
    assert.equal(playWebAudioNotificationTone('done', {}), false);
    assert.equal(
      playWebAudioNotificationTone('done', {
        AudioContext: class {
          constructor() { throw new Error('blocked'); }
        } as never,
      }),
      false,
    );

    const harness = createFakeAudioHarness();
    const win: NotificationSoundWindowLike = { webkitAudioContext: harness.FakeAudioContext };

    assert.equal(playWebAudioNotificationTone('done', win), true);
    assert.equal(playWebAudioNotificationTone('confirm', win), true);
    assert.equal(playWebAudioNotificationTone('error', win), true);
    assert.equal(harness.getInstances(), 1);
    assert.deepEqual(
      harness.scheduled.map((n) => n.freq),
      [659.25, 987.77, 783.99, 1046.5, 329.63, 261.63],
    );
  });

  it('strictly refuses to play sound on Web and falls back to Web Audio on Desktop when IPC returns false', async () => {
    const webHarness = createFakeAudioHarness();
    const webWin: NotificationSoundWindowLike = { AudioContext: webHarness.FakeAudioContext };
    assert.equal(await playInAppNotificationSound('partner_reply', { win: webWin }), false);
    assert.equal(await playInAppNotificationSound('turn_error', { win: null }), false);
    assert.equal(webHarness.getInstances(), 0);

    const desktopIpcWin: NotificationSoundWindowLike = {
      AudioContext: webHarness.FakeAudioContext,
      __TAURI__: {
        core: {
          invoke: async <T = unknown>() => true as T,
        },
      },
    };
    assert.equal(await playInAppNotificationSound('permission_request', { win: desktopIpcWin }), true);
    assert.equal(webHarness.getInstances(), 0);

    const desktopFallbackHarness = createFakeAudioHarness();
    const desktopFallbackWin: NotificationSoundWindowLike = {
      AudioContext: desktopFallbackHarness.FakeAudioContext,
      __TAURI__: {
        core: {
          invoke: async <T = unknown>() => false as T,
        },
      },
    };
    assert.equal(await playInAppNotificationSound('turn_error', { win: desktopFallbackWin }), true);
    assert.deepEqual(
      desktopFallbackHarness.scheduled.map((n) => n.freq),
      [329.63, 261.63],
    );
  });
});

describe('desktopPortSync notch click navigation', () => {
  it('installs idempotent mbot:notch-navigate listener on Desktop and skips on Web', async () => {
    let listenCalls = 0;
    const handlers: Array<(event: { payload: { conversationId?: string | null; threadId?: string | null } }) => void> = [];
    const navigated: Array<{ conversationId: string; threadId: string | null }> = [];
    const desktopWin: DesktopWindowLike = {
      __TAURI__: {
        event: {
          listen: async <T>(_name: string, handler: (event: { payload: T }) => void) => {
            listenCalls += 1;
            handlers.push(handler as (event: { payload: { conversationId?: string | null; threadId?: string | null } }) => void);
            return () => undefined;
          },
        },
      },
    };

    assert.equal(await installDesktopNotchNavigateListener({}), null);
    assert.equal(listenCalls, 0);

    const unlisten1 = await installDesktopNotchNavigateListener(desktopWin, {
      navigateConversation: (conversationId, threadId) => {
        navigated.push({ conversationId, threadId });
      },
    });
    const unlisten2 = await installDesktopNotchNavigateListener(desktopWin, {
      navigateConversation: (conversationId, threadId) => {
        navigated.push({ conversationId, threadId });
      },
    });
    assert.ok(unlisten1);
    assert.equal(unlisten2, null);
    assert.equal(listenCalls, 1);

    handlers[0]?.({ payload: { conversationId: '   ', threadId: 'th-ignored' } });
    handlers[0]?.({ payload: { conversationId: 'conv-100', threadId: 'th-2' } });
    handlers[0]?.({ payload: { conversationId: 'conv-200', threadId: null } });
    assert.deepEqual(navigated, [
      { conversationId: 'conv-100', threadId: 'th-2' },
      { conversationId: 'conv-200', threadId: null },
    ]);

    unlisten1();
    const unlisten3 = await installDesktopNotchNavigateListener(desktopWin);
    assert.ok(unlisten3);
    assert.equal(listenCalls, 2);
    unlisten3();

    let installedViaBootstrap = 0;
    let recentSyncViaBootstrap = 0;
    await bootstrapWithDesktopPortSync({
      win: { location: { protocol: 'http:', hostname: 'localhost' } },
      bootstrap: async () => undefined,
      installNotchListener: () => { installedViaBootstrap += 1; },
      installNotchRecentSync: () => { recentSyncViaBootstrap += 1; },
    });
    assert.equal(installedViaBootstrap, 0);
    assert.equal(recentSyncViaBootstrap, 0);

    await bootstrapWithDesktopPortSync({
      win: desktopWin,
      fetchDesktopStatus: async () => null,
      getCurrentBaseUrl: () => DEFAULT_DESKTOP_DAEMON_URL,
      bootstrap: async () => undefined,
      installNotchListener: () => { installedViaBootstrap += 1; },
      installNotchRecentSync: () => { recentSyncViaBootstrap += 1; },
    });
    assert.equal(installedViaBootstrap, 1);
    assert.equal(recentSyncViaBootstrap, 1);
  });
});

describe('syncNotchRecentConversations IPC wrapper', () => {
  it('invokes sync_notch_recent_conversations on Desktop and enforces Web silence guard', async () => {
    const sampleItems: DesktopNotchRecentItem[] = [
      { id: 'c1', title: 'Alpha', subtitle: '运行中', running: true, active: true },
    ];
    const calls: Array<{ command: string; args?: Record<string, unknown> }> = [];
    const desktopVoidWin: DesktopWindowLike = {
      __TAURI__: {
        core: {
          invoke: async <T = unknown>(command: string, args?: Record<string, unknown>) => {
            calls.push({ command, args });
            return undefined as T;
          },
        },
      },
    };

    assert.equal(await syncNotchRecentConversations(sampleItems, desktopVoidWin), true);
    assert.deepEqual(calls, [
      { command: 'sync_notch_recent_conversations', args: { items: sampleItems } },
    ]);

    const desktopFalseWin: DesktopWindowLike = {
      __TAURI_INTERNALS__: { invoke: async <T = unknown>() => false as T },
    };
    const desktopThrowWin: DesktopWindowLike = {
      __TAURI_INTERNALS__: { invoke: async () => { throw new Error('ipc failed'); } },
    };

    assert.equal(await syncNotchRecentConversations(sampleItems, desktopFalseWin), false);
    assert.equal(await syncNotchRecentConversations(sampleItems, desktopThrowWin), false);
    assert.equal(await syncNotchRecentConversations(sampleItems, { location: { protocol: 'tauri:' } }), false);
    assert.equal(await syncNotchRecentConversations(sampleItems, {}), false);
    assert.equal(await syncNotchRecentConversations(sampleItems, null), false);
  });
});

describe('desktopNotchRecentSync formatting, projection, and store sync', () => {
  it('formats notch time labels across all time buckets and invalid inputs', () => {
    const nowMs = new Date(2026, 11, 11, 15, 30, 0).getTime();
    assert.equal(formatNotchTimeLabel('', nowMs), '');
    assert.equal(formatNotchTimeLabel('not-a-date', nowMs), '');
    assert.equal(formatNotchTimeLabel(new Date(2026, 11, 11, 15, 29, 20).toISOString(), nowMs), '刚刚');
    assert.equal(formatNotchTimeLabel(new Date(2026, 11, 11, 15, 18, 0).toISOString(), nowMs), '12分钟前');
    assert.equal(formatNotchTimeLabel(new Date(2026, 11, 11, 9, 5, 0).toISOString(), nowMs), '09:05');
    assert.equal(formatNotchTimeLabel(new Date(2026, 11, 10, 23, 50, 0).toISOString(), nowMs), '昨天');
    assert.equal(formatNotchTimeLabel(new Date(2026, 0, 5, 10, 0, 0).toISOString(), nowMs), '01/05');
  });

  it('filters archived/trashed, sorts, caps at 5, resolves titles, and applies subtitle priority', () => {
    const nowMs = new Date(2026, 11, 11, 15, 30, 0).getTime();
    const state: NotchRecentSourceState = {
      activeConversationId: 'c3',
      partners: [
        { partnerId: 'p-alpha', name: 'Alpha 架构师' },
        { partnerId: 'p-blank', name: '   ' },
      ],
      conversations: [
        {
          id: 'c-archived',
          title: 'Archived',
          createdAt: new Date(2026, 11, 11, 15, 29, 50).toISOString(),
          updatedAt: new Date(2026, 11, 11, 15, 29, 50).toISOString(),
          archivedAt: '2026-12-11T00:00:00Z',
        },
        {
          id: 'c-trashed',
          title: 'Trashed',
          createdAt: new Date(2026, 11, 11, 15, 29, 45).toISOString(),
          updatedAt: new Date(2026, 11, 11, 15, 29, 45).toISOString(),
          trashedAt: '2026-12-11T00:00:00Z',
        },
        {
          id: 'c1',
          title: '   ',
          dedicatedPartnerId: 'p-alpha',
          createdAt: new Date(2026, 11, 11, 10, 0, 0).toISOString(),
          updatedAt: new Date(2026, 11, 11, 15, 29, 30).toISOString(),
        },
        {
          id: 'c2',
          title: '  Thread Work  ',
          createdAt: new Date(2026, 11, 11, 10, 0, 0).toISOString(),
          updatedAt: new Date(2026, 11, 11, 15, 25, 0).toISOString(),
        },
        {
          id: 'c3',
          title: '',
          dedicatedPartnerId: 'p-blank',
          createdAt: new Date(2026, 11, 11, 10, 0, 0).toISOString(),
          updatedAt: new Date(2026, 11, 11, 15, 20, 0).toISOString(),
        },
        {
          id: 'c4',
          title: 'Earlier Today',
          createdAt: new Date(2026, 11, 11, 8, 4, 0).toISOString(),
          updatedAt: '',
        },
        {
          id: 'c5',
          title: 'Yesterday Conv',
          createdAt: new Date(2026, 11, 10, 12, 0, 0).toISOString(),
          updatedAt: new Date(2026, 11, 10, 12, 0, 0).toISOString(),
        },
        {
          id: 'c6',
          title: 'Sixth Excluded',
          createdAt: new Date(2026, 11, 9, 12, 0, 0).toISOString(),
          updatedAt: new Date(2026, 11, 9, 12, 0, 0).toISOString(),
        },
      ],
      activeTurnsByScope: {
        c1: { t1: {} },
        'c2::thread-9': { t2: {} },
        c4: {},
      },
      permissionsByConv: {
        c1: [{ status: 'pending' }],
        c2: [{ status: 'selected' }],
      },
    };

    const items = buildNotchRecentConversations(state, MAX_NOTCH_RECENT_ITEMS, nowMs);
    assert.deepEqual(items, [
      { id: 'c1', title: 'Alpha 架构师', subtitle: '待确认', running: true, active: false },
      { id: 'c2', title: 'Thread Work', subtitle: '运行中', running: true, active: false },
      { id: 'c3', title: '未命名对话', subtitle: '10分钟前', running: false, active: true },
      { id: 'c4', title: 'Earlier Today', subtitle: '08:04', running: false, active: false },
      { id: 'c5', title: 'Yesterday Conv', subtitle: '昨天', running: false, active: false },
    ]);
    assert.deepEqual(buildNotchRecentConversations(state, 0, nowMs), []);
    assert.deepEqual(buildNotchRecentConversations(state, -2, nowMs), []);
  });

  it('lights up running indicator for active managedHarnessesByConv and clears when settled', () => {
    const nowMs = new Date(2026, 11, 11, 15, 30, 0).getTime();
    const recentIso = new Date(2026, 11, 11, 15, 29, 40).toISOString();
    const baseState: NotchRecentSourceState = {
      activeConversationId: 'c1',
      partners: [],
      conversations: [
        { id: 'c1', title: 'Subagent Conv', createdAt: recentIso, updatedAt: recentIso },
        { id: 'c2', title: 'Pending Subagent', createdAt: recentIso, updatedAt: recentIso },
      ],
      activeTurnsByScope: {},
      permissionsByConv: { c2: [{ status: 'pending' }] },
      managedHarnessesByConv: {
        c1: [{ status: 'completed' }, { status: 'running' }],
        c2: [{ status: 'running' }],
      },
    };

    const runningItems = buildNotchRecentConversations(baseState, MAX_NOTCH_RECENT_ITEMS, nowMs);
    assert.deepEqual(runningItems, [
      { id: 'c1', title: 'Subagent Conv', subtitle: i18n.t('workspace:utils.running'), running: true, active: true },
      { id: 'c2', title: 'Pending Subagent', subtitle: i18n.t('workspace:utils.pendingConfirm'), running: true, active: false },
    ]);

    const settledItems = buildNotchRecentConversations(
      {
        ...baseState,
        permissionsByConv: {},
        managedHarnessesByConv: {
          c1: [{ status: 'completed' }, { status: 'failed' }, { status: 'aborted' }],
        },
      },
      MAX_NOTCH_RECENT_ITEMS,
      nowMs,
    );
    assert.equal(settledItems[0]?.running, false);
    assert.equal(settledItems[0]?.subtitle, formatNotchTimeLabel(recentIso, nowMs));
    assert.equal(settledItems[1]?.running, false);
  });

  it('lights up running indicator for running, queued, and steered handoffsByConv only', () => {
    const nowMs = new Date(2026, 11, 11, 15, 30, 0).getTime();
    const recentIso = new Date(2026, 11, 11, 15, 29, 40).toISOString();
    const items = buildNotchRecentConversations(
      {
        activeConversationId: null,
        partners: [],
        conversations: [
          { id: 'c-run', title: 'Running Handoff', createdAt: recentIso, updatedAt: recentIso },
          { id: 'c-queue', title: 'Queued Handoff', createdAt: recentIso, updatedAt: recentIso },
          { id: 'c-steer', title: 'Steered Handoff', createdAt: recentIso, updatedAt: recentIso },
          { id: 'c-done', title: 'Settled Handoff', createdAt: recentIso, updatedAt: recentIso },
        ],
        activeTurnsByScope: {},
        permissionsByConv: {},
        handoffsByConv: {
          'c-run': [{ status: 'running' }],
          'c-queue': [{ status: 'queued' }],
          'c-steer': [{ status: 'steered' }],
          'c-done': [{ status: 'completed' }, { status: 'failed' }, { status: 'cancelled' }],
        },
      },
      MAX_NOTCH_RECENT_ITEMS,
      nowMs,
    );

    const runningLabel = i18n.t('workspace:utils.running');
    assert.deepEqual(
      items.map((item) => ({ id: item.id, running: item.running, subtitle: item.subtitle })),
      [
        { id: 'c-run', running: true, subtitle: runningLabel },
        { id: 'c-queue', running: true, subtitle: runningLabel },
        { id: 'c-steer', running: true, subtitle: runningLabel },
        { id: 'c-done', running: false, subtitle: formatNotchTimeLabel(recentIso, nowMs) },
      ],
    );
  });

  it('installs signature-deduped Desktop sync, skips Web, and cleans up idempotently', () => {
    let webCalls = 0;
    assert.equal(
      installDesktopNotchRecentSync({}, {
        getState: () => { webCalls += 1; throw new Error('must not run on Web'); },
        subscribe: () => { webCalls += 1; return () => undefined; },
        sync: () => { webCalls += 1; },
      }),
      null,
    );
    assert.equal(
      installDesktopNotchRecentSync({ location: { protocol: 'http:', hostname: 'localhost' } }, {
        getState: () => { webCalls += 1; throw new Error('must not run on Web'); },
      }),
      null,
    );
    assert.equal(webCalls, 0);

    const nowMs = new Date(2026, 11, 11, 15, 30, 0).getTime();
    let state: NotchRecentSourceState & { draft: string } = {
      draft: '',
      activeConversationId: 'c1',
      partners: [],
      conversations: [
        {
          id: 'c1',
          title: 'Primary',
          createdAt: new Date(2026, 11, 11, 15, 29, 40).toISOString(),
          updatedAt: new Date(2026, 11, 11, 15, 29, 40).toISOString(),
        },
      ],
      activeTurnsByScope: {},
      permissionsByConv: {},
    };
    const listeners = new Set<() => void>();
    const syncedBatches: DesktopNotchRecentItem[][] = [];
    const desktopWin: DesktopWindowLike = { __TAURI_INTERNALS__: {} };

    const cleanup1 = installDesktopNotchRecentSync(desktopWin, {
      getState: () => state,
      subscribe: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      sync: (items) => { syncedBatches.push([...items]); },
      now: () => nowMs,
    });
    const cleanup2 = installDesktopNotchRecentSync(desktopWin, {
      getState: () => state,
      subscribe: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      sync: (items) => { syncedBatches.push([...items]); },
      now: () => nowMs,
    });

    assert.ok(cleanup1);
    assert.equal(cleanup2, null);
    assert.equal(listeners.size, 1);
    assert.equal(syncedBatches.length, 1);

    // Unrelated update (typing draft) must not re-sync
    state = { ...state, draft: 'hello world' };
    for (const fn of listeners) fn();
    assert.equal(syncedBatches.length, 1);

    // Running state change must re-sync
    state = { ...state, activeTurnsByScope: { c1: { t1: {} } } };
    for (const fn of listeners) fn();
    assert.equal(syncedBatches.length, 2);
    assert.equal(syncedBatches[1]?.[0]?.subtitle, '运行中');
    assert.equal(syncedBatches[1]?.[0]?.running, true);

    cleanup1();
    assert.equal(listeners.size, 0);

    // Further updates after cleanup must not sync
    state = { ...state, activeConversationId: null };
    for (const fn of listeners) fn();
    assert.equal(syncedBatches.length, 2);

    // Can re-install after cleanup
    const cleanup3 = installDesktopNotchRecentSync(desktopWin, {
      getState: () => state,
      subscribe: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      sync: (items) => { syncedBatches.push([...items]); },
      now: () => nowMs,
    });
    assert.ok(cleanup3);
    assert.equal(syncedBatches.length, 3);
    cleanup3();
  });

  it('passes D7 compliance, line budgets, and zero-.tsx guard for notch recent sync files', () => {
    const webUiRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
    const homeMarker = ['', 'Users', ''].join('/');
    const files: Array<{ rel: string; maxLines: number; zeroTsx?: boolean }> = [
      { rel: 'src/utils/desktopNotchRecentSync.ts', maxLines: 160, zeroTsx: true },
      { rel: 'src/utils/desktopPortSync.ts', maxLines: 170, zeroTsx: true },
      { rel: 'src/utils/desktopBridge.ts', maxLines: 500, zeroTsx: true },
    ];
    for (const entry of files) {
      const content = fs.readFileSync(path.join(webUiRoot, entry.rel), 'utf8');
      assert.equal(content.includes(homeMarker), false, `${entry.rel} must be D7 clean`);
      const lines = content.trimEnd().split('\n').length;
      assert.ok(lines <= entry.maxLines, `${entry.rel} must stay <= ${entry.maxLines} lines (got ${lines})`);
      if (entry.zeroTsx) {
        assert.equal(/\.tsx['"]/.test(content), false, `${entry.rel} must have zero .tsx imports`);
      }
    }
  });
});
