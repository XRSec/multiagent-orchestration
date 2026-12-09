/**
 * Purpose: Unit & store integration tests for conversation-scoped activeTurns reconciliation and focus/visibility sync.
 * Context: Verifies Track T27 Pillar 3 dual-channel calibration across REST detail hydration and SSE focus recovery.
 * Exports/Usage: Executed via `node --test tests/active-turns-reconcile.test.ts` or `npm --prefix packages/web-ui run verify`.
 * Prerequisites: Node >= 22.18.0, node:test, node:assert/strict, typescript.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import type { DaemonApiClient } from '../src/api/daemonClient.ts';
import {
  DEFAULT_FOCUS_SYNC_COOLDOWN_MS,
  createFocusTurnsSync,
  reconcileConversationActiveTurns,
} from '../src/store/activeTurnsReconcile.ts';
import { createDaemonStore, createInitialDaemonState, type DaemonState, type EventSourceLike } from '../src/store/daemonStore.ts';
import { createSseController } from '../src/store/daemonSse.ts';
import { toScopeKey, type ActivePartnerTurn, type ChatMessageRecord, type ConversationRecord } from '../src/types/index.ts';

function makeTurn(overrides: Partial<ActivePartnerTurn> & Pick<ActivePartnerTurn, 'conversationId' | 'partnerId' | 'turnId'>): ActivePartnerTurn {
  return {
    daemonSessionId: 'ds_1',
    threadId: null,
    status: 'running',
    textBuffer: '',
    thinkingBuffer: '',
    toolCalls: {},
    toolCallOrder: [],
    startedAt: '2026-12-07T10:00:00.000Z',
    updatedAt: '2026-12-07T10:00:01.000Z',
    ...overrides,
  };
}

function makeConv(id: string): ConversationRecord {
  return {
    id, kind: 'dm', title: id, replyMode: 'all', cwd: '/repo', keepAlive: true,
    members: [{ conversationId: id, partnerId: 'p1', harness: 'agy', role: 'lead', position: 0, lastSeenSeq: 0 }],
    createdAt: '2026-12-07T09:00:00.000Z', updatedAt: '2026-12-07T09:00:00.000Z',
  };
}

class StubEventSource implements EventSourceLike {
  readyState = 1;
  onopen: ((event: unknown) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  addEventListener(): void {}
  close(): void { this.readyState = 2; }
}

test('reconcileConversationActiveTurns clears stale root/thread turns, keeps other convs and error turns, and sets server turns', () => {
  const base = createInitialDaemonState();
  const staleRoot = makeTurn({ conversationId: 'conv-a', partnerId: 'p1', turnId: 't-stale-root', status: 'running' });
  const staleThread = makeTurn({ conversationId: 'conv-a', threadId: 'th-1', partnerId: 'p2', turnId: 't-stale-thread', status: 'running' });
  const errTurn = makeTurn({ conversationId: 'conv-a', partnerId: 'p3', turnId: 't-err', status: 'error', errorMessage: 'boom' });
  const otherConv = makeTurn({ conversationId: 'conv-b', partnerId: 'p1', turnId: 't-other', status: 'running' });

  const populated: DaemonState = {
    ...base,
    activeTurnsByScope: {
      [toScopeKey('conv-a', null)]: { p1: staleRoot, p3: errTurn },
      [toScopeKey('conv-a', 'th-1')]: { p2: staleThread },
      [toScopeKey('conv-b', null)]: { p1: otherConv },
    },
  };

  const cleared = reconcileConversationActiveTurns(populated, 'conv-a', []);
  assert.equal(cleared.activeTurnsByScope[toScopeKey('conv-a', null)]?.p1, undefined);
  assert.equal(cleared.activeTurnsByScope[toScopeKey('conv-a', null)]?.p3?.status, 'error');
  assert.equal(toScopeKey('conv-a', 'th-1') in cleared.activeTurnsByScope, false);
  assert.equal(cleared.activeTurnsByScope[toScopeKey('conv-b', null)]?.p1?.turnId, 't-other');

  const serverTurn = makeTurn({ conversationId: 'conv-a', partnerId: 'p1', turnId: 't-server', status: 'running' });
  const replaced = reconcileConversationActiveTurns(cleared, 'conv-a', [serverTurn]);
  assert.equal(replaced.activeTurnsByScope[toScopeKey('conv-a', null)]?.p1?.turnId, 't-server');
  assert.equal(replaced.activeTurnsByScope[toScopeKey('conv-a', null)]?.p3?.turnId, 't-err');
});

test('selectConversation reconciles stale running turn to idle when getConversation returns activeTurns: []', async () => {
  const convA = makeConv('conv-a');
  const convB = makeConv('conv-b');
  const staleTurn = makeTurn({ conversationId: 'conv-b', partnerId: 'p1', turnId: 't-stale', status: 'running' });
  let convBReads = 0;

  const client = {
    baseUrl: 'http://127.0.0.1:4310',
    buildEventsUrl: (afterSeq = 0) => `http://127.0.0.1:4310/api/events?afterSeq=${afterSeq}`,
    getHealth: async () => ({ ok: true, keepDaemonAlive: true, activeSessions: 0, latestSeq: 1, partnerCount: 1 }),
    listPartners: async () => [],
    listConversations: async () => [convA, convB],
    listPendingPermissions: async () => [],
    listRoutines: async () => [],
    getConversation: async (id: string) => {
      if (id === 'conv-b') {
        convBReads += 1;
        return { ...makeConv(id), pendingPermissions: [], activeTurns: convBReads === 1 ? [staleTurn] : [] };
      }
      return { ...makeConv(id), pendingPermissions: [], activeTurns: [] };
    },
    listThreads: async () => [],
    listMessages: async () => [],
    listTaskHandoffs: async () => [],
  } as unknown as DaemonApiClient;

  const store = createDaemonStore({
    initialBaseUrl: 'http://127.0.0.1:4310',
    createClient: () => client,
    createEventSource: () => new StubEventSource(),
  });
  try {
    await store.bootstrap();
    await store.selectConversation('conv-b');
    assert.equal(store.getState().activeTurnsByScope[toScopeKey('conv-b', null)]?.p1?.turnId, 't-stale');

    await store.selectConversation('conv-b');
    assert.equal(store.getState().activeTurnsByScope[toScopeKey('conv-b', null)], undefined);
  } finally {
    store.disconnectSse();
  }
});

test('createFocusTurnsSync throttles at >= 1500ms and refreshes messages only when a running turn vanished', async () => {
  let nowMs = 1000;
  const staleTurn = makeTurn({ conversationId: 'conv-1', partnerId: 'p1', turnId: 't-1', status: 'running' });
  const replyMsg: ChatMessageRecord = {
    rowId: 10, id: 'msg-10', streamSeq: 5, conversationId: 'conv-1', threadId: null,
    senderKind: 'partner', senderId: 'p1', content: 'Done while asleep', mentions: [], turnId: 't-1',
    createdAt: '2026-12-07T10:01:00.000Z',
  };

  let state: DaemonState = {
    ...createInitialDaemonState({ daemonBaseUrl: 'http://127.0.0.1:4310' }),
    activeConversationId: 'conv-1',
    activeTurnsByScope: { [toScopeKey('conv-1', null)]: { p1: staleTurn } },
  };
  let getConvCalls = 0;
  let vanishedHookCalls = 0;

  const sync = createFocusTurnsSync({
    client: {
      getConversation: async (id: string) => {
        getConvCalls += 1;
        return { ...makeConv(id), pendingPermissions: [], activeTurns: [] };
      },
      listMessages: async () => [replyMsg],
    } as unknown as DaemonApiClient,
    getState: () => state,
    setState: (updater) => { state = updater(state); },
    now: () => nowMs,
    onRunningTurnVanished: async () => {
      vanishedHookCalls += 1;
      state = { ...state, messagesByScope: { [toScopeKey('conv-1', null)]: [replyMsg] } };
    },
  });

  // First trigger: reconciles stale running turn and calls onRunningTurnVanished.
  assert.equal(await sync.trigger(), true);
  assert.equal(getConvCalls, 1);
  assert.equal(vanishedHookCalls, 1);
  assert.equal(state.activeTurnsByScope[toScopeKey('conv-1', null)], undefined);
  assert.equal(state.messagesByScope[toScopeKey('conv-1', null)]?.length, 1);

  // Within cooldown (< 1500ms): skipped.
  nowMs += DEFAULT_FOCUS_SYNC_COOLDOWN_MS - 1;
  assert.equal(await sync.trigger(), false);
  assert.equal(getConvCalls, 1);

  // After cooldown (>= 1500ms): runs again, conversation is already idle so vanishedHookCalls stays 1.
  nowMs += 1;
  assert.equal(await sync.trigger(), true);
  assert.equal(getConvCalls, 2);
  assert.equal(vanishedHookCalls, 1);
});

test('createSseController triggers focus reconciliation when connected and refreshes latest messages via default handler', async () => {
  const prevWin = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const prevDoc = Object.getOwnPropertyDescriptor(globalThis, 'document');
  const winListeners = new Map<string, () => void>();
  Object.defineProperty(globalThis, 'window', {
    value: { addEventListener: (t: string, fn: () => void) => winListeners.set(t, fn), removeEventListener: (t: string) => winListeners.delete(t) },
    configurable: true,
  });
  Object.defineProperty(globalThis, 'document', {
    value: { visibilityState: 'visible', addEventListener: () => {}, removeEventListener: () => {} },
    configurable: true,
  });

  const staleTurn = makeTurn({ conversationId: 'conv-focus', partnerId: 'p1', turnId: 't-gone', status: 'running' });
  const freshReply: ChatMessageRecord = {
    rowId: 22, id: 'msg-22', streamSeq: 9, conversationId: 'conv-focus', threadId: null,
    senderKind: 'partner', senderId: 'p1', content: 'Recovered reply', mentions: [], turnId: 't-gone',
    createdAt: '2026-12-07T10:02:00.000Z',
  };
  let state: DaemonState = {
    ...createInitialDaemonState({ daemonBaseUrl: 'http://127.0.0.1:4310' }),
    connectionStatus: 'connected',
    activeConversationId: 'conv-focus',
    activeTurnsByScope: { [toScopeKey('conv-focus', null)]: { p1: staleTurn } },
  };
  const client = {
    buildEventsUrl: (afterSeq = 0) => `http://127.0.0.1:4310/api/events?afterSeq=${afterSeq}`,
    getHealth: async () => ({ ok: true, keepDaemonAlive: true, activeSessions: 0, latestSeq: 9, partnerCount: 1 }),
    getConversation: async (id: string) => ({ ...makeConv(id), pendingPermissions: [], activeTurns: [] }),
    listMessagesPage: async () => ({ messages: [freshReply], hasMore: false, oldestRowId: 22, newestRowId: 22 }),
  } as unknown as DaemonApiClient;

  const sources: StubEventSource[] = [];
  const sse = createSseController(() => client, () => state, (u) => { state = u(state); }, () => {
    const es = new StubEventSource();
    sources.push(es);
    return es;
  }, { scheduleTimeout: () => 0 as unknown as ReturnType<typeof setTimeout>, clearTimeoutFn: () => {} });

  try {
    sse.connectSse(0);
    sources[0].onopen?.({});
    assert.equal(state.connectionStatus, 'connected');
    winListeners.get('focus')?.();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(state.activeTurnsByScope[toScopeKey('conv-focus', null)], undefined);
    assert.equal(state.messagesByScope[toScopeKey('conv-focus', null)]?.[0]?.content, 'Recovered reply');
    sse.disconnectSse();
  } finally {
    if (prevWin) Object.defineProperty(globalThis, 'window', prevWin);
    else Reflect.deleteProperty(globalThis, 'window');
    if (prevDoc) Object.defineProperty(globalThis, 'document', prevDoc);
    else Reflect.deleteProperty(globalThis, 'document');
  }
});

test('AST size guard: modified/created Pillar 3 source files <= 500 lines and functions <= 50 lines', () => {
  const repoRoot = path.resolve(import.meta.dirname, '..', '..', '..');
  const files = [
    'packages/daemon-server/src/http/daemon-http-server.ts',
    'packages/web-ui/src/store/activeTurnsReconcile.ts',
    'packages/web-ui/src/store/daemonStore.ts',
    'packages/web-ui/src/store/daemonSse.ts',
  ];

  for (const relPath of files) {
    const absPath = path.join(repoRoot, relPath);
    const content = fs.readFileSync(absPath, 'utf8');
    const lineCount = content.split('\n').length;
    assert.ok(lineCount <= 500, `${relPath} lineCount=${lineCount} exceeds 500`);

    const sf = ts.createSourceFile(absPath, content, ts.ScriptTarget.Latest, true);
    const visit = (node: ts.Node): void => {
      if (
        ts.isFunctionDeclaration(node) ||
        ts.isMethodDeclaration(node) ||
        ts.isFunctionExpression(node) ||
        ts.isArrowFunction(node)
      ) {
        const start = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
        const end = sf.getLineAndCharacterOfPosition(node.getEnd()).line + 1;
        const fnLines = end - start + 1;
        assert.ok(fnLines <= 50, `${relPath}:${start}-${end} function length ${fnLines} exceeds 50`);
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
});
