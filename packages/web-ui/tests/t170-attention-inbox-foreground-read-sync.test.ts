/**
 * Purpose: Unit, lifecycle, and AST guardrail tests for Track T170 (A-121) foreground auto-read and single-source lastReadSeqByConv.
 * Context: Verifies daemonStore.markConversationRead, foreground message_created auto-read, source-session cross-ack, focus/visibility auto-clear, and same-conv inbox jump.
 * Exports/Usage: Executed via `node --test packages/web-ui/tests/t170-attention-inbox-foreground-read-sync.test.ts`.
 * Prerequisites: node:test, node:assert/strict, node:fs, node:path, node:url, typescript.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import type { DaemonApiClient } from '../src/api/daemonClient.ts';
import { collectAttentionItems } from '../src/features/attention/attentionInboxModel.ts';
import { navigateToAttentionItem } from '../src/features/attention/attentionInboxActions.ts';
import {
  advanceConversationReadState,
  applyForegroundReadForEnvelope,
  bindForegroundReadSync,
  isWindowForeground,
} from '../src/store/conversationReadState.ts';
import { createSseController, type EventSourceLike } from '../src/store/daemonSse.ts';
import { createInitialDaemonState, type DaemonState } from '../src/store/daemonState.ts';
import { createDaemonStore } from '../src/store/daemonStore.ts';
import { readStoredLastReadSeq } from '../src/store/storage.ts';
import {
  toScopeKey,
  type ActivePartnerTurn,
  type ChatMessageRecord,
  type ConversationRecord,
  type DaemonStreamEnvelope,
  type PermissionTicketRecord,
  type RegisteredPartnerRecord,
} from '../src/types/index.ts';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const WEB_UI_ROOT = path.resolve(TEST_DIR, '..');
const REPO_ROOT = path.resolve(WEB_UI_ROOT, '../..');

function createMockStorage(): Storage {
  const data = new Map<string, string>();
  return {
    get length() { return data.size; },
    clear() { data.clear(); },
    getItem(key: string) { return data.has(key) ? data.get(key)! : null; },
    key(index: number) { return Array.from(data.keys())[index] ?? null; },
    removeItem(key: string) { data.delete(key); },
    setItem(key: string, value: string) { data.set(key, String(value)); },
  };
}

function installGlobalStorage(storage: Storage): () => void {
  const prev = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', { value: storage, configurable: true });
  return () => {
    if (prev) Object.defineProperty(globalThis, 'localStorage', prev);
    else Reflect.deleteProperty(globalThis, 'localStorage');
  };
}

function createEventBusTarget() {
  const listeners = new Map<string, Set<() => void>>();
  return {
    addEventListener(type: string, fn: () => void) {
      const set = listeners.get(type) ?? new Set<() => void>();
      set.add(fn);
      listeners.set(type, set);
    },
    removeEventListener(type: string, fn: () => void) {
      listeners.get(type)?.delete(fn);
    },
    emit(type: string) {
      for (const fn of [...(listeners.get(type) ?? [])]) fn();
    },
    count(type: string) {
      return listeners.get(type)?.size ?? 0;
    },
  };
}

class MockEventSource implements EventSourceLike {
  readyState = 1;
  onopen: ((event: unknown) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  private listeners = new Map<string, Array<(ev: MessageEvent<string>) => void>>();
  addEventListener(type: string, listener: (event: MessageEvent<string>) => void): void {
    const list = this.listeners.get(type) ?? [];
    list.push(listener);
    this.listeners.set(type, list);
  }
  emit(type: string, payload: unknown): void {
    const ev = { data: JSON.stringify(payload) } as MessageEvent<string>;
    for (const fn of this.listeners.get(type) ?? []) fn(ev);
  }
  close(): void { this.readyState = 2; }
}

function makePartner(partnerId: string, name: string): RegisteredPartnerRecord {
  return {
    partnerId, name, description: '', defaultHarness: 'agy', modelTier: 'inherit',
    allowedTools: [], skills: [], mcpServers: [], runtimeEpochSha256: 'sha', updatedAt: '2026-12-15T10:00:00Z',
  };
}

function makeConv(id: string, title: string, extra?: Partial<ConversationRecord>): ConversationRecord {
  return {
    id, kind: 'group', title, replyMode: 'lead', cwd: '.', keepAlive: true,
    members: [], createdAt: '2026-12-15T10:00:00Z', updatedAt: '2026-12-15T10:00:00Z',
    ...extra,
  };
}

function makeMsg(
  id: string,
  conversationId: string,
  streamSeq: number,
  extra?: Partial<ChatMessageRecord>,
): ChatMessageRecord {
  return {
    rowId: streamSeq, id, streamSeq, conversationId, threadId: null,
    senderKind: 'partner', senderId: 'p-arch', content: `Reply #${streamSeq}`, mentions: [],
    createdAt: `2026-12-15T10:0${Math.min(9, streamSeq)}:00Z`,
    ...extra,
  };
}

function makeMessageEnvelope(msg: ChatMessageRecord, seq = msg.streamSeq): DaemonStreamEnvelope {
  return {
    seq, timestamp: msg.createdAt, conversationId: msg.conversationId, threadId: msg.threadId,
    payload: { type: 'message_created', message: msg },
  };
}

function makeStubClient(): DaemonApiClient {
  return {
    baseUrl: 'http://127.0.0.1:4310',
    buildEventsUrl: (afterSeq = 0) => `http://127.0.0.1:4310/api/events?afterSeq=${afterSeq}`,
    getHealth: async () => ({ ok: true, keepDaemonAlive: true, activeSessions: 0, latestSeq: 0, partnerCount: 1 }),
    listConversations: async () => [],
    listPartners: async () => [],
    listPendingPermissions: async () => [],
    listRoutines: async () => [],
    listThreads: async () => [],
    listMessages: async () => [],
    listMessagesPage: async () => ({ messages: [], hasMore: false, oldestRowId: null, newestRowId: null }),
    listTaskHandoffs: async () => [],
    getConversation: async (id: string) => ({ ...makeConv(id, id), pendingPermissions: [], activeTurns: [] }),
  } as unknown as DaemonApiClient;
}

test('(a) markConversationRead provides single-source watermark advancement, persistence, and strict no-op reference guard', () => {
  const storage = createMockStorage();
  const restoreStorage = installGlobalStorage(storage);
  try {
    let setCalls = 0;
    const origSetItem = storage.setItem.bind(storage);
    storage.setItem = (k, v) => { setCalls += 1; origSetItem(k, v); };

    const store = createDaemonStore({ initialBaseUrl: 'http://127.0.0.1:4310', createClient: () => makeStubClient() });
    let notifyCount = 0;
    const unsub = store.subscribe(() => { notifyCount += 1; });

    // No-op when seq is 0 and no messages/latestSeq exist.
    const initialMap = store.getState().lastReadSeqByConv;
    store.markConversationRead('conv-1');
    assert.equal(notifyCount, 0);
    assert.equal(setCalls, 0);
    assert.equal(store.getState().lastReadSeqByConv, initialMap);

    // Advance with minSeq -> emits once and persists once.
    store.markConversationRead('conv-1', 7);
    assert.equal(notifyCount, 1);
    assert.equal(setCalls, 1);
    assert.equal(store.getState().lastReadSeqByConv['conv-1'], 7);
    assert.deepEqual(readStoredLastReadSeq(), { 'conv-1': 7 });

    // Calling again with lower/equal minSeq is a strict no-op.
    const mapAfterFirst = store.getState().lastReadSeqByConv;
    store.markConversationRead('conv-1', 5);
    store.markConversationRead('conv-1', 7);
    assert.equal(notifyCount, 1);
    assert.equal(setCalls, 1);
    assert.equal(store.getState().lastReadSeqByConv, mapAfterFirst);

    // Pure state helper computes Math.max(prevReadSeq, latestSeq, maxRootMsgSeq, minSeq).
    const baseState: DaemonState = {
      ...createInitialDaemonState({ daemonBaseUrl: 'http://127.0.0.1:4310' }),
      latestSeq: 12,
      lastReadSeqByConv: { 'conv-1': 7 },
      messagesByScope: { [toScopeKey('conv-1', null)]: [makeMsg('m-15', 'conv-1', 15)] },
    };
    const advanced = advanceConversationReadState(baseState, 'conv-1', 10);
    assert.equal(advanced.lastReadSeqByConv['conv-1'], 15);
    assert.equal(advanceConversationReadState(advanced, 'conv-1', 15), advanced);

    // SidebarPane no longer maintains split readOverrides state.
    const sidebarSrc = fs.readFileSync(path.join(WEB_UI_ROOT, 'src/features/sidebar/SidebarPane.tsx'), 'utf8');
    assert.equal(sidebarSrc.includes('readOverrides'), false, 'SidebarPane must not keep split readOverrides state');
    assert.equal(sidebarSrc.includes('daemonStore.markConversationRead'), true, 'SidebarPane must delegate to daemonStore.markConversationRead');
    unsub();
  } finally {
    restoreStorage();
  }
});

test('(b) foreground message_created auto-read fires only when activeNav === chat, activeConversationId matches, and window is visible & focused', () => {
  const storage = createMockStorage();
  const restoreStorage = installGlobalStorage(storage);
  const prevDoc = Object.getOwnPropertyDescriptor(globalThis, 'document');
  try {
    const docState = { visibilityState: 'visible', hidden: false, focused: true };
    Object.defineProperty(globalThis, 'document', {
      value: {
        get visibilityState() { return docState.visibilityState; },
        get hidden() { return docState.hidden; },
        hasFocus: () => docState.focused,
      },
      configurable: true,
    });
    assert.equal(isWindowForeground(), true);

    const sources: MockEventSource[] = [];
    let state: DaemonState = {
      ...createInitialDaemonState({ daemonBaseUrl: 'http://127.0.0.1:4310' }),
      activeNav: 'chat',
      activeConversationId: 'c-active',
      conversations: [makeConv('c-active', 'Active'), makeConv('c-other', 'Other')],
      partners: [makePartner('p-arch', '架构师')],
      lastReadSeqByConv: { 'c-active': 1, 'c-other': 1 },
    };
    const sse = createSseController(
      () => makeStubClient(),
      () => state,
      (updater) => { state = updater(state); },
      () => { const es = new MockEventSource(); sources.push(es); return es; },
      { disableDeltaBatching: true },
    );

    sse.connectSse(0);
    sources[0].onopen?.({});

    // 1. Visible + focused on active chat -> auto-reads c-active immediately.
    sources[0].emit('message_created', makeMessageEnvelope(makeMsg('m-5', 'c-active', 5)));
    assert.equal(state.lastReadSeqByConv['c-active'], 5);
    assert.equal(readStoredLastReadSeq()['c-active'], 5);

    // Switching away to c-other MUST NOT pop a +1 unread item for c-active!
    const afterSwitch = { ...state, activeConversationId: 'c-other' };
    assert.equal(collectAttentionItems(afterSwitch).some((i) => i.conversationId === 'c-active'), false);

    // 2. Blurred window -> does NOT auto-read c-active.
    docState.focused = false;
    assert.equal(isWindowForeground(), false);
    sources[0].emit('message_created', makeMessageEnvelope(makeMsg('m-8', 'c-active', 8)));
    assert.equal(state.lastReadSeqByConv['c-active'], 5);

    // 3. Hidden tab -> does NOT auto-read c-active.
    docState.focused = true;
    docState.visibilityState = 'hidden';
    sources[0].emit('message_created', makeMessageEnvelope(makeMsg('m-9', 'c-active', 9)));
    assert.equal(state.lastReadSeqByConv['c-active'], 5);

    // 4. Non-chat nav (e.g. partners) even when visible + focused -> does NOT auto-read c-active.
    docState.visibilityState = 'visible';
    state = { ...state, activeNav: 'partners' };
    sources[0].emit('message_created', makeMessageEnvelope(makeMsg('m-10', 'c-active', 10)));
    assert.equal(state.lastReadSeqByConv['c-active'], 5);

    // 5. Message for another conversation while on active chat -> does NOT mark c-other read.
    state = { ...state, activeNav: 'chat' };
    sources[0].emit('message_created', makeMessageEnvelope(makeMsg('m-11', 'c-other', 11)));
    assert.equal(state.lastReadSeqByConv['c-other'], 1);

    sse.disconnectSse();
  } finally {
    if (prevDoc) Object.defineProperty(globalThis, 'document', prevDoc);
    else Reflect.deleteProperty(globalThis, 'document');
    restoreStorage();
  }
});

test('(c) source-session DM <-> parent-group cross-ack keeps matching turn read while preserving unrelated group unread', () => {
  const parentGroup = makeConv('g-parent', 'Core Dev');
  const sourceDm = makeConv('dm-source', '架构师', {
    kind: 'dm',
    meta: { sourceGroupId: 'g-parent', sourcePartnerId: 'p-arch', hiddenInSidebar: true },
  });

  // Case 1: Active foreground is sourceDm; parentGroup already has matching turn t-1 (seq 10) and unrelated t-2 (seq 14).
  const state1: DaemonState = {
    ...createInitialDaemonState({ daemonBaseUrl: 'http://127.0.0.1:4310' }),
    activeNav: 'chat',
    activeConversationId: 'dm-source',
    conversations: [parentGroup, sourceDm],
    partners: [makePartner('p-arch', '架构师'), makePartner('p-rev', '审核者')],
    messagesByScope: {
      [toScopeKey('g-parent', null)]: [
        makeMsg('mg-10', 'g-parent', 10, { turnId: 't-1', senderId: 'p-arch' }),
        makeMsg('mg-14', 'g-parent', 14, { turnId: 't-2', senderId: 'p-rev' }),
      ],
    },
    lastReadSeqByConv: { 'g-parent': 4, 'dm-source': 4 },
  };
  const next1 = applyForegroundReadForEnvelope(
    { ...state1, latestSeq: 15 },
    makeMessageEnvelope(makeMsg('mdm-15', 'dm-source', 15, { turnId: 't-1' }), 15),
    () => true,
  );
  assert.equal(next1.lastReadSeqByConv['dm-source'], 15);
  assert.equal(next1.lastReadSeqByConv['g-parent'], 10);
  const items1 = collectAttentionItems({ ...next1, activeConversationId: 'dm-source' });
  assert.equal(items1.find((i) => i.conversationId === 'g-parent')?.unreadCount, 1);

  // Case 2: Message settles directly on g-parent for sourcePartnerId while user views sourceDm in foreground.
  const state2: DaemonState = {
    ...createInitialDaemonState({ daemonBaseUrl: 'http://127.0.0.1:4310' }),
    activeNav: 'chat',
    activeConversationId: 'dm-source',
    conversations: [parentGroup, sourceDm],
    lastReadSeqByConv: { 'g-parent': 4, 'dm-source': 4 },
  };
  const next2 = applyForegroundReadForEnvelope(
    { ...state2, latestSeq: 16 },
    makeMessageEnvelope(makeMsg('mg-16', 'g-parent', 16, { turnId: 't-3', senderId: 'p-arch' }), 16),
    () => true,
  );
  assert.equal(next2.lastReadSeqByConv['g-parent'], 16);
  assert.equal(next2.lastReadSeqByConv['dm-source'], 16);
});

test('(d) focus and visibilitychange (visible) passively clear active unread while preserving pending_permission and turn_error', () => {
  const storage = createMockStorage();
  const restoreStorage = installGlobalStorage(storage);
  const prevWin = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const prevDoc = Object.getOwnPropertyDescriptor(globalThis, 'document');
  const winTarget = createEventBusTarget();
  const docBus = createEventBusTarget();
  const docState = { visibilityState: 'visible', hidden: false, focused: false };

  Object.defineProperty(globalThis, 'window', { value: winTarget, configurable: true });
  Object.defineProperty(globalThis, 'document', {
    value: {
      get visibilityState() { return docState.visibilityState; },
      get hidden() { return docState.hidden; },
      hasFocus: () => docState.focused,
      addEventListener: docBus.addEventListener,
      removeEventListener: docBus.removeEventListener,
    },
    configurable: true,
  });

  try {
    const ticket: PermissionTicketRecord = {
      requestId: 'req-keep', daemonSessionId: 'ds-1', conversationId: 'c-active', threadId: null,
      partnerId: 'p-arch', toolName: 'run_command', summary: 'npm test', options: [], status: 'pending',
      createdAt: '2026-12-15T10:01:00Z',
    };
    const errorTurn: ActivePartnerTurn = {
      conversationId: 'c-active', threadId: null, partnerId: 'p-arch', daemonSessionId: 'ds-1',
      turnId: 'turn-err-1', status: 'error', startedAt: '2026-12-15T10:02:00Z', updatedAt: '2026-12-15T10:02:00Z',
      textBuffer: '', thinkingBuffer: '', toolCallOrder: [], toolCalls: {}, errorMessage: 'Session failed',
    };

    let state: DaemonState = {
      ...createInitialDaemonState({ daemonBaseUrl: 'http://127.0.0.1:4310' }),
      activeNav: 'chat',
      activeConversationId: 'c-active',
      conversations: [makeConv('c-active', 'Active')],
      partners: [makePartner('p-arch', '架构师')],
      permissionsByConv: { 'c-active': [ticket] },
      activeTurnsByScope: { [toScopeKey('c-active', null)]: { 'p-arch': errorTurn } },
      lastReadSeqByConv: { 'c-active': 1 },
    };

    const sse = createSseController(
      () => makeStubClient(),
      () => state,
      (updater) => { state = updater(state); },
      () => new MockEventSource(),
      { disableDeltaBatching: true },
    );

    sse.connectSse(0);
    // Reply arrives while window is blurred -> watermark stays 1.
    state = {
      ...state,
      latestSeq: 6,
      messagesByScope: { [toScopeKey('c-active', null)]: [makeMsg('m-6', 'c-active', 6)] },
    };
    assert.equal(state.lastReadSeqByConv['c-active'], 1);

    // Hidden visibilitychange must NOT clear unread.
    docState.visibilityState = 'hidden';
    docState.hidden = true;
    docBus.emit('visibilitychange');
    assert.equal(state.lastReadSeqByConv['c-active'], 1);

    // Returning via focus clears unread watermark and persists it.
    docState.visibilityState = 'visible';
    docState.hidden = false;
    docState.focused = true;
    winTarget.emit('focus');
    assert.equal(state.lastReadSeqByConv['c-active'], 6);
    assert.equal(readStoredLastReadSeq()['c-active'], 6);

    // Unread reply is cleared even if user switches away, while pending_permission and turn_error remain intact!
    const itemsAfterSwitch = collectAttentionItems({ ...state, activeConversationId: null });
    assert.deepEqual(itemsAfterSwitch.map((i) => i.kind), ['pending_permission', 'turn_error']);

    // Returning via visibilitychange === 'visible' also clears unread when a newer message arrived while hidden.
    state = {
      ...state,
      latestSeq: 9,
      messagesByScope: { [toScopeKey('c-active', null)]: [makeMsg('m-6', 'c-active', 6), makeMsg('m-9', 'c-active', 9)] },
    };
    docBus.emit('visibilitychange');
    assert.equal(state.lastReadSeqByConv['c-active'], 9);

    // Dispose cleans up all listeners.
    sse.disconnectSse();
    assert.equal(winTarget.count('focus'), 0);
    assert.equal(docBus.count('visibilitychange'), 0);

    // Direct bindForegroundReadSync unit check for clean disposal.
    let directCalls = 0;
    const disposeDirect = bindForegroundReadSync(() => { directCalls += 1; }, { win: winTarget, doc: { visibilityState: 'visible', addEventListener: docBus.addEventListener, removeEventListener: docBus.removeEventListener } });
    winTarget.emit('focus');
    assert.equal(directCalls, 1);
    disposeDirect();
    winTarget.emit('focus');
    assert.equal(directCalls, 1);
  } finally {
    if (prevWin) Object.defineProperty(globalThis, 'window', prevWin);
    else Reflect.deleteProperty(globalThis, 'window');
    if (prevDoc) Object.defineProperty(globalThis, 'document', prevDoc);
    else Reflect.deleteProperty(globalThis, 'document');
    restoreStorage();
  }
});

test('(e) navigateToAttentionItem always marks conversation read even when item.conversationId === activeConversationId', async () => {
  const markedIds: string[] = [];
  await navigateToAttentionItem(
    { conversationId: 'c-active', threadId: null },
    {
      getState: () => ({
        conversations: [makeConv('c-active', 'Active')],
        partners: [],
        activeConversationId: 'c-active',
        permissionsByConv: {},
        activeNav: 'chat',
      }),
      setActiveNav: () => undefined,
      selectConversation: async () => undefined,
      openThread: async () => undefined,
      markConversationRead: (id) => { markedIds.push(id); },
    },
  );
  assert.deepEqual(markedIds, ['c-active']);
});

function measureCyclomaticComplexity(node: ts.Node): number {
  let cc = 1;
  const visit = (cur: ts.Node): void => {
    if (
      cur !== node &&
      (ts.isFunctionDeclaration(cur) ||
        ts.isFunctionExpression(cur) ||
        ts.isArrowFunction(cur) ||
        ts.isMethodDeclaration(cur))
    ) {
      return;
    }
    if (
      ts.isIfStatement(cur) ||
      ts.isForStatement(cur) ||
      ts.isForInStatement(cur) ||
      ts.isForOfStatement(cur) ||
      ts.isWhileStatement(cur) ||
      ts.isDoStatement(cur) ||
      ts.isConditionalExpression(cur) ||
      ts.isCatchClause(cur) ||
      (ts.isCaseClause(cur) && cur.statements.length > 0)
    ) {
      cc += 1;
    } else if (ts.isBinaryExpression(cur)) {
      const op = cur.operatorToken.kind;
      if (op === ts.SyntaxKind.AmpersandAmpersandToken || op === ts.SyntaxKind.BarBarToken || op === ts.SyntaxKind.QuestionQuestionToken) {
        cc += 1;
      }
    }
    ts.forEachChild(cur, visit);
  };
  ts.forEachChild(node, visit);
  return cc;
}

test('(f) T170 AST budgets: line caps, <= 50L functions, CC <= 10, erasableSyntaxOnly, and D7 clean paths', () => {
  const fileBudgets: Array<{ rel: string; maxLines: number }> = [
    { rel: 'packages/web-ui/src/store/conversationReadState.ts', maxLines: 300 },
    { rel: 'packages/web-ui/src/store/daemonStore.ts', maxLines: 498 },
    { rel: 'packages/web-ui/src/store/daemonSse.ts', maxLines: 498 },
    { rel: 'packages/web-ui/src/features/sidebar/SidebarPane.tsx', maxLines: 495 },
    { rel: 'packages/web-ui/src/features/attention/attentionInboxActions.ts', maxLines: 500 },
    { rel: 'packages/web-ui/src/features/attention/AttentionInboxPopover.tsx', maxLines: 500 },
  ];

  for (const { rel, maxLines } of fileBudgets) {
    const abs = path.join(REPO_ROOT, rel);
    const content = fs.readFileSync(abs, 'utf8');
    const lines = content.split(/\r?\n/).length;
    assert.ok(lines <= maxLines, `${rel} exceeded ${maxLines}L (${lines}L)`);
    assert.equal(/\/Users\//.test(content), false, `${rel} must be D7 clean`);
    assert.equal(/\benum\s+[A-Za-z0-9_]+/.test(content), false, `${rel} must obey erasableSyntaxOnly`);
    assert.equal(/backdrop-filter\s*:/i.test(content), false, `${rel} must not use backdrop-filter`);

    const sf = ts.createSourceFile(abs, content, ts.ScriptTarget.Latest, true);
    const checkNode = (node: ts.Node): void => {
      if (ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node) || ts.isArrowFunction(node) || ts.isMethodDeclaration(node)) {
        const start = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line;
        const end = sf.getLineAndCharacterOfPosition(node.getEnd()).line;
        const fnLines = end - start + 1;
        const name = (ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node)) && node.name
          ? node.name.getText(sf)
          : `anonymous@${start + 1}`;
        assert.ok(fnLines <= 50, `${rel}:${name} exceeded 50L (${fnLines}L)`);
        const cc = measureCyclomaticComplexity(node);
        assert.ok(cc <= 10, `${rel}:${name} exceeded CC=10 (CC=${cc})`);
      }
      ts.forEachChild(node, checkNode);
    };
    ts.forEachChild(sf, checkNode);
  }
});
