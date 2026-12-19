/**
 * Purpose: Real headless Chrome + CDP browser E2E verification for A-154 against actual App.tsx.
 * Context: Bundles real @multiagent/web-ui App, tests touch/mouse, viewport reveal, delayed slow-A vs B, same-seq events, back nav, and profile switch.
 * Exports/Usage: Executed via `node --test --test-timeout=60000 packages/web-ui/tests/notification-click-browser.test.ts`.
 * Prerequisites: Node >= 22.18, packages/web-ui/node_modules/esbuild, and local Google Chrome / Chromium binary.
 */
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WEB_UI_ROOT = path.resolve(HERE, '..');
const WEB_UI_SRC = path.join(WEB_UI_ROOT, 'src');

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
      id?: number;
      method?: string;
      params?: { text?: string; type?: string; args?: Array<{ value?: unknown; description?: string }>; exceptionDetails?: { text?: string; exception?: { description?: string } } };
      result?: unknown;
      error?: { message?: string };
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
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(new Error(`CDP timeout (8000ms) on ${method}`));
      }, 8000);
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

  async tapPoint(x: number, y: number): Promise<void> {
    await this.send('Input.dispatchTouchEvent', {
      type: 'touchStart',
      touchPoints: [{ x: Math.round(x), y: Math.round(y), id: 1 }],
    });
    await this.send('Input.dispatchTouchEvent', {
      type: 'touchEnd',
      touchPoints: [],
    });
  }

  async clickPoint(x: number, y: number): Promise<void> {
    await this.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
    await this.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
  }

  close(): void {
    this.#rejectAll('Session closed');
    this.#ws.close();
  }
}

function findChromeBinary(): string | null {
  const candidates = [
    process.env.MBOT_CHROME_BIN?.trim(),
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ].filter((v): v is string => Boolean(v));
  return candidates.find((p) => fs.existsSync(p)) ?? null;
}

function buildFixtureEntrySource(): string {
  const p = (rel: string) => JSON.stringify(path.join(WEB_UI_SRC, rel));
  return `
import ${p('styles/tokens.css')};
import ${p('styles/global.css')};
import ${p('styles/mobileShell.css')};
import ${p('components/ui/toast.css')};
import { createRoot } from 'react-dom/client';
import { App } from ${p('App.tsx')};
import { initUiI18n } from ${p('i18n/index.ts')};
import { showToast, clearAllToasts } from ${p('components/ui/index.ts')};
import { daemonStore } from ${p('store/daemonStore.ts')};
import { getPendingDeepLinkTarget } from ${p('utils/deepLinks.ts')};
import { emitNotificationToast } from ${p('utils/notificationDispatcher.ts')};
import { activateNotificationTarget } from ${p('utils/notificationNavigation.ts')};

const probe = {
  focusCalls: 0,
  desktopNotifications: [],
  customActivations: 0,
  pushedUrls: [],
};
window.__NOTIF_PROBE__ = probe;
window.focus = () => { probe.focusCalls += 1; };
const origPushState = window.history.pushState.bind(window.history);
window.history.pushState = (state, title, url) => {
  if (url !== undefined && url !== null) probe.pushedUrls.push(String(url));
  return origPushState(state, title, url);
};

let nativeNotifImpl = null;
Object.defineProperty(window, 'Notification', {
  configurable: true,
  get: () => nativeNotifImpl,
  set: (v) => { nativeNotifImpl = v; },
});

function createFakeNotificationClass() {
  return class FakeWebNotification {
    static permission = 'granted';
    onclick = null;
    closed = false;
    constructor(title, options) {
      probe.desktopNotifications.push({ title, options, instance: this });
    }
    close() {
      this.closed = true;
    }
  };
}

window.__NOTIF_API__ = {
  showGenericToast: (title, detail) => showToast({ kind: 'success', title, detail }),
  showTimedToast: (title, durationMs) => showToast({ kind: 'info', title, durationMs }),
  showCountedActivatableToast: (title, detail) =>
    showToast({
      kind: 'info',
      title,
      detail,
      onActivate: () => { probe.customActivations += 1; },
    }),
  clearAllToasts,
  enableBrowserNotification: () => { nativeNotifImpl = createFakeNotificationClass(); },
  disableBrowserNotification: () => { nativeNotifImpl = null; },
  clickLatestBrowserNotification: () => {
    const latest = probe.desktopNotifications[probe.desktopNotifications.length - 1];
    if (!latest) return false;
    latest.instance.onclick?.();
    latest.instance.onclick?.();
    return latest.instance.closed;
  },
  activateRawNotification: (notif) =>
    activateNotificationTarget(notif, {
      store: {
        getState: daemonStore.getState,
        setState: () => undefined,
        loadConversationScope: () => Promise.resolve(),
        selectConversation: daemonStore.selectConversation,
        openThread: daemonStore.openThread,
        closeThread: daemonStore.closeThread,
        loadOlderMessages: daemonStore.loadOlderMessages,
      },
      onToast: (t) => emitNotificationToast(t),
    }),
  getStoreSnapshot: () => {
    const s = daemonStore.getState();
    return {
      activeNav: s.activeNav,
      activeConversationId: s.activeConversationId,
      activeThreadId: s.activeThreadId,
      connectionStatus: s.connectionStatus,
      daemonBaseUrl: s.daemonBaseUrl,
      pendingMsgId: getPendingDeepLinkTarget()?.msgId ?? null,
    };
  },
  isMessageRevealedInViewport: (msgId) => {
    const el = document.querySelector('[data-message-id="' + msgId + '"].mbot-msg-row--deep-link-highlight');
    if (!el) return false;
    const stream = el.closest('.mbot-chat-stream');
    const er = el.getBoundingClientRect();
    if (er.width <= 0 || er.height <= 0) return false;
    if (er.bottom <= 0 || er.top >= window.innerHeight) return false;
    if (!stream) return true;
    const sr = stream.getBoundingClientRect();
    return er.bottom > sr.top && er.top < sr.bottom;
  },
  selectConversation: (id) => daemonStore.selectConversation(id),
  setDaemonBaseUrl: (url) => daemonStore.setDaemonBaseUrl(url),
};

initUiI18n();
const root = document.getElementById('root');
createRoot(root).render(<App />);
window.__MBOT_READY__ = true;
`;
}

