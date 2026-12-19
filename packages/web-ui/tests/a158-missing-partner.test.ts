/**
 * Purpose: Regression and SSR verification tests for A-158/E-485 missing-partner upstream flows.
 * Context: Verifies unregistered/deleted/unloaded partner IDs never leak into history, live, or thread headers while preserving real ID-equal names and routing fields.
 * Exports/Usage: Executed via `node --test --test-timeout=60000 packages/web-ui/tests/a158-missing-partner.test.ts`.
 * Prerequisites: node:test, node:assert/strict, node:fs, node:module, node:path, node:url, typescript, react, react-dom/server.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { i18n, initUiI18n } from '../src/i18n/index.ts';
import type {
  ActivePartnerTurn,
  ChatMessageRecord,
  NormalizedToolCall,
  PermissionTicketRecord,
  RegisteredPartnerRecord,
  TaskHandoffRecord,
  TopicThreadRecord,
} from '../src/types/index.ts';
import { toScopeKey } from '../src/types/index.ts';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const WEB_UI_ROOT = path.resolve(TEST_DIR, '..');
const WEB_UI_SRC = path.join(WEB_UI_ROOT, 'src');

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

function makePartner(partnerId: string, name: string): RegisteredPartnerRecord {
  return {
    partnerId,
    name,
    description: '',
    defaultHarness: 'agy',
    modelTier: 'pro',
    allowedTools: [],
    skills: [],
    mcpServers: [],
    runtimeEpochSha256: 'sha',
    updatedAt: '2026-12-19T00:00:00.000Z',
  };
}

function makeMessage(overrides: Partial<ChatMessageRecord> = {}): ChatMessageRecord {
  return {
    rowId: 1,
    id: 'msg-mp-1',
    streamSeq: 1,
    conversationId: 'conv-mp',
    threadId: null,
    senderKind: 'partner',
    senderId: 'deleted-ghost-bot',
    content: 'History payload',
    mentions: ['lead-code'],
    createdAt: '2026-12-19T10:00:00.000Z',
    ...overrides,
  };
}

function makeTurn(overrides: Partial<ActivePartnerTurn> = {}): ActivePartnerTurn {
  const call: NormalizedToolCall = {
    toolCallId: 'tc-mp-1',
    canonicalName: 'read_file',
    kind: 'native',
    toolName: 'read_file',
    arguments: { path: 'src/index.ts' },
    status: 'running',
  };
  return {
    turnId: 'turn-mp-1',
    conversationId: 'conv-mp',
    threadId: null,
    partnerId: 'unloaded-live-bot',
    daemonSessionId: 'ds-mp-1',
    status: 'running',
    textBuffer: 'Inspecting files...',
    thinkingBuffer: 'Checking state',
    toolCalls: { [call.toolCallId]: call },
    toolCallOrder: [call.toolCallId],
    segments: [
      { kind: 'thinking', text: 'Checking state', startedAt: '2026-12-19T10:00:00.000Z', updatedAt: '2026-12-19T10:00:01.000Z' },
      { kind: 'tools', callIds: [call.toolCallId], startedAt: '2026-12-19T10:00:01.000Z', updatedAt: '2026-12-19T10:00:02.000Z' },
      { kind: 'text', text: 'Inspecting files...', startedAt: '2026-12-19T10:00:02.000Z', updatedAt: '2026-12-19T10:00:03.000Z' },
    ],
    startedAt: '2026-12-19T10:00:00.000Z',
    updatedAt: '2026-12-19T10:00:03.000Z',
    ...overrides,
  };
}

function makeTicket(overrides: Partial<PermissionTicketRecord> = {}): PermissionTicketRecord {
  return {
    requestId: 'req-mp-1',
    daemonSessionId: 'ds-mp-1',
    conversationId: 'conv-mp',
    threadId: null,
    partnerId: 'unloaded-perm-bot',
    toolName: 'run_command',
    summary: 'Execute test suite',
    options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
    status: 'pending',
    createdAt: '2026-12-19T10:00:02.000Z',
    ...overrides,
  };
}

test('scopeStreamModel.resolveSenderLabelFromMap eliminates raw ID fallbacks in missing/blank/user/prototype cases while preserving equal & remote names', async (t) => {
  initUiI18n();
  const prevLang = i18n.language;
  t.after(async () => {
    await i18n.changeLanguage(prevLang);
  });

  const { resolveSenderLabelFromMap } = await import('../src/features/chat/scopeStreamModel.ts');

  await i18n.changeLanguage('en-US');
  assert.equal(resolveSenderLabelFromMap(makeMessage({ senderId: 'deleted-ghost-bot' }), {}), 'Partner');
  assert.equal(resolveSenderLabelFromMap(makeMessage({ senderId: 'blank-bot' }), { 'blank-bot': '   ' }), 'Partner');
  assert.equal(resolveSenderLabelFromMap(makeMessage({ senderId: 'toString' }), {}), 'Partner');
  assert.equal(resolveSenderLabelFromMap(makeMessage({ senderId: 'architect' }), { architect: 'architect' }), 'architect');
  assert.equal(resolveSenderLabelFromMap(makeMessage({ senderId: 'lead-code' }), { 'lead-code': 'Lead Code' }), 'Lead Code');
  assert.equal(resolveSenderLabelFromMap(makeMessage({ senderKind: 'user', senderId: 'user-raw-99' }), {}), 'You');
  assert.equal(
    resolveSenderLabelFromMap(
      makeMessage({
        senderKind: 'user',
        senderId: 'human:node_alice',
        meta: { actor: { actorKind: 'human', displayName: 'Alice', isLocalHost: false } },
      }),
      {},
    ),
    'Alice',
  );
  assert.equal(resolveSenderLabelFromMap(makeMessage({ senderKind: 'system', senderId: 'sys-raw' }), {}), 'System');

  await i18n.changeLanguage('zh-CN');
  assert.equal(resolveSenderLabelFromMap(makeMessage({ senderId: 'deleted-ghost-bot' }), {}), '伙伴');
  assert.equal(resolveSenderLabelFromMap(makeMessage({ senderKind: 'user', senderId: 'user-raw-99' }), {}), '你');
  assert.equal(resolveSenderLabelFromMap(makeMessage({ senderKind: 'system', senderId: 'sys-raw' }), {}), '系统');
});

test('ChatVirtualRowView upstream history and live paths never leak missing partnerIds into headers or inline permission bars', async (t) => {
  ensureTsxHooks();
  initUiI18n();
  const prevLang = i18n.language;
  t.after(async () => {
    await i18n.changeLanguage(prevLang);
  });

  const [{ createElement }, { renderToStaticMarkup }, { ChatVirtualRowView }] = await Promise.all([
    import('react'),
    import('react-dom/server'),
    import('../src/features/chat/ChatVirtualRowView.tsx'),
  ]);

  await i18n.changeLanguage('en-US');

  // 1. History message row with missing partner in partnerNames
  const histMsg = makeMessage({ id: 'msg-hist-missing', senderId: 'deleted-hist-bot' });
  const histHtml = renderToStaticMarkup(createElement(ChatVirtualRowView, {
    row: {
      kind: 'message',
      key: 'm-1',
      messageId: histMsg.id, replyCount: 0,
      entry: { kind: 'message', key: 'm-1', timestamp: histMsg.createdAt, message: histMsg, isMidTurnSteer: false },
      estimateHeight: 90,
    },
    conversationId: 'conv-mp',
    normalizedThreadId: null,
    compact: false,
    emptyText: '',
    isDedicatedPartner: false,
    highlightedMsgId: null,
    partnerNames: {},
    scopePermissions: [],
    scopeHandoffs: [],
  }));
  assert.match(histHtml, /<span class="mbot-msg-sender">Partner<\/span>/);
  assert.equal(histHtml.includes('deleted-hist-bot'), false, 'Missing history partnerId must not appear in rendered row');
  assert.ok(histHtml.includes('data-message-id="msg-hist-missing"'), 'Message routing key must be preserved');

  // 2. active_turn_process_bar with missing partner
  const processBarTurn = makeTurn({ partnerId: 'unloaded-bar-bot' });
  const processBarHtml = renderToStaticMarkup(createElement(ChatVirtualRowView, {
    row: {
      kind: 'active_turn_process_bar',
      key: 'bar-1',
      turn: processBarTurn,
      isFirstInTurn: true,
      isContinuationSlice: false,
      expanded: false,
      estimateHeight: 56,
    },
    conversationId: 'conv-mp',
    normalizedThreadId: null,
    compact: false,
    emptyText: '',
    isDedicatedPartner: false,
    highlightedMsgId: null,
    partnerNames: {},
    scopePermissions: [],
    scopeHandoffs: [],
  }));
  assert.match(processBarHtml, /<span class="mbot-msg-sender">Partner<\/span>/);
  assert.equal(processBarHtml.includes('unloaded-bar-bot'), false, 'active_turn_process_bar must not leak missing partnerId');

  // 3. active_turn_segment with missing partner + matched permission bar
  const segTurn = makeTurn({ partnerId: 'unloaded-seg-bot', daemonSessionId: 'ds-seg-1' });
  const segTicket = makeTicket({ requestId: 'req-seg-1', partnerId: 'unloaded-seg-bot', daemonSessionId: 'ds-seg-1' });
  const segHtml = renderToStaticMarkup(createElement(ChatVirtualRowView, {
    row: {
      kind: 'active_turn_segment',
      key: 'seg-1',
      turn: segTurn,
      segment: segTurn.segments![1],
      segmentIndex: 1,
      isFirstInTurn: true,
      isContinuationSlice: false,
      isLastInTurn: false,
      hasLaterToolsInTurn: true,
      flatTools: true,
      estimateHeight: 56,
    },
    conversationId: 'conv-mp',
    normalizedThreadId: null,
    compact: false,
    emptyText: '',
    isDedicatedPartner: false,
    highlightedMsgId: null,
    partnerNames: {},
    scopePermissions: [segTicket],
    scopeHandoffs: [],
  }));
  assert.match(segHtml, /<span class="mbot-msg-sender">Partner<\/span>/);
  assert.equal(segHtml.includes('unloaded-seg-bot'), false, 'active_turn_segment must not leak missing partnerId');

  // 4. active_turn_footer with missing partner + unmatched permission bar
  const footerTurn = makeTurn({ partnerId: 'unloaded-footer-bot', daemonSessionId: 'ds-foot-1' });
  const footerTicket = makeTicket({ requestId: 'req-foot-1', partnerId: 'unloaded-footer-bot', daemonSessionId: 'ds-foot-1' });
  const footerHtml = renderToStaticMarkup(createElement(ChatVirtualRowView, {
    row: { kind: 'active_turn_footer', key: 'foot-1', turn: footerTurn, processExpanded: false, estimateHeight: 90 },
    conversationId: 'conv-mp',
    normalizedThreadId: null,
    compact: false,
    emptyText: '',
    isDedicatedPartner: false,
    highlightedMsgId: null,
    partnerNames: {},
    scopePermissions: [footerTicket],
    scopeHandoffs: [],
  }));
  assert.ok(footerHtml.includes('Partner'), 'active_turn_footer permission bar should show generic Partner label');
  assert.equal(footerHtml.includes('unloaded-footer-bot'), false, 'active_turn_footer must not leak missing partnerId');

  // 5. active_turn_slice with missing partner
  const sliceTurn = makeTurn({ partnerId: 'unloaded-slice-bot', daemonSessionId: 'ds-slice-1' });
  const sliceHtml = renderToStaticMarkup(createElement(ChatVirtualRowView, {
    row: {
      kind: 'active_turn_slice',
      key: 'slice-1',
      entry: {
        kind: 'active_turn_slice',
        key: 'slice-1',
        timestamp: sliceTurn.startedAt,
        sliceIndex: 0,
        turn: sliceTurn,
        segments: sliceTurn.segments!,
        isFirstSlice: true,
        isLastSlice: true,
        hasLaterToolsInTurn: false,
        fallbackUnsegmented: false,
      },
      processExpanded: false,
      estimateHeight: 120,
    },
    conversationId: 'conv-mp',
    normalizedThreadId: null,
    compact: false,
    emptyText: '',
    isDedicatedPartner: false,
    highlightedMsgId: null,
    partnerNames: {},
    scopePermissions: [],
    scopeHandoffs: [],
  }));
  assert.match(sliceHtml, /<span class="mbot-msg-sender">Partner<\/span>/);
  assert.equal(sliceHtml.includes('unloaded-slice-bot'), false, 'active_turn_slice must not leak missing partnerId');

  // 6. permission_bar fallback row with missing partner (and zh-CN localization)
  await i18n.changeLanguage('zh-CN');
  const permTicket = makeTicket({ requestId: 'req-standalone', partnerId: 'unloaded-perm-bot' });
  const permHtml = renderToStaticMarkup(createElement(ChatVirtualRowView, {
    row: { kind: 'permission_bar', key: 'perm-1', ticket: permTicket, estimateHeight: 116 },
    conversationId: 'conv-mp',
    normalizedThreadId: null,
    compact: false,
    emptyText: '',
    isDedicatedPartner: false,
    highlightedMsgId: null,
    partnerNames: {},
    scopePermissions: [permTicket],
    scopeHandoffs: [],
  }));
  assert.ok(permHtml.includes('伙伴'), 'permission_bar should render localized generic fallback');
  assert.equal(permHtml.includes('unloaded-perm-bot'), false, 'permission_bar must not leak missing partnerId');

  // 7. Genuine display name equal to ID must still be preserved
  const equalTurn = makeTurn({ partnerId: 'architect' });
  const equalHtml = renderToStaticMarkup(createElement(ChatVirtualRowView, {
    row: {
      kind: 'active_turn_process_bar',
      key: 'bar-eq',
      turn: equalTurn,
      isFirstInTurn: true,
      isContinuationSlice: false,
      expanded: false,
      estimateHeight: 56,
    },
    conversationId: 'conv-mp',
    normalizedThreadId: null,
    compact: false,
    emptyText: '',
    isDedicatedPartner: false,
    highlightedMsgId: null,
    partnerNames: { architect: 'architect' },
    scopePermissions: [],
    scopeHandoffs: [],
  }));
  assert.match(equalHtml, /<span class="mbot-msg-sender">architect<\/span>/);
});

test('ScopeMessageStream renders missing-partner history and live rows without leaking raw partner IDs', async (t) => {
  ensureTsxHooks();
  initUiI18n();
  const prevLang = i18n.language;
  const [{ createElement }, { renderToStaticMarkup }, { daemonStore, getDaemonStoreNavCapability }, { ScopeMessageStream }] = await Promise.all([
    import('react'),
    import('react-dom/server'),
    import('../src/store/daemonStore.ts'),
    import('../src/features/chat/ScopeMessageStream.tsx'),
  ]);
  const cap = getDaemonStoreNavCapability(daemonStore);
  assert.ok(cap, 'Expected daemonStore nav capability');
  const prevState = daemonStore.getState();

  t.after(async () => {
    cap.setState(() => prevState);
    daemonStore.disconnectSse();
    await i18n.changeLanguage(prevLang);
  });

  await i18n.changeLanguage('en-US');
  const convId = 'conv-stream-mp';
  const scopeKey = toScopeKey(convId, null);
  const missingMsg = makeMessage({
    id: 'msg-stream-missing',
    conversationId: convId,
    senderId: 'deleted-stream-bot',
    content: 'Stream message from deleted partner',
  });
  const missingTurn = makeTurn({
    turnId: 'turn-stream-missing',
    conversationId: convId,
    partnerId: 'unloaded-stream-turn-bot',
  });

  cap.setState((prev) => ({
    ...prev,
    partners: [makePartner('architect', 'architect')],
    conversations: [{
      id: convId,
      kind: 'group',
      title: 'Missing Partner Check', replyMode: 'mentioned', keepAlive: true,
      cwd: '/tmp',
      members: [
        { conversationId: convId, partnerId: 'deleted-stream-bot', harness: 'agy', role: 'specialist', position: 0, lastSeenSeq: 0 },
        { conversationId: convId, partnerId: 'architect', harness: 'agy', role: 'lead', position: 1, lastSeenSeq: 0 },
      ],
      createdAt: '2026-12-19T10:00:00.000Z',
      updatedAt: '2026-12-19T10:00:00.000Z',
    }],
    messagesByScope: { [scopeKey]: [missingMsg] },
    activeTurnsByScope: { [scopeKey]: { [missingTurn.turnId]: missingTurn } },
  }));

  const html = renderToStaticMarkup(createElement(ScopeMessageStream, { conversationId: convId }));
  assert.ok(html.includes('Stream message from deleted partner'));
  assert.match(html, /<span class="mbot-msg-sender">Partner<\/span>/);
  assert.equal(html.includes('deleted-stream-bot'), false, 'ScopeMessageStream must not render deleted message partnerId');
  assert.equal(html.includes('unloaded-stream-turn-bot'), false, 'ScopeMessageStream must not render unloaded turn partnerId');
});

test('threadsCardsModel and ThreadDrawer/TaskHandoffCard eliminate missing-partner raw IDs while preserving equal & explicit names', async (t) => {
  ensureTsxHooks();
  initUiI18n();
  const prevLang = i18n.language;
  const [
    { createElement },
    { renderToStaticMarkup },
    { daemonStore, getDaemonStoreNavCapability },
    { resolvePartnerLabel, resolveSenderLabel },
    { ThreadDrawer },
    { TaskHandoffCard },
  ] = await Promise.all([
    import('react'),
    import('react-dom/server'),
    import('../src/store/daemonStore.ts'),
    import('../src/features/threads-cards/threadsCardsModel.ts'),
    import('../src/features/threads-cards/ThreadDrawer.tsx'),
    import('../src/features/threads-cards/TaskHandoffCard.tsx'),
  ]);
  const cap = getDaemonStoreNavCapability(daemonStore);
  assert.ok(cap, 'Expected daemonStore nav capability');
  const prevState = daemonStore.getState();

  t.after(async () => {
    cap.setState(() => prevState);
    daemonStore.disconnectSse();
    await i18n.changeLanguage(prevLang);
  });

  const partners = [
    makePartner('architect', 'architect'),
    makePartner('blank-thread-bot', '   '),
    makePartner('lead-code', 'Lead Code'),
  ];

  await i18n.changeLanguage('en-US');
  assert.equal(resolvePartnerLabel('deleted-thread-bot', partners), 'Partner');
  assert.equal(resolvePartnerLabel('blank-thread-bot', partners), 'Partner');
  assert.equal(resolvePartnerLabel('architect', partners), 'architect');
  assert.equal(resolvePartnerLabel('lead-code', partners), 'Lead Code');
  assert.equal(resolvePartnerLabel('deleted-thread-bot', partners, 'Explicit Label'), 'Explicit Label');
  assert.equal(resolveSenderLabel('partner', 'deleted-thread-bot', partners), 'Partner');
  assert.equal(resolveSenderLabel('user', 'user-raw-99', partners), 'Me');
  assert.equal(resolveSenderLabel('system', 'sys-raw', partners), 'System');

  await i18n.changeLanguage('zh-CN');
  assert.equal(resolvePartnerLabel('deleted-thread-bot', partners), '伙伴');
  assert.equal(resolveSenderLabel('partner', 'deleted-thread-bot', partners), '伙伴');
  assert.equal(resolveSenderLabel('user', 'user-raw-99', partners), '我');

  // ThreadDrawer SSR with missing root, reply, and live turn partnerIds
  await i18n.changeLanguage('en-US');
  const convId = 'conv-thread-mp';
  const threadId = 'th-mp-1';
  const rootId = 'msg-root-mp';
  const thread: TopicThreadRecord = {
    id: threadId,
    conversationId: convId,
    threadRootId: rootId,
    title: 'Thread missing partner check',
    createdAt: '2026-12-19T10:00:00.000Z',
    updatedAt: '2026-12-19T10:01:00.000Z',
  };
  const rootMsg = makeMessage({ id: rootId, conversationId: convId, senderId: 'missing-root-bot', content: 'Root prompt' });
  const replyMsg = makeMessage({ id: 'msg-reply-mp', conversationId: convId, threadId, senderId: 'missing-reply-bot', content: 'Thread reply' });
  const threadTurn = makeTurn({ turnId: 'turn-th-mp', conversationId: convId, threadId, partnerId: 'missing-turn-bot' });

  cap.setState((prev) => ({
    ...prev,
    partners: [makePartner('architect', 'architect')],
    threadsByConv: { ...prev.threadsByConv, [convId]: [thread] },
    messagesByScope: {
      ...prev.messagesByScope,
      [toScopeKey(convId, null)]: [rootMsg],
      [toScopeKey(convId, threadId)]: [replyMsg],
    },
    activeTurnsByScope: {
      ...prev.activeTurnsByScope,
      [toScopeKey(convId, threadId)]: { [threadTurn.turnId]: threadTurn },
    },
  }));

  const drawerHtml = renderToStaticMarkup(createElement(ThreadDrawer, {
    conversationId: convId,
    threadId,
    embedded: true,
  }));
  assert.ok(drawerHtml.includes('Root prompt'));
  assert.ok(drawerHtml.includes('Thread reply'));
  assert.ok(drawerHtml.includes('Partner'));
  assert.equal(drawerHtml.includes('missing-root-bot'), false, 'ThreadDrawer root snapshot must not leak missing partnerId');
  assert.equal(drawerHtml.includes('missing-reply-bot'), false, 'ThreadDrawer reply must not leak missing partnerId');
  assert.equal(drawerHtml.includes('missing-turn-bot'), false, 'ThreadDrawer live turn must not leak missing partnerId');

  // TaskHandoffCard SSR aria-label & visible text must not show missing partnerIds
  const handoff: TaskHandoffRecord = {
    handoffId: 'hoff-mp-1',
    conversationId: convId,
    threadId: null,
    fromPartnerId: 'missing-from-bot',
    toPartnerId: 'missing-to-bot',
    objective: 'Delegate task',
    deliveryMode: 'queue',
    status: 'running',
    createdAt: '2026-12-19T10:00:00.000Z',
    updatedAt: '2026-12-19T10:00:05.000Z',
  };
  const handoffHtml = renderToStaticMarkup(createElement(TaskHandoffCard, { handoff }));
  assert.match(handoffHtml, /aria-label="[^"]*Partner[^"]*Partner[^"]*"/);
  assert.equal(handoffHtml.includes('>missing-from-bot<'), false);
  assert.equal(handoffHtml.includes('>missing-to-bot<'), false);
});

test('All A-158 modified source files satisfy line, function length, CC<=10, erasableSyntaxOnly, and D7 hygiene budgets', () => {
  const targets = [
    { rel: 'features/chat/senderBadgeVisibility.ts', maxLines: 500 },
    { rel: 'features/chat/scopeStreamModel.ts', maxLines: 500 },
    { rel: 'features/chat/ChatVirtualRowView.tsx', maxLines: 500 },
    { rel: 'features/threads-cards/threadsCardsModel.ts', maxLines: 500 },
  ];

  const isFnNode = (n: ts.Node): boolean =>
    ts.isFunctionDeclaration(n) || ts.isFunctionExpression(n) || ts.isArrowFunction(n) || ts.isMethodDeclaration(n);
  const readFnName = (n: ts.Node): string | null => {
    if ((ts.isFunctionDeclaration(n) || ts.isMethodDeclaration(n)) && n.name) return n.name.getText();
    if (ts.isVariableDeclaration(n.parent) && ts.isIdentifier(n.parent.name)) return n.parent.name.text;
    return null;
  };
  const countCc = (fnNode: ts.Node): number => {
    let cc = 1;
    const visit = (n: ts.Node): void => {
      if (n !== fnNode && isFnNode(n)) return;
      if (
        ts.isIfStatement(n) || ts.isForStatement(n) || ts.isForInStatement(n) ||
        ts.isForOfStatement(n) || ts.isWhileStatement(n) || ts.isDoStatement(n) ||
        ts.isCaseClause(n) || ts.isConditionalExpression(n) || ts.isCatchClause(n)
      ) cc += 1;
      else if (
        ts.isBinaryExpression(n) &&
        (n.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken ||
          n.operatorToken.kind === ts.SyntaxKind.BarBarToken ||
          n.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken)
      ) cc += 1;
      ts.forEachChild(n, visit);
    };
    ts.forEachChild(fnNode, visit);
    return cc;
  };

  for (const target of targets) {
    const src = fs.readFileSync(path.join(WEB_UI_SRC, target.rel), 'utf8');
    const lines = src.split('\n').length - (src.endsWith('\n') ? 1 : 0);
    assert.ok(lines <= target.maxLines, `${target.rel} exceeds ${target.maxLines}L (${lines}L)`);
    assert.equal(src.includes(['', 'Users', ''].join('/')), false, `${target.rel} contains machine-specific path`);

    const sf = ts.createSourceFile(
      target.rel,
      src,
      ts.ScriptTarget.ES2022,
      true,
      target.rel.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
    );
    const check = (node: ts.Node): void => {
      assert.equal(ts.isEnumDeclaration(node), false, `${target.rel} uses forbidden TypeScript enum`);
      if (isFnNode(node)) {
        const name = readFnName(node);
        const start = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
        const end = sf.getLineAndCharacterOfPosition(node.getEnd()).line + 1;
        const fnLen = end - start + 1;
        const cc = countCc(node);
        assert.ok(fnLen <= 50, `${target.rel}:${start} (${name ?? 'anon'}) exceeds 50L (${fnLen}L)`);
        assert.ok(cc <= 10, `${target.rel}:${start} (${name ?? 'anon'}) exceeds CC<=10 (CC=${cc})`);
      }
      ts.forEachChild(node, check);
    };
    ts.forEachChild(sf, check);
  }
});
