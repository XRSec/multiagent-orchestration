/**
 * Purpose: Regression suite for Track T140-FE (WebGL concrete fontFamily, streaming UTF-8 WS decoding, 16-color ANSI, and layout/IME/popover fixes).
 * Context: Executes deterministically in Node >= 22.18 with TSX registerHooks, DI xterm factories, and mocked WebSocket/document globals.
 * Exports/Usage: Run via `node --test packages/web-ui/tests/t140-terminal-ui-and-encoding.test.ts`.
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
import { resolveTerminalFontFamily, resolveTerminalXtermTheme } from '../src/features/terminal/terminalTheme.ts';
import {
  createXtermPool,
  type FitAddonLike,
  type SearchAddonLike,
  type WebLinksAddonLike,
  type WebglAddonLike,
  type XtermPoolFactories,
  type XtermTerminalLike,
} from '../src/features/terminal/xtermPool.ts';
import {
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

function makeBinaryFrame(kind: number, payload: Uint8Array): ArrayBuffer {
  const frame = new Uint8Array(payload.byteLength + 1);
  frame[0] = kind;
  frame.set(payload, 1);
  return frame.buffer;
}

function makeSession(overrides: Partial<TerminalSessionInfo> & { id: string }): TerminalSessionInfo {
  return {
    conversationId: 'conv-t140',
    title: overrides.id,
    cwd: '/repo/main',
    shellId: 'zsh',
    shellName: 'zsh',
    pid: 3100,
    cols: 80,
    rows: 24,
    status: 'running',
    exitCode: null,
    exitSignal: null,
    useSafeRmShim: true,
    createdAt: '2026-12-13T00:00:00.000Z',
    exitedAt: null,
    ...overrides,
  };
}

test('Suite 1: connectTerminalSocket decodes split UTF-8 CJK/emoji frames cleanly and resets decoder on replay/resync/reconnect', async () => {
  const sockets: MockWs[] = [];
  class MockWs {
    readyState = 1;
    binaryType = 'blob';
    onopen: (() => void) | null = null;
    onmessage: ((ev: { data: unknown }) => void) | null = null;
    onerror: (() => void) | null = null;
    onclose: ((ev: { code: number }) => void) | null = null;
    constructor() {
      sockets.push(this);
      queueMicrotask(() => this.onopen?.());
    }
    send() {}
    close() { this.readyState = 3; this.onclose?.({ code: 1000 }); }
  }

  const dataChunks: string[] = [];
  const replayChunks: string[] = [];
  let resyncBytes = 0;
  const conn = connectTerminalSocket({
    baseUrl: 'http://127.0.0.1:4310',
    terminalId: 't-utf8',
    cols: 80,
    rows: 24,
    authHeader: null,
    maxReconnectAttempts: 2,
    fetchImpl: async () => new Response(JSON.stringify({ ok: true, data: { ticket: 'tk', expiresAt: '2026-12-13T01:00:00Z', ttlMs: 30000 } })),
    WebSocketImpl: MockWs as unknown as typeof WebSocket,
    handlers: {
      onData: (text) => dataChunks.push(text),
      onReplay: (text) => replayChunks.push(text),
      onOverflowResync: (bytes) => { resyncBytes = bytes; },
    },
  });

  await new Promise((r) => setTimeout(r, 20));
  const ws1 = sockets[0];
  assert.ok(ws1);

  const enc = new TextEncoder();
  const cjkBytes = enc.encode('你好世界');
  ws1.onmessage?.({ data: makeBinaryFrame(TERMINAL_BINARY_FRAME_DATA, cjkBytes.subarray(0, 5)) });
  ws1.onmessage?.({ data: makeBinaryFrame(TERMINAL_BINARY_FRAME_DATA, cjkBytes.subarray(5)) });

  const emojiBytes = enc.encode('🚀');
  ws1.onmessage?.({ data: makeBinaryFrame(TERMINAL_BINARY_FRAME_DATA, emojiBytes.subarray(0, 2)) });
  ws1.onmessage?.({ data: makeBinaryFrame(TERMINAL_BINARY_FRAME_DATA, emojiBytes.subarray(2)) });

  assert.equal(dataChunks.join(''), '你好世界🚀');
  assert.equal(dataChunks.join('').includes('\uFFFD'), false);

  // Stale partial bytes before REPLAY must NOT bleed into replay or subsequent DATA
  dataChunks.length = 0;
  ws1.onmessage?.({ data: makeBinaryFrame(TERMINAL_BINARY_FRAME_DATA, cjkBytes.subarray(0, 2)) });
  ws1.onmessage?.({ data: makeBinaryFrame(TERMINAL_BINARY_FRAME_REPLAY, enc.encode('fresh replay')) });
  ws1.onmessage?.({ data: makeBinaryFrame(TERMINAL_BINARY_FRAME_DATA, enc.encode('ok')) });
  assert.deepEqual(replayChunks, ['fresh replay']);
  assert.equal(dataChunks.join(''), 'ok');
  assert.equal(dataChunks.join('').includes('\uFFFD'), false);

  // Stale partial bytes before overflow_resync must reset decoder
  dataChunks.length = 0;
  ws1.onmessage?.({ data: makeBinaryFrame(TERMINAL_BINARY_FRAME_DATA, emojiBytes.subarray(0, 2)) });
  ws1.onmessage?.({ data: JSON.stringify({ type: 'overflow_resync', replayBytes: 128 }) });
  ws1.onmessage?.({ data: makeBinaryFrame(TERMINAL_BINARY_FRAME_DATA, enc.encode('resynced')) });
  assert.equal(resyncBytes, 128);
  assert.equal(dataChunks.join(''), 'resynced');
  assert.equal(dataChunks.join('').includes('\uFFFD'), false);

  // Stale partial bytes before abnormal close + reconnect must reset on new ws.onopen
  dataChunks.length = 0;
  ws1.onmessage?.({ data: makeBinaryFrame(TERMINAL_BINARY_FRAME_DATA, cjkBytes.subarray(0, 1)) });
  ws1.onclose?.({ code: 1006 });
  await new Promise((r) => setTimeout(r, 700));
  const ws2 = sockets[1];
  assert.ok(ws2);
  ws2.onmessage?.({ data: makeBinaryFrame(TERMINAL_BINARY_FRAME_DATA, enc.encode('reconnected')) });
  assert.equal(dataChunks.join(''), 'reconnected');
  assert.equal(dataChunks.join('').includes('\uFFFD'), false);

  conn.close();
});

test('Suite 2: resolveTerminalFontFamily strips CSS var() and resolveTerminalXtermTheme defines all 16 ANSI colors', () => {
  const fromVar = resolveTerminalFontFamily('var(--font-mono), ui-monospace, Menlo, var(--fallback-font), monospace');
  assert.equal(fromVar.includes('var('), false);
  assert.match(fromVar, /Menlo/);
  assert.match(fromVar, /SF Mono/);
  assert.match(fromVar, /PingFang SC/);
  assert.ok(fromVar.endsWith('monospace'));

  const fromEmpty = resolveTerminalFontFamily('');
  assert.equal(fromEmpty.includes('var('), false);
  assert.match(fromEmpty, /Menlo/);
  assert.match(fromEmpty, /PingFang SC/);
  assert.ok(fromEmpty.endsWith('monospace'));

  const prevWindow = globalThis.window;
  const prevDoc = globalThis.document;
  try {
    (globalThis as Record<string, unknown>).document = { documentElement: {} };
    (globalThis as Record<string, unknown>).window = {
      getComputedStyle: () => ({
        getPropertyValue: (name: string) => (name === '--font-mono' ? "'Google Sans Code', var(--inner), Menlo, monospace" : ''),
      }),
    };
    const fromDom = resolveTerminalFontFamily();
    assert.equal(fromDom.includes('var('), false);
    assert.match(fromDom, /Google Sans Code/);
    assert.match(fromDom, /PingFang SC/);
  } finally {
    (globalThis as Record<string, unknown>).window = prevWindow;
    (globalThis as Record<string, unknown>).document = prevDoc;
  }

  const theme = resolveTerminalXtermTheme();
  const ansiKeys = [
    'black', 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white',
    'brightBlack', 'brightRed', 'brightGreen', 'brightYellow', 'brightBlue', 'brightMagenta', 'brightCyan', 'brightWhite',
  ] as const;
  for (const key of ansiKeys) {
    assert.equal(typeof theme[key], 'string', `Missing ANSI color ${key}`);
    assert.ok((theme[key] ?? '').length > 0, `Empty ANSI color ${key}`);
  }
});

test('Suite 3: xtermPool uses concrete fontFamily, clears texture atlas + refits on fonts.ready, and refits hidden->visible', async () => {
  const prevDoc = globalThis.document;
  let resolveFonts!: () => void;
  const fontsReady = new Promise<void>((resolve) => { resolveFonts = resolve; });
  (globalThis as Record<string, unknown>).document = {
    visibilityState: 'visible',
    fonts: { ready: fontsReady },
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  };

  try {
    const createdOptions: Array<Record<string, unknown>> = [];
    let clearAtlasCalls = 0;
    let fitCalls = 0;

    const factories: XtermPoolFactories = {
      createTerminal: (opts) => {
        createdOptions.push(opts);
        let curOpts = { ...opts };
        const term: XtermTerminalLike = {
          cols: 80, rows: 24,
          get options() { return curOpts; },
          set options(next: Record<string, unknown>) { curOpts = next; },
          open: () => undefined, write: () => undefined, reset: () => undefined, clear: () => undefined,
          focus: () => undefined, dispose: () => undefined, getSelection: () => '', clearSelection: () => undefined,
          clearTextureAtlas: () => { clearAtlasCalls += 1; },
          onData: () => ({ dispose: () => undefined }),
          onSelectionChange: () => ({ dispose: () => undefined }),
          onTitleChange: () => ({ dispose: () => undefined }),
          loadAddon: () => undefined,
          registerLinkProvider: () => ({ dispose: () => undefined }),
        };
        return term;
      },
      createFitAddon: (): FitAddonLike => ({ fit: () => { fitCalls += 1; }, dispose: () => undefined }),
      createWebglAddon: (): WebglAddonLike => ({ onContextLoss: () => ({ dispose: () => undefined }), dispose: () => undefined }),
      createSearchAddon: (): SearchAddonLike => ({ findNext: () => true, findPrevious: () => true, dispose: () => undefined }),
      createWebLinksAddon: (): WebLinksAddonLike => ({ dispose: () => undefined }),
      observeResize: () => () => undefined,
      scheduleRaf: (cb) => { cb(); return 0; },
      cancelRaf: () => undefined,
      isDocumentHidden: () => false,
    };

    const pool = createXtermPool(factories);
    const box = { clientWidth: 640, clientHeight: 400 } as { clientWidth: number; clientHeight: number };
    pool.mount({ id: 't1', container: box as unknown as HTMLElement, theme: resolveTerminalXtermTheme(), visible: true });

    const fontFamily = String(createdOptions[0]?.fontFamily ?? '');
    assert.equal(fontFamily.includes('var('), false);
    assert.match(fontFamily, /Menlo/);
    assert.match(fontFamily, /PingFang SC/);
    assert.equal(fitCalls, 1);

    // Resolving document.fonts.ready clears texture atlas and forces refit for visible terminal
    resolveFonts();
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(clearAtlasCalls, 1);
    assert.equal(fitCalls, 2);

    // Transitioning hidden -> visible after container resize triggers scheduleFit
    pool.setTerminalVisible('t1', false);
    box.clientWidth = 820;
    pool.setTerminalVisible('t1', true);
    assert.equal(fitCalls, 3);

    pool.disposeAll();
  } finally {
    (globalThis as Record<string, unknown>).document = prevDoc;
  }
});

test('Suite 4: TerminalSubTabStrip SSR, split-pane IME anchor, and terminal.css layout rules', async () => {
  ensureTsxHooks();
  const [
    { createElement },
    { renderToStaticMarkup },
    { TerminalSubTabStrip },
    { RightSidebarTerminalTab },
    { resetTerminalStore, upsertTerminalSession },
  ] = await Promise.all([
    import('react'),
    import('react-dom/server'),
    import('../src/features/terminal/TerminalSubTabStrip.tsx'),
    import('../src/features/terminal/RightSidebarTerminalTab.tsx'),
    import('../src/features/terminal/terminalStore.ts'),
  ]);

  const tab = {
    session: makeSession({ id: 'tab-long', title: 'very-long-osc-title-exceeding-subtab-width' }),
    connectionState: 'connected' as const,
    errorMessage: null,
    hasUnreadActivity: false,
  };
  const stripHtml = renderToStaticMarkup(createElement(TerminalSubTabStrip, {
    tabs: [tab],
    activeTerminalId: 'tab-long',
    activeRecord: tab,
    shells: [
      { id: 'zsh', name: 'zsh', command: '/bin/zsh', args: ['-l'], isDefault: true },
      { id: 'bash', name: 'bash', command: '/bin/bash', args: ['-l'], isDefault: false },
    ],
    selectedShellId: 'zsh',
    repoOptions: ['/repo/main', '/repo/extra'],
    selectedCwd: '/repo/main',
    searchOpen: false,
    touchBarForced: false,
    splitMode: 'single',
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

  assert.ok(stripHtml.includes('class="mbot-term-subtab__label"'));
  assert.ok(stripHtml.includes('class="mbot-term-safe-rm__text"'));
  assert.ok(stripHtml.includes('mbot-term-select--shell'));
  const tabsCloseIdx = stripHtml.indexOf('</div><button type="button" class="mbot-term-icon-btn" aria-label="新建终端"');
  assert.ok(tabsCloseIdx !== -1, 'terminal-new-btn must be pinned directly after .mbot-term-tabs');

  resetTerminalStore();
  upsertTerminalSession(makeSession({ id: 'p1' }), false);
  upsertTerminalSession(makeSession({ id: 'p2' }), true);
  const panelHtml = renderToStaticMarkup(createElement(RightSidebarTerminalTab, {
    active: true,
    baseUrl: 'http://127.0.0.1:4310',
    cwd: '/repo/main',
    conversationId: 'conv-t140',
  }));
  assert.ok(panelHtml.includes('data-testid="terminal-viewport-p2"'));
  resetTerminalStore();

  const tokensCss = fs.readFileSync(path.join(WEB_UI_SRC, 'styles/tokens.css'), 'utf8');
  const definedVars = new Set(Array.from(tokensCss.matchAll(/(--[a-z0-9-]+)\s*:/gi), (m) => m[1]));
  const termCss = fs.readFileSync(path.join(WEB_UI_SRC, 'features/terminal/terminal.css'), 'utf8');
  assert.equal(/backdrop-filter/i.test(termCss), false);
  assert.equal(/-webkit-overflow-scrolling/i.test(termCss), false);
  for (const cssVar of Array.from(termCss.matchAll(/var\((--[a-z0-9-]+)/gi), (m) => m[1])) {
    assert.ok(definedVars.has(cssVar), `Undefined CSS var: ${cssVar}`);
  }
  assert.match(termCss, /\.mbot-term-empty\s*\{[^}]*width:\s*100%/);
  assert.match(termCss, /\.mbot-term-slot\s+\.xterm-viewport\s*\{[^}]*background-color:\s*var\(--terminal-bg\)/);
  assert.match(termCss, /\.mbot-term-pane\s*\{[^}]*overflow:\s*hidden/);
  assert.match(termCss, /\.mbot-term-subtab__label\s*\{[^}]*text-overflow:\s*ellipsis/);
  assert.match(termCss, /\.mbot-term-safe-rm__text/);
});