async function compileFixtureBundle(tempDir: string): Promise<{ html: string; js: string; css: string }> {
  const require = createRequire(import.meta.url);
  const esbuild = require(path.join(WEB_UI_ROOT, 'node_modules/esbuild/lib/main.js')) as {
    build: (opts: Record<string, unknown>) => Promise<void>;
    stop?: () => Promise<void>;
  };
  const entryPath = path.join(tempDir, 'entry.tsx');
  const outJs = path.join(tempDir, 'bundle.js');
  const outCss = path.join(tempDir, 'bundle.css');
  fs.writeFileSync(entryPath, buildFixtureEntrySource(), 'utf8');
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
    '<meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover" />',
    '<link rel="stylesheet" href="/bundle.css" /></head>',
    '<body><div id="root"></div>',
    '<script>localStorage.setItem("mbot.daemonBaseUrl", window.location.origin);</script>',
    '<script type="module" src="/bundle.js"></script></body></html>',
  ].join('');
  return { html, js: fs.readFileSync(outJs, 'utf8'), css: fs.readFileSync(outCss, 'utf8') };
}

function buildDataset(prefix: 'p1' | 'p2') {
  const mkConv = (id: string, title: string, updatedAt: string) => ({
    id, kind: 'group', title, replyMode: 'lead', cwd: `/repo/${id}`, keepAlive: true,
    members: [{ conversationId: id, partnerId: 'alpha', harness: 'agy', role: 'lead', position: 0, lastSeenSeq: 0 }],
    createdAt: '2026-12-19T00:00:00.000Z', updatedAt,
  });
  const mkMsg = (conversationId: string, id: string, rowId: number, content: string, threadId: string | null = null) => ({
    id, rowId, streamSeq: rowId, conversationId, threadId, senderKind: 'partner', senderId: 'alpha',
    content, mentions: [], createdAt: '2026-12-19T00:00:00.000Z',
  });
  if (prefix === 'p2') {
    const convP2 = mkConv('conv-p2', 'Profile Two Chat', '2026-12-19T03:00:00.000Z');
    const convP2Other = mkConv('conv-p2-other', 'Profile Two Other', '2026-12-19T02:00:00.000Z');
    return {
      convs: [convP2, convP2Other],
      threadsByConv: {} as Record<string, Array<{ id: string; conversationId: string; threadRootId: string; title: string; createdAt: string; updatedAt: string }>>,
      messagesByScope: {
        'conv-p2::root': [mkMsg('conv-p2', 'msg_p2_1', 1, 'Profile 2 primary message')],
        'conv-p2-other::root': [mkMsg('conv-p2-other', 'msg_p2_other_1', 1, 'Profile 2 other message')],
      } as Record<string, ReturnType<typeof mkMsg>[]>,
    };
  }
  const convA = mkConv('conv-a', 'Alpha Lounge', '2026-12-19T05:00:00.000Z');
  const convB = mkConv('conv-b', 'Beta Engineering', '2026-12-19T04:00:00.000Z');
  const convC = mkConv('conv-c', 'Gamma Release', '2026-12-19T03:00:00.000Z');
  const convD = mkConv('conv-d', 'Delta Slow', '2026-12-19T02:00:00.000Z');
  const convE = mkConv('conv-e', 'Epsilon Back', '2026-12-19T01:00:00.000Z');
  const thread2 = { id: 'th-2', conversationId: 'conv-b', threadRootId: 'msg_b_root_1', title: 'Thread Two', createdAt: '2026-12-19T00:00:00.000Z', updatedAt: '2026-12-19T02:00:00.000Z' };
  const threadC = { id: 'th-c', conversationId: 'conv-c', threadRootId: 'msg_c_root_1', title: 'Thread C', createdAt: '2026-12-19T00:00:00.000Z', updatedAt: '2026-12-19T01:00:00.000Z' };
  const threadD = { id: 'th-d', conversationId: 'conv-d', threadRootId: 'msg_d_root_1', title: 'Thread D', createdAt: '2026-12-19T00:00:00.000Z', updatedAt: '2026-12-19T01:00:00.000Z' };
  const threadE = { id: 'th-e', conversationId: 'conv-e', threadRootId: 'msg_e_root_1', title: 'Thread E', createdAt: '2026-12-19T00:00:00.000Z', updatedAt: '2026-12-19T01:00:00.000Z' };
  const threadMsgsB = Array.from({ length: 45 }, (_, idx) => {
    const row = idx + 1;
    return mkMsg('conv-b', row === 4 ? 'msg_target_old' : `msg_th_${row}`, row, `Thread reply #${row}`, 'th-2');
  });
  return {
    convs: [convA, convB, convC, convD, convE],
    threadsByConv: { 'conv-b': [thread2], 'conv-c': [threadC], 'conv-d': [threadD], 'conv-e': [threadE] },
    messagesByScope: {
      'conv-a::root': [mkMsg('conv-a', 'msg_a_1', 1, 'Source conversation message')],
      'conv-b::root': [mkMsg('conv-b', 'msg_b_root_1', 1, 'Root target message in Beta'), mkMsg('conv-b', 'msg_b_root_2', 2, 'Latest root message in Beta')],
      'conv-b::th-2': threadMsgsB,
      'conv-c::root': [mkMsg('conv-c', 'msg_c_root_1', 1, 'Root in Gamma')],
      'conv-c::th-c': [mkMsg('conv-c', 'msg_c_fast', 1, 'Fast target in Gamma', 'th-c')],
      'conv-d::root': [mkMsg('conv-d', 'msg_d_root_1', 1, 'Root in Delta')],
      'conv-d::th-d': [mkMsg('conv-d', 'msg_d_slow', 1, 'Slow target in Delta', 'th-d')],
      'conv-e::root': [mkMsg('conv-e', 'msg_e_root_1', 1, 'Root in Epsilon')],
      'conv-e::th-e': [mkMsg('conv-e', 'msg_e_slow', 1, 'Slow target in Epsilon', 'th-e')],
    },
  };
}

