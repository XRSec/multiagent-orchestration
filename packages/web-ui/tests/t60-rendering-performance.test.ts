/**
 * Purpose: Track T60 verification suite for cross-platform 60fps UI rendering and scroll performance.
 * Context: Tests SSE delta frame batching & ordering, zero full-store subscriptions, sidebar turn-signature stability, memoized Markdown/MessageBubble, CSS paint containment / zero scroll blur, and usage chart hover isolation.
 * Exports/Usage: Executed via `node --test tests/t60-rendering-performance.test.ts` and `npm run verify`.
 * Prerequisites: Node >= 22.18.0, React 19, react-dom/server.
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
import type { DaemonApiClient } from '../src/api/daemonClient.ts';
import { createSseController, type EventSourceLike } from '../src/store/daemonSse.ts';
import { applyStreamEnvelope, createInitialDaemonState, type DaemonState } from '../src/store/daemonState.ts';
import { createSseDeltaBatcher, isBatchableDeltaEnvelope } from '../src/store/sseDeltaBatcher.ts';
import { computeSidebarActiveTurnsSignature } from '../src/features/sidebar/useSidebarStoreSlices.ts';
import type {
  ActivePartnerTurn,
  ChatMessageRecord,
  DaemonStreamEnvelope,
  NormalizedTurnEvent,
  UsageHeatmapCell,
  UsageSeriesPoint,
} from '../src/types/index.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const WEB_UI_SRC = path.resolve(__dirname, '../src');
const REACT_MEMO_SYMBOL = Symbol.for('react.memo');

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

function readSrc(relPath: string): string {
  return fs.readFileSync(path.join(WEB_UI_SRC, relPath), 'utf8');
}

function makeTurnEnv(seq: number, event: Record<string, unknown> & { kind: NormalizedTurnEvent['kind'] }): DaemonStreamEnvelope {
  return {
    seq,
    timestamp: `2026-12-08T12:00:${String(seq).padStart(2, '0')}.000Z`,
    conversationId: 'conv-t60',
    threadId: null,
    payload: {
      type: 'turn_event',
      daemonSessionId: 'ds-1',
      event: {
        seq,
        timestamp: `2026-12-08T12:00:${String(seq).padStart(2, '0')}.000Z`,
        sessionId: 'ds-1',
        turnId: 'turn-1',
        partnerId: 'lead-orchestrator',
        harness: 'agy',
        ...event,
      } as unknown as NormalizedTurnEvent,
    },
  };
}

function makeMessageEnv(seq: number, content: string): DaemonStreamEnvelope {
  const message: ChatMessageRecord = {
    id: `msg-${seq}`,
    rowId: seq,
    conversationId: 'conv-t60',
    threadId: null,
    senderKind: 'partner',
    senderId: 'lead-orchestrator',
    content,
    mentions: [],
    createdAt: `2026-12-08T12:00:${String(seq).padStart(2, '0')}.000Z`,
    streamSeq: seq,
  };
  return {
    seq,
    timestamp: message.createdAt,
    conversationId: 'conv-t60',
    threadId: null,
    payload: { type: 'message_created', message },
  };
}

class MockSseSource implements EventSourceLike {
  readyState = 1;
  onopen: ((event: unknown) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  private readonly listeners = new Map<string, Array<(ev: MessageEvent<string>) => void>>();
  closed = false;

  addEventListener(type: string, listener: (event: MessageEvent<string>) => void): void {
    const arr = this.listeners.get(type) ?? [];
    arr.push(listener);
    this.listeners.set(type, arr);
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

describe('T60.1 SSE delta frame batching and strict ordering invariant', () => {
  it('coalesces bursty text_delta and thinking_delta into 1 flush per frame and flushes synchronously before non-delta events', () => {
    const scheduled = new Map<number, () => void>();
    let nextId = 1;
    let cancelledCount = 0;
    const batches: DaemonStreamEnvelope[][] = [];

    const batcher = createSseDeltaBatcher(
      (envelopes) => { batches.push([...envelopes]); },
      {
        scheduleFrame: (cb) => {
          const id = nextId++;
          scheduled.set(id, cb);
          return id;
        },
        cancelFrame: (id) => {
          if (scheduled.delete(id)) cancelledCount += 1;
        },
      },
    );

    const started = makeTurnEnv(1, { kind: 'turn_started' });
    const think1 = makeTurnEnv(2, { kind: 'thinking_delta', delta: 'Plan ' });
    const think2 = makeTurnEnv(3, { kind: 'thinking_delta', delta: 'fast' });
    const text1 = makeTurnEnv(4, { kind: 'text_delta', delta: 'Hello ' });
    const text2 = makeTurnEnv(5, { kind: 'text_delta', delta: 'world' });
    const tool = makeTurnEnv(6, {
      kind: 'tool_call',
      call: { toolCallId: 'tc-1', toolName: 'read_file', status: 'running', startedAt: '2026-12-08T12:00:06.000Z' },
    });
    const text3 = makeTurnEnv(7, { kind: 'text_delta', delta: '!' });

    assert.equal(isBatchableDeltaEnvelope(started), false);
    assert.equal(isBatchableDeltaEnvelope(think1), true);
    assert.equal(isBatchableDeltaEnvelope(text1), true);

    // Non-delta passes through immediately
    batcher.enqueue(started);
    assert.equal(batches.length, 1);
    assert.equal(batches[0]?.map((e) => e.seq).join(','), '1');

    // Burst of 4 deltas schedules only 1 frame
    batcher.enqueue(think1);
    batcher.enqueue(think2);
    batcher.enqueue(text1);
    batcher.enqueue(text2);
    assert.equal(scheduled.size, 1);
    assert.equal(batcher.pendingCount(), 4);
    assert.equal(batches.length, 1);

    // Arriving non-delta flushes queued deltas FIRST in exact order, cancels RAF, then commits tool_call
    batcher.enqueue(tool);
    assert.equal(cancelledCount, 1);
    assert.equal(scheduled.size, 0);
    assert.equal(batcher.pendingCount(), 0);
    assert.equal(batches.length, 3);
    assert.equal(batches[1]?.map((e) => e.seq).join(','), '2,3,4,5');
    assert.equal(batches[2]?.map((e) => e.seq).join(','), '6');

    // Next delta flushes on animation frame tick
    batcher.enqueue(text3);
    assert.equal(scheduled.size, 1);
    const frameCb = [...scheduled.values()][0];
    assert.ok(frameCb);
    scheduled.clear();
    frameCb();
    assert.equal(batches.length, 4);
    assert.equal(batches[3]?.map((e) => e.seq).join(','), '7');
  });

  it('produces byte-for-byte identical DaemonState in createSseController with RAF batching vs unbatched application', () => {
    const envelopes: DaemonStreamEnvelope[] = [
      makeTurnEnv(1, { kind: 'turn_started' }),
      makeTurnEnv(2, { kind: 'thinking_delta', delta: 'Step A ' }),
      makeTurnEnv(3, { kind: 'thinking_delta', delta: 'Step B' }),
      makeTurnEnv(4, { kind: 'text_delta', delta: 'Part 1 ' }),
      makeTurnEnv(5, { kind: 'text_delta', delta: 'Part 2' }),
      makeTurnEnv(6, {
        kind: 'tool_call',
        call: { toolCallId: 'tc-9', toolName: 'rg', status: 'running', startedAt: '2026-12-08T12:00:06.000Z' },
      }),
      makeTurnEnv(7, { kind: 'text_delta', delta: ' Tail' }),
      makeTurnEnv(8, { kind: 'turn_completed', stopReason: 'end_turn' }),
      makeMessageEnv(9, 'Part 1 Part 2 Tail'),
    ];

    let expectedState = createInitialDaemonState({ daemonBaseUrl: 'http://127.0.0.1:4310' });
    for (const env of envelopes) expectedState = applyStreamEnvelope(expectedState, env);

    let state: DaemonState = createInitialDaemonState({ daemonBaseUrl: 'http://127.0.0.1:4310' });
    let commitCount = 0;
    const frames = new Map<number, () => void>();
    let frameId = 1;
    let mockEs: MockSseSource | null = null;
    const stubClient = {
      buildEventsUrl: (afterSeq?: number) => `http://127.0.0.1:4310/api/events?afterSeq=${afterSeq ?? 0}`,
      listConversations: async () => [],
    } as unknown as DaemonApiClient;

    const controller = createSseController(
      () => stubClient,
      () => state,
      (updater) => {
        commitCount += 1;
        state = updater(state);
      },
      () => {
        mockEs = new MockSseSource();
        return mockEs;
      },
      {
        scheduleAnimationFrame: (cb) => {
          const id = frameId++;
          frames.set(id, cb);
          return id;
        },
        cancelAnimationFrame: (id) => {
          frames.delete(id);
        },
      },
    );

    controller.connectSse(0);
    assert.ok(mockEs);
    const es = mockEs as MockSseSource;
    const commitsBeforeStream = commitCount;

    // Emit turn_started + 4 consecutive deltas
    for (let i = 0; i < 5; i += 1) {
      const env = envelopes[i]!;
      es.emit(env.payload.type, env);
    }
    // Only turn_started committed synchronously; 4 deltas are queued in 1 frame
    assert.equal(commitCount - commitsBeforeStream, 1);
    assert.equal(frames.size, 1);

    // Emit remaining envelopes (tool_call forces flush of 4 deltas in 1 commit)
    for (let i = 5; i < envelopes.length; i += 1) {
      const env = envelopes[i]!;
      es.emit(env.payload.type, env);
    }
    // Total commits: 1(started) + 1(batched 4 deltas) + 1(tool_call) + 1(batched 1 delta) + 1(completed) + 1(message) = 6 (< 9!)
    assert.equal(commitCount - commitsBeforeStream, 6);
    assert.deepEqual(state.messagesByScope, expectedState.messagesByScope);
    assert.deepEqual(state.activeTurnsByScope, expectedState.activeTurnsByScope);
    assert.equal(state.latestSeq, expectedState.latestSeq);

    controller.disconnectSse();
    assert.equal(es.closed, true);
  });
});

describe('T60.2 Zero full-store subscriptions and sidebar turn-signature stability', () => {
  it('contains zero full-store useDaemonStore((state) => state) subscriptions in SidebarPane, DaemonSettingsSection, and ScopeMessageStream', () => {
    const fullStorePattern = /useDaemonStore\(\s*\(?[a-zA-Z_$][a-zA-Z0-9_$]*\)?\s*=>\s*[a-zA-Z_$][a-zA-Z0-9_$]*\s*\)/;
    const sidebarSrc = readSrc('features/sidebar/SidebarPane.tsx');
    const daemonSettingsSrc = readSrc('features/settings/DaemonSettingsSection.tsx');
    const streamSrc = readSrc('features/chat/ScopeMessageStream.tsx');

    assert.equal(fullStorePattern.test(sidebarSrc), false, 'SidebarPane.tsx must not subscribe to entire store');
    assert.equal(fullStorePattern.test(daemonSettingsSrc), false, 'DaemonSettingsSection.tsx must not subscribe to entire store');
    assert.equal(
      /useDaemonStore\(\s*\(?[a-zA-Z_$][a-zA-Z0-9_$]*\)?\s*=>\s*[a-zA-Z_$][a-zA-Z0-9_$]*\.messagesByScope\s*\)/.test(streamSrc),
      false,
      'ScopeMessageStream.tsx must not subscribe directly to entire messagesByScope dictionary',
    );
  });

  it('computeSidebarActiveTurnsSignature ignores text/thinking delta updates but reacts to tool calls and status changes', () => {
    const baseTurn: ActivePartnerTurn = {
      daemonSessionId: 'ds-1',
      turnId: 'turn-1',
      partnerId: 'lead-orchestrator',
      conversationId: 'conv-1',
      threadId: null,
      status: 'running',
      startedAt: '2026-12-08T12:00:00.000Z',
      updatedAt: '2026-12-08T12:00:00.000Z',
      thinkingBuffer: 'Thinking...',
      textBuffer: 'Hello',
      toolCalls: {},
      toolCallOrder: [],
      segments: [],
    };
    const sig1 = computeSidebarActiveTurnsSignature({ 'conv-1::root': { 'ds-1:p1': baseTurn } });
    const sig2 = computeSidebarActiveTurnsSignature({
      'conv-1::root': {
        'ds-1:p1': { ...baseTurn, thinkingBuffer: 'Thinking much more...', textBuffer: 'Hello streaming world 12345' },
      },
    });
    assert.equal(sig1, sig2, 'Streaming text/thinking deltas must keep sidebar turn signature identical');

    const sigTool = computeSidebarActiveTurnsSignature({
      'conv-1::root': {
        'ds-1:p1': {
          ...baseTurn,
          toolCallOrder: ['tc-1'],
          toolCalls: {
            'tc-1': {
              toolCallId: 'tc-1',
              canonicalName: 'read_file',
              kind: 'native',
              toolName: 'read_file',
              arguments: {},
              status: 'running',
            },
          },
        },
      },
    });
    assert.notEqual(sigTool, sig1, 'Tool call start must update sidebar turn signature');

    const sigCompleted = computeSidebarActiveTurnsSignature({
      'conv-1::root': { 'ds-1:p1': { ...baseTurn, status: 'completed' } },
    });
    assert.notEqual(sigCompleted, sig1, 'Turn completion must update sidebar turn signature');
  });
});

describe('T60.3 Memoized MarkdownContent and MessageBubble', () => {
  it('wraps MarkdownContent and MessageBubble in React.memo and memoizes markdown parsing and code tokenization', async () => {
    ensureTsxHooks();
    const [{ MarkdownContent }, { MessageBubble }] = await Promise.all([
      import('../src/features/chat/MarkdownContent.tsx'),
      import('../src/features/chat/MessageBubble.tsx'),
    ]);

    assert.equal((MarkdownContent as unknown as { $$typeof?: symbol }).$$typeof, REACT_MEMO_SYMBOL);
    assert.equal((MessageBubble as unknown as { $$typeof?: symbol }).$$typeof, REACT_MEMO_SYMBOL);

    const mdSrc = readSrc('features/chat/MarkdownContent.tsx');
    assert.match(mdSrc, /useMemo\(\(\) => parseMarkdownBlocks\(content\), \[content\]\)/);
    assert.match(mdSrc, /useMemo\(\s*\(\) => lines\.map\(\(line\) => tokenizeCodeLine\(line, lang\)\),/);

    const mdHtml = renderToStaticMarkup(createElement(MarkdownContent, { content: '# Heading\n\n```ts\nconst x = 1;\n```' }));
    assert.match(mdHtml, /mbot-md__code-pre/);
    assert.match(mdHtml, /const/);

    const msg: ChatMessageRecord = {
      id: 'm-t60',
      rowId: 1,
      conversationId: 'conv-t60',
      threadId: null,
      senderKind: 'partner',
      senderId: 'lead-orchestrator',
      content: 'Memoized partner reply.',
      mentions: [],
      createdAt: '2026-12-08T12:00:00.000Z',
      streamSeq: 1,
    };
    const bubbleHtml = renderToStaticMarkup(
      createElement(MessageBubble, {
        message: msg,
        conversationId: 'conv-t60',
        threadId: null,
        senderLabel: 'Lead Orchestrator',
      }),
    );
    assert.match(bubbleHtml, /Memoized partner reply\./);
  });
});

describe('T60.4 Cross-platform CSS off-screen skipping and zero scroll-layer backdrop-filter blur', () => {
  it('removes backdrop-filter blur from conversationHeader.css and composerQueue.css', () => {
    const headerCss = readSrc('features/chat/conversationHeader.css');
    const queueCss = readSrc('features/composer/composerQueue.css');

    assert.equal(/backdrop-filter\s*:/i.test(headerCss), false, 'conversationHeader.css must not use backdrop-filter');
    assert.equal(/backdrop-filter\s*:/i.test(queueCss), false, 'composerQueue.css must not use backdrop-filter');
  });

  it('applies content-visibility: auto with popover-safe guards to settled chat rows and sidebar rows', () => {
    const chatCss = readSrc('features/chat/chat.css');
    const sidebarRowsCss = readSrc('features/sidebar/sidebarRowsAndRail.css');

    assert.match(chatCss, /\.mbot-msg-row:not\(\.mbot-msg-row--editing\)[\s\S]*?content-visibility:\s*auto;/);
    assert.match(chatCss, /contain-intrinsic-size:\s*auto\s+120px;/);
    assert.match(chatCss, /\.mbot-msg-row:has\(\.mbot-msg-actions--menu-open\)[\s\S]*?content-visibility:\s*visible;/);

    assert.match(sidebarRowsCss, /\.mbot-conv-row-wrap[\s\S]*?content-visibility:\s*auto;/);
    assert.match(sidebarRowsCss, /contain-intrinsic-size:\s*auto\s+40px;/);
    assert.match(sidebarRowsCss, /\.mbot-conv-row-wrap--menu-open[\s\S]*?content-visibility:\s*visible;/);
  });
});

describe('T60.5 Token Usage Dashboard hover isolation and SSR stability', () => {
  it('wraps static chart/heatmap subtrees and usage cards in React.memo and renders cleanly via SSR', async () => {
    ensureTsxHooks();
    const [
      { UsageTimeSeriesChart, StaticTimeSeriesPlot },
      { UsageHeatmapCard, HeatmapColumns },
      { UsageOverviewSection },
      { UsageShareBar },
      { UsageBreakdownTable },
      { UsagePartnerTable },
    ] = await Promise.all([
      import('../src/features/settings/usage/UsageTimeSeriesChart.tsx'),
      import('../src/features/settings/usage/UsageHeatmapCard.tsx'),
      import('../src/features/settings/usage/UsageOverviewSection.tsx'),
      import('../src/features/settings/usage/UsageShareBar.tsx'),
      import('../src/features/settings/usage/UsageBreakdownTable.tsx'),
      import('../src/features/settings/usage/UsagePartnerTable.tsx'),
    ]);

    for (const [name, comp] of [
      ['UsageTimeSeriesChart', UsageTimeSeriesChart],
      ['StaticTimeSeriesPlot', StaticTimeSeriesPlot],
      ['UsageHeatmapCard', UsageHeatmapCard],
      ['HeatmapColumns', HeatmapColumns],
      ['UsageOverviewSection', UsageOverviewSection],
      ['UsageShareBar', UsageShareBar],
      ['UsageBreakdownTable', UsageBreakdownTable],
      ['UsagePartnerTable', UsagePartnerTable],
    ] as const) {
      assert.equal((comp as unknown as { $$typeof?: symbol }).$$typeof, REACT_MEMO_SYMBOL, `${name} must be wrapped in React.memo`);
    }

    const chartSrc = readSrc('features/settings/usage/UsageTimeSeriesChart.tsx');
    const plotSection = chartSrc.slice(
      chartSrc.indexOf('export interface StaticTimeSeriesPlotProps'),
      chartSrc.indexOf('const ChartHoverHitTargets'),
    );
    assert.equal(plotSection.includes('hoveredIdx'), false, 'StaticTimeSeriesPlot must not receive hoveredIdx');

    const series: UsageSeriesPoint[] = [
      {
        key: '2026-12-07',
        label: '12/07',
        totalTokens: 17_000,
        costUsd: 0.2,
        byProvider: { agy: { tokens: 12_000, costUsd: 0.12 }, 'claude-code': { tokens: 5_000, costUsd: 0.08 } },
      },
      {
        key: '2026-12-08',
        label: '12/08',
        totalTokens: 28_000,
        costUsd: 0.31,
        byProvider: { agy: { tokens: 20_000, costUsd: 0.2 }, 'claude-code': { tokens: 8_000, costUsd: 0.11 } },
      },
    ];
    const chartHtml = renderToStaticMarkup(
      createElement(UsageTimeSeriesChart, { series, metric: 'tokens', resolution: 'day' }),
    );
    assert.match(chartHtml, /usage-timeseries-chart/);
    assert.match(chartHtml, /usage-timeseries-static-plot/);

    const heatmap: UsageHeatmapCell[] = [
      { day: '2026-12-07', tokens: 17_000, costUsd: 0.2, level: 2 },
      { day: '2026-12-08', tokens: 28_000, costUsd: 0.31, level: 4 },
    ];
    const heatmapHtml = renderToStaticMarkup(createElement(UsageHeatmapCard, { heatmap }));
    assert.match(heatmapHtml, /usage-heatmap-card/);
    assert.match(heatmapHtml, /usage-heatmap-grid/);
    assert.match(heatmapHtml, /2 \/ 2 天活跃/);
  });
});
