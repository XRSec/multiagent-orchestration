/**
 * Purpose: Regression & Chrome E2E verification for A-152 desktop cold-start deep links before bootstrap loads conversations.
 * Context: Tests store readiness waiting, reveal-once pagination, topics, inaccessible targets, superseding/cleanup, and actual App in Chrome with mocked Tauri IPC (explicitly distinguished from native Tauri).
 * Exports/Usage: Executed via `node --test --test-timeout=60000 packages/web-ui/tests/desktop-cold-start-link.test.ts`.
 * Prerequisites: Node >= 22.18, packages/web-ui/node_modules/esbuild, and Google Chrome / Chromium binary.
 */
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import { createRequire, registerHooks } from 'node:module';
import type { AddressInfo, Socket } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { clearPendingMessageTarget, getPendingDeepLinkTarget, setPendingDeepLinkTarget } from '../src/utils/deepLinks.ts';
import { parseInternalWorkbenchLink } from '../src/utils/workbenchLinkChip.ts';
import { toScopeKey, type ChatMessageRecord, type ConversationRecord } from '../src/types/index.ts';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const WEB_UI_ROOT = path.resolve(TEST_DIR, '..');
const WEB_UI_SRC = path.join(WEB_UI_ROOT, 'src');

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

class IdleEventSource {
  onopen: ((ev: Event) => unknown) | null = null;
  onerror: ((ev: Event) => unknown) | null = null;
  onmessage: ((ev: MessageEvent) => unknown) | null = null;
  constructor(_url: string) { queueMicrotask(() => this.onopen?.(new Event('open'))); }
  addEventListener(): void { /* no-op */ }
  removeEventListener(): void { /* no-op */ }
  close(): void { /* no-op */ }
}

function makeConversation(id: string, title: string, updatedAt: string): ConversationRecord {
  return {
    id, kind: 'group', title, replyMode: 'lead', cwd: '/repo/synthetic', keepAlive: true,
    members: [{ conversationId: id, partnerId: 'alpha', harness: 'agy', role: 'lead', position: 0, lastSeenSeq: 0 }],
    createdAt: '2026-12-19T00:00:00.000Z', updatedAt,
  };
}

function makeMessage(convId: string, id: string, rowId: number, content: string, threadId: string | null = null): ChatMessageRecord {
  return {
    id, rowId, streamSeq: rowId, conversationId: convId, threadId, senderKind: 'partner', senderId: 'alpha',
    content, mentions: [], createdAt: '2026-12-19T00:00:00.000Z',
  };
}

function createWindowHarness(initialUrl: string) {
  let current = new URL(initialUrl, 'http://127.0.0.1:15173');
  const listeners = new Map<string, Set<() => void>>();
  const win = {
    location: {
      get pathname() { return current.pathname; },
      get search() { return current.search; },
      get origin() { return current.origin; },
    },
    history: {
      state: null as unknown,
      pushState(_s: unknown, _t: string, url?: string | URL | null) {
        if (url !== undefined && url !== null) current = new URL(String(url), current.href);
      },
      replaceState(_s: unknown, _t: string, url?: string | URL | null) {
        if (url !== undefined && url !== null) current = new URL(String(url), current.href);
      },
    },
    addEventListener(type: string, fn: () => void) {
      let set = listeners.get(type);
      if (!set) { set = new Set(); listeners.set(type, set); }
      set.add(fn);
    },
    removeEventListener(type: string, fn: () => void) { listeners.get(type)?.delete(fn); },
    dispatchEvent(event: Event) { for (const fn of listeners.get(event.type) ?? []) fn(); return true; },
  };
  return { win, getPathAndSearch: () => `${current.pathname}${current.search}` };
}

async function closeHttpServerSafely(server: http.Server | null, sockets: Set<Socket>): Promise<void> {
  if (!server) return;
  for (const socket of sockets) {
    try { socket.destroy(); } catch { /* ignore */ }
  }
  sockets.clear();
  try { server.closeAllConnections?.(); } catch { /* ignore */ }
  if (!server.listening) return;
  await new Promise<void>((resolve) => {
    server.close(() => resolve());
  });
}