function handleMessageRequest(
  reqUrl: URL,
  data: ReturnType<typeof buildDataset>,
  res: http.ServerResponse,
): boolean {
  const match = /^\/api\/conversations\/([^/]+)\/messages$/.exec(reqUrl.pathname);
  if (!match) return false;
  const convId = decodeURIComponent(match[1]);
  const tid = reqUrl.searchParams.get('threadId');
  const scopeKey = `${convId}::${tid ?? 'root'}`;
  const all = data.messagesByScope[scopeKey] ?? [];
  const limit = Number(reqUrl.searchParams.get('limit') ?? 30);
  const before = reqUrl.searchParams.get('beforeRowId');
  const filtered = before ? all.filter((m) => m.rowId < Number(before)) : all;
  const slice = filtered.slice(Math.max(0, filtered.length - limit));
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({
    ok: true,
    data: { messages: slice, hasMore: slice.length < filtered.length, oldestRowId: slice[0]?.rowId ?? null, newestRowId: slice[slice.length - 1]?.rowId ?? null },
  }));
  return true;
}

function startFixtureServer(bundle: { html: string; js: string; css: string }, profile: 'p1' | 'p2' = 'p1') {
  const data = buildDataset(profile);
  const sseSockets = new Set<http.ServerResponse>();
  const delayedConvIds = new Set<string>();
  const releaseByConv = new Map<string, () => void>();
  const arrivedWaiters = new Map<string, () => void>();
  let seq = 10;

  const server = http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
    const origin = req.headers.origin;
    if (origin) {
      res.setHeader('access-control-allow-origin', origin);
      res.setHeader('access-control-allow-credentials', 'true');
      res.setHeader('access-control-allow-methods', 'GET,POST,PATCH,PUT,DELETE,OPTIONS');
      res.setHeader('access-control-allow-headers', 'content-type,authorization,x-mbot-caller-kind,x-mbot-caller-id');
    }
    if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }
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
    const thMatch = /^\/api\/conversations\/([^/]+)\/threads$/.exec(reqUrl.pathname);
    if (thMatch && delayedConvIds.has(decodeURIComponent(thMatch[1]))) {
      const cid = decodeURIComponent(thMatch[1]);
      arrivedWaiters.get(cid)?.();
      arrivedWaiters.delete(cid);
      await new Promise<void>((r) => { releaseByConv.set(cid, r); });
    }
    if (handleMessageRequest(reqUrl, data, res)) return;
    if (reqUrl.pathname.endsWith('/companion')) {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: { code: 'NOT_FOUND', message: 'No companion snapshot' } }));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    const send = (payload: unknown) => res.end(JSON.stringify({ ok: true, data: payload }));
    if (reqUrl.pathname === '/api/health') return send({ ok: true, latestSeq: 1, uptimeMs: 1 });
    if (reqUrl.pathname === '/api/partners') return send([{ partnerId: 'alpha', name: 'Alpha', defaultHarness: 'agy', enabled: true }]);
    if (reqUrl.pathname === '/api/conversations') return send(data.convs);
    if (reqUrl.pathname === '/api/projects') return send({ projects: [], defaultCreationRoot: '' });
    if (thMatch) return send(data.threadsByConv[decodeURIComponent(thMatch[1])] ?? []);
    if (reqUrl.pathname === '/api/settings') return send({});
    if (reqUrl.pathname === '/api/engines/status') return send({ engines: [] });
    if (reqUrl.pathname === '/api/models/catalog') return send({ models: [] });
    if (reqUrl.pathname === '/api/imports/scan') return send({ candidates: [] });
    if (reqUrl.pathname === '/api/capabilities') return send({ skills: [], mcpServers: [], tools: [] });
    return send([]);
  });

  return new Promise<{
    baseUrl: string;
    emitNotification: (notif: Record<string, unknown>, fixedSeq?: number) => void;
    holdConvThreads: (convId: string) => Promise<void>;
    releaseConvThreads: (convId: string) => void;
    close: () => Promise<void>;
  }>((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      resolve({
        baseUrl: `http://127.0.0.1:${port}`,
        emitNotification: (notification, fixedSeq) => {
          const usedSeq = fixedSeq ?? (seq += 1);
          const env = { seq: usedSeq, conversationId: notification.conversationId, threadId: notification.threadId ?? null, timestamp: '2026-12-19T02:00:00.000Z', isReplay: false, payload: { type: 'notification', notification } };
          const frame = `event: notification\ndata: ${JSON.stringify(env)}\n\n`;
          for (const sock of sseSockets) sock.write(frame);
        },
        holdConvThreads: (convId) => {
          delayedConvIds.add(convId);
          return new Promise<void>((done) => { arrivedWaiters.set(convId, done); });
        },
        releaseConvThreads: (convId) => {
          delayedConvIds.delete(convId);
          releaseByConv.get(convId)?.();
          releaseByConv.delete(convId);
        },
        close: () => new Promise<void>((done) => {
          for (const s of sseSockets) s.end();
          server.close(() => done());
          server.closeAllConnections();
        }),
      });
    });
  });
}

