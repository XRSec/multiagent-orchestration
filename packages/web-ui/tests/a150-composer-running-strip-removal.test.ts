/**
 * Purpose: Regression & real-browser verification for A-150 removing the composer running strip (RunningControlBar) and its spacing.
 * Context: Verifies all engines, single/multi partner, main & topic drawers, desktop & mobile, while preserving sidebar and independent stop controls.
 * Exports/Usage: Executed via `node --test --test-timeout=60000 packages/web-ui/tests/a150-composer-running-strip-removal.test.ts`.
 * Prerequisites: Node >= 22.18.0, react, react-dom/server, typescript, esbuild, and local Google Chrome/Chromium for CDP checks.
 */
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import { registerHooks } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { daemonStore } from '../src/store/daemonStore.ts';
import type {
  ActivePartnerTurn,
  ConversationRecord,
  HarnessId,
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

function makePartner(partnerId: string, name: string, defaultHarness: HarnessId): RegisteredPartnerRecord {
  return {
    partnerId,
    name,
    description: name,
    defaultHarness,
    modelTier: 'flash',
    allowedTools: [],
    skills: [],
    mcpServers: [],
    runtimeEpochSha256: `sha-${partnerId}`,
    updatedAt: '2026-12-19T10:00:00.000Z',
  };
}

function makeTurn(
  conversationId: string,
  partnerId: string,
  threadId: string | null,
  suffix: string,
): ActivePartnerTurn {
  return {
    daemonSessionId: `ds-${conversationId}-${suffix}`,
    turnId: `turn-${conversationId}-${suffix}`,
    partnerId,
    conversationId,
    threadId,
    status: 'running',
    textBuffer: 'Working on task...',
    thinkingBuffer: '',
    toolCalls: {},
    toolCallOrder: [],
    startedAt: '2026-12-19T10:00:01.000Z',
    updatedAt: '2026-12-19T10:00:02.000Z',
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

function buildAppFixtureEntrySource(): string {
  const p = (rel: string) => JSON.stringify(path.join(WEB_UI_SRC, rel));
  return `
import ${p('styles/tokens.css')};
import ${p('styles/global.css')};
import { createRoot } from 'react-dom/client';
import { App } from ${p('App.tsx')};
import { initUiI18n } from ${p('i18n/index.ts')};
import { daemonStore } from ${p('store/daemonStore.ts')};

window.__A150_API__ = {
  selectConversation: (id) => daemonStore.selectConversation(id),
  openThread: (cid, tid) => daemonStore.openThread(cid, tid),
  closeThread: () => daemonStore.closeThread(),
  setDraft: (cid, tid, text) => daemonStore.setDraft(cid, tid, text),
  getState: () => {
    const s = daemonStore.getState();
    return {
      activeConversationId: s.activeConversationId,
      activeThreadId: s.activeThreadId,
      connectionStatus: s.connectionStatus,
      activeTurnsKeys: Object.keys(s.activeTurnsByScope),
    };
  },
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
    '<script>localStorage.setItem("mbot.daemonBaseUrl", window.location.origin);</script>',
    '<script type="module" src="/bundle.js"></script></body></html>',
  ].join('');
  return { html, js: fs.readFileSync(outJs, 'utf8'), css: fs.readFileSync(outCss, 'utf8') };
}

function buildBrowserDataset() {
  const partners = [
    makePartner('p-cc', 'Claude Lead', 'claude-code'),
    makePartner('p-agy', 'Alpha AGY', 'agy'),
    makePartner('p-agy-2', 'Beta AGY', 'agy'),
  ];
  const convIdle: ConversationRecord = {
    id: 'conv-idle', kind: 'dm', title: 'Idle Chat', replyMode: 'all', cwd: '/repo', keepAlive: true,
    members: [{ conversationId: 'conv-idle', partnerId: 'p-agy', harness: 'agy', role: 'lead', position: 0, lastSeenSeq: 0 }],
    createdAt: '2026-12-19T09:00:00.000Z', updatedAt: '2026-12-19T09:00:00.000Z',
  };
  const convCcDm: ConversationRecord = {
    id: 'conv-cc-dm', kind: 'dm', title: 'Claude Active DM', replyMode: 'all', cwd: '/repo', keepAlive: true,
    members: [{ conversationId: 'conv-cc-dm', partnerId: 'p-cc', harness: 'claude-code', role: 'lead', position: 0, lastSeenSeq: 0 }],
    createdAt: '2026-12-19T10:00:00.000Z', updatedAt: '2026-12-19T10:00:00.000Z',
  };
  const convMultiGroup: ConversationRecord = {
    id: 'conv-multi-group', kind: 'group', title: 'Multi Partner Group', replyMode: 'mentioned', cwd: '/repo', keepAlive: true,
    members: [
      { conversationId: 'conv-multi-group', partnerId: 'p-agy', harness: 'agy', role: 'lead', position: 0, lastSeenSeq: 0 },
      { conversationId: 'conv-multi-group', partnerId: 'p-agy-2', harness: 'agy', role: 'specialist', position: 1, lastSeenSeq: 0 },
    ],
    createdAt: '2026-12-19T11:00:00.000Z', updatedAt: '2026-12-19T11:00:00.000Z',
  };
  const ccMainTurn = makeTurn('conv-cc-dm', 'p-cc', null, 'main');
  const ccThreadTurn = makeTurn('conv-cc-dm', 'p-cc', 'th-cc-1', 'thread');
  const multiAgyTurn = makeTurn('conv-multi-group', 'p-agy', null, 'agy');
  const multiCodexTurn = makeTurn('conv-multi-group', 'p-agy-2', null, 'agy2');

  return {
    partners,
    conversations: [convIdle, convCcDm, convMultiGroup],
    turnsByConv: {
      'conv-idle': [] as ActivePartnerTurn[],
      'conv-cc-dm': [ccMainTurn, ccThreadTurn],
      'conv-multi-group': [multiAgyTurn, multiCodexTurn],
    } as Record<string, ActivePartnerTurn[]>,
    threadsByConv: {
      'conv-cc-dm': [{
        id: 'th-cc-1', conversationId: 'conv-cc-dm', threadRootId: 'msg-root-cc',
        title: 'Active Topic Thread', createdAt: '2026-12-19T10:00:00.000Z', updatedAt: '2026-12-19T10:00:05.000Z',
      }],
    } as Record<string, Array<Record<string, unknown>>>,
    messagesByConv: {
      'conv-cc-dm': [{
        id: 'msg-root-cc', rowId: 1, streamSeq: 1, conversationId: 'conv-cc-dm', threadId: null,
        senderKind: 'user', senderId: 'user', content: 'Run the verification check', mentions: [],
        createdAt: '2026-12-19T10:00:00.000Z',
      }],
    } as Record<string, Array<Record<string, unknown>>>,
  };
}

function startMockDaemonServer(bundle: { html: string; js: string; css: string }) {
  const ds = buildBrowserDataset();
  const abortedSessions: string[] = [];
  const sseClients = new Set<http.ServerResponse>();

  const server = http.createServer((req, res) => {
    const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
    const pathname = reqUrl.pathname;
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
      res.end(JSON.stringify({ ok: false, error: { code: 'NOT_FOUND', message: 'No companion snapshot' } }));
      return;
    }
    const ok = (data: unknown) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, data }));
    };
    const abortMatch = /^\/api\/sessions\/([^/]+)\/abort$/.exec(pathname);
    if (req.method === 'POST' && abortMatch) {
      abortedSessions.push(decodeURIComponent(abortMatch[1]));
      ok({ aborted: true });
      return;
    }
    if (pathname === '/api/health') return ok({ ok: true, keepDaemonAlive: true, activeSessions: 4, latestSeq: 1, partnerCount: 3 });
    if (pathname === '/api/partners') return ok(ds.partners);
    if (pathname === '/api/conversations') return ok(ds.conversations);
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
      const conv = ds.conversations.find((c) => c.id === cid);
      if (conv) return ok({ ...conv, pendingPermissions: [], activeTurns: ds.turnsByConv[cid] ?? [] });
    }
    const threadsMatch = /^\/api\/conversations\/([^/]+)\/threads$/.exec(pathname);
    if (threadsMatch) return ok(ds.threadsByConv[threadsMatch[1]] ?? []);
    const msgMatch = /^\/api\/conversations\/([^/]+)\/messages$/.exec(pathname);
    if (msgMatch) {
      const msgs = ds.messagesByConv[msgMatch[1]] ?? [];
      return ok({ messages: msgs, hasMore: false, oldestRowId: msgs[0]?.rowId ?? null, newestRowId: msgs[msgs.length - 1]?.rowId ?? null });
    }
    if (pathname === '/api/capabilities/skills' || pathname === '/api/permissions/pending' || pathname === '/api/routines') {
      return ok([]);
    }
    return ok([]);
  });

  return new Promise<{
    baseUrl: string;
    abortedSessions: string[];
    close: () => Promise<void>;
  }>((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as { port: number };
      resolve({
        baseUrl: `http://127.0.0.1:${addr.port}`,
        abortedSessions,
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

async function inspectComposerLayout(cdp: CdpSession, boxSelector = '.mbot-shell__composer .mbot-composer-box') {
  return cdp.evaluate<{
    hasBox: boolean;
    hasRunningBar: boolean;
    hasRunningPills: boolean;
    hasActivePill: boolean;
    hasSteerGateBadge: boolean;
    hasStopButton: boolean;
    topGapPx: number;
    paddingTopPx: number;
    docOverflow: boolean;
    sidebarVisible: boolean;
    sidebarRunningCount: number;
  }>(`(() => {
    const box = document.querySelector(${JSON.stringify(boxSelector)});
    const editor = box ? box.querySelector('.mbot-composer-rich-editor') : null;
    const stopBtn = box ? box.querySelector('.mbot-composer-send-btn--stop') : null;
    const boxRect = box ? box.getBoundingClientRect() : null;
    const editorRect = editor ? editor.getBoundingClientRect() : null;
    const paddingTopPx = box ? parseFloat(getComputedStyle(box).paddingTop || '0') : 0;
    const sidebar = document.querySelector('.mbot-shell__sidebar');
    const sidebarRect = sidebar ? sidebar.getBoundingClientRect() : null;
    return {
      hasBox: Boolean(box && editor),
      hasRunningBar: Boolean(document.querySelector('[data-testid="running-control-bar"], .mbot-composer-running-bar')),
      hasRunningPills: Boolean(document.querySelector('.mbot-composer-running-pills')),
      hasActivePill: Boolean(document.querySelector('.mbot-composer-active-pill')),
      hasSteerGateBadge: Boolean(document.querySelector('[data-testid="steer-gate-badge"]')),
      hasStopButton: Boolean(stopBtn),
      topGapPx: boxRect && editorRect ? Math.round((editorRect.top - (boxRect.top + paddingTopPx)) * 100) / 100 : -1,
      paddingTopPx,
      docOverflow: document.documentElement.scrollWidth > window.innerWidth,
      sidebarVisible: Boolean(sidebarRect && sidebarRect.width > 100 && sidebarRect.height > 100),
      sidebarRunningCount: sidebar ? sidebar.querySelectorAll('.mbot-conv-row__running, [data-running="true"], .mbot-conv-row .mbot-thinking-pulse').length : 0,
    };
  })()`);
}

describe('A-150: Delete composer running strip (orange partner-name + red Stop) and spacing', () => {
  it('removes RunningControlBar source, ComposerBar mount, and composer.css running strip rules', () => {
    assert.equal(fs.existsSync(path.join(WEB_UI_SRC, 'features/composer/RunningControlBar.tsx')), false);
    const composerSrc = fs.readFileSync(path.join(WEB_UI_SRC, 'features/composer/ComposerBar.tsx'), 'utf8');
    const composerCss = fs.readFileSync(path.join(WEB_UI_SRC, 'features/composer/composer.css'), 'utf8');

    assert.equal(composerSrc.includes('RunningControlBar'), false);
    assert.equal(composerCss.includes('.mbot-composer-running-bar'), false);
    assert.equal(composerCss.includes('.mbot-composer-running-pills'), false);
    assert.equal(composerCss.includes('.mbot-composer-active-pill'), false);
    assert.equal(composerCss.includes('.mbot-composer-active-pill__name'), false);
    assert.ok(composerSrc.split(/\r?\n/).length <= 495);
  });

  it('never renders running strip across all engines, single/multi partner, main/topic, compact/normal while running', async (t) => {
    ensureTsxHooks();
    const { ComposerBar } = await import('../src/features/composer/ComposerBar.tsx');

    const engines: readonly HarnessId[] = ['claude-code', 'agy'];
    const partners = engines.map((eng, i) => makePartner(`p-${eng}`, `Partner-${i}`, eng));
    const singleConvs: ConversationRecord[] = engines.map((eng) => ({
      id: `conv-${eng}`,
      kind: 'dm',
      title: `DM ${eng}`,
      replyMode: 'all',
      cwd: '/repo',
      keepAlive: true,
      members: [{ conversationId: `conv-${eng}`, partnerId: `p-${eng}`, harness: eng, role: 'lead', position: 0, lastSeenSeq: 0 }],
      createdAt: '2026-12-19T10:00:00.000Z',
      updatedAt: '2026-12-19T10:00:00.000Z',
    }));
    const multiConv: ConversationRecord = {
      id: 'conv-multi',
      kind: 'group',
      title: 'Multi Group',
      replyMode: 'mentioned',
      cwd: '/repo',
      keepAlive: true,
      members: [
        { conversationId: 'conv-multi', partnerId: 'p-claude-code', harness: 'claude-code', role: 'lead', position: 0, lastSeenSeq: 0 },
        { conversationId: 'conv-multi', partnerId: 'p-agy', harness: 'agy', role: 'specialist', position: 1, lastSeenSeq: 0 },
      ],
      createdAt: '2026-12-19T10:00:00.000Z',
      updatedAt: '2026-12-19T10:00:00.000Z',
    };
    const allConvs = [...singleConvs, multiConv];

    const origFetch = globalThis.fetch;
    const origEs = (globalThis as { EventSource?: unknown }).EventSource;
    t.after(() => {
      daemonStore.disconnectSse();
      globalThis.fetch = origFetch;
      if (origEs === undefined) delete (globalThis as { EventSource?: unknown }).EventSource;
      else (globalThis as { EventSource?: unknown }).EventSource = origEs;
    });

    globalThis.fetch = async (input) => {
      const p = new URL(String(input)).pathname;
      const ok = (data: unknown) => new Response(JSON.stringify({ ok: true, data }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      if (p === '/api/partners') return ok(partners);
      if (p === '/api/conversations') return ok(allConvs);
      for (const eng of engines) {
        if (p === `/api/conversations/conv-${eng}`) {
          const conv = singleConvs.find((c) => c.id === `conv-${eng}`)!;
          return ok({
            ...conv,
            pendingPermissions: [],
            activeTurns: [
              makeTurn(conv.id, `p-${eng}`, null, 'main'),
              makeTurn(conv.id, `p-${eng}`, 'th-1', 'topic'),
            ],
          });
        }
      }
      if (p === '/api/conversations/conv-multi') {
        return ok({
          ...multiConv,
          pendingPermissions: [],
          activeTurns: [
            makeTurn('conv-multi', 'p-claude-code', null, 'm1'),
            makeTurn('conv-multi', 'p-agy', null, 'm2'),
            makeTurn('conv-multi', 'p-claude-code', 'th-1', 't1'),
          ],
        });
      }
      if (p === '/api/health') return ok({ ok: true, keepDaemonAlive: true, activeSessions: 5, latestSeq: 1, partnerCount: 4 });
      if (p === '/api/models') return ok({ models: [] });
      if (p === '/api/engines/status') return ok({ engines: [] });
      if (p === '/api/permissions/pending' || p === '/api/routines' || p === '/api/smart-routes') return ok([]);
      return ok({});
    };
    (globalThis as { EventSource?: unknown }).EventSource = class {
      addEventListener(): void {}
      close(): void {}
    };

    await daemonStore.setDaemonBaseUrl('http://127.0.0.1:4320');

    for (const conv of allConvs) {
      await daemonStore.selectConversation(conv.id);
      for (const threadId of [null, 'th-1'] as const) {
        for (const compact of [false, true]) {
          for (const draft of ['', 'follow-up', '/compact']) {
            daemonStore.setDraft(conv.id, threadId, draft);
            const html = renderToStaticMarkup(createElement(ComposerBar, {
              conversationId: conv.id,
              threadId,
              compact,
            }));
            assert.equal(html.includes('data-testid="running-control-bar"'), false, `${conv.id} ${threadId} compact=${compact}`);
            assert.equal(html.includes('mbot-composer-running-bar'), false, `${conv.id} ${threadId} compact=${compact}`);
            assert.equal(html.includes('mbot-composer-active-pill'), false, `${conv.id} ${threadId} compact=${compact}`);
            assert.equal(html.includes('data-testid="steer-gate-badge"'), false, `${conv.id} ${threadId} compact=${compact}`);
            assert.equal(html.match(/<button[^>]*class="mbot-composer-send-btn/g)?.length, 1);
            assert.equal(html.includes('mbot-composer-send-btn--stop'), !draft, `${conv.id} stop requires an empty draft`);
            if (draft) assert.match(html, /class="mbot-composer-send-btn"[^>]*aria-haspopup="menu"/);
          }
        }
      }
    }
  });

  it('desktop and mobile browser check: zero strip, zero blank gap while running, sidebar and stop controls intact', async (t) => {
    const chromeBin = findChromeBinary();
    if (!chromeBin) {
      t.skip('No local Google Chrome / Chromium binary found');
      return;
    }

    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mbot-a150-browser-'));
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
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 2, mobile: false });
    await cdp.send('Page.navigate', { url: server.baseUrl });
    await waitForExpr(cdp, 'window.__MBOT_READY__ && document.querySelector(".mbot-shell__sidebar")');

    // Desktop 1: Idle baseline
    await cdp.evaluate('window.__A150_API__.selectConversation("conv-idle")');
    await waitForExpr(cdp, 'window.__A150_API__.getState().activeConversationId === "conv-idle" && document.querySelector(".mbot-shell__composer .mbot-composer-box")');
    const desktopIdle = await inspectComposerLayout(cdp);
    assert.equal(desktopIdle.hasBox, true);
    assert.equal(desktopIdle.hasRunningBar, false);
    assert.equal(desktopIdle.hasStopButton, false);
    assert.equal(desktopIdle.sidebarVisible, true);

    // Desktop 2: Actively running single-partner Claude Code DM (main + topic + drafts)
    await cdp.evaluate('window.__A150_API__.selectConversation("conv-cc-dm")');
    await waitForExpr(cdp, 'window.__A150_API__.getState().activeConversationId === "conv-cc-dm" && document.querySelector(".mbot-composer-send-btn--stop")');
    const desktopCcEmpty = await inspectComposerLayout(cdp);
    assert.equal(desktopCcEmpty.hasRunningBar, false);
    assert.equal(desktopCcEmpty.hasRunningPills, false);
    assert.equal(desktopCcEmpty.hasActivePill, false);
    assert.equal(desktopCcEmpty.hasSteerGateBadge, false);
    assert.equal(desktopCcEmpty.hasStopButton, true);
    assert.equal(desktopCcEmpty.sidebarVisible, true);
    assert.ok(desktopCcEmpty.sidebarRunningCount >= 1, 'Sidebar must keep running indicator intact');
    assert.ok(Math.abs(desktopCcEmpty.topGapPx - desktopIdle.topGapPx) <= 1, `Expected zero blank gap: idle=${desktopIdle.topGapPx}, running=${desktopCcEmpty.topGapPx}`);

    await cdp.evaluate('window.__A150_API__.setDraft("conv-cc-dm", null, "/compact")');
    await new Promise((r) => setTimeout(r, 80));
    const desktopCcSlash = await inspectComposerLayout(cdp);
    assert.equal(desktopCcSlash.hasRunningBar, false);
    assert.equal(desktopCcSlash.hasSteerGateBadge, false);
    assert.ok(Math.abs(desktopCcSlash.topGapPx - desktopIdle.topGapPx) <= 1);
    await cdp.evaluate('window.__A150_API__.setDraft("conv-cc-dm", null, "")');
    await new Promise((r) => setTimeout(r, 40));

    // Desktop 3: Topic thread drawer actively running
    await cdp.evaluate('window.__A150_API__.openThread("conv-cc-dm", "th-cc-1")');
    await waitForExpr(cdp, 'document.querySelector(".mbot-thread-drawer .mbot-composer-box")');
    const desktopTopic = await inspectComposerLayout(cdp, '.mbot-thread-drawer .mbot-composer-box');
    assert.equal(desktopTopic.hasBox, true);
    assert.equal(desktopTopic.hasRunningBar, false);
    assert.equal(desktopTopic.hasActivePill, false);
    assert.equal(desktopTopic.hasSteerGateBadge, false);
    assert.equal(desktopTopic.hasStopButton, true);
    assert.ok(desktopTopic.topGapPx <= 1, `Topic composer must have zero extra top gap, got ${desktopTopic.topGapPx}`);
    await cdp.evaluate('window.__A150_API__.closeThread()');

    // Desktop 4: Multi-partner AGY + Codex running + click independent Stop button
    await cdp.evaluate('window.__A150_API__.selectConversation("conv-multi-group")');
    await waitForExpr(cdp, 'window.__A150_API__.getState().activeConversationId === "conv-multi-group" && document.querySelector(".mbot-composer-send-btn--stop")');
    const desktopMulti = await inspectComposerLayout(cdp);
    assert.equal(desktopMulti.hasRunningBar, false);
    assert.equal(desktopMulti.hasActivePill, false);
    assert.equal(desktopMulti.hasStopButton, true);
    assert.ok(Math.abs(desktopMulti.topGapPx - desktopIdle.topGapPx) <= 1);

    await cdp.evaluate('document.querySelector(".mbot-shell__composer .mbot-composer-send-btn--stop")?.click()');
    await new Promise((r) => setTimeout(r, 120));
    assert.ok(server.abortedSessions.includes('ds-conv-multi-group-agy'));
    assert.ok(server.abortedSessions.includes('ds-conv-multi-group-agy2'));

    // Mobile (390x844): Idle baseline + Active running main + Multi-partner + Topic + Sidebar drawer
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
    await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });

    await cdp.evaluate('window.__A150_API__.selectConversation("conv-idle")');
    await waitForExpr(cdp, 'window.__A150_API__.getState().activeConversationId === "conv-idle"');
    await new Promise((r) => setTimeout(r, 80));
    const mobileIdle = await inspectComposerLayout(cdp);
    assert.equal(mobileIdle.hasBox, true);
    assert.equal(mobileIdle.docOverflow, false);

    await cdp.evaluate('window.__A150_API__.selectConversation("conv-cc-dm")');
    await waitForExpr(cdp, 'window.__A150_API__.getState().activeConversationId === "conv-cc-dm" && document.querySelector(".mbot-composer-send-btn--stop")');
    await new Promise((r) => setTimeout(r, 80));
    const mobileCc = await inspectComposerLayout(cdp);
    assert.equal(mobileCc.hasRunningBar, false);
    assert.equal(mobileCc.hasActivePill, false);
    assert.equal(mobileCc.hasSteerGateBadge, false);
    assert.equal(mobileCc.hasStopButton, true);
    assert.equal(mobileCc.docOverflow, false);
    assert.ok(Math.abs(mobileCc.topGapPx - mobileIdle.topGapPx) <= 1, `Expected zero mobile blank gap: idle=${mobileIdle.topGapPx}, running=${mobileCc.topGapPx}`);

    await cdp.evaluate('window.__A150_API__.selectConversation("conv-multi-group")');
    await waitForExpr(cdp, 'window.__A150_API__.getState().activeConversationId === "conv-multi-group"');
    await new Promise((r) => setTimeout(r, 80));
    const mobileMulti = await inspectComposerLayout(cdp);
    assert.equal(mobileMulti.hasRunningBar, false);
    assert.equal(mobileMulti.hasActivePill, false);
    assert.equal(mobileMulti.hasStopButton, true);
    assert.equal(mobileMulti.docOverflow, false);
    assert.ok(Math.abs(mobileMulti.topGapPx - mobileIdle.topGapPx) <= 1);

    // Mobile topic drawer active running
    await cdp.evaluate('window.__A150_API__.selectConversation("conv-cc-dm"); window.__A150_API__.openThread("conv-cc-dm", "th-cc-1");');
    await waitForExpr(cdp, 'document.querySelector(".mbot-thread-drawer .mbot-composer-box")');
    const mobileTopic = await inspectComposerLayout(cdp, '.mbot-thread-drawer .mbot-composer-box');
    assert.equal(mobileTopic.hasBox, true);
    assert.equal(mobileTopic.hasRunningBar, false);
    assert.equal(mobileTopic.hasActivePill, false);
    assert.equal(mobileTopic.hasStopButton, true);
    assert.equal(mobileTopic.docOverflow, false);
    assert.ok(mobileTopic.topGapPx <= 1);
    await cdp.evaluate('window.__A150_API__.closeThread()');

    // Mobile sidebar open check: verify sidebar opens cleanly and preserves running row indicator
    await cdp.evaluate('document.querySelector("[data-testid=\\"mobile-sidebar-open\\"], .mbot-mobile-nav-btn, button[aria-label*=\\"侧边栏\\"], button[aria-label*=\\"Sidebar\\"]")?.click()');
    await new Promise((r) => setTimeout(r, 150));
    const mobileSidebarRunning = await cdp.evaluate<number>(
      '(document.querySelector(".mbot-shell__sidebar")?.querySelectorAll(".mbot-conv-row__running, [data-running=\\"true\\"], .mbot-conv-row .mbot-thinking-pulse").length ?? 0)',
    );
    assert.ok(mobileSidebarRunning >= 1, 'Mobile sidebar must keep running indicators intact');
    assert.deepEqual(cdp.logs, [], `Unexpected browser runtime errors: ${cdp.logs.join(' | ')}`);
    t.diagnostic(JSON.stringify({
      desktopIdle,
      desktopCcEmpty,
      desktopCcSlash,
      desktopTopic,
      desktopMulti,
      mobileIdle,
      mobileCc,
      mobileMulti,
      mobileTopic,
      mobileSidebarRunning,
      abortedSessions: server.abortedSessions,
    }));
  });
});
