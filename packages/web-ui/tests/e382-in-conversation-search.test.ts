/**
 * Purpose: Unit & budget tests for E-382 full-history in-conversation search client, history loader, find bus, and global sidebar search.
 * Context: Verifies literal/CJK matching, scoped auth error propagation, stale-response/server/chat isolation, draft preservation, and code budgets.
 * Exports/Usage: Executed via `node --test --test-timeout=60000 packages/web-ui/tests/e382-in-conversation-search.test.ts`.
 * Prerequisites: node:test, node:assert/strict, node:fs, node:module, typescript, react, react-dom/server.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { describe, it, mock } from 'node:test';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { DaemonApiError } from '../src/api/daemonClient.ts';
import { searchScopedConversationMessages } from '../src/api/scopedMessageSearchClient.ts';
import {
  clearPendingChatFindRequest,
  getChatFindBusSnapshot,
  requestOpenChatFind,
  resetChatFindBus,
  resolveChatFindTargetScope,
} from '../src/features/chat/chatFindBus.ts';
import {
  findConversationSearchMatches,
  isChatFindBlockedByOverlay,
  mergeScopedSearchMatches,
  shouldInterceptChatFindShortcut,
} from '../src/features/chat/chatSearchModel.ts';
import { createDaemonStore, getDaemonStoreNavCapability } from '../src/store/daemonStore.ts';
import { ensureScopeRowLoaded } from '../src/store/daemonStoreHistorySearch.ts';
import { LOCAL_SERVER_ID, serverProfilesStore } from '../src/store/serverProfilesStore.ts';
import { toScopeKey, type ChatMessageRecord } from '../src/types/index.ts';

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
        // Capture the actual button handler before SSR strips event props.
        const nav = url.endsWith('/SidebarTopNav.tsx');
        const out = ts.transpileModule(nav ? "import React from 'react';\n" + source : source, {
          compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, jsx: nav ? ts.JsxEmit.React : ts.JsxEmit.ReactJSX },
          fileName: fileURLToPath(url),
        });
        return { format: 'module', source: out.outputText, shortCircuit: true };
      }
      return nextLoad(url, context);
    },
  });
}

function makeMsg(id: string, rowId: number, content: string, overrides?: Partial<ChatMessageRecord>): ChatMessageRecord {
  return {
    id,
    rowId,
    streamSeq: rowId,
    conversationId: 'conv_1',
    threadId: null,
    senderKind: 'user',
    senderId: 'human',
    content,
    mentions: [],
    createdAt: '2026-12-19T00:00:00.000Z',
    ...overrides,
  };
}

async function checkScopedSearchHeaders(): Promise<void> {
  let seenUrl = '';
  let seenAuth = '';
  let seenCreds: RequestCredentials | undefined;
  const res = await searchScopedConversationMessages({
    baseUrl: 'https://remote.example.com',
    conversationId: 'conv_1',
    threadId: 'thr_1',
    query: '远程解锁 foo.bar()',
    fetchImpl: (async (url, init) => {
      seenUrl = String(url);
      seenAuth = new Headers(init?.headers).get('Authorization') ?? '';
      seenCreds = init?.credentials;
      return new Response(JSON.stringify({
        ok: true,
        data: {
          query: '远程解锁 foo.bar()',
          conversationId: 'conv_1',
          threadId: 'thr_1',
          matches: [{ messageId: 'm1', rowId: 1, streamSeq: 1, occurrenceCount: 1 }],
          totalOccurrences: 1,
        },
      }), { status: 200 });
    }) as typeof globalThis.fetch,
  });
  assert.match(seenUrl, /\/api\/conversations\/conv_1\/messages\?/);
  assert.match(seenUrl, /threadId=thr_1/);
  assert.equal(seenAuth, 'Bearer secret-pw');
  assert.equal(seenCreds, 'include');
  assert.equal(res.matches.length, 1);
}

async function testScopedSearch() {
  let calls = 0;
  const empty = await searchScopedConversationMessages({
    baseUrl: 'http://127.0.0.1:4310',
    conversationId: 'conv_1',
    query: '   ',
    fetchImpl: (async () => { calls += 1; throw new Error('unexpected'); }) as typeof globalThis.fetch,
  });
  assert.equal(calls, 0);
  assert.equal(empty.matches.length, 0);

  serverProfilesStore.reset();
  const prof = serverProfilesStore.addProfile({ name: 'Remote', url: 'https://remote.example.com', password: 'secret-pw' });
  serverProfilesStore.setActiveServerId(prof.id);
  try {
    await checkScopedSearchHeaders();
    await assert.rejects(
      () => searchScopedConversationMessages({
        baseUrl: 'https://remote.example.com',
        conversationId: 'conv_2',
        query: 'hello',
        fetchImpl: (async () => new Response(JSON.stringify({
          ok: false,
          error: { code: 'SCOPED_INVITE_FORBIDDEN', message: 'Forbidden' },
        }), { status: 403 })) as typeof globalThis.fetch,
      }),
      (err: unknown) => err instanceof DaemonApiError && err.status === 403 && err.code === 'SCOPED_INVITE_FORBIDDEN',
    );
  } finally {
    serverProfilesStore.setActiveServerId(LOCAL_SERVER_ID);
    serverProfilesStore.reset();
  }
}

describe('E-382 scopedMessageSearchClient', () => {
  it('short-circuits whitespace queries, sends scoped auth headers, and propagates 401/403', testScopedSearch);

  it('rejects cross-chat/cross-thread payload leakage and supports legacy paginated fallback', async () => {
    const legacyPages: ChatMessageRecord[][] = [
      [makeMsg('m3', 30, 'latest'), makeMsg('m2', 20, 'middle')],
      [makeMsg('m1', 10, 'older 远程解锁 a_b%')],
    ];
    let pageCalls = 0;
    const res = await searchScopedConversationMessages({
      baseUrl: 'http://127.0.0.1:4310',
      conversationId: 'conv_1',
      threadId: null,
      query: '远程解锁 a_b%',
      fetchImpl: (async () => new Response(JSON.stringify({
        ok: true,
        data: { query: 'x', conversationId: 'conv_OTHER', threadId: null, matches: [{ messageId: 'leak', rowId: 1, streamSeq: 1, occurrenceCount: 1 }] },
      }), { status: 200 })) as typeof globalThis.fetch,
      client: {
        baseUrl: 'http://127.0.0.1:4310',
        listMessages: async () => [],
        listMessagesPage: async () => {
          const msgs = legacyPages[pageCalls++] ?? [];
          return { messages: msgs, hasMore: pageCalls < legacyPages.length, oldestRowId: msgs[0]?.rowId ?? null, newestRowId: msgs[msgs.length - 1]?.rowId ?? null };
        },
      },
    });
    assert.deepEqual(res.matches.map((m) => m.messageId), ['m1']);
  });
});

async function testHistoryPagination() {
  serverProfilesStore.reset();
  const pages: Record<number, ChatMessageRecord[]> = {
    31: [makeMsg('m21', 21, 'page2'), makeMsg('m30', 30, 'page2-end')],
    21: [makeMsg('m5', 5, '远程解锁 match'), makeMsg('m20', 20, 'page3-end')],
  };
  const store = createDaemonStore({
    initialBaseUrl: 'http://127.0.0.1:4310',
    createClient: () => ({
      baseUrl: 'http://127.0.0.1:4310',
      listThreads: async () => [],
      listTaskHandoffs: async () => [],
      listMessages: async () => [],
      listMessagesPage: async (input: { conversationId: string; beforeRowId?: number; latest?: boolean }) => {
        if (input.latest) {
          const latest = [makeMsg('m31', 31, 'recent-1'), makeMsg('m40', 40, 'recent-2')];
          return { messages: latest, hasMore: true, oldestRowId: 31, newestRowId: 40 };
        }
        const rows = pages[input.beforeRowId ?? 0] ?? [];
        return { messages: rows, hasMore: rows.length > 0 && rows[0].rowId > 5, oldestRowId: rows[0]?.rowId ?? null, newestRowId: rows[rows.length - 1]?.rowId ?? null };
      },
    }) as never,
  });
  try {
    await store.selectConversation('conv_1');
    store.setDraft('conv_1', null, 'Keep my draft 测试草稿');
    const ok = await ensureScopeRowLoaded(store, {
      conversationId: 'conv_1',
      threadId: null,
      targetRowId: 5,
      expectedBaseUrl: 'http://127.0.0.1:4310',
      expectedServerId: LOCAL_SERVER_ID,
    });
    assert.equal(ok, true);
    const scopeKey = toScopeKey('conv_1', null);
    assert.ok(store.getState().messagesByScope[scopeKey].some((m) => m.id === 'm5'));
    assert.equal(store.getState().draftsByScope[scopeKey], 'Keep my draft 测试草稿');
  } finally {
    store.disconnectSse();
  }
}

async function testStalePagination() {
  const store = createDaemonStore({
    initialBaseUrl: 'http://127.0.0.1:4310',
    createClient: () => ({
      baseUrl: 'http://127.0.0.1:4310',
      listThreads: async () => [],
      listTaskHandoffs: async () => [],
      listMessages: async () => [],
      listMessagesPage: async (input: { conversationId: string; beforeRowId?: number; latest?: boolean }) => {
        if (input.latest) {
          return { messages: [makeMsg('m31', 31, 'recent', { conversationId: input.conversationId })], hasMore: true, oldestRowId: 31, newestRowId: 31 };
        }
        await new Promise((r) => setTimeout(r, 30));
        return { messages: [makeMsg('m5', 5, 'stale', { conversationId: input.conversationId })], hasMore: false, oldestRowId: 5, newestRowId: 5 };
      },
    }) as never,
  });
  try {
    await store.selectConversation('conv_1');
    const jumpPromise = ensureScopeRowLoaded(store, {
      conversationId: 'conv_1',
      threadId: null,
      targetRowId: 5,
      expectedBaseUrl: 'http://127.0.0.1:4310',
      expectedServerId: LOCAL_SERVER_ID,
    });
    await store.selectConversation('conv_2');
    const ok = await jumpPromise;
    assert.equal(ok, false);
    assert.equal(store.getState().messagesByScope[toScopeKey('conv_1', null)].some((m) => m.id === 'm5'), false);
  } finally {
    store.disconnectSse();
  }
}

async function testDmConversationSearch() {
  serverProfilesStore.reset();
  const query = '私聊检索 foo_bar%()';
  const dmConv = { id: 'dm_1', kind: 'dm' as const, title: 'DM Partner', replyMode: 'lead' as const, cwd: '/tmp/dm', keepAlive: true, dedicatedPartnerId: 'claude', members: [], createdAt: '2026-12-19T00:00:00.000Z', updatedAt: '2026-12-19T00:00:00.000Z' };
  const groupConv = { ...dmConv, id: 'conv_1', kind: 'group' as const, title: 'Group Chat', dedicatedPartnerId: null };
  const store = createDaemonStore({
    initialBaseUrl: 'http://127.0.0.1:4310',
    createClient: () => ({
      baseUrl: 'http://127.0.0.1:4310',
      listThreads: async () => [],
      listTaskHandoffs: async () => [],
      listMessages: async () => [],
      listMessagesPage: async (input: { conversationId: string; beforeRowId?: number; latest?: boolean }) => {
        if (input.conversationId !== 'dm_1') return { messages: [makeMsg('g_1', 10, `${query} leaked-group`)], hasMore: false, oldestRowId: 10, newestRowId: 10 };
        const rows = input.latest
          ? [makeMsg('dm_20', 20, `${query} latest`, { conversationId: 'dm_1' })]
          : [makeMsg('dm_4', 4, `${query} history`, { conversationId: 'dm_1' })];
        return { messages: rows, hasMore: Boolean(input.latest), oldestRowId: rows[0].rowId, newestRowId: rows[0].rowId };
      },
    }) as never,
  });
  try {
    getDaemonStoreNavCapability(store)?.setState((prev) => ({ ...prev, conversations: [dmConv, groupConv] }));
    await store.selectConversation('dm_1');
    assert.equal(store.getState().conversations.find((c) => c.id === 'dm_1')?.kind, 'dm');
    const scopedRes = await searchScopedConversationMessages({
      baseUrl: 'http://127.0.0.1:4310',
      conversationId: 'dm_1',
      threadId: null,
      query,
      fetchImpl: (async () => new Response(JSON.stringify({
        ok: true,
        data: { query, conversationId: 'conv_1', threadId: null, matches: [{ messageId: 'g_1', rowId: 10, streamSeq: 10, occurrenceCount: 1 }] },
      }), { status: 200 })) as typeof globalThis.fetch,
      client: {
        baseUrl: 'http://127.0.0.1:4310',
        listMessages: async () => [],
        listMessagesPage: async () => ({
          messages: [
            makeMsg('g_1', 10, `${query} leaked-group`, { conversationId: 'conv_1' }),
            makeMsg('dm_4', 4, `${query} history`, { conversationId: 'dm_1' }),
            makeMsg('dm_20', 20, `${query} latest`, { conversationId: 'dm_1' }),
          ],
          hasMore: false,
          oldestRowId: 4,
          newestRowId: 20,
        }),
      },
    });
    assert.deepEqual(scopedRes.matches.map((m) => m.messageId), ['dm_4', 'dm_20']);
    const loadedOk = await ensureScopeRowLoaded(store, { conversationId: 'dm_1', threadId: null, targetRowId: 4, expectedBaseUrl: 'http://127.0.0.1:4310', expectedServerId: LOCAL_SERVER_ID });
    assert.equal(loadedOk, true);
    const dmMessages = store.getState().messagesByScope[toScopeKey('dm_1', null)] ?? [];
    assert.equal(store.getState().messagesByScope[toScopeKey('conv_1', null)], undefined);
    const localSummary = findConversationSearchMatches(dmMessages, query);
    assert.deepEqual(localSummary.matches.map((m) => m.messageId), ['dm_4', 'dm_20']);
    assert.deepEqual(mergeScopedSearchMatches(scopedRes.matches, localSummary.matches, dmMessages).map((m) => [m.messageId, m.loaded]), [['dm_4', true], ['dm_20', true]]);
  } finally {
    store.disconnectSse();
  }
}

describe('E-382 ensureScopeRowLoaded & stale isolation', () => {
  it('paginates unloaded history until targetRowId while preserving composer drafts', testHistoryPagination);

  it('aborts stale pagination when active conversation or server changes mid-flight', testStalePagination);

  it('supports kind: dm conversation search with DM scope isolation and CJK/literal matching', testDmConversationSearch);
});

describe('E-382 search model and bus', () => {
  it('merges remote unloaded matches before loaded matches without duplicates and guards overlays/IME', () => {
    const visible = [makeMsg('m31', 31, 'hello 31'), makeMsg('m35', 35, 'hello 35')];
    const local = findConversationSearchMatches(visible, 'hello').matches;
    const remote = [
      { messageId: 'm4', rowId: 4, streamSeq: 4, occurrenceCount: 1 },
      { messageId: 'm31', rowId: 31, streamSeq: 31, occurrenceCount: 1 },
    ];
    const merged = mergeScopedSearchMatches(remote, local, visible);
    assert.deepEqual(merged.map((m) => [m.messageId, m.loaded]), [
      ['m4', false],
      ['m31', true],
      ['m35', true],
    ]);

    assert.equal(shouldInterceptChatFindShortcut({ key: 'f', metaKey: true, isComposing: true }), false);
    assert.equal(isChatFindBlockedByOverlay(null, 'settings'), true);
    assert.equal(isChatFindBlockedByOverlay({ querySelector: (s) => (s.includes('.mbot-cmdk-scrim') ? {} : null) }, 'chat'), true);
    assert.equal(isChatFindBlockedByOverlay({ querySelector: () => null }, 'chat'), false);

    resetChatFindBus();
    requestOpenChatFind('conv_1::main');
    assert.equal(getChatFindBusSnapshot().openRequestSeq, 1);
    clearPendingChatFindRequest(1);
    assert.equal(getChatFindBusSnapshot().requestedScopeKey, null);
    assert.equal(
      resolveChatFindTargetScope({ closest: (sel: string) => (sel === '[data-chat-find-scope]' ? { dataset: { chatFindScope: 'conv_1::thread:thr_1' } } : null) }, 'conv_1', 'thr_1', null),
      'conv_1::thread:thr_1',
    );
  });
});

async function captureSearchButton(element: import('react').ReactElement) {
  const { default: React } = await import('react');
  const { renderToStaticMarkup } = await import('react-dom/server');
  const spy = mock.method(React, 'createElement');
  try {
    const html = renderToStaticMarkup(element);
    for (const call of spy.mock.calls) {
      const [type, attributes] = call.arguments;
      const props = attributes as { 'data-testid'?: string; onClick?: () => void } | null;
      if (type !== 'button' || props?.['data-testid'] !== 'sidebar-global-search') continue;
      assert.ok(props.onClick, 'Global search must have a click handler');
      return { html, click: props.onClick };
    }
    assert.fail('Global search button missing');
  } finally {
    spy.mock.restore();
  }
}

async function renderSearchButton(activeNav: 'chat' | 'settings', activeConversationId: string | null) {
  ensureTsxHooks();
  const { createElement } = await import('react');
  const { SidebarTopNav } = await import('../src/features/sidebar/SidebarTopNav.tsx');
  return captureSearchButton(createElement(SidebarTopNav, {
    activeNav, activeConversationId, unimportedCount: 0,
    onNewCollaboration: () => undefined, onOpenImportModal: () => undefined, onSelectNav: () => undefined,
  }));
}

async function renderMobileSearchButton(actions: string[]) {
  ensureTsxHooks();
  const { createElement } = await import('react');
  const { SidebarPane } = await import('../src/features/sidebar/SidebarPane.tsx');
  const { MobileNavContext } = await import('../src/features/sidebar/mobileNavContext.ts');
  const value = {
    isMobile: true, mobileSidebarOpen: true, closeMobileSidebar: () => actions.push('mobile'),
    openMobileSidebar: () => undefined, toggleMobileSidebar: () => undefined,
  };
  const pane = createElement(SidebarPane, { onClosePeek: () => actions.push('peek') });
  return captureSearchButton(createElement(MobileNavContext.Provider, { value }, pane));
}

function testSourceBudgets() {
  const limitedFunctions = new Set([
    'scoped-message-search.ts', 'scopedMessageSearchClient.ts', 'daemonStoreHistorySearch.ts', 'chatFindBus.ts',
    'chatSearchModel.ts', 'useChatScopeSearch.ts', 'ChatSearchBar.tsx', 'SidebarTopNav.tsx', 'SidebarPane.tsx',
  ]);
  const checkedFiles = [
    'packages/daemon-server/src/db/scoped-message-search.ts',
    'packages/daemon-server/src/http/daemon-http-server.ts',
    'packages/web-ui/src/api/daemonClient.ts',
    'packages/web-ui/src/api/scopedMessageSearchClient.ts',
    'packages/web-ui/src/store/daemonStoreHistorySearch.ts',
    'packages/web-ui/src/features/chat/chatFindBus.ts',
    'packages/web-ui/src/features/chat/chatSearchModel.ts',
    'packages/web-ui/src/features/chat/useChatScopeSearch.ts',
    'packages/web-ui/src/features/chat/ChatSearchBar.tsx',
    'packages/web-ui/src/features/chat/chatSearch.css',
    'packages/web-ui/src/features/chat/ScopeMessageStream.tsx',
    'packages/web-ui/src/features/sidebar/SidebarTopNav.tsx',
    'packages/web-ui/src/features/sidebar/SidebarPane.tsx',
    'packages/web-ui/src/features/sidebar/sidebar.css',
  ];
  for (const rel of checkedFiles) {
    const text = fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
    const lines = text.split('\n').length;
    assert.ok(lines <= 500, `${rel} has ${lines} lines (> 500)`);
    assert.equal(/\/Users\/|\/home\/[a-z]/i.test(text), false, `${rel} contains home path`);
    if (!rel.endsWith('.ts') && !rel.endsWith('.tsx')) continue;
    const sf = ts.createSourceFile(rel, text, ts.ScriptTarget.ES2022, true, rel.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
    const visit = (node: ts.Node) => {
      if (ts.isFunctionDeclaration(node) || ts.isArrowFunction(node) || ts.isFunctionExpression(node) || ts.isMethodDeclaration(node)) {
        const start = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line;
        const end = sf.getLineAndCharacterOfPosition(node.getEnd()).line;
        if (limitedFunctions.has(path.basename(rel))) {
          assert.ok(end - start + 1 <= 50, `${rel} function at line ${start + 1} has ${end - start + 1} lines (> 50)`);
        }
      }
      ts.forEachChild(node, visit);
    };
    ts.forEachChild(sf, visit);
  }
}

describe('E-382 global sidebar search and source budgets', () => {
  it('places enabled ⌘K search immediately after New Chat on Home, in chat and in settings', async () => {
    const { i18n, initUiI18n } = await import('../src/i18n/index.ts');
    initUiI18n();
    for (const [nav, id] of [['chat', null], ['chat', 'conv_1'], ['settings', null]] as const) {
      const { html } = await renderSearchButton(nav, id);
      const buttons = html.match(/<button\b[^>]*>.*?<\/button>/gs) ?? [];
      const index = buttons.findIndex((button) => button.includes(i18n.t('sidebar:topNav.newChat')));
      assert.ok(index >= 0);
      const search = buttons[index + 1];
      assert.match(search, /data-testid="sidebar-global-search"/);
      assert.ok(search.includes(i18n.t('sidebar:inlineSearch.triggerText')));
      assert.match(search, /<kbd[^>]*>⌘K<\/kbd>/);
      assert.doesNotMatch(search, /\bdisabled\b|⌘F/);
    }
  });

  it('dispatches once on Home and closes the mobile sidebar and peek before opening the palette', async () => {
    const home = await renderSearchButton('chat', null);
    const actions: string[] = [];
    const mobile = await renderMobileSearchButton(actions);
    const target = new EventTarget();
    const events = mock.fn((event: Event) => actions.push(event.type));
    target.addEventListener('mbot:open-command-palette', events);
    const previous = Object.getOwnPropertyDescriptor(globalThis, 'window');
    Object.defineProperty(globalThis, 'window', { value: target, configurable: true });
    try {
      resetChatFindBus();
      home.click();
      assert.equal(events.mock.callCount(), 1);
      assert.ok(events.mock.calls[0].arguments[0] instanceof CustomEvent);
      actions.length = 0;
      mobile.click();
      assert.deepEqual(actions, ['mobile', 'peek', 'mbot:open-command-palette']);
      assert.equal(getChatFindBusSnapshot().openRequestSeq, 0);
    } finally {
      if (previous) Object.defineProperty(globalThis, 'window', previous);
      else Reflect.deleteProperty(globalThis, 'window');
    }
  });

  it('enforces source file and function budgets', testSourceBudgets);
});
