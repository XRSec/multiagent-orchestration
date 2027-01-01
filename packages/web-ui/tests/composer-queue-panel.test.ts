/**
 * Purpose: Deterministic unit and store tests for Track T12 Lane 2 queue, rewind, fork reducers/actions, and queue helpers.
 * Context: Runs directly under Node >= 22.18 type stripping without DOM globals.
 * Exports/Usage: Executed via `node --test packages/web-ui/tests/composer-queue-panel.test.ts`.
 * Prerequisites: node:test, node:assert/strict, ../src/store/*, ../src/api/daemonClient.ts, ../src/types/index.ts.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { i18n } from '../src/i18n/index.ts';
import { DaemonApiError, type DaemonApiClient } from '../src/api/daemonClient.ts';
import {
  applyStreamEnvelope,
  createDaemonStore,
  createInitialDaemonState,
  type DaemonState,
  type EventSourceLike,
} from '../src/store/daemonStore.ts';
import { createSseController } from '../src/store/daemonSse.ts';
import {
  computeQueueMoveTargetIndex,
  formatQueuePreviewText,
  getQueueMoveBounds,
  mergePulledQueueTextIntoDraft,
  resolveQueuePartnerLabel,
  sortQueueItems,
} from '../src/store/daemonStateHistory.ts';
import {
  cancelQueueItemEdit,
  getQueueEditTarget,
  pullBackActiveQueueEditToDraft,
  reconcileQueueEditWithItems,
  resetQueueEditStore,
  saveActiveQueueEdit,
  startQueueItemEdit,
  subscribeComposerFocus,
} from '../src/features/composer/queueEditStore.ts';
import {
  getMessageEditTarget,
  resetMessageEditStore,
  startMessageEdit,
} from '../src/features/composer/messageEditStore.ts';
import {
  toScopeKey,
  type ChatMessageRecord,
  type ConversationQueueItem,
  type ConversationRecord,
  type DaemonStreamEnvelope,
  type DaemonStreamPayload,
  type RegisteredPartnerRecord,
  type RewindCommitResult,
  type RewindPreviewResult,
} from '../src/types/index.ts';

function makeConversation(id: string, title = `Conv ${id}`, updatedAt = '2026-12-05T10:00:00.000Z'): ConversationRecord {
  return {
    id,
    kind: 'group',
    title,
    replyMode: 'mentioned',
    cwd: '/repo',
    keepAlive: true,
    members: [
      { conversationId: id, partnerId: 'alpha', harness: 'agy', role: 'lead', position: 0, lastSeenSeq: 0 },
      { conversationId: id, partnerId: 'beta', harness: 'claude-code', role: 'specialist', position: 1, lastSeenSeq: 0 },
    ],
    createdAt: '2026-12-05T09:00:00.000Z',
    updatedAt,
  };
}

function makeMessage(id: string, rowId: number, content: string, threadId: string | null = null): ChatMessageRecord {
  return {
    rowId,
    id,
    streamSeq: rowId,
    conversationId: 'c1',
    threadId,
    senderKind: rowId % 2 === 1 ? 'user' : 'partner',
    senderId: rowId % 2 === 1 ? 'user' : 'alpha',
    content,
    mentions: [],
    createdAt: `2026-12-05T10:0${rowId}:00.000Z`,
  };
}

function makeQueueItem(overrides: Partial<ConversationQueueItem> = {}): ConversationQueueItem {
  return {
    messageId: 'q-1',
    conversationId: 'c1',
    threadId: null,
    recipientId: 'alpha',
    senderId: 'user',
    text: 'Follow-up prompt',
    deliveryMode: 'queue',
    position: 0,
    createdAt: '2026-12-05T10:01:00.000Z',
    updatedAt: '2026-12-05T10:01:00.000Z',
    ...overrides,
  };
}

function makeEnvelope(seq: number, payload: DaemonStreamPayload, conversationId = 'c1'): DaemonStreamEnvelope {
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
    buildEventsUrl: () => `${baseUrl}/api/events`,
    getHealth: async () => ({
      ok: true, keepDaemonAlive: true, activeSessions: 0, latestSeq: 1, partnerCount: 1,
    }),
    listPartners: async () => [],
    reloadPartners: async () => [],
    setPartnerDefaultHarness: unimpl,
    listConversations: async () => [makeConversation('c1')],
    createConversation: unimpl,
    getConversation: unimpl,
    listThreads: async () => [],
    createThread: unimpl,
    listMessages: async () => [],
    postMessage: unimpl,
    steerSession: async () => ({ outcome: 'injected' }),
    abortSession: async () => ({ aborted: true }),
    listPendingPermissions: async () => [],
    respondPermission: unimpl,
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

function createNoopEventSource(): EventSourceLike {
  return {
    readyState: 1,
    onopen: null,
    onerror: null,
    addEventListener: () => undefined,
    close: () => undefined,
  };
}

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify({ ok: true, data }), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function errorResponse(status: number, code: string, message: string): Response {
  return new Response(JSON.stringify({ ok: false, error: { code, message } }), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

test('applyStreamEnvelope reduces queue_updated and messages_rewound cleanly', () => {
  const scopeKey = toScopeKey('c1', null);
  const initial: DaemonState = {
    ...createInitialDaemonState(),
    messagesByScope: {
      [scopeKey]: [
        makeMessage('m1', 1, 'First user prompt'),
        makeMessage('m2', 2, 'First reply'),
        makeMessage('m3', 3, 'Second user prompt'),
        makeMessage('m4', 4, 'Second reply'),
      ],
    },
    replyTargetByScope: {
      [scopeKey]: { messageId: 'm4', senderKind: 'partner', senderId: 'alpha', excerpt: 'Second reply' },
    },
    activeTurnsByScope: {
      [scopeKey]: {
        alpha: {
          daemonSessionId: 'ds-1', turnId: 't-2', partnerId: 'alpha', conversationId: 'c1', threadId: null,
          status: 'running', textBuffer: 'partial', thinkingBuffer: '', toolCalls: {}, toolCallOrder: [],
          startedAt: '2026-12-05T10:04:00.000Z', updatedAt: '2026-12-05T10:04:01.000Z',
        },
      },
    },
  };

  const q2 = makeQueueItem({ messageId: 'q-2', position: 1, text: 'Second queued' });
  const q1 = makeQueueItem({ messageId: 'q-1', position: 0, text: 'First queued' });
  const afterQueue = applyStreamEnvelope(
    initial,
    makeEnvelope(11, { type: 'queue_updated', conversationId: 'c1', threadId: null, items: [q2, q1] }),
  );
  assert.deepEqual(afterQueue.queuedItemsByScope[scopeKey]?.map((i) => i.messageId), ['q-1', 'q-2']);

  const afterRewind = applyStreamEnvelope(
    afterQueue,
    makeEnvelope(12, {
      type: 'messages_rewound',
      conversationId: 'c1',
      threadId: null,
      targetMessageId: 'm2',
      includeTarget: false,
      removedMessageIds: ['m3', 'm4'],
      restoredFiles: ['src/app.ts'],
    }),
  );
  assert.deepEqual(afterRewind.messagesByScope[scopeKey]?.map((m) => m.id), ['m1', 'm2']);
  assert.equal(afterRewind.activeTurnsByScope[scopeKey], undefined);
  assert.equal(afterRewind.replyTargetByScope[scopeKey], null);

  const afterDelete = applyStreamEnvelope(
    afterRewind,
    makeEnvelope(13, { type: 'conversation_deleted', conversationId: 'c1' }),
  );
  assert.equal(afterDelete.queuedItemsByScope[scopeKey], undefined);
});

test('daemonStore queue actions call REST endpoints and update queuedItemsByScope', async () => {
  const requests: Array<{ method: string; url: string; body: unknown }> = [];
  const q1 = makeQueueItem({ messageId: 'q-1', recipientId: 'alpha', position: 0, text: 'Alpha task 1' });
  const q2 = makeQueueItem({ messageId: 'q-2', recipientId: 'alpha', position: 1, text: 'Alpha task 2' });
  const q1Edited = { ...q1, text: 'Alpha task 1 edited' };

  const mockFetch: typeof globalThis.fetch = async (input, init) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : null;
    requests.push({ method, url, body });

    if (method === 'GET' && url.endsWith('/api/conversations/c1/queue')) {
      return jsonResponse({ items: [q1, q2] });
    }
    if (method === 'PATCH' && url.endsWith('/api/conversations/c1/queue/q-1')) {
      return jsonResponse({ item: q1Edited, items: [q1Edited, q2] });
    }
    if (method === 'POST' && url.endsWith('/api/conversations/c1/queue/q-2/move')) {
      return jsonResponse({ items: [{ ...q2, position: 0 }, { ...q1Edited, position: 1 }] });
    }
    if (method === 'POST' && url.endsWith('/api/conversations/c1/queue/q-2/promote')) {
      return jsonResponse({ outcome: 'injected', items: [{ ...q1Edited, position: 0 }] });
    }
    if (method === 'DELETE' && url.includes('/api/conversations/c1/queue/q-1')) {
      return jsonResponse({ cancelled: true, items: [] });
    }
    return errorResponse(404, 'NOT_FOUND', `Unexpected ${method} ${url}`);
  };

  const store = createDaemonStore({
    initialBaseUrl: 'http://127.0.0.1:4310',
    createClient: () => createMockClient(),
    createEventSource: createNoopEventSource,
    fetch: mockFetch,
  });

  const scopeKey = toScopeKey('c1', null);
  const loaded = await store.loadConversationQueue('c1', null);
  assert.equal(loaded.length, 2);
  assert.deepEqual(store.getState().queuedItemsByScope[scopeKey]?.map((i) => i.messageId), ['q-1', 'q-2']);

  await store.updateQueuedMessage('c1', 'q-1', { recipientId: 'alpha', text: 'Alpha task 1 edited', threadId: null });
  assert.equal(store.getState().queuedItemsByScope[scopeKey]?.[0]?.text, 'Alpha task 1 edited');

  await store.moveQueuedMessage('c1', 'q-2', { recipientId: 'alpha', newIndex: 0, threadId: null });
  assert.deepEqual(store.getState().queuedItemsByScope[scopeKey]?.map((i) => i.messageId), ['q-2', 'q-1']);

  const promoted = await store.promoteQueuedMessage('c1', 'q-2', { recipientId: 'alpha', threadId: null });
  assert.equal(promoted.outcome, 'injected');
  assert.deepEqual(store.getState().queuedItemsByScope[scopeKey]?.map((i) => i.messageId), ['q-1']);

  const cancelled = await store.cancelQueuedMessage('c1', 'q-1', { recipientId: 'alpha', threadId: null });
  assert.equal(cancelled.cancelled, true);
  assert.deepEqual(store.getState().queuedItemsByScope[scopeKey], []);
  assert.equal(requests.length, 5);
});

test('daemonStore previewRewind, commitRewind (draft refill & reload), and forkConversation behave per contract', async (t) => {
  const scopeKey = toScopeKey('c1', null);
  const c1 = makeConversation('c1', 'Main Session');
  const forkedConv = makeConversation('c-fork', '分支 · Main Session', '2026-12-05T11:00:00.000Z');
  let serverMessages: ChatMessageRecord[] = [
    makeMessage('m1', 1, 'Initial prompt'),
    makeMessage('m2', 2, 'Initial reply'),
    makeMessage('m3', 3, 'Follow-up prompt'),
    makeMessage('m4', 4, 'Follow-up reply'),
  ];
  let returnConflict = false;

  const mockFetch: typeof globalThis.fetch = async (input, init) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) as Record<string, unknown> : {};

    if (method === 'POST' && url.endsWith('/api/conversations/c1/rewind/preview')) {
      const preview: RewindPreviewResult = {
        conversationId: 'c1',
        targetMessageId: String(body.targetMessageId),
        includeTarget: Boolean(body.includeTarget),
        messagesToRemove: 2,
        affectedFiles: [{ path: 'src/index.ts', status: 'modified' }],
        canRestoreFiles: true,
        draftText: 'Follow-up prompt',
      };
      return jsonResponse(preview);
    }
    if (method === 'POST' && url.endsWith('/api/conversations/c1/rewind')) {
      if (returnConflict) {
        return errorResponse(409, 'SESSION_RUNNING', 'Active turn is running');
      }
      const includeTarget = Boolean(body.includeTarget);
      const removedMessageIds = includeTarget ? ['m1', 'm2', 'm3', 'm4'] : ['m3', 'm4'];
      serverMessages = serverMessages.filter((m) => !removedMessageIds.includes(m.id));
      const res: RewindCommitResult = {
        conversationId: 'c1',
        threadId: null,
        targetMessageId: String(body.targetMessageId),
        includeTarget,
        removedMessageIds,
        removedCount: removedMessageIds.length,
        restoredFiles: body.restoreFiles ? ['src/index.ts'] : [],
        draftText: 'Follow-up prompt',
      };
      return jsonResponse(res);
    }
    if (method === 'POST' && url.endsWith('/api/conversations/c1/fork')) {
      return jsonResponse({ conversation: forkedConv });
    }
    if (method === 'GET' && url.includes('/queue')) {
      return jsonResponse({ items: [] });
    }
    return errorResponse(404, 'NOT_FOUND', `Unexpected ${method} ${url}`);
  };

  const store = createDaemonStore({
    initialBaseUrl: 'http://127.0.0.1:4310',
    createClient: () => createMockClient({
      listConversations: async () => [c1],
      listMessages: async ({ conversationId }) => (conversationId === 'c1' ? serverMessages : [makeMessage('mf1', 1, 'Initial prompt')]),
    }),
    createEventSource: createNoopEventSource,
    fetch: mockFetch,
  });
  t.after(() => store.disconnectSse());

  await store.bootstrap();
  await store.selectConversation('c1');
  assert.deepEqual(store.getState().messagesByScope[scopeKey]?.map((m) => m.id), ['m1', 'm2', 'm3', 'm4']);

  const preview = await store.previewRewind('c1', { targetMessageId: 'm2', includeTarget: false });
  assert.equal(preview.messagesToRemove, 2);
  assert.equal(preview.affectedFiles[0]?.path, 'src/index.ts');

  returnConflict = true;
  await assert.rejects(
    () => store.commitRewind('c1', { targetMessageId: 'm2', includeTarget: false, restoreFiles: false }),
    (err: unknown) => err instanceof DaemonApiError && err.status === 409 && err.code === 'SESSION_RUNNING',
  );
  returnConflict = false;

  const commitRes = await store.commitRewind('c1', {
    targetMessageId: 'm2',
    includeTarget: false,
    restoreFiles: true,
    abortActive: true,
  });
  assert.equal(commitRes.removedCount, 2);
  assert.deepEqual(store.getState().messagesByScope[scopeKey]?.map((m) => m.id), ['m1', 'm2']);
  assert.equal(store.getState().draftsByScope[scopeKey], 'Follow-up prompt');

  // Default commitRewind refills composer draft even when includeTarget is true (inclusive RewindConfirmDialog).
  store.setDraft('c1', null, 'Old unsent draft');
  const inclusiveRes = await store.commitRewind('c1', {
    targetMessageId: 'm2',
    includeTarget: true,
    restoreFiles: false,
    threadId: null,
  });
  assert.equal(inclusiveRes.includeTarget, true);
  assert.equal(store.getState().draftsByScope[scopeKey], 'Follow-up prompt');

  // When refillDraft is explicitly false (Edit-and-Resend), commitRewind preserves the active composer draft.
  store.setDraft('c1', null, 'Keep my composer draft');
  await store.commitRewind(
    'c1',
    {
      targetMessageId: 'm1',
      includeTarget: true,
      restoreFiles: false,
      threadId: null,
    },
    { refillDraft: false },
  );
  assert.equal(store.getState().draftsByScope[scopeKey], 'Keep my composer draft');
  assert.deepEqual(store.getState().messagesByScope[scopeKey], []);

  store.setActiveNav('partners');
  const forked = await store.forkConversation('c1', { targetMessageId: 'm2', title: '实验分支' });
  assert.equal(forked.id, 'c-fork');
  assert.equal(store.getState().activeNav, 'chat');
  assert.equal(store.getState().activeConversationId, 'c-fork');
  assert.ok(store.getState().conversations.some((c) => c.id === 'c-fork'));
});

test('pure queue panel helpers format previews, compute per-recipient move bounds, and merge pulled drafts', () => {
  const items: ConversationQueueItem[] = [
    makeQueueItem({ messageId: 'a2', recipientId: 'alpha', position: 1, text: 'Alpha second' }),
    makeQueueItem({ messageId: 'b1', recipientId: 'beta', position: 0, text: 'Beta first' }),
    makeQueueItem({ messageId: 'a1', recipientId: 'alpha', position: 0, text: 'Alpha   first\nwith\nnewlines' }),
  ];

  const sorted = sortQueueItems(items);
  assert.deepEqual(sorted.map((i) => i.messageId), ['a1', 'b1', 'a2']);

  assert.equal(formatQueuePreviewText('  hello\n\nworld  '), 'hello world');
  assert.equal(formatQueuePreviewText('   '), '(空消息)');
  assert.equal(formatQueuePreviewText('abcdefghij', 6), 'abcde…');

  const a1Bounds = getQueueMoveBounds(sorted, 'a1', 'alpha');
  assert.deepEqual(a1Bounds, { canMoveUp: false, canMoveDown: true, recipientIndex: 0, recipientCount: 2 });
  assert.equal(computeQueueMoveTargetIndex(sorted, 'a1', 'alpha', 'up'), null);
  assert.equal(computeQueueMoveTargetIndex(sorted, 'a1', 'alpha', 'down'), 1);

  const a2Bounds = getQueueMoveBounds(sorted, 'a2', 'alpha');
  assert.deepEqual(a2Bounds, { canMoveUp: true, canMoveDown: false, recipientIndex: 1, recipientCount: 2 });
  assert.equal(computeQueueMoveTargetIndex(sorted, 'a2', 'alpha', 'up'), 0);
  assert.equal(computeQueueMoveTargetIndex(sorted, 'a2', 'alpha', 'down'), null);

  assert.equal(mergePulledQueueTextIntoDraft('', 'Queued text'), 'Queued text');
  assert.equal(mergePulledQueueTextIntoDraft('Existing draft  ', 'Queued text'), 'Existing draft\n\nQueued text');

  const partners: RegisteredPartnerRecord[] = [{
    partnerId: 'alpha',
    name: '架构师 Alpha',
    description: 'desc',
    defaultHarness: 'agy',
    modelTier: 'pro',
    allowedTools: [],
    skills: [],
    mcpServers: [],
    runtimeEpochSha256: 'sha',
    updatedAt: '2026-12-05T00:00:00.000Z',
  }];
  assert.equal(resolveQueuePartnerLabel('alpha', partners), '架构师 Alpha');
  assert.equal(resolveQueuePartnerLabel('unknown-p', partners), 'unknown-p');
});

test('createSseController registers queue_updated and messages_rewound listeners and delivers named events', (t) => {
  const scopeKey = toScopeKey('c1', null);
  let state: DaemonState = {
    ...createInitialDaemonState(),
    conversations: [makeConversation('c1')],
    messagesByScope: {
      [scopeKey]: [
        makeMessage('m1', 1, 'First user prompt'),
        makeMessage('m2', 2, 'First reply'),
        makeMessage('m3', 3, 'Second user prompt'),
      ],
    },
    replyTargetByScope: {
      [scopeKey]: { messageId: 'm3', senderKind: 'user', senderId: 'user', excerpt: 'Second user prompt' },
    },
  };

  const listeners = new Map<string, Array<(event: MessageEvent<string>) => void>>();
  const stubSource: EventSourceLike = {
    readyState: 1,
    onopen: null,
    onerror: null,
    addEventListener(type, listener) {
      const list = listeners.get(type) ?? [];
      list.push(listener);
      listeners.set(type, list);
    },
    close: () => undefined,
  };

  const receivedEnvelopes: DaemonStreamEnvelope[] = [];
  const controller = createSseController(
    () => createMockClient(),
    () => state,
    (updater) => { state = updater(state); },
    () => stubSource,
    {
      scheduleTimeout: ((() => 0) as unknown as typeof globalThis.setTimeout),
      clearTimeoutFn: () => undefined,
      onEnvelope: (envelope) => { receivedEnvelopes.push(envelope); },
    },
  );
  t.after(() => controller.disconnectSse());

  controller.connectSse(10);
  assert.ok(listeners.has('queue_updated'), 'queue_updated listener must be registered');
  assert.ok(listeners.has('messages_rewound'), 'messages_rewound listener must be registered');

  const q1 = makeQueueItem({ messageId: 'q-live-1', position: 0, text: 'Live queued item' });
  const queueEnvelope = makeEnvelope(11, {
    type: 'queue_updated',
    conversationId: 'c1',
    threadId: null,
    items: [q1],
  });
  for (const listener of listeners.get('queue_updated') ?? []) {
    listener(new MessageEvent('queue_updated', { data: JSON.stringify(queueEnvelope) }));
  }

  assert.equal(receivedEnvelopes.length, 1);
  assert.equal(receivedEnvelopes[0]?.payload.type, 'queue_updated');
  assert.deepEqual(state.queuedItemsByScope[scopeKey]?.map((i) => i.messageId), ['q-live-1']);
  assert.equal(state.latestSeq, 11);

  const rewindEnvelope = makeEnvelope(12, {
    type: 'messages_rewound',
    conversationId: 'c1',
    threadId: null,
    targetMessageId: 'm2',
    includeTarget: false,
    removedMessageIds: ['m3'],
    restoredFiles: [],
  });
  for (const listener of listeners.get('messages_rewound') ?? []) {
    listener(new MessageEvent('messages_rewound', { data: JSON.stringify(rewindEnvelope) }));
  }

  assert.equal(receivedEnvelopes.length, 2);
  assert.equal(receivedEnvelopes[1]?.payload.type, 'messages_rewound');
  assert.deepEqual(state.messagesByScope[scopeKey]?.map((m) => m.id), ['m1', 'm2']);
  assert.equal(state.replyTargetByScope[scopeKey], null);
  assert.equal(state.latestSeq, 12);
});

test('T16B queueEditStore stashes/restores draft across switching, cancel, save, pull-back, and external drain', async (t) => {
  resetQueueEditStore();
  resetMessageEditStore();
  t.after(() => {
    resetQueueEditStore();
    resetMessageEditStore();
  });

  const q1 = makeQueueItem({ messageId: 'q-1', recipientId: 'alpha', position: 0, text: 'Alpha prompt' });
  const q2 = makeQueueItem({ messageId: 'q-2', recipientId: 'beta', position: 1, text: 'Beta prompt' });
  let serverItems: ConversationQueueItem[] = [q1, q2];

  const mockFetch: typeof globalThis.fetch = async (input, init) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) as Record<string, unknown> : {};
    if (method === 'GET' && url.endsWith('/api/conversations/c1/queue')) {
      return jsonResponse({ items: serverItems });
    }
    if (method === 'PATCH' && url.endsWith('/api/conversations/c1/queue/q-1')) {
      const updated = { ...q1, text: String(body.text) };
      serverItems = serverItems.map((it) => (it.messageId === 'q-1' ? updated : it));
      return jsonResponse({ item: updated, items: serverItems });
    }
    if (method === 'DELETE' && url.includes('/api/conversations/c1/queue/q-2')) {
      serverItems = serverItems.filter((it) => it.messageId !== 'q-2');
      return jsonResponse({ cancelled: true, items: serverItems });
    }
    return errorResponse(404, 'NOT_FOUND', `Unexpected ${method} ${url}`);
  };

  const store = createDaemonStore({
    initialBaseUrl: 'http://127.0.0.1:4310',
    createClient: () => createMockClient(),
    createEventSource: createNoopEventSource,
    fetch: mockFetch,
  });
  t.after(() => store.disconnectSse());

  const scopeKey = toScopeKey('c1', null);
  await store.loadConversationQueue('c1', null);
  store.setDraft('c1', null, 'unsent user draft');

  let focusCount = 0;
  const unsubFocus = subscribeComposerFocus(scopeKey, () => { focusCount += 1; });
  t.after(unsubFocus);

  const t1 = startQueueItemEdit({ conversationId: 'c1', threadId: null, messageId: q1.messageId, recipientId: q1.recipientId, text: q1.text }, store);
  assert.equal(t1.stashedDraft, 'unsent user draft');
  assert.equal(store.getState().draftsByScope[scopeKey], 'Alpha prompt');
  assert.equal(focusCount, 1);

  store.setDraft('c1', null, 'Temporary edited alpha');
  const t2 = startQueueItemEdit({ conversationId: 'c1', threadId: null, messageId: q2.messageId, recipientId: q2.recipientId, text: q2.text }, store);
  assert.equal(t2.messageId, 'q-2');
  assert.equal(t2.stashedDraft, 'unsent user draft');
  assert.equal(store.getState().draftsByScope[scopeKey], 'Beta prompt');
  assert.equal(focusCount, 2);

  cancelQueueItemEdit(scopeKey, store);
  assert.equal(getQueueEditTarget(scopeKey), null);
  assert.equal(store.getState().draftsByScope[scopeKey], 'unsent user draft');

  startQueueItemEdit({ conversationId: 'c1', threadId: null, messageId: q1.messageId, recipientId: q1.recipientId, text: q1.text }, store);
  assert.equal(await saveActiveQueueEdit(scopeKey, '   ', store), 'empty');
  assert.equal(getQueueEditTarget(scopeKey)?.messageId, 'q-1');
  assert.equal(await saveActiveQueueEdit(scopeKey, '  Alpha prompt updated  ', store), 'saved');
  assert.equal(getQueueEditTarget(scopeKey), null);
  assert.equal(store.getState().draftsByScope[scopeKey], 'unsent user draft');
  assert.equal(store.getState().queuedItemsByScope[scopeKey]?.[0]?.text, 'Alpha prompt updated');

  startQueueItemEdit({ conversationId: 'c1', threadId: null, messageId: q2.messageId, recipientId: q2.recipientId, text: q2.text }, store);
  store.setDraft('c1', null, 'Keep this text as regular draft');
  assert.equal(await pullBackActiveQueueEditToDraft(scopeKey, store), true);
  assert.equal(getQueueEditTarget(scopeKey), null);
  assert.equal(store.getState().draftsByScope[scopeKey], 'Keep this text as regular draft');
  assert.deepEqual(store.getState().queuedItemsByScope[scopeKey]?.map((it) => it.messageId), ['q-1']);

  startQueueItemEdit({ conversationId: 'c1', threadId: null, messageId: 'q-1', recipientId: 'alpha', text: 'Alpha prompt updated' }, store);
  store.setDraft('c1', null, 'In-progress edit text');
  assert.equal(reconcileQueueEditWithItems(scopeKey, []), true);
  assert.equal(getQueueEditTarget(scopeKey), null);
  assert.equal(store.getState().draftsByScope[scopeKey], 'In-progress edit text');

  // Mutual exclusion: starting queue item edit cancels an active messageEditTarget while preserving the original unsent draft.
  store.setDraft('c1', null, 'Original unsent draft');
  startMessageEdit({ conversationId: 'c1', threadId: null, messageId: 'm-user-1', text: 'User message text' }, store);
  assert.equal(getMessageEditTarget(scopeKey)?.messageId, 'm-user-1');
  assert.equal(store.getState().draftsByScope[scopeKey], 'User message text');

  const mutexQueueTarget = startQueueItemEdit(
    { conversationId: 'c1', threadId: null, messageId: q1.messageId, recipientId: q1.recipientId, text: q1.text },
    store,
  );
  assert.equal(getMessageEditTarget(scopeKey), null);
  assert.equal(mutexQueueTarget.stashedDraft, 'Original unsent draft');
  assert.equal(store.getState().draftsByScope[scopeKey], q1.text);
  cancelQueueItemEdit(scopeKey, store);
  assert.equal(store.getState().draftsByScope[scopeKey], 'Original unsent draft');
});

test('queueEditStore acquires, switches, and releases backend edit leases across edit lifecycle', async () => {
  resetQueueEditStore();
  const events: string[] = [];
  let draft = 'idle draft';
  const scopeKey = toScopeKey('c-lease', null);
  const store = {
    getState: () => ({ draftsByScope: { [scopeKey]: draft } }),
    setDraft: (_cid: string, _tid: string | null, content: string) => {
      draft = content;
    },
    acquireQueueEditLease: async (_cid: string, msgId: string, input: { recipientId: string }) => {
      events.push(`acquire:${input.recipientId}:${msgId}`);
      return { acquired: true };
    },
    releaseQueueEditLease: async (_cid: string, msgId: string, params: { recipientId: string }) => {
      events.push(`release:${params.recipientId}:${msgId}`);
      return { released: true };
    },
    updateQueuedMessage: async (_cid: string, msgId: string, input: { recipientId: string; text: string }) => {
      events.push(`save:${input.recipientId}:${msgId}:${input.text}`);
      return {};
    },
    cancelQueuedMessage: async (_cid: string, msgId: string, params: { recipientId: string }) => {
      events.push(`cancel:${params.recipientId}:${msgId}`);
      return {};
    },
  };

  startQueueItemEdit({ conversationId: 'c-lease', threadId: null, messageId: 'm1', recipientId: 'lead', text: 'First' }, store);
  assert.deepEqual(events, ['acquire:lead:m1']);

  // Switching to m2 releases m1's lease first, then acquires m2's lease.
  startQueueItemEdit({ conversationId: 'c-lease', threadId: null, messageId: 'm2', recipientId: 'lead', text: 'Second' }, store);
  assert.deepEqual(events, ['acquire:lead:m1', 'release:lead:m1', 'acquire:lead:m2']);

  // Cancelling m2 releases its lease explicitly.
  cancelQueueItemEdit(scopeKey, store);
  assert.deepEqual(events, ['acquire:lead:m1', 'release:lead:m1', 'acquire:lead:m2', 'release:lead:m2']);

  // Saving m1 does NOT call release beforehand (backend releases atomically after persisting edited text).
  startQueueItemEdit({ conversationId: 'c-lease', threadId: null, messageId: 'm1', recipientId: 'lead', text: 'First' }, store);
  const saveOutcome = await saveActiveQueueEdit(scopeKey, 'First edited', store);
  assert.equal(saveOutcome, 'saved');
  assert.deepEqual(events, [
    'acquire:lead:m1', 'release:lead:m1', 'acquire:lead:m2', 'release:lead:m2', 'acquire:lead:m1', 'save:lead:m1:First edited',
  ]);
  resetQueueEditStore();
});

test('expanded queue rows keep their content height and only the edited index is highlighted', () => {
  const root = path.resolve(import.meta.dirname, '../src/features/composer');
  const panel = fs.readFileSync(path.join(root, 'ComposerQueuePanel.tsx'), 'utf8');
  const css = fs.readFileSync(path.join(root, 'composerQueue.css'), 'utf8');
  const rules = [...css.matchAll(/^([.][^{}\n]+?)\s*\{([^}]+)\}/gm)];
  function rule(selector: string) {
    const matches = rules.filter(([, name]) => name === selector);
    assert.equal(matches.length, 1, `Expected one base rule for ${selector}`);
    return matches[0]![2]!;
  }
  assert.match(panel, /const showFull = expanded && expandable/);
  assert.match(panel, /view\.showFull \? ' mbot-queue-item--expanded'/);
  assert.match(panel, /className=\{rowClass\} role="listitem"/);
  assert.match(panel, /<button[\s\S]*className="mbot-queue-header"[\s\S]*data-testid="queue-header-toggle"/);
  assert.match(panel, /className="mbot-queue-item__controls"[\s\S]*QueueItemExpandToggle[\s\S]*QueueItemRowActions/);
  assert.match(rule('.mbot-queue-list'), /overflow-y:\s*auto/);
  assert.match(rule('.mbot-queue-item'), /flex-shrink:\s*0;/);
  assert.match(rule('.mbot-queue-item--expanded'), /justify-content:\s*flex-start/);
  assert.match(rule('.mbot-queue-item--expanded .mbot-queue-item__main'), /align-items:\s*flex-start/);
  assert.match(rule('.mbot-queue-item__main'), /min-width:\s*0;/);
  assert.match(rule('.mbot-queue-item__preview--expanded'), /overflow-wrap:\s*anywhere/);
  assert.match(rule('.mbot-queue-item__index'), /color:\s*var\(--text-tertiary\)/);
  assert.doesNotMatch(rule('.mbot-queue-item__index'), /--focus-ring/);
  assert.match(rule('.mbot-queue-item--editing .mbot-queue-item__index'), /color:\s*var\(--focus-ring\)/);
});

test('T16B source contracts: zero nested textarea in ComposerQueuePanel and <= 500L / <= 50L AST limits', () => {
  const webRoot = path.resolve(import.meta.dirname, '..');
  const queuePanelSrc = fs.readFileSync(path.join(webRoot, 'src/features/composer/ComposerQueuePanel.tsx'), 'utf8');
  assert.equal(queuePanelSrc.includes('<textarea'), false, 'ComposerQueuePanel.tsx must not render nested <textarea>');
  assert.equal(queuePanelSrc.includes('QueueItemEditForm'), false, 'QueueItemEditForm must be removed');
  assert.match(queuePanelSrc, /startQueueItemEdit/);
  assert.match(queuePanelSrc, /reconcileQueueEditWithItems/);
  assert.match(queuePanelSrc, /mbot-queue-item--editing/);
  assert.match(queuePanelSrc, /t\('composer:queuePanel\.editingPill'\)/);
  assert.equal(i18n.t('composer:queuePanel.editingPill'), '编辑中');

  const bannerSrc = fs.readFileSync(path.join(webRoot, 'src/features/composer/ComposerQueueEditBanner.tsx'), 'utf8');
  assert.match(bannerSrc, /t\('queueEdit\.regionAria'\)/);
  assert.match(bannerSrc, /t\('composer:queueEdit\.pullToDraftLabel'\)/);
  assert.match(bannerSrc, /t\('common:cancel'\)/);
  assert.match(bannerSrc, /t\('common:save'\)/);
  assert.equal(i18n.t('composer:queueEdit.regionAria'), '正在编辑排队消息');
  assert.equal(i18n.t('composer:queueEdit.pullToDraftLabel'), '退回普通草稿');
  assert.equal(i18n.t('common:cancel'), '取消');
  assert.equal(i18n.t('common:save'), '保存');

  const ownedNonTestFiles = [
    'src/features/composer/queueEditStore.ts',
    'src/features/composer/ComposerQueueEditBanner.tsx',
    'src/features/composer/ComposerQueuePanel.tsx',
    'src/features/composer/composerQueue.css',
    'src/features/composer/useComposerState.ts',
    'src/features/composer/ComposerBar.tsx',
  ];

  for (const rel of ownedNonTestFiles) {
    const abs = path.join(webRoot, rel);
    const content = fs.readFileSync(abs, 'utf8');
    const lineCount = content.split('\n').length;
    assert.ok(lineCount <= 500, `${rel} exceeded 500 lines (${lineCount})`);
    if (!rel.endsWith('.ts') && !rel.endsWith('.tsx')) continue;
    const sf = ts.createSourceFile(abs, content, ts.ScriptTarget.Latest, true, rel.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
    const visit = (node: ts.Node): void => {
      if (ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node) || ts.isArrowFunction(node) || ts.isFunctionExpression(node)) {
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
