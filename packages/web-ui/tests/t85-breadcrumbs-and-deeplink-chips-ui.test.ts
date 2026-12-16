/**
 * Purpose: Unit, SSR render, store/history integration, and AST/CSS-token/budget tests for Track T85 Part B & Part C.
 * Context: Verifies group workspace breadcrumb cleanup, GroupWorkspaceDirsSection, workbenchLinkChip parser/navigation, WorkbenchLinkChip in MarkdownContent, and ComposerLinkRefStrip in ComposerBar.
 * Exports/Usage: Executed via `node --test packages/web-ui/tests/t85-breadcrumbs-and-deeplink-chips-ui.test.ts`.
 * Prerequisites: node:test, node:assert/strict, node:fs, node:http, node:module, node:net, node:path, typescript, react, react-dom/server.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import { registerHooks } from 'node:module';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import type { ChatMessageRecord, ConversationRecord } from '../src/types/index.ts';
import { getPendingDeepLinkTarget, setPendingDeepLinkTarget } from '../src/utils/deepLinks.ts';
import {
  extractInternalWorkbenchLinks,
  navigateToWorkbenchLink,
  parseInternalWorkbenchLink,
  removeInternalWorkbenchLinkFromDraft,
} from '../src/utils/workbenchLinkChip.ts';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const WEB_UI_ROOT = path.resolve(TEST_DIR, '..');

class IdleEventSource {
  readonly url: string;
  readyState = 1;
  onopen: ((event: unknown) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  constructor(url: string) {
    this.url = url;
  }
  addEventListener(): void {}
  close(): void {
    this.readyState = 2;
  }
}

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

function makeConversation(overrides: Partial<ConversationRecord> = {}): ConversationRecord {
  const id = overrides.id ?? 'conv_15dbd8ac-4997-4435-8ea1-2c6f218545f';
  return {
    id,
    kind: 'group',
    title: 'MBot 核心开发群',
    replyMode: 'lead',
    cwd: `/data/mbot/workspaces/groups/${id}`,
    keepAlive: true,
    members: [
      { conversationId: id, partnerId: 'arch', harness: 'agy', role: 'lead', position: 0, lastSeenSeq: 0 },
    ],
    createdAt: '2026-12-10T08:00:00Z',
    updatedAt: '2026-12-10T08:00:00Z',
    ...overrides,
  };
}

function startMockServer(convs: ConversationRecord[]) {
  const server = http.createServer((req, res) => {
    const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
    res.setHeader('Content-Type', 'application/json');
    if (req.method === 'GET' && pathname === '/api/health') {
      res.end(JSON.stringify({ ok: true, data: { ok: true, keepDaemonAlive: true, activeSessions: 0, latestSeq: 1, partnerCount: 0 } }));
      return;
    }
    if (req.method === 'GET' && pathname === '/api/conversations') {
      res.end(JSON.stringify({ ok: true, data: convs }));
      return;
    }
    if (req.method === 'GET' && (pathname === '/api/partners' || pathname === '/api/permissions/pending' || pathname === '/api/routines' || pathname.endsWith('/threads') || pathname.endsWith('/handoffs'))) {
      res.end(JSON.stringify({ ok: true, data: [] }));
      return;
    }
    if (req.method === 'GET' && pathname.endsWith('/messages')) {
      res.end(JSON.stringify({ ok: true, data: { messages: [], hasMore: false, oldestRowId: null, newestRowId: null } }));
      return;
    }
    res.statusCode = 404;
    res.end(JSON.stringify({ ok: false, error: { code: 'NOT_FOUND', message: 'Not found' } }));
  });
  return server;
}

test('Part B: isDedicatedGroupWorkspacePath and ConversationRouteBreadcrumbs hide conv_xxx and display bound extraDirs', async () => {
  ensureTsxHooks();
  const [{ createElement }, { renderToStaticMarkup }, {
    ConversationRouteBreadcrumbs,
    isDedicatedGroupWorkspacePath,
    resolveProjectLabel,
  }] = await Promise.all([
    import('react'),
    import('react-dom/server'),
    import('../src/features/chat/ConversationRouteBreadcrumbs.tsx'),
  ]);

  assert.equal(isDedicatedGroupWorkspacePath('/var/lib/mbot/workspaces/groups/conv_15dbd8ac-4997'), true);
  assert.equal(isDedicatedGroupWorkspacePath('C:\\mbot\\workspaces\\groups\\conv_abc123\\'), true);
  assert.equal(isDedicatedGroupWorkspacePath('workspaces/groups/conv_xyz'), true);
  assert.equal(isDedicatedGroupWorkspacePath('/repo/multiagent-orchestration'), false);

  const emptyDedicated = makeConversation({ meta: {} });
  assert.deepEqual(resolveProjectLabel(emptyDedicated), { label: '', title: '' });
  const emptyHtml = renderToStaticMarkup(createElement(ConversationRouteBreadcrumbs, { conversation: emptyDedicated }));
  assert.equal(emptyHtml.includes('conv_15dbd8ac'), false);
  assert.equal(emptyHtml.includes('mbot-crumb--project'), false);

  const singleBound = makeConversation({ meta: { extraDirs: ['/repo/multiagent-orchestration'] } });
  assert.deepEqual(resolveProjectLabel(singleBound), {
    label: 'multiagent-orchestration',
    title: '/repo/multiagent-orchestration',
  });
  const singleHtml = renderToStaticMarkup(createElement(ConversationRouteBreadcrumbs, { conversation: singleBound }));
  assert.equal(singleHtml.includes('mbot-crumb--project'), true);
  assert.equal(singleHtml.includes('multiagent-orchestration'), true);
  assert.equal(singleHtml.includes('conv_15dbd8ac'), false);

  const multiBound = makeConversation({ meta: { extraDirs: ['/repo/multiagent-orchestration', '/repo/Aura'] } });
  assert.deepEqual(resolveProjectLabel(multiBound), {
    label: 'multiagent-orchestration +1',
    title: '/repo/multiagent-orchestration\n/repo/Aura',
  });
  const multiHtml = renderToStaticMarkup(createElement(ConversationRouteBreadcrumbs, { conversation: multiBound }));
  assert.equal(multiHtml.includes('multiagent-orchestration +1'), true);
  assert.equal(multiHtml.includes('title="/repo/multiagent-orchestration\n/repo/Aura"'), true);

  const dmConv = makeConversation({
    kind: 'dm',
    dedicatedPartnerId: 'arch',
    cwd: '/repo/should-be-hidden',
    meta: { extraDirs: ['/repo/Aura'] },
  });
  assert.deepEqual(resolveProjectLabel(dmConv), { label: '', title: '' });
  const dmHtml = renderToStaticMarkup(createElement(ConversationRouteBreadcrumbs, { conversation: dmConv }));
  assert.equal(dmHtml.includes('mbot-crumb--project'), false);
  assert.equal(dmHtml.includes('should-be-hidden'), false);

  const multiMemberGroup = makeConversation({
    kind: 'group',
    cwd: '/repo/multiagent-orchestration',
    meta: { extraDirs: ['/repo/multiagent-orchestration', '/repo/Aura'] },
    members: [
      { conversationId: 'conv_15dbd8ac-4997-4435-8ea1-2c6f2185545f', partnerId: 'arch', harness: 'agy', role: 'lead', position: 0, lastSeenSeq: 0 },
      { conversationId: 'conv_15dbd8ac-4997-4435-8ea1-2c6f2185545f', partnerId: 'aura', harness: 'agy', role: 'specialist', position: 1, lastSeenSeq: 0 },
    ],
  });
  assert.deepEqual(resolveProjectLabel(multiMemberGroup), { label: '', title: '' });
  const groupHtml = renderToStaticMarkup(createElement(ConversationRouteBreadcrumbs, { conversation: multiMemberGroup }));
  assert.equal(groupHtml.includes('mbot-crumb--project'), false);
});

test('Part B: GroupWorkspaceDirsSection omits dedicated cwd and keeps extraDirs editor', async () => {
  ensureTsxHooks();
  const [{ createElement }, { renderToStaticMarkup }, { GroupWorkspaceDirsSection }] = await Promise.all([
    import('react'),
    import('react-dom/server'),
    import('../src/features/chat/GroupWorkspaceDirsSection.tsx'),
  ]);

  const html = renderToStaticMarkup(
    createElement(GroupWorkspaceDirsSection, {
      conversationId: 'conv_t85',
      cwd: '/var/mbot/workspaces/groups/conv_t85',
      extraDirs: ['/repo/project-alpha'],
      copiedCwd: false,
      onCopyCwd: () => undefined,
      onSaveExtraDirs: () => undefined,
    }),
  );

  assert.equal(html.includes('group-settings-dedicated-cwd'), false);
  assert.equal(html.includes('群专属目录（主目录）'), false);
  assert.equal(html.includes('conv_t85'), false);
  assert.equal(html.includes('data-testid="group-settings-extra-dirs"'), true);
  assert.equal(html.includes('/repo/project-alpha'), true);
  assert.equal(html.includes('data-testid="group-settings-pick-extra-dir"'), true);
});

test('Part C: parseInternalWorkbenchLink, extractInternalWorkbenchLinks, removeInternalWorkbenchLinkFromDraft, and navigateToWorkbenchLink', () => {
  const convLink = parseInternalWorkbenchLink('http://127.0.0.1:42937/?conv=conv_1');
  assert.deepEqual(convLink, {
    href: 'http://127.0.0.1:42937/?conv=conv_1',
    convId: 'conv_1',
    msgId: null,
    threadId: null,
    processMsgId: null,
    subagentToolCallId: null,
    managedRunId: null,
    isCompanion: false,
    kindLabel: '会话',
  });

  const msgLink = parseInternalWorkbenchLink('https://mbot.local/?conv=conv_1&msg=msg_9&thread=th_2');
  assert.equal(msgLink?.kindLabel, '消息');
  assert.equal(msgLink?.msgId, 'msg_9');
  assert.equal(msgLink?.threadId, 'th_2');

  const processLink = parseInternalWorkbenchLink('/?conv=conv_1&process=msg_5');
  assert.equal(processLink?.kindLabel, '过程');
  assert.equal(processLink?.processMsgId, 'msg_5');

  const subagentLink = parseInternalWorkbenchLink('?conv=conv_1&subagent=tc_7');
  assert.equal(subagentLink?.kindLabel, '子代理');
  assert.equal(subagentLink?.subagentToolCallId, 'tc_7');

  const runLink = parseInternalWorkbenchLink('http://localhost:15173/?conv=conv_1&run=run_4');
  assert.equal(runLink?.kindLabel, '子代理');
  assert.equal(runLink?.managedRunId, 'run_4');

  const companionLink = parseInternalWorkbenchLink('/?conv=conv_1&subagent=companion');
  assert.equal(companionLink?.kindLabel, '伴生理解');
  assert.equal(companionLink?.isCompanion, true);

  assert.equal(parseInternalWorkbenchLink('https://example.com/docs'), null);
  assert.equal(parseInternalWorkbenchLink('javascript:alert(1)?conv=conv_1'), null);
  assert.equal(parseInternalWorkbenchLink('//evil.example/?conv=conv_1'), null);

  const draft = [
    '请查看 http://127.0.0.1:42937/?conv=conv_1&msg=msg_9.',
    '以及 [子代理结果](/?conv=conv_2&subagent=tc_7) 和重复 http://127.0.0.1:42937/?conv=conv_1&msg=msg_9,',
    '忽略代码里的 `http://127.0.0.1:42937/?conv=conv_ignored` 和外部 https://example.com。',
  ].join('\n');

  const extracted = extractInternalWorkbenchLinks(draft);
  assert.equal(extracted.length, 2);
  assert.equal(extracted[0]?.href, 'http://127.0.0.1:42937/?conv=conv_1&msg=msg_9');
  assert.equal(extracted[1]?.href, '/?conv=conv_2&subagent=tc_7');

  const afterRemoveBare = removeInternalWorkbenchLinkFromDraft(
    '第一行\nhttp://127.0.0.1:42937/?conv=conv_1&msg=msg_9\n第二行',
    'http://127.0.0.1:42937/?conv=conv_1&msg=msg_9',
  );
  assert.equal(afterRemoveBare, '第一行\n第二行');

  const afterRemoveMd = removeInternalWorkbenchLinkFromDraft(
    '请看 [子代理结果](/?conv=conv_2&subagent=tc_7) 详情',
    '/?conv=conv_2&subagent=tc_7',
  );
  assert.equal(afterRemoveMd, '请看 详情');

  const prevWindowDesc = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const pushedUrls: string[] = [];
  const dispatchedEvents: string[] = [];
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: {
      history: {
        pushState: (_state: unknown, _title: string, url: string) => {
          pushedUrls.push(url);
        },
      },
      dispatchEvent: (event: Event) => {
        dispatchedEvents.push(event.type);
        return true;
      },
    },
  });

  try {
    setPendingDeepLinkTarget(null);
    assert.ok(msgLink);
    navigateToWorkbenchLink(msgLink);
    assert.deepEqual(pushedUrls, ['?conv=conv_1&msg=msg_9&thread=th_2']);
    assert.deepEqual(dispatchedEvents, ['popstate']);
    assert.deepEqual(getPendingDeepLinkTarget(), {
      convId: 'conv_1',
      msgId: 'msg_9',
      threadId: 'th_2',
      subagentToolCallId: null,
      managedRunId: null,
      isCompanion: false,
    });
  } finally {
    setPendingDeepLinkTarget(null);
    if (prevWindowDesc) Object.defineProperty(globalThis, 'window', prevWindowDesc);
    else Reflect.deleteProperty(globalThis, 'window');
  }
});

test('Part C: MarkdownContent, MessageBubble, and ComposerBar render WorkbenchLinkChip and ComposerLinkRefStrip', async () => {
  ensureTsxHooks();
  const convA = makeConversation({ id: 'conv-alpha-1', title: '架构讨论群', cwd: '/repo/alpha' });
  const convB = makeConversation({ id: 'conv-beta-2', title: '联调测试群', cwd: '/repo/beta' });
  const server = startMockServer([convA, convB]);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const prevEsDesc = Object.getOwnPropertyDescriptor(globalThis, 'EventSource');
  Object.defineProperty(globalThis, 'EventSource', { value: IdleEventSource, configurable: true });

  try {
    const [
      { createElement },
      { renderToStaticMarkup },
      { daemonStore },
      { MarkdownContent },
      { MessageBubble },
      { ComposerLinkRefStrip },
      { ComposerBar },
    ] = await Promise.all([
      import('react'),
      import('react-dom/server'),
      import('../src/store/daemonStore.ts'),
      import('../src/features/chat/MarkdownContent.tsx'),
      import('../src/features/chat/MessageBubble.tsx'),
      import('../src/features/composer/ComposerLinkRefStrip.tsx'),
      import('../src/features/composer/ComposerBar.tsx'),
    ]);

    await daemonStore.setDaemonBaseUrl(baseUrl);
    try {
      const mdHtml = renderToStaticMarkup(
        createElement(MarkdownContent, {
          content: [
            '参考 http://127.0.0.1:42937/?conv=conv-alpha-1&msg=m123',
            '还有 [联调过程](/?conv=conv-beta-2&process=m456)',
            '以及外部 [Docs](https://example.com/docs)',
          ].join('\n\n'),
        }),
      );

      assert.equal(mdHtml.includes('data-workbench-link-chip=""'), true);
      assert.equal(mdHtml.includes('架构讨论群'), true);
      assert.equal(mdHtml.includes('>消息<'), true);
      assert.equal(mdHtml.includes('联调过程'), true);
      assert.equal(mdHtml.includes('>过程<'), true);
      assert.equal(mdHtml.includes('target="_blank"'), true);
      assert.equal(mdHtml.includes('https://example.com/docs'), true);
      assert.equal(mdHtml.includes('href="http://127.0.0.1:42937/?conv=conv-alpha-1&amp;msg=m123"'), false);

      const userMsg: ChatMessageRecord = {
        rowId: 1,
        id: 'u-msg-1',
        streamSeq: 1,
        conversationId: convA.id,
        threadId: null,
        senderKind: 'user',
        senderId: 'user',
        content: '请帮我核对 http://127.0.0.1:42937/?conv=conv-beta-2&subagent=tc_9',
        mentions: [],
        createdAt: '2026-12-10T08:05:00Z',
      };
      const userBubbleHtml = renderToStaticMarkup(
        createElement(MessageBubble, {
          message: userMsg,
          conversationId: convA.id,
          threadId: null,
          senderLabel: '用户',
        }),
      );
      assert.equal(userBubbleHtml.includes('data-workbench-link-chip=""'), true);
      assert.equal(userBubbleHtml.includes('联调测试群'), true);
      assert.equal(userBubbleHtml.includes('>子代理<'), true);

      const partnerMsg: ChatMessageRecord = {
        rowId: 2,
        id: 'p-msg-2',
        streamSeq: 2,
        conversationId: convA.id,
        threadId: null,
        senderKind: 'partner',
        senderId: 'arch',
        content: '已关联 [架构讨论](/?conv=conv-alpha-1&subagent=companion)',
        mentions: [],
        createdAt: '2026-12-10T08:06:00Z',
      };
      const partnerBubbleHtml = renderToStaticMarkup(
        createElement(MessageBubble, {
          message: partnerMsg,
          conversationId: convA.id,
          threadId: null,
          senderLabel: '架构师',
        }),
      );
      assert.equal(partnerBubbleHtml.includes('data-workbench-link-chip=""'), true);
      assert.equal(partnerBubbleHtml.includes('架构讨论'), true);
      assert.equal(partnerBubbleHtml.includes('>伴生理解<'), true);

      const emptyStripHtml = renderToStaticMarkup(
        createElement(ComposerLinkRefStrip, { draft: '普通文本没有内部链接', onRemoveLink: () => undefined }),
      );
      assert.equal(emptyStripHtml, '');

      daemonStore.setDraft(convA.id, null, '请先看 http://127.0.0.1:42937/?conv=conv-beta-2&msg=m99');
      const composerHtml = renderToStaticMarkup(
        createElement(ComposerBar, { conversationId: convA.id, threadId: null }),
      );
      assert.equal(composerHtml.includes('data-testid="composer-link-ref-strip"'), false);
      assert.equal(composerHtml.includes('data-testid="composer-link-ref-remove"'), false);
      assert.equal(composerHtml.includes('role="textbox"'), true);
      assert.equal(composerHtml.includes('mbot-composer-rich-editor'), true);
      assert.equal(composerHtml.includes('请先看'), true);
    } finally {
      daemonStore.setDraft(convA.id, null, '');
      daemonStore.disconnectSse();
    }
  } finally {
    if (prevEsDesc) Object.defineProperty(globalThis, 'EventSource', prevEsDesc);
    else Reflect.deleteProperty(globalThis, 'EventSource');
    server.closeAllConnections?.();
    await new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())));
  }
});

function countLines(text: string): number {
  const lines = text.split('\n');
  return text.endsWith('\n') ? lines.length - 1 : lines.length;
}

function calcCyclomaticComplexity(node: ts.Node): number {
  let cc = 1;
  const visit = (n: ts.Node): void => {
    if (
      ts.isIfStatement(n) || ts.isConditionalExpression(n) || ts.isWhileStatement(n) ||
      ts.isDoStatement(n) || ts.isForStatement(n) || ts.isForInStatement(n) || ts.isForOfStatement(n) ||
      ts.isCatchClause(n) || ts.isCaseClause(n)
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
    ts.forEachChild(n, visit);
  };
  ts.forEachChild(node, visit);
  return cc;
}

test('T85 owned non-test files satisfy <= 500L, <= 50L/fn, CC <= 10, erasableSyntaxOnly, valid CSS tokens, and zero /Users/ paths', () => {
  const ownedCodeFiles = [
    'src/features/chat/ConversationRouteBreadcrumbs.tsx',
    'src/features/chat/GroupWorkspaceDirsSection.tsx',
    'src/features/chat/MarkdownContent.tsx',
    'src/features/chat/WorkbenchLinkChip.tsx',
    'src/utils/workbenchLinkChip.ts',
    'src/features/composer/ComposerLinkRefStrip.tsx',
    'src/features/composer/ComposerBar.tsx',
  ];
  const forbiddenHomePrefix = `${path.sep}Users${path.sep}`;

  for (const rel of ownedCodeFiles) {
    const abs = path.join(WEB_UI_ROOT, rel);
    const src = fs.readFileSync(abs, 'utf8');
    const lines = countLines(src);
    assert.ok(lines <= 500, `${rel} must be <= 500 lines (got ${lines})`);
    assert.equal(src.includes(forbiddenHomePrefix), false, `${rel} must not contain machine-specific path`);

    const sf = ts.createSourceFile(abs, src, ts.ScriptTarget.Latest, true, rel.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
    const checkNode = (n: ts.Node): void => {
      assert.equal(ts.isEnumDeclaration(n), false, `${rel} must not contain TypeScript enum (erasableSyntaxOnly)`);
      if (ts.isFunctionDeclaration(n) && n.body) {
        const start = sf.getLineAndCharacterOfPosition(n.getStart(sf)).line;
        const end = sf.getLineAndCharacterOfPosition(n.getEnd()).line;
        const fnLines = end - start + 1;
        const fnName = n.name?.text ?? '<anonymous>';
        assert.ok(fnLines <= 50, `${rel}:${fnName} must be <= 50 lines (got ${fnLines})`);
        const cc = calcCyclomaticComplexity(n);
        assert.ok(cc <= 10, `${rel}:${fnName} must have CC <= 10 (got ${cc})`);
      }
      ts.forEachChild(n, checkNode);
    };
    ts.forEachChild(sf, checkNode);
  }

  const cssRel = 'src/features/chat/workbenchLinkChip.css';
  const cssSrc = fs.readFileSync(path.join(WEB_UI_ROOT, cssRel), 'utf8');
  assert.ok(countLines(cssSrc) <= 500, `${cssRel} must be <= 500 lines`);
  assert.equal(cssSrc.includes(forbiddenHomePrefix), false, `${cssRel} must not contain machine-specific path`);

  const tokensSrc = fs.readFileSync(path.join(WEB_UI_ROOT, 'src/styles/tokens.css'), 'utf8');
  const definedTokens = new Set(Array.from(tokensSrc.matchAll(/(--[a-zA-Z0-9-]+)\s*:/g), (m) => m[1]));
  for (const match of cssSrc.matchAll(/var\((--[a-zA-Z0-9-]+)\)/g)) {
    const token = match[1];
    assert.ok(definedTokens.has(token), `${cssRel} references undefined CSS token ${token}`);
  }
});
