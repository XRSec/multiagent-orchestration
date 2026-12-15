/**
 * Purpose: Verification suite for Track T101-Impl Pillar 2 (terminalClient, terminalStore, LRU xtermPool, file links, touch bar, WorkspaceHub integration, and T90-Perf budgets).
 * Context: Executes deterministically in Node >= 22.18 with TSX registerHooks, DI xterm factories, and mock WebSocket/fetch.
 * Exports/Usage: Run via `node --test packages/web-ui/tests/t101-terminal-ui.test.ts`.
 * Prerequisites: node:test, node:assert/strict, node:fs, node:module, node:path, node:url, typescript, react, react-dom/server.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import {
  buildTerminalWsUrl,
  connectTerminalSocket,
  decodeTerminalBinaryFrame,
  encodeTerminalInputFrames,
  fetchTerminalShells,
} from '../src/api/terminalClient.ts';
import {
  clearTerminalUnreadActivity,
  getConversationTerminalState,
  hasConversationUnreadTerminals,
  markTerminalUnreadActivity,
  removeTerminalTab,
  resetTerminalStore,
  setActiveTerminalTab,
  syncConversationTerminals,
  upsertTerminalSession,
} from '../src/features/terminal/terminalStore.ts';
import {
  MAX_WEBGL_CONTEXTS,
  createXtermPool,
  type FitAddonLike,
  type SearchAddonLike,
  type WebLinksAddonLike,
  type WebglAddonLike,
  type XtermPoolFactories,
  type XtermTerminalLike,
} from '../src/features/terminal/xtermPool.ts';
import {
  createTerminalFileLinkProvider,
  findTerminalFileLinkMatches,
  resolveTerminalFileLinkTarget,
} from '../src/features/terminal/terminalFileLinks.ts';
import { collectTerminalRepoOptions } from '../src/features/terminal/terminalTheme.ts';
import {
  getWorkspaceHubState,
  openRightSidebarTab,
  resetWorkspaceHubState,
} from '../src/features/workspace-hub/workspaceHubStore.ts';
import {
  MAX_INPUT_CHUNK_BYTES,
  TERMINAL_BINARY_FRAME_DATA,
  TERMINAL_BINARY_FRAME_REPLAY,
  type TerminalSessionInfo,
} from '../src/types/terminal.ts';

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

function makeSession(overrides: Partial<TerminalSessionInfo> & { id: string }): TerminalSessionInfo {
  return {
    conversationId: 'conv-t101',
    title: overrides.id,
    cwd: '/repo/main',
    shellId: 'zsh',
    shellName: 'zsh',
    pid: 1234,
    cols: 80,
    rows: 24,
    status: 'running',
    exitCode: null,
    exitSignal: null,
    useSafeRmShim: true,
    createdAt: '2026-12-12T00:00:00.000Z',
    exitedAt: null,
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// 1. terminalClient binary codec, URL builder & WS ticket auth
// ---------------------------------------------------------------------------

test('Suite 1: terminalClient binary frame codec, chunking, URL builder, and authenticated WS lifecycle', async () => {
  const big = 'a'.repeat(MAX_INPUT_CHUNK_BYTES + 10);
  const frames = encodeTerminalInputFrames(big);
  assert.equal(frames.length, 2);
  assert.equal(frames[0][0], TERMINAL_BINARY_FRAME_DATA);
  assert.equal(frames[0].byteLength, MAX_INPUT_CHUNK_BYTES + 1);
  assert.equal(frames[1].byteLength, 11);

  const replayBuf = new Uint8Array([TERMINAL_BINARY_FRAME_REPLAY, ...new TextEncoder().encode('hello replay')]);
  assert.deepEqual(decodeTerminalBinaryFrame(replayBuf), { kind: 'replay', text: 'hello replay' });
  assert.deepEqual(decodeTerminalBinaryFrame(frames[1]), { kind: 'data', text: 'a'.repeat(10) });

  assert.equal(
    buildTerminalWsUrl('https://remote.example:8443/', 'term/1', 120, 40, 'tk-99'),
    'wss://remote.example:8443/api/terminals/term%2F1/ws?cols=120&rows=40&wsTicket=tk-99',
  );

  const sentPayloads: unknown[] = [];
  const receivedEvents: string[] = [];
  let createdWsUrl = '';
  class MockWs {
    readyState = 1;
    binaryType = 'blob';
    onopen: (() => void) | null = null;
    onmessage: ((ev: { data: unknown }) => void) | null = null;
    onerror: (() => void) | null = null;
    onclose: ((ev: { code: number }) => void) | null = null;
    constructor(url: string) {
      createdWsUrl = url;
      queueMicrotask(() => this.onopen?.());
    }
    send(payload: unknown) { sentPayloads.push(payload); }
    close() { this.readyState = 3; this.onclose?.({ code: 1000 }); }
  }

  const mockFetch: typeof globalThis.fetch = async (input) => {
    assert.match(String(input), /\/api\/terminals\/ws-ticket$/);
    return new Response(JSON.stringify({ ok: true, data: { ticket: 'ws-tkt-1', expiresAt: '2026-12-12T00:01:00Z', ttlMs: 30000 } }), { status: 200 });
  };

  let lastWs: MockWs | null = null;
  const conn = connectTerminalSocket({
    baseUrl: 'https://remote.example:8443',
    terminalId: 'term-1',
    cols: 100,
    rows: 30,
    authHeader: 'Bearer secret',
    fetchImpl: mockFetch,
    WebSocketImpl: class extends MockWs {
      constructor(url: string) { super(url); lastWs = this; }
    } as unknown as typeof WebSocket,
    handlers: {
      onReplay: (text) => receivedEvents.push(`replay:${text}`),
      onData: (text) => receivedEvents.push(`data:${text}`),
      onExit: (msg) => receivedEvents.push(`exit:${msg.code}`),
    },
  });

  await new Promise((r) => setTimeout(r, 20));
  assert.equal(createdWsUrl, 'wss://remote.example:8443/api/terminals/term-1/ws?cols=100&rows=30&wsTicket=ws-tkt-1');
  assert.equal(conn.getState(), 'connected');
  assert.equal(sentPayloads[0], JSON.stringify({ type: 'claim_size', cols: 100, rows: 30 }));

  conn.sendInput('ls\n');
  assert.ok(sentPayloads[1] instanceof Uint8Array);
  assert.deepEqual(decodeTerminalBinaryFrame(sentPayloads[1] as Uint8Array), { kind: 'data', text: 'ls\n' });

  lastWs!.onmessage?.({ data: replayBuf.buffer });
  lastWs!.onmessage?.({ data: new Uint8Array([TERMINAL_BINARY_FRAME_DATA, ...new TextEncoder().encode('out')]).buffer });
  lastWs!.onmessage?.({ data: JSON.stringify({ type: 'exit', code: 0, signal: null, exitedAt: '2026-12-12T00:02:00Z' }) });
  assert.deepEqual(receivedEvents, ['replay:hello replay', 'data:out', 'exit:0']);
  conn.close();

  await assert.rejects(
    () => fetchTerminalShells('http://127.0.0.1:4310', { fetch: async () => new Response('<html>502</html>', { status: 502 }) }),
    (err: unknown) => err instanceof Error && 'code' in err && (err as { code: string }).code === 'INVALID_RESPONSE',
  );
});

// ---------------------------------------------------------------------------
// 2. terminalStore multi-tab & unread badge transitions
// ---------------------------------------------------------------------------

test('Suite 2: terminalStore manages multi-tab state, adjacent close selection, and unread activity badges', () => {
  resetTerminalStore();
  const s1 = makeSession({ id: 't1', title: 'zsh 1' });
  const s2 = makeSession({ id: 't2', title: 'zsh 2' });
  syncConversationTerminals('conv-t101', [s1, s2]);
  assert.equal(getConversationTerminalState('conv-t101').activeTerminalId, 't1');

  // Output on active & focused tab does not mark unread
  markTerminalUnreadActivity('conv-t101', 't1', true);
  assert.equal(hasConversationUnreadTerminals('conv-t101'), false);

  // Output on inactive tab t2 marks unread
  markTerminalUnreadActivity('conv-t101', 't2', true);
  assert.equal(hasConversationUnreadTerminals('conv-t101'), true);
  assert.equal(getConversationTerminalState('conv-t101').tabs[1].hasUnreadActivity, true);

  // Output on active tab t1 while panel is hidden ALSO marks unread
  markTerminalUnreadActivity('conv-t101', 't1', false);
  assert.equal(getConversationTerminalState('conv-t101').tabs[0].hasUnreadActivity, true);

  // Focusing tab clears unread
  setActiveTerminalTab('conv-t101', 't2');
  assert.equal(getConversationTerminalState('conv-t101').tabs[1].hasUnreadActivity, false);
  clearTerminalUnreadActivity('conv-t101', 't1');
  assert.equal(hasConversationUnreadTerminals('conv-t101'), false);

  // Upsert & remove adjacent fallback
  upsertTerminalSession(makeSession({ id: 't3', title: 'bash 3' }), true);
  assert.equal(getConversationTerminalState('conv-t101').activeTerminalId, 't3');
  removeTerminalTab('conv-t101', 't3');
  assert.equal(getConversationTerminalState('conv-t101').activeTerminalId, 't2');
  resetTerminalStore();
});

// ---------------------------------------------------------------------------
// 3. xtermPool LRU <= 2 WebGL eviction, context loss, visibility & 0x0 guard
// ---------------------------------------------------------------------------

test('Suite 3: xtermPool enforces LRU <= 2 WebGL pool, onContextLoss DOM fallback, visibility pause, and 0x0 resize guard', () => {
  assert.equal(MAX_WEBGL_CONTEXTS, 2);

  interface FakeWebgl extends WebglAddonLike { disposed: boolean; triggerLoss: () => void; }
  const createdWebgl: FakeWebgl[] = [];
  const fitCalls: string[] = [];
  const resizeEvents: Array<{ id: string; cols: number; rows: number }> = [];
  let hiddenFlag = false;
  let rafQueue: Array<() => void> = [];

  const createFactories = (failNextWebgl = false): XtermPoolFactories => ({
    createTerminal: () => {
      const term: XtermTerminalLike = {
        cols: 80, rows: 24, options: {},
        open: () => undefined, write: () => undefined, reset: () => undefined, clear: () => undefined,
        focus: () => undefined, dispose: () => undefined, getSelection: () => '', clearSelection: () => undefined,
        onData: () => ({ dispose: () => undefined }),
        onSelectionChange: () => ({ dispose: () => undefined }),
        onTitleChange: () => ({ dispose: () => undefined }),
        loadAddon: () => undefined,
        registerLinkProvider: () => ({ dispose: () => undefined }),
      };
      return term;
    },
    createFitAddon: (): FitAddonLike => ({
      fit: () => { fitCalls.push('fit'); },
      dispose: () => undefined,
    }),
    createWebglAddon: (): WebglAddonLike => {
      if (failNextWebgl) throw new Error('WebGL unsupported');
      const listeners: Array<() => void> = [];
      const addon: FakeWebgl = {
        disposed: false,
        onContextLoss: (cb) => { listeners.push(cb); return { dispose: () => undefined }; },
        dispose: () => { addon.disposed = true; },
        triggerLoss: () => { for (const fn of listeners) fn(); },
      };
      createdWebgl.push(addon);
      return addon;
    },
    createSearchAddon: (): SearchAddonLike => ({ findNext: () => true, findPrevious: () => true, dispose: () => undefined }),
    createWebLinksAddon: (): WebLinksAddonLike => ({ dispose: () => undefined }),
    observeResize: () => () => undefined,
    scheduleRaf: (cb) => { rafQueue.push(cb); return rafQueue.length; },
    cancelRaf: () => undefined,
    isDocumentHidden: () => hiddenFlag,
  });

  const pool = createXtermPool(createFactories());
  const box = { clientWidth: 640, clientHeight: 400 } as unknown as HTMLElement;
  const zeroBox = { clientWidth: 0, clientHeight: 0 } as unknown as HTMLElement;

  pool.mount({ id: 't1', container: box, theme: {}, visible: true });
  pool.mount({ id: 't2', container: box, theme: {}, visible: true });
  assert.deepEqual(pool.getActiveWebglIds(), ['t1', 't2']);
  assert.equal(createdWebgl[0].disposed, false);

  // Mounting 3rd visible terminal synchronously evicts LRU ('t1')
  pool.mount({ id: 't3', container: box, theme: {}, visible: true });
  assert.deepEqual(pool.getActiveWebglIds(), ['t2', 't3']);
  assert.equal(createdWebgl[0].disposed, true);
  assert.equal(pool.getRendererMode('t1'), 'dom');
  assert.equal(pool.getRendererMode('t3'), 'webgl');

  // Re-activating t1 evicts t2 (now LRU)
  pool.setTerminalVisible('t1', true);
  assert.deepEqual(pool.getActiveWebglIds(), ['t3', 't1']);
  assert.equal(createdWebgl[1].disposed, true);

  // Context loss on t3 permanently falls back to DOM
  createdWebgl[2].triggerLoss();
  assert.equal(pool.getRendererMode('t3'), 'dom');
  pool.setTerminalVisible('t3', true);
  assert.equal(pool.getRendererMode('t3'), 'dom');

  // Document hidden synchronously disposes all active WebGL contexts
  hiddenFlag = true;
  pool.triggerVisibilityCheck(true);
  assert.deepEqual(pool.getActiveWebglIds(), []);
  assert.equal(createdWebgl[3].disposed, true);

  // Restore visibility re-acquires WebGL for visible non-failed slots (up to MAX_WEBGL_CONTEXTS = 2)
  hiddenFlag = false;
  pool.triggerVisibilityCheck(false);
  assert.deepEqual(pool.getActiveWebglIds(), ['t1', 't2']);

  // Hiding t2 synchronously disposes its WebGL slot leaving only t1
  pool.setTerminalVisible('t2', false);
  assert.deepEqual(pool.getActiveWebglIds(), ['t1']);
  assert.equal(pool.getRendererMode('t2'), 'dom');

  // Drain pending rAF callbacks from prior visibility changes before checking 0x0 guard
  for (const fn of rafQueue) fn();
  rafQueue = [];

  // 0x0 resize guard skips fit()
  const fitCountBeforeZero = fitCalls.length;
  pool.mount({
    id: 't-zero', container: zeroBox, theme: {}, visible: true,
    onResize: (cols, rows) => resizeEvents.push({ id: 't-zero', cols, rows }),
  });
  pool.triggerResize('t-zero');
  for (const fn of rafQueue) fn();
  rafQueue = [];
  assert.equal(fitCalls.length, fitCountBeforeZero);
  assert.equal(resizeEvents.length, 0);

  pool.disposeAll();
  assert.equal(pool.getStats().mountedCount, 0);
});

// ---------------------------------------------------------------------------
// 4. terminalFileLinks parsing & extraDirs resolution
// ---------------------------------------------------------------------------

test('Suite 4: terminalFileLinks parses path:line:col, TS, Python traces, ignores URLs, and opens FileViewer', () => {
  const line = 'Error in packages/web-ui/src/App.tsx:42:5 and src/index.ts(18,4) and https://example.com/a.ts:10 at 12:30:45';
  const matches = findTerminalFileLinkMatches(line);
  assert.equal(matches.length, 2);
  assert.deepEqual(
    matches.map((m) => ({ filePath: m.filePath, line: m.line, column: m.column })),
    [
      { filePath: 'packages/web-ui/src/App.tsx', line: 42, column: 5 },
      { filePath: 'src/index.ts', line: 18, column: 4 },
    ],
  );

  const pyMatches = findTerminalFileLinkMatches('  File "services/worker.py", line 97, in run');
  assert.equal(pyMatches.length, 1);
  assert.equal(pyMatches[0].filePath, 'services/worker.py');
  assert.equal(pyMatches[0].line, 97);

  const absTarget = resolveTerminalFileLinkTarget(
    { filePath: '/repo/subpkg/src/foo.ts', line: 15 },
    '/repo/main',
    ['/repo/main', '/repo/subpkg'],
  );
  assert.deepEqual(absTarget, { filePath: '/repo/subpkg/src/foo.ts', cwd: '/repo/subpkg', initialLine: 15 });

  const opened: unknown[] = [];
  const provider = createTerminalFileLinkProvider({
    getLineText: () => 'Check src/App.tsx:77:2',
    getCwd: () => '/repo/main',
    getExtraDirs: () => ['/repo/extra'],
    conversationId: 'conv-links',
    onOpenFile: (req) => opened.push(req),
  });
  let providedLinks: Array<{ text: string; activate: (ev: MouseEvent, text: string) => void }> | undefined;
  provider.provideLinks(3, (links) => { providedLinks = links; });
  assert.equal(providedLinks?.length, 1);
  providedLinks![0].activate({} as MouseEvent, providedLinks![0].text);
  assert.deepEqual(opened[0], { filePath: 'src/App.tsx', cwd: '/repo/main', initialLine: 77, conversationId: 'conv-links' });
});

// ---------------------------------------------------------------------------
// 5. TerminalTouchKeyBar, WorkspaceHub integration & SSR
// ---------------------------------------------------------------------------

test('Suite 5: TerminalTouchKeyBar modifiers, RightSidebarEmptyState/TabBar/TerminalTab SSR, and Ctrl+backtick toggle', async () => {
  ensureTsxHooks();
  const [
    { createElement },
    { renderToStaticMarkup },
    { applyStickyModifiers, resolveTouchKeySequence, TerminalTouchKeyBar },
    { RightSidebarEmptyState },
    { RightSidebarTabBar },
    { RightSidebarTerminalTab },
    { isTerminalToggleKeyEvent, toggleTerminalPanelShortcut },
  ] = await Promise.all([
    import('react'),
    import('react-dom/server'),
    import('../src/features/terminal/TerminalTouchKeyBar.tsx'),
    import('../src/features/workspace-hub/RightSidebarEmptyState.tsx'),
    import('../src/features/workspace-hub/RightSidebarTabBar.tsx'),
    import('../src/features/terminal/RightSidebarTerminalTab.tsx'),
    import('../src/features/workspace-hub/WorkspaceHubPane.tsx'),
  ]);

  assert.deepEqual(applyStickyModifiers('c', { ctrl: true, alt: false }), {
    data: '\x03', nextModifiers: { ctrl: false, alt: false },
  });
  assert.deepEqual(resolveTouchKeySequence('up', { ctrl: true, alt: false }), {
    data: '\x1b[1;5A', nextModifiers: { ctrl: false, alt: false },
  });

  const touchHtml = renderToStaticMarkup(createElement(TerminalTouchKeyBar, {
    modifiers: { ctrl: true, alt: false },
    forcedVisible: true,
    onModifiersChange: () => undefined,
    onSendInput: () => undefined,
  }));
  assert.ok(touchHtml.includes('data-testid="term-key-ctrl"'));
  assert.ok(touchHtml.includes('aria-pressed="true"'));
  assert.ok(touchHtml.includes('data-testid="term-key-paste"'));

  const emptyHtml = renderToStaticMarkup(createElement(RightSidebarEmptyState, { onAddTab: () => undefined }));
  assert.ok(emptyHtml.includes('data-testid="right-sidebar-empty-add-terminal"'));
  assert.doesNotMatch(emptyHtml, /mbot-rs-empty__row--disabled[^>]*>[\s\S]*终端/);

  const tabBarHtml = renderToStaticMarkup(createElement(RightSidebarTabBar, {
    openTabs: ['files', 'terminal'], activeTab: 'terminal', maximized: false,
    runningTaskCount: 0, blackboardActiveCount: 0,
    onSelectTab: () => undefined, onCloseTab: () => undefined, onAddTab: () => undefined,
    onToggleMaximize: () => undefined, onClosePanel: () => undefined,
  }));
  assert.ok(tabBarHtml.includes('data-testid="right-sidebar-tab-terminal"'));

  resetWorkspaceHubState();
  assert.equal(isTerminalToggleKeyEvent({ ctrlKey: true, metaKey: false, altKey: false, key: '`', code: 'Backquote', isComposing: false }), true);
  assert.equal(isTerminalToggleKeyEvent({ ctrlKey: false, metaKey: true, altKey: false, key: '`', code: 'Backquote', isComposing: false }), false);
  toggleTerminalPanelShortcut(false, null);
  assert.equal(getWorkspaceHubState().open, true);
  assert.equal(getWorkspaceHubState().activeTab, 'terminal');
  openRightSidebarTab('files');
  toggleTerminalPanelShortcut(true, 'files');
  assert.equal(getWorkspaceHubState().activeTab, 'terminal');
  toggleTerminalPanelShortcut(true, 'terminal');
  assert.equal(getWorkspaceHubState().open, false);
  resetWorkspaceHubState();

  resetTerminalStore();
  upsertTerminalSession(makeSession({ id: 'ssr-t1', title: 'zsh 1', cwd: '/repo/extra1' }), true);
  assert.deepEqual(collectTerminalRepoOptions('/repo/main', ['/repo/extra1', '/repo/extra2']), ['/repo/extra1', '/repo/extra2', '/repo/main']);
  const termHtml = renderToStaticMarkup(createElement(RightSidebarTerminalTab, {
    active: true, baseUrl: 'http://127.0.0.1:4310', cwd: '/repo/main',
    extraDirs: ['/repo/extra1', '/repo/extra2'], conversationId: 'conv-t101',
  }));
  assert.ok(termHtml.includes('data-testid="right-sidebar-panel-terminal"'));
  assert.ok(termHtml.includes('data-testid="terminal-safe-rm-badge"'));
  assert.ok(termHtml.includes('data-testid="terminal-cwd-select"'));

  const { TerminalSelectionBar } = await import('../src/features/terminal/TerminalOverlays.tsx');
  const selHtml = renderToStaticMarkup(createElement(TerminalSelectionBar, {
    selectionText: 'npm ERR! code ELIFECYCLE',
    onSendToComposer: () => undefined,
    onSendToBtw: () => undefined,
    onClearSelection: () => undefined,
  }));
  assert.ok(selHtml.includes('data-testid="terminal-send-to-composer-btn"'));
  assert.ok(selHtml.includes('发送至输入框'));
  assert.ok(selHtml.includes('data-testid="terminal-send-to-btw-btn"'));
  assert.ok(selHtml.includes('侧边追问 (/btw)'));
  const termCssSrc = fs.readFileSync(path.join(WEB_UI_SRC, 'features/terminal/terminal.css'), 'utf8');
  assert.match(termCssSrc, /\.mbot-term-selection-bar\s*\{[^}]*position:\s*absolute/s, 'selection bar must float to prevent xterm ResizeObserver flash');
  const termTabSrc = fs.readFileSync(path.join(WEB_UI_SRC, 'features/terminal/RightSidebarTerminalTab.tsx'), 'utf8');
  assert.match(termTabSrc, /<div className=\{stageCls\}[\s\S]*?<TerminalSelectionBar[\s\S]*?<TerminalStatusOverlay/);
  resetTerminalStore();
});

// ---------------------------------------------------------------------------
// 6. T90-Perf CSS, line budgets, function <= 50L, erasableSyntaxOnly & D7
// ---------------------------------------------------------------------------

function computeFunctionCc(fnNode: ts.FunctionLikeDeclarationBase): number {
  let cc = 1;
  const walk = (n: ts.Node): void => {
    if (
      ts.isIfStatement(n) || ts.isForStatement(n) || ts.isForOfStatement(n) || ts.isForInStatement(n)
      || ts.isWhileStatement(n) || ts.isDoStatement(n) || ts.isCaseClause(n) || ts.isCatchClause(n)
      || ts.isConditionalExpression(n)
    ) cc++;
    else if (ts.isBinaryExpression(n)) {
      const k = n.operatorToken.kind;
      if (k === ts.SyntaxKind.AmpersandAmpersandToken || k === ts.SyntaxKind.BarBarToken || k === ts.SyntaxKind.QuestionQuestionToken) cc++;
    }
    ts.forEachChild(n, (child) => { if (!ts.isFunctionLike(child) || child === fnNode) walk(child); });
  };
  if (fnNode.body) walk(fnNode.body);
  return cc;
}

test('Suite 6: terminal.css obeys T90-Perf rules and all owned files obey line/function/CC/D7/erasable budgets', () => {
  const tokensCss = fs.readFileSync(path.join(WEB_UI_SRC, 'styles/tokens.css'), 'utf8');
  const definedVars = new Set(Array.from(tokensCss.matchAll(/(--[a-z0-9-]+)\s*:/gi), (m) => m[1]));
  const termCss = fs.readFileSync(path.join(WEB_UI_SRC, 'features/terminal/terminal.css'), 'utf8');

  assert.equal(/backdrop-filter/i.test(termCss), false, 'terminal.css must not use backdrop-filter');
  assert.equal(/-webkit-overflow-scrolling/i.test(termCss), false, 'terminal.css must not use -webkit-overflow-scrolling');
  const usedVars = Array.from(termCss.matchAll(/var\((--[a-z0-9-]+)/gi), (m) => m[1]);
  assert.ok(usedVars.length > 0);
  for (const cssVar of usedVars) assert.ok(definedVars.has(cssVar), `Undefined CSS variable ${cssVar} in terminal.css`);

  const fileBudgets: Array<[string, number]> = [
    ['src/api/terminalClient.ts', 220],
    ['src/features/terminal/terminalStore.ts', 240],
    ['src/features/terminal/xtermPool.ts', 280],
    ['src/features/terminal/terminalFileLinks.ts', 180],
    ['src/features/terminal/TerminalTouchKeyBar.tsx', 160],
    ['src/features/terminal/RightSidebarTerminalTab.tsx', 320],
    ['src/features/terminal/TerminalSubTabStrip.tsx', 500],
    ['src/features/terminal/TerminalOverlays.tsx', 500],
    ['src/features/terminal/useTerminalLifecycle.ts', 500],
    ['src/features/terminal/terminalTheme.ts', 500],
    ['src/features/terminal/terminal.css', 220],
    ['src/styles/tokens.css', 340],
    ['src/features/workspace-hub/workspaceHubStore.ts', 500],
    ['src/features/workspace-hub/RightSidebarTabBar.tsx', 500],
    ['src/features/workspace-hub/WorkspaceHubPane.tsx', 500],
    ['src/features/workspace-hub/RightSidebarEmptyState.tsx', 500],
  ];

  for (const [rel, maxLines] of fileBudgets) {
    const content = fs.readFileSync(path.join(WEB_UI_ROOT, rel), 'utf8');
    const lines = content.split('\n').length;
    assert.ok(lines <= maxLines, `${rel} has ${lines} lines (> ${maxLines})`);
    assert.equal(/\/Users\//.test(content), false, `${rel} contains forbidden /Users/ path`);
    if (rel.endsWith('.css')) continue;
    const sf = ts.createSourceFile(rel, content, ts.ScriptTarget.Latest, true);
    const visit = (node: ts.Node): void => {
      if (ts.isEnumDeclaration(node)) assert.fail(`${rel} uses forbidden TypeScript enum`);
      if (ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node) || ts.isArrowFunction(node)) {
        const startLine = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line;
        const endLine = sf.getLineAndCharacterOfPosition(node.getEnd()).line;
        const fnLines = endLine - startLine + 1;
        assert.ok(fnLines <= 50, `${rel} has function spanning ${fnLines} lines (> 50) at line ${startLine + 1}`);
        const cc = computeFunctionCc(node);
        assert.ok(cc <= 10, `${rel} has function with CC=${cc} (> 10) at line ${startLine + 1}`);
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
});