test('cold-start deep link before bootstrap waits for readiness, reveals once across >30 history, and handles topic/inaccessible/superseding', async (t) => {
  ensureTsxHooks();
  const convA = makeConversation('conv-cold-a', 'Alpha First', '2026-12-19T03:00:00.000Z');
  const convB = makeConversation('conv-cold-b', 'Beta Target', '2026-12-19T02:00:00.000Z');
  const topicId = 'th-cold-1';
  const rootMsgsB = Array.from({ length: 75 }, (_, i) => {
    const row = i + 1;
    return makeMessage(convB.id, row === 5 ? 'msg_cold_target_5' : `msg_b_${row}`, row, `Root ${row}`);
  });
  const topicMsgsB = Array.from({ length: 45 }, (_, i) => {
    const row = i + 1;
    return makeMessage(convB.id, row === 3 ? 'msg_cold_topic_3' : `msg_th_${row}`, row, `Topic ${row}`, topicId);
  });

  let convDelayMs = 150;
  let failHealth = true;
  const olderRequests: string[] = [];
  const serverSockets = new Set<Socket>();
  const server = http.createServer((req, res) => {
    const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
    res.setHeader('content-type', 'application/json');
    res.setHeader('connection', 'close');
    const sendOk = (data: unknown) => {
      if (!res.writableEnded) res.end(JSON.stringify({ ok: true, data }));
    };
    if (reqUrl.pathname === '/api/health') {
      if (failHealth) {
        res.statusCode = 503;
        res.end(JSON.stringify({ ok: false, error: { code: 'OFFLINE', message: 'Synthetic offline state' } }));
        return;
      }
      return void sendOk({ ok: true, latestSeq: 1, uptimeMs: 1 });
    }
    if (['/api/partners', '/api/permissions', '/api/permissions/pending', '/api/routines'].includes(reqUrl.pathname)) return void sendOk([]);
    if (reqUrl.pathname === '/api/settings') return void sendOk({});
    if (reqUrl.pathname === '/api/conversations') {
      const timer = setTimeout(() => sendOk([convA, convB]), convDelayMs);
      req.on('close', () => clearTimeout(timer));
      return;
    }
    if (reqUrl.pathname === `/api/conversations/${convB.id}/threads`) {
      return void sendOk([{ id: topicId, conversationId: convB.id, threadRootId: 'msg_b_1', title: 'Cold Topic', createdAt: '2026-12-19T00:00:00.000Z', updatedAt: '2026-12-19T00:00:00.000Z' }]);
    }
    const msgMatch = /^\/api\/conversations\/([^/]+)\/messages$/.exec(reqUrl.pathname);
    if (msgMatch) {
      const cid = decodeURIComponent(msgMatch[1]);
      const tid = reqUrl.searchParams.get('threadId');
      const before = reqUrl.searchParams.get('beforeRowId');
      if (before) olderRequests.push(`${cid}:${tid ?? 'root'}:${before}`);
      const all = cid === convB.id
        ? (tid === topicId ? topicMsgsB : tid ? [] : rootMsgsB)
        : [makeMessage(convA.id, 'msg_a_1', 1, 'Alpha 1')];
      const limit = Number(reqUrl.searchParams.get('limit') ?? 30);
      const filtered = before ? all.filter((m) => m.rowId < Number(before)) : all;
      const slice = filtered.slice(Math.max(0, filtered.length - limit));
      return void sendOk({ messages: slice, hasMore: slice.length < filtered.length, oldestRowId: slice[0]?.rowId ?? null, newestRowId: slice[slice.length - 1]?.rowId ?? null });
    }
    if (/^\/api\/conversations\/[^/]+\/(threads|permissions|handoffs|queued|managed-harnesses|active-turns)$/.test(reqUrl.pathname)) return void sendOk([]);
    sendOk({});
  });
  server.on('connection', (socket) => {
    serverSockets.add(socket);
    socket.on('close', () => serverSockets.delete(socket));
  });

  const prevEsDesc = Object.getOwnPropertyDescriptor(globalThis, 'EventSource');
  const prevWindowDesc = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const harness = createWindowHarness('/');
  let storeMod: typeof import('../src/store/daemonStore.ts') | null = null;
  let toastMod: typeof import('../src/components/ui/Toast.tsx') | null = null;
  let chipMod: typeof import('../src/features/chat/WorkbenchLinkChip.tsx') | null = null;
  let cleanedUp = false;

  const cleanup = async (): Promise<void> => {
    if (cleanedUp) return;
    cleanedUp = true;
    try {
      const maybeCancel = (chipMod as { cancelPendingWorkbenchNavigation?: unknown } | null)?.cancelPendingWorkbenchNavigation;
      if (typeof maybeCancel === 'function') maybeCancel();
    } catch { /* ignore teardown cancel error */ }
    try {
      storeMod?.daemonStore.disconnectSse();
    } catch { /* ignore teardown disconnect error */ }
    try {
      setPendingDeepLinkTarget(null);
    } catch { /* ignore */ }
    try {
      if (toastMod) {
        for (const item of toastMod.getToastSnapshot()) toastMod.dismissToast(item.id);
      }
    } catch { /* ignore */ }
    try {
      await closeHttpServerSafely(server, serverSockets);
    } finally {
      if (prevEsDesc) Object.defineProperty(globalThis, 'EventSource', prevEsDesc);
      else Reflect.deleteProperty(globalThis, 'EventSource');
      if (prevWindowDesc) Object.defineProperty(globalThis, 'window', prevWindowDesc);
      else Reflect.deleteProperty(globalThis, 'window');
    }
  };
  t.after(cleanup);

  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        server.off('error', reject);
        resolve();
      });
    });
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    Object.defineProperty(globalThis, 'EventSource', { configurable: true, value: IdleEventSource });
    Object.defineProperty(globalThis, 'window', { configurable: true, value: harness.win });

    [storeMod, toastMod, chipMod] = await Promise.all([
      import('../src/store/daemonStore.ts'),
      import('../src/components/ui/Toast.tsx'),
      import('../src/features/chat/WorkbenchLinkChip.tsx'),
    ]);
    const { daemonStore } = storeMod;
    const { getToastSnapshot, dismissToast } = toastMod;
    const { openInternalWorkbenchLink, cancelPendingWorkbenchNavigation } = chipMod;

    const resetStoreOffline = async (): Promise<void> => {
      failHealth = true;
      await daemonStore.setDaemonBaseUrl(baseUrl);
      daemonStore.disconnectSse();
      failHealth = false;
    };

    // 1. Cold start: pending link arrives BEFORE bootstrap loads conversations.
    await resetStoreOffline();
    assert.equal(daemonStore.getState().conversations.length, 0);
    const coldLink = parseInternalWorkbenchLink(`mbot://chat/${convB.id}?msg=msg_cold_target_5`);
    assert.ok(coldLink);
    assert.equal(openInternalWorkbenchLink(coldLink), true);

    // Delayed bootstrap now starts and populates conversations after 150ms.
    await daemonStore.bootstrap();
    const rootScope = toScopeKey(convB.id, null);
    const d1 = Date.now() + 3000;
    while (Date.now() < d1 && !daemonStore.getState().messagesByScope[rootScope]?.some((m) => m.id === 'msg_cold_target_5')) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(daemonStore.getState().activeConversationId, convB.id);
    assert.equal(harness.getPathAndSearch(), `/chat/${convB.id}?msg=msg_cold_target_5`);
    assert.ok(daemonStore.getState().messagesByScope[rootScope]?.some((m) => m.id === 'msg_cold_target_5'));
    assert.equal(getPendingDeepLinkTarget()?.msgId, 'msg_cold_target_5');
    assert.deepEqual(olderRequests, [`${convB.id}:root:46`, `${convB.id}:root:16`], 'Expected reveal-once pagination without duplicate page requests');
    clearPendingMessageTarget('msg_cold_target_5');

    // 2. Cold start with topic target outside latest 30 before bootstrap finishes.
    olderRequests.length = 0;
    convDelayMs = 150;
    await resetStoreOffline();
    assert.equal(daemonStore.getState().conversations.length, 0);
    const topicColdLink = parseInternalWorkbenchLink(`mbot://chat/${convB.id}?thread=${topicId}&msg=msg_cold_topic_3`);
    assert.ok(topicColdLink);
    assert.equal(openInternalWorkbenchLink(topicColdLink), true);
    await daemonStore.bootstrap();
    const topicScope = toScopeKey(convB.id, topicId);
    const d2 = Date.now() + 3000;
    while (Date.now() < d2 && !daemonStore.getState().messagesByScope[topicScope]?.some((m) => m.id === 'msg_cold_topic_3')) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(daemonStore.getState().activeConversationId, convB.id);
    assert.equal(daemonStore.getState().activeThreadId, topicId);
    assert.ok(daemonStore.getState().messagesByScope[topicScope]?.some((m) => m.id === 'msg_cold_topic_3'));
    clearPendingMessageTarget('msg_cold_topic_3');

    // 3. Cold start inaccessible conversation: waits until connected, then emits warning toast without navigating away.
    await resetStoreOffline();
    const missingConvLink = parseInternalWorkbenchLink('mbot://chat/conv-does-not-exist?msg=m1');
    assert.ok(missingConvLink);
    assert.equal(openInternalWorkbenchLink(missingConvLink), true);
    await daemonStore.bootstrap();
    const d3 = Date.now() + 3000;
    while (Date.now() < d3 && !getToastSnapshot().some((item) => item.detail === 'conv-does-not-exist')) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.ok(getToastSnapshot().some((item) => item.kind === 'warning' && item.detail === 'conv-does-not-exist'));
    assert.notEqual(daemonStore.getState().activeConversationId, 'conv-does-not-exist');
    for (const item of getToastSnapshot()) dismissToast(item.id);

    // 4. Superseding cold-start wait before readiness + explicit cleanup cancellation leaves zero late side effects.
    await resetStoreOffline();
    const supersededLink = parseInternalWorkbenchLink(`mbot://chat/${convA.id}?msg=msg_a_1`);
    const winnerLink = parseInternalWorkbenchLink(`mbot://chat/${convB.id}?msg=msg_b_75`);
    assert.ok(supersededLink && winnerLink);
    assert.equal(openInternalWorkbenchLink(supersededLink), true);
    assert.equal(openInternalWorkbenchLink(winnerLink), true);
    await daemonStore.bootstrap();
    const d4 = Date.now() + 3000;
    while (Date.now() < d4 && daemonStore.getState().activeConversationId !== convB.id) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(daemonStore.getState().activeConversationId, convB.id);
    clearPendingMessageTarget('msg_b_75');

    // Cancel cleanup test while disconnected: no timeout toast fires after cancel().
    await resetStoreOffline();
    assert.equal(openInternalWorkbenchLink(supersededLink, { readyTimeoutMs: 60 }), true);
    cancelPendingWorkbenchNavigation();
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(getToastSnapshot().length, 0);
  } finally {
    await cleanup();
  }
});

