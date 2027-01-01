/**
 * Purpose: Track T90 verification suite for zero-dependency virtualizer, flattened rows, human-intent scroll, CSS rules, and scope LRU eviction.
 * Context: Tests chatVirtualizerEngine, chatVirtualRows, ScopeMessageStream SSR windowing, chat.css containment, and scopeMemoryLru.
 * Exports/Usage: Executed via `node --test tests/t90-perf-virtual-stream.test.ts`.
 * Prerequisites: Node >= 22.18.0, React 19, react-dom/server, typescript.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createChatVirtualizerEngine } from '../src/features/chat/chatVirtualizerEngine.ts';
import { buildChatVirtualRows, findVirtualRowIndexByMessageId } from '../src/features/chat/chatVirtualRows.ts';
import { isScrollIntentKey } from '../src/features/chat/useStreamPaginationScroll.ts';
import { createInitialDaemonState, applyStreamEnvelope, type DaemonState } from '../src/store/daemonState.ts';
import { evictInactiveScopeMemory } from '../src/store/scopeMemoryLru.ts';
import { toScopeKey, type ActivePartnerTurn, type ChatMessageRecord, type ConversationRecord } from '../src/types/index.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const WEB_UI_SRC = path.resolve(__dirname, '../src');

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

function makeMessage(idx: number, convId = 'conv-1', extraMeta?: Record<string, unknown>): ChatMessageRecord {
  return {
    id: `msg-${idx}`,
    rowId: idx,
    streamSeq: idx,
    conversationId: convId,
    threadId: null,
    senderKind: idx % 2 === 0 ? 'partner' : 'user',
    senderId: idx % 2 === 0 ? 'lead-orchestrator' : 'user',
    content: `Message body ${idx}`,
    mentions: [],
    meta: extraMeta,
    createdAt: `2026-12-10T10:${String(Math.floor(idx / 60)).padStart(2, '0')}:${String(idx % 60).padStart(2, '0')}Z`,
  };
}

describe('T90.1 Zero-dependency virtualizer engine (prefix-sum + O(log N) range + compensation)', () => {
  it('computes visible range with overscan across 1500 rows and preserves measured heights on prepend', () => {
    const engine = createChatVirtualizerEngine(20);
    const items = Array.from({ length: 1500 }, (_, i) => ({ key: `msg-${i}`, estimateHeight: 100 }));
    engine.sync(items);
    assert.equal(engine.getCount(), 1500);
    assert.equal(engine.getTotalHeight(), 1500 * 100 + 1499 * 20);

    const range = engine.getVisibleRange(12_000, 720, 3, false);
    assert.equal(range.startIndex, 97);
    assert.equal(range.endIndex, 108);
    assert.equal(range.paddingTop, 97 * 120);

    // Measure an upper row expanding by +80px and verify offset shift
    const deltaInfo = engine.measureItem(50, 180);
    assert.equal(deltaInfo.delta, 80);
    assert.equal(deltaInfo.offsetTop, 50 * 120);
    assert.equal(engine.getTotalHeight(), 1500 * 100 + 1499 * 20 + 80);

    // Prepend 5 older items; measured height of msg-50 (180px) must survive index shift
    const prepended = [
      ...Array.from({ length: 5 }, (_, i) => ({ key: `older-${i}`, estimateHeight: 100 })),
      ...items,
    ];
    engine.sync(prepended);
    assert.equal(engine.getOffsetForIndex(56) - engine.getOffsetForIndex(55), 180 + 20);

    // Deep-link scrollToIndex centering
    const centerTop = engine.getScrollTopForIndex(55, 720, 'center');
    assert.equal(centerTop, engine.getOffsetForIndex(55) - (720 - 180) / 2);
  });

  it('bounds SSR/pre-measure render window to tail slice on large sessions', () => {
    const engine = createChatVirtualizerEngine(22);
    const items = Array.from({ length: 120 }, (_, i) => ({ key: `m-${i}`, estimateHeight: 90 }));
    engine.sync(items);
    const ssrRange = engine.getVisibleRange(0, 0, 4, true, 24);
    assert.equal(ssrRange.startIndex, 96);
    assert.equal(ssrRange.endIndex, 119);
    assert.ok(ssrRange.paddingTop > 0);
    assert.equal(ssrRange.paddingBottom, 0);
  });
});

describe('T90.2 Flattened virtual rows, human-intent isolation, and CSS compositing guards', () => {
  it('flattens multi-segment active turns into atomic segment rows + footer and resolves deep-link index', () => {
    const turn: ActivePartnerTurn = {
      daemonSessionId: 'ds-1',
      turnId: 'turn-1',
      partnerId: 'lead-orchestrator',
      conversationId: 'conv-1',
      threadId: null,
      status: 'running',
      startedAt: '2026-12-10T10:05:00Z',
      updatedAt: '2026-12-10T10:05:10Z',
      thinkingBuffer: 'Analyzing...',
      textBuffer: 'Done.',
      toolCalls: {},
      toolCallOrder: [],
      segments: [
        { kind: 'thinking', text: 'Analyzing...', startedAt: '2026-12-10T10:05:00Z', updatedAt: '2026-12-10T10:05:02Z' },
        { kind: 'tools', callIds: ['tc-1'], startedAt: '2026-12-10T10:05:03Z', updatedAt: '2026-12-10T10:05:05Z' },
        { kind: 'text', text: 'Done.', startedAt: '2026-12-10T10:05:06Z', updatedAt: '2026-12-10T10:05:10Z' },
      ],
    };
    const rows = buildChatVirtualRows({
      conversationId: 'conv-1',
      normalizedThreadId: null,
      hasContent: true,
      timelineEntries: [
        { kind: 'message', key: 'msg-1', timestamp: '2026-12-10T10:00:00Z', message: makeMessage(1), isMidTurnSteer: false },
        { kind: 'message', key: 'msg-2', timestamp: '2026-12-10T10:01:00Z', message: makeMessage(2), isMidTurnSteer: false },
        {
          kind: 'active_turn_slice',
          key: 'turn-1-slice-0',
          timestamp: '2026-12-10T10:05:00Z',
          turn,
          segments: turn.segments!,
          sliceIndex: 0,
          isFirstSlice: true,
          isLastSlice: true,
          fallbackUnsegmented: false,
        },
      ],
      threadByRootId: new Map(),
      threadReplyCounts: {},
      unreadDividerMsgId: 'msg-2',
      hasHandoffs: false,
      fallbackPermissions: [],
      hasExtraFooter: false,
    });

    assert.deepEqual(
      rows.map((r) => r.kind),
      ['date_divider', 'message', 'unread_divider', 'message', 'active_turn_segment', 'active_turn_segment', 'active_turn_segment', 'active_turn_footer'],
    );
    assert.equal(findVirtualRowIndexByMessageId(rows, 'msg-2'), 3);
    assert.equal(isScrollIntentKey('PageDown'), true);
    assert.equal(isScrollIntentKey('ArrowUp'), true);
    assert.equal(isScrollIntentKey('a'), false);
  });

  it('mounts bounded virtual rows for large scopes in ScopeMessageStream and removes conflicting content-visibility', async () => {
    ensureTsxHooks();
    const { daemonStore } = await import('../src/store/daemonStore.ts');
    const { ScopeMessageStream } = await import('../src/features/chat/ScopeMessageStream.tsx');
    const conv: ConversationRecord = {
      id: 'conv-virtual-ssr',
      kind: 'dm',
      title: 'Virtual SSR',
      replyMode: 'lead',
      cwd: '.',
      keepAlive: true,
      members: [{ conversationId: 'conv-virtual-ssr', partnerId: 'lead-orchestrator', harness: 'agy', role: 'lead', position: 0, lastSeenSeq: 0 }],
      archivedAt: null,
      trashedAt: null,
      createdAt: '2026-12-10T10:00:00Z',
      updatedAt: '2026-12-10T10:00:00Z',
    };
    const origGetState = daemonStore.getState;
    let fakeState = applyStreamEnvelope(createInitialDaemonState(), {
      seq: 1,
      timestamp: '2026-12-10T10:00:00Z',
      payload: { type: 'conversation_upserted', conversation: conv },
    });
    for (let i = 1; i <= 80; i += 1) {
      fakeState = applyStreamEnvelope(fakeState, {
        seq: i + 1,
        conversationId: conv.id,
        threadId: null,
        timestamp: `2026-12-10T10:01:${String(i % 60).padStart(2, '0')}Z`,
        payload: { type: 'message_created', message: makeMessage(i, conv.id) },
      });
    }
    (daemonStore as { getState: () => DaemonState }).getState = () => fakeState;
    try {
      const html = renderToStaticMarkup(createElement(ScopeMessageStream, { conversationId: conv.id }));
      assert.match(html, /data-virtual-total-rows="81"/);
      const mountedCount = (html.match(/class="mbot-virtual-row"/g) ?? []).length;
      assert.equal(mountedCount, 24, 'Expected only tail 24 virtual rows mounted out of 81');
    } finally {
      (daemonStore as { getState: () => DaemonState }).getState = origGetState;
    }

    const chatCss = fs.readFileSync(path.join(WEB_UI_SRC, 'features/chat/chat.css'), 'utf8');
    assert.match(chatCss, /overflow-anchor:\s*none;/);
    assert.equal(/content-visibility\s*:\s*auto/i.test(chatCss), false, 'Virtualizer owns row mounting without content-visibility: auto');

    const streamSrc = fs.readFileSync(path.join(WEB_UI_SRC, 'features/chat/ScopeMessageStream.tsx'), 'utf8');
    assert.equal(/s\.conversations\.find\(/.test(streamSrc), false, 'ScopeMessageStream must avoid s.conversations.find selector churn');
    assert.match(streamSrc, /onKeyDown=\{pagination\.handleUserKeyDown\}/);
  });
});

describe('T90.3 Bounded scope memory LRU eviction and trajectory trimming', () => {
  it('evicts oldest inactive scopes past cap while pinning active, running, and open subagent scopes', () => {
    let state = createInitialDaemonState();
    state = {
      ...state,
      activeConversationId: 'conv-1',
      activeThreadId: null,
      openSubagentPanes: [{
        paneId: 'pane-1', kind: 'managed', managedRunId: 'run-1', conversationId: 'conv-2', threadId: null,
        rootToolCallId: 'tc-root-1', pathToolCallIds: ['tc-root-1'], depth: 0, roleLabel: 'Worker',
      }],
    };

    const bigOutput = 'x'.repeat(2500);
    for (let i = 1; i <= 15; i += 1) {
      const convId = `conv-${i}`;
      const scopeKey = toScopeKey(convId, null);
      const msg = makeMessage(i, convId, {
        trajectory: { toolCalls: [{ toolCallId: `tc-${i}`, canonicalName: 'bash', kind: 'native', toolName: 'bash', arguments: {}, status: 'completed', output: bigOutput }] },
      });
      state = {
        ...state,
        messagesByScope: { ...state.messagesByScope, [scopeKey]: [msg] },
        hasMoreOlderByScope: { ...state.hasMoreOlderByScope, [scopeKey]: true },
        oldestRowIdByScope: { ...state.oldestRowIdByScope, [scopeKey]: 1 },
      };
      if (i === 3) {
        state = {
          ...state,
          activeTurnsByScope: {
            ...state.activeTurnsByScope,
            [scopeKey]: {
              'p-1': {
                daemonSessionId: 'ds-3', turnId: 't-3', partnerId: 'p-1', conversationId: convId, threadId: null,
                status: 'running', startedAt: '2026-12-10T10:00:00Z', updatedAt: '2026-12-10T10:00:00Z',
                thinkingBuffer: '', textBuffer: '', toolCalls: {}, toolCallOrder: [],
              },
            },
          },
        };
      }
      state = evictInactiveScopeMemory(state, scopeKey, 6);
    }

    const remainingKeys = Object.keys(state.messagesByScope);
    assert.equal(remainingKeys.length, 6);
    assert.ok(toScopeKey('conv-1', null) in state.messagesByScope, 'Active scope pinned');
    assert.ok(toScopeKey('conv-2', null) in state.messagesByScope, 'Open subagent pane scope pinned');
    assert.ok(toScopeKey('conv-3', null) in state.messagesByScope, 'Running turn scope pinned');
    assert.equal(toScopeKey('conv-4', null) in state.messagesByScope, false, 'Oldest unprotected inactive scope evicted');
    assert.equal(toScopeKey('conv-4', null) in state.hasMoreOlderByScope, false, 'Pagination cursor evicted alongside messages');

    // Active scope trajectory output remains intact; inactive warm scope tool output is trimmed
    const activeCallOut = ((state.messagesByScope[toScopeKey('conv-1', null)]![0].meta as Record<string, unknown>).trajectory as { toolCalls: Array<{ output: string }> }).toolCalls[0].output;
    assert.equal(activeCallOut.length, 2500);
    const inactiveWarmOut = ((state.messagesByScope[toScopeKey('conv-14', null)]![0].meta as Record<string, unknown>).trajectory as { toolCalls: Array<{ output: string }> }).toolCalls[0].output;
    assert.ok(inactiveWarmOut.length < 1200 && inactiveWarmOut.includes('[trimmed for inactive memory]'));
  });
});


describe('T90.4 Intra-turn spacing continuity and virtualizer blank-top/flicker prevention', () => {
  it('clamps stale scrollTop above maxScrollTop, anchors stickToBottom to viewport bottom, and mounts small lists directly', () => {
    const engine = createChatVirtualizerEngine(0);
    const large = Array.from({ length: 120 }, (_, i) => ({ key: `row-${i}`, estimateHeight: 60 }));
    engine.sync(large);
    // Total height = 7200, viewport = 700, maxScrollTop = 6500.
    // Even if DOM scrollTop temporarily overshoots to 9500 after row shrinking, visible window must still cover the bottom viewport.
    const overshot = engine.getVisibleRange(9500, 700, 4, false);
    assert.equal(overshot.endIndex, 119);
    assert.ok(overshot.startIndex <= 105, `Expected full viewport mounted without blank top gap, got startIndex=${overshot.startIndex}`);

    // When stickToBottom is true, stale scrollTop=0 must still mount the bottom viewport immediately.
    const sticky = engine.getVisibleRange(0, 700, 4, true);
    assert.equal(sticky.endIndex, 119);
    assert.ok(sticky.startIndex <= 105);

    // Small conversations (<= SMALL_LIST_DIRECT_MOUNT_MAX = 24 rows) mount all rows directly with paddingTop=0 to avoid scroll flicker.
    const small = Array.from({ length: 24 }, (_, i) => ({ key: `s-${i}`, estimateHeight: 80 }));
    engine.sync(small);
    const smallRange = engine.getVisibleRange(1200, 700, 4, true);
    assert.equal(smallRange.startIndex, 0);
    assert.equal(smallRange.endIndex, 23);
    assert.equal(smallRange.paddingTop, 0);
    assert.equal(smallRange.paddingBottom, 0);

    // Above SMALL_LIST_DIRECT_MOUNT_MAX (> 24 rows), virtualizer mounts a windowed slice with non-zero paddingTop.
    const aboveSmall = Array.from({ length: 28 }, (_, i) => ({ key: `m-${i}`, estimateHeight: 80 }));
    engine.sync(aboveSmall);
    const aboveSmallRange = engine.getVisibleRange(1200, 700, 4, true);
    assert.ok(aboveSmallRange.startIndex > 0, `Expected windowed startIndex > 0 for 28 rows, got ${aboveSmallRange.startIndex}`);
    assert.equal(aboveSmallRange.endIndex, 27);
    assert.ok(aboveSmallRange.paddingTop > 0, `Expected paddingTop > 0 when virtualized, got ${aboveSmallRange.paddingTop}`);
  });

  it('keeps normal first-slice turn segments free of continuation rail and applies compact intra-turn padding rules', () => {
    const turn: ActivePartnerTurn = {
      daemonSessionId: 'ds-2',
      turnId: 'turn-2',
      partnerId: 'ops-steward',
      conversationId: 'conv-ops',
      threadId: null,
      status: 'running',
      startedAt: '2026-12-10T10:05:00Z',
      updatedAt: '2026-12-10T10:05:10Z',
      thinkingBuffer: 'Checking Yellow...',
      textBuffer: 'Done.',
      toolCalls: {},
      toolCallOrder: [],
      segments: [
        { kind: 'text', text: 'Starting upgrade', startedAt: '2026-12-10T10:05:00Z', updatedAt: '2026-12-10T10:05:01Z' },
        { kind: 'thinking', text: 'Checking Yellow...', startedAt: '2026-12-10T10:05:02Z', updatedAt: '2026-12-10T10:05:03Z' },
        { kind: 'tools', callIds: ['tc-1'], startedAt: '2026-12-10T10:05:04Z', updatedAt: '2026-12-10T10:05:05Z' },
      ],
    };
    const rows = buildChatVirtualRows({
      conversationId: 'conv-ops',
      normalizedThreadId: null,
      hasContent: true,
      timelineEntries: [
        {
          kind: 'active_turn_slice',
          key: 'turn-2-slice-0',
          timestamp: '2026-12-10T10:05:00Z',
          turn,
          segments: turn.segments!,
          sliceIndex: 0,
          isFirstSlice: true,
          isLastSlice: true,
          fallbackUnsegmented: false,
        },
      ],
      threadByRootId: new Map(),
      threadReplyCounts: {},
      unreadDividerMsgId: null,
      hasHandoffs: false,
      fallbackPermissions: [],
      hasExtraFooter: false,
    });
    const segRows = rows.filter((r): r is Extract<typeof r, { kind: 'active_turn_segment' }> => r.kind === 'active_turn_segment');
    assert.equal(segRows.length, 3);
    assert.deepEqual(segRows.map((r) => r.isContinuationSlice), [false, false, false]);

    const interleavedCss = fs.readFileSync(path.join(WEB_UI_SRC, 'features/chat/interleavedSegments.css'), 'utf8');
    assert.match(interleavedCss, /\.mbot-virtual-row\.mbot-virtual-row--intra-turn\s*\{\s*padding-top:\s*2px;/);
    assert.match(interleavedCss, /\.mbot-virtual-row\.mbot-virtual-row--turn-footer:empty\s*\{\s*padding-top:\s*0;/);
  });
});
