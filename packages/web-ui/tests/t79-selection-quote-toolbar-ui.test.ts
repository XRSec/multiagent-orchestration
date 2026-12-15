/**
 * Purpose: Unit, SSR, CSS-token, and AST guardrail tests for Track T79 selection floating toolbar and side-chat quote staging.
 * Context: Runs directly under Node >= 22.18 type stripping with registerHooks and zero localhost socket binding.
 * Exports/Usage: Executed via `node --test packages/web-ui/tests/t79-selection-quote-toolbar-ui.test.ts`.
 * Prerequisites: node:test, node:assert/strict, node:fs, node:module, node:path, node:url, typescript, react, react-dom/server.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import {
  SELECTION_QUOTE_MAX_CHARS,
  TOOLBAR_GAP_PX,
  TOOLBAR_HEIGHT_ESTIMATE_PX,
  TOOLBAR_MIN_TOP_PX,
  appendQuotedSnippetToDraft,
  clampToolbarCoord,
  computeFloatingAnchorFromRects,
  formatMarkdownBlockquote,
  formatSideQuestionWithQuote,
  normalizeSelectedQuoteText,
  type RectLike,
} from '../src/features/chat/selectionQuoteModel.ts';
import {
  BTW_STORAGE_KEY,
  clearSideQuestionQuote,
  getBtwConversationState,
  resetBtwStoreState,
  stageSideQuestionQuote,
  submitSideQuestion,
} from '../src/features/workspace-hub/btwStore.ts';

const WEB_UI_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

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

function createMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear: () => map.clear(),
    getItem: (key: string) => map.get(key) ?? null,
    key: (idx: number) => Array.from(map.keys())[idx] ?? null,
    removeItem: (key: string) => {
      map.delete(key);
    },
    setItem: (key: string, value: string) => {
      map.set(key, String(value));
    },
  };
}

function withIsolatedStorages<T>(
  fn: (stores: { session: Storage; local: Storage }) => Promise<T> | T,
): Promise<T> {
  const session = createMemoryStorage();
  const local = createMemoryStorage();
  const prevSession = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage');
  const prevLocal = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'sessionStorage', { value: session, configurable: true });
  Object.defineProperty(globalThis, 'localStorage', { value: local, configurable: true });
  return Promise.resolve(fn({ session, local })).finally(() => {
    resetBtwStoreState(false);
    if (prevSession) Object.defineProperty(globalThis, 'sessionStorage', prevSession);
    else Reflect.deleteProperty(globalThis, 'sessionStorage');
    if (prevLocal) Object.defineProperty(globalThis, 'localStorage', prevLocal);
    else Reflect.deleteProperty(globalThis, 'localStorage');
  });
}

function makeRect(left: number, top: number, right: number, bottom: number): RectLike {
  return { left, top, right, bottom, width: right - left, height: bottom - top };
}

test('computeFloatingAnchorFromRects and clampToolbarCoord handle direction, viewport edges, and invalid rects', () => {
  assert.equal(computeFloatingAnchorFromRects([], 'forward', 800), null);
  assert.equal(computeFloatingAnchorFromRects([makeRect(10, 100, 10, 120), makeRect(20, 100, 80, 100)], 'forward', 800), null);

  const line1 = makeRect(100, 200, 420, 220);
  const line2 = makeRect(100, 224, 310, 244);
  const forwardAnchor = computeFloatingAnchorFromRects([line1, line2], 'forward', 800);
  assert.deepEqual(forwardAnchor, { x: 310, y: 244, placement: 'below' });

  const backwardAnchor = computeFloatingAnchorFromRects([line1, line2], 'backward', 800);
  assert.deepEqual(backwardAnchor, { x: 100, y: 200, placement: 'above' });

  const nearTop = makeRect(100, TOOLBAR_MIN_TOP_PX + 10, 250, TOOLBAR_MIN_TOP_PX + 30);
  assert.deepEqual(computeFloatingAnchorFromRects([nearTop], 'backward', 800), {
    x: 100,
    y: nearTop.bottom,
    placement: 'below',
  });

  const viewportHeight = 400;
  const nearBottomUpper = makeRect(100, 300, 400, 320);
  const nearBottomLower = makeRect(100, 345, 280, viewportHeight - TOOLBAR_GAP_PX - TOOLBAR_HEIGHT_ESTIMATE_PX + 4);
  assert.deepEqual(computeFloatingAnchorFromRects([nearBottomUpper, nearBottomLower], 'forward', viewportHeight), {
    x: 280,
    y: nearBottomLower.top,
    placement: 'above',
  });

  assert.equal(clampToolbarCoord(5, 10, 100), 10);
  assert.equal(clampToolbarCoord(150, 10, 100), 100);
  assert.equal(clampToolbarCoord(50, 10, 100), 50);
  assert.equal(clampToolbarCoord(50, 120, 80), 100);
});

test('quote normalization, markdown blockquote formatting, draft append, and side-question formatting', () => {
  assert.equal(normalizeSelectedQuoteText('\r\n\n  \t  \r\n'), '');
  assert.equal(normalizeSelectedQuoteText('\r\nhello\nworld\r\n'), 'hello\nworld');
  const overMax = 'a'.repeat(SELECTION_QUOTE_MAX_CHARS + 50);
  const clipped = normalizeSelectedQuoteText(overMax);
  assert.equal(clipped.length, SELECTION_QUOTE_MAX_CHARS + 1);
  assert.ok(clipped.endsWith('…'));

  assert.equal(formatMarkdownBlockquote('line1\r\n\nline2'), '> line1\n> \n> line2');

  const firstDraft = appendQuotedSnippetToDraft('', '\nFirst quote\nline 2\n');
  assert.equal(firstDraft, '> First quote\n> line 2\n\n');

  const secondDraft = appendQuotedSnippetToDraft(`${firstDraft}my comment   `, 'Second quote');
  assert.equal(secondDraft, '> First quote\n> line 2\n\nmy comment\n\n> Second quote\n\n');
  assert.equal(appendQuotedSnippetToDraft('existing', '   \n\n  '), 'existing');

  assert.equal(
    formatSideQuestionWithQuote('line A\nline B', '  why does this happen?  '),
    '> 引用内容：\n> line A\n> line B\n\nwhy does this happen?',
  );
  assert.equal(formatSideQuestionWithQuote('  \n ', '  plain question  '), 'plain question');
});

test('btwStore stages and clears transient pendingQuote without leaking to sessionStorage or localStorage', async () => {
  await withIsolatedStorages(async ({ session, local }) => {
    resetBtwStoreState(true);

    stageSideQuestionQuote('conv-1', '   \n\n  ');
    assert.equal(getBtwConversationState('conv-1').pendingQuote, null);

    stageSideQuestionQuote('conv-1', '\nquoted snippet\n');
    assert.equal(getBtwConversationState('conv-1').pendingQuote, 'quoted snippet');
    assert.equal(session.getItem(BTW_STORAGE_KEY), null);
    assert.equal(local.length, 0);

    await submitSideQuestion('conv-1', 'follow up question', {
      baseUrl: 'http://127.0.0.1:4310',
      fetch: async () =>
        new Response(
          JSON.stringify({
            ok: true,
            data: {
              id: 'btw-q-1',
              conversationId: 'conv-1',
              question: 'follow up question',
              answer: 'answer',
              model: 'claude-haiku-4-5',
              durationMs: 120,
              createdAt: '2026-12-08T10:00:00.000Z',
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
    });

    const rawStored = session.getItem(BTW_STORAGE_KEY) ?? '';
    assert.ok(rawStored.length > 0);
    assert.equal(rawStored.includes('pendingQuote'), false);
    assert.equal(rawStored.includes('quoted snippet'), false);
    assert.equal(local.length, 0);

    clearSideQuestionQuote('conv-1');
    assert.equal(getBtwConversationState('conv-1').pendingQuote, null);
  });
});

test('SelectionQuoteToolbar SSR renders action buttons, hides side-ask in threads, and respects disabled/empty state', async () => {
  ensureTsxHooks();
  const [{ createElement }, { renderToStaticMarkup }, { SelectionQuoteToolbar }] = await Promise.all([
    import('react'),
    import('react-dom/server'),
    import('../src/features/chat/SelectionQuoteToolbar.tsx'),
  ]);

  const containerRef = { current: null };
  const previewAnchor = { text: 'Selected text', x: 240, y: 180, placement: 'below' as const };

  const rootHtml = renderToStaticMarkup(
    createElement(SelectionQuoteToolbar, {
      conversationId: 'conv-1',
      threadId: null,
      containerRef,
      previewAnchor,
    }),
  );
  assert.match(rootHtml, /data-testid="selection-quote-toolbar"/);
  assert.match(rootHtml, /role="toolbar"/);
  assert.match(rootHtml, /aria-label="文字选中快捷操作"/);
  assert.match(rootHtml, /data-testid="selection-add-to-chat-btn"/);
  assert.match(rootHtml, /添加到对话/);
  assert.match(rootHtml, /data-testid="selection-side-ask-btn"/);
  assert.match(rootHtml, /侧边追问/);

  const threadHtml = renderToStaticMarkup(
    createElement(SelectionQuoteToolbar, {
      conversationId: 'conv-1',
      threadId: 'thread-1',
      containerRef,
      previewAnchor,
    }),
  );
  assert.match(threadHtml, /data-testid="selection-add-to-chat-btn"/);
  assert.equal(threadHtml.includes('data-testid="selection-side-ask-btn"'), false);

  assert.equal(
    renderToStaticMarkup(
      createElement(SelectionQuoteToolbar, {
        conversationId: 'conv-1',
        threadId: null,
        containerRef,
        disabled: true,
        previewAnchor,
      }),
    ),
    '',
  );
  assert.equal(
    renderToStaticMarkup(
      createElement(SelectionQuoteToolbar, {
        conversationId: 'conv-1',
        threadId: null,
        containerRef,
        previewAnchor: null,
      }),
    ),
    '',
  );
});

test('RightSidebarBtwTab SSR renders staged quote banner and updated placeholder when pendingQuote is staged', async () => {
  ensureTsxHooks();
  const [{ createElement }, { renderToStaticMarkup }, { RightSidebarBtwTab }] = await Promise.all([
    import('react'),
    import('react-dom/server'),
    import('../src/features/workspace-hub/RightSidebarBtwTab.tsx'),
  ]);

  await withIsolatedStorages(() => {
    resetBtwStoreState(true);
    stageSideQuestionQuote('conv-btw', 'First selected line\nSecond selected line');

    const withQuoteHtml = renderToStaticMarkup(
      createElement(RightSidebarBtwTab, {
        active: true,
        conversationId: 'conv-btw',
        baseUrl: 'http://127.0.0.1:4310',
      }),
    );
    assert.match(withQuoteHtml, /data-testid="btw-staged-quote"/);
    assert.match(withQuoteHtml, /data-testid="btw-staged-quote-clear"/);
    assert.match(withQuoteHtml, /aria-label="移除选中引用"/);
    assert.match(withQuoteHtml, /First selected line/);
    assert.match(withQuoteHtml, /针对选中内容追问（不进入主对话历史）…/);

    clearSideQuestionQuote('conv-btw');
    const clearedHtml = renderToStaticMarkup(
      createElement(RightSidebarBtwTab, {
        active: true,
        conversationId: 'conv-btw',
        baseUrl: 'http://127.0.0.1:4310',
      }),
    );
    assert.equal(clearedHtml.includes('data-testid="btw-staged-quote"'), false);
    assert.match(clearedHtml, /顺便问一句（不进入主对话历史）…/);
  });
});

test('CSS var(--...) tokens in selectionQuote.css and rightSidebarBtw.css all exist in tokens.css', () => {
  const tokensCss = fs.readFileSync(path.join(WEB_UI_ROOT, 'src/styles/tokens.css'), 'utf8');
  const definedTokens = new Set<string>();
  for (const match of tokensCss.matchAll(/(--[a-zA-Z0-9-]+)\s*:/g)) {
    definedTokens.add(match[1]);
  }


  for (const rel of ['src/features/chat/selectionQuote.css', 'src/features/workspace-hub/rightSidebarBtw.css']) {
    const css = fs.readFileSync(path.join(WEB_UI_ROOT, rel), 'utf8');
    const usedVars = [...css.matchAll(/var\(\s*(--[a-zA-Z0-9-]+)\s*\)/g)].map((m) => m[1]);
    assert.ok(usedVars.length > 0, `${rel} should consume tokens.css variables`);
    for (const token of usedVars) {
      assert.ok(definedTokens.has(token), `${rel} uses undefined token ${token}`);
    }
  }
});

function isFunctionNode(node: ts.Node): boolean {
  return (
    ts.isFunctionDeclaration(node) ||
    ts.isFunctionExpression(node) ||
    ts.isArrowFunction(node) ||
    ts.isMethodDeclaration(node)
  );
}

function computeDirectCyclomaticComplexity(fnNode: ts.Node): number {
  let cc = 1;
  const walk = (node: ts.Node): void => {
    if (node !== fnNode && isFunctionNode(node)) return;
    if (
      ts.isIfStatement(node) ||
      ts.isConditionalExpression(node) ||
      ts.isForStatement(node) ||
      ts.isForInStatement(node) ||
      ts.isForOfStatement(node) ||
      ts.isWhileStatement(node) ||
      ts.isDoStatement(node) ||
      ts.isCaseClause(node) ||
      ts.isCatchClause(node)
    ) {
      cc += 1;
    } else if (
      ts.isBinaryExpression(node) &&
      (node.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken ||
        node.operatorToken.kind === ts.SyntaxKind.BarBarToken ||
        node.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken)
    ) {
      cc += 1;
    }
    ts.forEachChild(node, walk);
  };
  ts.forEachChild(fnNode, walk);
  return cc;
}

test('Owned T79 files satisfy <= 500L file limit, <= 50L function limit, CC <= 10, and D7 zero home paths', () => {
  const nonTestFiles = [
    'src/features/chat/selectionQuoteModel.ts',
    'src/features/chat/SelectionQuoteToolbar.tsx',
    'src/features/chat/selectionQuote.css',
    'src/features/chat/ScopeMessageStream.tsx',
    'src/features/workspace-hub/btwStore.ts',
    'src/features/workspace-hub/RightSidebarBtwTab.tsx',
    'src/features/workspace-hub/rightSidebarBtw.css',
  ];
  const allOwnedFiles = [...nonTestFiles, 'tests/t79-selection-quote-toolbar-ui.test.ts'];
  const machineHomePattern = new RegExp(`/${'Users'}/`);

  for (const rel of allOwnedFiles) {

    const content = fs.readFileSync(path.join(WEB_UI_ROOT, rel), 'utf8');
    assert.equal(machineHomePattern.test(content), false, `${rel} contains machine-specific home path`);
  }

  for (const rel of nonTestFiles) {
    const content = fs.readFileSync(path.join(WEB_UI_ROOT, rel), 'utf8');
    const lineCount = content.split('\n').length;
    assert.ok(lineCount <= 500, `${rel} has ${lineCount} lines (> 500)`);
    if (rel.endsWith('.css')) continue;

    const sf = ts.createSourceFile(rel, content, ts.ScriptTarget.Latest, true);
    const visit = (node: ts.Node): void => {
      if (isFunctionNode(node)) {
        const start = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
        const end = sf.getLineAndCharacterOfPosition(node.getEnd()).line + 1;
        const fnLines = end - start + 1;
        const cc = computeDirectCyclomaticComplexity(node);
        assert.ok(fnLines <= 50, `${rel} function at L${start} has ${fnLines} lines (> 50)`);
        assert.ok(cc <= 10, `${rel} function at L${start} has CC=${cc} (> 10)`);
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
});

test('SelectionQuoteToolbar wires mobile touch selectionchange/touchend/pointerup listeners and mobile dock CSS', () => {
  const src = fs.readFileSync(path.join(WEB_UI_ROOT, 'src/features/chat/SelectionQuoteToolbar.tsx'), 'utf8');
  assert.match(src, /addEventListener\('touchend'/);
  assert.match(src, /addEventListener\('pointerup'/);
  assert.match(src, /addEventListener\('selectionchange'/);
  assert.match(src, /getBoundingClientRect\(\)/);
  assert.match(src, /onTouchStart=/);
  assert.match(src, /mbot-selection-toolbar--mobile-dock/);
  const css = fs.readFileSync(path.join(WEB_UI_ROOT, 'src/features/chat/selectionQuote.css'), 'utf8');
  assert.match(css, /\.mbot-selection-toolbar--mobile-dock/);
  assert.doesNotMatch(css, /backdrop-filter/i);
});
