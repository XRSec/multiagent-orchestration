/**
 * Purpose: Unit, SSE integration, SSR markup, security, and AST-budget tests for A-154 notification activation.
 * Context: Verifies thread-aware suppression, untrusted URL rejection, toast/browser click guards, canonical A-152 navigation, thread/message reveal, and inaccessible feedback.
 * Exports/Usage: Executed via `node --test --test-timeout=60000 packages/web-ui/tests/notification-click-navigation.test.ts`.
 * Prerequisites: node:test, node:assert/strict, node:fs, node:http, node:module, node:net, node:path, typescript, react, react-dom/server.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import { registerHooks } from 'node:module';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ts from 'typescript';
import {
  toScopeKey,
  type ChatMessageRecord,
  type ConversationRecord,
  type DaemonStreamEnvelope,
  type NotificationRecord,
  type TopicThreadRecord,
} from '../src/types/index.ts';
import {
  getPendingDeepLinkTarget,
  setPendingDeepLinkTarget,
} from '../src/utils/deepLinks.ts';
import {
  dispatchNotificationForStreamEnvelope,
  registerNotificationToastSink,
  type BrowserNotificationLike,
  type NotificationDocumentLike,
  type NotificationToastInput,
  type NotificationWindowLike,
} from '../src/utils/notificationDispatcher.ts';
import {
  getDaemonStoreNavCapability,
  type DaemonState,
  type DaemonStore,
} from '../src/store/daemonStore.ts';
import {
  activateNotificationTarget,
  buildNotificationCanonicalUrl,
  resolveNotificationNavigationTarget,
  type NotificationNavigationStore,
} from '../src/utils/notificationNavigation.ts';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const WEB_UI_ROOT = path.resolve(TEST_DIR, '..');
const REPO_ROOT = path.resolve(WEB_UI_ROOT, '..', '..');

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
    updatedAt: '2026-12-19T00:00:00.000Z',
  };
}

function makeMessage(
  convId: string,
  id: string,
  rowId: number,
  content: string,
  threadId: string | null = null,
): ChatMessageRecord {
  return {
    id,
    rowId,
    streamSeq: rowId,
    conversationId: convId,
    threadId,
    senderKind: 'partner',
    senderId: 'alpha',
    content,
    mentions: [],
    createdAt: '2026-12-19T00:00:00.000Z',
  };
}

function makeThread(convId: string, id: string, title: string): TopicThreadRecord {
  return {
    id,
    conversationId: convId,
    threadRootId: `root-${id}`,
    title,
    createdAt: '2026-12-19T00:00:00.000Z',
    updatedAt: '2026-12-19T00:00:00.000Z',
  };
}

function makeNotification(overrides: Partial<NotificationRecord> = {}): NotificationRecord {
  return {
    id: 'notif_1',
    kind: 'partner_reply',
    title: 'Alpha',
    body: 'Reply arrived',
    conversationId: 'conv-1',
    threadId: null,
    createdAt: '2026-12-19T00:00:00.000Z',
    ...overrides,
  };
}

function makeEnvelope(notification: NotificationRecord, seq = 10): DaemonStreamEnvelope {
  return {
    seq,
    conversationId: notification.conversationId,
    threadId: notification.threadId ?? null,
    timestamp: notification.createdAt,
    isReplay: false,
    payload: { type: 'notification', notification },
  };
}

function createWindowHarness(initialUrl: string) {
  let current = new URL(initialUrl, 'http://127.0.0.1:15173');
  const pushedUrls: string[] = [];
  let focusCalls = 0;
  const listeners = new Map<string, Set<() => void>>();
  const win = {
    focus: () => { focusCalls += 1; },
    location: {
      get pathname() { return current.pathname; },
      get search() { return current.search; },
      get origin() { return current.origin; },
    },
    history: {
      state: null as unknown,
      pushState(_state: unknown, _title: string, url?: string | URL | null) {
        if (url !== undefined && url !== null) {
          pushedUrls.push(String(url));
          current = new URL(String(url), current.href);
        }
      },
      replaceState(_state: unknown, _title: string, url?: string | URL | null) {
        if (url !== undefined && url !== null) {
          current = new URL(String(url), current.href);
        }
      },
    },
    addEventListener(type: string, fn: () => void) {
      let set = listeners.get(type);
      if (!set) { set = new Set(); listeners.set(type, set); }
      set.add(fn);
    },
    removeEventListener(type: string, fn: () => void) {
      listeners.get(type)?.delete(fn);
    },
    dispatchEvent(event: Event) {
      for (const fn of listeners.get(event.type) ?? []) fn();
      return true;
    },
  };
  return {
    win,
    pushedUrls,
    getFocusCalls: () => focusCalls,
    getPathAndSearch: () => `${current.pathname}${current.search}`,
  };
}

test('suppresses only exact same focused chat + thread and preserves inert system toasts without target', async () => {
  const focusedDoc: NotificationDocumentLike = {
    title: 'MBot',
    hidden: false,
    visibilityState: 'visible',
    hasFocus: () => true,
  };
  const delivered: NotificationToastInput[] = [];
  const win: NotificationWindowLike = { isSecureContext: false };

  const rootNotif = makeEnvelope(makeNotification({ id: 'n-root', conversationId: 'conv-1', threadId: null }), 1);
  const thread1Notif = makeEnvelope(makeNotification({ id: 'n-th1', conversationId: 'conv-1', threadId: 'th-1' }), 2);
  const thread2Notif = makeEnvelope(makeNotification({ id: 'n-th2', conversationId: 'conv-1', threadId: 'th-2' }), 3);
  const sysNoTarget = makeEnvelope(makeNotification({ id: 'n-sys', kind: 'system', conversationId: undefined, threadId: undefined }), 4);

  const onActivateNotification = () => undefined;

  // Focused on conv-1 root -> root suppressed, thread-1 delivered & activatable
  assert.equal(await dispatchNotificationForStreamEnvelope(rootNotif, { activeConversationId: 'conv-1', activeThreadId: null, onActivateNotification }, { win, doc: focusedDoc, enabled: true, onToast: (t) => delivered.push(t) }), false);
  assert.equal(await dispatchNotificationForStreamEnvelope(thread1Notif, { activeConversationId: 'conv-1', activeThreadId: null, onActivateNotification }, { win, doc: focusedDoc, enabled: true, onToast: (t) => delivered.push(t) }), true);
  assert.equal(typeof delivered[0]?.onActivate, 'function');

  // Focused on conv-1 th-1 -> th-1 suppressed, root & th-2 delivered
  assert.equal(await dispatchNotificationForStreamEnvelope(thread1Notif, { activeConversationId: 'conv-1', activeThreadId: 'th-1', onActivateNotification }, { win, doc: focusedDoc, enabled: true, onToast: (t) => delivered.push(t) }), false);
  assert.equal(await dispatchNotificationForStreamEnvelope(rootNotif, { activeConversationId: 'conv-1', activeThreadId: 'th-1', onActivateNotification }, { win, doc: focusedDoc, enabled: true, onToast: (t) => delivered.push(t) }), true);
  assert.equal(await dispatchNotificationForStreamEnvelope(thread2Notif, { activeConversationId: 'conv-1', activeThreadId: 'th-1', onActivateNotification }, { win, doc: focusedDoc, enabled: true, onToast: (t) => delivered.push(t) }), true);

  // System notification without target -> delivered but inert (no onActivate)
  assert.equal(await dispatchNotificationForStreamEnvelope(sysNoTarget, { activeConversationId: 'conv-1', activeThreadId: null, onActivateNotification }, { win, doc: focusedDoc, enabled: true, onToast: (t) => delivered.push(t) }), true);
  assert.equal(delivered.length, 4);
  assert.equal(delivered[3]?.onActivate, undefined);
});

test('rejects untrusted URLs and accepts canonical/same-origin internal workbench deepLinks', async () => {
  const untrustedCases: NotificationRecord[] = [
    makeNotification({ conversationId: undefined, deepLink: 'https://evil.example/chat/conv-1' }),
    makeNotification({ conversationId: 'conv-1', deepLink: 'https://evil.example/chat/conv-1' }),
    makeNotification({ conversationId: 'conv-1', deepLink: 'javascript:alert(1)' }),
    makeNotification({ conversationId: 'conv-1', deepLink: 'data:text/html,<script>1</script>' }),
    makeNotification({ conversationId: 'conv-1', deepLink: '//evil.example/chat/conv-1' }),
    makeNotification({ conversationId: undefined, deepLink: 'mbot://avatar/icon' }),
    makeNotification({ conversationId: undefined, deepLink: 'mbot://invite/secret-token' }),
    makeNotification({ conversationId: 'conv-1', deepLink: '?conv=conv-2' }),
    makeNotification({ conversationId: 'conv-1', deepLink: '/chat/conv-1\n' }),
  ];

  const harness = createWindowHarness('/chat/conv-1');
  const toasts: Array<{ kind: string; title: string; detail?: string }> = [];
  const fakeStore = {
    getState: () => ({
      activeNav: 'chat' as const,
      activeConversationId: 'conv-1',
      activeThreadId: null,
      conversations: [makeConversation('conv-1', 'Conv 1'), makeConversation('conv-2', 'Conv 2')],
      threadsByConv: {},
      messagesByScope: {},
      hasMoreOlderByScope: {},
      loadingOlderByScope: {},
      oldestRowIdByScope: {},
      connectionStatus: 'connected' as const,
      openSubagentPanes: [],
    }),
    setState: () => undefined,
    loadConversationScope: async () => undefined,
  };

  for (const bad of untrustedCases) {
    assert.equal(resolveNotificationNavigationTarget(bad, 'http://127.0.0.1:15173'), null);
    const ok = await activateNotificationTarget(bad, {
      store: fakeStore,
      win: harness.win,
      onToast: (t) => toasts.push(t),
    });
    assert.equal(ok, false);
  }
  assert.equal(harness.pushedUrls.length, 0);
  assert.equal(harness.getPathAndSearch(), '/chat/conv-1');
  assert.equal(toasts.length, untrustedCases.length);

  // Trusted variants
  const rel = resolveNotificationNavigationTarget(
    makeNotification({ conversationId: 'conv-2', threadId: 'th-7', messageId: 'm-9', deepLink: '?conv=conv-2&thread=th-7' }),
    'http://127.0.0.1:15173',
  );
  assert.deepEqual(rel && buildNotificationCanonicalUrl(rel), '/chat/conv-2?thread=th-7&msg=m-9');

  const proto = resolveNotificationNavigationTarget(
    makeNotification({ conversationId: undefined, threadId: undefined, deepLink: 'mbot://chat/conv-2?thread=th-3&msg=m-12' }),
    'http://127.0.0.1:15173',
  );
  assert.deepEqual(proto && buildNotificationCanonicalUrl(proto), '/chat/conv-2?thread=th-3&msg=m-12');

  const sameOrigin = resolveNotificationNavigationTarget(
    makeNotification({ conversationId: undefined, threadId: undefined, deepLink: 'http://127.0.0.1:15173/chat/conv-2?msg=m-15' }),
    'http://127.0.0.1:15173',
  );
  assert.deepEqual(sameOrigin && buildNotificationCanonicalUrl(sameOrigin), '/chat/conv-2?msg=m-15');
});

test('Toast store and SSR markup keep generic toasts inert, isolate close/action siblings, and guard repeated activations', async () => {
  ensureTsxHooks();
  const { Toast, activateToast, clearAllToasts, dismissToast, getToastSnapshot, pauseToastAutoDismiss, resumeToastAutoDismiss, showToast } = await import('../src/components/ui/Toast.tsx');
  clearAllToasts();

  let genericCalls = 0;
  const genericId = showToast({ kind: 'success', title: 'Saved locally', detail: 'No action bound' });
  const genericItem = getToastSnapshot().find((t) => t.id === genericId);
  assert.ok(genericItem);
  assert.equal(activateToast(genericId), false);
  const genericHtml = renderToStaticMarkup(React.createElement(Toast, { item: genericItem }));
  assert.doesNotMatch(genericHtml, /data-toast-activatable/);
  assert.doesNotMatch(genericHtml, /toast-activate-btn/);
  assert.match(genericHtml, /mbot-toast__content--static/);

  // Timer pause/resume preserved
  pauseToastAutoDismiss(genericId);
  resumeToastAutoDismiss(genericId);
  dismissToast(genericId);

  let activeCalls = 0;
  let actionCalls = 0;
  const activeId = showToast({
    kind: 'info',
    title: 'Alpha replied',
    detail: 'Check thread reply',
    action: { label: 'Mark read', onClick: () => { actionCalls += 1; } },
    onActivate: () => { activeCalls += 1; },
  });
  const activeItem = getToastSnapshot().find((t) => t.id === activeId);
  assert.ok(activeItem);
  const activeHtml = renderToStaticMarkup(React.createElement(Toast, { item: activeItem }));
  assert.match(activeHtml, /data-toast-activatable="true"/);
  assert.match(activeHtml, /data-testid="toast-activate-btn"/);
  // Ensure independent sibling buttons (not nested inside each other)
  assert.match(activeHtml, /<\/button><button type="button" class="mbot-toast__action"/);
  assert.match(activeHtml, /<\/button><button type="button" class="mbot-toast__close"/);

  // Double activation fires once and marks exiting
  assert.equal(activateToast(activeId), true);
  assert.equal(activateToast(activeId), false);
  assert.equal(activeCalls, 1);
  assert.equal(actionCalls, 0);
  assert.equal(genericCalls, 0);

  // Close-without-activate test
  let closeTargetCalls = 0;
  const closeId = showToast({ kind: 'info', title: 'Dismiss me', onActivate: () => { closeTargetCalls += 1; } });
  dismissToast(closeId);
  assert.equal(activateToast(closeId), false);
  assert.equal(closeTargetCalls, 0);
  clearAllToasts();
});

test('Browser Notification onclick guards double click and SSE end-to-end routes to thread + older message reveal + missing target feedback', async (t) => {
  ensureTsxHooks();
  const convA = makeConversation('conv-a', 'Source Chat');
  const convB = makeConversation('conv-b', 'Target Chat');
  const thread2 = makeThread('conv-b', 'th-2', 'Deep Topic');
  const rootMsgsB = [makeMessage('conv-b', 'msg_b_latest', 1, 'Root msg')];
  const threadMsgsB: ChatMessageRecord[] = [];
  for (let i = 1; i <= 50; i += 1) {
    threadMsgsB.push(makeMessage('conv-b', i === 5 ? 'msg_target_old' : `msg_th_${i}`, i, `Thread reply ${i}`, 'th-2'));
  }

  const server = http.createServer((req, res) => {
    const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
    res.setHeader('content-type', 'application/json');
    const ok = (data: unknown) => res.end(JSON.stringify({ ok: true, data }));
    if (reqUrl.pathname === '/api/health') return ok({ ok: true, latestSeq: 1, uptimeMs: 1 });
    if (reqUrl.pathname === '/api/conversations') return ok([convA, convB]);
    if (reqUrl.pathname === '/api/conversations/conv-b/threads') return ok([thread2]);
    if (/^\/api\/conversations\/[^/]+\/(threads|handoffs|queued|managed-harnesses|active-turns)$/.test(reqUrl.pathname)) return ok([]);
    if (reqUrl.pathname === '/api/conversations/conv-b/messages') {
      const tid = reqUrl.searchParams.get('threadId');
      const source = tid === 'th-2' ? threadMsgsB : tid ? [] : rootMsgsB;
      const limit = Number(reqUrl.searchParams.get('limit') ?? 30);
      const before = reqUrl.searchParams.get('beforeRowId');
      const filtered = before ? source.filter((m) => m.rowId < Number(before)) : source;
      const slice = filtered.slice(Math.max(0, filtered.length - limit));
      return ok({ messages: slice, hasMore: slice.length < filtered.length, oldestRowId: slice[0]?.rowId ?? null, newestRowId: slice[slice.length - 1]?.rowId ?? null });
    }
    if (reqUrl.pathname === '/api/conversations/conv-a/messages') {
      return ok({ messages: [makeMessage('conv-a', 'msg_a_1', 1, 'Source')], hasMore: false, oldestRowId: 1, newestRowId: 1 });
    }
    return ok([]);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const createdNotices: Array<{ instance: BrowserNotificationLike; closed: boolean }> = [];
  class FakeBrowserNotification implements BrowserNotificationLike {
    static permission = 'granted';
    onclick: ((event?: unknown) => void) | null = null;
    readonly #entry: { instance: BrowserNotificationLike; closed: boolean };
    constructor(_title: string, _options?: { body?: string; tag?: string }) {
      this.#entry = { instance: this, closed: false };
      createdNotices.push(this.#entry);
    }
    close() {
      this.#entry.closed = true;
    }
  }

  class MockEventSource {
    readonly readyState = 1;
    onopen: ((ev: unknown) => void) | null = null;
    onerror: ((ev: unknown) => void) | null = null;
    readonly listeners = new Map<string, Array<(ev: MessageEvent<string>) => void>>();
    constructor(_url: string) {
      sources.push(this);
      queueMicrotask(() => this.onopen?.({}));
    }
    addEventListener(type: string, fn: (ev: MessageEvent<string>) => void) {
      const list = this.listeners.get(type) ?? [];
      list.push(fn);
      this.listeners.set(type, list);
    }
    emit(type: string, data: unknown) {
      const ev = { data: JSON.stringify(data) } as MessageEvent<string>;
      for (const fn of this.listeners.get(type) ?? []) fn(ev);
    }
    close() { /* no-op */ }
  }
  const sources: MockEventSource[] = [];

  const prevEs = Object.getOwnPropertyDescriptor(globalThis, 'EventSource');
  const prevWin = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const prevDoc = Object.getOwnPropertyDescriptor(globalThis, 'document');
  const harness = createWindowHarness('/chat/conv-a');
  (harness.win as unknown as NotificationWindowLike).Notification = FakeBrowserNotification;
  Object.defineProperty(globalThis, 'EventSource', { configurable: true, value: MockEventSource });
  Object.defineProperty(globalThis, 'window', { configurable: true, value: harness.win });
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    value: { title: 'MBot', hidden: false, visibilityState: 'visible', hasFocus: () => true, addEventListener() {}, removeEventListener() {} },
  });

  const capturedToasts: NotificationToastInput[] = [];
  const unregisterSink = registerNotificationToastSink((input) => capturedToasts.push(input));
  const { createDaemonStore } = await import('../src/store/daemonStore.ts');
  const store = createDaemonStore({ initialBaseUrl: baseUrl, createEventSource: (url) => new MockEventSource(url) });

  t.after(() => {
    store.disconnectSse();
    unregisterSink();
    setPendingDeepLinkTarget(null);
    server.close();
    server.closeAllConnections?.();
    if (prevEs) Object.defineProperty(globalThis, 'EventSource', prevEs);
    else Reflect.deleteProperty(globalThis, 'EventSource');
    if (prevWin) Object.defineProperty(globalThis, 'window', prevWin);
    else Reflect.deleteProperty(globalThis, 'window');
    if (prevDoc) Object.defineProperty(globalThis, 'document', prevDoc);
    else Reflect.deleteProperty(globalThis, 'document');
  });

  await store.bootstrap();
  await store.selectConversation('conv-a');
  const lastEs = sources[sources.length - 1];
  assert.ok(lastEs);

  // 1. Desktop Web Notification click -> switches to convB + th-2 + paginates msg_target_old
  const notifTarget = makeNotification({
    id: 'notif-th2-old',
    conversationId: 'conv-b',
    threadId: 'th-2',
    messageId: 'msg_target_old',
    deepLink: '?conv=conv-b&thread=th-2&msg=msg_target_old',
  });
  lastEs.emit('notification', makeEnvelope(notifTarget, 2));
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(createdNotices.length, 1);

  // Double-click notice: focus & close once, navigate to conv-b thread th-2
  createdNotices[0]?.instance.onclick?.();
  createdNotices[0]?.instance.onclick?.();
  const threadScope = toScopeKey('conv-b', 'th-2');
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline && !store.getState().messagesByScope[threadScope]?.some((m) => m.id === 'msg_target_old')) {
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.equal(createdNotices[0]?.closed, true);
  assert.equal(harness.getFocusCalls(), 1);
  assert.equal(store.getState().activeConversationId, 'conv-b');
  assert.equal(store.getState().activeThreadId, 'th-2');
  assert.equal(harness.getPathAndSearch(), '/chat/conv-b?thread=th-2&msg=msg_target_old');
  assert.equal(getPendingDeepLinkTarget()?.msgId, 'msg_target_old');
  setPendingDeepLinkTarget(null);

  // 2. HTTP/Mobile fallback when Notification API unavailable -> missing message validates before mutation & preserves state
  (harness.win as unknown as NotificationWindowLike).Notification = null;
  const missingMsgNotif = makeNotification({
    id: 'notif-missing-msg',
    conversationId: 'conv-b',
    threadId: null,
    messageId: 'msg_does_not_exist',
  });
  lastEs.emit('notification', makeEnvelope(missingMsgNotif, 3));
  await new Promise((r) => setTimeout(r, 40));
  const fallbackToast = capturedToasts.find((item) => item.title === 'Alpha' && typeof item.onActivate === 'function');
  assert.ok(fallbackToast?.onActivate);
  fallbackToast.onActivate();

  const warnDeadline = Date.now() + 3000;
  while (Date.now() < warnDeadline && !capturedToasts.some((item) => item.kind === 'warning' && item.detail === 'msg_does_not_exist')) {
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.ok(capturedToasts.some((item) => item.kind === 'warning' && item.detail === 'msg_does_not_exist'));
  assert.equal(store.getState().activeThreadId, 'th-2');
  assert.equal(harness.getPathAndSearch(), '/chat/conv-b?thread=th-2&msg=msg_target_old');

  // 3. Missing thread validates before mutation, emits warning toast, and keeps activeThreadId unchanged
  const missingThreadNotif = makeNotification({
    id: 'notif-missing-thread',
    conversationId: 'conv-b',
    threadId: 'th-missing',
  });
  lastEs.emit('notification', makeEnvelope(missingThreadNotif, 4));
  await new Promise((r) => setTimeout(r, 40));
  const threadWarnToast = capturedToasts.filter((item) => item.title === 'Alpha' && typeof item.onActivate === 'function').at(-1);
  assert.ok(threadWarnToast?.onActivate);
  threadWarnToast.onActivate();

  const thWarnDeadline = Date.now() + 3000;
  while (Date.now() < thWarnDeadline && !capturedToasts.some((item) => item.kind === 'warning' && item.detail === 'th-missing')) {
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.ok(capturedToasts.some((item) => item.kind === 'warning' && item.detail === 'th-missing'));
  assert.equal(store.getState().activeThreadId, 'th-2');
});

test('rejects conflicting anchors, malformed encoding/control chars, and non-chat URLs', () => {
  const rejected: NotificationRecord[] = [
    makeNotification({ conversationId: 'conv-1', threadId: 'th-1', deepLink: '?conv=conv-1&thread=th-2' }),
    makeNotification({ conversationId: 'conv-1', threadId: null, deepLink: '?conv=conv-1&thread=th-2' }),
    makeNotification({ conversationId: 'conv-1', messageId: 'm-1', deepLink: '?conv=conv-1&msg=m-2' }),
    makeNotification({ conversationId: undefined, deepLink: '/chat/conv-1?conv=conv-2' }),
    makeNotification({ conversationId: undefined, deepLink: '/chat/conv-1/extra' }),
    makeNotification({ conversationId: undefined, deepLink: '/chat/%E0%A4%A' }),
    makeNotification({ conversationId: undefined, deepLink: '?conv=conv-1&msg=m-1%0a' }),
    makeNotification({ conversationId: undefined, deepLink: '/chat/conv-1#frag' }),
    makeNotification({ conversationId: undefined, deepLink: '?conv=conv-1&thread=th-1&thread=th-2' }),
    makeNotification({ conversationId: undefined, deepLink: '?conv=conv-1&subagent=tc-1&run=run-1' }),
    makeNotification({ conversationId: undefined, deepLink: '?conv=conv-1&pair=secret' }),
    makeNotification({ conversationId: undefined, deepLink: '?conv=conv-1&shell=switcher' }),
    makeNotification({ conversationId: undefined, deepLink: '/' }),
    makeNotification({ conversationId: undefined, deepLink: '/settings/general' }),
    makeNotification({ conversationId: undefined, deepLink: '/partners' }),
    makeNotification({ conversationId: undefined, deepLink: 'http://127.0.0.1:15173/settings/daemon' }),
    makeNotification({ conversationId: undefined, deepLink: 'http://user:pass@127.0.0.1:15173/chat/conv-1' }),
    makeNotification({ conversationId: undefined, deepLink: 'mbot://open' }),
    makeNotification({ conversationId: undefined, deepLink: 'mbot://settings/general' }),
    makeNotification({ conversationId: '   ', deepLink: '/chat/conv-1' }),
    makeNotification({ conversationId: 'conv-1', threadId: '\n' }),
  ];
  for (const item of rejected) {
    assert.equal(resolveNotificationNavigationTarget(item, 'http://127.0.0.1:15173'), null, `Expected rejection for ${JSON.stringify(item)}`);
  }
});

interface DeferredGate {
  hold: boolean;
  wait(): Promise<void>;
  release(): void;
}

function createDeferredGate(): DeferredGate {
  let resolver: (() => void) | null = null;
  const gate: DeferredGate = {
    hold: false,
    wait: () => new Promise<void>((resolve) => { resolver = resolve; }),
    release: () => { gate.hold = false; resolver?.(); resolver = null; },
  };
  return gate;
}

function createDaemonNavStoreFixture(store: DaemonStore): NotificationNavigationStore {
  const cap = getDaemonStoreNavCapability(store);
  assert.ok(cap, 'Expected DaemonStore navigation capability');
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

test('prevents slow A from overriding B, respects manual back nav, waits for concurrent older fetch, and isolates per-profile dedupe + old toast', async (t) => {
  const convA = makeConversation('conv-a', 'Conv A');
  const convB = makeConversation('conv-b', 'Conv B');
  const convC = makeConversation('conv-c', 'Conv C');
  const threadB = makeThread('conv-b', 'th-b', 'Thread B');
  const threadC = makeThread('conv-c', 'th-c', 'Thread C');
  const bMsgs = Array.from({ length: 40 }, (_, i) => makeMessage('conv-b', i === 2 ? 'msg_b_old' : `msg_b_${i + 1}`, i + 1, `B ${i + 1}`, 'th-b'));
  const cMsgs = [makeMessage('conv-c', 'msg_c_1', 1, 'C msg', 'th-c')];

  const slowBGate = createDeferredGate();
  const slowOlderGate = createDeferredGate();
  let failThreadB = false;

  const makeApiServer = (convs: ConversationRecord[]) => http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
    res.setHeader('content-type', 'application/json');
    const ok = (data: unknown) => res.end(JSON.stringify({ ok: true, data }));
    if (reqUrl.pathname === '/api/health') return ok({ ok: true, latestSeq: 1, uptimeMs: 1 });
    if (reqUrl.pathname === '/api/conversations') return ok(convs);
    if (reqUrl.pathname === '/api/conversations/conv-b/threads') {
      if (slowBGate.hold) await slowBGate.wait();
      if (failThreadB) { res.statusCode = 403; return res.end(JSON.stringify({ ok: false, error: { code: 'FORBIDDEN', message: 'Revoked' } })); }
      return ok([threadB]);
    }
    if (reqUrl.pathname === '/api/conversations/conv-c/threads') return ok([threadC]);
    if (reqUrl.pathname === '/api/conversations/conv-b/messages') {
      const tid = reqUrl.searchParams.get('threadId');
      const src = tid === 'th-b' ? bMsgs : [];
      const limit = Number(reqUrl.searchParams.get('limit') ?? 30);
      const before = reqUrl.searchParams.get('beforeRowId');
      if (before && slowOlderGate.hold) await slowOlderGate.wait();
      const filtered = before ? src.filter((m) => m.rowId < Number(before)) : src;
      const slice = filtered.slice(Math.max(0, filtered.length - limit));
      return ok({ messages: slice, hasMore: slice.length < filtered.length, oldestRowId: slice[0]?.rowId ?? null, newestRowId: slice[slice.length - 1]?.rowId ?? null });
    }
    if (reqUrl.pathname === '/api/conversations/conv-c/messages') {
      const tid = reqUrl.searchParams.get('threadId');
      return ok({ messages: tid === 'th-c' ? cMsgs : [], hasMore: false, oldestRowId: 1, newestRowId: 1 });
    }
    return ok([]);
  });

  const s1 = makeApiServer([convA, convB, convC]);
  const s2 = makeApiServer([makeConversation('conv-p2', 'Profile 2'), makeConversation('conv-p2-other', 'Profile 2 Other')]);
  await new Promise<void>((r) => s1.listen(0, '127.0.0.1', r));
  await new Promise<void>((r) => s2.listen(0, '127.0.0.1', r));
  const url1 = `http://127.0.0.1:${(s1.address() as AddressInfo).port}`;
  const url2 = `http://127.0.0.1:${(s2.address() as AddressInfo).port}`;

  class MockEs {
    readonly readyState = 1;
    onopen: ((ev: unknown) => void) | null = null;
    onerror: ((ev: unknown) => void) | null = null;
    readonly listeners = new Map<string, Array<(ev: MessageEvent<string>) => void>>();
    constructor() { sources.push(this); queueMicrotask(() => this.onopen?.({})); }
    addEventListener(type: string, fn: (ev: MessageEvent<string>) => void) {
      const arr = this.listeners.get(type) ?? []; arr.push(fn); this.listeners.set(type, arr);
    }
    emit(type: string, data: unknown) {
      const ev = { data: JSON.stringify(data) } as MessageEvent<string>;
      for (const fn of this.listeners.get(type) ?? []) fn(ev);
    }
    close() {}
  }
  const sources: MockEs[] = [];
  const prevEs = Object.getOwnPropertyDescriptor(globalThis, 'EventSource');
  const prevWin = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const prevDoc = Object.getOwnPropertyDescriptor(globalThis, 'document');
  const harness = createWindowHarness('/chat/conv-a');
  Object.defineProperty(globalThis, 'EventSource', { configurable: true, value: MockEs });
  Object.defineProperty(globalThis, 'window', { configurable: true, value: harness.win });
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    value: { title: 'MBot', hidden: false, visibilityState: 'visible', hasFocus: () => true, addEventListener() {}, removeEventListener() {} },
  });

  const toasts: NotificationToastInput[] = [];
  const unreg = registerNotificationToastSink((input) => toasts.push(input));
  const { createDaemonStore } = await import('../src/store/daemonStore.ts');
  const store = createDaemonStore({ initialBaseUrl: url1, createEventSource: () => new MockEs() });

  t.after(() => {
    store.disconnectSse();
    unreg();
    setPendingDeepLinkTarget(null);
    s1.close(); s1.closeAllConnections?.();
    s2.close(); s2.closeAllConnections?.();
    if (prevEs) Object.defineProperty(globalThis, 'EventSource', prevEs); else Reflect.deleteProperty(globalThis, 'EventSource');
    if (prevWin) Object.defineProperty(globalThis, 'window', prevWin); else Reflect.deleteProperty(globalThis, 'window');
    if (prevDoc) Object.defineProperty(globalThis, 'document', prevDoc); else Reflect.deleteProperty(globalThis, 'document');
  });

  await store.bootstrap();
  await store.selectConversation('conv-a');
  const es1 = sources.at(-1)!;

  // 1. Same SSE seq with distinct IDs -> both delivered; duplicate ID -> deduped
  es1.emit('notification', makeEnvelope(makeNotification({ id: 'same-seq-1', conversationId: 'conv-b', threadId: 'th-b', messageId: 'msg_b_old' }), 55));
  es1.emit('notification', makeEnvelope(makeNotification({ id: 'same-seq-2', conversationId: 'conv-c', threadId: 'th-c', messageId: 'msg_c_1' }), 55));
  es1.emit('notification', makeEnvelope(makeNotification({ id: 'same-seq-1', conversationId: 'conv-b', threadId: 'th-b', messageId: 'msg_b_old' }), 55));
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(toasts.length, 2);

  // 2. Slow A vs fast B -> slow A does NOT override B or clear B's pending deep link
  slowBGate.hold = true;
  const slowToast = toasts[0]!;
  const fastToast = toasts[1]!;
  const slowPromise = Promise.resolve(slowToast.onActivate?.());
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(store.getState().activeConversationId, 'conv-a');
  fastToast.onActivate?.();
  while (store.getState().activeConversationId !== 'conv-c') await new Promise((r) => setTimeout(r, 10));
  assert.equal(getPendingDeepLinkTarget()?.msgId, 'msg_c_1');
  assert.equal(harness.getPathAndSearch(), '/chat/conv-c?thread=th-c&msg=msg_c_1');

  slowBGate.release();
  await slowPromise;
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(store.getState().activeConversationId, 'conv-c');
  assert.equal(store.getState().activeThreadId, 'th-c');
  assert.equal(getPendingDeepLinkTarget()?.msgId, 'msg_c_1');
  assert.equal(harness.getPathAndSearch(), '/chat/conv-c?thread=th-c&msg=msg_c_1');

  // 3. Manual back navigation (popstate) while slow A is in flight cancels slow A
  setPendingDeepLinkTarget(null);
  await store.selectConversation('conv-a');
  slowBGate.hold = true;
  es1.emit('notification', makeEnvelope(makeNotification({ id: 'slow-back-a', conversationId: 'conv-b', threadId: 'th-b', messageId: 'msg_b_old' }), 56));
  await new Promise((r) => setTimeout(r, 30));
  const slowBackToast = toasts.at(-1)!;
  slowBackToast.onActivate?.();
  await new Promise((r) => setTimeout(r, 20));
  harness.win.history.replaceState(null, '', '/chat/conv-a');
  harness.win.dispatchEvent(new Event('popstate'));
  slowBGate.release();
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(store.getState().activeConversationId, 'conv-a');
  assert.equal(harness.getPathAndSearch(), '/chat/conv-a');

  // 4. Revoked scope mid-flight (conversation_deleted) + 403 thread -> aborts before mutation via real SSE path
  await store.selectConversation('conv-a');
  slowBGate.hold = true;
  es1.emit('notification', makeEnvelope(makeNotification({ id: 'revoked-midflight', conversationId: 'conv-b', threadId: 'th-b', messageId: 'msg_b_old' }), 58));
  await new Promise((r) => setTimeout(r, 30));
  const revokedToast = toasts.at(-1)!;
  const revokedPromise = Promise.resolve(revokedToast.onActivate?.());
  await new Promise((r) => setTimeout(r, 20));
  es1.emit('conversation_deleted', {
    seq: 59,
    conversationId: 'conv-b',
    threadId: null,
    timestamp: '2026-12-19T00:00:00.000Z',
    isReplay: false,
    payload: { type: 'conversation_deleted', conversationId: 'conv-b' },
  });
  await new Promise((r) => setTimeout(r, 20));
  slowBGate.release();
  await revokedPromise;
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(store.getState().activeConversationId, 'conv-a');

  // Restore conv-b via SSE upsert and test 403 thread error via real SSE path
  es1.emit('conversation_upserted', {
    seq: 60,
    conversationId: 'conv-b',
    threadId: null,
    timestamp: '2026-12-19T00:00:00.000Z',
    isReplay: false,
    payload: { type: 'conversation_upserted', conversation: convB },
  });
  await new Promise((r) => setTimeout(r, 20));
  slowBGate.hold = false;
  failThreadB = true;
  es1.emit('notification', makeEnvelope(makeNotification({ id: 'forbidden-th', conversationId: 'conv-b', threadId: 'th-b' }), 61));
  await new Promise((r) => setTimeout(r, 30));
  const forbiddenToast = toasts.at(-1)!;
  forbiddenToast.onActivate?.();
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(store.getState().activeConversationId, 'conv-a');
  failThreadB = false;

  // 5. Concurrent older page fetch -> waits instead of prematurely failing
  await store.openThread('conv-b', 'th-b');
  slowOlderGate.hold = true;
  const olderLoadPromise = store.loadOlderMessages('conv-b', 'th-b');
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(store.getState().loadingOlderByScope[toScopeKey('conv-b', 'th-b')], true);
  setTimeout(() => { slowOlderGate.hold = false; slowOlderGate.release(); }, 40);
  const concurrentOk = await activateNotificationTarget(
    makeNotification({ id: 'concurrent-old', conversationId: 'conv-b', threadId: 'th-b', messageId: 'msg_b_old' }),
    { store: createDaemonNavStoreFixture(store), win: harness.win, onToast: (item) => toasts.push(item), guardKey: store.getState },
  );
  await olderLoadPromise;
  assert.equal(concurrentOk, true);
  assert.equal(getPendingDeepLinkTarget()?.msgId, 'msg_b_old');
  setPendingDeepLinkTarget(null);

  // 6. Profile/client switch -> old toast from Profile 1 rejected, same notification ID accepted on Profile 2
  es1.emit('notification', makeEnvelope(makeNotification({ id: 'cross-profile-id', conversationId: 'conv-b', threadId: 'th-b', messageId: 'msg_b_old' }), 57));
  await new Promise((r) => setTimeout(r, 30));
  const oldProfileToast = toasts.at(-1)!;
  await store.setDaemonBaseUrl(url2);
  const es2 = sources.at(-1)!;
  assert.equal(store.getState().activeConversationId, 'conv-p2');

  oldProfileToast.onActivate?.();
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(store.getState().activeConversationId, 'conv-p2');
  assert.ok(toasts.some((item) => item.kind === 'warning'));

  const beforeP2Count = toasts.length;
  es2.emit('notification', makeEnvelope(makeNotification({ id: 'cross-profile-id', conversationId: 'conv-p2-other' }), 57));
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(toasts.length, beforeP2Count + 1);
});

