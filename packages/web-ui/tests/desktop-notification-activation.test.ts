/**
 * Purpose: Unit and store-backed tests for macOS native notification click activation in @multiagent/web-ui.
 * Context: Verifies bounded target parsing, listen-before-drain, authorized profile bootstrap gating, dedup, fail-closed profile mismatch, and denial/Web no-op behavior.
 * Exports/Usage: Executed via `node --test --test-timeout=60000 packages/web-ui/tests/desktop-notification-activation.test.ts`.
 * Prerequisites: Node >= 22.18.0, typescript, desktopNotificationActivation.ts, desktopPortSync.ts, daemonStore.ts.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import {
  buildDesktopNotificationTarget,
  DESKTOP_NOTIFICATION_ACTIVATION_EVENT,
  installDesktopNotificationActivation,
  isAuthorizedProfileBootstrapReady,
  MAX_DESKTOP_NOTIFICATION_ID_LEN,
  MAX_PENDING_DESKTOP_ACTIVATIONS,
  parseDesktopNotificationTarget,
  type DesktopNotificationTarget,
} from '../src/utils/desktopNotificationActivation.ts';
import { getDaemonStoreNavCapability, type DaemonStore } from '../src/store/daemonStore.ts';
import { createServerProfilesStore } from '../src/store/serverProfilesStore.ts';
import { isDesktopNotificationActivationReady } from '../src/utils/desktopNotificationReadiness.ts';
import { activateNotificationTarget, type NotificationNavigationStore } from '../src/utils/notificationNavigation.ts';
import type { DesktopWindowLike } from '../src/utils/desktopBridge.ts';
import { bootstrapWithDesktopPortSync } from '../src/utils/desktopPortSync.ts';
import { registerNotificationToastSink, type NotificationToastInput } from '../src/utils/notificationDispatcher.ts';
import { setPendingDeepLinkTarget } from '../src/utils/deepLinks.ts';
import {
  toScopeKey,
  type ChatMessageRecord,
  type ConversationRecord,
  type NotificationRecord,
} from '../src/types/index.ts';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

function makeConversation(id: string, title: string): ConversationRecord {
  return {
    id,
    kind: 'group',
    title,
    replyMode: 'lead',
    cwd: '/repo/synthetic',
    keepAlive: true,
    members: [{ conversationId: id, partnerId: 'alpha', harness: 'agy', role: 'lead', position: 0, lastSeenSeq: 0 }],
    createdAt: '2026-12-19T00:00:00.000Z',
    updatedAt: '2026-12-19T01:00:00.000Z',
  };
}

function makeMessage(convId: string, id: string, rowId: number, threadId: string | null = null): ChatMessageRecord {
  return {
    id,
    rowId,
    streamSeq: rowId,
    conversationId: convId,
    threadId,
    senderKind: 'partner',
    senderId: 'alpha',
    content: `Msg ${rowId}`,
    mentions: [],
    createdAt: '2026-12-19T00:00:00.000Z',
  };
}

function createWindowHarness(initialUrl = '/chat/conv-a') {
  let current = new URL(initialUrl, 'http://127.0.0.1:15173');
  const listeners = new Map<string, Set<() => void>>();
  let focusCalls = 0;
  const win = {
    location: {
      get pathname() { return current.pathname; },
      get search() { return current.search; },
      get origin() { return current.origin; },
      get protocol() { return current.protocol; },
      get hostname() { return current.hostname; },
    },
    history: {
      pushState(_s: unknown, _t: string, url?: string | URL | null) {
        if (url !== undefined && url !== null) current = new URL(String(url), current.href);
      },
    },
    focus() { focusCalls += 1; },
    addEventListener(type: string, fn: () => void) {
      let set = listeners.get(type);
      if (!set) { set = new Set(); listeners.set(type, set); }
      set.add(fn);
    },
    removeEventListener(type: string, fn: () => void) { listeners.get(type)?.delete(fn); },
    dispatchEvent(event: Event) { for (const fn of listeners.get(event.type) ?? []) fn(); return true; },
  };
  return { win, getPathAndSearch: () => `${current.pathname}${current.search}`, getFocusCalls: () => focusCalls };
}

test('parseDesktopNotificationTarget and buildDesktopNotificationTarget enforce bounded safe IDs and reject URLs/secrets/no-target', () => {
  const valid = parseDesktopNotificationTarget({
    profileId: 'local',
    notificationId: 'notif_1',
    conversationId: 'conv-1',
    threadId: 'th-2',
    messageId: 'msg_9',
  });
  assert.deepEqual(valid, {
    profileId: 'local',
    notificationId: 'notif_1',
    conversationId: 'conv-1',
    threadId: 'th-2',
    messageId: 'msg_9',
  });

  const invalidCases: unknown[] = [
    null,
    undefined,
    {},
    { profileId: 'local', notificationId: 'n1' },
    { profileId: 'https://evil.com', notificationId: 'n1', conversationId: 'conv-1' },
    { profileId: 'Bearer secret-token', notificationId: 'n1', conversationId: 'conv-1' },
    { profileId: 'local', notificationId: 'mbot://chat/conv-1', conversationId: 'conv-1' },
    { profileId: 'local', notificationId: 'n1', conversationId: '../etc/passwd' },
    { profileId: 'local', notificationId: 'n1', conversationId: 'conv-1?x=1' },
    { profileId: 'local', notificationId: 'n1', conversationId: 'conv-1', threadId: 'javascript:alert(1)' },
    { profileId: 'local', notificationId: 'n1', conversationId: 'conv-1', messageId: 'x'.repeat(MAX_DESKTOP_NOTIFICATION_ID_LEN + 1) },
  ];
  for (const bad of invalidCases) {
    assert.equal(parseDesktopNotificationTarget(bad), null);
  }

  const noTargetNotif: NotificationRecord = {
    id: 'notif_sys',
    kind: 'system',
    title: 'Sys',
    body: 'Hello',
    createdAt: '2026-12-19T00:00:00.000Z',
  };
  assert.equal(buildDesktopNotificationTarget(noTargetNotif, 'local'), null);

  const evilLinkNotif: NotificationRecord = {
    ...noTargetNotif,
    conversationId: 'conv-1',
    deepLink: 'https://evil.example/chat/conv-1',
  };
  assert.equal(buildDesktopNotificationTarget(evilLinkNotif, 'local', 'http://127.0.0.1:4310'), null);

  const validNotif: NotificationRecord = {
    ...noTargetNotif,
    id: 'notif_42',
    conversationId: 'conv-2',
    threadId: 'th-3',
    messageId: 'msg_7',
    deepLink: '?conv=conv-2&thread=th-3&msg=msg_7',
  };
  assert.deepEqual(buildDesktopNotificationTarget(validNotif, 'srv_alpha'), {
    profileId: 'srv_alpha',
    notificationId: 'notif_42',
    conversationId: 'conv-2',
    threadId: 'th-3',
    messageId: 'msg_7',
  });
});

test('cold start waits for authorized matching-profile bootstrap, listens before drain, paginates, deduplicates, and ignores wrong/invalid targets', async (t) => {
  const convA = makeConversation('conv-a', 'Alpha');
  const convB = makeConversation('conv-b', 'Beta');
  const topicMsgs = Array.from({ length: 45 }, (_, i) =>
    makeMessage('conv-b', i + 1 === 4 ? 'msg_cold_old' : `msg_th_${i + 1}`, i + 1, 'th-2'),
  );
  let requireAuth = true;

  const server = http.createServer((req, res) => {
    const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (requireAuth && reqUrl.pathname === '/api/conversations') {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: { code: 'UNAUTHORIZED', message: 'Auth required' } }));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    const ok = (data: unknown) => res.end(JSON.stringify({ ok: true, data }));
    if (reqUrl.pathname === '/api/health') return void ok({ ok: true, latestSeq: 1, uptimeMs: 1 });
    if (reqUrl.pathname === '/api/conversations') return void ok([convA, convB]);
    if (reqUrl.pathname === '/api/conversations/conv-b/threads') {
      return void ok([{ id: 'th-2', conversationId: 'conv-b', threadRootId: 'msg_root', title: 'Topic', createdAt: '2026-12-19T00:00:00.000Z', updatedAt: '2026-12-19T00:00:00.000Z' }]);
    }
    if (reqUrl.pathname === '/api/conversations/conv-b/messages') {
      const tid = reqUrl.searchParams.get('threadId');
      const before = reqUrl.searchParams.get('beforeRowId');
      const all = tid === 'th-2' ? topicMsgs : [makeMessage('conv-b', 'msg_root', 1)];
      const filtered = before ? all.filter((m) => m.rowId < Number(before)) : all;
      const slice = filtered.slice(Math.max(0, filtered.length - Number(reqUrl.searchParams.get('limit') ?? 30)));
      return void ok({ messages: slice, hasMore: slice.length < filtered.length, oldestRowId: slice[0]?.rowId ?? null, newestRowId: slice[slice.length - 1]?.rowId ?? null });
    }
    if (reqUrl.pathname === '/api/conversations/conv-a/messages') {
      return void ok({ messages: [makeMessage('conv-a', 'msg_a_1', 1)], hasMore: false, oldestRowId: 1, newestRowId: 1 });
    }
    ok([]);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  class MockEventSource {
    readonly readyState = 1;
    onopen: ((ev: unknown) => void) | null = null;
    onerror: ((ev: unknown) => void) | null = null;
    constructor(_url: string) { queueMicrotask(() => this.onopen?.({})); }
    addEventListener(): void {}
    close(): void {}
  }

  const prevEs = Object.getOwnPropertyDescriptor(globalThis, 'EventSource');
  const prevWin = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const harness = createWindowHarness('/chat/conv-a');
  Object.defineProperty(globalThis, 'EventSource', { configurable: true, value: MockEventSource });
  Object.defineProperty(globalThis, 'window', { configurable: true, value: harness.win });

  const orderLog: string[] = [];
  const rejected: Array<{ reason: string; payload: unknown }> = [];
  const toasts: NotificationToastInput[] = [];
  const unregisterSink = registerNotificationToastSink((input) => toasts.push(input));
  const pendingFromRust: unknown[] = [
    { profileId: 'srv_other', notificationId: 'n_wrong_profile', conversationId: 'conv-b' },
    { profileId: 'local', notificationId: 'n_bad_url', conversationId: 'https://evil.example/x' },
    null,
    { profileId: 'local', notificationId: 'n_cold_1', conversationId: 'conv-b', threadId: 'th-2', messageId: 'msg_cold_old' },
    { profileId: 'local', notificationId: 'n_cold_1', conversationId: 'conv-b', threadId: 'th-2', messageId: 'msg_cold_old' },
  ];
  const liveListeners: Array<(event: { payload: unknown }) => void> = [];

  const desktopWin = Object.assign(harness.win, {
    __TAURI__: {
      core: {
        invoke: async <T = unknown>(cmd: string): Promise<T> => {
          orderLog.push(`invoke:${cmd}`);
          if (cmd === 'consume_pending_notification_activations') {
            const copy = pendingFromRust.splice(0, pendingFromRust.length);
            return copy as T;
          }
          return null as T;
        },
      },
      event: {
        listen: async <T = unknown>(name: string, handler: (event: { payload: T }) => void) => {
          orderLog.push(`listen:${name}`);
          if (name === DESKTOP_NOTIFICATION_ACTIVATION_EVENT) {
            liveListeners.push(handler as (event: { payload: unknown }) => void);
          }
          return () => { liveListeners.length = 0; };
        },
      },
    },
  }) as unknown as DesktopWindowLike;

  const { createDaemonStore } = await import('../src/store/daemonStore.ts');
  const store = createDaemonStore({ initialBaseUrl: baseUrl, createEventSource: (url) => new MockEventSource(url) });
  let unlisten: (() => void) | null = null;

  t.after(() => {
    unlisten?.();
    store.disconnectSse();
    unregisterSink();
    setPendingDeepLinkTarget(null);
    server.close();
    server.closeAllConnections?.();
    if (prevEs) Object.defineProperty(globalThis, 'EventSource', prevEs);
    else Reflect.deleteProperty(globalThis, 'EventSource');
    if (prevWin) Object.defineProperty(globalThis, 'window', prevWin);
    else Reflect.deleteProperty(globalThis, 'window');
  });

  unlisten = await installDesktopNotificationActivation(desktopWin, {
    store,
    getActiveProfileId: () => 'local',
    onRejected: (reason, payload) => rejected.push({ reason, payload }),
  });
  assert.ok(unlisten);
  assert.deepEqual(orderLog, [`listen:${DESKTOP_NOTIFICATION_ACTIVATION_EVENT}`]);

  // Unauthorized bootstrap fails -> must NOT drain or consume pending cold-start activation!
  await store.bootstrap();
  assert.equal(isAuthorizedProfileBootstrapReady(store.getState()), false);
  assert.equal(orderLog.includes('invoke:consume_pending_notification_activations'), false);
  assert.equal(pendingFromRust.length, 5);

  // Authorized matching-profile bootstrap succeeds -> drains once after listen and navigates!
  requireAuth = false;
  await store.bootstrap();
  const threadScope = toScopeKey('conv-b', 'th-2');
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline && !store.getState().messagesByScope[threadScope]?.some((m) => m.id === 'msg_cold_old')) {
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.equal(orderLog[0], `listen:${DESKTOP_NOTIFICATION_ACTIVATION_EVENT}`);
  assert.equal(orderLog[1], 'invoke:consume_pending_notification_activations');
  assert.equal(store.getState().activeConversationId, 'conv-b');
  assert.equal(store.getState().activeThreadId, 'th-2');
  assert.equal(harness.getPathAndSearch(), '/chat/conv-b?thread=th-2&msg=msg_cold_old');
  assert.ok(harness.getFocusCalls() >= 1);
  assert.equal(rejected.filter((r) => r.reason === 'profile_mismatch').length, 1);
  assert.equal(rejected.filter((r) => r.reason === 'invalid_target').length, 2);

  // Duplicate warm emission of already-consumed notification is ignored; warm emission for wrong profile fails closed.
  for (const fn of liveListeners) {
    fn({ payload: { profileId: 'local', notificationId: 'n_cold_1', conversationId: 'conv-a' } });
    fn({ payload: { profileId: 'srv_wrong', notificationId: 'n_warm_wrong', conversationId: 'conv-a' } });
  }
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(store.getState().activeConversationId, 'conv-b');
  assert.equal(rejected.filter((r) => r.reason === 'profile_mismatch').length, 2);
});

test('bounds queued warm activations before readiness and enforces Web/mobile no-op + desktopPortSync hook', async () => {
  assert.equal(await installDesktopNotificationActivation({}), null);
  assert.equal(
    await installDesktopNotificationActivation({
      __TAURI__: { core: {}, event: { listen: async () => () => undefined } },
      navigator: { userAgent: 'Mozilla/5.0 (Linux; Android 14)' },
    }),
    null,
  );

  let ready = false;
  const listeners = new Set<() => void>();
  const activatedIds: string[] = [];
  const liveHandlers: Array<(payload: unknown) => void> = [];
  const fakeStore = {
    getState: () => ({
      health: ready ? { ok: true as const, latestSeq: 1, uptimeMs: 1, keepDaemonAlive: false, activeSessions: 0, partnerCount: 0 } : null,
      connectionStatus: ready ? ('connected' as const) : ('offline' as const),
      activeNav: 'chat' as const,
      activeConversationId: null,
      activeThreadId: null,
      conversations: [],
      threadsByConv: {},
      messagesByScope: {},
      hasMoreOlderByScope: {},
      loadingOlderByScope: {},
      oldestRowIdByScope: {},
      openSubagentPanes: [],
    }),
    subscribe: (fn: () => void) => { listeners.add(fn); return () => listeners.delete(fn); },
    setActiveNav: () => undefined,
    selectConversation: async () => undefined,
    openThread: async () => undefined,
    closeThread: () => undefined,
    loadOlderMessages: async () => false,
  };

  const win: DesktopWindowLike = { __TAURI__: { core: {}, event: { listen: async () => () => undefined } } };
  const unlisten = await installDesktopNotificationActivation(win, {
    store: fakeStore,
    getActiveProfileId: () => 'local',
    consumePending: async () => [],
    listenActivation: async (handler) => { liveHandlers.push(handler); return () => { liveHandlers.length = 0; }; },
    activateTarget: async (notif) => { activatedIds.push(notif.id); return true; },
  });
  assert.ok(unlisten);

  for (let i = 0; i < 24; i += 1) {
    const payload: DesktopNotificationTarget = {
      profileId: 'local', notificationId: `warm_${i}`, conversationId: 'conv-1', threadId: null, messageId: null,
    };
    for (const h of liveHandlers) h(payload);
  }
  ready = true;
  for (const fn of listeners) fn();
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(activatedIds.length, MAX_PENDING_DESKTOP_ACTIVATIONS);
  assert.equal(activatedIds[0], 'warm_8');
  assert.equal(activatedIds[15], 'warm_23');
  unlisten();

  let activationInstalled = 0;
  await bootstrapWithDesktopPortSync({
    win,
    fetchDesktopStatus: async () => ({
      daemonUrl: 'http://127.0.0.1:4310', daemonStatus: 'running', managedByDesktop: true,
      keepDaemonAlive: true, workspaceRoot: null, platform: 'macos',
    }),
    getCurrentBaseUrl: () => 'http://127.0.0.1:4310',
    bootstrap: async () => undefined,
    installNotchListener: false,
    installNotchRecentSync: false,
    installDockBadgeSync: false,
    installNotificationActivation: () => { activationInstalled += 1; },
  });
  assert.equal(activationInstalled, 1);
});

function createWebNavStore(store: DaemonStore): NotificationNavigationStore {
  const cap = getDaemonStoreNavCapability(store);
  assert.ok(cap);
  return {
    getClient: cap.getClient,
    getState: store.getState,
    setState: cap.setState,
    subscribe: store.subscribe,
    loadConversationScope: cap.loadConversationScope,
    selectConversation: store.selectConversation,
    openThread: store.openThread,
    closeThread: store.closeThread,
    loadOlderMessages: store.loadOlderMessages,
  };
}

async function waitUntil(cond: () => boolean, label: string, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (cond()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error(`Timed out waiting for: ${label}`);
}

test('native adapter navigates from non-chat tabs, prevalidates before mutations, and shares guardKey/subscriptions with Web', async (t) => {
  const convA = makeConversation('conv-a', 'Alpha');
  const convB = makeConversation('conv-b', 'Beta');
  const convC = makeConversation('conv-c', 'Gamma');
  const convD = makeConversation('conv-d', 'Delta');
  const bMsgs = [makeMessage('conv-b', 'msg_b_1', 1, 'th-b')];
  const cMsgs = [makeMessage('conv-c', 'msg_c_1', 1, 'th-c')];
  const dMsgs = [makeMessage('conv-d', 'msg_d_1', 1, 'th-d')];

  let holdThreadsD = false;
  let releaseThreadsD: (() => void) | null = null;
  const server = http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
    res.writeHead(200, { 'content-type': 'application/json' });
    const ok = (data: unknown) => res.end(JSON.stringify({ ok: true, data }));
    if (reqUrl.pathname === '/api/health') return void ok({ ok: true, latestSeq: 1, uptimeMs: 1 });
    if (reqUrl.pathname === '/api/conversations') return void ok([convA, convB, convC, convD]);
    if (reqUrl.pathname === '/api/conversations/conv-b/threads') {
      return void ok([{ id: 'th-b', conversationId: 'conv-b', threadRootId: 'msg_root_b', title: 'B', createdAt: '2026-12-19T00:00:00.000Z', updatedAt: '2026-12-19T00:00:00.000Z' }]);
    }
    if (reqUrl.pathname === '/api/conversations/conv-c/threads') {
      return void ok([{ id: 'th-c', conversationId: 'conv-c', threadRootId: 'msg_root_c', title: 'C', createdAt: '2026-12-19T00:00:00.000Z', updatedAt: '2026-12-19T00:00:00.000Z' }]);
    }
    if (reqUrl.pathname === '/api/conversations/conv-d/threads') {
      if (holdThreadsD) await new Promise<void>((r) => { releaseThreadsD = r; });
      return void ok([{ id: 'th-d', conversationId: 'conv-d', threadRootId: 'msg_root_d', title: 'D', createdAt: '2026-12-19T00:00:00.000Z', updatedAt: '2026-12-19T00:00:00.000Z' }]);
    }
    if (reqUrl.pathname === '/api/conversations/conv-b/messages') {
      const msgs = reqUrl.searchParams.get('threadId') === 'th-b' ? bMsgs : [makeMessage('conv-b', 'msg_root_b', 1)];
      return void ok({ messages: msgs, hasMore: false, oldestRowId: 1, newestRowId: 1 });
    }
    if (reqUrl.pathname === '/api/conversations/conv-c/messages') {
      const msgs = reqUrl.searchParams.get('threadId') === 'th-c' ? cMsgs : [makeMessage('conv-c', 'msg_root_c', 1)];
      return void ok({ messages: msgs, hasMore: false, oldestRowId: 1, newestRowId: 1 });
    }
    if (reqUrl.pathname === '/api/conversations/conv-d/messages') {
      const msgs = reqUrl.searchParams.get('threadId') === 'th-d' ? dMsgs : [makeMessage('conv-d', 'msg_root_d', 1)];
      return void ok({ messages: msgs, hasMore: false, oldestRowId: 1, newestRowId: 1 });
    }
    if (reqUrl.pathname === '/api/conversations/conv-a/messages') {
      return void ok({ messages: [makeMessage('conv-a', 'msg_a_1', 1)], hasMore: false, oldestRowId: 1, newestRowId: 1 });
    }
    ok([]);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  class MockEventSource {
    readonly readyState = 1;
    onopen: ((ev: unknown) => void) | null = null;
    onerror: ((ev: unknown) => void) | null = null;
    constructor(_url: string) { queueMicrotask(() => this.onopen?.({})); }
    addEventListener(): void {}
    close(): void {}
  }

  const prevEs = Object.getOwnPropertyDescriptor(globalThis, 'EventSource');
  const prevWin = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const harness = createWindowHarness('/settings/general');
  Object.defineProperty(globalThis, 'EventSource', { configurable: true, value: MockEventSource });
  Object.defineProperty(globalThis, 'window', { configurable: true, value: harness.win });

  const emitNative: Array<(payload: unknown) => void> = [];
  const toasts: Array<{ kind: string; title: string; detail?: string }> = [];
  const desktopWin: DesktopWindowLike = Object.assign(harness.win, { __TAURI__: { core: {}, event: { listen: async () => () => undefined } } });
  const { createDaemonStore } = await import('../src/store/daemonStore.ts');
  const store = createDaemonStore({ initialBaseUrl: baseUrl, createEventSource: (u) => new MockEventSource(u) });
  let unlisten: (() => void) | null = null;

  t.after(() => {
    unlisten?.();
    store.disconnectSse();
    setPendingDeepLinkTarget(null);
    server.close();
    server.closeAllConnections?.();
    if (prevEs) Object.defineProperty(globalThis, 'EventSource', prevEs); else Reflect.deleteProperty(globalThis, 'EventSource');
    if (prevWin) Object.defineProperty(globalThis, 'window', prevWin); else Reflect.deleteProperty(globalThis, 'window');
  });

  await store.bootstrap();
  await store.selectConversation('conv-a');
  store.setActiveNav('settings');

  unlisten = await installDesktopNotificationActivation(desktopWin, {
    store,
    getActiveProfileId: () => 'local',
    consumePending: async () => [],
    listenActivation: async (fn) => { emitNative.push(fn); return () => { emitNative.length = 0; }; },
    onToast: (toast) => toasts.push(toast),
  });
  assert.ok(unlisten);

  // 1. Prevalidate inaccessible scope BEFORE any mutations (stays on settings + conv-a + old URL)
  emitNative[0]?.({ profileId: 'local', notificationId: 'bad_th', conversationId: 'conv-b', threadId: 'th-missing' });
  await waitUntil(() => toasts.some((item) => item.detail === 'th-missing'), 'th-missing toast');
  emitNative[0]?.({ profileId: 'local', notificationId: 'bad_msg', conversationId: 'conv-b', threadId: 'th-b', messageId: 'msg_missing' });
  await waitUntil(() => toasts.some((item) => item.detail === 'msg_missing'), 'msg_missing toast');
  assert.equal(store.getState().activeNav, 'settings');
  assert.equal(store.getState().activeConversationId, 'conv-a');
  assert.equal(store.getState().activeThreadId, null);
  assert.equal(harness.getPathAndSearch(), '/settings/general');

  // 2. Navigate from non-chat tab ('settings') -> switches to 'chat' + conv-b + th-b + msg_b_1
  emitNative[0]?.({ profileId: 'local', notificationId: 'good_from_settings', conversationId: 'conv-b', threadId: 'th-b', messageId: 'msg_b_1' });
  await waitUntil(() => store.getState().activeNav === 'chat' && store.getState().activeThreadId === 'th-b', 'settings -> chat conv-b');
  assert.equal(store.getState().activeConversationId, 'conv-b');
  assert.equal(harness.getPathAndSearch(), '/chat/conv-b?thread=th-b&msg=msg_b_1');

  // 3. Same-conversation non-chat return ('partners' on conv-b -> 'chat' on conv-b)
  store.setActiveNav('partners');
  emitNative[0]?.({ profileId: 'local', notificationId: 'same_conv_partners', conversationId: 'conv-b', threadId: 'th-b', messageId: 'msg_b_1' });
  await waitUntil(() => store.getState().activeNav === 'chat', 'partners -> chat');
  assert.equal(store.getState().activeConversationId, 'conv-b');

  // 4. Slow Desktop (conv-d) vs Fast Web (conv-c) -> shares guardKey (store.getState) so Web wins and slow Desktop aborts
  await store.selectConversation('conv-a');
  holdThreadsD = true;
  emitNative[0]?.({ profileId: 'local', notificationId: 'slow_desktop_1', conversationId: 'conv-d', threadId: 'th-d', messageId: 'msg_d_1' });
  await waitUntil(() => Boolean(releaseThreadsD), 'slow desktop conv-d threads held');
  const webWon = await activateNotificationTarget(
    { id: 'fast_web_1', kind: 'partner_reply', title: 'Fast', body: 'Web', conversationId: 'conv-c', threadId: 'th-c', messageId: 'msg_c_1', createdAt: '' },
    { store: createWebNavStore(store), win: harness.win, onToast: (item) => toasts.push(item), guardKey: store.getState },
  );
  assert.equal(webWon, true);
  holdThreadsD = false;
  (releaseThreadsD as (() => void) | null)?.();
  releaseThreadsD = null;
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(store.getState().activeConversationId, 'conv-c');
  assert.equal(store.getState().activeThreadId, 'th-c');

  // 5. Slow Web (conv-d) vs Fast Desktop (conv-c) -> Desktop wins and slow Web aborts
  await store.selectConversation('conv-a');
  holdThreadsD = true;
  const slowWebPromise = activateNotificationTarget(
    { id: 'slow_web_2', kind: 'partner_reply', title: 'Slow', body: 'Web', conversationId: 'conv-d', threadId: 'th-d', messageId: 'msg_d_1', createdAt: '' },
    { store: createWebNavStore(store), win: harness.win, onToast: (item) => toasts.push(item), guardKey: store.getState },
  );
  await waitUntil(() => Boolean(releaseThreadsD), 'slow web conv-d threads held');
  emitNative[0]?.({ profileId: 'local', notificationId: 'fast_desktop_2', conversationId: 'conv-c', threadId: 'th-c', messageId: 'msg_c_1' });
  await waitUntil(() => store.getState().activeConversationId === 'conv-c', 'fast desktop wins');
  holdThreadsD = false;
  (releaseThreadsD as (() => void) | null)?.();
  releaseThreadsD = null;
  assert.equal(await slowWebPromise, false);
  assert.equal(store.getState().activeConversationId, 'conv-c');

  // 6. Slow Desktop aborted via store.subscribe when user manually navigates away
  await store.selectConversation('conv-a');
  holdThreadsD = true;
  emitNative[0]?.({ profileId: 'local', notificationId: 'slow_desktop_manual', conversationId: 'conv-d', threadId: 'th-d', messageId: 'msg_d_1' });
  await waitUntil(() => Boolean(releaseThreadsD), 'slow desktop manual abort held');
  await store.selectConversation('conv-c');
  holdThreadsD = false;
  (releaseThreadsD as (() => void) | null)?.();
  releaseThreadsD = null;
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(store.getState().activeConversationId, 'conv-c');
});

test('blocks premature consumption during profile swap until authorized daemon URL/profile/client match and resumes safely', async (t) => {
  const convLocal = makeConversation('conv-local', 'Local Chat');
  const convRemoteMain = makeConversation('conv-remote-main', 'Remote Main');
  const convRemoteTarget = makeConversation('conv-remote-target', 'Remote Target');
  let requireRemoteAuth = true;

  const makeServer = (convs: ConversationRecord[], isRemote: boolean) => http.createServer((req, res) => {
    const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (isRemote && requireRemoteAuth && reqUrl.pathname === '/api/conversations') {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: { code: 'UNAUTHORIZED', message: 'Auth required' } }));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    const ok = (data: unknown) => res.end(JSON.stringify({ ok: true, data }));
    if (reqUrl.pathname === '/api/health') return void ok({ ok: true, latestSeq: 1, uptimeMs: 1 });
    if (reqUrl.pathname === '/api/conversations') return void ok(convs);
    const thMatch = /^\/api\/conversations\/([^/]+)\/threads$/.exec(reqUrl.pathname);
    if (thMatch) {
      const cid = decodeURIComponent(thMatch[1]!);
      if (cid === 'conv-remote-target') {
        return void ok([{ id: 'th-r', conversationId: cid, threadRootId: 'msg_root_r', title: 'R', createdAt: '2026-12-19T00:00:00.000Z', updatedAt: '2026-12-19T00:00:00.000Z' }]);
      }
      return void ok([]);
    }
    const msgMatch = /^\/api\/conversations\/([^/]+)\/messages$/.exec(reqUrl.pathname);
    if (msgMatch) {
      const cid = decodeURIComponent(msgMatch[1]!);
      const tid = reqUrl.searchParams.get('threadId');
      return void ok({ messages: [makeMessage(cid, `msg_${cid}`, 1, tid)], hasMore: false, oldestRowId: 1, newestRowId: 1 });
    }
    ok([]);
  });

  const sLocal = makeServer([convLocal], false);
  const sRemote = makeServer([convRemoteMain, convRemoteTarget], true);
  await new Promise<void>((r) => sLocal.listen(0, '127.0.0.1', r));
  await new Promise<void>((r) => sRemote.listen(0, '127.0.0.1', r));
  const localUrl = `http://127.0.0.1:${(sLocal.address() as AddressInfo).port}`;
  const remoteUrl = `http://127.0.0.1:${(sRemote.address() as AddressInfo).port}`;

  class MockEventSource {
    readonly readyState = 1;
    onopen: ((ev: unknown) => void) | null = null;
    onerror: ((ev: unknown) => void) | null = null;
    constructor(_url: string) { queueMicrotask(() => this.onopen?.({})); }
    addEventListener(): void {}
    close(): void {}
  }

  const prevEs = Object.getOwnPropertyDescriptor(globalThis, 'EventSource');
  const prevWin = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const harness = createWindowHarness('/chat/conv-local');
  Object.defineProperty(globalThis, 'EventSource', { configurable: true, value: MockEventSource });
  Object.defineProperty(globalThis, 'window', { configurable: true, value: harness.win });

  const profilesStore = createServerProfilesStore(null);
  const remoteProfile = profilesStore.addProfile({ id: 'srv_remote', name: 'Remote', url: remoteUrl });
  const pendingFromRust: unknown[] = [];
  let drainCount = 0;
  const rejected: Array<{ reason: string; payload: unknown }> = [];
  const emitNative: Array<(payload: unknown) => void> = [];
  const desktopWin: DesktopWindowLike = Object.assign(harness.win, { __TAURI__: { core: {}, event: { listen: async () => () => undefined } } });
  const { createDaemonStore } = await import('../src/store/daemonStore.ts');
  const store = createDaemonStore({ initialBaseUrl: localUrl, createEventSource: (u) => new MockEventSource(u) });
  let unlisten: (() => void) | null = null;

  t.after(() => {
    unlisten?.();
    store.disconnectSse();
    setPendingDeepLinkTarget(null);
    sLocal.close(); sLocal.closeAllConnections?.();
    sRemote.close(); sRemote.closeAllConnections?.();
    if (prevEs) Object.defineProperty(globalThis, 'EventSource', prevEs); else Reflect.deleteProperty(globalThis, 'EventSource');
    if (prevWin) Object.defineProperty(globalThis, 'window', prevWin); else Reflect.deleteProperty(globalThis, 'window');
  });

  await store.bootstrap();
  unlisten = await installDesktopNotificationActivation(desktopWin, {
    store,
    profilesStore,
    consumePending: async () => {
      drainCount += 1;
      return pendingFromRust.splice(0, pendingFromRust.length);
    },
    listenActivation: async (fn) => { emitNative.push(fn); return () => { emitNative.length = 0; }; },
    onRejected: (reason, payload) => rejected.push({ reason, payload }),
  });
  assert.ok(unlisten);
  assert.equal(drainCount, 1);

  // Direction 1: profilesStore swaps to srv_remote BEFORE daemonStore switches URL/auth
  profilesStore.setActiveServerId(remoteProfile.id);
  pendingFromRust.push({ profileId: remoteProfile.id, notificationId: 'n_swap_pending', conversationId: 'conv-remote-target', threadId: 'th-r', messageId: 'msg_conv-remote-target' });
  emitNative[0]?.({ profileId: remoteProfile.id, notificationId: 'n_swap_warm', conversationId: 'conv-remote-target', threadId: 'th-r', messageId: 'msg_conv-remote-target' });
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(drainCount, 1);
  assert.equal(pendingFromRust.length, 1);
  assert.equal(rejected.length, 0);
  assert.equal(store.getState().activeConversationId, 'conv-local');

  // Unauthorized bootstrap on remoteUrl still blocks consumption
  await store.setDaemonBaseUrl(remoteUrl);
  assert.equal(drainCount, 1);
  assert.equal(pendingFromRust.length, 1);

  // Authorized bootstrap on remoteUrl -> resumes, drains, and navigates to target!
  requireRemoteAuth = false;
  await store.bootstrap();
  await waitUntil(() => store.getState().activeConversationId === 'conv-remote-target' && store.getState().activeThreadId === 'th-r', 'resume remote target after auth');
  assert.equal(drainCount, 2);
  assert.equal(pendingFromRust.length, 0);
  assert.equal(rejected.length, 0);

  // Direction 2: daemonStore connects to remoteUrl while profilesStore is back on 'local', then profilesStore.subscribe resumes
  profilesStore.setActiveServerId('local');
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(drainCount, 2);
  await store.setDaemonBaseUrl(localUrl);
  await waitUntil(() => store.getState().activeConversationId === 'conv-local', 'back to local');
  assert.equal(drainCount, 3);

  await store.setDaemonBaseUrl(remoteUrl);
  await waitUntil(() => store.getState().connectionStatus === 'connected' && store.getState().activeConversationId === 'conv-remote-main', 'connected to remote main while profile still local');
  emitNative[0]?.({ profileId: remoteProfile.id, notificationId: 'n_profile_sub_resume', conversationId: 'conv-remote-target', threadId: 'th-r', messageId: 'msg_conv-remote-target' });
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(drainCount, 3);
  assert.equal(rejected.length, 0);
  assert.equal(store.getState().activeConversationId, 'conv-remote-main');

  profilesStore.setActiveServerId(remoteProfile.id);
  await waitUntil(() => store.getState().activeConversationId === 'conv-remote-target' && store.getState().activeThreadId === 'th-r', 'profilesStore.subscribe resumes');
  assert.equal(drainCount, 4);

  // Direct readiness unit assertions: client/daemon URL mismatch, empty daemon URL, non-loopback local
  const readyHealth = { ok: true as const, latestSeq: 1, keepDaemonAlive: false, activeSessions: 0, partnerCount: 0 };
  assert.equal(isDesktopNotificationActivationReady({
    state: { health: readyHealth, connectionStatus: 'connected', daemonBaseUrl: remoteUrl },
    clientBaseUrl: localUrl,
    activeProfileId: remoteProfile.id,
    profilesState: profilesStore.getState(),
    enforceProfileRecord: true,
  }), false);
  assert.equal(isDesktopNotificationActivationReady({
    state: { health: readyHealth, connectionStatus: 'connected', daemonBaseUrl: '' },
    clientBaseUrl: '',
    activeProfileId: 'local',
  }), false);
  assert.equal(isDesktopNotificationActivationReady({
    state: { health: readyHealth, connectionStatus: 'connected', daemonBaseUrl: 'https://remote.example' },
    clientBaseUrl: 'https://remote.example',
    activeProfileId: 'local',
  }), false);
});

function isFunctionLikeNode(node: ts.Node): boolean {
  return ts.isFunctionDeclaration(node) || ts.isArrowFunction(node) || ts.isFunctionExpression(node) || ts.isMethodDeclaration(node);
}

function computeCyclomaticComplexity(fnNode: ts.Node): number {
  let cc = 1;
  const visit = (child: ts.Node): void => {
    if (child !== fnNode && isFunctionLikeNode(child)) return;
    if (
      ts.isIfStatement(child) || ts.isConditionalExpression(child) || ts.isForStatement(child) ||
      ts.isForInStatement(child) || ts.isForOfStatement(child) || ts.isWhileStatement(child) ||
      ts.isDoStatement(child) || ts.isCaseClause(child) || ts.isCatchClause(child) ||
      (ts.isBinaryExpression(child) && (
        child.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken ||
        child.operatorToken.kind === ts.SyntaxKind.BarBarToken ||
        child.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken
      ))
    ) { cc += 1; }
    ts.forEachChild(child, visit);
  };
  ts.forEachChild(fnNode, visit);
  return cc;
}

test('owned Web activation files obey <=500L (<=170L desktopPortSync), <=50L functions, CC<=10, erasableSyntaxOnly, zero .tsx, and D7', () => {
  const checks = [
    { rel: 'packages/web-ui/src/utils/desktopNotificationActivation.ts', maxLines: 500 },
    { rel: 'packages/web-ui/src/utils/desktopNotificationReadiness.ts', maxLines: 500 },
    { rel: 'packages/web-ui/src/utils/notificationDispatcher.ts', maxLines: 500 },
    { rel: 'packages/web-ui/src/utils/desktopPortSync.ts', maxLines: 170 },
  ];
  for (const { rel, maxLines } of checks) {
    const content = fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
    const homeMarker = ['', 'Users', ''].join('/');
    assert.equal(content.includes(homeMarker), false, `${rel} contains D7 path`);
    const lines = content.split(/\r?\n/);
    const count = content.endsWith('\n') ? lines.length - 1 : lines.length;
    assert.ok(count <= maxLines, `${rel} exceeds ${maxLines} lines (${count})`);
    assert.equal(/\.tsx['"]/.test(content), false, `${rel} must not import .tsx`);
    const sf = ts.createSourceFile(rel, content, ts.ScriptTarget.ES2022, true, ts.ScriptKind.TS);
    const check = (node: ts.Node): void => {
      assert.notEqual(node.kind, ts.SyntaxKind.EnumDeclaration, `${rel} uses enum`);
      if (isFunctionLikeNode(node)) {
        const start = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line;
        const end = sf.getLineAndCharacterOfPosition(node.getEnd()).line;
        assert.ok(end - start + 1 <= 50, `${rel} function >50L at line ${start + 1}`);
        assert.ok(computeCyclomaticComplexity(node) <= 10, `${rel} function CC>10 at line ${start + 1}`);
      }
      ts.forEachChild(node, check);
    };
    ts.forEachChild(sf, check);
  }
});