async function launchChromeAndConnect(chromeBin: string, profileDir: string) {
  const proc: ChildProcess = spawn(chromeBin, [
    `--user-data-dir=${profileDir}`,
    '--headless=new',
    '--remote-debugging-port=0',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-gpu',
    '--disable-background-networking',
    '--disable-sync',
    '--mute-audio',
    '--disable-extensions',
    'about:blank',
  ], { stdio: ['ignore', 'ignore', 'pipe'] });

  const wsBrowserUrl = await new Promise<string>((resolve, reject) => {
    let stderr = '';
    const timer = setTimeout(() => reject(new Error(`Chrome CDP startup timeout: ${stderr}`)), 12000);
    proc.stderr?.on('data', (chunk) => {
      stderr += String(chunk);
      const match = /DevTools listening on (ws:\/\/[^\s]+)/.exec(stderr);
      if (match) { clearTimeout(timer); resolve(match[1]); }
    });
    proc.once('exit', (code) => { clearTimeout(timer); reject(new Error(`Chrome exited (${code}): ${stderr}`)); });
  });

  const devOrigin = new URL(wsBrowserUrl).origin.replace('ws://', 'http://');
  const targets = (await (await fetch(`${devOrigin}/json/list`)).json()) as Array<{ type: string; webSocketDebuggerUrl?: string }>;
  const pageTarget = targets.find((item) => item.type === 'page' && item.webSocketDebuggerUrl);
  assert.ok(pageTarget?.webSocketDebuggerUrl, 'Expected Chrome page target');
  const cdp = await CdpSession.connect(pageTarget.webSocketDebuggerUrl);
  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');

  return {
    cdp,
    close: async () => {
      try { await Promise.race([cdp.send('Browser.close'), new Promise((r) => setTimeout(r, 800))]); } catch { /* ignore */ }
      cdp.close();
      proc.stderr?.destroy();
      if (!proc.killed && proc.exitCode === null) {
        proc.kill('SIGTERM');
        await new Promise<void>((done) => {
          const t = setTimeout(() => { if (proc.exitCode === null) proc.kill('SIGKILL'); done(); }, 1500);
          proc.once('exit', () => { clearTimeout(t); done(); });
        });
      }
      proc.unref();
    },
  };
}