interface CdpPending {
  readonly resolve: (value: unknown) => void;
  readonly reject: (err: Error) => void;
}

class CdpSession {
  readonly #ws: WebSocket;
  readonly #pending = new Map<number, CdpPending>();
  readonly logs: string[] = [];
  #nextId = 1;

  private constructor(ws: WebSocket) {
    this.#ws = ws;
    ws.addEventListener('message', (evt) => this.#onMessage(String(evt.data)));
    ws.addEventListener('close', () => this.#rejectAll('CDP WebSocket closed'));
  }

  static async connect(wsUrl: string): Promise<CdpSession> {
    const ws = new WebSocket(wsUrl);
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Timed out connecting to CDP WebSocket')), 8000);
      ws.addEventListener('open', () => { clearTimeout(timer); resolve(); }, { once: true });
      ws.addEventListener('error', () => { clearTimeout(timer); reject(new Error('CDP WebSocket error')); }, { once: true });
    });
    return new CdpSession(ws);
  }

  #onMessage(raw: string): void {
    const msg = JSON.parse(raw) as {
      id?: number; method?: string;
      params?: { text?: string; type?: string; args?: Array<{ value?: unknown; description?: string }>; exceptionDetails?: { text?: string; exception?: { description?: string } } };
      result?: unknown; error?: { message?: string };
    };
    if (msg.method === 'Runtime.exceptionThrown' && msg.params?.exceptionDetails) {
      this.logs.push(`EXC: ${msg.params.exceptionDetails.exception?.description ?? msg.params.exceptionDetails.text ?? 'unknown'}`);
    } else if (msg.method === 'Runtime.consoleAPICalled' && msg.params?.type === 'error') {
      const text = (msg.params.args ?? []).map((a) => String(a.description ?? a.value ?? '')).join(' ');
      this.logs.push(`CONSOLE_ERR: ${text}`);
    }
    if (typeof msg.id !== 'number') return;
    const entry = this.#pending.get(msg.id);
    if (!entry) return;
    this.#pending.delete(msg.id);
    if (msg.error) entry.reject(new Error(msg.error.message ?? 'CDP error'));
    else entry.resolve(msg.result);
  }

  #rejectAll(reason: string): void {
    for (const entry of this.#pending.values()) entry.reject(new Error(reason));
    this.#pending.clear();
  }

  send<T = Record<string, unknown>>(method: string, params?: Record<string, unknown>): Promise<T> {
    const id = this.#nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => { this.#pending.delete(id); reject(new Error(`CDP timeout (8000ms) on ${method}`)); }, 8000);
      this.#pending.set(id, {
        resolve: (v: unknown) => { clearTimeout(timer); resolve(v as T); },
        reject: (err: Error) => { clearTimeout(timer); reject(err); },
      });
      this.#ws.send(JSON.stringify({ id, method, params: params ?? {} }));
    });
  }

  async evaluate<T>(expression: string): Promise<T> {
    const res = await this.send<{ result?: { value?: T }; exceptionDetails?: { text?: string; exception?: { description?: string } } }>(
      'Runtime.evaluate',
      { expression, awaitPromise: true, returnByValue: true },
    );
    if (res.exceptionDetails) {
      throw new Error(res.exceptionDetails.exception?.description ?? res.exceptionDetails.text ?? 'Runtime.evaluate exception');
    }
    return res.result?.value as T;
  }

  async clickPoint(x: number, y: number): Promise<void> {
    await this.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
    await this.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
  }

  close(): void { this.#rejectAll('Session closed'); this.#ws.close(); }
}

