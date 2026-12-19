/**
 * Purpose: Real headless Chrome + CDP browser E2E verification for E-382 full-history in-conversation search against actual App.tsx.
 * Context: Verifies sidebar entry below New Chat, Ctrl/Cmd+F, Enter/Shift+Enter, Escape, CJK/literal search, unloaded history pagination, drafts, and topic/main/chat/server isolation.
 * Exports/Usage: Executed via `node --test --test-timeout=60000 packages/web-ui/tests/e382-chat-search-browser.test.ts`.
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
      const timer = setTimeout(() => { this.#pending.delete(id); reject(new Error(`CDP timeout on ${method}`)); }, 8000);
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

  async clickSelector(selector: string): Promise<void> {
    const box = await this.evaluate<{ x: number; y: number } | null>(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    })()`);
    assert.ok(box, `Missing clickable element for ${selector}`);
    await this.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: box.x, y: box.y, button: 'left', clickCount: 1 });
    await this.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: box.x, y: box.y, button: 'left', clickCount: 1 });
  }

  async pressKey(key: string, code: string, keyCode: number, modifiers = 0): Promise<void> {
    await this.send('Input.dispatchKeyEvent', { type: 'keyDown', key, code, windowsVirtualKeyCode: keyCode, nativeVirtualKeyCode: keyCode, modifiers });
    await this.send('Input.dispatchKeyEvent', { type: 'keyUp', key, code, windowsVirtualKeyCode: keyCode, nativeVirtualKeyCode: keyCode, modifiers });
  }

  async setSearchInputText(text: string): Promise<void> {
    await this.evaluate(`(() => {
      const el = document.querySelector('[data-testid="chat-search-input"]');
      if (!el) throw new Error('chat-search-input missing');
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
      setter.call(el, ${JSON.stringify(text)});
      el.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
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
import ${p('features/chat/chat.css')};
import ${p('features/chat/chatSearch.css')};
import ${p('features/chat/conversationHeader.css')};
import ${p('features/composer/composer.css')};
import ${p('features/sidebar/sidebar.css')};
import ${p('features/threads-cards/threadsCards.css')};
import ${p('features/workspace-hub/workspaceHub.css')};
import { createRoot } from 'react-dom/client';
import { initUiI18n } from ${p('i18n/index.ts')};
import { App } from ${p('App.tsx')};
import { daemonStore } from ${p('store/daemonStore.ts')};
import { toScopeKey } from ${p('types/index.ts')};

window.__SEARCH_PROBE__ = {
  selectConversation: (id) => daemonStore.selectConversation(id),
  openThread: (cid, tid) => daemonStore.openThread(cid, tid),
  setDraft: (cid, tid, text) => daemonStore.setDraft(cid, tid, text),
  getDraft: (cid, tid) => daemonStore.getState().draftsByScope[toScopeKey(cid, tid ?? null)] ?? '',
  setDaemonBaseUrl: (url) => daemonStore.setDaemonBaseUrl(url),
  getSnapshot: () => {
    const s = daemonStore.getState();
    return {
      activeNav: s.activeNav,
      activeConversationId: s.activeConversationId,
      activeThreadId: s.activeThreadId,
      daemonBaseUrl: s.daemonBaseUrl,
      connectionStatus: s.connectionStatus,
      convCount: s.conversations.length,
      loadedCount: s.activeConversationId ? (s.messagesByScope[toScopeKey(s.activeConversationId, s.activeThreadId)]?.length ?? 0) : 0,
    };
  },
  getHighlightCounts: () => {
    if (typeof CSS === 'undefined' || !CSS.highlights) return { all: 0, active: 0 };
    return {
      all: CSS.highlights.get('mbot-chat-search')?.size ?? 0,
      active: CSS.highlights.get('mbot-chat-search-active')?.size ?? 0,
    };
  },
  isMessageRevealedInStream: (msgId) => {
    const el = document.querySelector('[data-message-id="' + msgId + '"]');
    if (!el) return false;
    const stream = el.closest('.mbot-chat-stream');
    const er = el.getBoundingClientRect();
    if (er.width <= 0 || er.height <= 0) return false;
    if (!stream) return true;
    const sr = stream.getBoundingClientRect();
    return er.bottom > sr.top && er.top < sr.bottom;
  },
};

initUiI18n();
createRoot(document.getElementById('root')).render(<App />);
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
      entryPoints: [entryPath], bundle: true, format: 'esm', jsx: 'automatic',
      outfile: outJs, nodePaths: [path.join(WEB_UI_ROOT, 'node_modules')],
      define: { 'process.env.NODE_ENV': '"development"' },
    });
  } finally {
    await esbuild.stop?.();
  }
  const html = [
    '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8" />',
    '<meta name="viewport" content="width=device-width, initial-scale=1.0" />',
    '<link rel="stylesheet" href="/bundle.css" /></head><body><div id="root"></div>',
    '<script>localStorage.setItem("mbot.daemonBaseUrl", window.location.origin);</script>',
    '<script type="module" src="/bundle.js"></script></body></html>',
  ].join('');
  return { html, js: fs.readFileSync(outJs, 'utf8'), css: fs.readFileSync(outCss, 'utf8') };
}

interface FixtureMessage {
  id: string; rowId: number; streamSeq: number; conversationId: string;
  threadId: string | null; senderKind: 'user' | 'partner'; senderId: string;
  content: string; mentions: string[]; createdAt: string;
}

function buildServerDataset(mode: 'primary' | 'secondary') {
  const mkConv = (id: string, title: string, updatedAt: string) => ({
    id, kind: 'group', title, replyMode: 'lead', cwd: `/repo/${id}`, keepAlive: true,
    members: [{ conversationId: id, partnerId: 'alpha', harness: 'agy', role: 'lead', position: 0, lastSeenSeq: 0 }],
    createdAt: '2026-12-19T00:00:00.000Z', updatedAt,
  });
  const mkMsg = (conversationId: string, id: string, rowId: number, content: string, threadId: string | null = null): FixtureMessage => ({
    id, rowId, streamSeq: rowId, conversationId, threadId,
    senderKind: rowId % 2 === 0 ? 'partner' : 'user', senderId: rowId % 2 === 0 ? 'alpha' : 'human',
    content, mentions: [], createdAt: '2026-12-19T00:00:00.000Z',
  });
  if (mode === 'secondary') {
    const srv2Msgs = Array.from({ length: 40 }, (_, idx) => {
      const rowId = idx + 1;
      return rowId === 2
        ? mkMsg('conv-srv2', 'msg_s2_2', rowId, 'Server2 远程解锁 unique_s2')
        : mkMsg('conv-srv2', `msg_s2_${rowId}`, rowId, `Server2 history #${rowId}`);
    });
    return {
      convs: [mkConv('conv-srv2', 'Server Two Chat', '2026-12-19T04:00:00.000Z')],
      threadsByConv: {} as Record<string, unknown[]>,
      messagesByScope: { 'conv-srv2::root': srv2Msgs } as Record<string, FixtureMessage[]>,
    };
  }
  const mainMsgs = Array.from({ length: 60 }, (_, idx) => {
    const rowId = idx + 1;
    if (rowId === 3) return mkMsg('conv-main', 'msg_main_3', rowId, '历史早期消息：检查 远程解锁 以及 foo.bar() [ERROR] 100%');
    if (rowId === 55) return mkMsg('conv-main', 'msg_main_55', rowId, '近期消息：再次验证 远程解锁 和 foo.bar() [ERROR]');
    return mkMsg('conv-main', `msg_main_${rowId}`, rowId, `常规主群历史消息 #${rowId}`);
  });
  const threadMsgs = [
    mkMsg('conv-main', 'msg_thr_1', 61, '话题专属关键词_TopicOnly 以及 远程解锁', 'thr-1'),
  ];
  const otherMsgs = [mkMsg('conv-other', 'msg_other_1', 70, 'Other chat secret message')];
  return {
    convs: [
      mkConv('conv-main', 'Main Engineering', '2026-12-19T05:00:00.000Z'),
      mkConv('conv-other', 'Other Chat', '2026-12-19T04:00:00.000Z'),
    ],
    threadsByConv: {
      'conv-main': [{ id: 'thr-1', conversationId: 'conv-main', threadRootId: 'msg_main_55', title: 'Topic One', createdAt: '2026-12-19T00:00:00.000Z', updatedAt: '2026-12-19T05:00:00.000Z' }],
    },
    messagesByScope: {
      'conv-main::root': mainMsgs,
      'conv-main::thr-1': threadMsgs,
      'conv-other::root': otherMsgs,
    } as Record<string, FixtureMessage[]>,
  };
}

function countOccurrences(haystackLower: string, needleLower: string): number {
  let count = 0; let pos = 0;
  while (pos <= haystackLower.length - needleLower.length) {
    const idx = haystackLower.indexOf(needleLower, pos);
    if (idx === -1) break;
    count += 1; pos = idx + needleLower.length;
  }
  return count;
}

function startFixtureServer(bundle: { html: string; js: string; css: string }, mode: 'primary' | 'secondary') {
  const data = buildServerDataset(mode);
  const sseSockets = new Set<http.ServerResponse>();
  const searchRequests: Array<{ convId: string; threadId: string | null; q: string }> = [];
  const beforeRowRequests: Array<{ convId: string; beforeRowId: number }> = [];
  let delayedSearchGate: (() => void) | null = null;
  let holdSlowStale = false;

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
    if (reqUrl.pathname === '/' || reqUrl.pathname.startsWith('/chat/')) { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); res.end(bundle.html); return; }
    if (reqUrl.pathname === '/bundle.js') { res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8' }); res.end(bundle.js); return; }
    if (reqUrl.pathname === '/bundle.css') { res.writeHead(200, { 'content-type': 'text/css; charset=utf-8' }); res.end(bundle.css); return; }
    if (reqUrl.pathname === '/api/events') {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
      res.write(': ok\n\n'); sseSockets.add(res); req.on('close', () => sseSockets.delete(res)); return;
    }

    const msgMatch = /^\/api\/conversations\/([^/]+)\/messages$/.exec(reqUrl.pathname);
    if (msgMatch) {
      const convId = decodeURIComponent(msgMatch[1]);
      const rawThread = reqUrl.searchParams.get('threadId');
      const threadId = rawThread && rawThread.length > 0 ? rawThread : null;
      const scopeKey = `${convId}::${threadId ?? 'root'}`;
      const all = data.messagesByScope[scopeKey] ?? [];
      const q = reqUrl.searchParams.get('q');
      if (q !== null) {
        searchRequests.push({ convId, threadId, q });
        if (holdSlowStale && q === 'slow_stale_token') {
          await new Promise<void>((r) => { delayedSearchGate = r; });
        }
        const trimmed = q.trim();
        const needle = trimmed.toLowerCase();
        const matches = trimmed
          ? all.map((m) => ({ messageId: m.id, rowId: m.rowId, streamSeq: m.streamSeq, occurrenceCount: countOccurrences(m.content.toLowerCase(), needle) })).filter((m) => m.occurrenceCount > 0)
          : [];
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, data: { query: trimmed, conversationId: convId, threadId, matches, totalOccurrences: matches.reduce((s, m) => s + m.occurrenceCount, 0) } }));
        return;
      }
      const limit = Number(reqUrl.searchParams.get('limit') ?? '30');
      const before = reqUrl.searchParams.get('beforeRowId');
      if (before) beforeRowRequests.push({ convId, beforeRowId: Number(before) });
      const filtered = before ? all.filter((m) => m.rowId < Number(before)) : all;
      const slice = filtered.slice(Math.max(0, filtered.length - limit));
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, data: { messages: slice, hasMore: slice.length < filtered.length, oldestRowId: slice[0]?.rowId ?? null, newestRowId: slice[slice.length - 1]?.rowId ?? null } }));
      return;
    }

    const thMatch = /^\/api\/conversations\/([^/]+)\/threads$/.exec(reqUrl.pathname);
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
    searchRequests: typeof searchRequests;
    beforeRowRequests: typeof beforeRowRequests;
    enableSlowStale: () => void;
    releaseSlowStale: () => void;
    close: () => Promise<void>;
  }>((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      resolve({
        baseUrl: `http://127.0.0.1:${port}`,
        searchRequests,
        beforeRowRequests,
        enableSlowStale: () => { holdSlowStale = true; },
        releaseSlowStale: () => { holdSlowStale = false; delayedSearchGate?.(); delayedSearchGate = null; },
        close: () => new Promise<void>((done) => { for (const s of sseSockets) s.end(); server.close(() => done()); }),
      });
    });
  });
}

async function launchChrome(url: string): Promise<{ proc: ChildProcess; cdp: CdpSession; userDataDir: string }> {
  const chrome = findChromeBinary();
  assert.ok(chrome, 'Chrome/Chromium binary must exist');
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mbot-e382-chrome-'));
  const proc = spawn(chrome, [
    '--headless=new', '--no-sandbox', '--disable-gpu', '--remote-debugging-port=0',
    `--user-data-dir=${userDataDir}`, '--window-size=1280,840', url,
  ], { stdio: ['ignore', 'pipe', 'pipe'] });
  const wsUrl = await new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Chrome CDP timeout')), 12000);
    let stderr = '';
    proc.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
      const m = /DevTools listening on (ws:\/\/[^\s]+)/.exec(stderr);
      if (m) { clearTimeout(timer); resolve(m[1]); }
    });
    proc.once('exit', (code) => { clearTimeout(timer); reject(new Error(`Chrome exited (${code}): ${stderr}`)); });
  });
  const basePort = new URL(wsUrl).port;
  const targets = await (await fetch(`http://127.0.0.1:${basePort}/json/list`)).json() as Array<{ type?: string; webSocketDebuggerUrl?: string }>;
  const page = targets.find((t) => t.type === 'page' && t.webSocketDebuggerUrl) ?? targets[0];
  assert.ok(page?.webSocketDebuggerUrl, 'Missing CDP page target');
  const cdp = await CdpSession.connect(page.webSocketDebuggerUrl);
  await cdp.send('Runtime.enable');
  await cdp.send('Page.enable');
  return { proc, cdp, userDataDir };
}

async function waitForCondition(fn: () => Promise<boolean>, label: string, timeoutMs = 6000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error(`Timed out waiting for: ${label}`);
}

const HAS_CHROME = Boolean(findChromeBinary());

describe('E-382 real browser full-history chat search E2E', { skip: !HAS_CHROME }, () => {
  it('verifies sidebar entry, Ctrl+F, Enter/Shift+Enter, Escape, CJK/literal unloaded history scroll, drafts & isolation', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mbot-e382-bundle-'));
    const bundle = await compileFixtureBundle(tempDir);
    const srv1 = await startFixtureServer(bundle, 'primary');
    const srv2 = await startFixtureServer(bundle, 'secondary');
    const browser = await launchChrome(srv1.baseUrl);
    try {
      await waitForCondition(() => browser.cdp.evaluate<boolean>('Boolean(window.__MBOT_READY__) && Boolean(document.querySelector(\'[data-testid="sidebar-find-in-chat"]\')) && window.__SEARCH_PROBE__.getSnapshot().convCount >= 2'), 'app bootstrapped');

      // 1. Sidebar entry exists directly below New Chat and is disabled when on Home (no active chat).
      await browser.cdp.evaluate(`window.__SEARCH_PROBE__.selectConversation(null)`);
      await waitForCondition(() => browser.cdp.evaluate<boolean>(`window.__SEARCH_PROBE__.getSnapshot().activeConversationId === null && Boolean(document.querySelector('[data-testid="sidebar-find-in-chat"][disabled]'))`), 'home activeConversationId null');
      const sidebarCheckHome = await browser.cdp.evaluate<{ ok: boolean; disabled: boolean; labels: string[] }>(`(() => {
        const nav = document.querySelector('.mbot-top-nav');
        const buttons = Array.from(nav?.querySelectorAll('button.mbot-nav-row') ?? []);
        const newIdx = buttons.findIndex((b) => (b.textContent || '').includes('新建对话') || (b.textContent || '').includes('New Chat'));
        const findIdx = buttons.findIndex((b) => b.dataset.testid === 'sidebar-find-in-chat');
        return { ok: newIdx >= 0 && findIdx === newIdx + 1, disabled: Boolean(buttons[findIdx]?.disabled), labels: buttons.map((b) => b.textContent || '') };
      })()`);
      assert.equal(sidebarCheckHome.ok, true, `Unexpected sidebar nav buttons: ${JSON.stringify(sidebarCheckHome)}`);
      assert.equal(sidebarCheckHome.disabled, true);

      // 2. Select conv-main, preserve a composer draft, click Sidebar Find in Chat -> opens & focuses search input.
      await browser.cdp.evaluate(`window.__SEARCH_PROBE__.selectConversation('conv-main')`);
      await waitForCondition(() => browser.cdp.evaluate<boolean>(`window.__SEARCH_PROBE__.getSnapshot().loadedCount === 30`), '30 initial messages');
      await browser.cdp.evaluate(`window.__SEARCH_PROBE__.setDraft('conv-main', null, 'Keep my draft 测试草稿')`);

      await browser.cdp.clickSelector('[data-testid="sidebar-find-in-chat"]');
      await waitForCondition(() => browser.cdp.evaluate<boolean>(`document.activeElement?.dataset?.testid === 'chat-search-input'`), 'sidebar click opens & focuses search');

      // 3. Escape closes bar, Ctrl+F re-opens bar on desktop web chat.
      await browser.cdp.pressKey('Escape', 'Escape', 27);
      await waitForCondition(() => browser.cdp.evaluate<boolean>(`!document.querySelector('[data-testid="chat-search-bar"]')`), 'Escape closes search');
      await browser.cdp.pressKey('f', 'KeyF', 70, 2); // Ctrl+F (modifiers=2)
      await waitForCondition(() => browser.cdp.evaluate<boolean>(`document.activeElement?.dataset?.testid === 'chat-search-input'`), 'Ctrl+F opens search');

      // 4. Search CJK + literal punctuation, verify count 2 matches including unloaded row 3, step with Enter/Shift+Enter to unloaded row 3!
      await browser.cdp.setSearchInputText('远程解锁');
      await waitForCondition(() => browser.cdp.evaluate<boolean>(`(document.querySelector('[data-testid="chat-search-count"]')?.textContent || '').includes('/ 2')`), 'count shows 2 matches');
      const hlLoaded = await browser.cdp.evaluate<{ all: number; active: number }>(`window.__SEARCH_PROBE__.getHighlightCounts()`);
      assert.ok(hlLoaded.active > 0, 'Active match should have CSS Custom Highlight');

      // Step to the unloaded match (msg_main_3 at rowId=3) via Shift+Enter (modifiers=8)
      await browser.cdp.pressKey('Enter', 'Enter', 13, 8);
      await waitForCondition(() => browser.cdp.evaluate<boolean>(`window.__SEARCH_PROBE__.isMessageRevealedInStream('msg_main_3')`), 'unloaded historical match msg_main_3 paginated & scrolled into view');
      assert.ok(srv1.beforeRowRequests.some((r) => r.convId === 'conv-main'), 'Pagination request should have fired');

      // Literal punctuation search (foo.bar() [ERROR])
      await browser.cdp.setSearchInputText('foo.bar() [ERROR]');
      await waitForCondition(() => browser.cdp.evaluate<boolean>(`(document.querySelector('[data-testid="chat-search-count"]')?.textContent || '').includes('/ 2')`), 'literal punctuation matches 2');
      await browser.cdp.pressKey('Enter', 'Enter', 13, 0);
      await waitForCondition(() => browser.cdp.evaluate<boolean>(`window.__SEARCH_PROBE__.getHighlightCounts().active > 0`), 'literal match highlighted');

      // Draft must still be preserved!
      const draftAfter = await browser.cdp.evaluate<string>(`window.__SEARCH_PROBE__.getDraft('conv-main', null)`);
      assert.equal(draftAfter, 'Keep my draft 测试草稿');

      // 5. Topic/Main isolation: Main search must NOT match thread-only token.
      await browser.cdp.setSearchInputText('话题专属关键词_TopicOnly');
      await waitForCondition(() => browser.cdp.evaluate<boolean>(`(document.querySelector('[data-testid="chat-search-count"]')?.textContent || '') === '无匹配'`), 'main chat isolates thread-only keyword');
      await browser.cdp.pressKey('Escape', 'Escape', 27);

      // Open ThreadDrawer, focus inside it, Ctrl+F -> searches Topic ONLY; Escape closes search bar WITHOUT closing ThreadDrawer!
      await browser.cdp.evaluate(`window.__SEARCH_PROBE__.openThread('conv-main', 'thr-1')`);
      await waitForCondition(() => browser.cdp.evaluate<boolean>(`Boolean(document.querySelector('.mbot-thread-drawer [data-message-id="msg_thr_1"]'))`), 'thread drawer rendered');
      await browser.cdp.clickSelector('.mbot-thread-drawer [data-message-id="msg_thr_1"]');
      await browser.cdp.pressKey('f', 'KeyF', 70, 2);
      await waitForCondition(() => browser.cdp.evaluate<boolean>(`Boolean(document.querySelector('.mbot-thread-drawer [data-testid="chat-search-bar"]'))`), 'Ctrl+F inside ThreadDrawer opens thread search bar');
      await browser.cdp.setSearchInputText('话题专属关键词_TopicOnly');
      await waitForCondition(() => browser.cdp.evaluate<boolean>(`(document.querySelector('.mbot-thread-drawer [data-testid="chat-search-count"]')?.textContent || '') === '1 / 1'`), 'thread search finds 1 / 1');
      await browser.cdp.pressKey('Escape', 'Escape', 27);
      await waitForCondition(() => browser.cdp.evaluate<boolean>(`!document.querySelector('[data-testid="chat-search-bar"]') && Boolean(document.querySelector('.mbot-thread-drawer'))`), 'Escape closes thread search bar without closing drawer');

      // 6. Chat switch + stale response guard.
      await browser.cdp.pressKey('f', 'KeyF', 70, 2);
      await waitForCondition(() => browser.cdp.evaluate<boolean>(`Boolean(document.querySelector('[data-testid="chat-search-input"]'))`), 'reopen main search');
      srv1.enableSlowStale();
      await browser.cdp.setSearchInputText('slow_stale_token');
      await new Promise((r) => setTimeout(r, 140)); // allow debounced fetch to enter flight
      await browser.cdp.evaluate(`window.__SEARCH_PROBE__.selectConversation('conv-other')`);
      srv1.releaseSlowStale();
      await waitForCondition(() => browser.cdp.evaluate<boolean>(`window.__SEARCH_PROBE__.getSnapshot().activeConversationId === 'conv-other'`), 'switched to conv-other');
      assert.equal(await browser.cdp.evaluate<boolean>(`Boolean(document.querySelector('[data-testid="chat-search-bar"]'))`), false);

      // 7. Server isolation: switching to srv2 resets search state and queries srv2 only.
      await browser.cdp.evaluate(`window.__SEARCH_PROBE__.setDaemonBaseUrl(${JSON.stringify(srv2.baseUrl)})`);
      await waitForCondition(() => browser.cdp.evaluate<boolean>(`window.__SEARCH_PROBE__.getSnapshot().daemonBaseUrl === ${JSON.stringify(srv2.baseUrl)}`), 'switched to srv2');
      await browser.cdp.evaluate(`window.__SEARCH_PROBE__.selectConversation('conv-srv2')`);
      await waitForCondition(() => browser.cdp.evaluate<boolean>(`window.__SEARCH_PROBE__.getSnapshot().loadedCount === 30`), 'srv2 conv loaded');
      await browser.cdp.pressKey('f', 'KeyF', 70, 2);
      await waitForCondition(() => browser.cdp.evaluate<boolean>(`Boolean(document.querySelector('[data-testid="chat-search-input"]'))`), 'open search on srv2');
      await browser.cdp.setSearchInputText('unique_s2');
      await waitForCondition(() => browser.cdp.evaluate<boolean>(`(document.querySelector('[data-testid="chat-search-count"]')?.textContent || '') === '1 / 1'`), 'srv2 search matches 1 / 1');
      await waitForCondition(() => browser.cdp.evaluate<boolean>(`window.__SEARCH_PROBE__.isMessageRevealedInStream('msg_s2_2')`), 'srv2 unloaded match revealed');
      assert.ok(srv2.searchRequests.some((r) => r.convId === 'conv-srv2' && r.q === 'unique_s2'));
      assert.deepEqual(browser.cdp.logs, [], `Unexpected browser console/runtime errors: ${browser.cdp.logs.join('; ')}`);
    } finally {
      browser.cdp.close();
      browser.proc.kill('SIGKILL');
      fs.rmSync(userDataDirOrEmpty(browser.userDataDir), { recursive: true, force: true });
      fs.rmSync(tempDir, { recursive: true, force: true });
      await srv1.close();
      await srv2.close();
    }
  });
});

function userDataDirOrEmpty(dir: string): string {
  return dir;
}
