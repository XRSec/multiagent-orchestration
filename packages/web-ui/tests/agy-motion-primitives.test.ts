/**
 * Purpose: Unit, SSR, CSS token, and AST budget regression tests for Package B AGY motion primitives.
 * Context: Verifies diffAnimatedTextSegments, AgyShimmerText, AgyWordDiffText, agyMotion.css rules, and MBot engineering gates.
 * Exports/Usage: Executed via `node --test packages/web-ui/tests/agy-motion-primitives.test.ts`.
 * Prerequisites: Node >= 22.18.0, React 19, react-dom/server, typescript.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ts from 'typescript';

const TESTS_DIR = path.dirname(fileURLToPath(import.meta.url));
const WEB_UI_ROOT = path.resolve(TESTS_DIR, '..');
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

const FUNCTION_NODE_KINDS = new Set<ts.SyntaxKind>([
  ts.SyntaxKind.FunctionDeclaration,
  ts.SyntaxKind.FunctionExpression,
  ts.SyntaxKind.ArrowFunction,
  ts.SyntaxKind.MethodDeclaration,
]);

const BRANCH_NODE_KINDS = new Set<ts.SyntaxKind>([
  ts.SyntaxKind.IfStatement,
  ts.SyntaxKind.ConditionalExpression,
  ts.SyntaxKind.WhileStatement,
  ts.SyntaxKind.DoStatement,
  ts.SyntaxKind.ForStatement,
  ts.SyntaxKind.ForInStatement,
  ts.SyntaxKind.ForOfStatement,
  ts.SyntaxKind.CatchClause,
  ts.SyntaxKind.CaseClause,
]);

const LOGICAL_OP_KINDS = new Set<ts.SyntaxKind>([
  ts.SyntaxKind.AmpersandAmpersandToken,
  ts.SyntaxKind.BarBarToken,
  ts.SyntaxKind.QuestionQuestionToken,
]);

function calcCyclomaticComplexity(node: ts.Node): number {
  let cc = 1;
  const walk = (n: ts.Node): void => {
    if (n !== node && FUNCTION_NODE_KINDS.has(n.kind)) return;
    if (BRANCH_NODE_KINDS.has(n.kind)) cc += 1;
    else if (ts.isBinaryExpression(n) && LOGICAL_OP_KINDS.has(n.operatorToken.kind)) cc += 1;
    ts.forEachChild(n, walk);
  };
  ts.forEachChild(node, walk);
  return cc;
}

describe('diffAnimatedTextSegments deterministic behavior', () => {
  it('handles identical, empty, and single-digit increment/decrement odometer slots', async () => {
    ensureTsxHooks();
    const { diffAnimatedTextSegments } = await import('../src/features/chat/AgyTextMotion.tsx');

    assert.deepEqual(diffAnimatedTextSegments('Working', 'Working'), ['Working']);
    assert.deepEqual(diffAnimatedTextSegments('', ''), []);

    assert.deepEqual(diffAnimatedTextSegments('Reading 3 files', 'Reading 4 files'), [
      'Reading ',
      { from: '3', to: '4', motion: 'down', delayMs: 0 },
      ' files',
    ]);

    assert.deepEqual(diffAnimatedTextSegments('Reading 4 files', 'Reading 3 files'), [
      'Reading ',
      { from: '4', to: '3', motion: 'up', delayMs: 0 },
      ' files',
    ]);
  });

  it('computes right-to-left staggered delays and digit width changes on rollovers', async () => {
    ensureTsxHooks();
    const { diffAnimatedTextSegments } = await import('../src/features/chat/AgyTextMotion.tsx');

    assert.deepEqual(diffAnimatedTextSegments('Step 19', 'Step 20'), [
      'Step ',
      { from: '1', to: '2', motion: 'down', delayMs: 35 },
      { from: '9', to: '0', motion: 'down', delayMs: 0 },
    ]);

    assert.deepEqual(diffAnimatedTextSegments('Step 20', 'Step 19'), [
      'Step ',
      { from: '2', to: '1', motion: 'up', delayMs: 35 },
      { from: '0', to: '9', motion: 'up', delayMs: 0 },
    ]);

    assert.deepEqual(diffAnimatedTextSegments('9 items', '10 items'), [
      { from: '', to: '1', motion: 'down', delayMs: 35 },
      { from: '9', to: '0', motion: 'down', delayMs: 0 },
      ' items',
    ]);

    assert.deepEqual(diffAnimatedTextSegments('10 items', '9 items'), [
      { from: '1', to: '', motion: 'up', delayMs: 35 },
      { from: '0', to: '9', motion: 'up', delayMs: 0 },
      ' items',
    ]);

    assert.deepEqual(diffAnimatedTextSegments('Step 1/2', 'Step 1/3'), [
      'Step 1/',
      { from: '2', to: '3', motion: 'down', delayMs: 0 },
    ]);
  });

  it('coalesces adjacent blur replacements and preserves reconstruction invariant', async () => {
    ensureTsxHooks();
    const { diffAnimatedTextSegments } = await import('../src/features/chat/AgyTextMotion.tsx');

    assert.deepEqual(diffAnimatedTextSegments('Reading foo.ts', 'Editing bar.ts'), [
      { from: 'Reading foo.ts', to: 'Editing bar.ts', motion: 'blur', delayMs: 0 },
    ]);

    assert.deepEqual(diffAnimatedTextSegments('Reading 1 file', 'Editing 2 files'), [
      { from: 'Reading', to: 'Editing', motion: 'blur', delayMs: 0 },
      ' ',
      { from: '1', to: '2', motion: 'down', delayMs: 0 },
      ' ',
      { from: 'file', to: 'files', motion: 'blur', delayMs: 0 },
    ]);

    assert.deepEqual(diffAnimatedTextSegments('Working', 'Running 3 commands now'), [
      { from: 'Working', to: 'Running 3 commands now', motion: 'blur', delayMs: 0 },
    ]);

    const pairs: ReadonlyArray<readonly [string, string]> = [
      ['Thinking... 9s', 'Thinking... 10s'],
      ['Read 12 files', 'Read 13 files'],
      ['Step 2/10 done', 'Step 3/10 done'],
      ['Analyzing layout', 'Verifying build output'],
      ['', 'Started'],
    ];
    for (const [prev, next] of pairs) {
      const segs = diffAnimatedTextSegments(prev, next);
      const rebuiltPrev = segs.map((s) => (typeof s === 'string' ? s : s.from)).join('');
      const rebuiltNext = segs.map((s) => (typeof s === 'string' ? s : s.to)).join('');
      assert.equal(rebuiltPrev, prev);
      assert.equal(rebuiltNext, next);
    }
  });
});

describe('AgyShimmerText & AgyWordDiffText SSR rendering', () => {
  it('renders AGY dual-layer GPU shimmer markup when active=true and plain span when active=false', async () => {
    ensureTsxHooks();
    const { AgyShimmerText } = await import('../src/features/chat/AgyTextMotion.tsx');

    const activeHtml = renderToStaticMarkup(
      createElement(AgyShimmerText, { className: 'custom-shimmer', title: 'Live status', children: 'Working...' }),
    );
    assert.match(activeHtml, /class="agy-shimmer-text custom-shimmer"/);
    assert.match(activeHtml, /title="Live status"/);
    assert.match(activeHtml, /class="agy-shimmer-text__mask"/);
    assert.match(activeHtml, /class="agy-shimmer-text__track"/);
    assert.match(activeHtml, /class="agy-shimmer-text__content">Working\.\.\.</);

    const inactiveHtml = renderToStaticMarkup(
      createElement(AgyShimmerText, { active: false, className: 'plain-label', title: 'Idle', children: 'Done' }),
    );
    assert.equal(inactiveHtml.includes('agy-shimmer-text'), false);
    assert.equal(inactiveHtml, '<span class="plain-label" title="Idle">Done</span>');
  });

  it('renders AgyWordDiffText SSR cleanly with tabular-nums, nested shimmer composition, and zero browser globals', async () => {
    ensureTsxHooks();
    const { AgyShimmerText, AgyWordDiffText } = await import('../src/features/chat/AgyTextMotion.tsx');

    assert.equal(typeof (globalThis as { window?: unknown }).window, 'undefined');
    assert.equal(typeof (globalThis as { document?: unknown }).document, 'undefined');

    const html = renderToStaticMarkup(
      createElement(AgyWordDiffText, { text: 'Reading 19 files', className: 'live-label', animate: true, durationMs: 280 }),
    );
    assert.equal(html, '<span class="agy-word-diff live-label">Reading 19 files</span>');

    const composedHtml = renderToStaticMarkup(
      createElement(AgyShimmerText, {
        active: true,
        children: createElement(AgyWordDiffText, { text: 'Reading 3 files', animate: true }),
      }),
    );
    assert.match(composedHtml, /class="agy-shimmer-text__content"><span class="agy-word-diff">Reading 3 files<\/span><\/span>/);
  });
});

describe('agyMotion.css parity, tokens, and AST gates', () => {
  it('verifies AGY GPU shimmer keyframes, paused hidden-window, reduced-motion, tabular-nums, and valid tokens', () => {
    const css = fs.readFileSync(path.join(WEB_UI_SRC, 'features/chat/agyMotion.css'), 'utf8');
    const tokensCss = fs.readFileSync(path.join(WEB_UI_SRC, 'styles/tokens.css'), 'utf8');

    assert.doesNotMatch(css, /backdrop-filter/i);
    assert.doesNotMatch(css, /-webkit-overflow-scrolling/i);
    assert.match(css, /@keyframes\s+agy-shimmer-mask[\s\S]*?translateX\(-50%\)[\s\S]*?68\.1818%/);
    assert.match(css, /@keyframes\s+agy-shimmer-track[\s\S]*?translateX\(50%\)[\s\S]*?68\.1818%/);
    assert.match(css, /\.agy-shimmer-text\s*\{[\s\S]*?display:\s*inline-block;[\s\S]*?max-width:\s*100%;[\s\S]*?overflow:\s*clip;/);
    assert.match(css, /\.agy-shimmer-text__mask\s*\{[\s\S]*?width:\s*400%;[\s\S]*?1\.925s\s+steps\(30\)\s+infinite/);
    assert.match(css, /\.agy-shimmer-text__track\s*\{[\s\S]*?width:\s*100%;[\s\S]*?1\.925s\s+steps\(30\)\s+infinite/);
    assert.match(css, /\.agy-shimmer-text__content\s*\{[\s\S]*?max-width:\s*25%;[\s\S]*?text-overflow:\s*ellipsis;/);
    assert.match(css, /:root\[data-window-hidden='true'\]\s*\.agy-shimmer-text__mask[\s\S]*?animation-play-state:\s*paused/);
    assert.match(css, /@media\s*\(prefers-reduced-motion:\s*reduce\)[\s\S]*?\.agy-shimmer-text__mask[\s\S]*?animation:\s*none/);
    assert.match(css, /\.agy-word-diff\s*\{[\s\S]*?font-variant-numeric:\s*tabular-nums;/);
    assert.match(css, /\.agy-word-diff__out::after\s*\{[\s\S]*?content:\s*attr\(data-slot-out\);/);

    const definedVars = new Set([...tokensCss.matchAll(/(--[a-z0-9-]+)\s*:/gi)].map((m) => m[1]));
    for (const match of css.matchAll(/var\((--[a-z0-9-]+)(?:\s*,[^)]+)?\)/gi)) {
      assert.ok(definedVars.has(match[1]), `Undefined CSS token ${match[1]} in agyMotion.css`);
    }
  });

  it('enforces <= 500L, <= 50L/fn, CC <= 10, erasableSyntaxOnly, and D7 clean paths across Package B files', () => {
    const ownedFiles = [
      { abs: path.join(WEB_UI_SRC, 'features/chat/agyMotion.css'), rel: 'features/chat/agyMotion.css', cap: 500, isTest: false },
      { abs: path.join(WEB_UI_SRC, 'features/chat/AgyTextMotion.tsx'), rel: 'features/chat/AgyTextMotion.tsx', cap: 500, isTest: false },
      { abs: path.join(WEB_UI_ROOT, 'tests/agy-motion-primitives.test.ts'), rel: 'tests/agy-motion-primitives.test.ts', cap: 500, isTest: true },
    ];
    for (const file of ownedFiles) {
      const text = fs.readFileSync(file.abs, 'utf8');
      const lines = text.split(/\r?\n/).length - (text.endsWith('\n') ? 1 : 0);
      assert.ok(lines <= file.cap, `${file.rel} (${lines}L) exceeds ${file.cap}L`);
      assert.equal(/\/Users\//.test(text), false, `D7 path leak in ${file.rel}`);
      if (file.rel.endsWith('.css')) continue;

      const kind = file.rel.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
      const sf = ts.createSourceFile(file.rel, text, ts.ScriptTarget.Latest, true, kind);
      const visit = (n: ts.Node): void => {
        assert.equal(ts.isEnumDeclaration(n), false, `Disallowed enum in ${file.rel}`);
        assert.equal(ts.isParameterPropertyDeclaration(n, n.parent), false, `Disallowed parameter property in ${file.rel}`);
        if (!file.isTest && FUNCTION_NODE_KINDS.has(n.kind)) {
          const start = sf.getLineAndCharacterOfPosition(n.getStart(sf)).line;
          const end = sf.getLineAndCharacterOfPosition(n.getEnd()).line;
          assert.ok(end - start + 1 <= 50, `Function > 50L in ${file.rel}:${start + 1} (${end - start + 1}L)`);
          const cc = calcCyclomaticComplexity(n);
          assert.ok(cc <= 10, `CC ${cc} > 10 in ${file.rel}:${start + 1}`);
        }
        ts.forEachChild(n, visit);
      };
      ts.forEachChild(sf, visit);
    }
  });
});
