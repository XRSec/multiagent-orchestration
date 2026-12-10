/**
 * Purpose: Unit, SSR, and AST budget tests for T43 unified deep links and AGY subagent live sync integration.
 * Context: Uses Node >= 22.18 registerHooks + React renderToStaticMarkup to verify deepLinks.ts, MessageActionBar, headers, and column views.
 * Exports/Usage: Executed via `node --test packages/web-ui/tests/t43-deep-links-and-subagent-sync.test.ts`.
 * Prerequisites: node:test, node:assert/strict, node:fs, node:module, node:path, node:url, typescript, react, react-dom/server.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import {
  buildConversationDeepLink,
  buildMessageDeepLink,
  buildSubagentDeepLink,
  clearPendingMessageTarget,
  clearPendingSubagentTarget,
  getPendingDeepLinkTarget,
  parseWorkbenchDeepLink,
  readConvIdFromSearch,
  setPendingDeepLinkTarget,
} from '../src/utils/deepLinks.ts';
import type { ChatMessageRecord, ConversationRecord, SubagentPaneEntry } from '../src/types/index.ts';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const WEB_UI_ROOT = path.resolve(TEST_DIR, '..');
const WEB_UI_SRC = path.resolve(WEB_UI_ROOT, 'src');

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

function makeMessage(overrides: Partial<ChatMessageRecord> & { id: string; senderKind: ChatMessageRecord['senderKind'] }): ChatMessageRecord {
  return {
    rowId: 1,
    streamSeq: 1,
    conversationId: 'conv-43',
    threadId: null,
    senderId: overrides.senderKind === 'user' ? 'user' : 'partner-1',
    content: 'Deep link test message body',
    mentions: [],
    createdAt: '2026-12-08T05:22:12.000Z',
    ...overrides,
  };
}

function makeConversation(id = 'conv-43'): ConversationRecord {
  return {
    id,
    kind: 'dm',
    title: '深链测试会话',
    replyMode: 'all',
    cwd: '/repo/mbot',
    keepAlive: true,
    members: [{ conversationId: id, partnerId: 'alpha', harness: 'agy', role: 'lead', position: 0, lastSeenSeq: 0 }],
    createdAt: '2026-12-08T05:00:00.000Z',
    updatedAt: '2026-12-08T05:00:00.000Z',
  };
}

test('Test 1: deepLinks.ts round-trip builders, parsers, target store, and conversationRowActions re-exports', async () => {
  ensureTsxHooks();
  const rowActions = await import('../src/features/sidebar/conversationRowActions.ts');
  assert.equal(rowActions.buildConversationDeepLink, buildConversationDeepLink);
  assert.equal(rowActions.readConvIdFromSearch, readConvIdFromSearch);

  const convUrl = buildConversationDeepLink('conv-1', 'http://localhost:5173', '/');
  assert.equal(convUrl, 'http://localhost:5173/?conv=conv-1');
  assert.equal(readConvIdFromSearch('?conv=conv-1'), 'conv-1');
  assert.deepEqual(parseWorkbenchDeepLink('?conv=conv-1'), {
    convId: 'conv-1',
    msgId: null,
    threadId: null,
    subagentToolCallId: null,
    managedRunId: null,
    isCompanion: false,
  });

  const msgUrl = buildMessageDeepLink({ conversationId: 'conv-1', messageId: 'msg-9' }, 'https://mbot.local', '/app');
  assert.equal(msgUrl, 'https://mbot.local/app?conv=conv-1&msg=msg-9');
  assert.deepEqual(parseWorkbenchDeepLink(new URL(msgUrl).search), {
    convId: 'conv-1',
    msgId: 'msg-9',
    threadId: null,
    subagentToolCallId: null,
    managedRunId: null,
    isCompanion: false,
  });

  const msgThreadUrl = buildMessageDeepLink(
    { conversationId: 'conv-1', messageId: 'msg-9', threadId: 'th-4' },
    'https://mbot.local',
    '/',
  );
  assert.equal(msgThreadUrl, 'https://mbot.local/?conv=conv-1&msg=msg-9&thread=th-4');
  assert.equal(parseWorkbenchDeepLink(new URL(msgThreadUrl).search).threadId, 'th-4');

  const toolCallUrl = buildSubagentDeepLink(
    { conversationId: 'conv-1', toolCallId: 'tc-77', threadId: 'th-2' },
    'https://mbot.local',
    '/',
  );
  assert.equal(toolCallUrl, 'https://mbot.local/?conv=conv-1&subagent=tc-77&thread=th-2');
  assert.deepEqual(parseWorkbenchDeepLink(new URL(toolCallUrl).search), {
    convId: 'conv-1',
    msgId: null,
    threadId: 'th-2',
    subagentToolCallId: 'tc-77',
    managedRunId: null,
    isCompanion: false,
  });

  const runUrl = buildSubagentDeepLink(
    { conversationId: 'conv-1', managedRunId: 'run-99', kind: 'managed-harness' },
    'https://mbot.local',
    '/',
  );
  assert.equal(runUrl, 'https://mbot.local/?conv=conv-1&run=run-99');
  assert.deepEqual(parseWorkbenchDeepLink(new URL(runUrl).search), {
    convId: 'conv-1',
    msgId: null,
    threadId: null,
    subagentToolCallId: null,
    managedRunId: 'run-99',
    isCompanion: false,
  });

  const companionUrl = buildSubagentDeepLink(
    { conversationId: 'conv-1', kind: 'companion' },
    'https://mbot.local',
    '/',
  );
  assert.equal(companionUrl, 'https://mbot.local/?conv=conv-1&subagent=companion');
  assert.deepEqual(parseWorkbenchDeepLink(new URL(companionUrl).search), {
    convId: 'conv-1',
    msgId: null,
    threadId: null,
    subagentToolCallId: null,
    managedRunId: null,
    isCompanion: true,
  });

  const parsedBoth = parseWorkbenchDeepLink('?conv=c1&msg=m1&subagent=tc-1');
  setPendingDeepLinkTarget(parsedBoth);
  assert.equal(getPendingDeepLinkTarget()?.msgId, 'm1');
  clearPendingMessageTarget('m1');
  assert.equal(getPendingDeepLinkTarget()?.msgId, null);
  assert.equal(getPendingDeepLinkTarget()?.subagentToolCallId, 'tc-1');
  clearPendingSubagentTarget();
  assert.equal(getPendingDeepLinkTarget(), null);
});

test('Test 2: SSR MessageActionBar renders compact inline primary icons and keeps secondary actions in overflow menu', async () => {
  ensureTsxHooks();
  const [{ createElement }, { renderToStaticMarkup }, { MessageActionBar }] = await Promise.all([
    import('react'),
    import('react-dom/server'),
    import('../src/features/chat/MessageActionBar.tsx'),
  ]);

  const userMsg = makeMessage({ id: 'msg-u1', senderKind: 'user' });
  const partnerMsg = makeMessage({ id: 'msg-p1', senderKind: 'partner' });
  const noop = () => {};

  const userHtml = renderToStaticMarkup(
    createElement(MessageActionBar, {
      message: userMsg,
      copySource: userMsg.content,
      conversationId: 'conv-43',
      threadId: null,
      hasThread: false,
      onStartEdit: noop,
      onOpenRewind: noop,
    }),
  );
  assert.match(userHtml, /data-testid="msg-action-copy"/);
  assert.match(userHtml, /data-testid="msg-action-quote"/);
  assert.match(userHtml, /data-testid="msg-action-edit"/);
  assert.match(userHtml, /data-testid="msg-action-more"/);
  assert.equal(userHtml.includes('data-testid="msg-action-rewind"'), false);
  assert.equal(userHtml.includes('data-testid="msg-action-fork"'), false);

  const partnerHtml = renderToStaticMarkup(
    createElement(MessageActionBar, {
      message: partnerMsg,
      copySource: partnerMsg.content,
      conversationId: 'conv-43',
      threadId: null,
      hasThread: false,
      onStartEdit: noop,
      onOpenRewind: noop,
    }),
  );
  assert.match(partnerHtml, /data-testid="msg-action-copy"/);
  assert.match(partnerHtml, /data-testid="msg-action-quote"/);
  assert.match(partnerHtml, /data-testid="msg-action-more"/);
  assert.equal(partnerHtml.includes('data-testid="msg-action-edit"'), false);
  assert.equal(partnerHtml.includes('data-testid="msg-action-fork"'), false);
});

test('Test 3: ConversationHeaderBar, ManagedHarnessColumnView, CompanionSubagentView expose copy-link controls and <=500L budgets', async () => {
  ensureTsxHooks();
  const [
    { createElement },
    { renderToStaticMarkup },
    { ConversationHeaderBar },
    { ManagedHarnessColumnView },
    { CompanionSubagentView },
    { daemonStore },
    { subagentRouteStore },
  ] = await Promise.all([
    import('react'),
    import('react-dom/server'),
    import('../src/features/chat/ConversationHeaderBar.tsx'),
    import('../src/features/subagent-columns/ManagedHarnessColumnView.tsx'),
    import('../src/features/subagent-columns/CompanionSubagentView.tsx'),
    import('../src/store/daemonStore.ts'),
    import('../src/store/subagentRouteStore.ts'),
  ]);

  const conv = makeConversation('conv-43');
  const paneEntry: SubagentPaneEntry = {
    paneId: 'managed:run-43',
    conversationId: conv.id,
    threadId: null,
    rootToolCallId: 'run-43',
    pathToolCallIds: ['run-43'],
    depth: 1,
    roleLabel: 'Worker',
    managedRunId: 'run-43',
    harness: 'agy',
    kind: 'managed',
  };

  subagentRouteStore.reset();
  daemonStore.clearSubagentPanes();
  const normalHeaderHtml = renderToStaticMarkup(createElement(ConversationHeaderBar, { conversation: conv }));
  assert.equal(normalHeaderHtml.includes('data-testid="header-copy-subagent-link"'), false);

  daemonStore.openSubagentPane(paneEntry);
  const subagentHeaderHtml = renderToStaticMarkup(createElement(ConversationHeaderBar, { conversation: conv }));
  assert.match(subagentHeaderHtml, /data-testid="header-copy-subagent-link"/);
  daemonStore.clearSubagentPanes();
  subagentRouteStore.reset();

  const managedColHtml = renderToStaticMarkup(
    createElement(ManagedHarnessColumnView, { entry: paneEntry, routeMode: false, onClose: () => {} }),
  );
  assert.match(managedColHtml, /data-testid="subagent-col-copy-link"/);

  const companionColHtml = renderToStaticMarkup(
    createElement(CompanionSubagentView, { conversationId: conv.id, routeMode: false, onClose: () => {} }),
  );
  assert.match(companionColHtml, /data-testid="subagent-col-copy-link"/);

  const headerSrc = fs.readFileSync(path.join(WEB_UI_SRC, 'features/chat/ConversationHeaderBar.tsx'), 'utf8');
  assert.match(headerSrc, /data-testid="more-menu-copy-subagent-link"/);
  assert.match(headerSrc, /data-testid="more-menu-copy-conv-link"/);

  const ownedFiles = [
    'src/utils/deepLinks.ts',
    'src/features/sidebar/conversationRowActions.ts',
    'src/features/chat/MessageActionBar.tsx',
    'src/features/chat/MessageBubble.tsx',
    'src/features/chat/ScopeMessageStream.tsx',
    'src/features/chat/ConversationHeaderBar.tsx',
    'src/features/chat/messageActionBar.css',
    'src/features/subagent-columns/ManagedHarnessColumnView.tsx',
    'src/features/subagent-columns/CompanionSubagentView.tsx',
    'src/App.tsx',
  ];
  for (const rel of ownedFiles) {
    const lineCount = fs.readFileSync(path.join(WEB_UI_ROOT, rel), 'utf8').split('\n').length;
    assert.ok(lineCount <= 500, `${rel} exceeded 500 lines (${lineCount})`);
  }
});

test('Test 4: useAgySubagentLiveSync.ts isAgySubagentCandidate and mergeAgyLiveSnapshot', async (t) => {
  ensureTsxHooks();
  const agySyncPath = path.join(WEB_UI_SRC, 'features/subagent-columns/useAgySubagentLiveSync.ts');
  if (!fs.existsSync(agySyncPath)) {
    t.skip('Lane 1 useAgySubagentLiveSync.ts not yet present in workspace');
    return;
  }
  const { isAgySubagentCandidate, mergeAgyLiveSnapshot } = await import(
    '../src/features/subagent-columns/useAgySubagentLiveSync.ts'
  );
  assert.equal(isAgySubagentCandidate({ status: 'running', harness: 'agy', toolCalls: [] }, null), true);
  assert.equal(
    isAgySubagentCandidate(
      { status: 'completed', finalOutput: 'done', toolCalls: [{ toolCallId: 'c1', toolName: 'bash', canonicalName: 'bash', kind: 'native', arguments: {}, status: 'completed' }] },
      { toolCallId: 't1', toolName: 'bash', canonicalName: 'bash', kind: 'native', status: 'completed', arguments: { command: 'claude -p hi' } },
    ),
    false,
  );
  const merged = mergeAgyLiveSnapshot(
    { status: 'running', prompt: 'Inspect', finalOutput: 'running', toolCalls: [] },
    {
      available: true,
      childConversationId: 'child-1',
      status: 'completed',
      isLikelyRunning: false,
      model: 'gemini-3-flash',
      thinking: 'Deep reasoning step',
      finalOutput: 'Full AGY report',
      toolCalls: [{ toolCallId: 'tc-1', toolName: 'read_file', canonicalName: 'read_file', kind: 'native', arguments: {}, status: 'completed' }],
    },
  );
  assert.equal(merged.status, 'completed');
  assert.equal(merged.finalOutput, 'Full AGY report');
  assert.equal(merged.thinking, 'Deep reasoning step');
  assert.equal(merged.toolCalls?.length, 1);
});


test('Test 5: SubagentColumnPane forwards historical messageId, parentExternalSessionId, and agyAccountId', async () => {
  ensureTsxHooks();
  const { extractTrajectoryRef } = await import('../src/features/chat/SettledExecutionSummary.tsx');
  const ref = extractTrajectoryRef({
    trajectoryRef: { harness: 'agy', externalSessionId: 'ext-old-16', agyAccountId: 'agy-acc-73' },
  });
  assert.deepEqual(ref, {
    harness: 'agy',
    externalSessionId: 'ext-old-16',
    agyAccountId: 'agy-acc-73',
  });

  const paneSrc = fs.readFileSync(path.join(WEB_UI_SRC, 'features/subagent-columns/SubagentColumnPane.tsx'), 'utf8');
  assert.match(paneSrc, /messageId:\s*parentMessage\?\.id\s*\?\?\s*entry\.messageId/);
  assert.match(paneSrc, /parentExternalSessionId:\s*parentRef\?\.harness === 'agy'\s*\?\s*parentRef\.externalSessionId/);
  assert.match(paneSrc, /agyAccountId:\s*parentRef\?\.agyAccountId/);
});