async function waitForExpression(cdp: CdpSession, expr: string, timeoutMs = 8000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await cdp.evaluate<boolean>(`Boolean(${expr})`)) return;
    await new Promise((r) => setTimeout(r, 40));
  }
  const diag = await cdp.evaluate<string>(`JSON.stringify({
    title: document.title,
    url: window.location.pathname + window.location.search,
    toasts: document.querySelectorAll('.mbot-toast').length,
    store: window.__NOTIF_API__?.getStoreSnapshot?.() ?? null,
    targetRect: document.querySelector('[data-message-id="msg_target_old"]')?.getBoundingClientRect?.() ?? null,
    targetClass: document.querySelector('[data-message-id="msg_target_old"]')?.className ?? null,
    scrollRect: document.querySelector('.mbot-thread-drawer__scroll, .mbot-chat-stream')?.getBoundingClientRect?.() ?? null,
  })`);
  throw new Error(`Timed out waiting for expression: ${expr}; diag=${diag}; logs=${cdp.logs.join(' | ')}`);
}

async function measureToastRects(cdp: CdpSession, index = -1) {
  return cdp.evaluate<{
    count: number;
    btnRight: number; btnHeight: number; btnCx: number; btnCy: number;
    closeCx: number; closeCy: number; bodyCx: number; bodyCy: number;
    hasActivateBtn: boolean; docOverflow: boolean;
  }>(`(() => {
    const toasts = document.querySelectorAll('.mbot-toast');
    const toast = toasts[${index} < 0 ? toasts.length + (${index}) : ${index}];
    const btn = toast.querySelector('[data-testid="toast-activate-btn"]');
    const close = toast.querySelector('.mbot-toast__close');
    const body = toast.querySelector('.mbot-toast__body');
    const br = (btn || body).getBoundingClientRect();
    const cr = close.getBoundingClientRect();
    const bodyr = body.getBoundingClientRect();
    return {
      count: toasts.length,
      btnRight: Math.round(br.right), btnHeight: Math.round(br.height),
      btnCx: br.left + br.width / 2, btnCy: br.top + br.height / 2,
      closeCx: cr.left + cr.width / 2, closeCy: cr.top + cr.height / 2,
      bodyCx: bodyr.left + bodyr.width / 2, bodyCy: bodyr.top + bodyr.height / 2,
      hasActivateBtn: Boolean(btn),
      docOverflow: document.documentElement.scrollWidth > window.innerWidth,
    };
  })()`);
}