function findChromeBinary(): string | null {
  const candidates = [
    process.env.MBOT_CHROME_BIN?.trim(),
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
  ].filter((v): v is string => Boolean(v));
  return candidates.find((p) => fs.existsSync(p)) ?? null;
}

function buildAppBrowserEntrySource(): string {
  const p = (rel: string) => JSON.stringify(path.join(WEB_UI_SRC, rel));
  return `
import ${p('styles/tokens.css')};
import ${p('styles/global.css')};
import ${p('styles/mobileShell.css')};
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { initUiI18n } from ${p('i18n/index.ts')};
import { installDeepLinkBaseUrlResolver } from ${p('utils/deepLinkBootstrap.ts')};
import { App } from ${p('App.tsx')};
import { daemonStore } from ${p('store/daemonStore.ts')};

let pendingColdStartDeepLink = 'mbot://chat/conv-b?msg=msg_b_5';
const deepLinkListeners = new Set();
const tauriIpcCalls = [];

// Mocked Tauri bridge (NOT native Rust Tauri shell; tests Web UI cold-start IPC handling in Chrome).
window.__MBOT_MOCK_TAURI__ = {
  kind: 'mocked-tauri-ipc',
  emitDeepLink: (url) => {
    for (const fn of deepLinkListeners) fn({ payload: url });
  },
  getIpcCalls: () => [...tauriIpcCalls],
  scrollChatToBottom: () => {
    const el = document.querySelector('.mbot-chat-stream');
    if (el) el.scrollTop = el.scrollHeight;
  },
  getStoreSnapshot: () => {
    const s = daemonStore.getState();
    return { activeConversationId: s.activeConversationId, activeThreadId: s.activeThreadId, convCount: s.conversations.length, status: s.connectionStatus };
  },
};

window.__TAURI__ = {
  core: {
    invoke: async (cmd) => {
      tauriIpcCalls.push({ cmd, at: Date.now() });
      if (cmd === 'consume_pending_deep_link') {
        const next = pendingColdStartDeepLink;
        pendingColdStartDeepLink = null;
        return next;
      }
      if (cmd === 'get_desktop_status') {
        return {
          daemonUrl: window.location.origin,
          daemonStatus: 'running',
          managedByDesktop: true,
          keepDaemonAlive: false,
          workspaceRoot: '/repo/synthetic',
          platform: 'macos',
          connectionMode: 'local',
        };
      }
      return null;
    },
  },
  event: {
    listen: async (eventName, handler) => {
      if (eventName === 'mbot:deep-link') deepLinkListeners.add(handler);
      return () => deepLinkListeners.delete(handler);
    },
  },
};

installDeepLinkBaseUrlResolver();
initUiI18n();
const rootEl = document.getElementById('root');
createRoot(rootEl).render(<StrictMode><App /></StrictMode>);
window.__MBOT_APP_MOUNTED__ = true;
`;
}

