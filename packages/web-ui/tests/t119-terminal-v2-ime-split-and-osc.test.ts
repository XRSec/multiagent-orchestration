/**
 * Purpose: Verification suite for Track T119 Terminal v2 (OSC 7/9;4, CJK IME cursor preview, WebGL atlas guard, split-pane & preferences, T90-Perf).
 * Context: Executes deterministically in Node >= 22.18 with TSX registerHooks, DI xterm factories, and mock Storage/WebSocket.
 * Exports/Usage: Run via `node --test packages/web-ui/tests/t119-terminal-v2-ime-split-and-osc.test.ts`.
 * Prerequisites: node:test, node:assert/strict, node:fs, node:module, node:path, node:url, typescript, react, react-dom/server.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { connectTerminalSocket } from '../src/api/terminalClient.ts';
import { createTerminalFileLinkProvider } from '../src/features/terminal/terminalFileLinks.ts';
import {
  TERMINAL_FONT_SIZE_DEFAULT,
  TERMINAL_FONT_SIZE_MAX,
  TERMINAL_FONT_SIZE_MIN,
  TERMINAL_PREFERENCES_STORAGE_KEY,
  clampTerminalFontSize,
  getTerminalPreferences,
  loadTerminalPreferences,
  resetTerminalPreferences,
  updateTerminalPreferences,
} from '../src/features/terminal/terminalPreferences.ts';
import {
  getConversationTerminalState,
  resetTerminalStore,
  syncConversationTerminals,
  updateTerminalLiveCwd,
  updateTerminalProgress,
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
import type { TerminalProgressState, TerminalSessionInfo } from '../src/types/terminal.ts';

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
    conversationId: 'conv-t119',
    title: overrides.id,
    cwd: '/repo/main',
    shellId: 'zsh',
    shellName: 'zsh',
    pid: 2200,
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

test('Suite 1: terminalClient & terminalStore handle OSC 7 liveCwd, OSC 9;4 progress, and updated file-link cwd', async () => {
  resetTerminalStore();
  const events: Array<{ type: string; value: unknown }> = [];
  class MockWs {
    readyState = 1;
    binaryType = 'blob';
    onopen: (() => void) | null = null;
    onmessage: ((ev: { data: unknown }) => void) | null = null;
    onerror: (() => void) | null = null;
    onclose: ((ev: { code: number }) => void) | null = null;
    constructor() { queueMicrotask(() => this.onopen?.()); }
    send() {}
    close() { this.readyState = 3; this.onclose?.({ code: 1000 }); }
  }
  let lastWs: MockWs | null = null;
  const conn = connectTerminalSocket({
    baseUrl: 'http://127.0.0.1:4310',
    terminalId: 't-osc',
    cols: 80,
    rows: 24,
    authHeader: null,
    fetchImpl: async () => new Response(JSON.stringify({ ok: true, data: { ticket: 'tk', expiresAt: '2026-12-12T01:00:00Z', ttlMs: 30000 } })),
    WebSocketImpl: class extends MockWs {
      constructor() { super(); lastWs = this; }
    } as unknown as typeof WebSocket,
    handlers: {
      onReady: (msg) => events.push({ type: 'ready', value: { liveCwd: msg.liveCwd, progress: msg.progress } }),
      onCwd: (cwd) => events.push({ type: 'cwd', value: cwd }),
      onProgress: (prog) => events.push({ type: 'progress', value: prog }),
    },
  });
  await new Promise((r) => setTimeout(r, 20));
  const initialProg: TerminalProgressState = { state: 'normal', progress: 30 };
  lastWs!.onmessage?.({ data: JSON.stringify({ type: 'ready', terminalId: 't-osc', pid: 1, shellId: 'zsh', cwd: '/repo/main', cols: 80, rows: 24, status: 'running', exitCode: null, exitSignal: null, replayBytes: 0, useSafeRmShim: true, liveCwd: '/repo/main/sub', progress: initialProg }) });
  lastWs!.onmessage?.({ data: JSON.stringify({ type: 'cwd', cwd: '/repo/main/packages/app' }) });
  lastWs!.onmessage?.({ data: JSON.stringify({ type: 'progress', progress: { state: 'paused', progress: 70 } }) });
  conn.close();

  assert.deepEqual(events, [
    { type: 'ready', value: { liveCwd: '/repo/main/sub', progress: initialProg } },
    { type: 'cwd', value: '/repo/main/packages/app' },
    { type: 'progress', value: { state: 'paused', progress: 70 } },
  ]);

  syncConversationTerminals('conv-t119', [makeSession({ id: 't-osc' })]);
  updateTerminalLiveCwd('conv-t119', 't-osc', '/repo/main/packages/app');
  updateTerminalProgress('conv-t119', 't-osc', { state: 'error', progress: 88 });
  const tab = getConversationTerminalState('conv-t119').tabs[0];
  assert.equal(tab.session.liveCwd, '/repo/main/packages/app');
  assert.deepEqual(tab.session.progress, { state: 'error', progress: 88 });

  // File link provider resolves relative path inside updated liveCwd
  const opened: Array<{ cwd?: string; filePath: string }> = [];
  const provider = createTerminalFileLinkProvider({
    getLineText: () => 'src/index.ts:12:3',
    getCwd: () => getConversationTerminalState('conv-t119').tabs[0].session.liveCwd ?? '/repo/main',
    getExtraDirs: () => ['/repo/main'],
    onOpenFile: (req) => opened.push({ cwd: req.cwd, filePath: req.filePath }),
  });
  provider.provideLinks(1, (links) => links?.[0].activate({} as MouseEvent, links[0].text));
  assert.deepEqual(opened, [{ cwd: '/repo/main/packages/app', filePath: 'src/index.ts' }]);
  resetTerminalStore();
});

test('Suite 2: TerminalImePreview calculates cursor coordinates and tracks compositionstart/update/end', async () => {
  ensureTsxHooks();
  const {
    computeImeCursorPosition,
    createImeCompositionController,
    resolveTerminalCellDimensions,
  } = await import('../src/features/terminal/TerminalImePreview.tsx');

  const dims = resolveTerminalCellDimensions({
    cols: 80,
    rows: 24,
    _core: { _renderService: { dimensions: { css: { cell: { width: 9.5, height: 18 } } } } },
  });
  assert.deepEqual(dims, { cellWidth: 9.5, cellHeight: 18 });

  const fallbackDims = resolveTerminalCellDimensions({ cols: 100, rows: 20 }, { clientWidth: 800, clientHeight: 400 });
  assert.deepEqual(fallbackDims, { cellWidth: 8, cellHeight: 20 });

  assert.deepEqual(
    computeImeCursorPosition({ cursorX: 10, cursorY: 3, cellWidth: 9, cellHeight: 18, offsetLeft: 8, offsetTop: 6, containerWidth: 500, containerHeight: 300 }),
    { left: 98, top: 60 },
  );
  assert.deepEqual(
    computeImeCursorPosition({ cursorX: 90, cursorY: 30, cellWidth: 9, cellHeight: 18, offsetLeft: 8, offsetTop: 6, containerWidth: 200, containerHeight: 100 }),
    { left: 176, top: 78 },
  );

  const listeners = new Map<string, Set<(ev: { data?: string }) => void>>();
  const fakeTextarea = {
    addEventListener: (type: string, fn: (ev: { data?: string }) => void) => {
      const set = listeners.get(type) ?? new Set();
      set.add(fn);
      listeners.set(type, set);
    },
    removeEventListener: (type: string, fn: (ev: { data?: string }) => void) => {
      listeners.get(type)?.delete(fn);
    },
  };
  const states: Array<{ active: boolean; text: string }> = [];
  const dispose = createImeCompositionController(fakeTextarea, (s) => states.push(s));
  const fire = (type: string, data?: string): void => {
    for (const fn of listeners.get(type) ?? []) fn({ data });
  };
  fire('compositionstart', 'ni');
  fire('compositionupdate', '你好');
  fire('compositionend', '你好');
  dispose();
  fire('compositionstart', 'ignored-after-dispose');

  assert.deepEqual(states, [
    { active: true, text: 'ni' },
    { active: true, text: '你好' },
    { active: false, text: '' },
  ]);
});

test('Suite 3: xtermPool WebGL glyph atlas preservation guard on no-op resize, paste, and theme/options updates', () => {
  assert.equal(MAX_WEBGL_CONTEXTS, 2);
  let fitCount = 0;
  let webglCreated = 0;
  let webglDisposed = 0;
  let optionsAssignments = 0;
  const written: string[] = [];
  const resizeCallbacks: Array<() => void> = [];

  const factories: XtermPoolFactories = {
    createTerminal: (opts) => {
      let currentOptions = { ...opts };
      const term: XtermTerminalLike = {
        cols: 80,
        rows: 24,
        get options() { return currentOptions; },
        set options(next: Record<string, unknown>) { optionsAssignments += 1; currentOptions = next; },
        open: () => undefined,
        write: (d) => { written.push(String(d)); },
        reset: () => undefined,
        clear: () => undefined,
        focus: () => undefined,
        dispose: () => undefined,
        getSelection: () => '',
        clearSelection: () => undefined,
        onData: () => ({ dispose: () => undefined }),
        onSelectionChange: () => ({ dispose: () => undefined }),
        onTitleChange: () => ({ dispose: () => undefined }),
        loadAddon: () => undefined,
        registerLinkProvider: () => ({ dispose: () => undefined }),
      };
      return term;
    },
    createFitAddon: (): FitAddonLike => ({ fit: () => { fitCount += 1; }, dispose: () => undefined }),
    createWebglAddon: (): WebglAddonLike => {
      webglCreated += 1;
      return { onContextLoss: () => ({ dispose: () => undefined }), dispose: () => { webglDisposed += 1; } };
    },
    createSearchAddon: (): SearchAddonLike => ({ findNext: () => true, findPrevious: () => true, dispose: () => undefined }),
    createWebLinksAddon: (): WebLinksAddonLike => ({ dispose: () => undefined }),
    observeResize: (_el, cb) => { resizeCallbacks.push(cb); return () => undefined; },
    scheduleRaf: (cb) => { cb(); return 0; },
    cancelRaf: () => undefined,
    isDocumentHidden: () => false,
  };

  const pool = createXtermPool(factories);
  const box = { clientWidth: 640, clientHeight: 400 };
  pool.mount({ id: 'w1', container: box as unknown as HTMLElement, theme: { background: '#111' }, fontSize: 13, cursorStyle: 'block', visible: true });
  assert.equal(fitCount, 1);
  assert.equal(webglCreated, 1);

  // Identical-dimension resize must NOT call fit() or tear down WebGL
  pool.triggerResize('w1');
  resizeCallbacks[0]();
  assert.equal(fitCount, 1);
  assert.equal(webglDisposed, 0);

  // Clipboard paste writes cleanly without tearing down WebGL or calling fit()
  pool.paste('w1', 'echo "pasted"\n');
  assert.deepEqual(written, ['echo "pasted"\n']);
  assert.equal(webglCreated, 1);
  assert.equal(webglDisposed, 0);

  // Actual dimension change triggers fit() once
  box.clientWidth = 720;
  pool.triggerResize('w1');
  assert.equal(fitCount, 2);

  // Identical theme update is a no-op; cursorStyle update does NOT trigger fit or WebGL dispose
  pool.updateTheme({ background: '#111' });
  const assignAfterFirstTheme = optionsAssignments;
  pool.updateTheme({ background: '#111' });
  assert.equal(optionsAssignments, assignAfterFirstTheme);
  pool.updateOptions({ cursorStyle: 'bar' });
  assert.equal(fitCount, 2);
  pool.updateOptions({ fontSize: 15 });
  assert.equal(fitCount, 3);
  assert.equal(webglDisposed, 0);

  pool.disposeAll();
});

test('Suite 4: terminalPreferences persistence, split-pane layout helpers, and SSR rendering', async () => {
  ensureTsxHooks();
  const [
    { createElement },
    { renderToStaticMarkup },
    { RightSidebarTerminalTab, cycleTerminalSplitMode, resolveSplitVisibleIds },
    { TerminalSubTabStrip },
  ] = await Promise.all([
    import('react'),
    import('react-dom/server'),
    import('../src/features/terminal/RightSidebarTerminalTab.tsx'),
    import('../src/features/terminal/TerminalSubTabStrip.tsx'),
  ]);

  assert.equal(clampTerminalFontSize(8), TERMINAL_FONT_SIZE_MIN);
  assert.equal(clampTerminalFontSize(26), TERMINAL_FONT_SIZE_MAX);
  assert.equal(clampTerminalFontSize(Number.NaN), TERMINAL_FONT_SIZE_DEFAULT);

  const mem = new Map<string, string>();
  const mockStorage: Storage = {
    get length() { return mem.size; },
    clear: () => mem.clear(),
    getItem: (k) => mem.get(k) ?? null,
    key: (i) => Array.from(mem.keys())[i] ?? null,
    removeItem: (k) => { mem.delete(k); },
    setItem: (k, v) => { mem.set(k, v); },
  };
  resetTerminalPreferences(mockStorage);
  updateTerminalPreferences({ fontSize: 16, cursorStyle: 'bar', preferredShellId: 'pwsh', splitMode: 'horizontal' }, mockStorage);
  const loaded = loadTerminalPreferences(mockStorage);
  assert.deepEqual(loaded, { fontSize: 16, cursorStyle: 'bar', preferredShellId: 'pwsh', splitMode: 'horizontal' });
  assert.equal(getTerminalPreferences().splitMode, 'horizontal');

  mem.set(TERMINAL_PREFERENCES_STORAGE_KEY, '{corrupt json');
  assert.equal(loadTerminalPreferences(mockStorage).fontSize, TERMINAL_FONT_SIZE_DEFAULT);

  assert.equal(cycleTerminalSplitMode('single'), 'horizontal');
  assert.equal(cycleTerminalSplitMode('horizontal'), 'vertical');
  assert.equal(cycleTerminalSplitMode('vertical'), 'single');

  const tabs = [
    { session: makeSession({ id: 'a', progress: { state: 'normal', progress: 55 } }), connectionState: 'connected' as const, errorMessage: null, hasUnreadActivity: false },
    { session: makeSession({ id: 'b' }), connectionState: 'connected' as const, errorMessage: null, hasUnreadActivity: false },
  ];
  assert.deepEqual(resolveSplitVisibleIds(tabs, 'a', 'single'), ['a']);
  assert.deepEqual(resolveSplitVisibleIds(tabs, 'a', 'horizontal'), ['a', 'b']);
  assert.deepEqual(resolveSplitVisibleIds(tabs, 'b', 'vertical'), ['a', 'b']);

  const stripHtml = renderToStaticMarkup(createElement(TerminalSubTabStrip, {
    tabs,
    activeTerminalId: 'a',
    activeRecord: tabs[0],
    shells: [],
    selectedShellId: 'zsh',
    repoOptions: ['/repo/main'],
    selectedCwd: '/repo/main',
    searchOpen: false,
    touchBarForced: false,
    splitMode: 'horizontal',
    prefsOpen: false,
    creating: false,
    onSelectTab: () => undefined,
    onCloseTab: () => undefined,
    onCreateTab: () => undefined,
    onRestartActive: () => undefined,
    onClearActive: () => undefined,
    onToggleSearch: () => undefined,
    onToggleTouchBar: () => undefined,
    onCycleSplitMode: () => undefined,
    onTogglePrefs: () => undefined,
    onShellChange: () => undefined,
    onCwdChange: () => undefined,
  }));
  assert.ok(stripHtml.includes('data-testid="terminal-progress-a"'));
  assert.equal(stripHtml.includes('data-testid="terminal-progress-b"'), false);
  assert.ok(stripHtml.includes('data-testid="terminal-split-toggle-btn"'));
  assert.ok(stripHtml.includes('data-testid="terminal-prefs-toggle-btn"'));

  resetTerminalStore();
  upsertTerminalSession(tabs[0].session, true);
  upsertTerminalSession(tabs[1].session, false);
  const panelHtml = renderToStaticMarkup(createElement(RightSidebarTerminalTab, {
    active: true,
    baseUrl: 'http://127.0.0.1:4310',
    cwd: '/repo/main',
    conversationId: 'conv-t119',
  }));
  assert.ok(panelHtml.includes('data-split-mode="horizontal"'));
  resetTerminalPreferences(mockStorage);
  resetTerminalStore();
});

function computeCc(fnNode: ts.FunctionLikeDeclarationBase): number {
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

test('Suite 5: All T119 terminal files obey T90-Perf CSS, <=350L, <=50L function, CC<=10, D7, and erasableSyntaxOnly', () => {
  const tokensCss = fs.readFileSync(path.join(WEB_UI_SRC, 'styles/tokens.css'), 'utf8');
  const definedVars = new Set(Array.from(tokensCss.matchAll(/(--[a-z0-9-]+)\s*:/gi), (m) => m[1]));
  const termCss = fs.readFileSync(path.join(WEB_UI_SRC, 'features/terminal/terminal.css'), 'utf8');
  assert.equal(/backdrop-filter/i.test(termCss), false);
  assert.equal(/-webkit-overflow-scrolling/i.test(termCss), false);
  for (const cssVar of Array.from(termCss.matchAll(/var\((--[a-z0-9-]+)/gi), (m) => m[1])) {
    assert.ok(definedVars.has(cssVar), `Undefined CSS var: ${cssVar}`);
  }

  const owned = [
    'src/types/terminal.ts',
    'src/api/terminalClient.ts',
    'src/features/terminal/terminalStore.ts',
    'src/features/terminal/xtermPool.ts',
    'src/features/terminal/terminalPreferences.ts',
    'src/features/terminal/TerminalImePreview.tsx',
    'src/features/terminal/TerminalPreferencesPopover.tsx',
    'src/features/terminal/TerminalSubTabStrip.tsx',
    'src/features/terminal/useTerminalLifecycle.ts',
    'src/features/terminal/RightSidebarTerminalTab.tsx',
    'src/features/terminal/terminal.css',
  ];
  for (const rel of owned) {
    const content = fs.readFileSync(path.join(WEB_UI_ROOT, rel), 'utf8');
    const lines = content.split('\n').length;
    assert.ok(lines <= 350, `${rel} has ${lines} lines (> 350)`);
    assert.equal(/\/Users\//.test(content), false, `${rel} contains hardcoded macOS home path`);
    if (rel.endsWith('.css')) continue;
    const sf = ts.createSourceFile(rel, content, ts.ScriptTarget.Latest, true);
    const visit = (node: ts.Node): void => {
      if (ts.isEnumDeclaration(node)) assert.fail(`${rel} uses forbidden enum`);
      if (ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node) || ts.isArrowFunction(node)) {
        const start = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line;
        const end = sf.getLineAndCharacterOfPosition(node.getEnd()).line;
        assert.ok(end - start + 1 <= 50, `${rel}:${start + 1} function > 50L`);
        assert.ok(computeCc(node) <= 10, `${rel}:${start + 1} CC > 10`);
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
});
