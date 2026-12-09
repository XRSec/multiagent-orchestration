/**
 * Purpose: SSR, source-wiring, and static CSS/UI invariant tests for T41 group settings leak fix, quick-settings button parity, and Lane B invariants.
 * Context: Executes directly under Node >= 22.18 type stripping using typescript JSX transpilation hooks and React SSR markup assertions.
 * Exports/Usage: Executed via `node --test packages/web-ui/tests/t41-group-settings-and-sidebar-ui.test.ts`.
 * Prerequisites: node:test, node:assert/strict, node:fs, node:module, node:path, node:url, typescript, react, react-dom/server.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import type { ConversationRecord, RegisteredPartnerRecord } from '../src/types/index.ts';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const WEB_UI_SRC = path.resolve(TEST_DIR, '../src');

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

function makePartners(): RegisteredPartnerRecord[] {
  const base = {
    description: 'Partner',
    modelTier: 'flash' as const,
    allowedTools: [],
    skills: [],
    mcpServers: [],
    runtimeEpochSha256: 'sha',
    updatedAt: '2026-12-08T01:00:00Z',
  };
  return [
    { ...base, partnerId: 'alpha', name: 'Alpha 伙伴', defaultHarness: 'agy' },
    { ...base, partnerId: 'beta', name: 'Beta 伙伴', defaultHarness: 'claude-code' },
  ];
}

function makeConv(overrides: Partial<ConversationRecord> & { id: string }): ConversationRecord {
  return {
    kind: 'group',
    title: '架构讨论群',
    replyMode: 'mentioned',
    cwd: '/repo/app',
    keepAlive: true,
    members: [
      { conversationId: overrides.id, partnerId: 'alpha', harness: 'agy', role: 'lead', position: 0, lastSeenSeq: 0 },
      { conversationId: overrides.id, partnerId: 'beta', harness: 'claude-code', role: 'specialist', position: 1, lastSeenSeq: 0 },
    ],
    createdAt: '2026-12-08T01:00:00Z',
    updatedAt: '2026-12-08T01:00:00Z',
    ...overrides,
  };
}

function extractCssSelectorsContaining(cssText: string, needle: string): string[] {
  const stripped = cssText.replace(/\/\*[\s\S]*?\*\//g, '');
  const selectors: string[] = [];
  const stack: string[] = [];
  let buf = '';

  for (let i = 0; i < stripped.length; i += 1) {
    const ch = stripped[i]!;
    if (ch === '{') {
      const header = buf.trim();
      buf = '';
      if (header.startsWith('@')) {
        stack.push(header);
      } else {
        stack.push('');
        for (const part of header.split(',')) {
          const sel = part.trim();
          if (sel.includes(needle)) selectors.push(sel);
        }
      }
    } else if (ch === '}') {
      stack.pop();
      buf = '';
    } else {
      buf += ch;
    }
  }
  return selectors;
}

test('Test 1: ConversationHeaderBar hides group-settings-trigger for dedicated partner DM and 1-member DM, shows compact trigger for multi-member group', async () => {
  ensureTsxHooks();
  const [{ createElement }, { renderToStaticMarkup }, { ConversationHeaderBar }] = await Promise.all([
    import('react'),
    import('react-dom/server'),
    import('../src/features/chat/ConversationHeaderBar.tsx'),
  ]);

  const legacyDedicatedPartnerConv = makeConv({
    id: 'conv-dedicated-legacy',
    kind: 'group',
    title: 'Alpha 伙伴',
    dedicatedPartnerId: 'alpha',
    members: [{ conversationId: 'conv-dedicated-legacy', partnerId: 'alpha', harness: 'agy', role: 'lead', position: 0, lastSeenSeq: 0 }],
  });
  const dedicatedHtml = renderToStaticMarkup(createElement(ConversationHeaderBar, { conversation: legacyDedicatedPartnerConv }));
  assert.equal(dedicatedHtml.includes('data-testid="group-settings-trigger"'), false);
  assert.equal(dedicatedHtml.includes('data-testid="more-menu-group-settings"'), false);
  assert.equal(dedicatedHtml.includes('群聊设置'), false);

  const singleDmConv = makeConv({
    id: 'conv-dm-1',
    kind: 'dm',
    title: '单聊会话',
    members: [{ conversationId: 'conv-dm-1', partnerId: 'alpha', harness: 'agy', role: 'lead', position: 0, lastSeenSeq: 0 }],
  });
  const dmHtml = renderToStaticMarkup(createElement(ConversationHeaderBar, { conversation: singleDmConv }));
  assert.equal(dmHtml.includes('data-testid="group-settings-trigger"'), false);
  assert.equal(dmHtml.includes('群聊设置'), false);

  const multiGroupConv = makeConv({ id: 'conv-group-multi', title: '核心架构群' });
  const groupHtml = renderToStaticMarkup(createElement(ConversationHeaderBar, { conversation: multiGroupConv }));
  assert.equal(groupHtml.includes('data-testid="group-settings-trigger"'), true);
  assert.equal(groupHtml.includes('mbot-header-bare-btn'), true);
  assert.equal(groupHtml.includes('群聊设置 (2 位成员)'), true);
});

test('Test 2: GroupChatsSection SSR renders quick-settings button for each group row and wires onOpenGroupSettings to openGroupSettingsPane', async () => {
  ensureTsxHooks();
  const [{ createElement }, { renderToStaticMarkup }, { GroupChatsSection }] = await Promise.all([
    import('react'),
    import('react-dom/server'),
    import('../src/features/sidebar/GroupChatsSection.tsx'),
  ]);

  const g1 = makeConv({ id: 'group-1', title: '研发群' });
  const g2 = makeConv({ id: 'group-2', title: '产品群' });

  const html = renderToStaticMarkup(
    createElement(GroupChatsSection, {
      groupChats: [g1, g2],
      collapsed: false,
      attention: { unreadCount: 0, runningCount: 0, awaitingCount: 0 },
      onToggleCollapsed: () => undefined,
      onCreateGroup: () => undefined,
      pinnedSet: new Set<string>(),
      searchQuery: '',
      partners: makePartners(),
      messagesByScope: {},
      activeTurnsByScope: {},
      permissionsByConv: {},
      effectiveReadSeqByConv: {},
      activeNav: 'chat',
      activeConversationId: g1.id,
      onSelect: () => undefined,
      onMarkRead: () => undefined,
      onRename: () => undefined,
    }),
  );

  assert.equal(html.includes('data-testid="group-chat-settings-btn-group-1"'), true);
  assert.equal(html.includes('aria-label="群聊设置 研发群"'), true);
  assert.equal(html.includes('data-testid="group-chat-settings-btn-group-2"'), true);
  assert.equal(html.includes('aria-label="群聊设置 产品群"'), true);

  const sectionSrc = fs.readFileSync(path.join(WEB_UI_SRC, 'features/sidebar/GroupChatsSection.tsx'), 'utf8');
  assert.match(sectionSrc, /import\s*\{\s*openGroupSettingsPane\s*\}\s*from\s*'\.\.\/workspace-hub\/index\.ts'/);
  assert.match(sectionSrc, /onOpenGroupSettings:\s*\(conv\)\s*=>\s*openGroupSettingsPane\(conv\.id\)/);
  assert.doesNotMatch(sectionSrc, /<GroupSettingsDrawer/);
});

test('Test 3: SidebarPane (activatePartnerConversation) and PartnersView (openPartnerDedicatedChat) create dedicated partner chats with kind: dm', () => {
  const sidebarSrc = fs.readFileSync(path.join(WEB_UI_SRC, 'features/sidebar/SidebarPane.tsx'), 'utf8');
  const activateBlock = sidebarSrc.match(/async function activatePartnerConversation[\s\S]*?\n\}/)?.[0] ?? '';
  assert.ok(activateBlock.length > 0, 'Expected activatePartnerConversation in SidebarPane.tsx');
  assert.match(activateBlock, /kind:\s*'dm'/);
  assert.doesNotMatch(activateBlock, /kind:\s*'group'/);

  const partnersSrc = fs.readFileSync(path.join(WEB_UI_SRC, 'features/partners/PartnersView.tsx'), 'utf8');
  const openBlock = partnersSrc.match(/export async function openPartnerDedicatedChat[\s\S]*?\n\}/)?.[0] ?? '';
  assert.ok(openBlock.length > 0, 'Expected openPartnerDedicatedChat in PartnersView.tsx');
  assert.match(openBlock, /kind:\s*'dm'/);
  assert.doesNotMatch(openBlock, /kind:\s*'group'/);
});

test('Test 4: partners.css scopes every .mbot-partner-row selector under .mbot-partners-rail, and sidebar.css keeps selected row unified', () => {
  const cssSrc = fs.readFileSync(path.join(WEB_UI_SRC, 'features/partners/partners.css'), 'utf8');
  const selectors = extractCssSelectorsContaining(cssSrc, '.mbot-partner-row');
  assert.ok(selectors.length > 0, 'Expected .mbot-partner-row selectors in partners.css');

  const unscoped = selectors.filter((sel) => !/\.mbot-partners-rail\b/.test(sel));
  assert.deepEqual(
    unscoped,
    [],
    `Found unscoped .mbot-partner-row selector(s) in partners.css: ${unscoped.join(', ')}`,
  );

  const sidebarCss = fs.readFileSync(path.join(WEB_UI_SRC, 'features/sidebar/sidebar.css'), 'utf8');
  assert.match(sidebarCss, /\.mbot-partner-row-wrap--selected,\s*\.mbot-partner-row-wrap--selected:hover\s*\{[^}]*background-color:\s*var\(--sidebar-item-active-bg\)/);
  assert.match(sidebarCss, /\.mbot-partner-row:hover,\s*\.mbot-partner-row--selected,\s*\.mbot-partner-row--selected:hover\s*\{[^}]*background:\s*transparent;\s*border:\s*none;/);
  assert.match(sidebarCss, /\.mbot-partner-row-wrap:hover\s+\.mbot-partner-row__config-btn,\s*\.mbot-partner-row__config-btn:focus-visible\s*\{[^}]*opacity:\s*1;\s*pointer-events:\s*auto;/);
  assert.doesNotMatch(sidebarCss, /\.mbot-partner-row-wrap--selected\s+\.mbot-partner-row__config-btn\s*\{[^}]*(?:opacity:\s*1|pointer-events:\s*auto)/);

  const groupCss = fs.readFileSync(path.join(WEB_UI_SRC, 'features/sidebar/sidebarGroupChats.css'), 'utf8');
  assert.match(groupCss, /:root\s+\.mbot-sidebar-pane\s+\.mbot-group-chats-section\s+\.mbot-conv-row\s*\{\s*padding-right:\s*44px;/);
  assert.match(groupCss, /\.mbot-group-chats-section\s+\.mbot-conv-row-wrap:hover\s+\.mbot-conv-actions,\s*\.mbot-group-chats-section\s+\.mbot-conv-row-wrap:has\(\.mbot-conv-actions\s+:focus-visible\)\s+\.mbot-conv-actions\s*\{[^}]*opacity:\s*1;\s*pointer-events:\s*auto;/);
  assert.doesNotMatch(groupCss, /\.mbot-conv-row-wrap--selected\s+\.mbot-conv-actions/);
});

test('Test 5: settings/ uses Hydrogen instead of HYD abbreviations across all files', () => {
  const settingsDir = path.join(WEB_UI_SRC, 'features/settings');
  const modelSrc = fs.readFileSync(path.join(settingsDir, 'agyAllocationModel.ts'), 'utf8');
  assert.match(modelSrc, /Hydrogen/);

  const hydFiles: string[] = [];
  for (const entry of fs.readdirSync(settingsDir, { withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const text = fs.readFileSync(path.join(settingsDir, entry.name), 'utf8');
    if (/\bHYD\b/.test(text)) hydFiles.push(entry.name);
  }
  assert.deepEqual(hydFiles, [], `Unexpected \\bHYD\\b token in features/settings/: ${hydFiles.join(', ')}`);
});

function countFileLines(text: string): number {
  const lines = text.split('\n');
  return text.endsWith('\n') ? lines.length - 1 : lines.length;
}

function calcCyclomaticComplexity(node: ts.Node): number {
  let cc = 1;
  const walk = (n: ts.Node): void => {
    if (
      n !== node &&
      (ts.isFunctionDeclaration(n) || ts.isFunctionExpression(n) || ts.isArrowFunction(n) || ts.isMethodDeclaration(n))
    ) {
      return;
    }
    if (
      ts.isIfStatement(n) || ts.isConditionalExpression(n) || ts.isWhileStatement(n) ||
      ts.isDoStatement(n) || ts.isForStatement(n) || ts.isForInStatement(n) ||
      ts.isForOfStatement(n) || ts.isCatchClause(n) || ts.isCaseClause(n)
    ) {
      cc += 1;
    } else if (
      ts.isBinaryExpression(n) &&
      (n.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken ||
        n.operatorToken.kind === ts.SyntaxKind.BarBarToken ||
        n.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken)
    ) {
      cc += 1;
    }
    ts.forEachChild(n, walk);
  };
  ts.forEachChild(node, walk);
  return cc;
}

function getAstFnName(node: ts.Node): string {
  if ((ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node) || ts.isMethodDeclaration(node)) && node.name && ts.isIdentifier(node.name)) {
    return node.name.text;
  }
  if (node.parent && ts.isVariableDeclaration(node.parent) && ts.isIdentifier(node.parent.name)) {
    return node.parent.name.text;
  }
  if (node.parent && ts.isPropertyAssignment(node.parent) && ts.isIdentifier(node.parent.name)) {
    return node.parent.name.text;
  }
  return '<anonymous>';
}

test('Test 6: T41 touched source files satisfy <= 500L, <= 50L per function, and CC <= 10 AST limits', () => {
  const t41Files = [
    'features/sidebar/ConversationRow.tsx',
    'features/sidebar/sidebarGroupChats.css',
    'features/chat/ConversationHeaderBar.tsx',
    'features/sidebar/GroupChatsSection.tsx',
    'features/sidebar/SidebarPane.tsx',
    'features/sidebar/ProjectGroupSection.tsx',
    'features/sidebar/sidebar.css',
    'features/partners/partners.css',
    'features/partners/PartnersView.tsx',
    'features/settings/agyAllocationModel.ts',
    'features/settings/AgyModelAllocationMatrix.tsx',
  ];

  for (const rel of t41Files) {
    const abs = path.join(WEB_UI_SRC, rel);
    const src = fs.readFileSync(abs, 'utf8');
    const lines = countFileLines(src);
    assert.ok(lines <= 500, `${rel} must be <= 500 lines (got ${lines})`);
    if (rel.endsWith('.css')) continue;

    const sf = ts.createSourceFile(abs, src, ts.ScriptTarget.Latest, true, rel.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
    const visit = (n: ts.Node): void => {
      if (ts.isFunctionDeclaration(n) || ts.isFunctionExpression(n) || ts.isArrowFunction(n) || ts.isMethodDeclaration(n)) {
        const start = sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1;
        const end = sf.getLineAndCharacterOfPosition(n.getEnd()).line + 1;
        const fnLines = end - start + 1;
        const cc = calcCyclomaticComplexity(n);
        const fnName = `${getAstFnName(n)}@L${start}`;
        assert.ok(fnLines <= 50, `${rel}:${fnName} must be <= 50 lines (got ${fnLines})`);
        assert.ok(cc <= 10, `${rel}:${fnName} must have CC <= 10 (got ${cc})`);
      }
      ts.forEachChild(n, visit);
    };
    ts.forEachChild(sf, visit);
  }
});