async function compileAppBundle(tempDir: string): Promise<{ html: string; js: string; css: string }> {
  const require = createRequire(import.meta.url);
  const esbuild = require(path.join(WEB_UI_ROOT, 'node_modules/esbuild/lib/main.js')) as {
    build: (opts: Record<string, unknown>) => Promise<void>;
    stop?: () => Promise<void>;
  };
  const entryPath = path.join(tempDir, 'app-entry.tsx');
  const outJs = path.join(tempDir, 'bundle.js');
  const outCss = path.join(tempDir, 'bundle.css');
  fs.writeFileSync(entryPath, buildAppBrowserEntrySource(), 'utf8');
  try {
    await esbuild.build({
      entryPoints: [entryPath],
      bundle: true,
      format: 'esm',
      jsx: 'automatic',
      outfile: outJs,
      nodePaths: [path.join(WEB_UI_ROOT, 'node_modules')],
      define: { 'process.env.NODE_ENV': '"development"' },
    });
  } finally {
    await esbuild.stop?.();
  }
  const html = [
    '<!doctype html><html lang="en"><head><meta charset="utf-8" />',
    '<meta name="viewport" content="width=device-width, initial-scale=1.0" />',
    '<script>try{localStorage.setItem("mbot.daemonBaseUrl",location.origin)}catch{}</script>',
    '<link rel="stylesheet" href="/bundle.css" /></head>',
    '<body><div id="root"></div><script type="module" src="/bundle.js"></script></body></html>',
  ].join('');
  return { html, js: fs.readFileSync(outJs, 'utf8'), css: fs.readFileSync(outCss, 'utf8') };
}

function startAppBrowserServer(bundle: { html: string; js: string; css: string }) {
  const convA = makeConversation('conv-a', 'Alpha Lounge', '2026-12-19T03:00:00.000Z');
  const convB = makeConversation('conv-b', 'Beta Cold Target', '2026-12-19T02:00:00.000Z');
  const threadA1 = {
    id: 'th-a1', conversationId: 'conv-a', threadRootId: 'msg_a_root_1', title: 'Alpha Topic',
    createdAt: '2026-12-19T00:00:00.000Z', updatedAt: '2026-12-19T02:00:00.000Z',
  };
  const rootMsgsB = Array.from({ length: 75 }, (_, i) => {
    const row = i + 1;
    if (row === 5) return makeMessage('conv-b', 'msg_b_5', row, 'Cold-start deep-link target row 5');
    if (row === 75) return makeMessage('conv-b', 'msg_b_75', row, 'Warm chip jump: mbot://chat/conv-a?thread=th-a1&msg=msg_th_a_4');
    return makeMessage('conv-b', `msg_b_${row}`, row, `Beta root message #${row}`);
  });
  const rootMsgsA = [makeMessage('conv-a', 'msg_a_root_1', 1, 'Alpha root message')];
  const topicMsgsA1 = Array.from({ length: 45 }, (_, i) => {
    const row = i + 1;
    return makeMessage('conv-a', row === 4 ? 'msg_th_a_4' : `msg_th_a_${row}`, row, `Alpha topic reply #${row}`, 'th-a1');
  });

  const olderRequests: string[] = [];
  let conversationsSentAt = 0;
  const sseSockets = new Set<http.ServerResponse>();
  const sockets = new Set<Socket>();

  const server = http.createServer((req, res) => {
    const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (reqUrl.pathname === '/' || reqUrl.pathname.startsWith('/chat/')) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(bundle.html);
      return;
    }
    if (reqUrl.pathname === '/bundle.js') { res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8' }); res.end(bundle.js); return; }
    if (reqUrl.pathname === '/bundle.css') { res.writeHead(200, { 'content-type': 'text/css; charset=utf-8' }); res.end(bundle.css); return; }
    if (reqUrl.pathname === '/api/events') {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
      res.write(': ok\n\n');
      sseSockets.add(res);
      req.on('close', () => sseSockets.delete(res));
      return;
    }
    if (reqUrl.pathname.endsWith('/companion')) {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: { code: 'NOT_FOUND', message: 'None' } }));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    const send = (data: unknown) => {
      if (!res.writableEnded) res.end(JSON.stringify({ ok: true, data }));
    };
    if (reqUrl.pathname === '/api/health') return void send({ ok: true, latestSeq: 1, uptimeMs: 1 });
    if (reqUrl.pathname === '/api/partners') return void send([{ partnerId: 'alpha', name: 'Alpha', defaultHarness: 'agy', enabled: true }]);
    if (reqUrl.pathname === '/api/conversations') {
      const timer = setTimeout(() => { conversationsSentAt = Date.now(); send([convA, convB]); }, 280);
      req.on('close', () => clearTimeout(timer));
      return;
    }
    if (reqUrl.pathname === '/api/conversations/conv-a/threads') return void send([threadA1]);
    const msgMatch = /^\/api\/conversations\/([^/]+)\/messages$/.exec(reqUrl.pathname);
    if (msgMatch) {
      const cid = decodeURIComponent(msgMatch[1]);
      const tid = reqUrl.searchParams.get('threadId');
      const before = reqUrl.searchParams.get('beforeRowId');
      if (before) olderRequests.push(`${cid}:${tid ?? 'root'}:${before}`);
      const all = cid === 'conv-b' ? (tid ? [] : rootMsgsB) : cid === 'conv-a' ? (tid === 'th-a1' ? topicMsgsA1 : tid ? [] : rootMsgsA) : [];
      const limit = Number(reqUrl.searchParams.get('limit') ?? 30);
      const filtered = before ? all.filter((m) => m.rowId < Number(before)) : all;
      const slice = filtered.slice(Math.max(0, filtered.length - limit));
      return void send({ messages: slice, hasMore: slice.length < filtered.length, oldestRowId: slice[0]?.rowId ?? null, newestRowId: slice[slice.length - 1]?.rowId ?? null });
    }
    if (reqUrl.pathname === '/api/projects') return void send({ projects: [], defaultCreationRoot: '' });
    if (reqUrl.pathname === '/api/engines/status') return void send({ engines: [] });
    if (reqUrl.pathname === '/api/models/catalog') return void send({ models: [] });
    if (reqUrl.pathname === '/api/imports/scan') return void send({ candidates: [] });
    if (reqUrl.pathname === '/api/capabilities') return void send({ skills: [], mcpServers: [], tools: [] });
    if (reqUrl.pathname === '/api/settings') return void send({});
    send([]);
  });
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });

  return new Promise<{
    baseUrl: string;
    olderRequests: string[];
    getConversationsSentAt: () => number;
    close: () => Promise<void>;
  }>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      const port = (server.address() as AddressInfo).port;
      resolve({
        baseUrl: `http://127.0.0.1:${port}`,
        olderRequests,
        getConversationsSentAt: () => conversationsSentAt,
        close: async () => {
          for (const s of sseSockets) {
            try { s.end(); s.destroy(); } catch { /* ignore */ }
          }
          sseSockets.clear();
          await closeHttpServerSafely(server, sockets);
        },
      });
    });
  });
}

