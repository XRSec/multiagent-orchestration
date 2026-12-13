/**
 * Purpose: Track T105 frontend unit and SSR tests for queued message re-anchor merging, filtering, cancel preservation, and timestamp tooltips.
 * Context: Runs directly under Node >= 22.18 type stripping with registerHooks and zero localhost socket binding.
 * Exports/Usage: Executed via `node --test packages/web-ui/tests/t105-queued-message-reanchor-ui.test.ts`.
 * Prerequisites: node:test, node:assert/strict, node:fs, node:module, node:url, typescript, react, react-dom/server.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { filterQueuedDmMessages } from '../src/features/chat/timelineMerge.ts';
import {
  applyStreamEnvelope,
  createInitialDaemonState,
  mergeConversationMessages,
} from '../src/store/daemonState.ts';
import { toScopeKey, type ActivePartnerTurn, type ChatMessageRecord } from '../src/types/index.ts';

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

test('mergeConversationMessages replaces existing id with re-anchored rowId/createdAt/meta and sorts strictly after preceding partner reply', () => {
  const m1 = makeMessage({ id: 'm-1', rowId: 1, streamSeq: 1, createdAt: '2026-12-11T01:05:00.000Z', content: 'Msg 1' });
  const m2Queued = makeMessage({
    id: 'm-2',
    rowId: 2,
    streamSeq: 2,
    createdAt: '2026-12-11T01:10:00.000Z',
    content: 'Msg 2',
    meta: { queuedPending: true, queuedAt: '2026-12-11T01:10:00.000Z' },
  });
  const reply1 = makeMessage({
    id: 'r-1',
    rowId: 3,
    streamSeq: 3,
    senderKind: 'partner',
    senderId: 'alpha',
    createdAt: '2026-12-11T01:21:00.000Z',
    content: 'Reply 1',
  });
  const m2Reanchored = makeMessage({
    id: 'm-2',
    rowId: 4,
    streamSeq: 4,
    createdAt: '2026-12-11T01:21:01.000Z',
    content: 'Msg 2',
    meta: { queuedAt: '2026-12-11T01:10:00.000Z', deliveredAt: '2026-12-11T01:21:01.000Z' },
  });

  const merged = mergeConversationMessages([m1, m2Queued, reply1], [m2Reanchored]);
  assert.deepEqual(
    merged.map((m) => m.id),
    ['m-1', 'r-1', 'm-2'],
  );
  assert.equal(merged[2]?.rowId, 4);
  assert.equal(merged[2]?.createdAt, '2026-12-11T01:21:01.000Z');
  assert.equal(merged[2]?.meta?.queuedPending, undefined);
  assert.equal(merged[2]?.meta?.queuedAt, '2026-12-11T01:10:00.000Z');
});

test('filterQueuedDmMessages hides meta.queuedPending === true in both 1:1 and group chats until cleared', () => {
  const normal = makeMessage({ id: 'm-1', rowId: 1, createdAt: '2026-12-11T01:05:00.000Z', content: 'normal' });
  const pending = makeMessage({
    id: 'm-2',
    rowId: 2,
    createdAt: '2026-12-11T01:10:00.000Z',
    content: 'pending',
    meta: { queuedPending: true, queuedAt: '2026-12-11T01:10:00.000Z' },
  });
  const delivered = makeMessage({
    id: 'm-2',
    rowId: 4,
    createdAt: '2026-12-11T01:21:00.000Z',
    content: 'pending',
    meta: { queuedAt: '2026-12-11T01:10:00.000Z', deliveredAt: '2026-12-11T01:21:00.000Z' },
  });

  // Hidden before queue/wake hydration completes after reload in both DM and group chat
  assert.deepEqual(filterQueuedDmMessages([normal, pending], undefined, false).map((m) => m.id), ['m-1']);
  assert.deepEqual(filterQueuedDmMessages([normal, pending], undefined, true).map((m) => m.id), ['m-1']);

  // Visible once queuedPending is cleared on session entry
  assert.deepEqual(filterQueuedDmMessages([normal, delivered], undefined, false).map((m) => m.id), ['m-1', 'm-2']);
  assert.deepEqual(filterQueuedDmMessages([normal, delivered], undefined, true).map((m) => m.id), ['m-1', 'm-2']);
});

test('applyStreamEnvelope preserves activeTurnsByScope when messages_rewound only removes cancelled queuedPending messages', () => {
  const scopeKey = toScopeKey('conv-1', null);
  const runningTurn: ActivePartnerTurn = {
    conversationId: 'conv-1',
    threadId: null,
    partnerId: 'alpha',
    daemonSessionId: 'sess-1',
    turnId: 'turn-1',
    status: 'running',
    thinkingBuffer: '',
    textBuffer: 'working...',
    toolCalls: {},
    toolCallOrder: [],
    segments: [],
    startedAt: '2026-12-11T01:05:00.000Z',
    updatedAt: '2026-12-11T01:05:00.000Z',
  };
  const m1 = makeMessage({ id: 'm-1', rowId: 1, createdAt: '2026-12-11T01:05:00.000Z' });
  const mQueued = makeMessage({
    id: 'm-q',
    rowId: 2,
    createdAt: '2026-12-11T01:10:00.000Z',
    meta: { queuedPending: true, queuedAt: '2026-12-11T01:10:00.000Z' },
  });

  const base = {
    ...createInitialDaemonState(),
    messagesByScope: { [scopeKey]: [m1, mQueued] },
    activeTurnsByScope: { [scopeKey]: { alpha: runningTurn } },
  };
  const next = applyStreamEnvelope(base, {
    seq: 10,
    conversationId: 'conv-1',
    threadId: null,
    timestamp: '2026-12-11T01:11:00.000Z',
    payload: {
      type: 'messages_rewound',
      conversationId: 'conv-1',
      threadId: null,
      targetMessageId: 'm-q',
      includeTarget: true,
      removedMessageIds: ['m-q'],
      restoredFiles: [],
    },
  });

  assert.deepEqual(next.messagesByScope[scopeKey]?.map((m) => m.id), ['m-1']);
  assert.equal(next.activeTurnsByScope[scopeKey]?.alpha?.turnId, 'turn-1');
});

test('MessageBubble displays session-entry time and exposes queuedAt tooltip when meta.queuedAt differs from createdAt', async () => {
  ensureTsxHooks();
  const [{ createElement }, { renderToStaticMarkup }, { MessageBubble }] = await Promise.all([
    import('react'),
    import('react-dom/server'),
    import('../src/features/chat/MessageBubble.tsx'),
  ]);

  const queuedAt = '2026-12-11T01:10:00.000Z';
  const deliveredAt = '2026-12-11T01:21:00.000Z';
  const expectedQueued = new Date(queuedAt).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' });
  const expectedDelivered = new Date(deliveredAt).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' });

  const reanchoredMsg = makeMessage({
    id: 'm-reanchored',
    rowId: 5,
    createdAt: deliveredAt,
    content: 'Re-anchored message',
    meta: { queuedAt, deliveredAt },
  });
  const html = renderToStaticMarkup(
    createElement(MessageBubble, {
      message: reanchoredMsg,
      conversationId: 'conv-1',
      threadId: null,
      senderLabel: '你',
    }),
  );

  assert.match(html, new RegExp(`title="进入会话 ${expectedDelivered} · 排队提交于 ${expectedQueued}"`));
  assert.match(html, new RegExp(`>${expectedDelivered}</span>`));

  const immediateMsg = makeMessage({
    id: 'm-immediate',
    rowId: 6,
    createdAt: deliveredAt,
    content: 'Immediate message',
  });
  const immediateHtml = renderToStaticMarkup(
    createElement(MessageBubble, {
      message: immediateMsg,
      conversationId: 'conv-1',
      threadId: null,
      senderLabel: '你',
    }),
  );
  assert.doesNotMatch(immediateHtml, /排队提交于/);
});
