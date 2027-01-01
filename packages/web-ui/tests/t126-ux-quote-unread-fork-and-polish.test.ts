/**
 * Purpose: Comprehensive unit, SSR, callback, and AST budget tests for T126 daily UX suite.
 * Context: Verifies file-line quotes, unread divider & jump pill, collapsed alert dot, effort quick control, link tooltips, and fork menus.
 * Exports/Usage: Executed via `node --import tsx --test packages/web-ui/tests/t126-ux-quote-unread-fork-and-polish.test.ts`.
 * Prerequisites: node:test, node:assert/strict, node:fs, node:module, node:path, typescript, react, react-dom/server.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { i18n } from '../src/i18n/index.ts';
import {
  buildFileLineQuote,
  formatQuoteLocationLabel,
  parseFileLineQuote,
  parseFileLineQuoteMeta,
  serializeFileLineQuote,
} from '../src/features/file-viewer/fileViewerLineQuote.ts';
import {
  addQuote,
  clearQuotes,
  consumeQuotes,
  formatQuotesPrefix,
  getComposerQuotes,
  removeQuote,
} from '../src/features/composer/composerQuoteStore.ts';
import {
  computeUnreadDividerState,
  formatUnreadCountDisplay,
} from '../src/features/chat/chatUnreadDivider.ts';
import {
  applyEffortDragDelta,
  DEFAULT_QUICK_EFFORT_LEVELS,
  stepEffortByDelta,
} from '../src/features/composer/effortQuickControl.ts';
import type { ChatMessageRecord, ConversationRecord } from '../src/types/index.ts';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const WEB_UI_ROOT = path.resolve(TEST_DIR, '..');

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

function makeMessage(id: string, streamSeq: number, senderKind: ChatMessageRecord['senderKind'] = 'partner'): ChatMessageRecord {
  return {
    rowId: streamSeq,
    id,
    streamSeq,
    conversationId: 'conv-t126',
    threadId: null,
    senderKind,
    senderId: senderKind === 'user' ? 'user' : 'alpha',
    content: `Message ${id}`,
    mentions: [],
    createdAt: '2026-12-12T10:00:00.000Z',
  };
}

function makeConversation(overrides?: Partial<ConversationRecord>): ConversationRecord {
  return {
    kind: 'group',
    id: 'conv-t126',
    title: 'T126 UX Suite',
    replyMode: 'mentioned',
    cwd: '/repo/mbot',
    keepAlive: true,
    members: [{ conversationId: 'conv-t126', partnerId: 'alpha', harness: 'agy', role: 'lead', position: 0, lastSeenSeq: 0 }],
    createdAt: '2026-12-12T10:00:00.000Z',
    updatedAt: '2026-12-12T10:05:00.000Z',
    ...overrides,
  };
}

test('T126-1: fileViewerLineQuote build/serialize/parse round-trips single, range, and backtick-containing snippets', () => {
  assert.equal(buildFileLineQuote({ path: '   ', startLine: 1 }), null);
  const single = buildFileLineQuote({ path: 'src/index.ts', startLine: 4, lines: ['a', 'b', 'c', 'const x = 4;', 'e'] });
  assert.deepEqual(single, { path: 'src/index.ts', startLine: 4, endLine: 4, language: 'ts', snippet: 'const x = 4;' });
  assert.equal(formatQuoteLocationLabel('src/index.ts', 4, 4), 'src/index.ts:L4');

  const swapped = buildFileLineQuote({
    path: 'packages/web-ui/src/App.tsx',
    startLine: 18,
    endLine: 10,
    language: 'TSX',
    snippet: 'const md = "```js\\ncode\\n```";',
  });
  assert.ok(swapped);
  assert.equal(swapped.startLine, 10);
  assert.equal(swapped.endLine, 18);
  assert.equal(swapped.language, 'tsx');

  const serialized = serializeFileLineQuote(swapped);
  assert.match(serialized, /^````tsx title="packages\/web-ui\/src\/App\.tsx:L10-L18"/);
  const parsed = parseFileLineQuote(serialized);
  assert.deepEqual(parsed, swapped);

  const commentMeta = parseFileLineQuoteMeta('ts', '// @quote src/demo.ts:L2-L5\nreturn 42;');
  assert.deepEqual(commentMeta, { path: 'src/demo.ts', startLine: 2, endLine: 5, language: 'ts', body: 'return 42;' });
});

test('T126-1: composerQuoteStore manages add, dedupe, remove, formatQuotesPrefix, consumeQuotes, and SSR chip/card rendering', async () => {
  ensureTsxHooks();
  clearQuotes();
  assert.equal(getComposerQuotes().length, 0);
  assert.equal(consumeQuotes().length, 0);
  assert.equal(removeQuote('missing'), false);

  const q1 = buildFileLineQuote({ path: 'src/foo.ts', startLine: 10, endLine: 12, language: 'ts', snippet: 'const a = 1;\nconst b = 2;\nconst c = 3;' })!;
  const added = addQuote(q1);
  assert.ok(added);
  assert.equal(addQuote(q1)?.id, added.id);
  assert.equal(getComposerQuotes().length, 1);

  const q2 = buildFileLineQuote({ path: 'src/bar.py', startLine: 5, language: 'python', snippet: 'print(1)' })!;
  const added2 = addQuote(q2)!;
  assert.equal(getComposerQuotes().length, 2);

  const prefix = formatQuotesPrefix(getComposerQuotes());
  assert.match(prefix, /title="src\/foo\.ts:L10-L12"/);
  assert.match(prefix, /title="src\/bar\.py:L5"/);

  const [{ createElement }, { renderToStaticMarkup }, { ComposerLinkRefStrip }, { MarkdownContent }] = await Promise.all([
    import('react'),
    import('react-dom/server'),
    import('../src/features/composer/ComposerLinkRefStrip.tsx'),
    import('../src/features/chat/MarkdownContent.tsx'),
  ]);

  const stripHtml = renderToStaticMarkup(createElement(ComposerLinkRefStrip, { draft: '', onRemoveLink: () => {} }));
  assert.match(stripHtml, /data-testid="composer-quote-chip"/);
  assert.match(stripHtml, /foo\.ts:L10-L12/);
  assert.match(stripHtml, /data-testid="composer-quote-ref-remove"/);

  assert.equal(removeQuote(added.id), true);
  assert.equal(getComposerQuotes().length, 1);
  const consumed = consumeQuotes();
  assert.equal(consumed.length, 1);
  assert.equal(consumed[0]?.id, added2.id);
  assert.equal(getComposerQuotes().length, 0);
  assert.equal(renderToStaticMarkup(createElement(ComposerLinkRefStrip, { draft: '', onRemoveLink: () => {} })), '');

  const cardHtml = renderToStaticMarkup(
    createElement(MarkdownContent, { content: `${serializeFileLineQuote(q1)}\n\n\`\`\`ts\nplain()\n\`\`\`` }),
  );
  assert.match(cardHtml, /data-testid="md-quote-code-card"/);
  assert.match(cardHtml, /data-testid="md-code-quote-badge"/);
  assert.match(cardHtml, /src\/foo\.ts:L10-L12/);
  assert.equal((cardHtml.match(/data-testid="md-code-quote-badge"/g) ?? []).length, 1);
});

test('T126-2: computeUnreadDividerState handles 0, 1..999, 1000+ (999+ cap), seq/id anchors, and bottom state', () => {
  const msgs = [makeMessage('m1', 1), makeMessage('m2', 2), makeMessage('m3', 3), makeMessage('m4', 4)];

  assert.deepEqual(computeUnreadDividerState(msgs, 0, false), {
    firstUnreadId: null,
    unreadCount: 0,
    showJumpToBottom: false,
    jumpLabel: '',
    dividerLabel: '',
  });
  assert.equal(computeUnreadDividerState(msgs, 4, false).unreadCount, 0);
  assert.equal(computeUnreadDividerState(msgs, 'missing-id', false).unreadCount, 0);

  const bySeq = computeUnreadDividerState(msgs, 1, false);
  assert.deepEqual(bySeq, {
    firstUnreadId: 'm2',
    unreadCount: 3,
    showJumpToBottom: true,
    jumpLabel: '回到底部 (+3)',
    dividerLabel: '以下为 3 条未读消息',
  });

  const byIdAtBottom = computeUnreadDividerState(msgs, 'm2', true);
  assert.deepEqual(byIdAtBottom, {
    firstUnreadId: 'm3',
    unreadCount: 2,
    showJumpToBottom: false,
    jumpLabel: '回到底部 (+2)',
    dividerLabel: '以下为 2 条未读消息',
  });

  const manyMsgs = Array.from({ length: 1206 }, (_, idx) => makeMessage(`m-${idx + 1}`, idx + 1));
  const capped = computeUnreadDividerState(manyMsgs, 1, false);
  assert.equal(capped.firstUnreadId, 'm-2');
  assert.equal(capped.unreadCount, 1205);
  assert.equal(capped.showJumpToBottom, true);
  assert.equal(capped.jumpLabel, '回到底部 (+999+)');
  assert.equal(capped.dividerLabel, '以下为 999+ 条未读消息');
  assert.equal(formatUnreadCountDisplay(999), '999');
  assert.equal(formatUnreadCountDisplay(1000), '999+');
});

test('T126-3: hasCollapsedSidebarAlert, stepEffortByDelta, and formatMarkdownLinkTooltip work accurately', async () => {
  ensureTsxHooks();
  const [{ createElement }, { renderToStaticMarkup }, { RightSidebarTabBar, hasCollapsedSidebarAlert }, { formatMarkdownLinkTooltip, MarkdownContent }, { daemonStore }] =
    await Promise.all([
      import('react'),
      import('react-dom/server'),
      import('../src/features/workspace-hub/RightSidebarTabBar.tsx'),
      import('../src/features/chat/MarkdownContent.tsx'),
      import('../src/store/daemonStore.ts'),
    ]);

  assert.equal(hasCollapsedSidebarAlert({}), false);
  assert.equal(hasCollapsedSidebarAlert({ unreadTerminal: 0, pendingApprovals: false, hasTurnDiff: false, activeBgTasks: 0 }), false);
  assert.equal(hasCollapsedSidebarAlert({ unreadTerminal: true }), true);
  assert.equal(hasCollapsedSidebarAlert({ pendingApprovals: 2 }), true);
  assert.equal(hasCollapsedSidebarAlert({ hasTurnDiff: true }), true);
  assert.equal(hasCollapsedSidebarAlert({ activeBgTasks: 1 }), true);

  const prevCollapsed = daemonStore.getState().sidebarCollapsed;
  if (!prevCollapsed) daemonStore.toggleSidebarCollapsed();
  try {
    const baseProps = {
      openTabs: ['files'] as const,
      activeTab: 'files' as const,
      maximized: true,
      runningTaskCount: 0,
      blackboardActiveCount: 0,
      onSelectTab: () => {},
      onToggleMaximize: () => {},
      onClosePanel: () => {},
    };
    const noAlertHtml = renderToStaticMarkup(createElement(RightSidebarTabBar, baseProps));
    assert.equal(noAlertHtml.includes('data-testid="collapsed-sidebar-alert-dot"'), false);

    const alertHtml = renderToStaticMarkup(createElement(RightSidebarTabBar, { ...baseProps, hasTurnDiff: true }));
    assert.match(alertHtml, /data-testid="collapsed-sidebar-alert-dot"/);
    assert.match(alertHtml, /有待处理提醒/);
  } finally {
    if (daemonStore.getState().sidebarCollapsed !== prevCollapsed) daemonStore.toggleSidebarCollapsed();
  }

  assert.equal(stepEffortByDelta('medium', 10, DEFAULT_QUICK_EFFORT_LEVELS), 'medium');
  assert.equal(stepEffortByDelta('medium', 16, DEFAULT_QUICK_EFFORT_LEVELS), 'high');
  assert.equal(stepEffortByDelta('low', 48, DEFAULT_QUICK_EFFORT_LEVELS), 'max');
  assert.equal(stepEffortByDelta('max', 100, DEFAULT_QUICK_EFFORT_LEVELS), 'max');
  assert.equal(stepEffortByDelta('low', -100, DEFAULT_QUICK_EFFORT_LEVELS), 'low');
  assert.equal(stepEffortByDelta('high', -20, DEFAULT_QUICK_EFFORT_LEVELS, { invert: true }), 'max');

  const d1 = applyEffortDragDelta({ currentEffort: 'low', pendingDelta: 0, delta: 10 });
  assert.deepEqual(d1, { effort: 'low', pendingDelta: 10 });
  const d2 = applyEffortDragDelta({ currentEffort: d1.effort, pendingDelta: d1.pendingDelta, delta: 8 });
  assert.deepEqual(d2, { effort: 'medium', pendingDelta: 2 });

  const safeTip = formatMarkdownLinkTooltip('https://github.com/org/repo?tab=issues');
  assert.match(safeTip, /github\.com/);
  assert.match(safeTip, /https:\/\/github\.com\/org\/repo\?tab=issues/);

  const punyTip = formatMarkdownLinkTooltip('https://xn--80ak6aa92e.com/signin');
  assert.match(punyTip, /Punycode/i);
  assert.match(punyTip, /xn--80ak6aa92e\.com/);

  const jsTip = formatMarkdownLinkTooltip('javascript:alert(1)');
  assert.match(jsTip, /非 HTTP\(S\)/);
  assert.match(jsTip, /javascript:/);

  const linkHtml = renderToStaticMarkup(createElement(MarkdownContent, { content: '[Repo](https://github.com/org/repo)' }));
  assert.match(linkHtml, /title="github\.com · https:\/\/github\.com\/org\/repo"/);
});

test('T126-4: Fork menu items render only when callbacks are provided and invoke callbacks cleanly', async () => {
  ensureTsxHooks();
  const [{ createElement }, { renderToStaticMarkup }, { MessageActionBar }, { ConversationRowMenuContent }] = await Promise.all([
    import('react'),
    import('react-dom/server'),
    import('../src/features/chat/MessageActionBar.tsx'),
    import('../src/features/sidebar/ConversationRowMenu.tsx'),
  ]);

  const msg = makeMessage('msg-fork-1', 5, 'partner');
  const noop = () => {};
  const withoutForkHtml = renderToStaticMarkup(
    createElement(MessageActionBar, {
      message: msg,
      copySource: msg.content,
      conversationId: 'conv-t126',
      threadId: null,
      hasThread: false,
      initialMoreOpen: true,
      onStartEdit: noop,
      onOpenRewind: noop,
    }),
  );
  assert.equal(withoutForkHtml.includes('data-testid="msg-action-fork-from-message"'), false);
  assert.match(withoutForkHtml, /data-testid="msg-action-fork"/);

  const withForkHtml = renderToStaticMarkup(
    createElement(MessageActionBar, {
      message: msg,
      copySource: msg.content,
      conversationId: 'conv-t126',
      threadId: null,
      hasThread: false,
      initialMoreOpen: true,
      onStartEdit: noop,
      onOpenRewind: noop,
      onForkFromMessage: () => {},
    }),
  );
  assert.match(withForkHtml, /data-testid="msg-action-fork-from-message"/);
  assert.match(withForkHtml, /从此处分叉新会话/);

  const groupMsgHtml = renderToStaticMarkup(
    createElement(MessageActionBar, {
      message: msg,
      copySource: msg.content,
      conversationId: 'conv-group-t126',
      threadId: null,
      hasThread: false,
      isGroup: true,
      initialMoreOpen: true,
      onStartEdit: noop,
      onOpenRewind: noop,
      onForkFromMessage: () => {},
    }),
  );
  assert.match(groupMsgHtml, /data-testid="msg-menu-copy-link"/);
  assert.equal(groupMsgHtml.includes('data-testid="msg-action-fork"'), false);
  assert.equal(groupMsgHtml.includes('data-testid="msg-action-fork-from-message"'), false);

  const conv = makeConversation();
  const baseMenuProps = {
    open: true,
    target: null,
    conversation: conv,
    pinned: false,
    knownProjects: [],
    onClose: noop,
    onTogglePin: noop,
    onToggleMuted: noop,
    onSetLabelColor: noop,
    onMoveToProject: noop,
    onExport: noop,
  };
  const convNoForkHtml = renderToStaticMarkup(createElement(ConversationRowMenuContent, { props: baseMenuProps }));
  assert.equal(convNoForkHtml.includes('data-testid="conv-menu-fork-btn"'), false);

  const convWithForkHtml = renderToStaticMarkup(
    createElement(ConversationRowMenuContent, {
      props: { ...baseMenuProps, conversation: { ...conv, kind: 'dm' }, onForkConversation: () => {} },
    }),
  );
  assert.match(convWithForkHtml, /data-testid="conv-menu-fork-btn"/);
  assert.match(convWithForkHtml, /分叉新会话/);

  const soloGroupWithForkHtml = renderToStaticMarkup(
    createElement(ConversationRowMenuContent, { props: { ...baseMenuProps, onForkConversation: () => {} } }),
  );
  assert.equal(soloGroupWithForkHtml.includes('data-testid="conv-menu-fork-btn"'), false);

  const groupConvWithForkHtml = renderToStaticMarkup(
    createElement(ConversationRowMenuContent, {
      props: {
        ...baseMenuProps,
        conversation: {
          ...conv,
          kind: 'group',
          members: [
            ...conv.members,
            { conversationId: conv.id, partnerId: 'beta', harness: 'claude-code', role: 'specialist', position: 1, lastSeenSeq: 0 },
          ],
        },
        onForkConversation: () => {},
      },
    }),
  );
  assert.equal(groupConvWithForkHtml.includes('data-testid="conv-menu-fork-btn"'), false);
});

test('T126-5: line count caps, AST <=50L function budgets, erasableSyntaxOnly, and UI contracts hold across all owned files', () => {
  const fileLineLimits: ReadonlyArray<readonly [string, number]> = [
    ['src/features/file-viewer/fileViewerLineQuote.ts', 140],
    ['src/features/file-viewer/FileViewerCodeView.tsx', 500],
    ['src/features/composer/composerQuoteStore.ts', 110],
    ['src/features/composer/ComposerLinkRefStrip.tsx', 500],
    ['src/features/composer/effortQuickControl.ts', 100],
    ['src/features/chat/chatUnreadDivider.ts', 120],
    ['src/features/chat/ScopeMessageStream.tsx', 430],
    ['src/features/chat/MarkdownContent.tsx', 420],
    ['src/features/chat/MessageActionBar.tsx', 500],
    ['src/features/workspace-hub/RightSidebarTabBar.tsx', 390],
    ['src/features/sidebar/ConversationRowMenu.tsx', 500],
  ];

  for (const [rel, maxLines] of fileLineLimits) {
    const abs = path.join(WEB_UI_ROOT, rel);
    const content = fs.readFileSync(abs, 'utf8');
    const lines = content.split(/\r?\n/);
    const count = content.endsWith('\n') ? lines.length - 1 : lines.length;
    assert.ok(count <= maxLines, `${rel} exceeded ${maxLines} lines (${count})`);
    assert.equal(content.includes('backdrop-filter: blur('), false, `${rel} has forbidden backdrop-filter: blur()`);
    assert.equal(content.includes('-webkit-overflow-scrolling'), false, `${rel} has forbidden -webkit-overflow-scrolling`);

    const sf = ts.createSourceFile(abs, content, ts.ScriptTarget.Latest, true, rel.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
    const visit = (node: ts.Node): void => {
      assert.equal(ts.isEnumDeclaration(node), false, `${rel} contains forbidden TS enum`);
      if (ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node)) {
        const start = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line;
        const end = sf.getLineAndCharacterOfPosition(node.getEnd()).line;
        assert.ok(end - start + 1 <= 50, `${rel}:${start + 1} function exceeded 50 lines (${end - start + 1})`);
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }

  const fvSrc = fs.readFileSync(path.join(WEB_UI_ROOT, 'src/features/file-viewer/FileViewerCodeView.tsx'), 'utf8');
  assert.match(fvSrc, /fileViewer\.code\.quoteToComposer/);
  assert.equal(i18n.t('routines:fileViewer.code.quoteToComposer'), '引用到输入框');
  assert.match(fvSrc, /fv-quote-to-composer-btn/);

  const streamSrc = fs.readFileSync(path.join(WEB_UI_ROOT, 'src/features/chat/ScopeMessageStream.tsx'), 'utf8');
  assert.match(streamSrc, /computeUnreadDividerState/);
  assert.match(streamSrc, /chat-unread-divider/);
  assert.match(streamSrc, /chat-unread-jump-label/);
});