async function runMobileTouchChecks(cdp: CdpSession, emitNotification: (n: Record<string, unknown>, seq?: number) => void) {
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
  await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });

  // 1. Mobile fallback toast tap -> canonical nav + thread + older message viewport reveal
  emitNotification({
    id: 'mob-1', kind: 'partner_reply', title: 'Alpha in Thread', body: 'Open deep reply',
    conversationId: 'conv-b', threadId: 'th-2', messageId: 'msg_target_old',
    deepLink: '?conv=conv-b&thread=th-2&msg=msg_target_old', createdAt: '2026-12-19T02:00:00.000Z',
  });
  await waitForExpression(cdp, `document.querySelector('[data-testid="toast-activate-btn"]')`);
  const mobToast = await measureToastRects(cdp);
  assert.ok(mobToast.hasActivateBtn && mobToast.btnRight <= 390 && mobToast.btnHeight >= 36 && !mobToast.docOverflow);

  await cdp.tapPoint(mobToast.btnCx, mobToast.btnCy);
  await waitForExpression(cdp, `window.location.pathname === '/chat/conv-b' && window.location.search === '?thread=th-2&msg=msg_target_old'`);
  await waitForExpression(cdp, `window.__NOTIF_API__.isMessageRevealedInViewport('msg_target_old')`);

  // 2. Double tap guard
  await cdp.evaluate(`window.__NOTIF_API__.clearAllToasts(); window.__NOTIF_PROBE__.customActivations = 0; window.__NOTIF_API__.showCountedActivatableToast('Double tap test', 'Tap twice');`);
  await waitForExpression(cdp, `document.querySelector('[data-testid="toast-activate-btn"]')`);
  const dblRect = await measureToastRects(cdp);
  await cdp.tapPoint(dblRect.btnCx, dblRect.btnCy);
  await cdp.tapPoint(dblRect.btnCx, dblRect.btnCy);
  await waitForExpression(cdp, `window.__NOTIF_PROBE__.customActivations === 1 && !document.querySelector('[data-testid="toast-activate-btn"]')`);

  // 3. Close vs activation isolation + inert generic toast + auto-dismiss
  await cdp.evaluate(`window.__NOTIF_API__.clearAllToasts(); window.__NOTIF_PROBE__.customActivations = 0; window.__NOTIF_API__.showCountedActivatableToast('Close isolation', 'Dismiss only');`);
  await waitForExpression(cdp, `document.querySelector('[data-testid="toast-activate-btn"]')`);
  const closeRect = await measureToastRects(cdp);
  await cdp.tapPoint(closeRect.closeCx, closeRect.closeCy);
  await waitForExpression(cdp, `!document.querySelector('.mbot-toast')`);
  assert.equal(await cdp.evaluate<number>(`window.__NOTIF_PROBE__.customActivations`), 0);

  await cdp.evaluate(`window.__NOTIF_API__.showGenericToast('Saved setting', 'Plain feedback');`);
  await waitForExpression(cdp, `document.querySelector('[data-testid="toast-success"]')`);
  const genRect = await measureToastRects(cdp);
  assert.equal(genRect.hasActivateBtn, false);
  await cdp.tapPoint(genRect.bodyCx, genRect.bodyCy);
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(await cdp.evaluate<number>(`document.querySelectorAll('.mbot-toast').length`), 1);
  await cdp.tapPoint(genRect.closeCx, genRect.closeCy);
  await waitForExpression(cdp, `!document.querySelector('.mbot-toast')`);

  await cdp.evaluate(`window.__NOTIF_API__.showTimedToast('Auto timer toast', 280);`);
  await waitForExpression(cdp, `document.querySelector('[data-testid="toast-info"]')`);
  await waitForExpression(cdp, `!document.querySelector('.mbot-toast')`, 3000);
}

