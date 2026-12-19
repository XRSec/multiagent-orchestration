/**
 * Purpose: Unit, SSR, and D7 compliance tests for Track T73 Part B dual-layer notifications in @multiagent/web-ui.
 * Context: Covers notificationPreferences, notificationDispatcher (Layer 1/2a/2b), daemonState reducer, and NotificationSettingsCard SSR.
 * Exports/Usage: Executed via `node --test packages/web-ui/tests/t73-dual-layer-notifications-ui.test.ts`.
 * Prerequisites: Node >= 22.18.0, typescript, react, react-dom/server.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { applyStreamEnvelope, createInitialDaemonState } from '../src/store/daemonState.ts';
import type { DaemonStreamEnvelope, NotificationKind, NotificationRecord } from '../src/types/index.ts';
import {
  bindTabUnreadTitleAutoClear,
  clearTabUnreadTitle,
  dispatchNotificationForStreamEnvelope,
  incrementTabUnreadTitle,
  registerNotificationToastSink,
  type BrowserNotificationLike,
  type NotificationDocumentLike,
  type NotificationToastInput,
  type NotificationWindowLike,
} from '../src/utils/notificationDispatcher.ts';
import {
  NOTIFICATION_PREFS_STORAGE_KEY,
  postTestNotification,
  readNotificationEnabled,
  subscribeNotificationPrefs,
  writeNotificationEnabled,
} from '../src/utils/notificationPreferences.ts';

const WEB_UI_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

let tsxHooksRegistered = false;
function ensureTsxHooks(): void {
  if (tsxHooksRegistered) return;
  tsxHooksRegistered = true;
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier.endsWith('.css')) return { url: 'stub:css', shortCircuit: true };
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (url === 'stub:css') return { format: 'module', source: 'export default {};', shortCircuit: true };
      if (url.startsWith('file://') && url.endsWith('.tsx')) {
        const source = fs.readFileSync(fileURLToPath(url), 'utf8');
        const out = ts.transpileModule(source, {
          compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
          fileName: fileURLToPath(url),
        });
        return { format: 'module', source: out.outputText, shortCircuit: true };
      }
      return nextLoad(url, context);
    },
  });
}

function createFakeStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() { return map.size; },
    clear() { map.clear(); },
    getItem(key) { return map.get(key) ?? null; },
    key(index) { return Array.from(map.keys())[index] ?? null; },
    removeItem(key) { map.delete(key); },
    setItem(key, value) { map.set(key, value); },
  };
}

function makeNotification(overrides: Partial<NotificationRecord> = {}): NotificationRecord {
  return {
    id: 'notif_1',
    kind: 'partner_reply',
    title: 'Alpha',
    body: 'Completed the task.',
    conversationId: 'conv-1',
    threadId: null,
    createdAt: '2026-12-09T04:00:00.000Z',
    ...overrides,
  };
}

function makeNotificationEnvelope(
  notification: NotificationRecord,
  isReplay = false,
): DaemonStreamEnvelope {
  return {
    seq: 42,
    conversationId: notification.conversationId,
    threadId: notification.threadId ?? null,
    timestamp: notification.createdAt,
    isReplay,
    payload: { type: 'notification', notification },
  };
}

function createEventTargetDoc(initialTitle = 'MBot', focused = true): {
  doc: NotificationDocumentLike;
  emit: (event: string) => void;
} {
  const listeners = new Map<string, Array<() => void>>();
  const doc: NotificationDocumentLike = {
    title: initialTitle,
    hidden: !focused,
    visibilityState: focused ? 'visible' : 'hidden',
    hasFocus: () => focused,
    addEventListener(type, fn) {
      const list = listeners.get(type) ?? [];
      list.push(fn);
      listeners.set(type, list);
    },
  };
  return {
    doc,
    emit(event) {
      for (const fn of listeners.get(event) ?? []) fn();
    },
  };
}

function createEventTargetWin(extra: Partial<NotificationWindowLike> = {}): {
  win: NotificationWindowLike;
  emit: (event: string) => void;
} {
  const listeners = new Map<string, Array<() => void>>();
  const win: NotificationWindowLike = {
    addEventListener(type, fn) {
      const list = listeners.get(type) ?? [];
      list.push(fn);
      listeners.set(type, list);
    },
    ...extra,
  };
  return {
    win,
    emit(event) {
      for (const fn of listeners.get(event) ?? []) fn();
    },
  };
}

test('dispatchNotificationForStreamEnvelope skips replay, non-notification, and disabled states', async () => {
  const toasts: NotificationToastInput[] = [];
  const docObj = createEventTargetDoc('MBot', false);
  const envReplay = makeNotificationEnvelope(makeNotification(), true);

  assert.equal(await dispatchNotificationForStreamEnvelope(envReplay, {}, { win: null, doc: docObj.doc, enabled: true, onToast: (t) => toasts.push(t) }), false);
  assert.equal(docObj.doc.title, 'MBot');
  assert.equal(toasts.length, 0);

  const nonNotifEnv: DaemonStreamEnvelope = {
    seq: 43,
    timestamp: '2026-12-09T04:00:01.000Z',
    payload: { type: 'conversation_deleted', conversationId: 'conv-1' },
  };
  assert.equal(await dispatchNotificationForStreamEnvelope(nonNotifEnv, {}, { win: null, doc: docObj.doc, enabled: true }), false);

  const liveEnv = makeNotificationEnvelope(makeNotification());
  assert.equal(await dispatchNotificationForStreamEnvelope(liveEnv, {}, { win: null, doc: docObj.doc, enabled: false, onToast: (t) => toasts.push(t) }), false);
  assert.equal(docObj.doc.title, 'MBot');
  assert.equal(toasts.length, 0);
});

test('dispatchNotificationForStreamEnvelope suppresses non-system only when focused on exact target conversation', async () => {
  const toasts: NotificationToastInput[] = [];
  const focusedDoc = createEventTargetDoc('MBot', true).doc;
  const partnerEnv = makeNotificationEnvelope(makeNotification({ kind: 'partner_reply', conversationId: 'conv-1' }));

  // Focused on conv-1 -> suppressed
  const suppressed = await dispatchNotificationForStreamEnvelope(
    partnerEnv,
    { activeConversationId: 'conv-1', isSettingsOpen: false },
    { win: {}, doc: focusedDoc, enabled: true, onToast: (t) => toasts.push(t) },
  );
  assert.equal(suppressed, false);
  assert.equal(toasts.length, 0);

  // Focused on conv-2 -> delivered
  const diffConv = await dispatchNotificationForStreamEnvelope(
    partnerEnv,
    { activeConversationId: 'conv-2', isSettingsOpen: false },
    { win: {}, doc: focusedDoc, enabled: true, onToast: (t) => toasts.push(t) },
  );
  assert.equal(diffConv, true);
  assert.equal(toasts.length, 1);

  // Settings open while conv-1 selected -> delivered
  const settingsOpen = await dispatchNotificationForStreamEnvelope(
    partnerEnv,
    { activeConversationId: 'conv-1', isSettingsOpen: true },
    { win: {}, doc: focusedDoc, enabled: true, onToast: (t) => toasts.push(t) },
  );
  assert.equal(settingsOpen, true);
  assert.equal(toasts.length, 2);

  // Unfocused -> delivered
  const unfocusedDoc = createEventTargetDoc('MBot', false).doc;
  const unfocused = await dispatchNotificationForStreamEnvelope(
    partnerEnv,
    { activeConversationId: 'conv-1', isSettingsOpen: false },
    { win: {}, doc: unfocusedDoc, enabled: true, onToast: (t) => toasts.push(t) },
  );
  assert.equal(unfocused, true);

  // System notification always delivered even when focused on conv-1
  const systemEnv = makeNotificationEnvelope(makeNotification({ kind: 'system', conversationId: 'conv-1', title: 'MBot 测试通知' }));
  const sysDelivered = await dispatchNotificationForStreamEnvelope(
    systemEnv,
    { activeConversationId: 'conv-1', isSettingsOpen: false },
    { win: {}, doc: focusedDoc, enabled: true, onToast: (t) => toasts.push(t) },
  );
  assert.equal(sysDelivered, true);
  assert.equal(toasts.length, 3);
});

test('Layer 1 routes to Tauri show_notch_notification + show_native_notification without in-app sound when native succeeds', async () => {
  const invoked: Array<{ command: string; args?: Record<string, unknown> }> = [];
  const soundTones: string[] = [];
  const win: NotificationWindowLike = {
    __TAURI__: {
      core: {
        invoke: async <T = unknown>(command: string, args?: Record<string, unknown>) => {
          invoked.push({ command, args });
          return undefined as T;
        },
      },
    },
  };
  const doc = createEventTargetDoc('MBot', false).doc;
  const env = makeNotificationEnvelope(
    makeNotification({ title: 'Desktop Title', body: 'Desktop Body', conversationId: 'conv-1', threadId: 'th-2' }),
  );

  const delivered = await dispatchNotificationForStreamEnvelope(
    env,
    {},
    { win, doc, enabled: true, onPlaySound: (tone) => { soundTones.push(tone); } },
  );
  assert.equal(delivered, true);
  assert.deepEqual(invoked, [
    {
      command: 'show_notch_notification',
      args: {
        kind: 'partner_reply',
        title: 'Desktop Title',
        body: 'Desktop Body',
        conversationId: 'conv-1',
        threadId: 'th-2',
      },
    },
    {
      command: 'show_native_notification',
      args: {
        title: 'Desktop Title',
        body: 'Desktop Body',
        target: {
          profileId: 'local',
          notificationId: 'notif_1',
          conversationId: 'conv-1',
          threadId: 'th-2',
          messageId: null,
        },
      },
    },
  ]);
  assert.equal(invoked.some((entry) => entry.command === 'play_notification_sound'), false);
  assert.equal(soundTones.length, 0);
  assert.equal(doc.title, 'MBot');

  // No target or invalid deepLink -> omits target without leaking URLs or secrets
  invoked.length = 0;
  const noTargetEnv = makeNotificationEnvelope(
    makeNotification({ id: 'notif_sys', kind: 'system', title: 'Sys', body: 'No target', conversationId: undefined, threadId: null }),
  );
  assert.equal(await dispatchNotificationForStreamEnvelope(noTargetEnv, { profileId: 'srv_1' }, { win, doc, enabled: true }), true);
  assert.deepEqual(invoked[1], { command: 'show_native_notification', args: { title: 'Sys', body: 'No target' } });

  invoked.length = 0;
  const badLinkEnv = makeNotificationEnvelope(
    makeNotification({ id: 'notif_bad', title: 'Bad', body: 'Evil link', conversationId: 'conv-1', deepLink: 'https://evil.example/steal?token=1' }),
  );
  assert.equal(await dispatchNotificationForStreamEnvelope(badLinkEnv, { profileId: 'srv_1' }, { win, doc, enabled: true }), true);
  assert.deepEqual(invoked[1], { command: 'show_native_notification', args: { title: 'Bad', body: 'Evil link' } });
});

test('Layer 1 falls back to in-app toast and differentiated sound when Desktop show_native_notification returns false', async () => {
  const toasts: Array<{ kind: string; title: string; detail?: string }> = [];
  const invoked: Array<{ command: string; args?: Record<string, unknown> }> = [];
  const win: NotificationWindowLike = {
    __TAURI__: {
      core: {
        invoke: async <T = unknown>(command: string, args?: Record<string, unknown>) => {
          invoked.push({ command, args });
          if (command === 'show_native_notification') return false as T;
          return true as T;
        },
      },
    },
  };
  const doc = createEventTargetDoc('MBot', false).doc;
  const cases: Array<{ kind: NotificationKind; expectedTone: 'done' | 'confirm' | 'error' }> = [
    { kind: 'partner_reply', expectedTone: 'done' },
    { kind: 'permission_request', expectedTone: 'confirm' },
    { kind: 'turn_error', expectedTone: 'error' },
  ];

  for (const [index, testCase] of cases.entries()) {
    invoked.length = 0;
    const env = makeNotificationEnvelope(
      makeNotification({ id: `n_${index}`, kind: testCase.kind, title: `Dev Title ${index}`, body: 'Dev Body' }),
    );
    const delivered = await dispatchNotificationForStreamEnvelope(
      env,
      {},
      { win, doc, enabled: true, onToast: (t) => toasts.push(t) },
    );
    assert.equal(delivered, true);
    assert.ok(invoked.some((c) => c.command === 'show_notch_notification'));
    assert.ok(invoked.some((c) => c.command === 'show_native_notification'));
    assert.deepEqual(
      invoked.filter((c) => c.command === 'play_notification_sound'),
      [{ command: 'play_notification_sound', args: { tone: testCase.expectedTone } }],
    );
  }
  assert.equal(toasts.length, 3);
  assert.equal(toasts[0]?.title, 'Dev Title 0');
  assert.equal(toasts[0]?.detail, 'Dev Body');
  assert.equal(doc.title, '(3) MBot');
});

test('Layer 2a routes to Web Notification API with tag dedupe and click focus/navigation', async () => {
  const created: Array<{ title: string; options?: { body?: string; tag?: string }; instance: BrowserNotificationLike }> = [];
  let closed = false;
  let focused = false;
  const navigated: Array<{ cid: string; tid: string | null | undefined }> = [];

  class FakeBrowserNotification implements BrowserNotificationLike {
    static permission = 'granted';
    onclick: ((event?: unknown) => void) | null = null;
    constructor(title: string, options?: { body?: string; tag?: string }) {
      created.push({ title, options, instance: this });
    }
    close() {
      closed = true;
    }
  }

  const soundTones: string[] = [];
  const win: NotificationWindowLike = {
    Notification: FakeBrowserNotification,
    focus: () => { focused = true; },
  };
  const doc = createEventTargetDoc('MBot', false).doc;
  const env = makeNotificationEnvelope(
    makeNotification({ id: 'notif_abc', title: 'Alpha', body: 'Ready for review', conversationId: 'conv-99', threadId: 'th-7' }),
  );

  const delivered = await dispatchNotificationForStreamEnvelope(
    env,
    { onNavigateConversation: (cid, tid) => navigated.push({ cid, tid }) },
    { win, doc, enabled: true, onPlaySound: (tone) => { soundTones.push(tone); } },
  );

  assert.equal(delivered, true);
  assert.equal(soundTones.length, 0);
  assert.equal(created.length, 1);
  assert.equal(created[0]?.title, 'Alpha');
  assert.deepEqual(created[0]?.options, { body: 'Ready for review', tag: 'notif_abc' });

  created[0]?.instance.onclick?.();
  assert.equal(focused, true);
  assert.equal(closed, true);
  assert.deepEqual(navigated, [{ cid: 'conv-99', tid: 'th-7' }]);
});

test('Layer 2b falls back to tab title badge and toast sink when Notification API is unavailable or ungranted', async () => {
  const toasts: NotificationToastInput[] = [];
  const unregister = registerNotificationToastSink((input) => toasts.push(input));
  try {
    const soundTones: string[] = [];
    let audioCtxCreated = 0;
    class UnusedWebAudio {
      currentTime = 0;
      destination = {};
      constructor() { audioCtxCreated += 1; }
      createOscillator() {
        return { frequency: { setValueAtTime() {} }, connect() {}, start() {}, stop() {} };
      }
      createGain() {
        return { gain: { setValueAtTime() {}, exponentialRampToValueAtTime() {} }, connect() {} };
      }
    }
    const winHarness = createEventTargetWin({ isSecureContext: false, AudioContext: UnusedWebAudio });
    const docHarness = createEventTargetDoc('MBot', true);

    const errEnv = makeNotificationEnvelope(makeNotification({ id: 'n1', kind: 'turn_error', conversationId: 'conv-other', title: 'Alpha 异常', body: 'Timeout' }));
    const permEnv = makeNotificationEnvelope(makeNotification({ id: 'n2', kind: 'permission_request', conversationId: 'conv-other', title: 'MBot 权限确认', body: 'run_command' }));

    assert.equal(await dispatchNotificationForStreamEnvelope(errEnv, { activeConversationId: 'conv-1' }, { win: winHarness.win, doc: docHarness.doc, enabled: true, onPlaySound: (t) => { soundTones.push(t); } }), true);
    assert.equal(docHarness.doc.title, '(1) MBot');

    assert.equal(await dispatchNotificationForStreamEnvelope(permEnv, { activeConversationId: 'conv-1' }, { win: winHarness.win, doc: docHarness.doc, enabled: true }), true);
    assert.equal(docHarness.doc.title, '(2) MBot');
    assert.equal(soundTones.length, 0);
    assert.equal(audioCtxCreated, 0);

    assert.deepEqual(toasts, [
      { kind: 'error', title: 'Alpha 异常', detail: 'Timeout' },
      { kind: 'warning', title: 'MBot 权限确认', detail: 'run_command' },
    ]);

    // Auto-clear on window focus
    winHarness.emit('focus');
    assert.equal(docHarness.doc.title, 'MBot');

    // Also test visibilitychange auto-clear and prefix stripping
    const doc2 = createEventTargetDoc('(5) MBot', false);
    bindTabUnreadTitleAutoClear(null, doc2.doc);
    incrementTabUnreadTitle(doc2.doc);
    assert.equal(doc2.doc.title, '(1) MBot');
    doc2.doc.hidden = false;
    doc2.doc.visibilityState = 'visible';
    doc2.emit('visibilitychange');
    assert.equal(doc2.doc.title, 'MBot');
    clearTabUnreadTitle(doc2.doc);
    assert.equal(doc2.doc.title, 'MBot');
  } finally {
    unregister();
  }
});

test('notificationPreferences persists under mbot.notifications.v1 and postTestNotification posts POST /api/notifications', async () => {
  const storage = createFakeStorage();
  assert.equal(readNotificationEnabled(storage), true);

  let subCalls = 0;
  const unsub = subscribeNotificationPrefs(() => { subCalls += 1; });
  writeNotificationEnabled(false, storage);
  assert.equal(readNotificationEnabled(storage), false);
  assert.equal(storage.getItem(NOTIFICATION_PREFS_STORAGE_KEY), JSON.stringify({ enabled: false }));
  assert.equal(subCalls, 1);
  writeNotificationEnabled(true, storage);
  unsub();

  const requests: Array<{ url: string; init?: RequestInit }> = [];
  const sampleRecord: NotificationRecord = makeNotification({ kind: 'system', title: 'MBot 测试通知', body: '双层通知通道已就绪（后端统一调度）。' });
  const fakeFetch: typeof globalThis.fetch = async (input, init) => {
    requests.push({ url: String(input), init });
    return new Response(JSON.stringify({ ok: true, data: { published: true, notification: sampleRecord } }), { status: 200 });
  };

  const result = await postTestNotification('http://127.0.0.1:4310/', { authHeader: 'Bearer secret-token', fetchImpl: fakeFetch });
  assert.equal(result.published, true);
  assert.equal(result.notification?.id, sampleRecord.id);
  assert.equal(requests.length, 1);
  assert.equal(requests[0]?.url, 'http://127.0.0.1:4310/api/notifications');
  assert.equal(requests[0]?.init?.method, 'POST');
  assert.equal(requests[0]?.init?.credentials, 'include');
  const headers = requests[0]?.init?.headers as Headers;
  assert.equal(headers.get('Authorization'), 'Bearer secret-token');
  assert.equal(headers.get('Content-Type'), 'application/json');
  assert.deepEqual(JSON.parse(String(requests[0]?.init?.body)), {
    kind: 'system',
    title: 'MBot 测试通知',
    body: '双层通知通道已就绪（后端统一调度）。',
  });

  const errorFetch: typeof globalThis.fetch = async () =>
    new Response(JSON.stringify({ ok: false, error: { code: 'UNAUTHORIZED', message: 'Auth required' } }), { status: 401 });
  await assert.rejects(() => postTestNotification('http://127.0.0.1:4310', { fetchImpl: errorFetch }), /Auth required/);
});

test('daemonState applyStreamEnvelope accepts notification envelopes and advances latestSeq', () => {
  const initial = createInitialDaemonState();
  const env = makeNotificationEnvelope(makeNotification({ kind: 'routine' as NotificationKind }));
  const next = applyStreamEnvelope(initial, env);
  assert.equal(next.latestSeq, 42);
  assert.equal(next.conversations, initial.conversations);
});

test('NotificationSettingsCard and GeneralSettingsSection SSR render toggle, test button, and permission badges', async () => {
  ensureTsxHooks();
  const { NotificationSettingsCard, resolveBrowserNotificationState } = await import('../src/features/settings/NotificationSettingsCard.tsx');
  const { GeneralSettingsSection } = await import('../src/features/settings/GeneralSettingsSection.tsx');

  class GrantedNotification { static permission = 'granted'; }
  assert.equal(resolveBrowserNotificationState({ __TAURI__: { core: {} } }), 'desktop');
  assert.equal(resolveBrowserNotificationState({ isSecureContext: false }), 'http_fallback');
  assert.equal(resolveBrowserNotificationState({ isSecureContext: true, Notification: GrantedNotification as never }), 'granted');

  const grantedHtml = renderToStaticMarkup(React.createElement(NotificationSettingsCard, { browserStateOverride: 'granted' }));
  assert.match(grantedHtml, /data-testid="notification-settings-card"/);
  assert.match(grantedHtml, /data-testid="notification-enabled-switch"/);
  assert.match(grantedHtml, /data-testid="notification-test-btn"/);
  assert.match(grantedHtml, /已授权/);
  assert.doesNotMatch(grantedHtml, /notification-notch-switch/);

  const httpHtml = renderToStaticMarkup(React.createElement(NotificationSettingsCard, { browserStateOverride: 'http_fallback' }));
  assert.match(httpHtml, /纯 HTTP 降级模式/);
  assert.doesNotMatch(httpHtml, /notification-notch-switch/);

  const defaultHtml = renderToStaticMarkup(React.createElement(NotificationSettingsCard, { browserStateOverride: 'default' }));
  assert.match(defaultHtml, /未授权/);
  assert.match(defaultHtml, /授权浏览器通知/);
  assert.doesNotMatch(defaultHtml, /notification-notch-switch/);

  const deniedHtml = renderToStaticMarkup(React.createElement(NotificationSettingsCard, { browserStateOverride: 'denied' }));
  assert.match(deniedHtml, /已拦截/);
  assert.doesNotMatch(deniedHtml, /notification-notch-switch/);

  const desktopHtml = renderToStaticMarkup(React.createElement(NotificationSettingsCard, { browserStateOverride: 'desktop' }));
  assert.doesNotMatch(desktopHtml, /notification-permission-badge/);
  assert.match(desktopHtml, /data-testid="notification-notch-switch"/);
  assert.match(desktopHtml, /macOS 刘海灵动岛/);

  const generalHtml = renderToStaticMarkup(React.createElement(GeneralSettingsSection));
  assert.match(generalHtml, /data-testid="notification-settings-card"/);
});

test('D7 compliance and budget audit on Track T73 web-ui files', () => {
  const nonTestFiles = [
    'src/utils/notificationPreferences.ts',
    'src/utils/notificationSound.ts',
    'src/utils/notificationDispatcher.ts',
    'src/components/ui/ToastContainer.tsx',
    'src/store/daemonState.ts',
    'src/store/daemonSse.ts',
    'src/features/settings/NotificationSettingsCard.tsx',
    'src/features/settings/GeneralSettingsSection.tsx',
  ];
  for (const rel of nonTestFiles) {
    const content = fs.readFileSync(path.join(WEB_UI_ROOT, rel), 'utf8');
    const homeMarker = ['', 'Users', ''].join('/');
    assert.equal(content.includes(homeMarker), false, `${rel} must not contain machine-specific home paths`);
    const lines = content.trimEnd().split('\n').length;
    assert.ok(lines <= 500, `${rel} must stay <= 500 lines (got ${lines})`);
  }

  for (const zeroTsxRel of [
    'src/utils/notificationPreferences.ts',
    'src/utils/notificationSound.ts',
    'src/utils/notificationDispatcher.ts',
  ]) {
    const content = fs.readFileSync(path.join(WEB_UI_ROOT, zeroTsxRel), 'utf8');
    assert.equal(/\.tsx['"]/.test(content), false, `${zeroTsxRel} must have zero .tsx imports`);
  }
});