interface OwnedChromeSession {
  proc: ChildProcess;
  browserCdp: CdpSession | null;
  pageCdp: CdpSession | null;
}

async function waitForChildExit(proc: ChildProcess, timeoutMs: number): Promise<boolean> {
  if (proc.exitCode !== null || proc.signalCode !== null) return true;
  return new Promise<boolean>((resolve) => {
    const onDone = () => { clearTimeout(timer); proc.off('exit', onDone); proc.off('close', onDone); resolve(true); };
    const timer = setTimeout(() => { proc.off('exit', onDone); proc.off('close', onDone); resolve(false); }, timeoutMs);
    proc.once('exit', onDone);
    proc.once('close', onDone);
  });
}

async function disposeChromeSession(session: OwnedChromeSession | null): Promise<void> {
  if (!session) return;
  const { proc, browserCdp, pageCdp } = session;
  try { pageCdp?.close(); } catch { /* ignore */ }
  if (browserCdp) {
    try {
      await Promise.race([
        browserCdp.send('Browser.close').catch(() => undefined),
        new Promise<void>((resolve) => setTimeout(resolve, 1500)),
      ]);
    } finally {
      try { browserCdp.close(); } catch { /* ignore */ }
    }
  }
  try {
    const exited = await waitForChildExit(proc, 800);
    if (!exited) {
      try { proc.kill('SIGKILL'); } catch { /* ignore */ }
      await waitForChildExit(proc, 1500);
    }
  } finally {
    try { proc.stdin?.destroy(); } catch { /* ignore */ }
    try { proc.stdout?.destroy(); } catch { /* ignore */ }
    try { proc.stderr?.removeAllListeners(); proc.stderr?.destroy(); } catch { /* ignore */ }
    try { proc.removeAllListeners(); } catch { /* ignore */ }
  }
}

