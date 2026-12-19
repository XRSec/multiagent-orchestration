/**
 * Purpose: Regression & SSR tests for narrow-screen chat, header, composer, long code preview, and passive model select layout.
 * Context: Verifies frozen contracts for mobileShell/chatMobile/chatCards/trajectory/composerMobile/modelSelectorTrigger/smartRoutes CSS, MarkdownContent, SmartRoutesPassiveControls, and i18n parity.
 * Exports/Usage: Executed via `node --test --test-timeout=60000 packages/web-ui/tests/mobile-chat-and-passive-model-layout.test.ts`.
 * Prerequisites: Node >= 22.18, react, react-dom/server, typescript, node:test, node:assert/strict.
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
import { i18n } from '../src/i18n/index.ts';
import type { CatalogModelEntry } from '../src/types/index.ts';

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

function readSrc(rel: string): string {
  return fs.readFileSync(path.join(WEB_UI_SRC, rel), 'utf8');
}

function countLines(text: string): number {
  if (!text.length) return 0;
  const parts = text.split('\n');
  return text.endsWith('\n') ? parts.length - 1 : parts.length;
}

function calcCyclomaticComplexity(node: ts.Node): number {
  let cc = 1;
  const walk = (n: ts.Node): void => {
    if (n !== node && (ts.isFunctionDeclaration(n) || ts.isFunctionExpression(n) || ts.isArrowFunction(n) || ts.isMethodDeclaration(n))) return;
    if (
      ts.isIfStatement(n) || ts.isConditionalExpression(n) || ts.isWhileStatement(n) ||
      ts.isDoStatement(n) || ts.isForStatement(n) || ts.isForInStatement(n) ||
      ts.isForOfStatement(n) || ts.isCatchClause(n) || ts.isCaseClause(n)
    ) {
      cc += 1;
    } else if (
      ts.isBinaryExpression(n) && (
        n.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken ||
        n.operatorToken.kind === ts.SyntaxKind.BarBarToken ||
        n.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken
      )
    ) {
      cc += 1;
    }
    ts.forEachChild(n, walk);
  };
  ts.forEachChild(node, walk);
  return cc;
}

describe('Narrow-screen CSS layout contracts', () => {
  it('keeps conversation and topic drawer headers unclipped with safe-area padding and desktop drag preserved', () => {
    const mobileShell = readSrc('styles/mobileShell.css');
    const chatMobile = readSrc('features/chat/chatMobile.css');
    const convHeader = readSrc('features/chat/conversationHeader.css');

    assert.match(convHeader, /\.mbot-header-drag-spacer\s*\{[\s\S]*?-webkit-app-region:\s*drag/);
    assert.match(mobileShell, /:root\s+\.mbot-header-drag-spacer\s*\{[\s\S]*?flex:\s*1\s+1\s+0;[\s\S]*?min-width:\s*0;/);
    assert.match(mobileShell, /@media\s*\(max-width:\s*640px\)[\s\S]*?:root\s+\.mbot-conv-header__left\s*\{[\s\S]*?flex:\s*1\s+1\s+auto;[\s\S]*?min-width:\s*0;/);
    assert.match(mobileShell, /:root\s+\.mbot-crumb-conv-wrap\s*\{[\s\S]*?min-width:\s*0;[\s\S]*?max-width:\s*100%;/);
    assert.match(mobileShell, /@media\s*\(max-width:\s*430px\)[\s\S]*?padding-right:\s*max\(6px,\s*env\(safe-area-inset-right,\s*0px\)\)/);
    assert.doesNotMatch(mobileShell, /\.mbot-conv-header\s*\{[^}]*padding-left:/);

    assert.match(chatMobile, /:root\s+\.mbot-thread-drawer\s*\{[\s\S]*?width:\s*100%\s*!important;[\s\S]*?inset:\s*0;/);
    assert.match(chatMobile, /:root\s+\.mbot-thread-drawer__header[\s\S]*?env\(safe-area-inset-top,\s*0px\)/);
    assert.match(chatMobile, /:root\s+\.mbot-thread-drawer__title-group\s*\{[\s\S]*?min-width:\s*0;[\s\S]*?overflow:\s*hidden;/);
    assert.match(chatMobile, /:root\s+\.mbot-thread-drawer__title\s*\{[\s\S]*?text-overflow:\s*ellipsis;[\s\S]*?white-space:\s*nowrap;/);
    assert.match(chatMobile, /:root\s+\.mbot-thread-drawer__header\s*>\s*button\s*\{[\s\S]*?flex:\s*0\s+0\s+auto;[\s\S]*?min-width:\s*36px;/);
    assert.match(chatMobile, /:root\s+\.mbot-thread-drawer__composer[\s\S]*?env\(safe-area-inset-bottom,\s*0px\)/);
  });

  it('contains wide tables inside wrappers, wraps mobile cells, and preserves composer 16px cascade and safe area', () => {
    const chatMobile = readSrc('features/chat/chatMobile.css');
    const chatCards = readSrc('features/chat/chatCards.css');
    const trajectory = readSrc('features/chat/trajectory.css');
    const composerMobile = readSrc('features/composer/composerMobile.css');
    const mobileShell = readSrc('styles/mobileShell.css');
    const triggerCss = readSrc('features/model-selector/modelSelectorTrigger.css');

    assert.match(trajectory, /\.mbot-md\s*\{[\s\S]*?min-width:\s*0;/);
    assert.match(trajectory, /\.mbot-md__table-wrap\s*\{[\s\S]*?max-width:\s*100%;\s*min-width:\s*0;/);
    assert.match(chatCards, /\.mbot-msg-bubble--partner\s+\.mbot-md__table-wrap\s*\{[\s\S]*?max-width:\s*100%;[\s\S]*?min-width:\s*0;/);
    assert.match(chatMobile, /:root\s+\.mbot-md__table-wrap\s*\{[\s\S]*?overflow-x:\s*auto;[\s\S]*?overscroll-behavior-x:\s*contain;/);
    assert.match(chatMobile, /:root\s+\.mbot-md__table\s+td\s*\{[\s\S]*?white-space:\s*normal;[\s\S]*?overflow-wrap:\s*anywhere;/);
    assert.match(chatMobile, /:root\s+\.mbot-md__table\s+td\s+\.mbot-md__inline-code\s*\{[\s\S]*?white-space:\s*normal;/);

    assert.match(mobileShell, /:root\s+\.mbot-shell__composer\s*\{[\s\S]*?env\(safe-area-inset-bottom,\s*0px\)/);
    assert.match(composerMobile, /:root\s+\.mbot-composer-textarea\s*\{[\s\S]*?font-size:\s*16px;/);
    assert.match(composerMobile, /:root\s+\.mbot-composer-footer\s*\{[\s\S]*?flex-wrap:\s*wrap;/);
    assert.match(composerMobile, /:root\s+\.mbot-composer-meta\s*\{[\s\S]*?flex:\s*0\s+1\s+auto;[\s\S]*?min-width:\s*0;/);
    assert.match(composerMobile, /:root\s+\.mbot-composer-actions\s*\{[\s\S]*?min-width:\s*0;[\s\S]*?margin-left:\s*auto;/);

    assert.match(triggerCss, /\.mbot-msel-trigger__name\s*\{[\s\S]*?flex:\s*0\s+1\s+auto;[\s\S]*?min-width:\s*0;[\s\S]*?white-space:\s*nowrap;/);
    assert.match(triggerCss, /\.mbot-msel-trigger__effort\s*\{[\s\S]*?flex-shrink:\s*0;/);
    assert.match(triggerCss, /@media\s*\(max-width:\s*360px\)/);
  });

  it('constrains passive AGY/Claude selects so long labels and chevron fit without overflow', () => {
    const smartRoutesCss = readSrc('features/settings/smartRoutes.css');
    assert.match(smartRoutesCss, /\.mbot-sr-passive-controls\s*\{[^}]*min-width:\s*0;\s*max-width:\s*100%;/);
    assert.match(smartRoutesCss, /\.mbot-sr-passive-pill\s*\{[\s\S]*?min-width:\s*0;\s*max-width:\s*100%;/);
    assert.match(smartRoutesCss, /\.mbot-sr-passive-pill__label\s*\{[^}]*flex-shrink:\s*0;/);
    assert.match(smartRoutesCss, /\.mbot-sr-passive-select\s*\{[\s\S]*?min-width:\s*0;[\s\S]*?text-overflow:\s*ellipsis;[\s\S]*?white-space:\s*nowrap;/);
    assert.match(smartRoutesCss, /@media\s*\(max-width:\s*640px\)[\s\S]*?\.mbot-sr-passive-select\s*\{\s*flex:\s*1\s+1\s+0;\s*width:\s*0;\s*min-width:\s*0;\s*max-width:\s*100%;/);
  });
});

describe('MarkdownContent long code collapse & SmartRoutesPassiveControls SSR', () => {
  it('caps long fenced code blocks with accessible toggle while keeping full code DOM and short blocks unchanged', async () => {
    ensureTsxHooks();
    const { MarkdownContent } = await import('../src/features/chat/MarkdownContent.tsx');

    const shortCode = ['const a = 1;', 'const b = 2;', 'console.log(a + b);'].join('\n');
    const shortHtml = renderToStaticMarkup(createElement(MarkdownContent, { content: `\`\`\`ts\n${shortCode}\n\`\`\`` }));
    assert.equal(shortHtml.includes('data-testid="md-code-expand-toggle"'), false);
    assert.equal(shortHtml.includes('data-code-collapsed="true"'), false);

    const longLines = Array.from({ length: 24 }, (_, idx) => `const line_${idx + 1} = ${idx + 1};`);
    const longHtml = renderToStaticMarkup(createElement(MarkdownContent, { content: `\`\`\`ts\n${longLines.join('\n')}\n\`\`\`` }));
    assert.match(longHtml, /data-code-collapsed="true"/);
    assert.match(longHtml, /data-testid="md-code-expand-toggle"/);
    assert.match(longHtml, /aria-expanded="false"/);
    const controlsMatch = longHtml.match(/aria-controls="([^"]+)"/);
    assert.ok(controlsMatch, 'toggle button must wire aria-controls');
    assert.ok(longHtml.includes(`id="${controlsMatch[1]}"`), 'collapsed body must carry matching id');
    // Collapse is visual only, never redaction: first and last lines stay in DOM
    assert.ok(longHtml.includes('line_1'));
    assert.ok(longHtml.includes('line_24'));
    assert.ok(longHtml.includes('mbot-md__copy-btn'));
  });

  it('renders full title tooltips on passive AGY and Claude selects with long catalog labels', async () => {
    ensureTsxHooks();
    const { DefaultPassiveModelsRow, PartnerPassiveModelsBar } = await import('../src/features/settings/SmartRoutesPassiveControls.tsx');
    const longModelId = 'claude-sonnet-4-5-20250929-extended';
    const longModelName = 'Claude Sonnet 4.5 Extended Preview';
    const longProviderName = 'Anthropic Enterprise Long Provider Name';
    const catalog: CatalogModelEntry[] = [
      {
        id: longModelId,
        name: longModelName,
        engine: 'claude-code',
        providerName: longProviderName,
        enabled: true,
        available: true,
        effortLevels: ['low', 'medium', 'high'],
        isOrchestrator: false,
        supportsUltracode: false,
      },
    ];
    const expectedTitle = `${longModelName} (${longModelId}) · ${longProviderName}`;

    const defaultHtml = renderToStaticMarkup(
      createElement(DefaultPassiveModelsRow, {
        passiveModels: { agy: 'flash', 'claude-code': longModelId },
        catalog,
        saving: false,
        showClaude: true,
        onChangeAgy: () => undefined,
        onChangeClaude: () => undefined,
      }),
    );
    assert.ok(defaultHtml.includes(`title="${expectedTitle}"`));
    assert.ok(defaultHtml.includes('title="flash"'));

    const partnerHtml = renderToStaticMarkup(
      createElement(PartnerPassiveModelsBar, {
        partnerName: 'Alpha',
        passiveModels: { agy: null, 'claude-code': longModelId },
        globalDefaultPassive: { agy: 'pro', 'claude-code': 'haiku' },
        catalog,
        disabled: false,
        showClaude: true,
        onChangeAgy: () => undefined,
        onChangeClaude: () => undefined,
      }),
    );
    assert.ok(partnerHtml.includes(`title="${expectedTitle}"`));
  });
});

describe('i18n parity, tokens, and AST/line budgets', () => {
  it('defines bilingual expandCodeLines and collapseCode keys in en-US and zh-CN chat.json', () => {
    const enChat = JSON.parse(readSrc('i18n/locales/en-US/chat.json')) as { markdown: Record<string, string> };
    const zhChat = JSON.parse(readSrc('i18n/locales/zh-CN/chat.json')) as { markdown: Record<string, string> };
    assert.equal(typeof enChat.markdown.expandCodeLines, 'string');
    assert.equal(typeof zhChat.markdown.expandCodeLines, 'string');
    assert.equal(typeof enChat.markdown.collapseCode, 'string');
    assert.equal(typeof zhChat.markdown.collapseCode, 'string');
    assert.match(enChat.markdown.expandCodeLines, /\{\{count\}\}/);
    assert.match(zhChat.markdown.expandCodeLines, /\{\{count\}\}/);
    assert.ok(i18n.t('chat:markdown.collapseCode').length > 0);
  });

  it('enforces <= 500L (trajectory <= 490L), zero backdrop-filter, defined tokens, D7, and TS budgets', () => {
    const tokensCss = readSrc('styles/tokens.css');
    const definedVars = new Set([...tokensCss.matchAll(/(--[a-z0-9-]+)\s*:/gi)].map((m) => m[1]));
    const cssFiles: ReadonlyArray<readonly [string, number]> = [
      ['styles/mobileShell.css', 500],
      ['features/chat/chatMobile.css', 500],
      ['features/chat/chatCards.css', 500],
      ['features/chat/trajectory.css', 490],
      ['features/composer/composerMobile.css', 500],
      ['features/model-selector/modelSelectorTrigger.css', 500],
      ['features/settings/smartRoutes.css', 500],
    ];
    for (const [rel, cap] of cssFiles) {
      const css = readSrc(rel);
      const lines = countLines(css);
      assert.ok(lines <= cap, `${rel} exceeded ${cap}L (${lines})`);
      assert.doesNotMatch(css, /backdrop-filter\s*:/i, `Unexpected backdrop-filter in ${rel}`);
      assert.equal(/\/Users\//.test(css), false, `D7 leak in ${rel}`);
      for (const match of css.matchAll(/var\((--[a-z0-9-]+)(?:\s*,[^)]+)?\)/gi)) {
        if (match[1] === '--mbot-mobile-drawer-drag-x' || match[1] === '--mbot-user-bubble-bg') continue;
        assert.ok(definedVars.has(match[1]), `Undefined CSS token ${match[1]} in ${rel}`);
      }
    }

    for (const rel of ['features/chat/MarkdownContent.tsx', 'features/settings/SmartRoutesPassiveControls.tsx']) {
      const text = readSrc(rel);
      const lines = countLines(text);
      assert.ok(lines <= 500, `${rel} exceeded 500L (${lines})`);
      assert.equal(/\/Users\//.test(text), false, `D7 leak in ${rel}`);
      const sf = ts.createSourceFile(rel, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
      const visit = (n: ts.Node): void => {
        assert.equal(ts.isEnumDeclaration(n), false, `Disallowed enum in ${rel}`);
        if (ts.isFunctionDeclaration(n) || ts.isArrowFunction(n) || ts.isFunctionExpression(n)) {
          const start = sf.getLineAndCharacterOfPosition(n.getStart(sf)).line;
          const end = sf.getLineAndCharacterOfPosition(n.getEnd()).line;
          assert.ok(end - start + 1 <= 50, `Function > 50L in ${rel}:${start + 1}`);
          const cc = calcCyclomaticComplexity(n);
          assert.ok(cc <= 10, `CC ${cc} > 10 in ${rel}:${start + 1}`);
        }
        ts.forEachChild(n, visit);
      };
      ts.forEachChild(sf, visit);
    }
  });
});
