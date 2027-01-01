/**
 * Purpose: Unit, SSR, and AST-budget tests for A-210 Wave 2A split-pane layout, headers, 3-mode subagent switching, Hub badge, and URL sync.
 * Context: Verifies SplitWorkspaceLayout, SplitPaneHeader, subagentOpenAction, workbenchRouter ?split=, RightSidebarTabBar L/R badge, and <=500L budgets.
 * Exports/Usage: Executed via `node --test --test-timeout=30000 packages/web-ui/tests/a210-split-pane-layout-and-subagent.test.ts`.
 * Prerequisites: node:test, node:assert/strict, node:fs, node:module, typescript, react, react-dom/server.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import type { ConversationRecord, ManagedHarnessRunRecord, SubagentPaneEntry } from '../src/types/index.ts';
import { buildWorkbenchRouteUrl, parseWorkbenchRoute } from '../src/utils/workbenchRouter.ts';
import { createInitialSplitPaneState, applyOpenConversationInSplit, applyOpenSubagentInSplit } from '../src/store/splitPaneModel.ts';
import { createSplitPaneStore } from '../src/store/splitPaneStore.ts';
import { createDaemonStore, getDaemonStoreNavCapability } from '../src/store/daemonStore.ts';
import {
  resolveSubagentOpenTarget,
  openSubagentRespectingSplit,
  openSubagentFullPage,
} from '../src/features/split-pane/subagentOpenAction.ts';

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
          fileName: url,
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
    members: [],
    createdAt: '2026-12-31T00:00:00.000Z',
    updatedAt: '2026-12-31T00:00:00.000Z',
    trashedAt: null,
  };
}

function makeSubEntry(convId: string, id: string): SubagentPaneEntry {
  return {
    paneId: `pane-${id}`,
    conversationId: convId,
    threadId: null,
    rootToolCallId: id,
    pathToolCallIds: [id],
    depth: 1,
    roleLabel: `Worker-${id}`,
  };
}

function makeManagedRun(convId: string, runId: string): ManagedHarnessRunRecord {
  return {
    runId,
    parentConversationId: convId,
    parentThreadId: null,
    parentPartnerId: 'alpha',
    daemonSessionId: 'ds-1',
    externalSessionId: null,
    harness: 'claude-code',
    role: 'Coder',
    title: 'Fix module',
    cwd: '/repo/mbot',
    requestedModel: null,
    resolvedModel: 'claude-sonnet-4-6',
    modelSource: 'explicit',
    effortLevel: 'medium',
    permissionMode: 'default',
    status: 'running',
    brokerManaged: true,
    prompt: 'Fix the bug',
    thinkingBuffer: '',
    textBuffer: '',
    toolCalls: [],
    finalOutput: null,
    errorMessage: null,
    contextTokens: 0,
    startedAt: '2026-12-31T00:00:00.000Z',
    updatedAt: '2026-12-31T00:01:00.000Z',
    completedAt: null,
    durationMs: null,
  };
}

function countCyclomaticComplexity(fnNode: ts.Node): number {
  let cc = 1;
  const visit = (node: ts.Node): void => {
    if (
      ts.isFunctionDeclaration(node) ||
      ts.isMethodDeclaration(node) ||
      ts.isFunctionExpression(node) ||
      ts.isArrowFunction(node)
    ) {
      return;
    }
    if (
      ts.isIfStatement(node) ||
      ts.isForStatement(node) ||
      ts.isForInStatement(node) ||
      ts.isForOfStatement(node) ||
      ts.isWhileStatement(node) ||
      ts.isDoStatement(node) ||
      ts.isConditionalExpression(node) ||
      ts.isCatchClause(node)
    ) {
      cc += 1;
    } else if (ts.isCaseClause(node)) {
      cc += 1;
    } else if (
      ts.isBinaryExpression(node) &&
      (node.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken ||
        node.operatorToken.kind === ts.SyntaxKind.BarBarToken ||
        node.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken)
    ) {
      cc += 1;
    }
    ts.forEachChild(node, visit);
  };
  ts.forEachChild(fnNode, visit);
  return cc;
}

describe('A-210 Wave 2A: SplitWorkspaceLayout, SplitPaneHeader, and RightSidebarTabBar', () => {
  it('renders single-pane children when unsplit or narrow (<900px), and 2-pane flex layout when active & eligible', async () => {
    ensureTsxHooks();
    const [{ createElement }, { renderToStaticMarkup }, { SplitWorkspaceLayout, computeClampedSplitRatio }, { daemonStore }] =
      await Promise.all([
        import('react'),
        import('react-dom/server'),
        import('../src/features/split-pane/SplitWorkspaceLayout.tsx'),
        import('../src/store/daemonStore.ts'),
      ]);

    const prevState = daemonStore.getState();
    const nav = getDaemonStoreNavCapability(daemonStore)!;
    nav.setState(() => ({
      ...prevState,
      conversations: [makeConv('c1', 'Alpha'), makeConv('c2', 'Beta')],
      activeConversationId: 'c1',
    }));

    const unsplitHtml = renderToStaticMarkup(
      createElement(SplitWorkspaceLayout, {
        splitStateOverride: createInitialSplitPaneState(),
        viewportEligibleOverride: true,
        children: createElement('div', { 'data-testid': 'single-child' }, 'Single'),
      }),
    );
    assert.match(unsplitHtml, /data-testid="single-child"/);
    assert.equal(unsplitHtml.includes('data-testid="split-workspace-layout"'), false);

    const convSplit = applyOpenConversationInSplit(createInitialSplitPaneState(), 'c1', 'c2');
    const narrowHtml = renderToStaticMarkup(
      createElement(SplitWorkspaceLayout, {
        splitStateOverride: convSplit,
        viewportEligibleOverride: false,
        children: createElement('div', { 'data-testid': 'single-child' }, 'Fallback'),
      }),
    );
    assert.match(narrowHtml, /data-testid="single-child"/);
    assert.equal(narrowHtml.includes('data-testid="split-workspace-layout"'), false);

    const desktopHtml = renderToStaticMarkup(
      createElement(SplitWorkspaceLayout, {
        splitStateOverride: convSplit,
        viewportEligibleOverride: true,
        children: createElement('div', { 'data-testid': 'single-child' }, 'Hidden'),
      }),
    );
    assert.match(desktopHtml, /data-testid="split-workspace-layout"/);
    assert.match(desktopHtml, /data-split-pane="left"[^>]*data-split-focused="false"[^>]*data-testid="split-pane-left"/);
    assert.match(desktopHtml, /data-split-pane="right"[^>]*data-split-focused="true"[^>]*data-testid="split-pane-right"/);
    assert.match(desktopHtml, /role="separator"[^>]*aria-orientation="vertical"/);
    assert.match(desktopHtml, /flex:0 0 calc\(50%\);min-width:340px/);
    assert.match(desktopHtml, /flex:1 1 0;min-width:340px/);

    const subSplit = applyOpenSubagentInSplit(createInitialSplitPaneState(), 'c1', makeSubEntry('c1', 'tc-sub'));
    const subSplitHtml = renderToStaticMarkup(
      createElement(SplitWorkspaceLayout, {
        splitStateOverride: subSplit,
        viewportEligibleOverride: true,
        children: createElement('div', null, 'Unused'),
      }),
    );
    assert.match(subSplitHtml, /mbot-split-pane--subagent/);
    assert.match(subSplitHtml, /data-testid="split-pane-promote-fullpage"/);
    assert.match(subSplitHtml, /Worker-tc-sub/);

    // Gutter clamping bounds (0.25..0.75 and >=340px per side)
    assert.equal(computeClampedSplitRatio(0, 0, 1000), 0.34);
    assert.equal(computeClampedSplitRatio(1000, 0, 1000), 0.66);
    assert.equal(computeClampedSplitRatio(0, 0, 2000), 0.25);
    assert.equal(computeClampedSplitRatio(2000, 0, 2000), 0.75);

    nav.setState(() => prevState);
  });

  it('renders SplitPaneHeader action visibility, no-focus attributes, and RightSidebarTabBar L/R badge', async () => {
    ensureTsxHooks();
    const [
      { createElement },
      { renderToStaticMarkup },
      { SplitPaneHeader },
      { RightSidebarTabBar },
      { splitPaneStore },
    ] = await Promise.all([
      import('react'),
      import('react-dom/server'),
      import('../src/features/split-pane/SplitPaneHeader.tsx'),
      import('../src/features/workspace-hub/RightSidebarTabBar.tsx'),
      import('../src/store/splitPaneStore.ts'),
    ]);

    const convHeaderHtml = renderToStaticMarkup(
      createElement(SplitPaneHeader, {
        slot: 'left',
        isFocused: true,
        title: 'Alpha Chat',
        rightPaneKind: 'conversation',
      }),
    );
    assert.match(convHeaderHtml, /data-testid="split-pane-slot-pill-left"/);
    assert.match(convHeaderHtml, /data-testid="split-pane-focus-dot"/);
    assert.match(convHeaderHtml, /data-split-pane-no-focus="true"[^>]*data-testid="split-pane-swap-left"/);
    assert.match(convHeaderHtml, /data-split-pane-no-focus="true"[^>]*data-testid="split-pane-close-left"/);
    assert.equal(convHeaderHtml.includes('split-pane-promote-fullpage'), false);

    const subRightHeaderHtml = renderToStaticMarkup(
      createElement(SplitPaneHeader, {
        slot: 'right',
        isFocused: false,
        title: 'Worker-1',
        rightPaneKind: 'subagent',
      }),
    );
    assert.match(subRightHeaderHtml, /data-split-pane-no-focus="true"[^>]*data-testid="split-pane-promote-fullpage"/);
    assert.match(subRightHeaderHtml, /data-split-pane-no-focus="true"[^>]*data-testid="split-pane-close-right"/);
    assert.equal(subRightHeaderHtml.includes('split-pane-swap-right'), false);
    assert.equal(subRightHeaderHtml.includes('split-pane-focus-dot'), false);

    const tabBarProps = {
      openTabs: ['files', 'tasks'] as const,
      activeTab: 'files' as const,
      maximized: false,
      runningTaskCount: 0,
      blackboardActiveCount: 0,
      onSelectTab: () => {},
      onToggleMaximize: () => {},
      onClosePanel: () => {},
    };
    splitPaneStore.reset();
    const unsplitTabBar = renderToStaticMarkup(createElement(RightSidebarTabBar, tabBarProps));
    assert.equal(unsplitTabBar.includes('workspace-hub-split-focus-badge'), false);

    await splitPaneStore.openConversationInSplit('c2', 'right');
    splitPaneStore.openSubagentInRightSplit('c1', makeSubEntry('c1', 's1'));
    const splitRightBadgeHtml = renderToStaticMarkup(createElement(RightSidebarTabBar, tabBarProps));
    assert.match(splitRightBadgeHtml, /data-testid="workspace-hub-split-focus-badge"[^>]*data-split-slot="right"/);
    await splitPaneStore.focusSlot('left');
    const splitLeftBadgeHtml = renderToStaticMarkup(createElement(RightSidebarTabBar, tabBarProps));
    assert.match(splitLeftBadgeHtml, /data-testid="workspace-hub-split-focus-badge"[^>]*data-split-slot="left"/);
    splitPaneStore.reset();
  });
});

describe('A-210 Wave 2A: 3-mode Subagent switching & entrypoints', () => {
  it('routes plain click to Right Split, Cmd/Ctrl/middle/narrow to Full Page, and prevents duplication', () => {
    const ds = createDaemonStore();
    getDaemonStoreNavCapability(ds)!.setState((prev) => ({
      ...prev,
      conversations: [makeConv('c1')],
      activeConversationId: 'c1',
    }));
    const ss = createSplitPaneStore({ daemonStore: ds });
    const entry = makeSubEntry('c1', 'tc-1');

    assert.equal(resolveSubagentOpenTarget({}, 1280), 'right-split');
    assert.equal(resolveSubagentOpenTarget({ metaKey: true }, 1280), 'full-page');
    assert.equal(resolveSubagentOpenTarget({ ctrlKey: true }, 1280), 'full-page');
    assert.equal(resolveSubagentOpenTarget({ button: 1 }, 1280), 'full-page');
    assert.equal(resolveSubagentOpenTarget({}, 820), 'full-page');

    let unmaximized = 0;
    const deps = { splitStore: ss, daemon: ds, onUnmaximizeHub: () => { unmaximized += 1; }, viewportWidth: 1280 };

    const target1 = openSubagentRespectingSplit('c1', entry, {}, deps);
    assert.equal(target1, 'right-split');
    assert.equal(ss.isSplitActive(), true);
    assert.equal(ds.getState().openSubagentPanes.length, 0);
    assert.equal(unmaximized, 1);

    // Cmd+Click closes right split first and promotes to full-page without duplication
    const target2 = openSubagentRespectingSplit('c1', entry, { metaKey: true }, deps);
    assert.equal(target2, 'full-page');
    assert.equal(ss.isSplitActive(), false);
    assert.equal(ds.getState().openSubagentPanes.length, 1);
    assert.equal(ds.getState().openSubagentPanes[0]?.paneId, entry.paneId);

    // Explicit openSubagentFullPage also deduplicates if reopened in right split
    ss.openSubagentInRightSplit('c1', entry);
    assert.equal(ss.isSplitActive(), true);
    openSubagentFullPage('c1', entry, deps);
    assert.equal(ss.isSplitActive(), false);
    assert.equal(ds.getState().openSubagentPanes.length, 1);
    ss.dispose();
  });

  it('exposes Full Page action buttons on Anchor cards, Managed cards, Hub tasks, and Split Right button in breadcrumbs', async () => {
    ensureTsxHooks();
    const [
      { createElement },
      { renderToStaticMarkup },
      { SubagentAnchorStrip },
      { ManagedSubagentAnchorCard },
      { BackgroundTasksSection },
      { ConversationRouteBreadcrumbs },
      { daemonStore },
    ] = await Promise.all([
      import('react'),
      import('react-dom/server'),
      import('../src/features/chat/SubagentAnchorStrip.tsx'),
      import('../src/features/chat/ManagedSubagentTimelineCard.tsx'),
      import('../src/features/workspace-hub/BackgroundTasksSection.tsx'),
      import('../src/features/chat/ConversationRouteBreadcrumbs.tsx'),
      import('../src/store/daemonStore.ts'),
    ]);

    const prev = daemonStore.getState();
    const nav = getDaemonStoreNavCapability(daemonStore)!;
    const conv = makeConv('c1', 'Alpha');
    const entry = makeSubEntry('c1', 'tc-anchor');
    nav.setState(() => ({
      ...prev,
      conversations: [conv],
      activeConversationId: 'c1',
      openSubagentPanes: [entry],
    }));

    const stripHtml = renderToStaticMarkup(
      createElement(SubagentAnchorStrip, {
        conversationId: 'c1',
        calls: [
          {
            toolCallId: 'tc-anchor',
            toolName: 'invoke_subagent',
            canonicalName: 'subagent',
            kind: 'native',
            arguments: {},
            status: 'completed',
            subagent: { subagentType: 'Coder', status: 'completed', description: 'Run tests' },
          },
        ],
      }),
    );
    assert.match(stripHtml, /data-testid="subagent-anchor-fullpage-btn"/);

    const managedHtml = renderToStaticMarkup(
      createElement(ManagedSubagentAnchorCard, { run: makeManagedRun('c1', 'run-99') }),
    );
    assert.match(managedHtml, /data-testid="managed-subagent-fullpage-btn"/);

    const hubHtml = renderToStaticMarkup(
      createElement(BackgroundTasksSection, {
        searchQuery: '',
        openSubagentPanes: [],
        conversationId: 'c1',
        summary: {
          totalCount: 1,
          runningCount: 1,
          running: [
            {
              id: 't1',
              kind: 'subagent',
              source: 'live',
              title: 'Subagent task',
              status: 'running',
              depth: 1,
              subagentPaneEntry: entry,
            },
          ],
          finished: [],
        },
      }),
    );
    assert.match(hubHtml, /data-testid="hub-subagent-fullpage-btn"/);

    const crumbHtml = renderToStaticMarkup(createElement(ConversationRouteBreadcrumbs, { conversation: conv }));
    assert.match(crumbHtml, /data-testid="subagent-split-right-btn"/);

    nav.setState(() => prev);
  });
});

describe('A-210 Wave 2A: workbenchRouter ?split= roundtrip & state sync', () => {
  it('parses and builds optional ?split=<convId> while keeping unsplit routes backward compatible', async () => {
    const { computeWorkbenchRouteFromState } = await import('../src/hooks/useWorkbenchUrlSync.ts');
    const { syncSplitStoreWithChatRoute } = await import('../src/features/split-pane/subagentOpenAction.ts');

    const unsplitParsed = parseWorkbenchRoute('/chat/c1');
    assert.deepEqual(unsplitParsed, {
      kind: 'chat',
      convId: 'c1',
      threadId: null,
      msgId: null,
      subagentToolCallId: null,
      managedRunId: null,
      isCompanion: false,
    });
    assert.equal('splitConvId' in unsplitParsed, false);

    const splitRoute = parseWorkbenchRoute('/chat/c1', '?split=c2&thread=th_1');
    assert.deepEqual(splitRoute, {
      kind: 'chat',
      convId: 'c1',
      threadId: 'th_1',
      msgId: null,
      subagentToolCallId: null,
      managedRunId: null,
      isCompanion: false,
      splitConvId: 'c2',
    });
    assert.equal(buildWorkbenchRouteUrl(splitRoute), '/chat/c1?thread=th_1&split=c2');
    assert.equal(splitRoute.kind, 'chat');
    if (splitRoute.kind === 'chat') {
      assert.equal(buildWorkbenchRouteUrl({ ...splitRoute, splitConvId: 'c1' }), '/chat/c1?thread=th_1');
    }

    const convSplit = applyOpenConversationInSplit(createInitialSplitPaneState(), 'c1', 'c2');
    const computed = computeWorkbenchRouteFromState(
      {
        activeNav: 'chat',
        activeSettingsTab: 'general',
        activeConversationId: 'c2',
        activeThreadId: null,
        openSubagentPanes: [],
      },
      { visibleByConv: {}, rememberedPanesByConv: {} },
      null,
      convSplit,
    );
    assert.equal(buildWorkbenchRouteUrl(computed), '/chat/c1?split=c2');

    const ds = createDaemonStore();
    getDaemonStoreNavCapability(ds)!.setState((prev) => ({
      ...prev,
      conversations: [makeConv('c1'), makeConv('c2')],
      activeConversationId: 'c1',
    }));
    const ss = createSplitPaneStore({ daemonStore: ds });
    syncSplitStoreWithChatRoute({ convId: 'c1', splitConvId: 'c2' }, ds.getState().conversations, ss);
    await Promise.resolve();
    assert.equal(ss.isSplitActive(), true);
    assert.equal(ss.getState().leftConversationId, 'c1');
    assert.deepEqual(ss.getState().rightPane, { kind: 'conversation', conversationId: 'c2' });

    syncSplitStoreWithChatRoute({ convId: 'c1', splitConvId: null }, ds.getState().conversations, ss);
    await Promise.resolve();
    assert.equal(ss.isSplitActive(), false);
    ss.dispose();
  });
});

describe('A-210 Wave 2A: Line budgets, AST <=50L/CC<=10, erasableSyntaxOnly, D7, and zero blur', () => {
  it('enforces all file line caps and static hygiene rules on owned files', () => {
    const fileCaps: ReadonlyArray<readonly [string, number]> = [
      ['packages/web-ui/src/features/split-pane/SplitPaneHeader.tsx', 260],
      ['packages/web-ui/src/features/split-pane/SplitPaneContainer.tsx', 260],
      ['packages/web-ui/src/features/split-pane/SplitWorkspaceLayout.tsx', 260],
      ['packages/web-ui/src/features/split-pane/subagentOpenAction.ts', 260],
      ['packages/web-ui/src/features/split-pane/splitPane.css', 260],
      ['packages/web-ui/src/features/split-pane/index.ts', 260],
      ['packages/web-ui/src/App.tsx', 460],
      ['packages/web-ui/src/features/chat/ConversationHeaderBar.tsx', 493],
      ['packages/web-ui/src/features/chat/ConversationRouteBreadcrumbs.tsx', 496],
      ['packages/web-ui/src/features/chat/SubagentAnchorStrip.tsx', 500],
      ['packages/web-ui/src/features/chat/ManagedSubagentTimelineCard.tsx', 500],
      ['packages/web-ui/src/features/workspace-hub/BackgroundTasksSection.tsx', 500],
      ['packages/web-ui/src/features/workspace-hub/RightSidebarTabBar.tsx', 390],
      ['packages/web-ui/src/utils/workbenchRouter.ts', 220],
      ['packages/web-ui/src/hooks/useWorkbenchUrlSync.ts', 220],
      ['packages/web-ui/src/utils/notificationNavigation.ts', 498],
    ];

    for (const [rel, maxLines] of fileCaps) {
      const abs = path.join(REPO_ROOT, rel);
      const content = fs.readFileSync(abs, 'utf8');
      const lines = content.split(/\r?\n/);
      const count = content.endsWith('\n') ? lines.length - 1 : lines.length;
      assert.ok(count <= maxLines, `${rel} exceeded ${maxLines}L (${count})`);
      assert.equal(/\/Users\//.test(content), false, `${rel} D7 home path violation`);
      assert.equal(/[\u4e00-\u9fff]/.test(content), false, `${rel} hardcoded Chinese`);
      assert.equal(content.includes('backdrop-filter: blur('), false, `${rel} forbidden backdrop-filter: blur()`);

      if (rel.endsWith('.ts') || rel.endsWith('.tsx')) {
        const sf = ts.createSourceFile(
          abs,
          content,
          ts.ScriptTarget.Latest,
          true,
          rel.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
        );
        const visit = (node: ts.Node): void => {
          assert.equal(ts.isEnumDeclaration(node), false, `Forbidden enum in ${rel}`);
          if (ts.isParameter(node) && node.modifiers && node.modifiers.length > 0) {
            assert.fail(`Forbidden constructor parameter property in ${rel}`);
          }
          if (
            ts.isFunctionDeclaration(node) ||
            ts.isMethodDeclaration(node) ||
            ts.isFunctionExpression(node) ||
            ts.isArrowFunction(node)
          ) {
            const start = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line;
            const end = sf.getLineAndCharacterOfPosition(node.getEnd()).line;
            assert.ok(end - start + 1 <= 50, `${rel}:${start + 1} function exceeded 50L (${end - start + 1})`);
            const cc = countCyclomaticComplexity(node);
            assert.ok(cc <= 10, `${rel}:${start + 1} function CC=${cc} (> 10)`);
          }
          ts.forEachChild(node, visit);
        };
        ts.forEachChild(sf, visit);
      }
    }
  });
});