async function launchChromeAndConnect(chromeBin: string, profileDir: string): Promise<{
  proc: ChildProcess;
  browserCdp: CdpSession;
  pageCdp: CdpSession;
}> {
  const proc: ChildProcess = spawn(chromeBin, [
    `--user-data-dir=${profileDir}`, '--headless=new', '--remote-debugging-port=0',
    '--no-first-run', '--no-default-browser-check', '--disable-gpu', '--disable-background-networking',
    '--disable-sync', '--mute-audio', '--disable-extensions', 'about:blank',
  ], { stdio: ['ignore', 'ignore', 'pipe'] });
  const session: OwnedChromeSession = { proc, browserCdp: null, pageCdp: null };
  try {
    const wsUrl = await new Promise<string>((resolve, reject) => {
      let stderr = '';
      const cleanupListeners = () => {
        clearTimeout(timer);
        proc.stderr?.off('data', onData);
        proc.off('exit', onExit);
        proc.off('error', onErr);
      };
      const onData = (chunk: Buffer) => {
        stderr += chunk.toString('utf8');
        const m = /DevTools listening on (ws:\/\/\S+)/.exec(stderr);
        if (m) { cleanupListeners(); resolve(m[1]); }
      };
      const onExit = (code: number | null) => { cleanupListeners(); reject(new Error(`Chrome exited early (${code}). stderr=${stderr}`)); };
      const onErr = (err: Error) => { cleanupListeners(); reject(err); };
      const timer = setTimeout(() => { cleanupListeners(); reject(new Error(`Timed out waiting for Chrome DevTools WS. stderr=${stderr}`)); }, 10000);
      proc.stderr?.on('data', onData);
      proc.once('exit', onExit);
      proc.once('error', onErr);
    });
    session.browserCdp = await CdpSession.connect(wsUrl);
    const { targetId } = await session.browserCdp.send<{ targetId: string }>('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await session.browserCdp.send<{ sessionId: string }>('Target.attachToTarget', { targetId, flatten: true });
    void sessionId;
    const pageWsUrl = wsUrl.replace(/\/devtools\/browser\/.*$/, `/devtools/page/${targetId}`);
    session.pageCdp = await CdpSession.connect(pageWsUrl);
    await session.pageCdp.send('Page.enable');
    await session.pageCdp.send('Runtime.enable');
    await session.pageCdp.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 840, deviceScaleFactor: 1, mobile: false });
    return { proc, browserCdp: session.browserCdp, pageCdp: session.pageCdp };
  } catch (err) {
    await disposeChromeSession(session);
    throw err;
  }
}

