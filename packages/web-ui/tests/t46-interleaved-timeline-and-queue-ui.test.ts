/**
 * Purpose: Unit, timeline-merge, mention-safety, and TSX SSR verification tests for Track T46 frontend contracts.
 * Context: Runs directly under Node >= 22.18 type stripping with registerHooks and zero localhost socket binding.
 * Exports/Usage: Executed via `node --test packages/web-ui/tests/t46-interleaved-timeline-and-queue-ui.test.ts`.
 * Prerequisites: node:test, node:assert/strict, node:fs, node:module, node:path, node:url, typescript, react, react-dom/server.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { buildMergedTimeline, filterQueuedDmMessages } from '../src/features/chat/timelineMerge.ts';
import { buildChatVirtualRows } from '../src/features/chat/chatVirtualRows.ts';
import { extractMentionsFromText } from '../src/features/composer/composerModel.ts';
import { daemonStore } from '../src/store/daemonStore.ts';
import { applyGroupWakeUpdated, clearConversationGroupWakes } from '../src/store/groupWakeState.ts';
import { appendEventToSegments } from '../src/store/turnSegments.ts';
import {
  toScopeKey,
  type ActivePartnerTurn,
  type ChatMessageRecord,
  type ConversationQueueItem,
  type ConversationRecord,
  type GroupWakeRecord,
  type NormalizedToolCall,
  type RegisteredPartnerRecord,
  type TurnTrajectorySegment,
} from '../src/types/index.ts';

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

function makeToolCall(id: string, toolName = 'read_file', status: NormalizedToolCall['status'] = 'completed'): NormalizedToolCall {
  return { toolCallId: id, canonicalName: toolName, kind: 'native', toolName, arguments: { path: `src/${id}.ts` }, status };
}

function makeMessage(overrides: Partial<ChatMessageRecord> & { id: string; createdAt: string }): ChatMessageRecord {
  return {
    rowId: 1, streamSeq: 1, conversationId: 'conv-1', threadId: null,
    senderKind: 'user', senderId: 'user', content: 'hello', mentions: [], ...overrides,
  };
}

function makeQueueItem(messageId: string, text = 'queued prompt'): ConversationQueueItem {
  return {
    messageId, conversationId: 'conv-1', threadId: null, recipientId: 'alpha', senderId: 'user',
    text, deliveryMode: 'queue', position: 0, createdAt: '2026-12-08T10:00:00.000Z', updatedAt: '2026-12-08T10:00:00.000Z',
  };
}

function makePartner(partnerId: string, name: string): RegisteredPartnerRecord {
  return {
    partnerId, name, description: `${name} desc`, defaultHarness: 'agy', modelTier: 'flash',
    allowedTools: [], skills: [], mcpServers: [], runtimeEpochSha256: 'sha', updatedAt: '2026-12-08T00:00:00.000Z',
  };
}

function makeConversation(
  id: string, kind: 'dm' | 'group', memberIds: string[], dedicatedPartnerId?: string | null,
): ConversationRecord {
  return {
    id, kind, title: `Conv ${id}`, replyMode: kind === 'group' ? 'mentioned' : 'all', cwd: '/repo',
    keepAlive: true, dedicatedPartnerId: dedicatedPartnerId ?? null,
    members: memberIds.map((partnerId, idx) => ({
      conversationId: id, partnerId, harness: 'agy', role: idx === 0 ? 'lead' : 'specialist', position: idx, lastSeenSeq: 0,
    })),
    createdAt: '2026-12-08T00:00:00.000Z', updatedAt: '2026-12-08T00:00:00.000Z',
  };
}

function makeWake(overrides: Partial<GroupWakeRecord> & { partnerId: string }): GroupWakeRecord {
  return {
    conversationId: 'conv-group', threadId: null, latestUserMessageId: 'u-1', count: 1,
    latestContentPreview: '请同步最新架构结论', updatedAt: '2026-12-08T10:01:00.000Z', ...overrides,
  };
}

type StreamListener = (event: MessageEvent<string>) => void;

class MockSseSource {
  readonly url: string;
  readyState = 1;
  onopen: ((event: unknown) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  private readonly listeners = new Map<string, StreamListener[]>();

  constructor(url: string) {
    this.url = url;
  }

  addEventListener(type: string, listener: StreamListener): void {
    const list = this.listeners.get(type) ?? [];
    list.push(listener);
    this.listeners.set(type, list);
  }

  emit(type: string, payload: unknown): void {
    const event = { data: JSON.stringify(payload) } as MessageEvent<string>;
    for (const fn of this.listeners.get(type) ?? []) fn(event);
  }

  close(): void {
    this.readyState = 2;
  }
}

function createStoreMockFetch(
  convs: ConversationRecord[],
  partners: RegisteredPartnerRecord[],
): typeof globalThis.fetch {
  const jsonOk = (data: unknown) =>
    new Response(JSON.stringify({ ok: true, data }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });

  return async (input) => {
    const pathname = new URL(String(input)).pathname;
    if (pathname === '/api/health') return jsonOk({ ok: true, keepDaemonAlive: true, activeSessions: 0, latestSeq: 1, partnerCount: partners.length });
    if (pathname === '/api/partners') return jsonOk(partners);
    if (pathname === '/api/conversations') return jsonOk(convs);
    if (pathname === '/api/permissions/pending' || pathname === '/api/routines' || pathname === '/api/smart-routes') return jsonOk([]);
    if (pathname === '/api/imports/scan') return jsonOk({ candidates: [] });
    if (pathname === '/api/models') return jsonOk({ models: [] });
    if (pathname === '/api/engines/status') return jsonOk({ engines: [] });
    if (pathname === '/api/settings') return jsonOk({});
    if (pathname.endsWith('/messages')) return jsonOk({ messages: [], hasMore: false });
    if (pathname.endsWith('/queue')) return jsonOk({ items: [] });
    if (pathname.endsWith('/group-wake')) return jsonOk({ wakes: [] });
    if (pathname.endsWith('/managed-harnesses')) return jsonOk({ runs: [] });
    if (pathname.endsWith('/workflow')) return jsonOk({ workflow: null });
    if (pathname.endsWith('/threads') || pathname.endsWith('/handoffs')) return jsonOk([]);
    const convMatch = /^\/api\/conversations\/([^/]+)$/.exec(pathname);
    if (convMatch) {
      const found = convs.find((c) => c.id === decodeURIComponent(convMatch[1]));
      if (found) return jsonOk({ ...found, pendingPermissions: [], activeTurns: [] });
    }
    return jsonOk({});
  };
}

test('appendEventToSegments builds interleaved immutable segments with accurate timestamps', () => {
  const initial: TurnTrajectorySegment[] = [];
  const s1 = appendEventToSegments(initial, { type: 'thinking_delta', delta: 'Plan ', timestamp: '2026-12-08T10:00:01.000Z' });
  const s2 = appendEventToSegments(s1, { type: 'thinking_delta', delta: 'steps', timestamp: '2026-12-08T10:00:02.000Z' });
  const s3 = appendEventToSegments(s2, { type: 'text_delta', delta: 'Checking files...', timestamp: '2026-12-08T10:00:03.000Z' });
  const s4 = appendEventToSegments(s3, { type: 'tool_call', callId: 'c1', timestamp: '2026-12-08T10:00:04.000Z' });
  const s5 = appendEventToSegments(s4, { type: 'tool_call_update', toolCall: { callId: 'c1' }, timestamp: '2026-12-08T10:00:05.000Z' });
  const s6 = appendEventToSegments(s5, { type: 'tool_call', callId: 'c2', timestamp: '2026-12-08T10:00:06.000Z' });
  const s7 = appendEventToSegments(s6, { type: 'text_delta', delta: 'Found one issue, ', timestamp: '2026-12-08T10:00:07.000Z' });
  const s8 = appendEventToSegments(s7, { type: 'text_delta', delta: 'patching now.', timestamp: '2026-12-08T10:00:08.000Z' });
  const s9 = appendEventToSegments(s8, { type: 'tool_call', callId: 'c3', timestamp: '2026-12-08T10:00:09.000Z' });
  const s10 = appendEventToSegments(s9, { type: 'text_delta', delta: 'All fixed.', timestamp: '2026-12-08T10:00:10.000Z' });

  assert.equal(initial.length, 0);
  assert.equal(s1.length, 1);
  assert.deepEqual(s1[0], { kind: 'thinking', text: 'Plan ', startedAt: '2026-12-08T10:00:01.000Z', updatedAt: '2026-12-08T10:00:01.000Z' });
  assert.equal(s4.length, 3);
  assert.deepEqual(s4[2], { kind: 'tools', callIds: ['c1'], startedAt: '2026-12-08T10:00:04.000Z', updatedAt: '2026-12-08T10:00:04.000Z' });

  assert.deepEqual(s10, [
    { kind: 'thinking', text: 'Plan steps', startedAt: '2026-12-08T10:00:01.000Z', updatedAt: '2026-12-08T10:00:02.000Z' },
    { kind: 'text', text: 'Checking files...', startedAt: '2026-12-08T10:00:03.000Z', updatedAt: '2026-12-08T10:00:03.000Z' },
    { kind: 'tools', callIds: ['c1', 'c2'], startedAt: '2026-12-08T10:00:04.000Z', updatedAt: '2026-12-08T10:00:06.000Z' },
    { kind: 'text', text: 'Found one issue, patching now.', startedAt: '2026-12-08T10:00:07.000Z', updatedAt: '2026-12-08T10:00:08.000Z' },
    { kind: 'tools', callIds: ['c3'], startedAt: '2026-12-08T10:00:09.000Z', updatedAt: '2026-12-08T10:00:09.000Z' },
    { kind: 'text', text: 'All fixed.', startedAt: '2026-12-08T10:00:10.000Z', updatedAt: '2026-12-08T10:00:10.000Z' },
  ]);
});

test('groupWakeState reducers update, clear, and delete conversation wakes immutably', () => {
  const wAlpha = makeWake({ conversationId: 'conv-g1', partnerId: 'alpha', updatedAt: '2026-12-08T10:02:00.000Z', count: 2 });
  const wBeta = makeWake({ conversationId: 'conv-g1', partnerId: 'beta', updatedAt: '2026-12-08T10:01:00.000Z', count: 1 });
  const wOther = makeWake({ conversationId: 'conv-g2', partnerId: 'gamma', updatedAt: '2026-12-08T10:03:00.000Z' });

  const s0 = {};
  const s1 = applyGroupWakeUpdated(s0, { type: 'group_wake_updated', conversationId: 'conv-g1', threadId: null, wakes: [wAlpha, wBeta] });
  const s2 = applyGroupWakeUpdated(s1, { type: 'group_wake_updated', conversationId: 'conv-g1', threadId: 'th-1', wakes: [wBeta] });
  const s3 = applyGroupWakeUpdated(s2, { type: 'group_wake_updated', conversationId: 'conv-g2', threadId: null, wakes: [wOther] });

  assert.deepEqual(s0, {});
  assert.deepEqual(s3[toScopeKey('conv-g1', null)]?.map((w) => w.partnerId), ['beta', 'alpha']);
  assert.equal(s3[toScopeKey('conv-g1', 'th-1')]?.length, 1);

  const sClearedRoot = applyGroupWakeUpdated(s3, { type: 'group_wake_updated', conversationId: 'conv-g1', threadId: null, wakes: [] });
  assert.deepEqual(sClearedRoot[toScopeKey('conv-g1', null)], []);
  assert.equal(sClearedRoot[toScopeKey('conv-g1', 'th-1')]?.length, 1);

  const sDeletedConv = clearConversationGroupWakes(sClearedRoot, 'conv-g1');
  assert.equal(toScopeKey('conv-g1', null) in sDeletedConv, false);
  assert.equal(toScopeKey('conv-g1', 'th-1') in sDeletedConv, false);
  assert.equal(sDeletedConv[toScopeKey('conv-g2', null)]?.length, 1);
  assert.equal(clearConversationGroupWakes(sDeletedConv, 'missing-conv'), sDeletedConv);
});

test('buildMergedTimeline places pre-steer slice before steer user message and post-steer slice after', () => {
  const t1 = '2026-12-08T10:00:00.000Z';
  const t2 = '2026-12-08T10:00:10.000Z';
  const preTools: TurnTrajectorySegment = { kind: 'tools', callIds: ['c1'], startedAt: '2026-12-08T10:00:01.000Z', updatedAt: '2026-12-08T10:00:02.000Z' };
  const preText: TurnTrajectorySegment = { kind: 'text', text: 'Pre-steer progress', startedAt: '2026-12-08T10:00:03.000Z', updatedAt: '2026-12-08T10:00:05.000Z' };
  const postTools: TurnTrajectorySegment = { kind: 'tools', callIds: ['c2'], startedAt: '2026-12-08T10:00:11.000Z', updatedAt: '2026-12-08T10:00:12.000Z' };
  const postText: TurnTrajectorySegment = { kind: 'text', text: 'Post-steer conclusion', startedAt: '2026-12-08T10:00:13.000Z', updatedAt: '2026-12-08T10:00:14.000Z' };

  const activeTurn: ActivePartnerTurn = {
    daemonSessionId: 'sess-1',
    turnId: 'turn-1',
    partnerId: 'alpha',
    conversationId: 'conv-1',
    threadId: null,
    status: 'running',
    textBuffer: 'Pre-steer progressPost-steer conclusion',
    thinkingBuffer: '',
    toolCalls: { c1: makeToolCall('c1'), c2: makeToolCall('c2') },
    toolCallOrder: ['c1', 'c2'],
    segments: [preTools, preText, postTools, postText],
    startedAt: t1,
    updatedAt: '2026-12-08T10:00:14.000Z',
  };

  const initialUserMsg = makeMessage({ id: 'm-init', rowId: 1, createdAt: '2026-12-08T09:59:55.000Z', content: 'Initial request' });
  const steerUserMsg = makeMessage({
    id: 'm-steer',
    rowId: 2,
    createdAt: t2,
    content: 'Please focus on edge cases',
    meta: { deliveryMode: 'steer' },
  });

  const timeline = buildMergedTimeline([initialUserMsg, steerUserMsg], [activeTurn]);
  assert.equal(timeline.length, 4);
  assert.equal(timeline[0].kind, 'message');
  assert.equal(timeline[0].isMidTurnSteer, false);

  assert.equal(timeline[1].kind, 'active_turn_slice');
  if (timeline[1].kind === 'active_turn_slice') {
    assert.deepEqual(timeline[1].segments, [preTools, preText]);
    assert.equal(timeline[1].isFirstSlice, true);
    assert.equal(timeline[1].isLastSlice, false);
    assert.equal(timeline[1].hasLaterToolsInTurn, true);
  }

  assert.equal(timeline[2].kind, 'message');
  if (timeline[2].kind === 'message') {
    assert.equal(timeline[2].message.id, 'm-steer');
    assert.equal(timeline[2].isMidTurnSteer, true);
  }

  assert.equal(timeline[3].kind, 'active_turn_slice');
  if (timeline[3].kind === 'active_turn_slice') {
    assert.deepEqual(timeline[3].segments, [postTools, postText]);
    assert.equal(timeline[3].isFirstSlice, false);
    assert.equal(timeline[3].isLastSlice, true);
    assert.equal(timeline[3].hasLaterToolsInTurn, false);
  }
});

test('filterQueuedDmMessages deduplicates queued DM messages and hides meta.queuedPending in both DM and group chats', () => {
  const mNormal = makeMessage({ id: 'm-1', createdAt: '2026-12-08T10:00:00.000Z', content: 'Normal' });
  const mQueuedById = makeMessage({ id: 'm-q1', createdAt: '2026-12-08T10:00:01.000Z', content: 'Queued by id' });
  const mQueuedByMeta = makeMessage({
    id: 'm-q2',
    createdAt: '2026-12-08T10:00:02.000Z',
    content: 'Queued by meta',
    meta: { queuedPending: true },
  });

  const all = [mNormal, mQueuedById, mQueuedByMeta];
  const dmFiltered = filterQueuedDmMessages(all, [makeQueueItem('m-q1')], false);
  assert.deepEqual(dmFiltered.map((m) => m.id), ['m-1']);

  const dmAfterPromote = filterQueuedDmMessages([mNormal, mQueuedById], [], false);
  assert.deepEqual(dmAfterPromote.map((m) => m.id), ['m-1', 'm-q1']);

  const groupFiltered = filterQueuedDmMessages(all, [makeQueueItem('m-q1')], true);
  assert.deepEqual(groupFiltered.map((m) => m.id), ['m-1', 'm-q1']);
});

test('InterleavedTurnSegments and MessageBubble SSR preserve segment ordering, steer badge, and legacy fallback', async () => {
  ensureTsxHooks();
  const [{ createElement }, { renderToStaticMarkup }, { InterleavedTurnSegments }, { MessageBubble }] = await Promise.all([
    import('react'),
    import('react-dom/server'),
    import('../src/features/chat/InterleavedTurnSegments.tsx'),
    import('../src/features/chat/MessageBubble.tsx'),
  ]);

  const segments: TurnTrajectorySegment[] = [
    { kind: 'tools', callIds: ['c1'], startedAt: '2026-12-08T10:00:01.000Z', updatedAt: '2026-12-08T10:00:02.000Z' },
    { kind: 'text', text: 'Progress narration step', startedAt: '2026-12-08T10:00:03.000Z', updatedAt: '2026-12-08T10:00:04.000Z' },
    { kind: 'tools', callIds: ['c2'], startedAt: '2026-12-08T10:00:05.000Z', updatedAt: '2026-12-08T10:00:06.000Z' },
    { kind: 'text', text: 'Final primary reply', startedAt: '2026-12-08T10:00:07.000Z', updatedAt: '2026-12-08T10:00:08.000Z' },
  ];
  const toolCallsById = { c1: makeToolCall('c1', 'read_file'), c2: makeToolCall('c2', 'run_command') };

  const segHtml = renderToStaticMarkup(
    createElement(InterleavedTurnSegments, { segments, toolCallsById, partnerName: 'Alpha', conversationId: 'conv-1', threadId: null }),
  );
  const idxFold1 = segHtml.indexOf('data-testid="segment-execution-chain-0"');
  const idxProgress = segHtml.indexOf('data-segment-role="progress"');
  const idxFold2 = segHtml.indexOf('data-testid="segment-execution-chain-2"');
  const idxFinal = segHtml.indexOf('data-segment-role="final"');
  assert.ok(idxFold1 >= 0 && idxProgress > idxFold1 && idxFold2 > idxProgress && idxFinal > idxFold2);
  assert.ok(segHtml.includes('mbot-msg-bubble--progress'));
  assert.ok(segHtml.includes('Progress narration step'));
  assert.ok(segHtml.includes('Final primary reply'));

  const splitSliceHtml = renderToStaticMarkup(
    createElement(InterleavedTurnSegments, {
      segments: [{ kind: 'text', text: 'Pre-steer narration', startedAt: '2026-12-08T10:00:03.000Z', updatedAt: '2026-12-08T10:00:04.000Z' }],
      toolCallsById,
      hasLaterToolsAfterSlice: true,
    }),
  );
  assert.ok(splitSliceHtml.includes('data-segment-role="progress"'));
  assert.equal(splitSliceHtml.includes('data-segment-role="final"'), false);

  const steerHtml = renderToStaticMarkup(
    createElement(MessageBubble, {
      message: makeMessage({ id: 'm-steer', createdAt: '2026-12-08T10:00:10.000Z', content: 'Switch focus' }),
      conversationId: 'conv-1',
      threadId: null,
      senderLabel: '你',
      isMidTurnSteer: true,
    }),
  );
  assert.match(steerHtml, /data-testid="steer-badge"/);
  assert.match(steerHtml, /中途引导/);

  const legacyHtml = renderToStaticMarkup(
    createElement(MessageBubble, {
      message: makeMessage({
        id: 'm-legacy',
        senderKind: 'partner',
        senderId: 'alpha',
        createdAt: '2026-12-08T10:00:20.000Z',
        content: 'Legacy final reply',
        meta: { trajectory: { thinking: 'Legacy thought', toolCalls: [makeToolCall('c-old')] } },
      }),
      conversationId: 'conv-1',
      threadId: null,
      senderLabel: 'Alpha',
    }),
  );
  assert.match(legacyHtml, /Legacy final reply/);
  assert.equal(legacyHtml.includes('data-testid="interleaved-turn-segments"'), false);
});

async function mountMockDaemonStore(
  convs: ConversationRecord[],
  partners: RegisteredPartnerRecord[],
  cleanup: (fn: () => void) => void,
): Promise<MockSseSource> {
  const origFetch = globalThis.fetch;
  const origEventSource = (globalThis as { EventSource?: unknown }).EventSource;
  let capturedSse: MockSseSource | null = null;
  cleanup(() => {
    daemonStore.disconnectSse();
    globalThis.fetch = origFetch;
    if (origEventSource === undefined) delete (globalThis as { EventSource?: unknown }).EventSource;
    else (globalThis as { EventSource?: unknown }).EventSource = origEventSource;
  });
  globalThis.fetch = createStoreMockFetch(convs, partners);
  (globalThis as { EventSource?: unknown }).EventSource = class extends MockSseSource {
    constructor(url: string) {
      super(url);
      capturedSse = this;
    }
  };
  await daemonStore.setDaemonBaseUrl('http://127.0.0.1:4310');
  assert.ok(capturedSse, 'Expected daemonStore bootstrap to instantiate mock EventSource');
  return capturedSse;
}

function emitQueueAndWakeSeeds(sse: MockSseSource, cids: readonly string[]): void {
  for (const cid of cids) {
    sse.emit('queue_updated', {
      seq: 10, conversationId: cid, threadId: null, timestamp: '2026-12-08T10:01:00.000Z',
      payload: { type: 'queue_updated', conversationId: cid, threadId: null, items: [{ ...makeQueueItem(`q-${cid}`, `Queued in ${cid}`), conversationId: cid }] },
    });
  }
  sse.emit('group_wake_updated', {
    seq: 11, conversationId: 'conv-group', threadId: null, timestamp: '2026-12-08T10:01:01.000Z',
    payload: {
      type: 'group_wake_updated',
      conversationId: 'conv-group',
      threadId: null,
      wakes: [
        makeWake({ conversationId: 'conv-group', partnerId: 'alpha', count: 1 }),
        makeWake({ conversationId: 'conv-group', partnerId: 'beta', count: 2 }),
      ],
    },
  });
  sse.emit('group_wake_updated', {
    seq: 12, conversationId: 'conv-dm', threadId: null, timestamp: '2026-12-08T10:01:02.000Z',
    payload: { type: 'group_wake_updated', conversationId: 'conv-dm', threadId: null, wakes: [makeWake({ conversationId: 'conv-dm', partnerId: 'alpha', count: 1 })] },
  });
}

test('ComposerQueuePanel and GroupWakeBar enforce DM vs multi-member group UI rules via daemonStore SSR', async (t) => {
  ensureTsxHooks();
  const convGroup = makeConversation('conv-group', 'group', ['alpha', 'beta']);
  const convDm = makeConversation('conv-dm', 'dm', ['alpha']);
  const convDedicated = makeConversation('conv-dedicated', 'group', ['alpha'], 'alpha');
  const sse = await mountMockDaemonStore([convGroup, convDm, convDedicated], [makePartner('alpha', 'Alpha'), makePartner('beta', 'Beta')], (fn) => t.after(fn));
  emitQueueAndWakeSeeds(sse, ['conv-group', 'conv-dm', 'conv-dedicated']);

  const [{ createElement }, { renderToStaticMarkup }, { ComposerQueuePanel, shouldShowComposerQueuePanel }, { GroupWakeBar }] = await Promise.all([
    import('react'),
    import('react-dom/server'),
    import('../src/features/composer/ComposerQueuePanel.tsx'),
    import('../src/features/composer/GroupWakeBar.tsx'),
  ]);

  assert.equal(shouldShowComposerQueuePanel(convGroup, 1), true);
  assert.equal(shouldShowComposerQueuePanel(convGroup, 0), false);
  assert.equal(shouldShowComposerQueuePanel(convDm, 1), true);
  assert.equal(shouldShowComposerQueuePanel(convDedicated, 1), true);
  assert.equal(shouldShowComposerQueuePanel(convDm, 0), false);

  const groupQueueHtml = renderToStaticMarkup(createElement(ComposerQueuePanel, { conversationId: 'conv-group', threadId: null }));
  const dmQueueHtml = renderToStaticMarkup(createElement(ComposerQueuePanel, { conversationId: 'conv-dm', threadId: null }));
  const dedicatedQueueHtml = renderToStaticMarkup(createElement(ComposerQueuePanel, { conversationId: 'conv-dedicated', threadId: null }));
  assert.match(groupQueueHtml, /data-testid="composer-queue-panel"/);
  assert.match(groupQueueHtml, /Queued in conv-group/);
  assert.match(dmQueueHtml, /data-testid="composer-queue-panel"/);
  assert.match(dmQueueHtml, /Queued in conv-dm/);
  assert.match(dedicatedQueueHtml, /data-testid="composer-queue-panel"/);

  const wakeGroupHtml = renderToStaticMarkup(createElement(GroupWakeBar, { conversationId: 'conv-group', threadId: null }));
  assert.match(wakeGroupHtml, /data-testid="group-wake-bar"/);
  assert.match(wakeGroupHtml, /Beta/);
  assert.doesNotMatch(wakeGroupHtml, /data-partner-id="alpha"/);
  assert.match(wakeGroupHtml, /有新消息待同步/);
  assert.match(wakeGroupHtml, /\(2条\)/);
  assert.match(wakeGroupHtml, /立即引导/);
  assert.match(wakeGroupHtml, /取消/);
  assert.equal(renderToStaticMarkup(createElement(GroupWakeBar, { conversationId: 'conv-dm', threadId: null })), '');

  sse.emit('group_wake_updated', {
    seq: 13, conversationId: 'conv-group', threadId: null, timestamp: '2026-12-08T10:02:00.000Z',
    payload: { type: 'group_wake_updated', conversationId: 'conv-group', threadId: null, wakes: [] },
  });
  assert.equal(renderToStaticMarkup(createElement(GroupWakeBar, { conversationId: 'conv-group', threadId: null })), '');
});

test('extractMentionsFromText ignores mentions inside fenced code blocks and inline backticks', () => {
  const members = ['alpha', 'beta', 'gamma'];
  const prompt = [
    '请 @alpha 先看一下这段配置：',
    '不要触发 `@beta` 或者 ``@gamma`` 或 `@all`。',
    '```ts',
    '// @beta should be ignored',
    'const mention = "@gamma @all";',
    '```',
    '~~~md',
    '@beta inside tilde fence',
    '~~~',
    '最后由 @gamma 汇总（重复 @alpha 去重）。',
  ].join('\n');

  assert.deepEqual(extractMentionsFromText(prompt, members), ['alpha', 'gamma']);
  assert.deepEqual(extractMentionsFromText('`@alpha`\n```\n@all\n```\n请 @all 确认', members), ['alpha', 'beta', 'gamma']);
});

test('buildMergedTimeline suppresses duplicate live progress text already persisted in partner messages and never tags sourceSynced user messages as mid-turn steer', () => {
  const turnStart = '2026-12-15T01:38:51.986Z';
  const dupText = '收到，按方案 A（迁 Cloudflare D1）执行。';
  const freshText = '正在执行 D1 建表与数据迁移…';
  const activeTurn: ActivePartnerTurn = {
    daemonSessionId: 'sess-dup',
    turnId: 'turn-dup',
    partnerId: 'lead-orchestrator',
    conversationId: 'conv-src',
    threadId: null,
    status: 'running',
    textBuffer: `${dupText}${freshText}`,
    thinkingBuffer: '',
    toolCalls: { c1: makeToolCall('c1'), c2: makeToolCall('c2') },
    toolCallOrder: ['c1', 'c2'],
    segments: [
      { kind: 'tools', callIds: ['c1'], startedAt: '2026-12-15T01:39:00.000Z', updatedAt: '2026-12-15T01:39:20.000Z' },
      { kind: 'text', text: dupText, startedAt: '2026-12-15T01:39:38.500Z', updatedAt: '2026-12-15T01:39:39.000Z' },
      { kind: 'tools', callIds: ['c2'], startedAt: '2026-12-15T01:40:00.000Z', updatedAt: '2026-12-15T01:40:20.000Z' },
      { kind: 'text', text: freshText, startedAt: '2026-12-15T01:41:00.000Z', updatedAt: '2026-12-15T01:41:05.000Z' },
    ],
    startedAt: turnStart,
    updatedAt: '2026-12-15T01:41:05.000Z',
  };
  const userMsg = makeMessage({ id: 'u1', rowId: 1, createdAt: '2026-12-15T01:38:46.000Z', content: '方案 A' });
  const syncedDupUser = makeMessage({ id: 'u2', rowId: 2, createdAt: '2026-12-15T01:39:38.000Z', content: '方案 A', meta: { sourceSynced: true } });
  const persistedPartner = makeMessage({ id: 'p1', rowId: 3, senderKind: 'partner', senderId: 'lead-orchestrator', createdAt: '2026-12-15T01:39:38.000Z', content: dupText });

  const timeline = buildMergedTimeline([userMsg, syncedDupUser, persistedPartner], [activeTurn]);
  const syncedEntry = timeline.find((e) => e.kind === 'message' && e.message.id === 'u2');
  assert.ok(syncedEntry && syncedEntry.kind === 'message');
  assert.equal(syncedEntry.isMidTurnSteer, false, 'sourceSynced user message must not be marked mid-turn steer');

  const liveTexts = timeline
    .filter((e): e is Extract<typeof e, { kind: 'active_turn_slice' }> => e.kind === 'active_turn_slice')
    .flatMap((s) => s.segments)
    .filter((seg): seg is Extract<typeof seg, { kind: 'text' }> => seg.kind === 'text')
    .map((seg) => seg.text);
  assert.deepEqual(liveTexts, [freshText], 'duplicate progress text already persisted in partner message must be suppressed');
});

test('buildMergedTimeline and buildChatVirtualRows keep active running turn unbroken across mid-turn epoch_rollover notices while preserving steer splits', () => {
  const turnStart = '2026-12-20T10:00:00.000Z';
  const seg1: TurnTrajectorySegment = { kind: 'tools', callIds: ['c1'], startedAt: '2026-12-20T10:00:01.000Z', updatedAt: '2026-12-20T10:00:02.000Z' };
  const seg2: TurnTrajectorySegment = { kind: 'text', text: 'First step narration', startedAt: '2026-12-20T10:00:03.000Z', updatedAt: '2026-12-20T10:00:04.000Z' };
  const seg3: TurnTrajectorySegment = { kind: 'tools', callIds: ['c2'], startedAt: '2026-12-20T10:00:07.000Z', updatedAt: '2026-12-20T10:00:08.000Z' };
  const seg4: TurnTrajectorySegment = { kind: 'text', text: 'Second step narration', startedAt: '2026-12-20T10:00:09.000Z', updatedAt: '2026-12-20T10:00:10.000Z' };

  const activeTurn: ActivePartnerTurn = {
    daemonSessionId: 'sess-epoch-1',
    turnId: 'turn-epoch-1',
    partnerId: 'alpha',
    conversationId: 'conv-group',
    threadId: null,
    status: 'running',
    textBuffer: 'First step narrationSecond step narration',
    thinkingBuffer: '',
    toolCalls: { c1: makeToolCall('c1'), c2: makeToolCall('c2') },
    toolCallOrder: ['c1', 'c2'],
    segments: [seg1, seg2, seg3, seg4],
    startedAt: turnStart,
    updatedAt: '2026-12-20T10:00:10.000Z',
  };

  const userMsg = makeMessage({ id: 'u-start', rowId: 1, createdAt: '2026-12-20T09:59:55.000Z', content: 'Run analysis' });
  const peerRollover = makeMessage({
    id: 'sys-rollover-peer',
    rowId: 2,
    senderKind: 'system',
    senderId: 'mbot-blackboard',
    createdAt: '2026-12-20T10:00:05.000Z',
    content: 'Epoch rollover',
    meta: { kind: 'epoch_rollover', partnerId: 'beta', epochNo: 2, reason: 'idle_expired' },
  });

  const timeline = buildMergedTimeline([userMsg, peerRollover], [activeTurn]);
  const slices = timeline.filter((e): e is Extract<typeof e, { kind: 'active_turn_slice' }> => e.kind === 'active_turn_slice');
  assert.equal(slices.length, 1, 'epoch_rollover notice must not split active turn into continuation slices');
  assert.equal(slices[0].isFirstSlice, true);
  assert.equal(slices[0].isLastSlice, true);
  assert.deepEqual(slices[0].segments, [seg1, seg2, seg3, seg4]);

  const rows = buildChatVirtualRows({
    conversationId: 'conv-group',
    normalizedThreadId: null,
    hasContent: true,
    timelineEntries: timeline,
    threadByRootId: new Map(),
    threadReplyCounts: {},
    unreadDividerMsgId: null,
    hasHandoffs: false,
    fallbackPermissions: [],
    hasExtraFooter: false,
    expandedLiveTurnIds: new Set(),
  });
  const segRows = rows.filter((r): r is Extract<typeof r, { kind: 'active_turn_segment' }> => r.kind === 'active_turn_segment');
  assert.ok(segRows.length >= 2);
  assert.equal(segRows.every((r) => !r.isContinuationSlice), true, 'virtual rows must stay unbroken with zero continuation slices');

  // Adding a mid-turn steer user message still splits at the steer timestamp while ignoring epoch_rollover
  const postSteerTools: TurnTrajectorySegment = { kind: 'tools', callIds: ['c3'], startedAt: '2026-12-20T10:00:15.000Z', updatedAt: '2026-12-20T10:00:16.000Z' };
  const steerMsg = makeMessage({
    id: 'u-steer',
    rowId: 3,
    createdAt: '2026-12-20T10:00:12.000Z',
    content: 'Focus on risk checks',
    meta: { deliveryMode: 'steer' },
  });
  const steeredTurn: ActivePartnerTurn = {
    ...activeTurn,
    toolCalls: { ...activeTurn.toolCalls, c3: makeToolCall('c3') },
    toolCallOrder: ['c1', 'c2', 'c3'],
    segments: [seg1, seg2, seg3, seg4, postSteerTools],
  };
  const steeredTimeline = buildMergedTimeline([userMsg, peerRollover, steerMsg], [steeredTurn]);
  const steeredSlices = steeredTimeline.filter((e): e is Extract<typeof e, { kind: 'active_turn_slice' }> => e.kind === 'active_turn_slice');
  assert.equal(steeredSlices.length, 2, 'mid-turn steer must still split into pre-steer and post-steer slices');
  assert.deepEqual(steeredSlices[0].segments, [seg1, seg2, seg3, seg4]);
  assert.deepEqual(steeredSlices[1].segments, [postSteerTools]);
});

test('buildMergedTimeline keeps a running worker dispatched mid-turn below the lead partner completed dispatch reply', () => {
  const userMsg = makeMessage({
    id: 'u-resume',
    rowId: 1,
    createdAt: '2026-12-21T15:31:53.397Z',
    content: '@lead-orchestrator Resume training',
  });
  const leadReply = makeMessage({
    id: 'p-lead',
    rowId: 2,
    senderKind: 'partner',
    senderId: 'lead-orchestrator',
    createdAt: '2026-12-21T15:32:49.954Z',
    content: 'Wave 1 dispatched to eth-pyramid-trader.',
  });
  const workerTurn: ActivePartnerTurn = {
    daemonSessionId: 'sess-eth',
    turnId: 'dispatch:djob_1',
    partnerId: 'eth-pyramid-trader',
    conversationId: 'conv-quant',
    threadId: null,
    status: 'running',
    textBuffer: '',
    thinkingBuffer: '',
    toolCalls: { c1: makeToolCall('c1'), c2: makeToolCall('c2') },
    toolCallOrder: ['c1', 'c2'],
    segments: [
      { kind: 'tools', callIds: ['c1'], startedAt: '2026-12-21T15:32:34.624Z', updatedAt: '2026-12-21T15:32:40.000Z' },
      { kind: 'tools', callIds: ['c2'], startedAt: '2026-12-21T15:33:05.000Z', updatedAt: '2026-12-21T15:33:10.000Z' },
    ],
    startedAt: '2026-12-21T15:32:34.624Z',
    updatedAt: '2026-12-21T15:33:10.000Z',
  };

  const timeline = buildMergedTimeline([userMsg, leadReply], [workerTurn]);
  assert.equal(timeline.length, 3);
  assert.equal(timeline[0].kind, 'message');
  assert.equal(timeline[1].kind, 'message');
  if (timeline[1].kind === 'message') assert.equal(timeline[1].message.id, 'p-lead');
  assert.equal(timeline[2].kind, 'active_turn_slice');
  if (timeline[2].kind === 'active_turn_slice') {
    assert.equal(timeline[2].turn.partnerId, 'eth-pyramid-trader');
    assert.equal(timeline[2].segments.length, 2, 'must not split worker turn on lead reply');
  }
});
