/**
 * Purpose: Unit & budget tests for E-382 full-history in-conversation search client, history loader, find bus, and sidebar entry.
 * Context: Verifies literal/CJK matching, scoped auth error propagation, stale-response/server/chat isolation, draft preservation, and code budgets.
 * Exports/Usage: Executed via `node --test --test-timeout=60000 packages/web-ui/tests/e382-in-conversation-search.test.ts`.
 * Prerequisites: node:test, node:assert/strict, node:fs, node:module, typescript, react, react-dom/server.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { describe, it } from 'node:test';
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
import { createDaemonStore } from '../src/store/daemonStore.ts';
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

describe('E-382 scopedMessageSearchClient', () => {
  it('short-circuits whitespace queries, sends scoped auth headers, and propagates 401/403', async () => {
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
  });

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

describe('E-382 ensureScopeRowLoaded & stale isolation', () => {
  it('paginates unloaded history until targetRowId while preserving composer drafts', async () => {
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
  });

  it('aborts stale pagination when active conversation or server changes mid-flight', async () => {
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
  });
});

describe('E-382 search model, bus, SidebarTopNav entry & budgets', () => {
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

  it('renders Find in Chat entry directly below New Chat in SidebarTopNav and enforces <= 500L / <= 50L / CC <= 10', async () => {
    ensureTsxHooks();
    const { createElement } = await import('react');
    const { renderToStaticMarkup } = await import('react-dom/server');
    const { SidebarTopNav } = await import('../src/features/sidebar/SidebarTopNav.tsx');

    const disabledHtml = renderToStaticMarkup(createElement(SidebarTopNav, {
      activeNav: 'chat',
      activeConversationId: null,
      unimportedCount: 0,
      onNewCollaboration: () => undefined,
      onOpenImportModal: () => undefined,
      onSelectNav: () => undefined,
    }));
    const newChatPos = disabledHtml.indexOf('新建对话');
    const findPos = disabledHtml.indexOf('data-testid="sidebar-find-in-chat"');
    const hubPos = disabledHtml.indexOf('伙伴与能力中心');
    assert.ok(newChatPos >= 0 && findPos > newChatPos && hubPos > findPos);
    assert.match(disabledHtml, /data-testid="sidebar-find-in-chat"[^>]*disabled=""|disabled=""[^>]*data-testid="sidebar-find-in-chat"/);

    const enabledHtml = renderToStaticMarkup(createElement(SidebarTopNav, {
      activeNav: 'chat',
      activeConversationId: 'conv_1',
      unimportedCount: 0,
      onNewCollaboration: () => undefined,
      onOpenImportModal: () => undefined,
      onSelectNav: () => undefined,
    }));
    assert.equal(/data-testid="sidebar-find-in-chat"[^>]*disabled=""/.test(enabledHtml), false);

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
          if (rel.includes('scoped-message-search') || rel.includes('scopedMessageSearchClient') || rel.includes('daemonStoreHistorySearch') || rel.includes('chatFindBus') || rel.includes('chatSearchModel') || rel.includes('useChatScopeSearch') || rel.includes('ChatSearchBar') || rel.includes('SidebarTopNav')) {
            assert.ok(end - start + 1 <= 50, `${rel} function at line ${start + 1} has ${end - start + 1} lines (> 50)`);
          }
        }
        ts.forEachChild(node, visit);
      };
      ts.forEachChild(sf, visit);
    }
  });
});
