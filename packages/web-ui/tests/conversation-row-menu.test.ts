/**
 * Purpose: Deterministic Node >= 22.18 unit tests for Track T16 Lane 2 (conversation row menu, metadata/project store actions, shortcuts, deep links, and AST size limits).
 * Context: Tests pure helpers, daemonStorePhase6 actions, daemonClientPhase6 PATCH contracts, and JSX source/AST invariants.
 * Exports/Usage: Executed via `npm --prefix packages/web-ui run test`.
 * Prerequisites: node:test, node:assert/strict, node:fs, node:path, typescript.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { i18n } from '../src/i18n/index.ts';
import { buildPhase6Methods } from '../src/api/daemonClientPhase6.ts';
import { createDaemonStore, type EventSourceLike } from '../src/store/daemonStore.ts';
import type { DaemonApiClient } from '../src/api/daemonClient.ts';
import {
  CONVERSATION_LABEL_COLORS,
  buildConversationDeepLink,
  getConversationLabelColor,
  getConversationLabelColorHex,
  getConversationMuted,
  getNextConversationLabelColor,
  isSidebarShortcutEditableTarget,
  readConvIdFromSearch,
  resolveSidebarConversationShortcutAction,
} from '../src/features/sidebar/conversationRowActions.ts';
import type { ConversationRecord } from '../src/types/index.ts';

function makeConv(overrides: Partial<ConversationRecord> & { id: string }): ConversationRecord {
  return {
    kind: 'group',
    title: `Conv ${overrides.id}`,
    replyMode: 'mentioned',
    cwd: '/repo/alpha',
    keepAlive: true,
    members: [{ conversationId: overrides.id, partnerId: 'p1', harness: 'agy', role: 'lead', position: 0, lastSeenSeq: 0 }],
    createdAt: '2026-12-01T08:00:00Z',
    updatedAt: '2026-12-05T08:00:00Z',
    ...overrides,
  };
}

function makeDummyEs(): EventSourceLike {
  return { readyState: 1, onopen: null, onerror: null, addEventListener: () => {}, close: () => {} };
}

test('T16-2: 7-color tag palette, muted & labelColor selectors, and next-tag cycling', () => {
  assert.deepEqual(
    CONVERSATION_LABEL_COLORS.map((c) => c.id),
    ['red', 'orange', 'yellow', 'green', 'blue', 'purple', 'brown'],
  );
  const plain = makeConv({ id: 'c1' });
  assert.equal(getConversationMuted(plain), false);
  assert.equal(getConversationLabelColor(plain), null);
  assert.equal(getConversationLabelColorHex(null), null);

  const tagged = makeConv({ id: 'c2', meta: { muted: true, labelColor: 'blue' } });
  assert.equal(getConversationMuted(tagged), true);
  assert.equal(getConversationLabelColor(tagged), 'blue');
  assert.equal(getConversationLabelColorHex('blue'), '#3b82f6');

  const invalid = makeConv({ id: 'c3', meta: { muted: 'yes', labelColor: 'magenta' } });
  assert.equal(getConversationMuted(invalid), false);
  assert.equal(getConversationLabelColor(invalid), null);

  let cur = getNextConversationLabelColor(null);
  const seen: Array<string | null> = [cur];
  while (cur !== null) {
    cur = getNextConversationLabelColor(cur);
    seen.push(cur);
  }
  assert.deepEqual(seen, ['red', 'orange', 'yellow', 'green', 'blue', 'purple', 'brown', null]);
});

test('T16-2: deep-link builder & readConvIdFromSearch parser', () => {
  assert.equal(
    buildConversationDeepLink('conv abc/1', 'https://mbot.local', '/app'),
    'https://mbot.local/app?conv=conv%20abc%2F1',
  );
  assert.equal(readConvIdFromSearch('?conv=conv-123'), 'conv-123');
  assert.equal(readConvIdFromSearch('?foo=bar&conv=conv%20xyz&baz=1'), 'conv xyz');
  assert.equal(readConvIdFromSearch('?conv=%20%20'), null);
  assert.equal(readConvIdFromSearch(''), null);
});

test('T16-2: daemonClientPhase6 & daemonStore updateConversationMeta + moveConversationProject', async () => {
  const sent: Array<{ method: string; path: string; body: unknown }> = [];
  const methods = buildPhase6Methods(
    async () => { throw new Error('unused'); },
    async (method, reqPath, body) => {
      sent.push({ method, path: reqPath, body });
      return makeConv({ id: 'c1', cwd: '/repo/beta', meta: { muted: true, labelColor: 'green' } }) as never;
    },
  );
  await methods.updateConversation('c1', { cwd: '/repo/beta', meta: { muted: true, labelColor: 'green' } });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].method, 'PATCH');
  assert.equal(sent[0].path, '/api/conversations/c1');
  assert.deepEqual(sent[0].body, { cwd: '/repo/beta', meta: { muted: true, labelColor: 'green' } });

  const initialConv = makeConv({ id: 'c1', cwd: '/repo/alpha', meta: { keep: 1 } });
  const patchCalls: Array<{ id: string; patch: Record<string, unknown> }> = [];
  const mockClient = {
    baseUrl: 'http://127.0.0.1:4000',
    buildEventsUrl: () => 'http://127.0.0.1:4000/events',
    getHealth: async () => ({ status: 'ok', uptimeMs: 1, latestSeq: 1, dbPath: '', activeTurns: 0, daemonSessions: 0, partners: 0, conversations: 1, routines: 0 }),
    listPartners: async () => [],
    listConversations: async () => [initialConv],
    listPendingPermissions: async () => [],
    listRoutines: async () => [],
    listThreads: async () => [],
    listMessagesPage: async () => ({ messages: [], hasMore: false, oldestRowId: null, newestRowId: null }),
    listTaskHandoffs: async () => [],
    updateConversation: async (id: string, patch: Record<string, unknown>) => {
      patchCalls.push({ id, patch });
      const prev = patchCalls.length === 1
        ? { ...initialConv, meta: { keep: 1, ...(patch.meta as Record<string, unknown>) } }
        : { ...initialConv, cwd: String(patch.cwd ?? initialConv.cwd), meta: { keep: 1, muted: true } };
      return prev;
    },
  } as unknown as DaemonApiClient;

  const store = createDaemonStore({ createClient: () => mockClient, createEventSource: makeDummyEs });
  try {
    await store.bootstrap();

    await store.updateConversationMeta('c1', { muted: true, labelColor: 'purple' });
    assert.deepEqual(patchCalls[0], { id: 'c1', patch: { meta: { muted: true, labelColor: 'purple' } } });
    assert.equal(store.getState().conversations[0].meta?.muted, true);
    assert.equal(store.getState().conversations[0].meta?.labelColor, 'purple');

    await store.moveConversationProject('c1', '  /repo/gamma  ');
    assert.deepEqual(patchCalls[1], { id: 'c1', patch: { cwd: '/repo/gamma' } });
    assert.equal(store.getState().conversations[0].cwd, '/repo/gamma');

    // Clearing labelColor sends null and removes active label color
    await store.updateConversationMeta('c1', { labelColor: null });
    assert.deepEqual(patchCalls[2], { id: 'c1', patch: { meta: { labelColor: null } } });
    assert.equal(getConversationLabelColor(store.getState().conversations[0]), null);
  } finally {
    store.disconnectSse();
  }
});

test('T16-2: keyboard shortcuts guard editable targets and map ⌘E / ⇧⌘⌫ / ⌘T', () => {
  assert.equal(isSidebarShortcutEditableTarget({ tagName: 'INPUT' }), true);
  assert.equal(isSidebarShortcutEditableTarget({ tagName: 'TEXTAREA' }), true);
  assert.equal(isSidebarShortcutEditableTarget({ tagName: 'SELECT' }), true);
  assert.equal(isSidebarShortcutEditableTarget({ tagName: 'DIV', isContentEditable: true }), true);
  assert.equal(isSidebarShortcutEditableTarget({ tagName: 'DIV', getAttribute: () => 'true' }), true);
  assert.equal(isSidebarShortcutEditableTarget({ tagName: 'DIV', closest: () => ({}) }), true);
  assert.equal(isSidebarShortcutEditableTarget({ tagName: 'BUTTON' }), false);

  assert.equal(resolveSidebarConversationShortcutAction({ key: 'e', metaKey: true, target: { tagName: 'INPUT' } }), null);
  assert.equal(resolveSidebarConversationShortcutAction({ key: 'e', metaKey: true, target: { tagName: 'DIV' } }), 'archive');
  assert.equal(resolveSidebarConversationShortcutAction({ key: 'E', ctrlKey: true }), 'archive');
  assert.equal(resolveSidebarConversationShortcutAction({ key: 'Backspace', metaKey: true, shiftKey: true }), 'trash');
  assert.equal(resolveSidebarConversationShortcutAction({ key: 'Backspace', metaKey: true, shiftKey: false }), null);
  assert.equal(resolveSidebarConversationShortcutAction({ key: 't', metaKey: true }), 'tag');
  assert.equal(resolveSidebarConversationShortcutAction({ key: 't', ctrlKey: true }), 'tag');
  assert.equal(resolveSidebarConversationShortcutAction({ key: 't', metaKey: true, altKey: true }), null);
});

test('T16-2: source contracts and AST file/function size limits across Lane 2 owned files', () => {
  const webRoot = path.resolve(import.meta.dirname, '..');
  const rowSrc = fs.readFileSync(path.join(webRoot, 'src/features/sidebar/ConversationRow.tsx'), 'utf8');
  assert.match(rowSrc, /MoreVertical/);
  assert.match(rowSrc, /Archive/);
  assert.match(rowSrc, /BellOff/);
  assert.match(rowSrc, /conv-row-more-btn/);
  assert.match(rowSrc, /conv-row-quick-archive-btn/);
  assert.match(rowSrc, /onContextMenu/);
  assert.match(rowSrc, /mbot-conv-label-dot/);

  const menuSrc = fs.readFileSync(path.join(webRoot, 'src/features/sidebar/ConversationRowMenu.tsx'), 'utf8');
  assert.match(menuSrc, /createPortal/);
  assert.match(menuSrc, /CONVERSATION_LABEL_COLORS\.map/);
  for (const [key, expected] of [
    ['rowMenu.pin', '置顶'],
    ['rowMenu.rename', '重命名'],
    ['rowMenu.mute', '消息免打扰'],
    ['rowMenu.copyLink', '复制对话链接'],
    ['rowMenu.copyCwd', '复制工作目录'],
    ['rowMenu.moveToProject', '移动到项目'],
    ['rowMenu.exportChat', '导出对话…'],
    ['rowMenu.openInNewWindow', '在新窗口打开'],
    ['rowMenu.archive', '归档'],
  ] as const) {
    assert.ok(menuSrc.includes(key), `Missing menu key: ${key}`);
    assert.equal(i18n.t(`sidebar:${key}`), expected);
  }
  assert.ok(menuSrc.includes("t('sidebar:rowMenu.moveToTrash')"), 'Missing sidebar:rowMenu.moveToTrash key');
  assert.equal(i18n.t('sidebar:rowMenu.moveToTrash'), '移入垃圾篓');

  const appSrc = fs.readFileSync(path.join(webRoot, 'src/App.tsx'), 'utf8');
  assert.match(appSrc, /readConvIdFromSearch|parseWorkbenchDeepLink|useWorkbenchUrlSync/);

  const ownedNonTestFiles = [
    'src/api/daemonClientPhase6.ts',
    'src/store/daemonStorePhase6.ts',
    'src/features/sidebar/conversationRowActions.ts',
    'src/features/sidebar/ConversationRowMenu.tsx',
    'src/features/sidebar/conversationRowMenu.css',
    'src/features/sidebar/ConversationRow.tsx',
    'src/features/sidebar/sidebarRowsAndRail.css',
    'src/features/sidebar/ProjectGroupSection.tsx',
    'src/features/sidebar/SidebarPane.tsx',
    'src/App.tsx',
  ];

  for (const rel of ownedNonTestFiles) {
    const abs = path.join(webRoot, rel);
    const content = fs.readFileSync(abs, 'utf8');
    const lineCount = content.split('\n').length;
    assert.ok(lineCount <= 500, `${rel} exceeded 500 lines (${lineCount})`);
    if (!rel.endsWith('.ts') && !rel.endsWith('.tsx')) continue;
    const sf = ts.createSourceFile(abs, content, ts.ScriptTarget.Latest, true, rel.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
    const visit = (node: ts.Node): void => {
      if (ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node)) {
        const start = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line;
        const end = sf.getLineAndCharacterOfPosition(node.getEnd()).line;
        const fnLines = end - start + 1;
        assert.ok(fnLines <= 50, `${rel}:${start + 1} function exceeded 50 lines (${fnLines})`);
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
});
