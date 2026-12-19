/**
 * Purpose: Opt-in real headless Chrome + CDP mobile & desktop interaction probe against actual @multiagent/web-ui components and CSS.
 * Context: Closes E-372 evidence gap with repeatable real-browser layout, scroll, hit-testing, clipboard, composer, thread-close, and passive select keyboard checks.
 * Exports/Usage: Executed via `MBOT_RUN_BROWSER_E2E=1 node --test --test-timeout=60000 packages/web-ui/tests/mobile-chat-browser-interactions.test.ts`.
 * Prerequisites: Node >= 22.18 (built-in WebSocket, node:http, node:test), packages/web-ui/node_modules/esbuild, and local Chrome/Chromium when opted in.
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
const RUN_BROWSER_E2E = process.env.MBOT_RUN_BROWSER_E2E === '1';
const VIEWPORTS: readonly { readonly width: number; readonly height: number; readonly mobile: boolean }[] = [
  { width: 320, height: 844, mobile: true },
  { width: 360, height: 844, mobile: true },
  { width: 390, height: 844, mobile: true },
  { width: 430, height: 844, mobile: true },
  { width: 1280, height: 800, mobile: false },
];

const LONG_CODE_LINES = Array.from({ length: 24 }, (_, idx) => `const line_${idx + 1} = "payload_segment_${idx + 1}";`);
const EXPECTED_FULL_CODE = LONG_CODE_LINES.join('\n');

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

  async clickPoint(x: number, y: number): Promise<void> {
    await this.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
    await this.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
  }

  async pressKey(key: string, code: string, keyCode: number): Promise<void> {
    await this.send('Input.dispatchKeyEvent', { type: 'keyDown', key, code, windowsVirtualKeyCode: keyCode, nativeVirtualKeyCode: keyCode });
    await this.send('Input.dispatchKeyEvent', { type: 'keyUp', key, code, windowsVirtualKeyCode: keyCode, nativeVirtualKeyCode: keyCode });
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
import ${p('features/chat/conversationHeader.css')};
import ${p('features/composer/composer.css')};
import ${p('features/model-selector/modelSelector.css')};
import ${p('features/model-selector/modelSelectorTrigger.css')};
import ${p('features/settings/settings.css')};
import ${p('features/settings/smartRoutes.css')};
import ${p('features/threads-cards/threadsCards.css')};
import { useEffect, useMemo, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { initUiI18n } from ${p('i18n/index.ts')};
import { daemonStore } from ${p('store/daemonStore.ts')};
import { MobileNavContext } from ${p('features/sidebar/mobileNavContext.ts')};
import { SidebarPeekContext, buildShellLayoutMeta, type SidebarPeekContextValue } from ${p('features/sidebar/useSidebarPeek.ts')};
import { ConversationHeaderBar } from ${p('features/chat/ConversationHeaderBar.tsx')};
import { MarkdownContent } from ${p('features/chat/MarkdownContent.tsx')};
import { ComposerBar } from ${p('features/composer/ComposerBar.tsx')};
import { ThreadDrawer } from ${p('features/threads-cards/ThreadDrawer.tsx')};
import { DefaultPassiveModelsRow, PartnerPassiveModelsBar } from ${p('features/settings/SmartRoutesPassiveControls.tsx')};

const copiedTexts = [];
Object.defineProperty(navigator, 'clipboard', {
  configurable: true,
  value: { writeText: async (text) => { copiedTexts.push(String(text)); } },
});

const probeLog = { copiedTexts, sendCalls: [], threadCloseCalls: 0, passiveChanges: [], runtimePatches: [] };
window.__PROBE_LOG__ = probeLog;

const origSendMessage = daemonStore.sendMessage.bind(daemonStore);
daemonStore.sendMessage = async (input) => {
  probeLog.sendCalls.push({ conversationId: input.conversationId, threadId: input.threadId ?? null, content: input.content });
  return origSendMessage(input);
};
const origPatchRuntime = daemonStore.patchConversationRuntime.bind(daemonStore);
daemonStore.patchConversationRuntime = async (id, patch) => {
  probeLog.runtimePatches.push({ id, patch });
  return origPatchRuntime(id, patch);
};

const LONG_CATALOG = [
  {
    id: 'claude-sonnet-4-5-20250929-extended',
    name: 'Claude Sonnet 4.5 Extended Preview With Very Long Mobile Label',
    engine: 'claude-code',
    providerName: 'Anthropic Enterprise Long Provider Name',
    enabled: true,
    available: true,
    effortLevels: ['low', 'medium', 'high'],
    isOrchestrator: false,
    supportsUltracode: false,
  },
  {
    id: 'gemini-2.5-pro-preview',
    name: 'Gemini 2.5 Pro Preview',
    engine: 'agy',
    providerName: 'Antigravity',
    enabled: true,
    available: true,
    effortLevels: ['low', 'medium', 'high'],
    isOrchestrator: false,
    supportsUltracode: true,
  },
];

const WIDE_TABLE_MD = [
  '| Column Alpha | Column Beta | Endpoint Path Token | Responsible Owner | Verification Matrix | Notes |',
  '| --- | --- | --- | --- | --- | --- |',
  '| E-372 | Mobile Chat | \`/api/conversations/conv-mobile-1/messages/stream\` | partner_mobile_qa | 320px/360px/390px/430px | Internal horizontal scroll only without document overflow |',
  '| E-372 | Passive Model | \`claude-sonnet-4-5-20250929-extended\` | partner_routing | AGY + Claude Select | Long label ellipsized inside flex pill |',
].join('\\n');

const LONG_CODE_MD = '\`\`\`ts\\n' + ${JSON.stringify(EXPECTED_FULL_CODE)} + '\\n\`\`\`';
const FIXTURE_MD = WIDE_TABLE_MD + '\\n\\n' + LONG_CODE_MD;

const MOCK_CONV = {
  id: 'conv-mobile-1',
  title: 'Very Long Mobile Conversation Header Title With Long Project Badge',
  cwd: '/workspace/multiagent-orchestration/packages/web-ui',
  members: [{ partnerId: 'p-alpha', harness: 'agy' }],
  createdAt: 1730000000000,
  updatedAt: 1730000000000,
  meta: { workspaceSlug: 'mobile-qa-workspace-very-long-slug' },
};

const PEEK_CTX = {
  hasProvider: false, peekState: 'closed', effectiveCollapsed: false,
  openPeek: () => undefined, openPeekImmediate: () => undefined, clearHoverLock: () => undefined,
  handleToggleClick: () => undefined, cancelClose: () => undefined, scheduleClose: () => undefined,
};

function FixtureApp() {
  const [isMobile, setIsMobile] = useState(() => window.matchMedia('(max-width: 768px)').matches);
  const [view, setView] = useState('chat');
  const [threadOpen, setThreadOpen] = useState(false);
  const [defaultPassive, setDefaultPassive] = useState({ agy: 'flash', 'claude-code': 'claude-sonnet-4-5-20250929-extended' });
  const [partnerPassive, setPartnerPassive] = useState({ agy: null, 'claude-code': 'claude-sonnet-4-5-20250929-extended' });

  useEffect(() => {
    const mq = window.matchMedia('(max-width: 768px)');
    const sync = () => setIsMobile(mq.matches);
    sync();
    mq.addEventListener('change', sync);
    window.addEventListener('resize', sync);
    return () => { mq.removeEventListener('change', sync); window.removeEventListener('resize', sync); };
  }, []);

  useEffect(() => {
    window.__MBOT_FIXTURE__ = {
      setView: (next) => setView(next),
      setThreadOpen: (next) => {
        if (next) daemonStore.openThread(MOCK_CONV.id, 'thread-1');
        else daemonStore.closeThread();
        setThreadOpen(next);
      },
      resetState: () => {
        setView('chat');
        setThreadOpen(false);
        setDefaultPassive({ agy: 'flash', 'claude-code': 'claude-sonnet-4-5-20250929-extended' });
        setPartnerPassive({ agy: null, 'claude-code': 'claude-sonnet-4-5-20250929-extended' });
      },
    };
  }, []);

  const mobileNav = useMemo(() => ({
    isMobile, mobileSidebarOpen: false,
    openMobileSidebar: () => undefined, closeMobileSidebar: () => undefined, toggleMobileSidebar: () => undefined,
  }), [isMobile]);

  const layout = buildShellLayoutMeta({
    effectiveCollapsed: false, isMobile, mobileSidebarOpen: false, isSettingsOpen: view === 'passive', sidebarWidth: 268,
  });

  return (
    <MobileNavContext.Provider value={mobileNav}>
      <SidebarPeekContext.Provider value={PEEK_CTX}>
        <div className={layout.shellClass} style={layout.shellStyle}>
          <aside className="mbot-shell__sidebar" aria-hidden={layout.sidebarHidden ? true : undefined} />
          <main className="mbot-shell__main">
            <div className="mbot-shell__workspace">
              <section className="mbot-shell__center">
                <section className="mbot-chat-pane">
                  <ConversationHeaderBar conversation={MOCK_CONV} />
                  <div className="mbot-chat-stream">
                    <div className="mbot-chat-stream__col">
                      <div className="mbot-msg-row">
                        <div className="mbot-msg-body">
                          <div className="mbot-msg-bubble mbot-msg-bubble--partner">
                            <MarkdownContent content={FIXTURE_MD} />
                          </div>
                        </div>
                      </div>
                    </div>
                  </div>
                </section>
                <div className="mbot-shell__composer">
                  <div className="mbot-shell__composer-inner">
                    <ComposerBar conversationId={MOCK_CONV.id} threadId={null} />
                  </div>
                </div>
              </section>
              {threadOpen ? (
                <ThreadDrawer
                  conversationId={MOCK_CONV.id}
                  threadId="thread-1"
                  onClose={() => { probeLog.threadCloseCalls += 1; setThreadOpen(false); }}
                />
              ) : null}
            </div>
          </main>
          {view === 'passive' ? (
            <div className="mbot-settings-overlay" role="region" aria-label="Passive Models Fixture">
              <div className="mbot-shell__view-scroll">
                <div className="mbot-sr-defaults-stack">
                  <section className="mbot-sr-card mbot-sr-card--flush">
                    <div className="mbot-sr-sub-body">
                      <DefaultPassiveModelsRow
                        passiveModels={defaultPassive}
                        catalog={LONG_CATALOG}
                        saving={false}
                        showClaude={true}
                        onChangeAgy={(agy) => {
                          probeLog.passiveChanges.push({ scope: 'default', engine: 'agy', value: agy });
                          setDefaultPassive((p) => ({ ...p, agy }));
                        }}
                        onChangeClaude={(claude) => {
                          probeLog.passiveChanges.push({ scope: 'default', engine: 'claude-code', value: claude });
                          setDefaultPassive((p) => ({ ...p, 'claude-code': claude }));
                        }}
                      />
                    </div>
                  </section>
                  <section className="mbot-sr-card mbot-sr-card--flush">
                    <div className="mbot-sr-partner-row">
                      <PartnerPassiveModelsBar
                        partnerName="Alpha Long Partner Name"
                        passiveModels={partnerPassive}
                        globalDefaultPassive={defaultPassive}
                        catalog={LONG_CATALOG}
                        disabled={false}
                        showClaude={true}
                        onChangeAgy={(agy) => {
                          probeLog.passiveChanges.push({ scope: 'partner', engine: 'agy', value: agy });
                          setPartnerPassive((p) => ({ ...p, agy }));
                        }}
                        onChangeClaude={(claude) => {
                          probeLog.passiveChanges.push({ scope: 'partner', engine: 'claude-code', value: claude });
                          setPartnerPassive((p) => ({ ...p, 'claude-code': claude }));
                        }}
                      />
                    </div>
                  </section>
                </div>
              </div>
            </div>
          ) : null}
        </div>
      </SidebarPeekContext.Provider>
    </MobileNavContext.Provider>
  );
}

async function boot() {
  initUiI18n();
  localStorage.setItem('mbot.daemonBaseUrl', window.location.origin);
  await daemonStore.setDaemonBaseUrl(window.location.origin);
  const root = document.getElementById('root');
  createRoot(root).render(<FixtureApp />);
  window.__MBOT_READY__ = true;
}
void boot();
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
    '<body><div id="root"></div><script type="module" src="/bundle.js"></script></body></html>',
  ].join('');
  return { html, js: fs.readFileSync(outJs, 'utf8'), css: fs.readFileSync(outCss, 'utf8') };
}

function createMockApiPayload(pathname: string): unknown {
  const conv = {
    id: 'conv-mobile-1',
    title: 'Very Long Mobile Conversation Header Title With Long Project Badge',
    cwd: '/workspace/multiagent-orchestration/packages/web-ui',
    members: [{ partnerId: 'p-alpha', harness: 'agy' }],
    createdAt: 1730000000000,
    updatedAt: 1730000000000,
  };
  const partners = [{ partnerId: 'p-alpha', displayName: 'Alpha', defaultHarness: 'agy', enabled: true }];
  const catalog = {
    fetchedAt: 1730000000000,
    models: [
      { id: 'gemini-2.5-pro-preview', name: 'Gemini 2.5 Pro Preview', engine: 'agy', providerName: 'Antigravity', enabled: true, available: true, effortLevels: ['low', 'medium', 'high'], isOrchestrator: false, supportsUltracode: true },
      { id: 'claude-sonnet-4-5-20250929-extended', name: 'Claude Sonnet 4.5 Extended Preview', engine: 'claude-code', providerName: 'Anthropic', enabled: true, available: true, effortLevels: ['low', 'medium', 'high'], isOrchestrator: false, supportsUltracode: false },
    ],
  };
  if (pathname === '/api/health') return { status: 'ok', version: '0.1.0', uptimeSec: 60, latestSeq: 1, connectedClients: 1, brokerHealthy: true };
  if (pathname === '/api/partners') return partners;
  if (pathname === '/api/conversations') return [conv];
  if (pathname === '/api/conversations/conv-mobile-1') return conv;
  if (pathname === '/api/conversations/conv-mobile-1/threads') {
    return [{ id: 'thread-1', conversationId: 'conv-mobile-1', threadRootId: 'msg-root-1', title: 'Very Long Mobile Topic Thread Title That Must Truncate Cleanly Without Clipping Close Button', createdAt: 1730000000000, updatedAt: 1730000000000 }];
  }
  if (pathname === '/api/conversations/conv-mobile-1/messages') return { messages: [], hasMoreOlder: false, oldestRowId: null };
  if (pathname === '/api/models/catalog') return catalog;
  if (pathname === '/api/models/routes') return { routes: [] };
  if (pathname === '/api/engines/status') return { agy: { available: true, authenticated: true }, 'claude-code': { available: true, authenticated: true } };
  if (pathname === '/api/settings') return { defaultHarness: 'agy', defaultStartupModel: 'gemini-2.5-pro-preview' };
  return [];
}

function startFixtureServer(bundle: { html: string; js: string; css: string }): Promise<{
  baseUrl: string;
  postedMessages: Array<{ content: string }>;
  close: () => Promise<void>;
}> {
  const postedMessages: Array<{ content: string }> = [];
  const sseSockets = new Set<http.ServerResponse>();
  const server = http.createServer((req, res) => {
    const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (reqUrl.pathname === '/') { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); res.end(bundle.html); return; }
    if (reqUrl.pathname === '/bundle.js') { res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8' }); res.end(bundle.js); return; }
    if (reqUrl.pathname === '/bundle.css') { res.writeHead(200, { 'content-type': 'text/css; charset=utf-8' }); res.end(bundle.css); return; }
    if (reqUrl.pathname === '/api/events') {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
      res.write(': ok\n\n');
      sseSockets.add(res);
      req.on('close', () => sseSockets.delete(res));
      return;
    }
    if (req.method === 'POST' && reqUrl.pathname === '/api/conversations/conv-mobile-1/messages') {
      let body = '';
      req.on('data', (c) => { body += String(c); });
      req.on('end', () => {
        const parsed = JSON.parse(body || '{}') as { content?: string };
        postedMessages.push({ content: parsed.content ?? '' });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, data: { userMessage: { id: `m-${postedMessages.length}`, conversationId: 'conv-mobile-1', senderKind: 'user', senderId: 'user', content: parsed.content ?? '', createdAt: Date.now() }, dispatches: [] } }));
      });
      return;
    }
    if (reqUrl.pathname.endsWith('/companion')) {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: { code: 'NOT_FOUND', message: 'No companion snapshot' } }));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, data: createMockApiPayload(reqUrl.pathname) }));
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      resolve({
        baseUrl: `http://127.0.0.1:${port}`,
        postedMessages,
        close: () => new Promise<void>((done) => {
          for (const s of sseSockets) s.end();
          server.close(() => done());
          server.closeAllConnections();
        }),
      });
    });
  });
}

async function launchChromeAndConnect(chromeBin: string, profileDir: string): Promise<{
  cdp: CdpSession;
  close: () => Promise<void>;
}> {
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
    const timer = setTimeout(() => reject(new Error(`Chrome CDP startup timeout. stderr: ${stderr}`)), 12000);
    proc.stderr?.on('data', (chunk) => {
      stderr += String(chunk);
      const match = /DevTools listening on (ws:\/\/[^\s]+)/.exec(stderr);
      if (match) { clearTimeout(timer); resolve(match[1]); }
    });
    proc.once('exit', (code) => { clearTimeout(timer); reject(new Error(`Chrome exited early (${code}): ${stderr}`)); });
  });

  const devOrigin = new URL(wsBrowserUrl).origin.replace('ws://', 'http://');
  const targets = (await (await fetch(`${devOrigin}/json/list`)).json()) as Array<{ type: string; webSocketDebuggerUrl?: string }>;
  const pageTarget = targets.find((item) => item.type === 'page' && item.webSocketDebuggerUrl);
  assert.ok(pageTarget?.webSocketDebuggerUrl, 'Expected an open Chrome page target');
  const cdp = await CdpSession.connect(pageTarget.webSocketDebuggerUrl);
  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');

  return {
    cdp,
    close: async () => {
      try {
        await Promise.race([cdp.send('Browser.close'), new Promise((r) => setTimeout(r, 800))]);
      } catch {
        // Ignore if target already closed
      }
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
  const diag = await cdp.evaluate<string>(`JSON.stringify({ shell: document.querySelector('.mbot-shell')?.className ?? null, rootLen: document.getElementById('root')?.innerHTML.length ?? -1, vw: window.innerWidth, mq: window.matchMedia('(max-width: 768px)').matches })`).catch(() => 'diag-failed');
  throw new Error(`Timed out waiting for: ${expr} | diag=${diag} | logs=${JSON.stringify(cdp.logs)}`);
}

async function setViewportAndWait(cdp: CdpSession, vp: { width: number; height: number; mobile: boolean }): Promise<void> {
  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width: vp.width, height: vp.height, deviceScaleFactor: vp.mobile ? 2 : 1, mobile: vp.mobile,
  });
  await cdp.send('Emulation.setTouchEmulationEnabled', vp.mobile ? { enabled: true, maxTouchPoints: 5 } : { enabled: false });
  await cdp.evaluate(`(() => {
    window.dispatchEvent(new Event('resize'));
    return new Promise((r) => { const t = setTimeout(r, 60); requestAnimationFrame(() => requestAnimationFrame(() => { clearTimeout(t); r(); })); });
  })()`);
  await waitForExpression(cdp, `Boolean(document.querySelector('.mbot-shell') && document.querySelector('.mbot-shell').classList.contains('mbot-shell--mobile') === ${vp.mobile})`);
}

async function measureLayoutAndHeader(cdp: CdpSession, width: number) {
  const docStats = await cdp.evaluate<{
    innerWidth: number; docScrollWidth: number; docClientWidth: number;
    mobileShell: boolean; headerRect: { width: number; height: number; right: number };
    dragSpacerDisplay: string; dragSpacerAppRegion: string;
    moreBtn: { width: number; height: number; right: number; cx: number; cy: number; hitOk: boolean };
    sidebarToggle: { width: number; height: number; right: number; cx: number; cy: number; hitOk: boolean };
    mobileMenuBtn: { present: boolean; width: number; height: number; hitOk: boolean } | null;
    safeAreaComputed: { headerPadTop: string; headerPadRight: string; composerPadBottom: string };
  }>(`(() => {
    const hitCheck = (el) => {
      const r = el.getBoundingClientRect();
      const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
      const hit = document.elementFromPoint(cx, cy);
      return { width: Math.round(r.width), height: Math.round(r.height), right: Math.round(r.right), cx, cy, hitOk: Boolean(hit && (hit === el || el.contains(hit))) };
    };
    const header = document.querySelector('.mbot-conv-header');
    const spacer = document.querySelector('.mbot-header-drag-spacer');
    const more = document.querySelector('[data-testid="conversation-more-menu-btn"]');
    const rightToggle = document.querySelector('[data-testid="right-sidebar-toggle-btn"]');
    const mobileMenu = document.querySelector('.mbot-header-mobile-menu-btn');
    const composer = document.querySelector('.mbot-shell__composer');
    const hStyle = getComputedStyle(header);
    const sStyle = getComputedStyle(spacer);
    const cStyle = getComputedStyle(composer);
    const hr = header.getBoundingClientRect();
    return {
      innerWidth: window.innerWidth,
      docScrollWidth: document.documentElement.scrollWidth,
      docClientWidth: document.documentElement.clientWidth,
      mobileShell: document.querySelector('.mbot-shell').classList.contains('mbot-shell--mobile'),
      headerRect: { width: Math.round(hr.width), height: Math.round(hr.height), right: Math.round(hr.right) },
      dragSpacerDisplay: sStyle.display,
      dragSpacerAppRegion: sStyle.getPropertyValue('-webkit-app-region') || 'none',
      moreBtn: hitCheck(more),
      sidebarToggle: hitCheck(rightToggle),
      mobileMenuBtn: mobileMenu ? { present: true, ...hitCheck(mobileMenu) } : null,
      safeAreaComputed: { headerPadTop: hStyle.paddingTop, headerPadRight: hStyle.paddingRight, composerPadBottom: cStyle.paddingBottom },
    };
  })()`);

  assert.ok(docStats.docScrollWidth <= width, `Document overflow at ${width}px: scrollWidth=${docStats.docScrollWidth}`);
  assert.ok(docStats.moreBtn.hitOk && docStats.moreBtn.right <= width, `More button hit-test failed at ${width}px`);
  assert.ok(docStats.sidebarToggle.hitOk && docStats.sidebarToggle.right <= width, `Sidebar toggle hit-test failed at ${width}px`);
  if (width <= 640) {
    assert.equal(docStats.dragSpacerDisplay, 'none', `Drag spacer must hide at ${width}px`);
    assert.ok(docStats.mobileMenuBtn?.hitOk && docStats.mobileMenuBtn.width >= 40, `Mobile menu button >=40px hit failed at ${width}px`);
  } else {
    assert.notEqual(docStats.dragSpacerDisplay, 'none', `Drag spacer should be visible at ${width}px`);
  }

  await cdp.clickPoint(docStats.moreBtn.cx, docStats.moreBtn.cy);
  await waitForExpression(cdp, `Boolean(document.querySelector('[data-testid="more-menu-conversation-scoped"]'))`);
  const menuRight = await cdp.evaluate<number>(`Math.round(document.querySelector('[data-testid="more-menu-conversation-scoped"]').getBoundingClientRect().right)`);
  assert.ok(menuRight <= width, `Header more menu overflow at ${width}px: right=${menuRight}`);
  await cdp.pressKey('Escape', 'Escape', 27);
  await waitForExpression(cdp, `!document.querySelector('[data-testid="more-menu-conversation-scoped"]')`);
  return { ...docStats, moreMenuRight: menuRight };
}

async function testTableAndCodeInteractions(cdp: CdpSession, width: number) {
  const tableResult = await cdp.evaluate<{
    clientWidth: number; scrollWidth: number; overflowInside: boolean;
    scrollLeftBefore: number; scrollLeftAfter: number; docScrollWidthAfter: number; right: number;
  }>(`(() => {
    const wrap = document.querySelector('.mbot-md__table-wrap');
    const before = wrap.scrollLeft;
    wrap.scrollLeft = 120;
    const after = wrap.scrollLeft;
    wrap.scrollLeft = 0;
    const r = wrap.getBoundingClientRect();
    return {
      clientWidth: wrap.clientWidth, scrollWidth: wrap.scrollWidth,
      overflowInside: wrap.scrollWidth > wrap.clientWidth,
      scrollLeftBefore: before, scrollLeftAfter: after,
      docScrollWidthAfter: document.documentElement.scrollWidth,
      right: Math.round(r.right),
    };
  })()`);
  assert.ok(tableResult.right <= width && tableResult.docScrollWidthAfter <= width, `Table caused page overflow at ${width}px`);
  if (width <= 430) {
    assert.ok(tableResult.overflowInside && tableResult.scrollLeftAfter > 0, `Expected internal table scroll at ${width}px`);
  }

  const codeBtns = await cdp.evaluate<{
    collapsedBefore: string | null; expandedBefore: string | null; heightCollapsed: number;
    copyCx: number; copyCy: number; toggleCx: number; toggleCy: number;
  }>(`(() => {
    const body = document.querySelector('.mbot-md__code-body');
    const copy = document.querySelector('.mbot-md__copy-btn');
    const toggle = document.querySelector('[data-testid="md-code-expand-toggle"]');
    copy.scrollIntoView({ block: 'center' });
    const cr = copy.getBoundingClientRect();
    toggle.scrollIntoView({ block: 'center' });
    const tr = toggle.getBoundingClientRect();
    return {
      collapsedBefore: body.getAttribute('data-code-collapsed'),
      expandedBefore: toggle.getAttribute('aria-expanded'),
      heightCollapsed: Math.round(body.getBoundingClientRect().height),
      copyCx: cr.left + cr.width / 2, copyCy: cr.top + cr.height / 2,
      toggleCx: tr.left + tr.width / 2, toggleCy: tr.top + tr.height / 2,
    };
  })()`);

  assert.equal(codeBtns.collapsedBefore, 'true');
  assert.equal(codeBtns.expandedBefore, 'false');

  const prevCopies = await cdp.evaluate<number>(`window.__PROBE_LOG__.copiedTexts.length`);
  await cdp.clickPoint(codeBtns.copyCx, codeBtns.copyCy);
  await waitForExpression(cdp, `window.__PROBE_LOG__.copiedTexts.length > ${prevCopies}`);
  const copiedPayload = await cdp.evaluate<string>(`window.__PROBE_LOG__.copiedTexts[window.__PROBE_LOG__.copiedTexts.length - 1]`);
  assert.equal(copiedPayload, EXPECTED_FULL_CODE, 'Copy while collapsed must write full 24-line payload');

  await cdp.clickPoint(codeBtns.toggleCx, codeBtns.toggleCy);
  await waitForExpression(cdp, `document.querySelector('[data-testid="md-code-expand-toggle"]').getAttribute('aria-expanded') === 'true'`);
  const expandedState = await cdp.evaluate<{ heightExpanded: number; collapsedAttr: string | null; toggleCx: number; toggleCy: number }>(`(() => {
    const body = document.querySelector('.mbot-md__code-body');
    const toggle = document.querySelector('[data-testid="md-code-expand-toggle"]');
    toggle.scrollIntoView({ block: 'center' });
    const tr = toggle.getBoundingClientRect();
    return { heightExpanded: Math.round(body.getBoundingClientRect().height), collapsedAttr: body.getAttribute('data-code-collapsed'), toggleCx: tr.left + tr.width / 2, toggleCy: tr.top + tr.height / 2 };
  })()`);
  assert.equal(expandedState.collapsedAttr, null);
  assert.ok(expandedState.heightExpanded > codeBtns.heightCollapsed, 'Expanded code height must exceed collapsed height');

  await cdp.clickPoint(expandedState.toggleCx, expandedState.toggleCy);
  await waitForExpression(cdp, `document.querySelector('[data-testid="md-code-expand-toggle"]').getAttribute('aria-expanded') === 'false'`);
  const heightRecollapsed = await cdp.evaluate<number>(`Math.round(document.querySelector('.mbot-md__code-body').getBoundingClientRect().height)`);
  assert.ok(heightRecollapsed < expandedState.heightExpanded, 'Re-collapsed height must shrink back');

  return { table: tableResult, code: { heightCollapsed: codeBtns.heightCollapsed, heightExpanded: expandedState.heightExpanded, heightRecollapsed, copiedFullLength: copiedPayload.length } };
}

async function testComposerAndModelTrigger(cdp: CdpSession, width: number) {
  const pre = await cdp.evaluate<{
    fontSize: string; edCx: number; edCy: number;
    mselRight: number; mselHitOk: boolean; mselCx: number; mselCy: number;
  }>(`(() => {
    const textareaWrap = document.querySelector('.mbot-composer-textarea');
    const ed = textareaWrap.querySelector('[contenteditable="true"]');
    const er = ed.getBoundingClientRect();
    const trigger = document.querySelector('.mbot-msel-trigger');
    const tr = trigger.getBoundingClientRect();
    const mcx = tr.left + tr.width / 2, mcy = tr.top + tr.height / 2;
    const hit = document.elementFromPoint(mcx, mcy);
    return {
      fontSize: getComputedStyle(textareaWrap).fontSize,
      edCx: er.left + er.width / 2, edCy: er.top + er.height / 2,
      mselRight: Math.round(tr.right), mselHitOk: Boolean(hit && (hit === trigger || trigger.contains(hit))),
      mselCx: mcx, mselCy: mcy,
    };
  })()`);
  if (width <= 640) assert.equal(pre.fontSize, '16px', `Composer font-size must be 16px on mobile (${width}px)`);
  assert.ok(pre.mselHitOk && pre.mselRight <= width, `Model trigger hit-test failed at ${width}px`);

  await cdp.clickPoint(pre.edCx, pre.edCy);
  const typedText = `Real browser probe at ${width}px`;
  await cdp.send('Input.insertText', { text: typedText });
  await waitForExpression(cdp, `!document.querySelector('.mbot-composer-send-btn').disabled`);

  const sendBtn = await cdp.evaluate<{ cx: number; cy: number; hitOk: boolean }>(`(() => {
    const btn = document.querySelector('.mbot-composer-send-btn');
    const r = btn.getBoundingClientRect();
    const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
    const hit = document.elementFromPoint(cx, cy);
    return { cx, cy, hitOk: Boolean(hit && (hit === btn || btn.contains(hit))) };
  })()`);
  assert.ok(sendBtn.hitOk, `Send button hit-test failed at ${width}px`);
  const prevSendCount = await cdp.evaluate<number>(`window.__PROBE_LOG__.sendCalls.length`);
  await cdp.clickPoint(sendBtn.cx, sendBtn.cy);
  await waitForExpression(cdp, `window.__PROBE_LOG__.sendCalls.length > ${prevSendCount}`);
  const lastSend = await cdp.evaluate<{ content: string }>(`window.__PROBE_LOG__.sendCalls[window.__PROBE_LOG__.sendCalls.length - 1]`);
  assert.equal(lastSend.content, typedText);

  await cdp.clickPoint(pre.mselCx, pre.mselCy);
  await waitForExpression(cdp, `Boolean(document.querySelector('.mbot-msel-popover'))`);
  const popoverRect = await cdp.evaluate<{ left: number; right: number; width: number }>(`(() => {
    const r = document.querySelector('.mbot-msel-popover').getBoundingClientRect();
    return { left: Math.round(r.left), right: Math.round(r.right), width: Math.round(r.width) };
  })()`);
  assert.ok(popoverRect.left >= 0 && popoverRect.right <= width, `Model popover out of bounds at ${width}px: ${JSON.stringify(popoverRect)}`);
  await cdp.pressKey('Escape', 'Escape', 27);
  await waitForExpression(cdp, `!document.querySelector('.mbot-msel-popover')`);
  return { fontSize: pre.fontSize, sentText: lastSend.content, popoverRect };
}

async function testThreadCloseHit(cdp: CdpSession, width: number) {
  await cdp.evaluate(`window.__MBOT_FIXTURE__.setThreadOpen(true)`);
  await waitForExpression(cdp, `Boolean(document.querySelector('.mbot-thread-drawer__header > button'))`);
  const drawerInfo = await cdp.evaluate<{
    drawerRight: number; docScrollWidth: number; headerPadTop: string; composerPadBottom: string;
    btnWidth: number; btnHeight: number; btnRight: number; cx: number; cy: number; hitOk: boolean;
  }>(`(() => {
    const drawer = document.querySelector('.mbot-thread-drawer');
    const header = document.querySelector('.mbot-thread-drawer__header');
    const composer = document.querySelector('.mbot-thread-drawer__composer');
    const btn = document.querySelector('.mbot-thread-drawer__header > button');
    const dr = drawer.getBoundingClientRect();
    const br = btn.getBoundingClientRect();
    const cx = br.left + br.width / 2, cy = br.top + br.height / 2;
    const hit = document.elementFromPoint(cx, cy);
    return {
      drawerRight: Math.round(dr.right), docScrollWidth: document.documentElement.scrollWidth,
      headerPadTop: getComputedStyle(header).paddingTop, composerPadBottom: getComputedStyle(composer).paddingBottom,
      btnWidth: Math.round(br.width), btnHeight: Math.round(br.height), btnRight: Math.round(br.right),
      cx, cy, hitOk: Boolean(hit && (hit === btn || btn.contains(hit))),
    };
  })()`);
  assert.ok(drawerInfo.drawerRight <= width && drawerInfo.docScrollWidth <= width, `ThreadDrawer overflow at ${width}px`);
  assert.ok(drawerInfo.hitOk && drawerInfo.btnRight <= width, `Topic-close button hit-test failed at ${width}px`);
  if (width <= 640) assert.ok(drawerInfo.btnWidth >= 36 && drawerInfo.btnHeight >= 36, `Topic-close touch target < 36px at ${width}px`);

  const prevCloses = await cdp.evaluate<number>(`window.__PROBE_LOG__.threadCloseCalls`);
  await cdp.clickPoint(drawerInfo.cx, drawerInfo.cy);
  await waitForExpression(cdp, `window.__PROBE_LOG__.threadCloseCalls > ${prevCloses} && !document.querySelector('.mbot-thread-drawer')`);
  return drawerInfo;
}

async function testPassiveSelectsKeyboard(cdp: CdpSession, width: number) {
  await cdp.evaluate(`window.__MBOT_FIXTURE__.setView('passive')`);
  await waitForExpression(cdp, `document.querySelectorAll('.mbot-sr-passive-select').length === 4`);
  const selectBounds = await cdp.evaluate<Array<{ ariaLabel: string; width: number; right: number; hitOk: boolean; value: string }>>(`(() => {
    return Array.from(document.querySelectorAll('.mbot-sr-passive-select')).map((el) => {
      el.scrollIntoView({ block: 'center' });
      const r = el.getBoundingClientRect();
      const hit = document.elementFromPoint(r.left + Math.min(20, r.width / 2), r.top + r.height / 2);
      return {
        ariaLabel: el.getAttribute('aria-label') || '',
        width: Math.round(r.width), right: Math.round(r.right),
        hitOk: Boolean(hit && (hit === el || el.contains(hit))),
        value: el.value,
      };
    });
  })()`);
  const docScrollWidth = await cdp.evaluate<number>(`document.documentElement.scrollWidth`);
  assert.ok(docScrollWidth <= width, `Passive selects overflowed page at ${width}px: ${docScrollWidth}`);
  for (const s of selectBounds) {
    assert.ok(s.width > 0 && s.right <= width && s.hitOk, `Passive select hit/bounds failed at ${width}px: ${JSON.stringify(s)}`);
  }

  const changeEvents: Array<{ index: number; key: string; before: string; after: string }> = [];
  const keyPlan: ReadonlyArray<{ index: number; key: string; code: string; keyCode: number; text?: string }> = width <= 430
    ? [
        { index: 0, key: 'ArrowDown', code: 'ArrowDown', keyCode: 40 },
        { index: 1, key: 'ArrowUp', code: 'ArrowUp', keyCode: 38 },
        { index: 2, key: 'ArrowDown', code: 'ArrowDown', keyCode: 40 },
        { index: 3, key: 'ArrowUp', code: 'ArrowUp', keyCode: 38 },
      ]
    : [
        { index: 0, key: 'p', code: 'KeyP', keyCode: 80, text: 'p' },
        { index: 1, key: 's', code: 'KeyS', keyCode: 83, text: 's' },
        { index: 2, key: 'f', code: 'KeyF', keyCode: 70, text: 'f' },
        { index: 3, key: 'h', code: 'KeyH', keyCode: 72, text: 'h' },
      ];
  for (const step of keyPlan) {
    const before = await cdp.evaluate<string>(`(() => { const el = document.querySelectorAll('.mbot-sr-passive-select')[${step.index}]; el.focus(); return el.value; })()`);
    const prevLogLen = await cdp.evaluate<number>(`window.__PROBE_LOG__.passiveChanges.length`);
    if (step.text) {
      await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: step.key, code: step.code, text: step.text, unmodifiedText: step.text, windowsVirtualKeyCode: step.keyCode });
      await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: step.key, code: step.code, windowsVirtualKeyCode: step.keyCode });
    } else {
      await cdp.pressKey(step.key, step.code, step.keyCode);
    }
    await waitForExpression(cdp, `window.__PROBE_LOG__.passiveChanges.length > ${prevLogLen}`, 3000);
    const after = await cdp.evaluate<string>(`document.querySelectorAll('.mbot-sr-passive-select')[${step.index}].value`);
    assert.notEqual(after, before, `Keyboard ${step.key} did not change passive select[${step.index}] at ${width}px`);
    changeEvents.push({ index: step.index, key: step.key, before, after });
  }
  await cdp.evaluate(`window.__MBOT_FIXTURE__.resetState()`);
  await waitForExpression(cdp, `!document.querySelector('.mbot-settings-overlay')`);
  return { docScrollWidth, selectBounds, changeEvents };
}

describe('Mobile & desktop headless Chrome CDP interactions (E-372)', () => {
  it('verifies layout, scroll, code expand/copy, composer, topic-close, and passive select keyboard callbacks across 320/360/390/430/1280px', {
    skip: RUN_BROWSER_E2E ? false : 'Opt-in browser probe: run with MBOT_RUN_BROWSER_E2E=1',
  }, async () => {
    const chromeBin = findChromeBinary();
    assert.ok(chromeBin, 'BLOCKER: No viable Chrome/Chromium binary found (set MBOT_CHROME_BIN or install Google Chrome).');

    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mbot-mobile-cdp-'));
    const profileDir = path.join(tempDir, 'chrome-profile');
    fs.mkdirSync(profileDir, { recursive: true });
    const bundle = await compileFixtureBundle(tempDir);
    const server = await startFixtureServer(bundle);
    const browser = await launchChromeAndConnect(chromeBin, profileDir);

    try {
      await browser.cdp.send('Page.navigate', { url: server.baseUrl });
      await waitForExpression(browser.cdp, `window.__MBOT_READY__ === true`, 15000);

      const evidenceByViewport: Record<number, unknown> = {};
      for (const vp of VIEWPORTS) {
        await setViewportAndWait(browser.cdp, vp);
        const header = await measureLayoutAndHeader(browser.cdp, vp.width);
        const markdown = await testTableAndCodeInteractions(browser.cdp, vp.width);
        const composer = await testComposerAndModelTrigger(browser.cdp, vp.width);
        const threadDrawer = await testThreadCloseHit(browser.cdp, vp.width);
        const passiveSelects = await testPassiveSelectsKeyboard(browser.cdp, vp.width);
        evidenceByViewport[vp.width] = { header, markdown, composer, threadDrawer, passiveSelects };
      }

      const totalCallbacks = await browser.cdp.evaluate<{ sendCount: number; threadCloseCalls: number; passiveChangeCount: number }>(`({
        sendCount: window.__PROBE_LOG__.sendCalls.length,
        threadCloseCalls: window.__PROBE_LOG__.threadCloseCalls,
        passiveChangeCount: window.__PROBE_LOG__.passiveChanges.length,
      })`);
      assert.equal(server.postedMessages.length, VIEWPORTS.length);
      assert.equal(totalCallbacks.sendCount, VIEWPORTS.length);
      assert.equal(totalCallbacks.threadCloseCalls, VIEWPORTS.length);
      assert.equal(totalCallbacks.passiveChangeCount, VIEWPORTS.length * 4);

      const report = {
        chromeBin,
        viewportsTested: VIEWPORTS.map((v) => v.width),
        totalCallbacks,
        serverPostedCount: server.postedMessages.length,
        evidenceByViewport,
        limitationsAndUntested: {
          safeArea: 'Headless Chrome CDP Emulation.setDeviceMetricsOverride resolves env(safe-area-inset-*, 0px) to 0px; physical notched iOS/Android hardware safe-area insets (>0px) are NOT exercised.',
          keyboardAndNativePicker: 'CDP Input.insertText and Input.dispatchKeyEvent exercise Chromium DOM focus, TipTap input, mobile <select> ArrowDown/ArrowUp change events, and desktop macOS <select> type-ahead change events (desktop ArrowDown opens macOS NSMenu popup which is not driven by headless CDP); OS virtual soft-keyboard viewport occlusion (visualViewport resize) and native iOS/Android <select> wheel/sheet pickers are NOT exercised.',
          nativeDesktopDrag: 'Header .mbot-header-drag-spacer computed display and -webkit-app-region: drag were measured; actual OS/Electron/Tauri window dragging cannot be exercised in headless Chrome.',
        },
      };
      console.log('E372_BROWSER_EVIDENCE_JSON=' + JSON.stringify(report));
    } finally {
      await browser.close();
      await server.close();
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