test('actual App in Chrome handles delayed bootstrap with mocked Tauri consume_pending_deep_link, paginates >30, and supports warm chip click', async (t) => {
  const chromeBin = findChromeBinary();
  if (!chromeBin) { t.skip('No Chrome/Chromium binary found'); return; }

  let tempDir: string | null = null;
  let fixture: Awaited<ReturnType<typeof startAppBrowserServer>> | null = null;
  let chromeSession: OwnedChromeSession | null = null;
  let cleanedUp = false;

  const cleanup = async (): Promise<void> => {
    if (cleanedUp) return;
    cleanedUp = true;
    try {
      await disposeChromeSession(chromeSession);
    } finally {
      chromeSession = null;
      try {
        await fixture?.close();
      } finally {
        fixture = null;
        if (tempDir) {
          try { fs.rmSync(tempDir, { recursive: true, force: true }); } finally { tempDir = null; }
        }
      }
    }
  };
  t.after(cleanup);

  try {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mbot-cold-start-chrome-'));
    const profileDir = path.join(tempDir, 'chrome-profile');
    fs.mkdirSync(profileDir, { recursive: true });

    const bundle = await compileAppBundle(tempDir);
    fixture = await startAppBrowserServer(bundle);
    const launched = await launchChromeAndConnect(chromeBin, profileDir);
    chromeSession = launched;
    const { pageCdp } = launched;

    await pageCdp.send('Page.navigate', { url: fixture.baseUrl });
    const waitFor = async <T>(expr: string, label: string, timeoutMs = 6000): Promise<T> => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const val = await pageCdp.evaluate<T>(expr);
        if (val) return val;
        await new Promise((r) => setTimeout(r, 40));
      }
      throw new Error(`Timed out waiting for ${label}; logs=${JSON.stringify(pageCdp.logs)}`);
    };

    // 1. Cold start in actual App (with StrictMode + mocked Tauri IPC): consume_pending_deep_link fires BEFORE delayed conversations load.
    await waitFor<boolean>('Boolean(window.__MBOT_APP_MOUNTED__)', 'App mount');
    const ipcCalls = await waitFor<Array<{ cmd: string; at: number }>>(
      '(window.__MBOT_MOCK_TAURI__.getIpcCalls().some(c => c.cmd === "consume_pending_deep_link") ? window.__MBOT_MOCK_TAURI__.getIpcCalls() : null)',
      'mocked consume_pending_deep_link',
    );
    const consumeCall = ipcCalls.find((c) => c.cmd === 'consume_pending_deep_link');
    assert.ok(consumeCall);

    const highlightedColdTarget = await waitFor<boolean>(
      'Boolean(document.querySelector(\'[data-message-id="msg_b_5"].mbot-msg-row--deep-link-highlight\'))',
      'cold-start msg_b_5 highlight outside latest 30',
    );
    assert.equal(highlightedColdTarget, true);
    assert.ok(consumeCall.at <= fixture.getConversationsSentAt(), 'Expected mocked consume_pending_deep_link before delayed /api/conversations');
    assert.deepEqual(fixture.olderRequests, ['conv-b:root:46', 'conv-b:root:16'], 'Expected reveal-once pagination in Chrome App');

    const afterCold = await pageCdp.evaluate<{ conv: string | null; path: string }>('({ conv: window.__MBOT_MOCK_TAURI__.getStoreSnapshot().activeConversationId, path: window.location.pathname })');
    assert.equal(afterCold.conv, 'conv-b');
    assert.equal(afterCold.path, '/chat/conv-b');

    // 2. Warm click on rendered WorkbenchLinkChip in conv-b -> navigates to conv-a topic th-a1 and highlights msg_th_a_4 outside latest 30.
    // Finish the cold reveal before moving its virtualized stream to the opposite end.
    await waitFor<boolean>(`!document.querySelector('[data-message-id="msg_b_5"].mbot-msg-row--deep-link-highlight')`, 'cold highlight cleanup');
    await pageCdp.evaluate('window.__MBOT_MOCK_TAURI__.scrollChatToBottom()');
    const chipPoint = await waitFor<{ x: number; y: number } | null>(
      `(async () => {
        const chip = document.querySelector('[data-message-id="msg_b_75"] [data-workbench-link-chip]');
        if (!chip) return null;
        chip.scrollIntoView({ block: 'center', behavior: 'instant' });
        // Virtual row measurement can move the button after the first layout.
        const frame = () => new Promise(resolve => requestAnimationFrame(resolve));
        await frame();
        const before = chip.getBoundingClientRect();
        await frame();
        const r = chip.getBoundingClientRect();
        if (!chip.isConnected || !r.width || !r.height || r.x !== before.x || r.y !== before.y) return null;
        const x = r.left + r.width / 2, y = r.top + r.height / 2;
        return chip.contains(document.elementFromPoint(x, y)) ? { x, y } : null;
      })()`,
      'stable, clickable warm WorkbenchLinkChip button',
    );
    assert.ok(chipPoint);
    // Observe before dispatch so a delayed CDP poll cannot miss the transient DOM class.
    await pageCdp.evaluate(`(() => {
      const selector = '[data-message-id="msg_th_a_4"].mbot-msg-row--deep-link-highlight';
      const observer = new MutationObserver(() => {
        if (!document.querySelector(selector)) return;
        window.__warmHighlightSeen = true;
        observer.disconnect();
      });
      observer.observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ['class'] });
    })()`);
    await pageCdp.clickPoint(chipPoint.x, chipPoint.y);
    await waitFor<boolean>(`window.__MBOT_MOCK_TAURI__.getStoreSnapshot().activeThreadId === 'th-a1'`, 'warm click navigation');
    const highlightedWarmTopic = await waitFor<boolean>(
      'window.__warmHighlightSeen === true', 'warm-click topic msg_th_a_4 highlight', 10000,
    );
    assert.equal(highlightedWarmTopic, true);
    const afterWarm = await pageCdp.evaluate<{ conv: string | null; thread: string | null }>('({ conv: window.__MBOT_MOCK_TAURI__.getStoreSnapshot().activeConversationId, thread: window.__MBOT_MOCK_TAURI__.getStoreSnapshot().activeThreadId })');
    assert.equal(afterWarm.conv, 'conv-a');
    assert.equal(afterWarm.thread, 'th-a1');

    // 3. Live mocked Tauri mbot:deep-link event targeting inaccessible topic -> closes thread and shows fresh visible warning toast.
    const priorToastIds = await pageCdp.evaluate<string[]>(
      'Array.from(document.querySelectorAll("[data-toast-id]")).map((el) => el.getAttribute("data-toast-id") || "").filter(Boolean)',
    );
    await pageCdp.evaluate('window.__MBOT_MOCK_TAURI__.emitDeepLink("mbot://chat/conv-b?thread=th-missing&msg=msg_none")');
    const missingToast = await waitFor<{
      toastId: string;
      title: string;
      detail: string;
      conv: string | null;
      thread: string | null;
      path: string;
    } | null>(
      `(() => {
        const prior = new Set(${JSON.stringify(priorToastIds)});
        const snap = window.__MBOT_MOCK_TAURI__.getStoreSnapshot();
        if (snap.activeThreadId !== null) return null;
        for (const el of document.querySelectorAll('[data-testid="toast-warning"]')) {
          const wrapper = el.closest('[data-toast-id]');
          const toastId = wrapper?.getAttribute('data-toast-id') || '';
          if (!toastId || prior.has(toastId) || wrapper?.getAttribute('data-exiting') === 'true') continue;
          const fadeInner = el.closest('.mbot-toast-fade__inner');
          if (!fadeInner || !fadeInner.classList.contains('mbot-toast-fade__inner--visible')) continue;
          const innerStyle = getComputedStyle(fadeInner);
          const toastStyle = getComputedStyle(el);
          const rect = el.getBoundingClientRect();
          if (Number(innerStyle.opacity) <= 0 || toastStyle.display === 'none' || toastStyle.visibility === 'hidden' || rect.width <= 0 || rect.height <= 0) continue;
          const title = el.querySelector('.mbot-toast__title')?.textContent?.trim() || '';
          const detail = el.querySelector('.mbot-toast__detail')?.textContent?.trim() || '';
          if (detail !== 'th-missing' || !title) continue;
          return { toastId, title, detail, conv: snap.activeConversationId, thread: snap.activeThreadId, path: window.location.pathname };
        }
        return null;
      })()`,
      'inaccessible topic warning toast',
    );
    assert.ok(missingToast);
    assert.equal(missingToast.detail, 'th-missing');
    assert.ok(
      missingToast.title === '会话不存在或尚未同步' || missingToast.title === 'Conversation not found or not yet synced',
      `Unexpected toast title: ${missingToast.title}`,
    );
    assert.equal(missingToast.conv, 'conv-a');
    assert.equal(missingToast.thread, null);
    assert.equal(missingToast.path, '/chat/conv-a');
    assert.deepEqual(pageCdp.logs, []);
  } finally {
    await cleanup();
  }
});
