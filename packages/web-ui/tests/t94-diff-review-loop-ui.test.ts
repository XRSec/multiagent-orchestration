/**
 * Purpose: Verification suite for Track T94 frontend Diff Review Loop (store, model, client, TabBar, DiffTab, ComposerDiffCommentStrip, CSS tokens).
 * Context: Executes deterministically under Node >= 22.18 native type stripping with TSX registerHooks and mock fetch.
 * Exports/Usage: Executed via `node --test packages/web-ui/tests/t94-diff-review-loop-ui.test.ts`.
 * Prerequisites: node:test, node:assert/strict, node:fs, node:module, node:path, typescript, react, react-dom/server.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { fetchWorkspaceDiff, type WorkspaceDiffFile } from '../src/api/workspaceDiffClient.ts';
import {
  buildSplitDiffRows,
  collectSnippetForRange,
  computeDefaultCollapsedFiles,
  filterDiffFiles,
  formatLineRangeLabel,
  getLineAttachmentMatches,
} from '../src/features/workspace-hub/diffReviewModel.ts';
import {
  addDiffReviewComment,
  clearDiffReviewComments,
  formatDiffReviewCommentsForPrompt,
  getDiffReviewComments,
  removeDiffReviewComment,
  resetDiffReviewStore,
  updateDiffReviewComment,
} from '../src/features/workspace-hub/diffReviewStore.ts';
import {
  getWorkspaceHubState,
  openRightSidebarTab,
  resetWorkspaceHubState,
} from '../src/features/workspace-hub/workspaceHubStore.ts';

const SRC_ROOT = path.resolve(import.meta.dirname, '..', 'src');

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

function readSrc(relPath: string): string {
  return fs.readFileSync(path.join(SRC_ROOT, relPath), 'utf8');
}

afterEach(() => {
  resetDiffReviewStore();
  resetWorkspaceHubState();
});

describe('T94 Diff Review Loop UI', () => {
  it('diffReviewStore manages per-conversation comment CRUD and prompt Markdown formatting', () => {
    const first = addDiffReviewComment({
      conversationId: 'conv-a',
      filePath: 'src/app.ts',
      startLine: 18,
      endLine: 12,
      side: 'modified',
      codeSnippet: 'const a = 1;\nconst b = 2;',
      comment: 'Use const assertion here',
    });
    assert.ok(first);
    assert.equal(first.startLine, 12);
    assert.equal(first.endLine, 18);

    const second = addDiffReviewComment({
      conversationId: 'conv-b',
      filePath: 'src/other.ts',
      startLine: 5,
      endLine: 5,
      side: 'original',
      codeSnippet: 'oldFn()',
      comment: 'Keep fallback',
    });
    assert.ok(second);
    assert.equal(getDiffReviewComments('conv-a').length, 1);
    assert.equal(getDiffReviewComments('conv-b').length, 1);

    assert.equal(updateDiffReviewComment('conv-a', first.id, 'Updated review note'), true);
    assert.equal(getDiffReviewComments('conv-a')[0]?.comment, 'Updated review note');

    const prompt = formatDiffReviewCommentsForPrompt(getDiffReviewComments('conv-a'));
    assert.match(prompt, /<diff_review_comments>/);
    assert.match(prompt, /`src\/app\.ts:L12-L18`/);
    assert.match(prompt, /Updated review note/);
    assert.match(prompt, /<\/diff_review_comments>/);

    assert.equal(removeDiffReviewComment('conv-a', first.id), true);
    assert.equal(getDiffReviewComments('conv-a').length, 0);
    assert.equal(formatDiffReviewCommentsForPrompt([]), '');

    clearDiffReviewComments('conv-b');
    assert.equal(getDiffReviewComments('conv-b').length, 0);
  });

  it('diffReviewModel builds split pairs, filters files, auto-collapses large sets, and extracts range snippets', () => {
    const split = buildSplitDiffRows([
      { kind: 'context', oldLine: 1, newLine: 1, text: 'line1' },
      { kind: 'del', oldLine: 2, newLine: null, text: 'oldA' },
      { kind: 'del', oldLine: 3, newLine: null, text: 'oldB' },
      { kind: 'add', oldLine: null, newLine: 2, text: 'newA' },
      { kind: 'context', oldLine: 4, newLine: 3, text: 'line4' },
    ]);
    assert.equal(split.length, 4);
    assert.equal(split[0]?.left?.text, 'line1');
    assert.equal(split[0]?.right?.text, 'line1');
    assert.equal(split[1]?.left?.text, 'oldA');
    assert.equal(split[1]?.right?.text, 'newA');
    assert.equal(split[2]?.left?.text, 'oldB');
    assert.equal(split[2]?.right, null);
    assert.equal(split[3]?.left?.text, 'line4');

    const files: WorkspaceDiffFile[] = [
      { path: 'src/a.ts', status: 'modified', additions: 1, deletions: 1, binary: false, truncated: false, hunks: [] },
      { path: 'src/big.ts', status: 'modified', additions: 500, deletions: 0, binary: false, truncated: true, hunks: [] },
    ];
    assert.equal(filterDiffFiles(files, 'big').length, 1);
    assert.equal(computeDefaultCollapsedFiles(files).has('src/big.ts'), true);
    assert.equal(computeDefaultCollapsedFiles(files).has('src/a.ts'), false);

    const manyFiles = Array.from({ length: 16 }, (_, idx) => ({
      path: `f${idx}.ts`, status: 'modified' as const, additions: 1, deletions: 0, binary: false, truncated: false, hunks: [],
    }));
    assert.equal(computeDefaultCollapsedFiles(manyFiles).size, 16);
    assert.equal(formatLineRangeLabel(10, 10), 'L10');
    assert.equal(formatLineRangeLabel(18, 12), 'L12-L18');

    const snippet = collectSnippetForRange(
      [
        { kind: 'context', oldLine: 10, newLine: 10, text: 'ctx' },
        { kind: 'add', oldLine: null, newLine: 11, text: 'added' },
        { kind: 'del', oldLine: 11, newLine: null, text: 'deleted' },
      ],
      'modified',
      10,
      11,
    );
    assert.equal(snippet, 'ctx\nadded');

    const leftMatch = getLineAttachmentMatches(
      { kind: 'del', oldLine: 2, newLine: null, text: 'oldA' },
      '@@ -1,4 +1,3 @@',
      'src/a.ts',
      { filePath: 'src/a.ts', hunkHeader: '@@ -1,4 +1,3 @@', side: 'original', startLine: 2, endLine: 2, codeSnippet: 'oldA' },
      [],
    );
    assert.equal(leftMatch.showDraft, true);
  });

  it('fetchWorkspaceDiff serializes query params cleanly', async () => {
    const captured: string[] = [];
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request) => {
      captured.push(String(input));
      return new Response(
        JSON.stringify({
          ok: true,
          data: {
            isGitRepo: true, repoRoot: '/repo', branch: 'main', baseRef: 'HEAD', repos: [],
            scope: 'turn', stats: { filesChanged: 0, additions: 0, deletions: 0 }, files: [],
          },
        }),
        { status: 200 },
      );
    }) as typeof globalThis.fetch;
    try {
      await fetchWorkspaceDiff('http://127.0.0.1:4312', {
        cwd: '/repo',
        conversationId: 'conv-94',
        repoRoot: '/repo',
        scope: 'turn',
        turnMessageId: 'msg-1',
        ignoreWhitespace: true,
      });
    } finally {
      globalThis.fetch = origFetch;
    }
    const url = new URL(captured[0]);
    assert.equal(url.pathname, '/api/files/diff');
    assert.equal(url.searchParams.get('scope'), 'turn');
    assert.equal(url.searchParams.get('turnMessageId'), 'msg-1');
    assert.equal(url.searchParams.get('ignoreWhitespace'), '1');
    assert.equal(url.searchParams.get('conversationId'), 'conv-94');
  });

  it('RightSidebarTabBar registers diff tab and ComposerDiffCommentStrip renders chips with jump/clear controls', async () => {
    ensureTsxHooks();
    const [{ createElement }, { renderToStaticMarkup }, { RightSidebarTabBar }, { ComposerDiffCommentStrip }] = await Promise.all([
      import('react'),
      import('react-dom/server'),
      import('../src/features/workspace-hub/RightSidebarTabBar.tsx'),
      import('../src/features/composer/ComposerDiffCommentStrip.tsx'),
    ]);

    const tabHtml = renderToStaticMarkup(
      createElement(RightSidebarTabBar, {
        openTabs: ['files', 'diff'],
        activeTab: 'diff',
        maximized: false,
        runningTaskCount: 0,
        blackboardActiveCount: 0,
        onSelectTab: () => undefined,
        onCloseTab: () => undefined,
        onAddTab: () => undefined,
        onToggleMaximize: () => undefined,
        onClosePanel: () => undefined,
      }),
    );
    assert.ok(tabHtml.includes('data-testid="right-sidebar-tab-diff"'));
    assert.ok(tabHtml.includes('aria-label="代码变更 (Diff)"'));
    assert.ok(tabHtml.includes('>变更<'));

    openRightSidebarTab('diff');
    assert.equal(getWorkspaceHubState().activeTab, 'diff');

    const emptyStrip = renderToStaticMarkup(createElement(ComposerDiffCommentStrip, { conversationId: 'conv-strip' }));
    assert.equal(emptyStrip, '');

    addDiffReviewComment({
      conversationId: 'conv-strip',
      filePath: 'packages/web-ui/src/App.tsx',
      startLine: 12,
      endLine: 18,
      side: 'modified',
      codeSnippet: 'return <App />;',
      comment: 'Extract helper component',
    });
    const stripHtml = renderToStaticMarkup(createElement(ComposerDiffCommentStrip, { conversationId: 'conv-strip' }));
    assert.ok(stripHtml.includes('data-testid="composer-diff-comment-strip"'));
    assert.ok(stripHtml.includes('data-testid="composer-diff-comment-chip"'));
    assert.ok(stripHtml.includes('App.tsx:L12-L18'));
    assert.ok(stripHtml.includes('Extract helper component'));
    assert.ok(stripHtml.includes('data-testid="composer-diff-comment-clear"'));
  });

  it('diffReview.css obeys T90-Perf rules (0 backdrop-filter, 100% tokens.css vars) and all owned files obey <= 500L & D7', () => {
    const tokensCss = readSrc('styles/tokens.css');
    const definedVars = new Set(Array.from(tokensCss.matchAll(/(--[a-z0-9-]+)\s*:/gi), (m) => m[1]));
    const diffCss = readSrc('features/workspace-hub/diffReview.css');

    assert.equal(/backdrop-filter\s*:/i.test(diffCss), false, 'diffReview.css must not use backdrop-filter');
    assert.equal(/-webkit-overflow-scrolling/i.test(diffCss), false, 'diffReview.css must not use -webkit-overflow-scrolling');

    const usedVars = Array.from(diffCss.matchAll(/var\((--[a-z0-9-]+)/gi), (m) => m[1]);
    assert.ok(usedVars.length > 0, 'Expected CSS custom property usage in diffReview.css');
    for (const cssVar of usedVars) {
      assert.ok(definedVars.has(cssVar), `Undefined CSS token ${cssVar} in diffReview.css`);
    }

    const ownedFiles = [
      'api/workspaceDiffClient.ts',
      'features/workspace-hub/workspaceHubStore.ts',
      'features/workspace-hub/RightSidebarTabBar.tsx',
      'features/workspace-hub/WorkspaceHubPane.tsx',
      'features/workspace-hub/RightSidebarDiffTab.tsx',
      'features/workspace-hub/diffReviewStore.ts',
      'features/workspace-hub/diffReviewModel.ts',
      'features/workspace-hub/diffReview.css',
      'features/composer/ComposerDiffCommentStrip.tsx',
    ];
    for (const rel of ownedFiles) {
      const content = readSrc(rel);
      const lineCount = content.split('\n').length;
      assert.ok(lineCount <= 500, `${rel} exceeds 500 lines (${lineCount})`);
      assert.equal(/\/Users\//.test(content), false, `${rel} contains forbidden /Users/ path`);
    }
  });
});