test('navigates from non-chat tabs and prevalidates inaccessible thread before fallback mutations', async () => {
  const { createInitialDaemonState } = await import('../src/store/daemonStore.ts');
  const convA = makeConversation('conv-a', 'Conv A');
  const convB = makeConversation('conv-b', 'Conv B');
  const threadB = makeThread('conv-b', 'th-b', 'Thread B');
  let state: DaemonState = {
    ...createInitialDaemonState({ daemonBaseUrl: 'http://127.0.0.1:4310' }),
    activeNav: 'settings',
    activeConversationId: 'conv-a',
    activeThreadId: null,
    conversations: [convA, convB],
    messagesByScope: { [toScopeKey('conv-b', 'th-b')]: [makeMessage('conv-b', 'msg_b_1', 1, 'Hello', 'th-b')] },
  };
  const listeners = new Set<() => void>();
  const mutations: string[] = [];
  const toasts: Array<{ kind: string; title: string; detail?: string }> = [];
  const harness = createWindowHarness('/settings/general');

  const fallbackStore: NotificationNavigationStore = {
    getState: () => state,
    setState: (updater) => { state = updater(state); for (const l of listeners) l(); },
    subscribe: (fn) => { listeners.add(fn); return () => listeners.delete(fn); },
    loadConversationScope: async (cid) => {
      if (cid === 'conv-b') {
        state = { ...state, threadsByConv: { ...state.threadsByConv, [cid]: [threadB] } };
      }
    },
    selectConversation: async (cid) => {
      mutations.push(`select:${cid}`);
      state = { ...state, activeConversationId: cid, activeThreadId: null };
      for (const l of listeners) l();
    },
    openThread: async (cid, tid) => {
      mutations.push(`openThread:${cid}:${tid}`);
      state = { ...state, activeConversationId: cid, activeThreadId: tid };
      for (const l of listeners) l();
    },
    closeThread: () => {
      mutations.push('closeThread');
      state = { ...state, activeThreadId: null };
      for (const l of listeners) l();
    },
  };

  // Inaccessible thread validates via loadConversationScope BEFORE selectConversation/openThread or activeNav mutation
  const missingOk = await activateNotificationTarget(
    makeNotification({ id: 'fb-missing-th', conversationId: 'conv-b', threadId: 'th-missing' }),
    { store: fallbackStore, win: harness.win, onToast: (t) => toasts.push(t) },
  );
  assert.equal(missingOk, false);
  assert.deepEqual(mutations, []);
  assert.equal(state.activeNav, 'settings');
  assert.equal(state.activeConversationId, 'conv-a');
  assert.equal(harness.getPathAndSearch(), '/settings/general');
  assert.equal(toasts.at(-1)?.detail, 'th-missing');

  // Valid target from settings tab navigates to chat + conv-b + th-b
  const ok = await activateNotificationTarget(
    makeNotification({ id: 'fb-valid-th', conversationId: 'conv-b', threadId: 'th-b', messageId: 'msg_b_1' }),
    { store: fallbackStore, win: harness.win, onToast: (t) => toasts.push(t) },
  );
  assert.equal(ok, true);
  assert.equal(state.activeNav, 'chat');
  assert.equal(state.activeConversationId, 'conv-b');
  assert.equal(state.activeThreadId, 'th-b');
  assert.equal(harness.getPathAndSearch(), '/chat/conv-b?thread=th-b&msg=msg_b_1');
  setPendingDeepLinkTarget(null);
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

test('A-154 owned non-test files obey <=500 lines, <=50L functions, CC<=10, erasableSyntaxOnly, zero .tsx in .ts, and D7', () => {
  const files = [
    'packages/web-ui/src/types/notifications.ts',
    'packages/web-ui/src/utils/notificationTarget.ts',
    'packages/web-ui/src/utils/notificationActivationGuard.ts',
    'packages/web-ui/src/utils/notificationNavigation.ts',
    'packages/web-ui/src/utils/notificationDispatcher.ts',
    'packages/web-ui/src/store/daemonSse.ts',
    'packages/web-ui/src/components/ui/Toast.tsx',
    'packages/web-ui/src/components/ui/ToastContainer.tsx',
    'packages/web-ui/src/components/ui/toast.css',
  ];
  for (const rel of files) {
    const content = fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
    const homeMarker = ['', 'Users', ''].join('/');
    assert.equal(content.includes(homeMarker), false, `${rel} contains D7 path`);
    const lines = content.split(/\r?\n/);
    const count = content.endsWith('\n') ? lines.length - 1 : lines.length;
    assert.ok(count <= 500, `${rel} exceeds 500 lines (${count})`);
    if (rel.endsWith('.ts')) {
      assert.equal(/\.tsx['"]/.test(content), false, `${rel} must not import .tsx`);
    }
    if (!rel.endsWith('.css')) {
      const sf = ts.createSourceFile(rel, content, ts.ScriptTarget.ES2022, true, rel.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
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
  }
});
