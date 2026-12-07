/**
 * Purpose: Deterministic unit and integration tests for daemonState reducers and daemonStore SSE reconnect/replay.
 * Context: Runs directly under Node >= 22.18 type stripping without DOM or browser globals.
 * Exports/Usage: Executed via `node --test tests/*.test.ts`.
 * Prerequisites: node:test, node:assert/strict, ../src/store/daemonStore.ts, ../src/types/index.ts.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  applyPendingPermissionsSnapshot,
  applyStreamEnvelope,
  createDaemonStore,
  createInitialDaemonState,
  type DaemonState,
  type EventSourceLike,
} from '../src/store/daemonStore.ts';
import type { DaemonApiClient } from '../src/api/daemonClient.ts';
import {
  toScopeKey,
  type ChatMessageRecord,
  type ConversationRecord,
  type DaemonStreamEnvelope,
  type DaemonStreamPayload,
  type NormalizedTurnEvent,
  type PermissionTicketRecord,
  type RoutineRecord,
} from '../src/types/index.ts';

class MockEventSource implements EventSourceLike {
  readonly url: string;
  readyState = 0;
  closed = false;
  onopen: ((event: unknown) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  private listeners = new Map<string, Array<(event: MessageEvent<string>) => void>>();

  constructor(url: string) {
    this.url = url;
  }

  addEventListener(type: string, listener: (event: MessageEvent<string>) => void): void {
    const list = this.listeners.get(type) ?? [];
    list.push(listener);
    this.listeners.set(type, list);
  }

  emitOpen(): void {
    this.readyState = 1;
    this.onopen?.({});
  }

  emit(type: string, payload: unknown): void {
    const data = JSON.stringify(payload);
    for (const listener of this.listeners.get(type) ?? []) {
      listener({ data } as MessageEvent<string>);
    }
  }

  close(): void {
    this.closed = true;
    this.readyState = 2;
  }
}

function makeConversation(id: string, updatedAt: string): ConversationRecord {
  return {
    id,
    kind: 'group',
    title: `Conv ${id}`,
    replyMode: 'mentioned',
    cwd: '/repo',
    keepAlive: true,
    members: [
      { conversationId: id, partnerId: 'alpha', harness: 'agy', role: 'lead', position: 0, lastSeenSeq: 0 },
    ],
    createdAt: '2026-12-02T10:00:00Z',
    updatedAt,
  };
}

function makeMessage(overrides: Partial<ChatMessageRecord> = {}): ChatMessageRecord {
  return {
    rowId: 1,
    id: 'msg-1',
    streamSeq: 1,
    conversationId: 'c1',
    threadId: null,
    senderKind: 'partner',
    senderId: 'alpha',
    content: 'hello',
    mentions: [],
    createdAt: '2026-12-02T10:05:00Z',
    ...overrides,
  };
}

function makeTicket(overrides: Partial<PermissionTicketRecord> = {}): PermissionTicketRecord {
  return {
    requestId: 'req-1',
    daemonSessionId: 'ds-1',
    conversationId: 'c1',
    threadId: null,
    partnerId: 'alpha',
    toolName: 'run_command',
    summary: 'Run npm test',
    options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
    status: 'pending',
    createdAt: '2026-12-02T10:01:00Z',
    ...overrides,
  };
}

function makeEnvelope(seq: number, payload: DaemonStreamPayload, threadId: string | null = null): DaemonStreamEnvelope {
  return {
    seq,
    conversationId: 'c1',
    threadId,
    timestamp: `2026-12-02T10:00:0${seq % 10}Z`,
    payload,
  };
}

function turnEnv(seq: number, event: NormalizedTurnEvent): DaemonStreamEnvelope {
  return makeEnvelope(seq, { type: 'turn_event', daemonSessionId: 'ds-1', event });
}

function createMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear: () => map.clear(),
    getItem: (key: string) => map.get(key) ?? null,
    key: (index: number) => Array.from(map.keys())[index] ?? null,
    removeItem: (key: string) => {
      map.delete(key);
    },
    setItem: (key: string, value: string) => {
      map.set(key, String(value));
    },
  };
}

function createMockClient(overrides: Partial<DaemonApiClient> = {}): DaemonApiClient {
  const baseUrl = 'http://127.0.0.1:4310';
  const unimpl = async () => {
    throw new Error('not implemented');
  };
  return {
    baseUrl,
    buildEventsUrl(afterSeq, conversationId) {
      const qs = new URLSearchParams();
      if (afterSeq !== undefined) qs.set('afterSeq', String(afterSeq));
      if (conversationId) qs.set('conversationId', conversationId);
      const q = qs.toString();
      return `${baseUrl}/api/events${q ? `?${q}` : ''}`;
    },
    getHealth: async () => ({
      ok: true,
      keepDaemonAlive: true,
      activeSessions: 1,
      latestSeq: 10,
      partnerCount: 1,
    }),
    listPartners: async () => [],
    reloadPartners: async () => [],
    setPartnerDefaultHarness: unimpl,
    listConversations: async () => [makeConversation('c1', '2026-12-02T10:00:00Z')],
    createConversation: unimpl,
    getConversation: unimpl,
    listThreads: async () => [],
    createThread: unimpl,
    listMessages: async () => [],
    postMessage: unimpl,
    steerSession: async () => ({ outcome: 'injected' }),
    abortSession: async () => ({ aborted: true }),
    listPendingPermissions: async () => [],
    respondPermission: async () => makeTicket({ status: 'selected', selectedOptionId: 'allow' }),
    createTaskHandoff: unimpl,
    listTaskHandoffs: async () => [],
    listRoutines: async () => [],
    createRoutine: unimpl,
    updateRoutine: unimpl,
    deleteRoutine: async () => ({ deleted: true }),
    triggerRoutineNow: unimpl,
    scanImports: async () => [],
    executeImport: unimpl,
    ...overrides,
  };
}

test('createInitialDaemonState and applyPendingPermissionsSnapshot group pending tickets', () => {
  const init = createInitialDaemonState({ daemonBaseUrl: 'http://127.0.0.1:4310', theme: 'dark' });
  assert.equal(init.connectionStatus, 'offline');
  assert.equal(init.theme, 'dark');
  assert.equal(init.latestSeq, 0);

  const next = applyPendingPermissionsSnapshot(init, [
    makeTicket({ requestId: 'r1', conversationId: 'c1', status: 'pending' }),
    makeTicket({ requestId: 'r2', conversationId: 'c1', status: 'selected' }),
    makeTicket({ requestId: 'r3', conversationId: 'c2', status: 'pending' }),
  ]);

  assert.equal(next.permissionsByConv.c1?.length, 1);
  assert.equal(next.permissionsByConv.c1?.[0].requestId, 'r1');
  assert.equal(next.permissionsByConv.c2?.[0].requestId, 'r3');
});

test('applyStreamEnvelope reduces turn deltas, tool calls, permissions, handoffs, and routines', () => {
  const routine: RoutineRecord = {
    id: 'rt-1',
    name: 'Hourly check',
    partnerId: 'alpha',
    harness: 'agy',
    conversationId: 'c1',
    threadId: null,
    prompt: 'Check status',
    scheduleKind: 'interval',
    intervalMs: 60_000,
    enabled: true,
    persistentSession: true,
    silentWhenIdle: true,
    createdAt: '2026-12-02T09:00:00Z',
    updatedAt: '2026-12-02T09:00:00Z',
  };
  let state: DaemonState = { ...createInitialDaemonState(), routines: [routine] };
  const baseEvent = { seq: 1, sessionId: 's1', turnId: 't1', partnerId: 'alpha', timestamp: '2026-12-02T10:00:00Z' };

  const envelopes: DaemonStreamEnvelope[] = [
    turnEnv(1, { ...baseEvent, kind: 'turn_started', promptText: 'hi' }),
    turnEnv(2, { ...baseEvent, seq: 2, kind: 'thinking_delta', delta: 'Analyzing...' }),
    turnEnv(3, {
      ...baseEvent,
      seq: 3,
      kind: 'tool_call',
      call: { toolCallId: 'tc-1', canonicalName: 'read_file', kind: 'native', toolName: 'read_file', arguments: { Path: '/repo/a.ts' }, status: 'running' },
    }),
    turnEnv(4, {
      ...baseEvent,
      seq: 4,
      kind: 'tool_call_update',
      call: { toolCallId: 'tc-1', canonicalName: 'read_file', kind: 'native', toolName: 'read_file', arguments: { Path: '/repo/a.ts' }, status: 'completed', output: 'ok' },
    }),
    turnEnv(5, { ...baseEvent, seq: 5, kind: 'text_delta', delta: 'Done.' }),
    makeEnvelope(6, { type: 'permission_ticket', ticket: makeTicket({ requestId: 'req-1' }) }),
    makeEnvelope(7, {
      type: 'handoff_updated',
      handoff: {
        handoffId: 'ho-1',
        conversationId: 'c1',
        threadId: null,
        fromPartnerId: 'alpha',
        toPartnerId: 'beta',
        objective: 'Audit',
        deliveryMode: 'queue',
        status: 'running',
        createdAt: '2026-12-02T10:00:06Z',
        updatedAt: '2026-12-02T10:00:06Z',
      },
    }),
    makeEnvelope(8, { type: 'routine_triggered', routineId: 'rt-1', conversationId: 'c1', suppressedIdle: true }),
  ];

  for (const env of envelopes) state = applyStreamEnvelope(state, env);

  const turn = state.activeTurnsByScope[toScopeKey('c1', null)]?.alpha;
  assert.ok(turn);
  assert.equal(turn.thinkingBuffer, 'Analyzing...');
  assert.equal(turn.textBuffer, 'Done.');
  assert.equal(turn.toolCalls['tc-1']?.status, 'completed');
  assert.equal(state.permissionsByConv.c1?.length, 1);
  assert.equal(state.handoffsByConv.c1?.[0].status, 'running');
  assert.equal(state.routines[0].lastStatus, 'suppressed_idle');
  assert.equal(state.latestSeq, 8);
});

test('applyStreamEnvelope suppresses NO_REPLY and partner_skipped without polluting messages', () => {
  const scope = toScopeKey('c1', null);
  let state: DaemonState = createInitialDaemonState();
  const base = { seq: 1, sessionId: 's1', turnId: 't1', partnerId: 'alpha', timestamp: '2026-12-02T10:00:00Z' };

  state = applyStreamEnvelope(state, turnEnv(1, { ...base, kind: 'text_delta', delta: 'NO_REPLY' }));
  assert.ok(state.activeTurnsByScope[scope]?.alpha);

  state = applyStreamEnvelope(state, turnEnv(2, { ...base, seq: 2, kind: 'turn_completed', stopReason: 'end_turn' }));
  assert.equal(state.activeTurnsByScope[scope]?.alpha, undefined);

  state = applyStreamEnvelope(
    state,
    makeEnvelope(3, { type: 'message_created', message: makeMessage({ id: 'm-no', content: ' NO_REPLY ', streamSeq: 3 }) }),
  );
  assert.equal(state.messagesByScope[scope]?.length ?? 0, 0);

  state = applyStreamEnvelope(
    state,
    makeEnvelope(4, { type: 'partner_skipped', partnerId: 'beta', reason: 'not_mentioned' }),
  );
  assert.equal(state.messagesByScope[scope]?.length ?? 0, 0);
  assert.equal(state.latestSeq, 4);
});

test('applyStreamEnvelope enforces strict threadId isolation without reordering conversations', () => {
  const convOld = makeConversation('c-old', '2026-12-02T10:00:00Z');
  const convNew = makeConversation('c-new', '2026-12-02T10:10:00Z');
  let state: DaemonState = {
    ...createInitialDaemonState(),
    conversations: [convNew, convOld],
    threadsByConv: {
      'c-old': [
        {
          id: 'th-1',
          conversationId: 'c-old',
          threadRootId: 'root-1',
          title: 'Topic 1',
          createdAt: '2026-12-02T10:00:00Z',
          updatedAt: '2026-12-02T10:00:00Z',
        },
      ],
    },
  };

  state = applyStreamEnvelope(state, {
    seq: 11,
    conversationId: 'c-old',
    threadId: 'th-1',
    timestamp: '2026-12-02T11:00:00Z',
    payload: {
      type: 'message_created',
      message: makeMessage({
        id: 'm-thread',
        conversationId: 'c-old',
        threadId: 'th-1',
        content: 'Isolated reply',
        createdAt: '2026-12-02T11:00:00Z',
        streamSeq: 11,
      }),
    },
  });

  assert.equal(state.messagesByScope[toScopeKey('c-old', null)]?.length ?? 0, 0);
  assert.equal(state.messagesByScope[toScopeKey('c-old', 'th-1')]?.length, 1);
  assert.equal(state.conversations[0].id, 'c-new');
  assert.equal(state.threadsByConv['c-old']?.[0].updatedAt, '2026-12-02T11:00:00Z');
});

test('daemonStore replays afterSeq on reconnect and resets cursor when daemon DB seq regresses', async () => {
  const prevDesc = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', { value: createMemoryStorage(), configurable: true });
  const sources: MockEventSource[] = [];
  let serverLatestSeq = 12;

  const client = createMockClient({
    getHealth: async () => ({
      ok: true,
      keepDaemonAlive: true,
      activeSessions: 0,
      latestSeq: serverLatestSeq,
      partnerCount: 1,
    }),
  });

  try {
    const store = createDaemonStore({
      initialBaseUrl: 'http://127.0.0.1:4310',
      createClient: () => client,
      createEventSource: (url) => {
        const es = new MockEventSource(url);
        sources.push(es);
        return es;
      },
    });

    await store.bootstrap();
    assert.ok(sources[0].url.includes('afterSeq=0'));
    sources[0].emitOpen();
    assert.equal(store.getState().connectionStatus, 'connected');

    sources[0].emit(
      'message_created',
      makeEnvelope(12, { type: 'message_created', message: makeMessage({ id: 'm-12', streamSeq: 12, content: 'replayed' }) }),
    );
    assert.equal(store.getState().latestSeq, 12);

    await store.bootstrap();
    assert.ok(sources[0].closed);
    assert.ok(sources[1].url.includes('afterSeq=12'));

    serverLatestSeq = 2;
    await store.bootstrap();
    assert.ok(sources[2].url.includes('afterSeq=0'));
    assert.equal(store.getState().latestSeq, 0);
    store.disconnectSse();
  } finally {
    if (prevDesc) Object.defineProperty(globalThis, 'localStorage', prevDesc);
    else Reflect.deleteProperty(globalThis, 'localStorage');
  }
});

test('daemonStore scanImports and importSession refresh conversations, select imported threadless scope, and hydrate trajectory meta', async () => {
  const prevDesc = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', { value: createMemoryStorage(), configurable: true });
  const importedConv = makeConversation('conv-imported', '2026-12-02T12:00:00Z');
  const importedMsg = makeMessage({
    id: 'msg-imp-1',
    conversationId: 'conv-imported',
    content: 'Imported summary',
    meta: {
      trajectory: {
        thinking: 'Analysed 12 steps',
        durationMs: 3400,
        model: 'gemini-2.5-pro',
        toolCalls: [
          {
            toolCallId: 'tc-imp-1',
            canonicalName: 'invoke_subagent',
            kind: 'native',
            toolName: 'invoke_subagent',
            arguments: { AgentName: 'lo-scout' },
            status: 'completed',
          },
        ],
      },
    },
  });

  const client = createMockClient({
    scanImports: async () => [
      {
        source: 'claude-code',
        externalId: 'cc-99',
        title: 'Claude Refactor',
        cwd: '/workspace/mbot',
        detectedAgent: null,
        model: 'claude-sonnet-4-5',
        stepCount: 48,
        updatedAt: '2026-12-02T12:00:00Z',
        alreadyImported: false,
      },
    ],
    executeImport: async () => ({
      conversation: importedConv,
      partnerId: 'default',
      harness: 'claude-code',
      useDefaultAgent: true,
      detectedAgent: null,
      model: 'claude-sonnet-4-5',
      importedMessageCount: 2,
      importedToolCallCount: 48,
      pendingImportHandoff: true,
    }),
    listConversations: async () => [importedConv, makeConversation('c1', '2026-12-02T10:00:00Z')],
    listMessages: async ({ conversationId }) => (conversationId === 'conv-imported' ? [importedMsg] : []),
  });

  try {
    const store = createDaemonStore({
      initialBaseUrl: 'http://127.0.0.1:4310',
      createClient: () => client,
      createEventSource: (url) => new MockEventSource(url),
    });

    const scanned = await store.scanImports();
    assert.equal(scanned.length, 1);
    assert.equal(scanned[0]?.source, 'claude');

    const result = await store.importSession({ source: 'claude-code', externalId: 'cc-99' });
    assert.equal(result.pendingImportHandoff, true);
    assert.equal(store.getState().activeConversationId, 'conv-imported');
    assert.equal(store.getState().activeThreadId, null);
    assert.equal(store.getState().activeNav, 'chat');
    assert.equal(store.getState().conversations[0]?.id, 'conv-imported');
    const loadedMsgs = store.getState().messagesByScope[toScopeKey('conv-imported', null)] ?? [];
    assert.equal(loadedMsgs.length, 1);
    assert.equal((loadedMsgs[0]?.meta?.trajectory as { durationMs?: number } | undefined)?.durationMs, 3400);
  } finally {
    if (prevDesc) Object.defineProperty(globalThis, 'localStorage', prevDesc);
    else Reflect.deleteProperty(globalThis, 'localStorage');
  }
});