async function runDesktopAndHardeningChecks(
  cdp: CdpSession,
  server1: Awaited<ReturnType<typeof startFixtureServer>>,
  server2: Awaited<ReturnType<typeof startFixtureServer>>,
) {
  await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: false });
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
  await cdp.evaluate(`window.__NOTIF_API__.selectConversation('conv-a');`);
  await waitForExpression(cdp, `window.__NOTIF_API__.getStoreSnapshot().activeConversationId === 'conv-a' && window.location.pathname === '/chat/conv-a'`);

  // 1. Desktop Browser Notification click (granted) -> canonical nav + thread + viewport reveal + back navigation
  await cdp.evaluate(`window.__NOTIF_API__.enableBrowserNotification(); window.__NOTIF_PROBE__.focusCalls = 0;`);
  server1.emitNotification({
    id: 'desk-1', kind: 'partner_reply', title: 'Desktop Web Notification', body: 'Open thread message',
    conversationId: 'conv-b', threadId: 'th-2', messageId: 'msg_target_old', createdAt: '2026-12-19T02:01:00.000Z',
  });
  await waitForExpression(cdp, `window.__NOTIF_PROBE__.desktopNotifications.length === 1`);
  assert.equal(await cdp.evaluate<boolean>(`window.__NOTIF_API__.clickLatestBrowserNotification()`), true);
  await waitForExpression(cdp, `window.__NOTIF_API__.isMessageRevealedInViewport('msg_target_old')`);
  assert.equal(await cdp.evaluate<number>(`window.__NOTIF_PROBE__.focusCalls`), 1);

  // Manual browser back returns to conv-a
  await cdp.evaluate(`while (window.location.pathname !== '/chat/conv-a') { window.history.back(); break; }`);
  await new Promise((r) => setTimeout(r, 80));
  if ((await cdp.evaluate<string>(`window.location.pathname`)) !== '/chat/conv-a') {
    await cdp.evaluate(`window.history.back();`);
  }
  await waitForExpression(cdp, `window.__NOTIF_API__.getStoreSnapshot().activeConversationId === 'conv-a' && window.location.pathname === '/chat/conv-a'`);

  // 2. Same SSE seq with distinct IDs -> both shown; duplicate ID -> deduped; slow A (conv-d) vs fast B (conv-c)
  await cdp.evaluate(`window.__NOTIF_API__.disableBrowserNotification(); window.__NOTIF_API__.clearAllToasts();`);
  const convDInFlight = server1.holdConvThreads('conv-d');
  server1.emitNotification({
    id: 'same-seq-a', kind: 'partner_reply', title: 'Slow A', body: 'Delta thread',
    conversationId: 'conv-d', threadId: 'th-d', messageId: 'msg_d_slow', createdAt: '2026-12-19T02:02:00.000Z',
  }, 88);
  server1.emitNotification({
    id: 'same-seq-b', kind: 'partner_reply', title: 'Fast B', body: 'Gamma thread',
    conversationId: 'conv-c', threadId: 'th-c', messageId: 'msg_c_fast', createdAt: '2026-12-19T02:02:01.000Z',
  }, 88);
  server1.emitNotification({
    id: 'same-seq-a', kind: 'partner_reply', title: 'Duplicate A', body: 'Should dedupe',
    conversationId: 'conv-d', threadId: 'th-d', messageId: 'msg_d_slow', createdAt: '2026-12-19T02:02:02.000Z',
  }, 88);
  await waitForExpression(cdp, `document.querySelectorAll('.mbot-toast').length === 2`);

  const slowToastRect = await measureToastRects(cdp, 0);
  const fastToastRect = await measureToastRects(cdp, 1);
  await cdp.clickPoint(slowToastRect.btnCx, slowToastRect.btnCy);
  await convDInFlight;
  await cdp.clickPoint(fastToastRect.btnCx, fastToastRect.btnCy);
  await waitForExpression(cdp, `window.__NOTIF_API__.getStoreSnapshot().activeConversationId === 'conv-c' && window.__NOTIF_API__.isMessageRevealedInViewport('msg_c_fast')`);

  // Release slow A: must NOT override conv-c or clear/break B
  server1.releaseConvThreads('conv-d');
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(await cdp.evaluate<string>(`window.__NOTIF_API__.getStoreSnapshot().activeConversationId`), 'conv-c');
  assert.equal(await cdp.evaluate<string>(`window.location.pathname`), '/chat/conv-c');

  // 3. Manual back navigation cancels in-flight slow E
  await cdp.evaluate(`window.__NOTIF_API__.clearAllToasts(); window.__NOTIF_API__.selectConversation('conv-a');`);
  await waitForExpression(cdp, `window.__NOTIF_API__.getStoreSnapshot().activeConversationId === 'conv-a' && window.location.pathname === '/chat/conv-a'`);
  const convEInFlight = server1.holdConvThreads('conv-e');
  server1.emitNotification({
    id: 'slow-back-cancel', kind: 'partner_reply', title: 'Slow Back Cancel', body: 'Should abort on back',
    conversationId: 'conv-e', threadId: 'th-e', messageId: 'msg_e_slow', createdAt: '2026-12-19T02:03:00.000Z',
  });
  await waitForExpression(cdp, `document.querySelector('[data-testid="toast-activate-btn"]')`);
  const backCancelRect = await measureToastRects(cdp);
  await cdp.clickPoint(backCancelRect.btnCx, backCancelRect.btnCy);
  await convEInFlight;
  await cdp.evaluate(`window.history.back();`);
  await waitForExpression(cdp, `window.location.pathname === '/chat/conv-c'`);
  server1.releaseConvThreads('conv-e');
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(await cdp.evaluate<string>(`window.__NOTIF_API__.getStoreSnapshot().activeConversationId`), 'conv-c');

  // 4. Missing/invalid targets validate before mutation -> keep conv-a route & URL untouched
  await cdp.evaluate(`window.__NOTIF_API__.clearAllToasts(); window.__NOTIF_API__.selectConversation('conv-a');`);
  await waitForExpression(cdp, `window.__NOTIF_API__.getStoreSnapshot().activeConversationId === 'conv-a' && window.location.pathname === '/chat/conv-a'`);

  for (const [id, payload, expectedDetail] of [
    ['bad-conv', { conversationId: 'conv_missing_999' }, 'conv_missing_999'],
    ['bad-thread', { conversationId: 'conv-b', threadId: 'th_missing_888' }, 'th_missing_888'],
    ['bad-msg', { conversationId: 'conv-b', threadId: null, messageId: 'msg_missing_777' }, 'msg_missing_777'],
  ] as const) {
    await cdp.evaluate(`window.__NOTIF_API__.clearAllToasts();`);
    server1.emitNotification({ id, kind: 'partner_reply', title: 'Bad Target', body: 'Warn only', createdAt: '2026-12-19T02:04:00.000Z', ...payload });
    await waitForExpression(cdp, `document.querySelector('[data-testid="toast-activate-btn"]')`);
    const rect = await measureToastRects(cdp);
    await cdp.clickPoint(rect.btnCx, rect.btnCy);
    await waitForExpression(cdp, `document.querySelector('[data-testid="toast-warning"]')`);
    assert.match(await cdp.evaluate<string>(`document.querySelector('[data-testid="toast-warning"]').textContent || ''`), new RegExp(expectedDetail));
    assert.equal(await cdp.evaluate<string>(`window.location.pathname`), '/chat/conv-a');
    assert.equal(await cdp.evaluate<string>(`window.__NOTIF_API__.getStoreSnapshot().activeConversationId`), 'conv-a');
  }

  const untrustedOk = await cdp.evaluate<boolean>(`window.__NOTIF_API__.activateRawNotification({ id: 'evil-1', kind: 'system', title: 'Evil', body: 'Evil', deepLink: 'https://evil.example/phish', createdAt: '2026-12-19T02:05:00.000Z' })`);
  assert.equal(untrustedOk, false);
  assert.equal(await cdp.evaluate<string>(`window.location.pathname`), '/chat/conv-a');

  // 5. Profile/client switch -> old toast from server1 does NOT navigate server2; same ID on server2 works
  await cdp.evaluate(`window.__NOTIF_API__.clearAllToasts();`);
  server1.emitNotification({
    id: 'shared-profile-id', kind: 'partner_reply', title: 'Old Profile Toast', body: 'From profile 1',
    conversationId: 'conv-b', threadId: 'th-2', messageId: 'msg_target_old', createdAt: '2026-12-19T02:06:00.000Z',
  });
  await waitForExpression(cdp, `document.querySelector('[data-testid="toast-activate-btn"]')`);
  const oldToastRect = await measureToastRects(cdp);

  await cdp.evaluate(`window.__NOTIF_API__.setDaemonBaseUrl(${JSON.stringify(server2.baseUrl)});`);
  await waitForExpression(cdp, `window.__NOTIF_API__.getStoreSnapshot().activeConversationId === 'conv-p2' && window.__NOTIF_API__.getStoreSnapshot().connectionStatus === 'connected'`);
  await cdp.clickPoint(oldToastRect.btnCx, oldToastRect.btnCy);
  await waitForExpression(cdp, `document.querySelector('[data-testid="toast-warning"]')`);
  assert.equal(await cdp.evaluate<string>(`window.__NOTIF_API__.getStoreSnapshot().activeConversationId`), 'conv-p2');

  await cdp.evaluate(`window.__NOTIF_API__.clearAllToasts();`);
  server2.emitNotification({
    id: 'shared-profile-id', kind: 'partner_reply', title: 'Profile 2 Notification', body: 'Same ID on profile 2',
    conversationId: 'conv-p2-other', messageId: 'msg_p2_other_1', createdAt: '2026-12-19T02:07:00.000Z',
  });
  await waitForExpression(cdp, `document.querySelector('[data-testid="toast-activate-btn"]')`);
  const p2Rect = await measureToastRects(cdp);
  await cdp.clickPoint(p2Rect.btnCx, p2Rect.btnCy);
  await waitForExpression(cdp, `window.__NOTIF_API__.getStoreSnapshot().activeConversationId === 'conv-p2-other' && window.__NOTIF_API__.isMessageRevealedInViewport('msg_p2_other_1')`);
}

