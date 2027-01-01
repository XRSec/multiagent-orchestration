/**
 * Purpose: Unit, SSR, and real headless Chrome (desktop click + mobile touch) verification for A-159 More-menu Find in Chat.
 * Context: Verifies ConversationHeaderBar More menu Find-in-Chat placement before archive/delete, menu close, focus, scope isolation, and drafts across desktop and mobile.
 * Exports/Usage: Executed via `node --test --test-timeout=60000 packages/web-ui/tests/a159-conversation-menu-search.test.ts`.
 * Prerequisites: Node >= 22.18, packages/web-ui/node_modules/esbuild, typescript, and local Google Chrome / Chromium binary.
 */
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import { createRequire, registerHooks } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ts from 'typescript';
import type { ConversationRecord } from '../src/types/index.ts';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WEB_UI_ROOT = path.resolve(HERE, '..');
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

function makeConversation(overrides: Partial<ConversationRecord> = {}): ConversationRecord {
  return {
    id: 'conv-a159',
    kind: 'group',
    title: 'A-159 Test Chat',
    replyMode: 'lead',
    cwd: '/repo/a159',
    keepAlive: true,
    members: [{ conversationId: 'conv-a159', partnerId: 'alpha', harness: 'agy', role: 'lead', position: 0, lastSeenSeq: 0 }],
    createdAt: '2026-12-19T00:00:00.000Z',
    updatedAt: '2026-12-19T00:00:00.000Z',
    ...overrides,
  };
}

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

  async getCenterPoint(selector: string): Promise<{ x: number; y: number }> {
    const box = await this.evaluate<{ x: number; y: number } | null>(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return null;
      const r = el.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) return null;
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    })()`);
    assert.ok(box, `Missing visible target for ${selector}`);
    return box;
  }

  async clickSelector(selector: string): Promise<void> {
    const box = await this.getCenterPoint(selector);
    await this.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: box.x, y: box.y, button: 'left', clickCount: 1 });
    await this.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: box.x, y: box.y, button: 'left', clickCount: 1 });
  }

  async tapSelector(selector: string): Promise<void> {
    const box = await this.getCenterPoint(selector);
    await this.send('Input.synthesizeTapGesture', {
      x: Math.round(box.x),
      y: Math.round(box.y),
      duration: 50,
      tapCount: 1,
      gestureSourceType: 'touch',
    });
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

window.__A159_PROBE__ = {
  selectConversation: (id) => daemonStore.selectConversation(id),
  openThread: (cid, tid) => daemonStore.openThread(cid, tid),
  closeThread: () => daemonStore.closeThread(),
  setDraft: (cid, tid, text) => daemonStore.setDraft(cid, tid, text),
  getDraft: (cid, tid) => daemonStore.getState().draftsByScope[toScopeKey(cid, tid ?? null)] ?? '',
  getSnapshot: () => {
    const s = daemonStore.getState();
    return {
      activeConversationId: s.activeConversationId,
      activeThreadId: s.activeThreadId,
      convCount: s.conversations.length,
      loadedCount: s.activeConversationId ? (s.messagesByScope[toScopeKey(s.activeConversationId, s.activeThreadId)]?.length ?? 0) : 0,
      rootLoadedCount: s.activeConversationId ? (s.messagesByScope[toScopeKey(s.activeConversationId, null)]?.length ?? 0) : 0,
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

function buildDataset() {
  const mkMsg = (conversationId: string, id: string, rowId: number, content: string, threadId: string | null = null): FixtureMessage => ({
    id, rowId, streamSeq: rowId, conversationId, threadId,
    senderKind: rowId % 2 === 0 ? 'partner' : 'user', senderId: rowId % 2 === 0 ? 'alpha' : 'human',
    content, mentions: [], createdAt: '2026-12-19T00:00:00.000Z',
  });
  const convMainMsgs = Array.from({ length: 60 }, (_, idx) => {
    const rowId = idx + 1;
    if (rowId === 3) return mkMsg('conv-main', 'msg_main_3', rowId, '历史早期消息：远程解锁_A159');
    if (rowId === 55) return mkMsg('conv-main', 'msg_main_55', rowId, '近期消息：远程解锁_A159');
    return mkMsg('conv-main', `msg_main_${rowId}`, rowId, `常规主群消息 #${rowId}`);
  });
  const threadMsgs = [mkMsg('conv-main', 'msg_thr_1', 61, '话题专属关键词_TopicOnly', 'thr-1')];
  const dmMsgs = [mkMsg('conv-dm', 'msg_dm_1', 70, 'DM专属消息 DM_Only_Token')];
  const convs = [
    {
      id: 'conv-main', kind: 'group', title: 'Main Engineering', replyMode: 'lead', cwd: '/repo/main', keepAlive: true,
      members: [{ conversationId: 'conv-main', partnerId: 'alpha', harness: 'agy', role: 'lead', position: 0, lastSeenSeq: 0 }],
      createdAt: '2026-12-19T00:00:00.000Z', updatedAt: '2026-12-19T05:00:00.000Z',
    },
    {
      id: 'conv-dm', kind: 'dm', title: 'Alpha Direct', replyMode: 'lead', cwd: '/repo/dm', keepAlive: true,
      members: [{ conversationId: 'conv-dm', partnerId: 'alpha', harness: 'agy', role: 'lead', position: 0, lastSeenSeq: 0 }],
      createdAt: '2026-12-19T00:00:00.000Z', updatedAt: '2026-12-19T04:00:00.000Z',
    },
  ];
  const threadsByConv: Record<string, unknown[]> = {
    'conv-main': [{ id: 'thr-1', conversationId: 'conv-main', threadRootId: 'msg_main_55', title: 'Topic One', createdAt: '2026-12-19T00:00:00.000Z', updatedAt: '2026-12-19T05:00:00.000Z' }],
  };
  const messagesByScope: Record<string, FixtureMessage[]> = {
    'conv-main::root': convMainMsgs,
    'conv-main::thr-1': threadMsgs,
    'conv-dm::root': dmMsgs,
  };
  return { convs, threadsByConv, messagesByScope };
}

