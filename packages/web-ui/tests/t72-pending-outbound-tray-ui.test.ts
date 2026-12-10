/**
 * Purpose: Unit, store, timeline-merge, SSR, and CSS token audit tests for Track T72 Part B.
 * Context: Verifies pendingOutboundStore FIFO serialization, draft preservation, tray SSR, and timeline filtering.
 * Exports/Usage: Executed via `node --test packages/web-ui/tests/t72-pending-outbound-tray-ui.test.ts`.
 * Prerequisites: node:test, node:assert/strict, node:fs, node:module, node:path, node:url, typescript, react, react-dom/server.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import type { DaemonApiClient } from '../src/api/daemonClient.ts';
import { filterQueuedDmMessages } from '../src/features/chat/timelineMerge.ts';
import { createDaemonStore } from '../src/store/daemonStore.ts';
import { createPendingOutboundStore, type PendingOutboundItem } from '../src/store/pendingOutboundStore.ts';
import {
  toScopeKey,
  type ChatMessageRecord,
  type ConversationQueueItem,
  type GroupWakeRecord,
} from '../src/types/index.ts';

const WEB_UI_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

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

function createDeferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeMessage(overrides: Partial<ChatMessageRecord> & { id: string; createdAt: string }): ChatMessageRecord {
  return {
    rowId: 1,
    streamSeq: 1,
    conversationId: 'conv-1',
    threadId: null,
    senderKind: 'user',
    senderId: 'user',
    content: 'hello',
    mentions: [],
    ...overrides,
  };
}

function makeQueueItem(messageId: string): ConversationQueueItem {
  return {
    messageId,
    conversationId: 'conv-1',
    threadId: null,
    recipientId: 'alpha',
    senderId: 'user',
    text: 'queued',
    deliveryMode: 'queue',
    position: 0,
    createdAt: '2026-12-08T10:00:00.000Z',
    updatedAt: '2026-12-08T10:00:00.000Z',
  };
}

function makeWake(overrides: Partial<GroupWakeRecord> & { partnerId: string }): GroupWakeRecord {
  return {
    conversationId: 'conv-group',
    threadId: null,
    latestUserMessageId: 'u-1',
    count: 1,
    latestContentPreview: 'sync',
    updatedAt: '2026-12-08T10:01:00.000Z',
    ...overrides,
  };
}

test('pendingOutboundStore enforces per-scope FIFO serialization, stable snapshots, failure isolation, idempotent retry, and pullback', async () => {
  const store = createPendingOutboundStore();
  const scopeKey = toScopeKey('conv-1', null);

  // Snapshot stability for useSyncExternalStore
  assert.equal(store.getPendingOutboundItems(scopeKey), store.getPendingOutboundItems(scopeKey));
  assert.equal(store.getPendingClientMsgIds(scopeKey), store.getPendingClientMsgIds(scopeKey));

  const started: string[] = [];
  const d1 = createDeferred<void>();
  const d2 = createDeferred<void>();

  const p1 = store.submitPendingOutbound(
    {
      clientMsgId: 'cmsg_1',
      conversationId: 'conv-1',
      threadId: null,
      rawDraft: 'first draft',
      payload: { conversationId: 'conv-1', threadId: null, clientMsgId: 'cmsg_1', content: 'first draft' },
    },
    async (payload) => {
      started.push(payload.clientMsgId ?? '');
      await d1.promise;
      throw new Error('pre-turn failed');
    },
  );

  const p2 = store.submitPendingOutbound(
    {
      clientMsgId: 'cmsg_2',
      conversationId: 'conv-1',
      threadId: null,
      rawDraft: 'second draft',
      payload: { conversationId: 'conv-1', threadId: null, clientMsgId: 'cmsg_2', content: 'second draft' },
    },
    async (payload) => {
      started.push(payload.clientMsgId ?? '');
      await d2.promise;
    },
  );

  // Immediately enqueued in dispatching state; only item 1 has started (FIFO)
  assert.deepEqual(store.getPendingOutboundItems(scopeKey).map((i) => [i.clientMsgId, i.status]), [
    ['cmsg_1', 'dispatching'],
    ['cmsg_2', 'dispatching'],
  ]);
  assert.equal(store.getPendingClientMsgIds(scopeKey).has('cmsg_1'), true);
  assert.equal(store.getPendingClientMsgIds(scopeKey).has('cmsg_2'), true);
  assert.equal(store.getPendingOutboundItems(scopeKey), store.getPendingOutboundItems(scopeKey));
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(started, ['cmsg_1']);

  // Fail item 1; item 2 must still execute in FIFO order and settle
  d1.resolve();
  assert.equal(await p1, false);
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(started, ['cmsg_1', 'cmsg_2']);
  assert.equal(store.getPendingOutboundItems(scopeKey)[0]?.status, 'failed');
  assert.equal(store.getPendingOutboundItems(scopeKey)[0]?.errorMessage, 'pre-turn failed');

  d2.resolve();
  assert.equal(await p2, true);
  assert.deepEqual(store.getPendingOutboundItems(scopeKey).map((i) => i.clientMsgId), ['cmsg_1']);

  // Retry preserves exact clientMsgId and settles on success
  const retriedIds: string[] = [];
  const retryOk = await store.retryPendingOutbound(scopeKey, 'cmsg_1', async (payload) => {
    retriedIds.push(payload.clientMsgId ?? '');
  });
  assert.equal(retryOk, true);
  assert.deepEqual(retriedIds, ['cmsg_1']);
  assert.equal(store.getPendingOutboundItems(scopeKey).length, 0);
  assert.equal(store.getPendingClientMsgIds(scopeKey).size, 0);

  // Pull-back removes item and returns original rawDraft
  const enqueued = store.enqueuePendingOutbound({
    clientMsgId: 'cmsg_3',
    conversationId: 'conv-1',
    threadId: null,
    rawDraft: 'pull me back',
    payload: { conversationId: 'conv-1', threadId: null, clientMsgId: 'cmsg_3', content: '> quote\n\npull me back' },
  });
  assert.equal(enqueued.status, 'dispatching');
  const removed = store.removePendingOutbound(scopeKey, 'cmsg_3');
  assert.equal(removed?.rawDraft, 'pull me back');
  assert.equal(store.getPendingOutboundItems(scopeKey).length, 0);
});

test('daemonStore.sendMessage preserves newer user draft typed while an earlier send is in flight', async () => {
  const inflight = createDeferred<void>();
  let seq = 0;
  const postedIds: Array<string | undefined> = [];

  const fakeClient = {
    baseUrl: 'http://127.0.0.1:4317',
    async postMessage(input: { conversationId: string; threadId?: string | null; content: string; clientMsgId?: string }) {
      postedIds.push(input.clientMsgId);
      if (input.content === 'first message') await inflight.promise;
      seq += 1;
      const userMessage: ChatMessageRecord = {
        rowId: seq,
        id: `msg-${seq}`,
        streamSeq: seq,
        conversationId: input.conversationId,
        threadId: input.threadId ?? null,
        senderKind: 'user',
        senderId: 'user',
        content: input.content,
        clientMsgId: input.clientMsgId,
        mentions: [],
        createdAt: `2026-12-08T10:00:0${seq}.000Z`,
      };
      return { userMessage, dispatches: [] };
    },
  } as unknown as DaemonApiClient;

  const store = createDaemonStore({ createClient: () => fakeClient });
  const scopeKey = toScopeKey('conv-1', null);

  // Case 1: draft cleared & replaced by newer draft while in flight -> preserve newer draft & reply target
  store.setDraft('conv-1', null, 'first message');
  const sendFirst = store.sendMessage({ conversationId: 'conv-1', threadId: null, clientMsgId: 'cmsg_a', content: 'first message' });
  store.setDraft('conv-1', null, 'newer unsent draft');
  store.setReplyTarget('conv-1', null, { messageId: 'm-ref', senderKind: 'partner', senderId: 'alpha', excerpt: 'quote' });
  inflight.resolve();
  await sendFirst;

  assert.equal(store.getState().draftsByScope[scopeKey], 'newer unsent draft');
  assert.equal(store.getState().replyTargetByScope[scopeKey]?.messageId, 'm-ref');
  assert.deepEqual(postedIds, ['cmsg_a']);

  // Case 2: direct sendMessage where draft still matches sent content -> clears draft & replyTarget
  store.setDraft('conv-1', null, 'matching message');
  await store.sendMessage({ conversationId: 'conv-1', threadId: null, clientMsgId: 'cmsg_b', content: 'matching message' });
  assert.equal(store.getState().draftsByScope[scopeKey], '');
  assert.equal(store.getState().replyTargetByScope[scopeKey], null);
});

test('filterQueuedDmMessages hides pendingClientMsgIds in DM/Group and hides coalesced group wake messages until drained', () => {
  const m1 = makeMessage({ id: 'm-1', clientMsgId: 'cmsg_1', createdAt: '2026-12-08T10:00:00.000Z', content: 'settled' });
  const m2 = makeMessage({ id: 'm-2', clientMsgId: 'cmsg_2', createdAt: '2026-12-08T10:00:01.000Z', content: 'dispatching' });
  const m3 = makeMessage({ id: 'm-3', clientMsgId: 'cmsg_3', createdAt: '2026-12-08T10:00:02.000Z', content: 'wake coalesced 1' });
  const m4 = makeMessage({ id: 'm-4', clientMsgId: 'cmsg_4', createdAt: '2026-12-08T10:00:03.000Z', content: 'wake coalesced 2' });
  const mQueued = makeMessage({ id: 'm-q', createdAt: '2026-12-08T10:00:04.000Z', content: 'dm queued' });

  const all = [m1, m2, m3, m4, mQueued];
  const pendingSet = new Set(['cmsg_2']);

  // DM: hides pendingClientMsgIds AND queuedItems
  const dmVisible = filterQueuedDmMessages(all, [makeQueueItem('m-q')], false, undefined, pendingSet);
  assert.deepEqual(dmVisible.map((m) => m.id), ['m-1', 'm-3', 'm-4']);

  // Group: omits groupWakes -> preserves T46 visibility while still hiding pendingClientMsgIds
  const groupNoWakes = filterQueuedDmMessages(all, [makeQueueItem('m-q')], true, undefined, pendingSet);
  assert.deepEqual(groupNoWakes.map((m) => m.id), ['m-1', 'm-3', 'm-4', 'm-q']);

  // Group: active wakes with pendingMessageIds hide both m-3 and m-4
  const wakes: GroupWakeRecord[] = [
    makeWake({ partnerId: 'alpha', latestUserMessageId: 'm-4', pendingMessageIds: ['m-3', 'm-4'], count: 2 }),
  ];
  const groupWithWakes = filterQueuedDmMessages(all, undefined, true, wakes, pendingSet);
  assert.deepEqual(groupWithWakes.map((m) => m.id), ['m-1', 'm-q']);

  // Group: fallback to latestUserMessageId when pendingMessageIds is omitted
  const legacyWakes: GroupWakeRecord[] = [makeWake({ partnerId: 'beta', latestUserMessageId: 'm-3' })];
  const groupLegacyWake = filterQueuedDmMessages(all, undefined, true, legacyWakes);
  assert.deepEqual(groupLegacyWake.map((m) => m.id), ['m-1', 'm-2', 'm-4', 'm-q']);

  // Group: once wakes drain, messages appear in timeline
  const groupDrained = filterQueuedDmMessages(all, undefined, true, [], new Set());
  assert.deepEqual(groupDrained.map((m) => m.id), ['m-1', 'm-2', 'm-3', 'm-4', 'm-q']);
});

test('PendingOutboundTray SSR renders dispatching and failed states with action controls and empty markup when idle', async () => {
  ensureTsxHooks();
  const [{ createElement }, { renderToStaticMarkup }, { PendingOutboundTray }] = await Promise.all([
    import('react'),
    import('react-dom/server'),
    import('../src/features/composer/PendingOutboundTray.tsx'),
  ]);

  const emptyHtml = renderToStaticMarkup(
    createElement(PendingOutboundTray, { conversationId: 'conv-1', threadId: null, itemsOverride: [] }),
  );
  assert.equal(emptyHtml, '');

  const items: PendingOutboundItem[] = [
    {
      clientMsgId: 'cmsg_disp',
      scopeKey: toScopeKey('conv-1', null),
      conversationId: 'conv-1',
      threadId: null,
      displayText: 'First outgoing message',
      rawDraft: 'First outgoing message',
      payload: { conversationId: 'conv-1', threadId: null, clientMsgId: 'cmsg_disp', content: 'First outgoing message' },
      attachmentCount: 2,
      status: 'dispatching',
      errorMessage: null,
      createdAt: '2026-12-08T10:00:00.000Z',
    },
    {
      clientMsgId: 'cmsg_fail',
      scopeKey: toScopeKey('conv-1', null),
      conversationId: 'conv-1',
      threadId: null,
      displayText: 'Failed outgoing message',
      rawDraft: 'Failed outgoing message',
      payload: { conversationId: 'conv-1', threadId: null, clientMsgId: 'cmsg_fail', content: 'Failed outgoing message' },
      attachmentCount: 0,
      status: 'failed',
      errorMessage: 'Gateway timeout',
      createdAt: '2026-12-08T10:00:01.000Z',
    },
  ];

  const html = renderToStaticMarkup(
    createElement(PendingOutboundTray, { conversationId: 'conv-1', threadId: null, itemsOverride: items }),
  );
  assert.match(html, /data-testid="pending-outbound-tray"/);
  assert.match(html, /待发 · 派发中/);
  assert.match(html, /First outgoing message/);
  assert.match(html, /2 张图片/);
  assert.match(html, /发送失败/);
  assert.match(html, /Failed outgoing message/);
  assert.match(html, /Gateway timeout/);
  assert.match(html, /data-testid="pending-retry-btn"[^>]*>重试<\/button>/);
  assert.match(html, /data-testid="pending-edit-btn"[^>]*>编辑<\/button>/);
  assert.match(html, /data-testid="pending-dismiss-btn"[^>]*>移除<\/button>/);
});

test('pendingOutboundTray.css references only defined tokens.css variables and owned files respect 500L budget', () => {
  const tokensCss = fs.readFileSync(path.join(WEB_UI_ROOT, 'src/styles/tokens.css'), 'utf8');
  const trayCss = fs.readFileSync(path.join(WEB_UI_ROOT, 'src/features/composer/pendingOutboundTray.css'), 'utf8');

  const definedVars = new Set(Array.from(tokensCss.matchAll(/(--[a-zA-Z0-9-]+)\s*:/g), (m) => m[1]));
  const usedVars = Array.from(trayCss.matchAll(/var\(\s*(--[a-zA-Z0-9-]+)/g), (m) => m[1]);
  assert.ok(usedVars.length > 0, 'Expected pendingOutboundTray.css to use design tokens');
  for (const token of usedVars) {
    assert.ok(definedVars.has(token), `Undefined CSS token in pendingOutboundTray.css: ${token}`);
  }

  const ownedFiles = [
    'src/store/pendingOutboundStore.ts',
    'src/store/daemonStore.ts',
    'src/features/composer/useComposerState.ts',
    'src/features/composer/PendingOutboundTray.tsx',
    'src/features/composer/pendingOutboundTray.css',
    'src/features/composer/ComposerBar.tsx',
    'src/features/chat/timelineMerge.ts',
    'src/features/chat/ScopeMessageStream.tsx',
  ];
  for (const rel of ownedFiles) {
    const text = fs.readFileSync(path.join(WEB_UI_ROOT, rel), 'utf8');
    const lines = text.split('\n').length;
    assert.ok(lines <= 500, `${rel} exceeds 500 lines (${lines})`);
    assert.equal(text.includes(['', 'Users', ''].join('/')), false, `${rel} contains absolute home path`);
  }
});
