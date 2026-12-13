/**
 * Purpose: Track T145 unit & contract tests for motion tokens, top-right background tasks pill/popover, shortcut guard, and /btw dual-rounded cards.
 * Context: Verifies liveRunningTasksModel aggregation/shortcut arming, SSR output, CSS tokens/motion/dual-cards/mobile-revert, and WKWebView rules.
 * Exports/Usage: Executed via `node --test packages/web-ui/tests/t145-top-right-task-pill-and-btw-dual-cards.test.ts`.
 * Prerequisites: Node >= 22.18.0 with node:test, node:assert/strict, node:fs, node:module, node:path, typescript.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire, registerHooks } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import {
  collectLiveRunningTasks,
  collectWorkbenchBackgroundTasks,
  isBackgroundTasksShortcutEvent,
  isEditableKeyboardTarget,
  shouldArmBackgroundTasksShortcut,
  summarizeBackgroundTasksPill,
} from '../src/features/chat/liveRunningTasksModel.ts';
import {
  openRightSidebarTab,
  resetWorkspaceHubState,
} from '../src/features/workspace-hub/workspaceHubStore.ts';
import type {
  ActivePartnerTurn,
  ManagedHarnessRunRecord,
  PermissionTicketRecord,
} from '../src/types/index.ts';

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

function makePermissionTicket(overrides: Partial<PermissionTicketRecord> = {}): PermissionTicketRecord {
  return {
    requestId: 'perm-1',
    daemonSessionId: 'ds-perm-1',
    conversationId: 'conv-1',
    threadId: null,
    partnerId: 'lead-code',
    toolName: 'run_command',
    summary: 'Allow git status check',
    options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
    status: 'pending',
    createdAt: '2026-12-13T04:00:00.000Z',
    ...overrides,
  };
}

function makeManagedRun(overrides: Partial<ManagedHarnessRunRecord> = {}): ManagedHarnessRunRecord {
  return {
    runId: 'mh-run-1',
    parentConversationId: 'conv-1',
    parentThreadId: null,
    parentPartnerId: 'lead-orchestrator',
    daemonSessionId: 'ds-mh-1',
    externalSessionId: null,
    title: 'Implement Wave 10A',
    role: 'lead-code',
    harness: 'agy',
    cwd: '/repo',
    requestedModel: 'flash',
    resolvedModel: 'gemini-4-hydrogen',
    modelSource: 'workbench-default',
    effortLevel: 'high',
    permissionMode: 'default',
    status: 'running',
    brokerManaged: true,
    prompt: 'Build T145',
    thinkingBuffer: '',
    textBuffer: 'Building Wave 10A components...',
    toolCalls: [
      {
        toolCallId: 'mh-tc-1',
        canonicalName: 'edit_file',
        kind: 'native',
        toolName: 'edit_file',
        arguments: { Path: 'src/App.tsx' },
        status: 'running',
      },
    ],
    finalOutput: null,
    errorMessage: null,
    contextTokens: 1200,
    startedAt: '2026-12-13T04:01:00.000Z',
    updatedAt: '2026-12-13T04:01:30.000Z',
    completedAt: null,
    durationMs: null,
    ...overrides,
  };
}

function makeRunningTurn(conversationId: string, partnerId = 'lead-orchestrator'): ActivePartnerTurn {
  return {
    daemonSessionId: `ds-${conversationId}`,
    turnId: `turn-${conversationId}`,
    partnerId,
    conversationId,
    threadId: null,
    status: 'running',
    textBuffer: '',
    thinkingBuffer: '',
    startedAt: '2026-12-13T04:02:00.000Z',
    updatedAt: '2026-12-13T04:02:10.000Z',
    toolCallOrder: ['cmd-1'],
    toolCalls: {
      'cmd-1': {
        toolCallId: 'cmd-1',
        canonicalName: 'run_command',
        kind: 'native',
        toolName: 'run_command',
        arguments: { CommandLine: 'npm test', Description: 'Run test suite' },
        status: 'running',
      },
    },
  };
}

test('tokens.css defines T145 motion and card radius tokens while preserving existing tokens', () => {
  const tokensCss = fs.readFileSync(path.join(WEB_UI_ROOT, 'src/styles/tokens.css'), 'utf8');
  assert.match(tokensCss, /--motion-snap:\s*120ms;/);
  assert.match(tokensCss, /--motion-sheet:\s*300ms;/);
  assert.match(tokensCss, /--motion-ease-snap:\s*cubic-bezier\(0\.32,\s*0\.72,\s*0,\s*1\);/);
  assert.match(tokensCss, /--motion-ease-overshoot:\s*cubic-bezier\(0\.34,\s*1\.3,\s*0\.64,\s*1\);/);
  assert.match(tokensCss, /--radius-card:\s*12px;/);
  assert.match(tokensCss, /--motion-fast:\s*150ms;/);
  assert.match(tokensCss, /--motion-ease-out:\s*cubic-bezier\(0\.16,\s*1,\s*0\.3,\s*1\);/);
});

test('liveRunningTasksModel aggregates managed harnesses, commands, and needs_attention permission tickets', () => {
  const items = collectLiveRunningTasks({
    conversationId: 'conv-1',
    threadId: null,
    activeTurns: { lead: makeRunningTurn('conv-1') },
    managedRuns: [makeManagedRun()],
    pendingPermissions: [
      makePermissionTicket({ requestId: 'perm-pending', status: 'pending' }),
      makePermissionTicket({ requestId: 'perm-done', status: 'selected' }),
    ],
    conversationTitle: 'Core Dev',
  });

  assert.equal(items.length, 3);
  assert.equal(items[0]?.kind, 'permission');
  assert.equal(items[0]?.attentionState, 'needs_attention');
  assert.equal(items[0]?.permissionRequestId, 'perm-pending');
  assert.equal(items[0]?.outputSnippet, 'Allow git status check');
  assert.equal(items[1]?.kind, 'managed');
  assert.equal(items[1]?.attentionState, 'running');
  assert.equal(items[1]?.outputSnippet, 'Building Wave 10A components...');
  assert.equal(items[2]?.kind, 'command');
  assert.equal(items[2]?.daemonSessionId, 'ds-conv-1');

  const summary = summarizeBackgroundTasksPill(items);
  assert.equal(summary.totalCount, 3);
  assert.equal(summary.attentionCount, 1);
  assert.equal(summary.runningCount, 2);
  assert.equal(summary.hasAttention, true);
  assert.equal(summary.hasActive, true);
  assert.ok(summary.transitionSignature.startsWith('3:1:2:'));

  const workbenchItems = collectWorkbenchBackgroundTasks({
    activeConversationId: 'conv-1',
    activeThreadId: null,
    activeTurnsByScope: {
      'conv-1::root': { lead: makeRunningTurn('conv-1') },
      'conv-2::root': { worker: makeRunningTurn('conv-2', 'lead-code') },
    },
    managedHarnessesByConv: {},
    handoffsByConv: {},
    permissionsByConv: {
      'conv-2': [makePermissionTicket({ requestId: 'perm-c2', conversationId: 'conv-2', summary: 'Approve rm -rf tmp' })],
    },
    conversations: [
      { id: 'conv-1', title: 'Main Conv' } as never,
      { id: 'conv-2', title: 'Side Conv' } as never,
    ],
  });
  assert.equal(workbenchItems[0]?.conversationId, 'conv-2');
  assert.equal(workbenchItems[0]?.conversationTitle, 'Side Conv');
  assert.equal(workbenchItems[0]?.attentionState, 'needs_attention');
  assert.equal(workbenchItems[1]?.conversationId, 'conv-1');
  assert.equal(workbenchItems[2]?.conversationId, 'conv-2');
});

test('Alt+B / Cmd+Shift+B shortcut arming and editable/xterm/modal target guards', () => {
  assert.equal(isBackgroundTasksShortcutEvent({ key: 'b', code: 'KeyB', altKey: true }), true);
  assert.equal(isBackgroundTasksShortcutEvent({ key: '∫', code: 'KeyB', altKey: true }), true);
  assert.equal(isBackgroundTasksShortcutEvent({ key: 'B', code: 'KeyB', metaKey: true, shiftKey: true }), true);
  assert.equal(isBackgroundTasksShortcutEvent({ key: 'B', code: 'KeyB', ctrlKey: true, shiftKey: true }), true);
  assert.equal(isBackgroundTasksShortcutEvent({ key: 'b', code: 'KeyB', metaKey: true }), false);
  assert.equal(isBackgroundTasksShortcutEvent({ key: 'b', code: 'KeyB', altKey: true, isComposing: true }), false);
  assert.equal(isBackgroundTasksShortcutEvent({ key: 'b', code: 'KeyB', altKey: true, repeat: true }), false);

  assert.equal(isEditableKeyboardTarget({ tagName: 'INPUT' }), true);
  assert.equal(isEditableKeyboardTarget({ tagName: 'textarea' }), true);
  assert.equal(isEditableKeyboardTarget({ tagName: 'DIV', isContentEditable: true }), true);
  assert.equal(isEditableKeyboardTarget({ tagName: 'DIV', getAttribute: (n) => (n === 'contenteditable' ? '' : null) }), true);
  assert.equal(isEditableKeyboardTarget({ tagName: 'DIV', className: 'xterm-helper-textarea' }), true);
  assert.equal(isEditableKeyboardTarget({ tagName: 'DIV', closest: (sel) => (sel.includes('.xterm') ? {} : null) }), true);
  assert.equal(isEditableKeyboardTarget({ tagName: 'DIV', closest: (sel) => (sel.includes('.mbot-modal-scrim') ? {} : null) }), true);
  assert.equal(isEditableKeyboardTarget({ tagName: 'BUTTON', className: 'mbot-btn', closest: () => null }), false);

  assert.equal(shouldArmBackgroundTasksShortcut({ taskCount: 0, activeTarget: { tagName: 'BODY' } }), false);
  assert.equal(shouldArmBackgroundTasksShortcut({ taskCount: 2, activeTarget: { tagName: 'INPUT' } }), false);
  assert.equal(shouldArmBackgroundTasksShortcut({ taskCount: 2, activeTarget: { tagName: 'DIV', className: 'xterm' } }), false);
  assert.equal(shouldArmBackgroundTasksShortcut({ taskCount: 2, activeTarget: { tagName: 'BODY' }, hasActiveModal: true }), false);
  assert.equal(shouldArmBackgroundTasksShortcut({ taskCount: 2, activeTarget: { tagName: 'BODY' }, hasActiveModal: false }), true);
});

test('SSR renders RightSidebarBtwTab & WorkspaceHubPane dual-card attributes cleanly', async () => {
  ensureTsxHooks();
  const [{ createElement }, { renderToStaticMarkup }, { WorkspaceHubPane }, { RightSidebarBtwTab }] = await Promise.all([
    import('react'),
    import('react-dom/server'),
    import('../src/features/workspace-hub/WorkspaceHubPane.tsx'),
    import('../src/features/workspace-hub/RightSidebarBtwTab.tsx'),
  ]);

  resetWorkspaceHubState();
  openRightSidebarTab('btw');

  const hubHtml = renderToStaticMarkup(createElement(WorkspaceHubPane, { conversationId: 'conv-t145' }));
  assert.match(hubHtml, /data-split-card="active"/);
  assert.match(hubHtml, /data-active-tab="btw"/);
  assert.match(hubHtml, /data-btw-card="active"/);

  const btwHtml = renderToStaticMarkup(
    createElement(RightSidebarBtwTab, { active: true, conversationId: 'conv-t145', baseUrl: 'http://127.0.0.1:4310' }),
  );
  assert.match(btwHtml, /data-btw-card="active"/);
  resetWorkspaceHubState();
});

test('CSS and TSX contracts: epitaxy pulse/sweep, dual 12px cards, mobile full-bleed revert, zero blur, and budgets', () => {
  const tokensCss = fs.readFileSync(path.join(WEB_UI_ROOT, 'src/styles/tokens.css'), 'utf8');
  const liveCss = fs.readFileSync(path.join(WEB_UI_ROOT, 'src/features/chat/liveRunningTasks.css'), 'utf8');
  const hubCss = fs.readFileSync(path.join(WEB_UI_ROOT, 'src/features/workspace-hub/workspaceHub.css'), 'utf8');
  const btwCss = fs.readFileSync(path.join(WEB_UI_ROOT, 'src/features/workspace-hub/rightSidebarBtw.css'), 'utf8');
  const appTsx = fs.readFileSync(path.join(WEB_UI_ROOT, 'src/App.tsx'), 'utf8');
  const indicatorTsx = fs.readFileSync(path.join(WEB_UI_ROOT, 'src/features/chat/LiveRunningTasksIndicator.tsx'), 'utf8');

  assert.match(liveCss, /@keyframes\s+mbot-epitaxy-pill-pulse[\s\S]*scale\(1\.05\)/);
  assert.match(liveCss, /\.mbot-epitaxy-pill-pulse[\s\S]*420ms/);
  assert.match(liveCss, /@keyframes\s+mbot-epitaxy-linear-sweep[\s\S]*translateX\(-100%\)[\s\S]*translateX\(350%\)/);
  assert.match(liveCss, /\.mbot-epitaxy-linear-sweep[\s\S]*1\.1s\s+linear\s+infinite/);
  assert.match(liveCss, /@media\s*\(prefers-reduced-motion:\s*reduce\)/);
  assert.match(liveCss, /\.mbot-live-tasks-header-btn--attention/);
  assert.match(liveCss, /background-color:\s*var\(--bg-elevated\)/);
  assert.match(liveCss, /box-shadow:\s*var\(--shadow-menu\)/);

  assert.match(appTsx, /data-split-cards=/);
  assert.match(appTsx, /<LiveRunningTasksHeaderTrigger/);
  assert.match(indicatorTsx, /mbot-epitaxy-pill-pulse/);
  assert.match(indicatorTsx, /mbot-epitaxy-linear-sweep/);
  assert.match(indicatorTsx, /shouldArmBackgroundTasksShortcut/);

  assert.match(hubCss, /@media\s*\(min-width:\s*769px\)/);
  assert.match(hubCss, /\.mbot-shell__workspace\[data-split-cards='active'\]/);
  assert.match(hubCss, /background-color:\s*var\(--bg-app\)/);
  assert.match(hubCss, /padding:\s*8px/);
  assert.match(hubCss, /gap:\s*8px/);
  assert.match(hubCss, /border-radius:\s*var\(--radius-card\)/);
  assert.match(hubCss, /\[data-tiles-moving='true'\]/);
  assert.match(hubCss, /var\(--motion-sheet\)\s+var\(--motion-ease-snap\)/);
  assert.match(hubCss, /@media\s*\(max-width:\s*768px\)[\s\S]*border-radius:\s*0/);
  assert.match(btwCss, /\.mbot-btw-panel\[data-btw-card='active'\]/);

  const definedTokens = new Set<string>();
  for (const m of tokensCss.matchAll(/(--[a-zA-Z0-9-]+)\s*:/g)) definedTokens.add(m[1]);

  for (const [name, css] of [
    ['liveRunningTasks.css', liveCss],
    ['workspaceHub.css', hubCss],
    ['rightSidebarBtw.css', btwCss],
  ] as const) {
    assert.equal(/backdrop-filter\s*:/.test(css), false, `${name} must not use backdrop-filter`);
    assert.equal(/-webkit-overflow-scrolling/.test(css), false, `${name} must not use -webkit-overflow-scrolling`);
    for (const m of css.matchAll(/var\(\s*(--[a-zA-Z0-9-]+)\s*\)/g)) {
      assert.ok(definedTokens.has(m[1]!), `${name} uses undefined CSS token ${m[1]}`);
    }
  }

  const ownedFiles = [
    'src/styles/tokens.css',
    'src/App.tsx',
    'src/features/chat/LiveRunningTasksIndicator.tsx',
    'src/features/chat/liveRunningTasksModel.ts',
    'src/features/chat/liveRunningTasks.css',
    'src/features/workspace-hub/WorkspaceHubPane.tsx',
    'src/features/workspace-hub/RightSidebarBtwTab.tsx',
    'src/features/workspace-hub/workspaceHub.css',
    'src/features/workspace-hub/rightSidebarBtw.css',
  ];
  const req = createRequire(path.join(WEB_UI_ROOT, 'package.json'));
  const tsMod = req('typescript') as typeof import('typescript');

  for (const rel of ownedFiles) {
    const text = fs.readFileSync(path.join(WEB_UI_ROOT, rel), 'utf8');
    const lines = text.split('\n').length;
    assert.ok(lines <= 500, `${rel} exceeded 500 lines (${lines})`);
    assert.equal(/\/Users\/[a-zA-Z0-9_-]+/.test(text), false, `${rel} must not contain machine-specific home paths`);
    if (rel.endsWith('.css')) continue;
    const sf = tsMod.createSourceFile(rel, text, tsMod.ScriptTarget.Latest, true);
    const visit = (node: import('typescript').Node): void => {
      if (
        tsMod.isFunctionDeclaration(node) ||
        tsMod.isFunctionExpression(node) ||
        tsMod.isArrowFunction(node) ||
        tsMod.isMethodDeclaration(node)
      ) {
        const start = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
        const end = sf.getLineAndCharacterOfPosition(node.getEnd()).line + 1;
        assert.ok(end - start + 1 <= 50, `${rel} function at L${start} has ${end - start + 1} lines (> 50)`);
      }
      tsMod.forEachChild(node, visit);
    };
    visit(sf);
  }
});