describe('Real headless Chrome CDP mobile touchscreen & desktop mouse notification activation on actual App (A-154)', () => {
  it('verifies actual App with touch/mouse, viewport reveal, delayed responses, same-seq events, back nav, and profile switch', async () => {
    const chromeBin = findChromeBinary();
    assert.ok(chromeBin, 'BLOCKER: No Chrome/Chromium binary found on host.');

    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mbot-a154-cdp-'));
    const profileDir = path.join(tempDir, 'chrome-profile');
    fs.mkdirSync(profileDir, { recursive: true });
    const bundle = await compileFixtureBundle(tempDir);
    const server1 = await startFixtureServer(bundle, 'p1');
    const server2 = await startFixtureServer(bundle, 'p2');
    const browser = await launchChromeAndConnect(chromeBin, profileDir);

    try {
      await browser.cdp.send('Page.bringToFront');
      await browser.cdp.send('Page.navigate', { url: server1.baseUrl });
      await waitForExpression(browser.cdp, `window.__MBOT_READY__ === true`, 15000);
      await waitForExpression(browser.cdp, `window.__NOTIF_API__.getStoreSnapshot().connectionStatus === 'connected'`, 8000);
      await browser.cdp.evaluate(`window.__NOTIF_API__.selectConversation('conv-a');`);
      await waitForExpression(browser.cdp, `window.__NOTIF_API__.getStoreSnapshot().activeConversationId === 'conv-a' && window.location.pathname === '/chat/conv-a'`, 8000);

      await runMobileTouchChecks(browser.cdp, server1.emitNotification);
      await runDesktopAndHardeningChecks(browser.cdp, server1, server2);
      assert.equal(browser.cdp.logs.length, 0, `Unexpected browser console/runtime errors: ${browser.cdp.logs.join(' | ')}`);
    } finally {
      await browser.close();
      await server1.close();
      await server2.close();
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