function startFixtureServer(bundle: { html: string; js: string; css: string }) {
  const data = buildDataset();
  const sseSockets = new Set<http.ServerResponse>();
  const trashedIds: string[] = [];

  const server = http.createServer((req, res) => {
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
    const convPatchMatch = /^\/api\/conversations\/([^/]+)$/.exec(reqUrl.pathname);
    if (convPatchMatch && req.method === 'PATCH') {
      const cid = decodeURIComponent(convPatchMatch[1]);
      let rawBody = '';
      req.on('data', (chunk: Buffer) => { rawBody += chunk.toString('utf8'); });
      req.on('end', () => {
        const body = rawBody ? JSON.parse(rawBody) as { trashed?: boolean; archived?: boolean } : {};
        const conv = data.convs.find((c) => c.id === cid);
        if (body.trashed) trashedIds.push(cid);
        if (conv && body.trashed !== undefined) Object.assign(conv, { trashedAt: body.trashed ? '2026-12-19T06:00:00.000Z' : null });
        if (conv && body.archived !== undefined) Object.assign(conv, { archivedAt: body.archived ? '2026-12-19T06:00:00.000Z' : null });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, data: conv ?? { id: cid } }));
      });
      return;
    }
    const msgMatch = /^\/api\/conversations\/([^/]+)\/messages$/.exec(reqUrl.pathname);
    if (msgMatch) {
      const convId = decodeURIComponent(msgMatch[1]);
      const rawThread = reqUrl.searchParams.get('threadId');
      const threadId = rawThread && rawThread.length > 0 ? rawThread : null;
      const all = data.messagesByScope[`${convId}::${threadId ?? 'root'}`] ?? [];
      const q = reqUrl.searchParams.get('q');
      if (q !== null) {
        const needle = q.trim().toLowerCase();
        const matches = needle
          ? all.filter((m) => m.content.toLowerCase().includes(needle)).map((m) => ({ messageId: m.id, rowId: m.rowId, streamSeq: m.streamSeq, occurrenceCount: 1 }))
          : [];
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, data: { query: q.trim(), conversationId: convId, threadId, matches, totalOccurrences: matches.length } }));
        return;
      }
      const limit = Number(reqUrl.searchParams.get('limit') ?? '30');
      const before = reqUrl.searchParams.get('beforeRowId');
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
    if (reqUrl.pathname === '/api/partners') return send([{ partnerId: 'alpha', name: 'Alpha', description: 'Alpha partner', defaultHarness: 'agy', enabled: true }]);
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

  return new Promise<{ baseUrl: string; trashedIds: string[]; close: () => Promise<void> }>((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      resolve({
        baseUrl: `http://127.0.0.1:${port}`,
        trashedIds,
        close: () => new Promise<void>((done) => { for (const s of sseSockets) s.end(); server.closeAllConnections?.(); server.close(() => done()); }),
      });
    });
  });
}

