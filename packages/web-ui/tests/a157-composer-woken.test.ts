/**
 * Purpose: Unit, SSR, and real-browser layout tests for A-157 suppressing all woken badges below ComposerBar.
 * Context: Verifies woken suppression regardless of turn activity or locale while preserving queued/steered/skipped/errors/A-150.
 * Exports/Usage: Executed via `node --test --test-timeout=60000 packages/web-ui/tests/a157-composer-woken.test.ts`.
 * Prerequisites: Node >= 22.18.0, react, react-dom/server, esbuild, and optional local Chrome/Chromium for CDP layout checks.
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
import ts from 'typescript';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { filterVisibleComposerDispatches as filterDirect } from '../src/features/composer/composerDispatchFilter.ts';
import {
  buildLiveChecklistState,
  filterVisibleComposerDispatches as filterFromModel,
  formatDispatchBadgeLabel,
} from '../src/features/composer/composerModel.ts';
import { i18n, initUiI18n } from '../src/i18n/index.ts';
import { daemonStore } from '../src/store/daemonStore.ts';
import type {
  ActivePartnerTurn,
  ConversationRecord,
  MessageDispatchResult,
  RegisteredPartnerRecord,
} from '../src/types/index.ts';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WEB_UI_ROOT = path.resolve(HERE, '..');
const WEB_UI_SRC = path.join(WEB_UI_ROOT, 'src');

let hooksReady = false;
function ensureTsxHooks(): void {
  if (hooksReady) return;
  hooksReady = true;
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

function makePartner(partnerId: string, name: string): RegisteredPartnerRecord {
  return {
    partnerId, name, description: name, defaultHarness: 'agy', modelTier: 'flash',
    allowedTools: [], skills: [], mcpServers: [], runtimeEpochSha256: `sha-${partnerId}`,
    updatedAt: '2026-12-19T12:00:00.000Z',
  };
}

function makeTurn(conversationId: string, partnerId: string, status: ActivePartnerTurn['status']): ActivePartnerTurn {
  return {
    daemonSessionId: `ds-${conversationId}-${partnerId}`,
    turnId: `turn-${conversationId}-${partnerId}`,
    partnerId,
    conversationId,
    threadId: null,
    status,
    textBuffer: status === 'running' ? 'Working...' : 'Done.',
    thinkingBuffer: '',
    toolCalls: {},
    toolCallOrder: [],
    startedAt: '2026-12-19T12:00:00.000Z',
    updatedAt: '2026-12-19T12:00:05.000Z',
  };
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

class CdpSession {
  readonly #ws: WebSocket;
  readonly #pending = new Map<number, { resolve: (v: unknown) => void; reject: (err: Error) => void }>();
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
      const timer = setTimeout(() => reject(new Error('CDP WebSocket connect timeout')), 8000);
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

  close(): void {
    this.#rejectAll('Session closed');
    this.#ws.close();
  }
}

async function launchChrome(chromeBin: string, userDataDir: string) {
  const proc: ChildProcess = spawn(chromeBin, [
    '--headless=new',
    '--no-sandbox',
    '--disable-gpu',
    '--disable-dev-shm-usage',
    '--remote-debugging-port=0',
    `--user-data-dir=${userDataDir}`,
    'about:blank',
  ], { stdio: ['ignore', 'ignore', 'pipe'] });

  const wsBrowserUrl = await new Promise<string>((resolve, reject) => {
    let stderr = '';
    const timer = setTimeout(() => reject(new Error(`Chrome startup timeout: ${stderr}`)), 12000);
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

function buildAppFixtureEntrySource(): string {
  const p = (rel: string) => JSON.stringify(path.join(WEB_UI_SRC, rel));
  return `
import ${p('styles/tokens.css')};
import ${p('styles/global.css')};
import { createRoot } from 'react-dom/client';
import { App } from ${p('App.tsx')};
import { i18n, initUiI18n } from ${p('i18n/index.ts')};
import { daemonStore } from ${p('store/daemonStore.ts')};
import { toScopeKey } from ${p('types/index.ts')};

window.__A157_API__ = {
  selectConversation: (id) => daemonStore.selectConversation(id),
  setDraft: (cid, tid, text) => daemonStore.setDraft(cid, tid, text),
  setLocale: async (lng) => { await i18n.changeLanguage(lng); },
  getLocale: () => i18n.language,
  getDispatches: (cid) => daemonStore.getState().lastDispatchesByScope[toScopeKey(cid, null)] ?? [],
  getMessageCount: (cid) => (daemonStore.getState().messagesByScope[toScopeKey(cid, null)] ?? []).length,
};

initUiI18n();
createRoot(document.getElementById('root')).render(<App />);
window.__MBOT_READY__ = true;
`;
}

async function compileAppBundle(tempDir: string): Promise<{ html: string; js: string; css: string }> {
  const require = createRequire(import.meta.url);
  const esbuild = require(path.join(WEB_UI_ROOT, 'node_modules/esbuild/lib/main.js')) as {
    build: (opts: Record<string, unknown>) => Promise<void>;
    stop?: () => Promise<void>;
  };
  const entryPath = path.join(tempDir, 'entry.tsx');
  const outJs = path.join(tempDir, 'bundle.js');
  const outCss = path.join(tempDir, 'bundle.css');
  fs.writeFileSync(entryPath, buildAppFixtureEntrySource(), 'utf8');
  try {
    await esbuild.build({
      entryPoints: [entryPath],
      bundle: true,
      format: 'esm',
      jsx: 'automatic',
      outfile: outJs,
      nodePaths: [path.join(WEB_UI_ROOT, 'node_modules')],
      define: { 'process.env.NODE_ENV': '"production"' },
    });
  } finally {
    await esbuild.stop?.();
  }
  const html = [
    '<!doctype html><html lang="en"><head><meta charset="utf-8" />',
    '<meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover" />',
    '<link rel="stylesheet" href="/bundle.css" /></head>',
    '<body><div id="root"></div>',
    '<script>localStorage.setItem("mbot.daemonBaseUrl", window.location.origin);localStorage.setItem("mbot.locale.v1", "en-US");</script>',
    '<script type="module" src="/bundle.js"></script></body></html>',
  ].join('');
  return { html, js: fs.readFileSync(outJs, 'utf8'), css: fs.readFileSync(outCss, 'utf8') };
}

function startMockDaemonServer(bundle: { html: string; js: string; css: string }) {
  const partners = [makePartner('alpha', 'Alpha'), makePartner('beta', 'Beta'), makePartner('gamma', 'Gamma')];
  const convWokenIdle: ConversationRecord = {
    id: 'conv-woken-idle', kind: 'group', title: 'Woken Idle Group', replyMode: 'mentioned', cwd: '/repo', keepAlive: true,
    members: [
      { conversationId: 'conv-woken-idle', partnerId: 'alpha', harness: 'agy', role: 'lead', position: 0, lastSeenSeq: 0 },
      { conversationId: 'conv-woken-idle', partnerId: 'beta', harness: 'agy', role: 'specialist', position: 1, lastSeenSeq: 0 },
    ],
    createdAt: '2026-12-19T12:00:00.000Z', updatedAt: '2026-12-19T12:00:00.000Z',
  };
  const convWokenActive: ConversationRecord = {
    id: 'conv-woken-active', kind: 'group', title: 'Woken Active Group', replyMode: 'mentioned', cwd: '/repo', keepAlive: true,
    members: [
      { conversationId: 'conv-woken-active', partnerId: 'alpha', harness: 'agy', role: 'lead', position: 0, lastSeenSeq: 0 },
      { conversationId: 'conv-woken-active', partnerId: 'beta', harness: 'agy', role: 'specialist', position: 1, lastSeenSeq: 0 },
      { conversationId: 'conv-woken-active', partnerId: 'gamma', harness: 'agy', role: 'specialist', position: 2, lastSeenSeq: 0 },
    ],
    createdAt: '2026-12-19T12:05:00.000Z', updatedAt: '2026-12-19T12:05:00.000Z',
  };
  const conversations = [convWokenIdle, convWokenActive];
  const sseClients = new Set<http.ServerResponse>();
  let nextSeq = 1;
  let nextDispatches: MessageDispatchResult[] = [{ partnerId: 'alpha', action: 'woken' }];

  const server = http.createServer((req, res) => {
    const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
    if (pathname === '/' || pathname.startsWith('/chat/')) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(bundle.html);
      return;
    }
    if (pathname === '/bundle.js') { res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8' }); res.end(bundle.js); return; }
    if (pathname === '/bundle.css') { res.writeHead(200, { 'content-type': 'text/css; charset=utf-8' }); res.end(bundle.css); return; }
    if (pathname === '/api/events') {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
      res.write(': ok\n\n');
      sseClients.add(res);
      req.on('close', () => sseClients.delete(res));
      return;
    }
    if (pathname.endsWith('/companion')) {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: { code: 'NOT_FOUND', message: 'No companion' } }));
      return;
    }
    const ok = (data: unknown) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ ok: true, data })); };
    if (pathname === '/api/health') return ok({ ok: true, keepDaemonAlive: true, activeSessions: 1, latestSeq: nextSeq, partnerCount: 3 });
    if (pathname === '/api/partners') return ok(partners);
    if (pathname === '/api/conversations') return ok(conversations);
    if (pathname === '/api/projects') return ok({ projects: [], defaultCreationRoot: '' });
    if (pathname === '/api/models' || pathname === '/api/models/catalog') return ok({ models: [] });
    if (pathname === '/api/models/routes' || pathname === '/api/smart-routes') return ok({ routes: [] });
    if (pathname === '/api/engines/status') return ok({ engines: [] });
    if (pathname === '/api/settings') return ok({ defaultHarness: 'agy', defaultStartupModel: null });
    if (pathname === '/api/imports/scan') return ok({ candidates: [] });
    if (pathname === '/api/capabilities') return ok({ skills: [], mcpServers: [], tools: [] });
    const convMatch = /^\/api\/conversations\/([^/]+)$/.exec(pathname);
    if (convMatch) {
      const cid = convMatch[1];
      const conv = conversations.find((c) => c.id === cid);
      if (conv) {
        const activeTurns = cid === 'conv-woken-active' ? [makeTurn(cid, 'alpha', 'running')] : [];
        return ok({ ...conv, pendingPermissions: [], activeTurns });
      }
    }
    const msgMatch = /^\/api\/conversations\/([^/]+)\/messages$/.exec(pathname);
    if (msgMatch && req.method === 'POST') {
      const cid = msgMatch[1];
      const seq = nextSeq++;
      let body = '';
      req.on('data', (chunk) => { body += String(chunk); });
      req.on('end', () => {
        const parsed = body ? (JSON.parse(body) as { content?: string }) : {};
        ok({
          userMessage: {
            id: `m-${seq}`, rowId: seq, streamSeq: seq, conversationId: cid, threadId: null,
            senderKind: 'user', senderId: 'user', content: parsed.content ?? 'hello', mentions: [],
            createdAt: '2026-12-19T12:06:00.000Z',
          },
          dispatches: nextDispatches,
        });
      });
      return;
    }
    if (msgMatch) return ok({ messages: [], hasMore: false, oldestRowId: null, newestRowId: null });
    return ok([]);
  });

  return new Promise<{
    baseUrl: string;
    setNextDispatches: (dispatches: MessageDispatchResult[]) => void;
    close: () => Promise<void>;
  }>((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as { port: number };
      resolve({
        baseUrl: `http://127.0.0.1:${addr.port}`,
        setNextDispatches: (dispatches) => { nextDispatches = dispatches; },
        close: async () => {
          for (const sock of sseClients) sock.end();
          server.closeAllConnections?.();
          await new Promise<void>((done) => server.close(() => done()));
        },
      });
    });
  });
}

async function waitForExpr(cdp: CdpSession, expr: string, timeoutMs = 8000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await cdp.evaluate<boolean>(`Boolean(${expr})`)) return;
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error(`Timed out waiting for: ${expr}; logs=${cdp.logs.join(' | ')}`);
}

async function sendDraftViaUiAndInspect(cdp: CdpSession, convId: string, draftText: string) {
  const prevCount = await cdp.evaluate<number>(`window.__A157_API__.getMessageCount(${JSON.stringify(convId)})`);
  await cdp.evaluate(`window.__A157_API__.setDraft(${JSON.stringify(convId)}, null, ${JSON.stringify(draftText)})`);
  await waitForExpr(cdp, `(() => {
    const btn = document.querySelector('.mbot-composer-send-btn:not(.mbot-composer-send-btn--stop):not(:disabled)');
    const ed = document.querySelector('.mbot-composer-rich-editor');
    return Boolean(btn && ed && ed.textContent && ed.textContent.includes(${JSON.stringify(draftText)}));
  })()`);
  await cdp.evaluate(`(() => {
    const sendBtn = document.querySelector('.mbot-composer-send-btn:not(.mbot-composer-send-btn--stop):not(:disabled)');
    if (sendBtn instanceof HTMLElement) sendBtn.click();
  })()`);
  await waitForExpr(cdp, `window.__A157_API__.getMessageCount(${JSON.stringify(convId)}) > ${prevCount}`);
  await new Promise((r) => setTimeout(r, 80));
  return cdp.evaluate<{
    metaBadges: string[];
    metaHeightPx: number;
    footerBottomDeltaPx: number;
    docOverflow: boolean;
    hasWokenText: boolean;
    hasSkippedText: boolean;
  }>(`(() => {
    const box = document.querySelector('.mbot-composer-box');
    const footer = box ? box.querySelector('.mbot-composer-footer') : null;
    const meta = box ? box.querySelector('.mbot-composer-meta') : null;
    const badges = meta ? Array.from(meta.querySelectorAll('.mbot-badge')).map((el) => (el.textContent || '').trim()) : [];
    const boxRect = box ? box.getBoundingClientRect() : null;
    const footerRect = footer ? footer.getBoundingClientRect() : null;
    const metaRect = meta ? meta.getBoundingClientRect() : null;
    const paddingBottomPx = box ? parseFloat(getComputedStyle(box).paddingBottom || '0') : 0;
    const fullText = (box ? box.textContent : '') || '';
    return {
      metaBadges: badges,
      metaHeightPx: metaRect ? Math.round(metaRect.height * 100) / 100 : -1,
      footerBottomDeltaPx: boxRect && footerRect ? Math.round((boxRect.bottom - footerRect.bottom - paddingBottomPx) * 100) / 100 : -1,
      docOverflow: document.documentElement.scrollWidth > window.innerWidth,
      hasWokenText: /已唤醒|\\bWoken\\b/.test(fullText),
      hasSkippedText: /已跳过|\\bSkipped\\b/.test(fullText),
    };
  })()`);
}

describe('A-157: Suppress all woken notices below composer across active/idle and locales', () => {
  it('suppresses woken in woken-only and mixed lists regardless of turn activity, while preserving queued/steered/checklist', async () => {
    ensureTsxHooks();
    const { filterVisibleComposerDispatches: filterFromIndex } = await import('../src/features/composer/index.ts');
    assert.equal(filterDirect, filterFromModel);
    assert.equal(filterDirect, filterFromIndex);

    const wokenOnly: MessageDispatchResult[] = [
      { partnerId: 'alpha', action: 'woken' },
      { partnerId: 'beta', action: 'woken' },
    ];
    const mixed: MessageDispatchResult[] = [
      { partnerId: 'alpha', action: 'woken' },
      { partnerId: 'beta', action: 'skipped', reason: 'not_mentioned' },
      { partnerId: 'gamma', action: 'queued', receipt: { recipientId: 'gamma', wakeKind: 'queued', queueDepth: 3, otherQueuedPreviews: [] } },
      { partnerId: 'delta', action: 'steered' },
    ];

    const turnStates: Array<Array<Pick<ActivePartnerTurn, 'partnerId' | 'status'>>> = [
      [],
      [{ partnerId: 'alpha', status: 'running' }],
      [{ partnerId: 'alpha', status: 'completed' }, { partnerId: 'beta', status: 'error' }],
      [{ partnerId: 'alpha', status: 'completed' }],
    ];

    for (const turns of turnStates) {
      assert.deepEqual(filterDirect(wokenOnly, turns), []);
      assert.deepEqual(
        filterDirect(mixed, turns).map((d) => `${d.partnerId}:${d.action}`),
        ['gamma:queued', 'delta:steered'],
      );
    }

    assert.deepEqual(filterDirect([]), []);

    // Preserve i18n formatting helpers and checklist queue collection
    initUiI18n();
    const prevLang = i18n.language;
    try {
      await i18n.changeLanguage('zh-CN');
      assert.equal(formatDispatchBadgeLabel({ partnerId: 'alpha', action: 'woken' }), 'alpha · 已唤醒');
      assert.equal(formatDispatchBadgeLabel({ partnerId: 'alpha', action: 'skipped' }), 'alpha · 已跳过');
      assert.equal(formatDispatchBadgeLabel(mixed[2]), 'gamma · 排队中 (3)');
      assert.equal(formatDispatchBadgeLabel(mixed[3]), 'delta · 已插话');

      await i18n.changeLanguage('en-US');
      assert.equal(formatDispatchBadgeLabel({ partnerId: 'alpha', action: 'woken' }), 'alpha · Woken');
      assert.equal(formatDispatchBadgeLabel({ partnerId: 'alpha', action: 'skipped' }), 'alpha · Skipped');
      assert.equal(formatDispatchBadgeLabel(mixed[2]), 'gamma · Queued (3)');
      assert.equal(formatDispatchBadgeLabel(mixed[3]), 'delta · Steered');
    } finally {
      await i18n.changeLanguage(prevLang);
    }

    const checklist = buildLiveChecklistState([], mixed);
    assert.equal(checklist.visible, true);
    assert.equal(checklist.queueDepth, 3);
    assert.equal(checklist.rows[0]?.partnerId, 'gamma');
  });

  it('renders ComposerBar SSR cleanly in zh-CN and en-US without woken badges or A-150 regressions', async (t) => {
    ensureTsxHooks();
    initUiI18n();
    const prevLang = i18n.language;
    const { ComposerBar } = await import('../src/features/composer/ComposerBar.tsx');
    const origFetch = globalThis.fetch;
    const origEs = (globalThis as { EventSource?: unknown }).EventSource;

    t.after(async () => {
      daemonStore.disconnectSse();
      globalThis.fetch = origFetch;
      if (origEs === undefined) delete (globalThis as { EventSource?: unknown }).EventSource;
      else (globalThis as { EventSource?: unknown }).EventSource = origEs;
      await i18n.changeLanguage(prevLang);
    });

    const conv: ConversationRecord = {
      id: 'conv-a157-ssr', kind: 'group', title: 'A157 SSR', replyMode: 'mentioned', cwd: '/repo', keepAlive: true,
      members: [
        { conversationId: 'conv-a157-ssr', partnerId: 'alpha', harness: 'agy', role: 'lead', position: 0, lastSeenSeq: 0 },
        { conversationId: 'conv-a157-ssr', partnerId: 'beta', harness: 'agy', role: 'specialist', position: 1, lastSeenSeq: 0 },
      ],
      createdAt: '2026-12-19T12:00:00.000Z', updatedAt: '2026-12-19T12:00:00.000Z',
    };
    const partners = [makePartner('alpha', 'Alpha'), makePartner('beta', 'Beta')];
    let activeTurns: ActivePartnerTurn[] = [];
    globalThis.fetch = async (input) => {
      const p = new URL(String(input)).pathname;
      const ok = (data: unknown) => new Response(JSON.stringify({ ok: true, data }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      if (p === '/api/partners') return ok(partners);
      if (p === '/api/conversations') return ok([conv]);
      if (p === '/api/conversations/conv-a157-ssr') return ok({ ...conv, pendingPermissions: [], activeTurns });
      if (p === '/api/health') return ok({ ok: true, keepDaemonAlive: true, activeSessions: activeTurns.length, latestSeq: 1, partnerCount: 2 });
      if (p === '/api/models') return ok({ models: [] });
      if (p === '/api/engines/status') return ok({ engines: [] });
      return ok([]);
    };
    (globalThis as { EventSource?: unknown }).EventSource = class { addEventListener(): void {} close(): void {} };

    await daemonStore.setDaemonBaseUrl('http://127.0.0.1:4397');

    for (const lng of ['zh-CN', 'en-US'] as const) {
      await i18n.changeLanguage(lng);
      for (const isActive of [false, true]) {
        activeTurns = isActive ? [makeTurn(conv.id, 'alpha', 'running')] : [];
        await daemonStore.selectConversation(conv.id);
        for (const compact of [false, true]) {
          const html = renderToStaticMarkup(createElement(ComposerBar, { conversationId: conv.id, threadId: null, compact }));
          assert.equal(html.includes('已唤醒'), false);
          assert.equal(html.includes('Woken'), false);
          assert.equal(html.includes('已跳过'), false);
          assert.equal(html.includes('mbot-composer-running-bar'), false);
          assert.equal(html.includes('mbot-composer-meta'), true);
          if (isActive) assert.match(html, /mbot-composer-send-btn--stop/);
        }
      }
    }
  });

  it('real browser desktop and mobile check: zero woken badges and zero empty row in en-US and zh-CN', async (t) => {
    const chromeBin = findChromeBinary();
    if (!chromeBin) {
      t.skip('No local Google Chrome / Chromium binary found');
      return;
    }

    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mbot-a157-browser-'));
    const profileDir = path.join(tempDir, 'chrome-profile');
    fs.mkdirSync(profileDir, { recursive: true });
    const bundle = await compileAppBundle(tempDir);
    const server = await startMockDaemonServer(bundle);
    const chrome = await launchChrome(chromeBin, profileDir);

    t.after(async () => {
      await chrome.close();
      await server.close();
      fs.rmSync(tempDir, { recursive: true, force: true });
    });

    const { cdp } = chrome;
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
    await cdp.send('Page.navigate', { url: server.baseUrl });
    await waitForExpr(cdp, 'window.__MBOT_READY__ === true && document.querySelector(".mbot-shell__sidebar") !== null');
    await cdp.evaluate('window.__A157_API__.selectConversation("conv-woken-idle")');
    await waitForExpr(cdp, 'document.querySelector(".mbot-composer-box") !== null');

    for (const locale of ['en-US', 'zh-CN'] as const) {
      await cdp.evaluate(`window.__A157_API__.setLocale(${JSON.stringify(locale)})`);
      for (const viewport of [
        { name: 'desktop', width: 1280, height: 800, mobile: false },
        { name: 'mobile', width: 390, height: 844, mobile: true },
      ]) {
        await cdp.send('Emulation.setDeviceMetricsOverride', {
          width: viewport.width, height: viewport.height, deviceScaleFactor: viewport.mobile ? 2 : 1, mobile: viewport.mobile,
        });

        // 1. Woken-only while idle & while active: zero badges, single compact meta row, zero bottom gap
        for (const convId of ['conv-woken-idle', 'conv-woken-active']) {
          await cdp.evaluate(`window.__A157_API__.selectConversation(${JSON.stringify(convId)})`);
          await waitForExpr(cdp, 'document.querySelector(".mbot-composer-rich-editor") !== null');
          server.setNextDispatches([{ partnerId: 'alpha', action: 'woken' }, { partnerId: 'beta', action: 'woken' }]);

          const res = await sendDraftViaUiAndInspect(cdp, convId, `ping-${locale}-${viewport.name}`);
          assert.deepEqual(res.metaBadges, [], `${locale} ${viewport.name} ${convId} expected 0 badges`);
          assert.equal(res.hasWokenText, false, `${locale} ${viewport.name} ${convId} leaked woken text`);
          assert.equal(res.hasSkippedText, false, `${locale} ${viewport.name} ${convId} leaked skipped text`);
          assert.ok(res.metaHeightPx > 0 && res.metaHeightPx <= 36, `${locale} ${viewport.name} ${convId} metaHeightPx=${res.metaHeightPx}`);
          assert.ok(Math.abs(res.footerBottomDeltaPx) <= 2, `${locale} ${viewport.name} ${convId} footerBottomDeltaPx=${res.footerBottomDeltaPx}`);
          assert.equal(res.docOverflow, false, `${locale} ${viewport.name} ${convId} horizontal overflow`);
        }

        // 2. Mixed dispatches on active conversation: queued & steered preserved, woken & skipped suppressed
        await cdp.evaluate('window.__A157_API__.selectConversation("conv-woken-active")');
        server.setNextDispatches([
          { partnerId: 'alpha', action: 'woken' },
          { partnerId: 'beta', action: 'skipped', reason: 'not_mentioned' },
          { partnerId: 'gamma', action: 'queued', receipt: { recipientId: 'gamma', wakeKind: 'queued', queueDepth: 2, otherQueuedPreviews: [] } },
          { partnerId: 'beta', action: 'steered' },
        ]);
        const mixed = await sendDraftViaUiAndInspect(cdp, 'conv-woken-active', `mixed-${locale}-${viewport.name}`);
        assert.equal(mixed.hasWokenText, false, `${locale} ${viewport.name} mixed leaked woken`);
        assert.equal(mixed.hasSkippedText, false, `${locale} ${viewport.name} mixed leaked skipped`);
        assert.equal(mixed.metaBadges.length, 2, `${locale} ${viewport.name} mixed should keep queued + steered badges`);
        assert.match(mixed.metaBadges[0], locale === 'zh-CN' ? /Gamma · 排队中 \(2\)/ : /Gamma · Queued \(2\)/);
        assert.match(mixed.metaBadges[1], locale === 'zh-CN' ? /Beta · 已插话/ : /Beta · Steered/);
      }
    }

    assert.deepEqual(cdp.logs, []);
  });
});
