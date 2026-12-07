/**
 * Purpose: Unit and store integration tests for conversation_upserted, conversation_deleted, and missing-conversation SSE refresh fallback.
 * Context: Runs directly under Node >= 22.18 type stripping without DOM or browser globals.
 * Exports/Usage: Executed via `node --test tests/daemon-state-conversation-sync.test.ts`.
 * Prerequisites: node:test, node:assert/strict, ../src/store/daemonStore.ts, ../src/types/index.ts.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import type { DaemonApiClient } from '../src/api/daemonClient.ts';
import {
  applyStreamEnvelope,
  createDaemonStore,
  createInitialDaemonState,
  type DaemonState,
  type EventSourceLike,
} from '../src/store/daemonStore.ts';
import {
  toScopeKey,
  type ChatMessageRecord,
  type ConversationRecord,
  type DaemonStreamEnvelope,
  type DaemonStreamPayload,
  type NormalizedTurnEvent,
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

function makeConversation(id: string, updatedAt: string, overrides: Partial<ConversationRecord> = {}): ConversationRecord {
  return {
    id,
    kind: 'dm',
    title: `Conv ${id}`,
    replyMode: 'all',
    cwd: '/repo',
    keepAlive: true,
    members: [{ conversationId: id, partnerId: 'alpha', harness: 'agy', role: 'lead', position: 0, lastSeenSeq: 0 }],
    archivedAt: null,
    trashedAt: null,
    createdAt: '2026-12-05T10:00:00.000Z',
    updatedAt,
    ...overrides,
  };
}

function makeMessage(conversationId: string, overrides: Partial<ChatMessageRecord> = {}): ChatMessageRecord {
  return {
    rowId: 1,
    id: `msg-${conversationId}-1`,
    streamSeq: 1,
    conversationId,
    threadId: null,
    senderKind: 'partner',
    senderId: 'alpha',
    content: 'hello',
    mentions: [],
    createdAt: '2026-12-05T10:05:00.000Z',
    ...overrides,
  };
}

function makeEnvelope(seq: number, payload: DaemonStreamPayload, conversationId?: string): DaemonStreamEnvelope {
  return {
    seq,
    conversationId,
    threadId: null,
    timestamp: '2026-12-05T10:05:00.000Z',
    payload,
  };
}

function createMockClient(overrides: Partial<DaemonApiClient> = {}): DaemonApiClient {
  const baseUrl = 'http://127.0.0.1:4310';
  const unimpl = async () => {
    throw new Error('not implemented');
  };
  return {
    baseUrl,
    buildEventsUrl: (afterSeq?: number) => (typeof afterSeq === 'number' ? `${baseUrl}/api/events?afterSeq=${afterSeq}` : `${baseUrl}/api/events`),
    getHealth: async () => ({ ok: true, keepDaemonAlive: true, activeSessions: 0, latestSeq: 1, partnerCount: 1 }),
    listPartners: async () => [],
    reloadPartners: unimpl,
    setPartnerDefaultHarness: unimpl,
    listConversations: async () => [],
    getConversation: unimpl,
    createConversation: unimpl,
    listThreads: async () => [],
    createThread: unimpl,
    listMessages: async () => [],
    postMessage: unimpl,
    steerSession: unimpl,
    abortSession: unimpl,
    listPendingPermissions: async () => [],
    respondPermission: unimpl,
    createTaskHandoff: unimpl,
    listTaskHandoffs: async () => [],
    listRoutines: async () => [],
    createRoutine: unimpl,
    updateRoutine: unimpl,
    deleteRoutine: unimpl,
    triggerRoutineNow: unimpl,
    scanImports: async () => [],
    executeImport: unimpl,
    ...overrides,
  };
}

test('conversation_upserted inserts new external conversation and updates/re-sorts existing conversations', () => {
  const c1 = makeConversation('c1', '2026-12-05T10:00:00Z');
  const c2 = makeConversation('c2', '2026-12-05T09:50:00.500Z');
  let state = { ...createInitialDaemonState(), conversations: [c1, c2] };

  const external = makeConversation('c_ext', '2026-12-05T10:01:00.123Z', { title: 'External Created' });
  state = applyStreamEnvelope(state, makeEnvelope(2, { type: 'conversation_upserted', conversation: external }, 'c_ext'));
  assert.deepEqual(state.conversations.map((c) => c.id), ['c_ext', 'c1', 'c2']);
  assert.equal(state.conversations[0].title, 'External Created');

  const updatedC2 = makeConversation('c2', '2026-12-05T10:02:00Z', {
    title: 'Renamed C2',
    archivedAt: '2026-12-05T10:02:00Z',
  });
  state = applyStreamEnvelope(state, makeEnvelope(3, { type: 'conversation_upserted', conversation: updatedC2 }, 'c2'));
  assert.deepEqual(state.conversations.map((c) => c.id), ['c2', 'c_ext', 'c1']);
  assert.equal(state.conversations[0].title, 'Renamed C2');
  assert.equal(state.conversations[0].archivedAt, '2026-12-05T10:02:00Z');
});

test('conversation_deleted removes conversation, cleans transient state, and clears activeConversationId only when matched', () => {
  const c1 = makeConversation('c1', '2026-12-05T10:01:00Z');
  const c2 = makeConversation('c2', '2026-12-05T10:00:00Z');
  const rootC1 = toScopeKey('c1', null);
  const thrC1 = toScopeKey('c1', 'thr-1');
  const rootC2 = toScopeKey('c2', null);

  const initial: DaemonState = {
    ...createInitialDaemonState(),
    activeConversationId: 'c1',
    activeThreadId: 'thr-1',
    conversations: [c1, c2],
    pinnedConversationIds: ['c1', 'c2'],
    threadsByConv: {
      c1: [{ id: 'thr-1', conversationId: 'c1', threadRootId: 'm1', title: 'T1', createdAt: '2026-12-05T10:00:00Z', updatedAt: '2026-12-05T10:00:00Z' }],
      c2: [{ id: 'thr-2', conversationId: 'c2', threadRootId: 'm2', title: 'T2', createdAt: '2026-12-05T10:00:00Z', updatedAt: '2026-12-05T10:00:00Z' }],
    },
    messagesByScope: { [rootC1]: [makeMessage('c1')], [thrC1]: [makeMessage('c1', { threadId: 'thr-1' })], [rootC2]: [makeMessage('c2')] },
    activeTurnsByScope: {
      [rootC1]: {
        alpha: {
          daemonSessionId: 'ds-1', turnId: 't1', partnerId: 'alpha', conversationId: 'c1', threadId: null,
          status: 'running' as const, textBuffer: 'hi', thinkingBuffer: '', toolCalls: {}, toolCallOrder: [],
          startedAt: '2026-12-05T10:00:00Z', updatedAt: '2026-12-05T10:00:00Z',
        },
      },
      [rootC2]: {},
    },
    handoffsByConv: { c1: [{ handoffId: 'h1', conversationId: 'c1', threadId: null, fromPartnerId: 'a', toPartnerId: 'b', objective: 'x', deliveryMode: 'queue' as const, status: 'running' as const, createdAt: '2026-12-05T10:00:00Z', updatedAt: '2026-12-05T10:00:00Z' }] },
    managedHarnessesByConv: {
      c1: [{
        runId: 'r1', parentConversationId: 'c1', parentThreadId: null, parentPartnerId: 'alpha',
        daemonSessionId: 'ds-sub-1', externalSessionId: null, harness: 'agy', role: 'worker', title: 'Sub',
        cwd: '/repo', resolvedModel: 'gemini-4-hydrogen', modelSource: 'explicit', effortLevel: 'medium',
        permissionMode: 'default', status: 'running', brokerManaged: true, prompt: 'go',
        thinkingBuffer: '', textBuffer: '', toolCalls: [], finalOutput: null, errorMessage: null,
        contextTokens: 0, startedAt: '2026-12-05T10:00:00Z', updatedAt: '2026-12-05T10:00:00Z',
        completedAt: null, durationMs: null,
      }],
    },
    permissionsByConv: { c1: [{ requestId: 'p1', daemonSessionId: 'ds-1', conversationId: 'c1', threadId: null, partnerId: 'alpha', toolName: 'bash', summary: 'run', options: [], status: 'pending' as const, createdAt: '2026-12-05T10:00:00Z' }] },
    draftsByScope: { [rootC1]: 'draft 1', [rootC2]: 'draft 2' },
    openSubagentPanes: [
      { paneId: 'pane-1', conversationId: 'c1', threadId: null, rootToolCallId: 'tc1', pathToolCallIds: ['tc1'], depth: 0, roleLabel: 'explore' },
      { paneId: 'pane-2', conversationId: 'c2', threadId: null, rootToolCallId: 'tc2', pathToolCallIds: ['tc2'], depth: 0, roleLabel: 'explore' },
    ],
  };

  const afterDeleteC1 = applyStreamEnvelope(initial, makeEnvelope(4, { type: 'conversation_deleted', conversationId: 'c1' }, 'c1'));
  assert.deepEqual(afterDeleteC1.conversations.map((c) => c.id), ['c2']);
  assert.equal(afterDeleteC1.activeConversationId, null);
  assert.equal(afterDeleteC1.activeThreadId, null);
  assert.deepEqual(afterDeleteC1.pinnedConversationIds, ['c2']);
  assert.equal(afterDeleteC1.threadsByConv.c1, undefined);
  assert.ok(afterDeleteC1.threadsByConv.c2);
  assert.equal(afterDeleteC1.messagesByScope[rootC1], undefined);
  assert.equal(afterDeleteC1.messagesByScope[thrC1], undefined);
  assert.ok(afterDeleteC1.messagesByScope[rootC2]);
  assert.equal(afterDeleteC1.activeTurnsByScope[rootC1], undefined);
  assert.equal(afterDeleteC1.handoffsByConv.c1, undefined);
  assert.equal(afterDeleteC1.managedHarnessesByConv.c1, undefined);
  assert.equal(afterDeleteC1.permissionsByConv.c1, undefined);
  assert.equal(afterDeleteC1.draftsByScope[rootC1], undefined);
  assert.equal(afterDeleteC1.draftsByScope[rootC2], 'draft 2');
  assert.deepEqual(afterDeleteC1.openSubagentPanes.map((p) => p.paneId), ['pane-2']);

  const withActiveC2 = { ...afterDeleteC1, activeConversationId: 'c2', activeThreadId: 'thr-2' };
  const afterDeleteUnknown = applyStreamEnvelope(withActiveC2, makeEnvelope(5, { type: 'conversation_deleted', conversationId: 'c999' }, 'c999'));
  assert.equal(afterDeleteUnknown.activeConversationId, 'c2');
  assert.equal(afterDeleteUnknown.activeThreadId, 'thr-2');
});

test('missing-conversation SSE fallback debounces refreshConversations and cleans up on disconnectSse', async () => {
  const sources: MockEventSource[] = [];
  let listCalls = 0;
  const knownConv = makeConversation('c1', '2026-12-05T10:00:00Z');
  const externalConv = makeConversation('c_ext', '2026-12-05T10:06:00Z', { title: 'Synced via Fallback' });
  let remoteList: ConversationRecord[] = [knownConv];

  const store = createDaemonStore({
    initialBaseUrl: 'http://127.0.0.1:4310',
    createEventSource: (url) => {
      const es = new MockEventSource(url);
      sources.push(es);
      return es;
    },
    createClient: () =>
      createMockClient({
        listConversations: async () => {
          listCalls += 1;
          return remoteList;
        },
        listThreads: async () => [],
        listMessages: async () => [],
        listTaskHandoffs: async () => [],
      }),
  });

  await store.bootstrap();
  assert.equal(listCalls, 1);
  const es = sources[0];
  es.emitOpen();

  // Direct conversation_upserted & conversation_deleted over SSE update state without extra listConversations calls
  const sseExternal = makeConversation('c_sse', '2026-12-05T10:04:00Z', { title: 'SSE Direct' });
  es.emit('conversation_upserted', makeEnvelope(2, { type: 'conversation_upserted', conversation: sseExternal }, 'c_sse'));
  assert.deepEqual(store.getState().conversations.map((c) => c.id), ['c_sse', 'c1']);

  // Known conversation event must NOT trigger fallback refresh
  es.emit('message_created', makeEnvelope(3, { type: 'message_created', message: makeMessage('c1') }, 'c1'));
  await new Promise((r) => setTimeout(r, 350));
  assert.equal(listCalls, 1);

  es.emit('conversation_deleted', makeEnvelope(4, { type: 'conversation_deleted', conversationId: 'c_sse' }, 'c_sse'));
  assert.deepEqual(store.getState().conversations.map((c) => c.id), ['c1']);

  // Unknown conversation burst (turn_event + message_created) should coalesce into 1 debounced refresh
  remoteList = [knownConv, externalConv];
  const turnStart: NormalizedTurnEvent = {
    kind: 'turn_started', seq: 1, sessionId: 's1', turnId: 't1', partnerId: 'alpha',
    timestamp: '2026-12-05T10:06:00Z', promptText: 'hi',
  };
  es.emit('turn_event', makeEnvelope(5, { type: 'turn_event', daemonSessionId: 'ds-1', event: turnStart }, 'c_ext'));
  es.emit('message_created', makeEnvelope(6, { type: 'message_created', message: makeMessage('c_ext') }, 'c_ext'));
  assert.equal(listCalls, 1);

  await new Promise((r) => setTimeout(r, 400));
  assert.equal(listCalls, 2);
  assert.deepEqual(store.getState().conversations.map((c) => c.id), ['c_ext', 'c1']);

  // Another unknown conversation followed immediately by disconnectSse() must cancel the timer
  const cLater = makeConversation('c_later', '2026-12-05T10:07:00Z');
  remoteList = [knownConv, externalConv, cLater];
  es.emit('message_created', makeEnvelope(7, { type: 'message_created', message: makeMessage('c_later') }, 'c_later'));
  store.disconnectSse();
  await new Promise((r) => setTimeout(r, 400));
  assert.equal(listCalls, 2);
  assert.ok(!store.getState().conversations.some((c) => c.id === 'c_later'));
});