async function launchChrome(url: string): Promise<{ proc: ChildProcess; cdp: CdpSession; userDataDir: string }> {
  const chrome = findChromeBinary();
  assert.ok(chrome, 'Chrome/Chromium binary must exist');
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mbot-a159-chrome-'));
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

describe('A-159 MoreMenuDropdown unit, placement & budget checks', () => {
  it('places Find in Chat before archive/delete across group, DM, archived, and trashed conversations without persistent header button', async () => {
    ensureTsxHooks();
    const { initUiI18n, i18n } = await import('../src/i18n/index.ts');
    initUiI18n();
    const { ConversationHeaderBar, MoreMenuDropdown } = await import('../src/features/chat/ConversationHeaderBar.tsx');
    const { getChatFindBusSnapshot, resetChatFindBus } = await import('../src/features/chat/chatFindBus.ts');

    const headerHtml = renderToStaticMarkup(createElement(ConversationHeaderBar, { conversation: makeConversation() }));
    assert.equal(headerHtml.includes('data-testid="more-menu-find-in-chat"'), false);
    assert.equal(headerHtml.includes('data-testid="header-find-in-chat"'), false);
    assert.equal(headerHtml.includes(i18n.t('sidebar:topNav.findInChat')), false);

    const groupMembers = [
      { conversationId: 'conv-grp', partnerId: 'lead-orchestrator', harness: 'agy' as const, role: 'lead' as const, position: 0, lastSeenSeq: 0 },
      { conversationId: 'conv-grp', partnerId: 'default', harness: 'agy' as const, role: 'specialist' as const, position: 1, lastSeenSeq: 0 },
    ];
    const variants: Array<{ label: string; conv: ConversationRecord; secondBoundary: string | null; expectDanger: boolean; expectPartnerSettings?: boolean }> = [
      { label: 'group', conv: makeConversation({ id: 'conv-grp', kind: 'group', members: groupMembers }), secondBoundary: 'data-testid="more-menu-rename"', expectDanger: false },
      { label: 'dm', conv: makeConversation({ id: 'conv-dm', kind: 'dm' }), secondBoundary: 'data-testid="more-menu-archive"', expectDanger: true },
      { label: 'dedicated-dm', conv: makeConversation({ id: 'conv-ded', kind: 'dm', dedicatedPartnerId: 'default' }), secondBoundary: 'data-testid="more-menu-rename"', expectDanger: false, expectPartnerSettings: true },
      { label: 'archived', conv: makeConversation({ id: 'conv-arc', kind: 'group', members: groupMembers, archivedAt: '2026-12-19T01:00:00.000Z' }), secondBoundary: 'data-testid="more-menu-rename"', expectDanger: false },
      { label: 'trashed', conv: makeConversation({ id: 'conv-tr', kind: 'dm', trashedAt: '2026-12-19T02:00:00.000Z' }), secondBoundary: 'data-testid="more-menu-restore"', expectDanger: true },
    ];
    for (const v of variants) {
      const html = renderToStaticMarkup(createElement(MoreMenuDropdown, {
        conversation: v.conv, activeSubagentEntry: null, onClose: () => undefined,
        onOpenGroupSettings: () => undefined, onRename: () => undefined, onTrash: () => undefined, onPermanentDelete: () => undefined,
      }));
      const findIdx = html.indexOf('data-testid="more-menu-find-in-chat"');
      assert.ok(findIdx > 0, `${v.label} must render more-menu-find-in-chat`);
      if (v.secondBoundary) {
        const boundaryIdx = html.indexOf(v.secondBoundary);
        assert.ok(boundaryIdx > findIdx, `${v.label} must render Find in Chat before ${v.secondBoundary}`);
      }
      if (v.expectDanger) {
        const deleteIdx = html.indexOf('data-testid="more-menu-trash"') >= 0
          ? html.indexOf('data-testid="more-menu-trash"')
          : html.indexOf('data-testid="more-menu-permanent-delete"');
        assert.ok(deleteIdx > findIdx, `${v.label} must render Find in Chat before delete/trash`);
      } else {
        assert.equal(html.includes('data-testid="more-menu-archive"'), false, `${v.label} must hide archive in header more menu`);
        assert.equal(html.includes('data-testid="more-menu-trash"'), false, `${v.label} must hide trash in header more menu`);
        assert.equal(html.includes('data-testid="more-menu-permanent-delete"'), false, `${v.label} must hide permanent delete in header more menu`);
      }
      if (v.expectPartnerSettings) {
        assert.ok(html.includes('data-testid="more-menu-partner-settings"'), `${v.label} must render partner settings item`);
      }
      assert.ok(html.includes(i18n.t('sidebar:topNav.findInChat')), `${v.label} must reuse sidebar:topNav.findInChat`);
    }

    resetChatFindBus();
    const headerSrc = fs.readFileSync(path.join(WEB_UI_SRC, 'features/chat/ConversationHeaderBar.tsx'), 'utf8');
    assert.match(headerSrc, /requestOpenChatFind\(toScopeKey\(conversationId,\s*null\)\)/);
    assert.equal(headerSrc.split('\n').length <= 493, true, 'ConversationHeaderBar.tsx must remain <= 493 lines');
    assert.equal(getChatFindBusSnapshot().openRequestSeq, 0);
  });
});

describe('A-159 real browser desktop click & mobile Chrome touch verification', { skip: !HAS_CHROME }, () => {
  it('closes menu and opens/focuses scoped search on desktop click and mobile touch without physical keyboard', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mbot-a159-bundle-'));
    const bundle = await compileFixtureBundle(tempDir);
    const srv = await startFixtureServer(bundle);
    const browser = await launchChrome(srv.baseUrl);
    try {
      await waitForCondition(() => browser.cdp.evaluate<boolean>('Boolean(window.__MBOT_READY__) && window.__A159_PROBE__.getSnapshot().convCount >= 2'), 'app ready');
      await browser.cdp.evaluate(`window.__A159_PROBE__.selectConversation('conv-main')`);
      await waitForCondition(() => browser.cdp.evaluate<boolean>(
        `window.__A159_PROBE__.getSnapshot().activeConversationId === 'conv-main' && window.__A159_PROBE__.getSnapshot().rootLoadedCount === 30 && Boolean(document.querySelector('[data-testid="conversation-more-menu-btn"]'))`,
      ), 'conv-main loaded and header rendered');
      await browser.cdp.evaluate(`window.__A159_PROBE__.setDraft('conv-main', null, 'Keep A159 draft 草稿')`);

      // Desktop: no persistent search button in header bar
      const desktopPersistent = await browser.cdp.evaluate<boolean>(`Boolean(document.querySelector('.mbot-conv-header [data-testid="more-menu-find-in-chat"], .mbot-conv-header [data-testid="header-find-in-chat"]'))`);
      assert.equal(desktopPersistent, false);

      // Desktop click More -> Find in Chat before Archive/Trash
      await browser.cdp.clickSelector('[data-testid="conversation-more-menu-btn"]');
      await waitForCondition(() => browser.cdp.evaluate<boolean>(`Boolean(document.querySelector('[data-testid="more-menu-find-in-chat"]'))`), 'desktop menu open');
      const desktopOrderOk = await browser.cdp.evaluate<boolean>(`(() => {
        const items = Array.from(document.querySelectorAll('.mbot-header-more-menu [role="menuitem"]')).map((el) => el.getAttribute('data-testid'));
        const f = items.indexOf('more-menu-find-in-chat');
        const a = items.indexOf('more-menu-archive');
        const t = items.indexOf('more-menu-trash');
        return f >= 0 && a > f && t > f;
      })()`);
      assert.equal(desktopOrderOk, true, 'Desktop Find in Chat must appear before archive and trash');

      await browser.cdp.clickSelector('[data-testid="more-menu-find-in-chat"]');
      await waitForCondition(() => browser.cdp.evaluate<boolean>(
        `!document.querySelector('[data-testid="more-menu-conversation-scoped"]') && document.activeElement?.dataset?.testid === 'chat-search-input'`,
      ), 'desktop click closes menu and focuses search input');

      // Scope isolation: main chat search ignores topic-only & DM-only tokens, and opening with thread drawer open stays in main scope
      await browser.cdp.setSearchInputText('话题专属关键词_TopicOnly');
      await waitForCondition(() => browser.cdp.evaluate<boolean>(`(document.querySelector('[data-testid="chat-search-count"]')?.textContent || '') === '无匹配'`), 'main scope isolates topic token');
      await browser.cdp.setSearchInputText('DM_Only_Token');
      await waitForCondition(() => browser.cdp.evaluate<boolean>(`(document.querySelector('[data-testid="chat-search-count"]')?.textContent || '') === '无匹配'`), 'main scope isolates DM token');

      await browser.cdp.clickSelector('[data-testid="chat-search-close"]');
      await waitForCondition(() => browser.cdp.evaluate<boolean>(`!document.querySelector('[data-testid="chat-search-bar"]')`), 'close search bar');

      // Open thread drawer alongside main chat; header More -> Find in Chat still opens only main chat scope (never thread drawer)
      await browser.cdp.evaluate(`window.__A159_PROBE__.openThread('conv-main', 'thr-1')`);
      await waitForCondition(() => browser.cdp.evaluate<boolean>(`Boolean(document.querySelector('.mbot-thread-drawer [data-message-id="msg_thr_1"]'))`), 'thread drawer open');
      await browser.cdp.clickSelector('[data-testid="conversation-more-menu-btn"]');
      await waitForCondition(() => browser.cdp.evaluate<boolean>(`Boolean(document.querySelector('[data-testid="more-menu-find-in-chat"]'))`), 'menu open with thread drawer');
      await browser.cdp.clickSelector('[data-testid="more-menu-find-in-chat"]');
      await waitForCondition(() => browser.cdp.evaluate<boolean>(
        `Boolean(document.querySelector('.mbot-chat-outline-host [data-testid="chat-search-bar"]')) && !document.querySelector('.mbot-thread-drawer [data-testid="chat-search-bar"]') && document.activeElement?.dataset?.testid === 'chat-search-input'`,
      ), 'header More targets main scope and not thread drawer');
      await browser.cdp.clickSelector('[data-testid="chat-search-close"]');
      await browser.cdp.evaluate(`window.__A159_PROBE__.closeThread()`);
      await browser.cdp.clickSelector('[data-testid="right-sidebar-toggle-btn"]');
      await waitForCondition(() => browser.cdp.evaluate<boolean>(`!document.querySelector('[data-testid="workspace-hub-pane"]')`), 'right sidebar closed');

      // Switch to mobile Chrome touch viewport (390x844, touch enabled, no physical keyboard)
      await browser.cdp.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
      await browser.cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
      await waitForCondition(() => browser.cdp.evaluate<boolean>(`document.querySelector('.mbot-shell')?.classList.contains('mbot-shell--mobile') === true`), 'mobile shell active');

      const mobileLayout = await browser.cdp.evaluate<{ overflow: boolean; persistent: boolean }>(`({
        overflow: document.documentElement.scrollWidth > window.innerWidth,
        persistent: Boolean(document.querySelector('.mbot-conv-header [data-testid="more-menu-find-in-chat"]')),
      })`);
      assert.equal(mobileLayout.overflow, false, 'Mobile viewport must not overflow horizontally');
      assert.equal(mobileLayout.persistent, false, 'Mobile header must not add persistent Find button');

      // Mobile touch tap More -> Find in Chat
      await browser.cdp.tapSelector('[data-testid="conversation-more-menu-btn"]');
      await waitForCondition(() => browser.cdp.evaluate<boolean>(`Boolean(document.querySelector('[data-testid="more-menu-find-in-chat"]'))`), 'mobile menu open via touch');
      const mobileMenuBounds = await browser.cdp.evaluate<{ menuRight: number; itemHitOk: boolean; beforeArchive: boolean }>(`(() => {
        const menu = document.querySelector('[data-testid="more-menu-conversation-scoped"]');
        const item = document.querySelector('[data-testid="more-menu-find-in-chat"]');
        const r = item.getBoundingClientRect();
        const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
        const items = Array.from(menu.querySelectorAll('[role="menuitem"]')).map((el) => el.getAttribute('data-testid'));
        return {
          menuRight: Math.round(menu.getBoundingClientRect().right),
          itemHitOk: Boolean(hit && (hit === item || item.contains(hit))),
          beforeArchive: items.indexOf('more-menu-find-in-chat') < items.indexOf('more-menu-archive') && items.indexOf('more-menu-find-in-chat') < items.indexOf('more-menu-trash'),
        };
      })()`);
      assert.ok(mobileMenuBounds.menuRight <= 390, `Mobile menu overflows viewport: ${mobileMenuBounds.menuRight}`);
      assert.equal(mobileMenuBounds.itemHitOk, true, 'Mobile Find in Chat menu item must pass hit-test');
      assert.equal(mobileMenuBounds.beforeArchive, true, 'Mobile Find in Chat must precede archive and trash');

      await browser.cdp.tapSelector('[data-testid="more-menu-find-in-chat"]');
      await waitForCondition(() => browser.cdp.evaluate<boolean>(
        `!document.querySelector('[data-testid="more-menu-conversation-scoped"]') && document.activeElement?.dataset?.testid === 'chat-search-input'`,
      ), 'mobile touch closes menu and focuses search input');

      // Search & navigate unloaded history via touch buttons only (no physical keyboard)
      await browser.cdp.setSearchInputText('远程解锁_A159');
      await waitForCondition(() => browser.cdp.evaluate<boolean>(`(document.querySelector('[data-testid="chat-search-count"]')?.textContent || '').includes('/ 2')`), 'mobile finds 2 matches');
      await browser.cdp.tapSelector('[data-testid="chat-search-prev"]');
      await waitForCondition(() => browser.cdp.evaluate<boolean>(`window.__A159_PROBE__.isMessageRevealedInStream('msg_main_3')`), 'mobile touch prev jumps to unloaded match');
      await browser.cdp.tapSelector('[data-testid="chat-search-close"]');
      await waitForCondition(() => browser.cdp.evaluate<boolean>(`!document.querySelector('[data-testid="chat-search-bar"]')`), 'mobile touch closes search');

      // Draft preserved
      assert.equal(await browser.cdp.evaluate<string>(`window.__A159_PROBE__.getDraft('conv-main', null)`), 'Keep A159 draft 草稿');

      // Switch to DM conversation on mobile touch -> opens search in DM only
      await browser.cdp.evaluate(`window.__A159_PROBE__.selectConversation('conv-dm')`);
      await waitForCondition(() => browser.cdp.evaluate<boolean>(`window.__A159_PROBE__.getSnapshot().activeConversationId === 'conv-dm'`), 'switched to DM');
      await browser.cdp.tapSelector('[data-testid="conversation-more-menu-btn"]');
      await waitForCondition(() => browser.cdp.evaluate<boolean>(`Boolean(document.querySelector('[data-testid="more-menu-find-in-chat"]'))`), 'DM menu open');
      await browser.cdp.tapSelector('[data-testid="more-menu-find-in-chat"]');
      await waitForCondition(() => browser.cdp.evaluate<boolean>(`!document.querySelector('[data-testid="more-menu-conversation-scoped"]') && document.activeElement?.dataset?.testid === 'chat-search-input'`), 'DM touch opens & focuses search');
      await browser.cdp.setSearchInputText('DM_Only_Token');
      await waitForCondition(() => browser.cdp.evaluate<boolean>(`(document.querySelector('[data-testid="chat-search-count"]')?.textContent || '') === '1 / 1'`), 'DM search matches 1 / 1');
      await browser.cdp.tapSelector('[data-testid="chat-search-close"]');

      // Archive / Trash still works intact
      await browser.cdp.tapSelector('[data-testid="conversation-more-menu-btn"]');
      await waitForCondition(() => browser.cdp.evaluate<boolean>(`Boolean(document.querySelector('[data-testid="more-menu-trash"]'))`), 'DM trash menu item visible');
      await browser.cdp.tapSelector('[data-testid="more-menu-trash"]');
      await waitForCondition(() => Promise.resolve(srv.trashedIds.includes('conv-dm')), 'trash action still executes');

      assert.deepEqual(browser.cdp.logs, [], `Unexpected console/runtime errors: ${browser.cdp.logs.join('; ')}`);
    } finally {
      browser.cdp.close();
      browser.proc.kill('SIGKILL');
      fs.rmSync(browser.userDataDir, { recursive: true, force: true });
      fs.rmSync(tempDir, { recursive: true, force: true });
      await srv.close();
    }
  });
});
