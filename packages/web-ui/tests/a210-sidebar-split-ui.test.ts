/**
 * Purpose: Comprehensive unit, SSR, i18n-parity, CSS-token, and AST line-budget tests for A-210 Wave 2B sidebar split UI.
 * Context: Verifies L/R badges, Alt+Click vs Cmd/Ctrl+Click vs Shift multi-select, row/menu actions, subagent Right/Full-Page routing, and unread suppression.
 * Exports/Usage: Executed via `node --test --test-timeout=30000 packages/web-ui/tests/a210-sidebar-split-ui.test.ts`.
 * Prerequisites: node:test, node:assert/strict, typescript, react, react-dom/server.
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
import { I18nextProvider } from 'react-i18next';
import { i18n, initUiI18n } from '../src/i18n/index.ts';
import { createDaemonStore, getDaemonStoreNavCapability } from '../src/store/daemonStore.ts';
import {
  applyOpenConversationInSplit,
  applyOpenSubagentInSplit,
  createInitialSplitPaneState,
  registerSplitVisibilityProvider,
} from '../src/store/splitPaneModel.ts';
import { createSplitPaneStore } from '../src/store/splitPaneStore.ts';
import {
  OpenInSplitButton,
  SplitSlotBadge,
  handleSidebarConversationSelect,
  openSidebarSubagent,
  resolveRowSplitMeta,
} from '../src/features/sidebar/sidebarSplitHelpers.ts';
import { getConversationAttention } from '../src/features/sidebar/sidebarSelectors.ts';
import {
  toScopeKey,
  type ChatMessageRecord,
  type ConversationRecord,
  type RegisteredPartnerRecord,
  type SubagentPaneEntry,
} from '../src/types/index.ts';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const WEB_UI_ROOT = path.resolve(TEST_DIR, '..');
const REPO_ROOT = path.resolve(WEB_UI_ROOT, '../..');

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

function makeConv(id: string, title = `Chat ${id}`): ConversationRecord {
  return {
    id,
    kind: 'group',
    title,
    replyMode: 'lead',
    cwd: '/repo/mbot',
    keepAlive: true,
    members: [{ conversationId: id, partnerId: 'alpha', harness: 'agy', role: 'lead', position: 0, lastSeenSeq: 0 }],
    createdAt: '2026-12-31T00:00:00.000Z',
    updatedAt: '2026-12-31T00:00:00.000Z',
  };
}

function makePartner(): RegisteredPartnerRecord {
  return {
    partnerId: 'alpha',
    name: 'Alpha',
    description: 'Alpha helper',
    defaultHarness: 'agy',
    modelTier: 'inherit',
    allowedTools: [],
    skills: [],
    mcpServers: [],
    runtimeEpochSha256: 'epoch-test',
    updatedAt: '2026-12-31T00:00:00.000Z',
  };
}

function makeSubagentEntry(convId: string, id: string): SubagentPaneEntry {
  return {
    paneId: `${convId}:msg1:${id}`,
    conversationId: convId,
    threadId: null,
    messageId: 'msg1',
    rootToolCallId: id,
    pathToolCallIds: [id],
    depth: 1,
    roleLabel: 'CodeWorker',
  };
}

function makePartnerMsg(convId: string, seq: number): ChatMessageRecord {
  return {
    rowId: seq,
    id: `m-${convId}-${seq}`,
    streamSeq: seq,
    conversationId: convId,
    threadId: null,
    senderKind: 'partner',
    senderId: 'alpha',
    content: `Msg ${seq}`,
    mentions: [],
    createdAt: '2026-12-31T00:01:00.000Z',
  };
}

function createTestDaemonStore(conversations: ConversationRecord[], activeConversationId: string) {
  const ds = createDaemonStore({
    initialBaseUrl: 'http://127.0.0.1:4310',
    createClient: () => ({
      baseUrl: 'http://127.0.0.1:4310',
      listThreads: async () => [],
      listTaskHandoffs: async () => [],
      listMessages: async () => [],
      listMessagesPage: async () => ({ messages: [], hasMore: false, oldestRowId: 0, newestRowId: 0 }),
    }) as never,
  });
  getDaemonStoreNavCapability(ds)?.setState((prev) => ({
    ...prev,
    conversations,
    activeConversationId,
    activeNav: 'chat',
  }));
  return ds;
}

describe('A-210 Wave 2B sidebar split routing & helper behavior', () => {
  it('routes Alt+Click to right split, preserves Cmd/Ctrl+Click & middle-click new tab, and routes plain click by split state', async () => {
    const ds = createTestDaemonStore([makeConv('c1'), makeConv('c2'), makeConv('c3')], 'c1');
    const store = createSplitPaneStore({ daemonStore: ds, bindGlobalBridges: false });
    const openedUrls: string[] = [];
    const prevWindow = globalThis.window;
    Object.defineProperty(globalThis, 'window', {
      value: {
        innerWidth: 1280,
        location: { origin: 'http://localhost:3000', pathname: '/', search: '' },
        open: (url: string) => { openedUrls.push(url); return null; },
      },
      configurable: true,
    });

    try {
      const fallbacks: string[] = [];

      // 1. Cmd+Click opens new tab without activating split
      let prevented = false;
      const cmdRes = handleSidebarConversationSelect(
        'c2',
        { metaKey: true, preventDefault: () => { prevented = true; } },
        (id) => fallbacks.push(id),
        { store },
      );
      assert.equal(cmdRes, 'new_tab');
      assert.equal(prevented, true);
      assert.equal(openedUrls.length, 1);
      assert.match(openedUrls[0], /conv=c2/);
      assert.equal(store.isSplitActive(), false);

      // 2. Ctrl+Click & middle-click also preserve new tab
      assert.equal(handleSidebarConversationSelect('c3', { ctrlKey: true }, (id) => fallbacks.push(id), { store }), 'new_tab');
      assert.equal(handleSidebarConversationSelect('c3', { button: 1 }, (id) => fallbacks.push(id), { store }), 'new_tab');
      assert.equal(openedUrls.length, 3);
      assert.equal(store.isSplitActive(), false);

      // 3. Plain click when unsplit uses fallbackSelect
      assert.equal(handleSidebarConversationSelect('c2', { altKey: false }, (id) => fallbacks.push(id), { store }), 'fallback_select');
      assert.deepEqual(fallbacks, ['c2']);

      // 4. Alt+Click on narrow (< 900px) falls back instead of splitting
      assert.equal(
        handleSidebarConversationSelect('c2', { altKey: true }, (id) => fallbacks.push(id), { store, viewportEligible: false }),
        'fallback_select',
      );
      assert.equal(store.isSplitActive(), false);

      // 5. Alt+Click on desktop (>= 900px) opens Right Split
      assert.equal(
        handleSidebarConversationSelect('c2', { altKey: true }, (id) => fallbacks.push(id), { store, viewportEligible: true }),
        'alt_split',
      );
      await Promise.resolve();
      assert.equal(store.isSplitActive(), true);
      assert.equal(store.getState().leftConversationId, 'c1');
      assert.deepEqual(store.getState().rightPane, { kind: 'conversation', conversationId: 'c2' });
      assert.equal(store.getState().focusedSlot, 'right');

      // 6. Plain click on existing left conv focuses left slot
      assert.equal(handleSidebarConversationSelect('c1', {}, (id) => fallbacks.push(id), { store }), 'split_select');
      assert.equal(store.getState().focusedSlot, 'left');

      // 7. Plain click on c3 replaces focused left slot
      assert.equal(handleSidebarConversationSelect('c3', {}, (id) => fallbacks.push(id), { store }), 'split_select');
      assert.equal(store.getState().leftConversationId, 'c3');

      // 8. Open subagent in right split, then plain click c1 -> replaces right subagent
      store.openSubagentInRightSplit('c3', makeSubagentEntry('c3', 'tc1'));
      assert.equal(store.getState().rightPane?.kind, 'subagent');
      assert.equal(handleSidebarConversationSelect('c1', {}, (id) => fallbacks.push(id), { store }), 'split_select');
      assert.deepEqual(store.getState().rightPane, { kind: 'conversation', conversationId: 'c1' });
    } finally {
      store.dispose();
      ds.disconnectSse();
      if (prevWindow === undefined) Reflect.deleteProperty(globalThis, 'window');
      else Object.defineProperty(globalThis, 'window', { value: prevWindow, configurable: true });
    }
  });

  it('routes openSidebarSubagent to Right Split on desktop plain click and Full Page on Cmd/Ctrl/middle/narrow', async () => {
    const ds = createTestDaemonStore([makeConv('c1'), makeConv('c2')], 'c2');
    const store = createSplitPaneStore({ daemonStore: ds, bindGlobalBridges: false });
    const entry = makeSubagentEntry('c1', 'tc-sub');

    try {
      // Desktop plain click -> Right Split
      assert.equal(openSidebarSubagent('c1', entry, {}, { viewportEligible: true, store, daemon: ds }), 'right_split');
      assert.equal(store.isSplitActive(), true);
      assert.equal(store.getState().rightPane?.kind, 'subagent');
      assert.equal(ds.getState().openSubagentPanes.length, 0);

      // Cmd+Click -> closes right split and opens Full Page
      assert.equal(openSidebarSubagent('c1', entry, { metaKey: true }, { viewportEligible: true, store, daemon: ds }), 'full_page');
      assert.equal(store.isSplitActive(), false);
      assert.equal(ds.getState().activeConversationId, 'c1');
      assert.equal(ds.getState().openSubagentPanes.length, 1);

      // Middle click & narrow viewport -> Full Page
      ds.clearSubagentPanes();
      assert.equal(openSidebarSubagent('c1', entry, { button: 1 }, { viewportEligible: true, store, daemon: ds }), 'full_page');
      assert.equal(ds.getState().openSubagentPanes.length, 1);

      ds.clearSubagentPanes();
      assert.equal(openSidebarSubagent('c1', entry, {}, { viewportEligible: false, store, daemon: ds }), 'full_page');
      assert.equal(ds.getState().openSubagentPanes.length, 1);
    } finally {
      store.dispose();
      ds.disconnectSse();
    }
  });

  it('suppresses unread count for split-visible conversations alongside activeConversationId', () => {
    const unreg = registerSplitVisibilityProvider(() => ['c1', 'c2']);
    try {
      const messagesByScope = {
        [toScopeKey('c1', null)]: [makePartnerMsg('c1', 5)],
        [toScopeKey('c2', null)]: [makePartnerMsg('c2', 5)],
        [toScopeKey('c3', null)]: [makePartnerMsg('c3', 5)],
      };
      const attnC1 = getConversationAttention({
        conversationId: 'c1', activeConversationId: 'c2', activeTurnsByScope: {},
        permissionsByConv: {}, messagesByScope, lastReadSeqByConv: { c1: 1, c2: 1, c3: 1 },
      });
      const attnC3 = getConversationAttention({
        conversationId: 'c3', activeConversationId: 'c2', activeTurnsByScope: {},
        permissionsByConv: {}, messagesByScope, lastReadSeqByConv: { c1: 1, c2: 1, c3: 1 },
      });
      assert.equal(attnC1.unreadCount, 0);
      assert.equal(attnC3.unreadCount, 1);
    } finally {
      unreg();
    }
  });
});

describe('A-210 Wave 2B SSR rendering for SplitSlotBadge, ConversationRow, ConversationRowMenu, and SidebarSubagentTree', () => {
  it('renders SplitSlotBadge, OpenInSplitButton, ConversationRow L/R badges, menu split items, and subagent tree split controls', async () => {
    ensureTsxHooks();
    initUiI18n();
    await i18n.changeLanguage('en-US');

    const { ConversationRow } = await import('../src/features/sidebar/ConversationRow.tsx');
    const { ConversationRowMenuContent } = await import('../src/features/sidebar/ConversationRowMenu.tsx');
    const { SidebarSubagentTree } = await import('../src/features/sidebar/SidebarSubagentTree.tsx');

    const splitBoth = applyOpenConversationInSplit(createInitialSplitPaneState(), 'c1', 'c2');
    const conv1 = makeConv('c1', 'Alpha Chat');
    const conv2 = makeConv('c2', 'Beta Chat');
    const conv3 = makeConv('c3', 'Gamma Chat');
    const partner = makePartner();

    // Badge & button unit SSR
    const badgeLeftHtml = renderToStaticMarkup(
      createElement(I18nextProvider, { i18n }, createElement(SplitSlotBadge, { slot: 'left', focused: false })),
    );
    assert.match(badgeLeftHtml, />L</);
    assert.match(badgeLeftHtml, /data-split-focused="false"/);

    const splitBtnDesktop = renderToStaticMarkup(
      createElement(I18nextProvider, { i18n }, createElement(OpenInSplitButton, { conversationId: 'c3', viewportEligible: true })),
    );
    assert.match(splitBtnDesktop, /conv-row-split-btn-c3/);
    const splitBtnNarrow = renderToStaticMarkup(
      createElement(I18nextProvider, { i18n }, createElement(OpenInSplitButton, { conversationId: 'c3', viewportEligible: false })),
    );
    assert.equal(splitBtnNarrow, '');

    // ConversationRow: Left (unfocused) shows L badge + hover split button; Right (focused) shows R badge without hover split button
    const baseRowProps = {
      partners: [partner],
      preview: { text: 'Hello', timestamp: '2026-12-31T00:00:00.000Z' },
      runningSummary: null,
      attention: { isThinking: false, pendingPermissionCount: 0, unreadCount: 0 },
      pinned: false,
      onSelect: () => undefined,
      onTogglePin: () => undefined,
      onMarkRead: () => undefined,
      splitState: splitBoth,
      splitViewportEligible: true,
    };

    const row1Html = renderToStaticMarkup(
      createElement(I18nextProvider, { i18n }, createElement(ConversationRow, { ...baseRowProps, conversation: conv1, selected: false })),
    );
    assert.match(row1Html, /split-slot-badge-left/);
    assert.match(row1Html, /mbot-conv-row--split-secondary/);
    assert.match(row1Html, /conv-row-split-btn-c1/);

    const row2Html = renderToStaticMarkup(
      createElement(I18nextProvider, { i18n }, createElement(ConversationRow, { ...baseRowProps, conversation: conv2, selected: true })),
    );
    assert.match(row2Html, /split-slot-badge-right/);
    assert.match(row2Html, /mbot-conv-row--split-focused/);
    assert.doesNotMatch(row2Html, /conv-row-split-btn-c2/);

    // Resolve meta sanity
    assert.deepEqual(resolveRowSplitMeta(splitBoth, 'c1', false), {
      splitActive: true, splitSlot: 'left', splitFocused: false, splitSecondary: true,
    });

    // ConversationRowMenu: non-split shows Open in Right Split; in-split shows Focus + Close
    const menuBase = {
      open: true,
      target: null,
      pinned: false,
      knownProjects: [],
      onClose: () => undefined,
      onTogglePin: () => undefined,
      onToggleMuted: () => undefined,
      onSetLabelColor: () => undefined,
      onMoveToProject: () => undefined,
      onExport: () => undefined,
    };
    const menuOutHtml = renderToStaticMarkup(
      createElement(I18nextProvider, { i18n }, createElement(ConversationRowMenuContent, {
        props: { ...menuBase, conversation: conv3, splitState: splitBoth, splitViewportEligible: true },
      })),
    );
    assert.match(menuOutHtml, /conv-menu-open-split-btn/);
    assert.doesNotMatch(menuOutHtml, /conv-menu-focus-split-btn/);

    const menuNarrowHtml = renderToStaticMarkup(
      createElement(I18nextProvider, { i18n }, createElement(ConversationRowMenuContent, {
        props: { ...menuBase, conversation: conv3, splitState: splitBoth, splitViewportEligible: false },
      })),
    );
    assert.doesNotMatch(menuNarrowHtml, /conv-menu-open-split-btn/);

    const menuInHtml = renderToStaticMarkup(
      createElement(I18nextProvider, { i18n }, createElement(ConversationRowMenuContent, {
        props: { ...menuBase, conversation: conv2, splitState: splitBoth, splitViewportEligible: true },
      })),
    );
    assert.match(menuInHtml, /conv-menu-focus-split-btn/);
    assert.match(menuInHtml, /conv-menu-close-split-btn/);
    assert.doesNotMatch(menuInHtml, /conv-menu-open-split-btn/);

    // SidebarSubagentTree: shows 'R' badge when subagent is in right split + full-page hover button
    const subEntry = makeSubagentEntry('c1', 'tc-worker');
    const subSplit = applyOpenSubagentInSplit(createInitialSplitPaneState(), 'c1', subEntry);
    const treeHtml = renderToStaticMarkup(
      createElement(I18nextProvider, { i18n }, createElement(SidebarSubagentTree, {
        nodes: [{
          id: 'c1:tc-worker',
          conversationId: 'c1',
          depth: 1,
          roleLabel: 'CodeWorker',
          title: 'Build UI',
          status: 'running',
          toolCount: 2,
          paneEntry: subEntry,
          children: [],
        }],
        onSelectConversation: () => undefined,
        splitState: subSplit,
        splitViewportEligible: true,
      })),
    );
    assert.match(treeHtml, /split-slot-badge-right/);
    assert.match(treeHtml, /sidebar-subagent-node-L1-fullpage-btn/);
    assert.match(treeHtml, /mbot-subagent-tree__row--active/);
  });

  it('preserves Shift multi-select dispatch before split selection in ConversationRow', async () => {
    const rowSrc = fs.readFileSync(path.join(WEB_UI_ROOT, 'src/features/sidebar/ConversationRow.tsx'), 'utf8');
    const dispatchStart = rowSrc.indexOf('function dispatchRowClick(');
    const dispatchBody = rowSrc.slice(dispatchStart, dispatchStart + 700);
    const cmdIdx = dispatchBody.indexOf('event.metaKey || event.ctrlKey');
    const multiIdx = dispatchBody.indexOf('props.multiSelect?.handleRowClick');
    const splitIdx = dispatchBody.lastIndexOf('handleSidebarConversationSelect');
    assert.ok(cmdIdx >= 0 && multiIdx > cmdIdx && splitIdx > multiIdx);
  });
});

function flattenObj(obj: Record<string, unknown>, prefix = ''): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(obj)) {
    const key = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      Object.assign(out, flattenObj(v as Record<string, unknown>, key));
    } else if (typeof v === 'string') {
      out[key] = v;
    }
  }
  return out;
}

function isFnNode(node: ts.Node): boolean {
  return ts.isFunctionDeclaration(node) || ts.isArrowFunction(node) || ts.isFunctionExpression(node) || ts.isMethodDeclaration(node);
}

function calcCC(fnNode: ts.Node): number {
  let cc = 1;
  const walk = (child: ts.Node): void => {
    if (child !== fnNode && isFnNode(child)) return;
    if (
      ts.isIfStatement(child) || ts.isConditionalExpression(child) || ts.isForStatement(child) ||
      ts.isForInStatement(child) || ts.isForOfStatement(child) || ts.isWhileStatement(child) ||
      ts.isDoStatement(child) || ts.isCaseClause(child) || ts.isCatchClause(child) ||
      (ts.isBinaryExpression(child) && (
        child.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken ||
        child.operatorToken.kind === ts.SyntaxKind.BarBarToken ||
        child.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken
      ))
    ) cc += 1;
    ts.forEachChild(child, walk);
  };
  ts.forEachChild(fnNode, walk);
  return cc;
}

describe('A-210 Wave 2B i18n parity, CSS tokens, and strict file/function/CC budgets', () => {
  it('enforces en-US / zh-CN sidebar.json parity and CSS token hygiene', () => {
    const enJson = JSON.parse(fs.readFileSync(path.join(WEB_UI_ROOT, 'src/i18n/locales/en-US/sidebar.json'), 'utf8')) as Record<string, unknown>;
    const zhJson = JSON.parse(fs.readFileSync(path.join(WEB_UI_ROOT, 'src/i18n/locales/zh-CN/sidebar.json'), 'utf8')) as Record<string, unknown>;
    const enFlat = flattenObj(enJson);
    const zhFlat = flattenObj(zhJson);
    assert.deepEqual(Object.keys(enFlat).sort(), Object.keys(zhFlat).sort());
    for (const key of ['split.badgeLeft', 'split.badgeRight', 'rowMenu.openInRightSplit', 'rowMenu.focusSplitPane', 'rowMenu.closeFromSplit', 'subagent.openFullPageAria']) {
      assert.ok(enFlat[key]?.length > 0, `Missing en-US key ${key}`);
      assert.ok(zhFlat[key]?.length > 0, `Missing zh-CN key ${key}`);
    }

    const tokensCss = fs.readFileSync(path.join(WEB_UI_ROOT, 'src/styles/tokens.css'), 'utf8');
    const splitCss = fs.readFileSync(path.join(WEB_UI_ROOT, 'src/features/sidebar/sidebarSplit.css'), 'utf8');
    assert.equal(/backdrop-filter\s*:\s*blur\(/i.test(splitCss), false);
    for (const match of splitCss.matchAll(/var\((--[a-z0-9-]+)\)/gi)) {
      assert.ok(tokensCss.includes(`${match[1]}:`), `CSS variable ${match[1]} missing from tokens.css`);
    }
  });

  it('enforces line budgets, <=50L functions, CC<=10, erasableSyntaxOnly, and zero D7/Chinese in TS/TSX', () => {
    const budgets: ReadonlyArray<readonly [string, number]> = [
      ['packages/web-ui/src/features/sidebar/sidebarSplitHelpers.ts', 200],
      ['packages/web-ui/src/features/sidebar/ConversationRow.tsx', 496],
      ['packages/web-ui/src/features/sidebar/ConversationRowMenu.tsx', 490],
      ['packages/web-ui/src/features/sidebar/ProjectGroupSection.tsx', 496],
      ['packages/web-ui/src/features/sidebar/GroupChatsSection.tsx', 500],
      ['packages/web-ui/src/features/sidebar/SidebarPane.tsx', 500],
      ['packages/web-ui/src/features/sidebar/SidebarSubagentTree.tsx', 500],
      ['packages/web-ui/src/features/sidebar/sidebarSelectors.ts', 498],
    ];
    const strictFn = new Set([
      'packages/web-ui/src/features/sidebar/sidebarSplitHelpers.ts',
      'packages/web-ui/src/features/sidebar/SidebarSubagentTree.tsx',
    ]);
    for (const [rel, maxLines] of budgets) {
      const content = fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
      const lines = content.trimEnd().split('\n').length;
      assert.ok(lines <= maxLines, `${rel} exceeded ${maxLines}L (${lines}L)`);
      assert.equal(/\/Users\/|\/home\/[a-z]/i.test(content), false, `${rel} D7 home path`);
      const codeOnly = content
        .split('\n')
        .filter((l) => !/\/\/\s*i18n-ignore\b/.test(l))
        .join('\n')
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/\/\/.*$/gm, '');
      assert.equal(/[\u4e00-\u9fff]/.test(codeOnly), false, `${rel} hardcoded Chinese`);
      const sf = ts.createSourceFile(rel, content, ts.ScriptTarget.ES2022, true, rel.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
      const check = (node: ts.Node): void => {
        assert.notEqual(node.kind, ts.SyntaxKind.EnumDeclaration, `${rel} uses enum`);
        if (strictFn.has(rel) && isFnNode(node)) {
          const start = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line;
          const end = sf.getLineAndCharacterOfPosition(node.getEnd()).line;
          assert.ok(end - start + 1 <= 50, `${rel}:${start + 1} fn > 50L (${end - start + 1})`);
          assert.ok(calcCC(node) <= 10, `${rel}:${start + 1} fn CC > 10 (${calcCC(node)})`);
        }
        ts.forEachChild(node, check);
      };
      ts.forEachChild(sf, check);
    }
  });
});
