/**
 * Purpose: Regression & unit tests for P0/P1 WebContent memory governance (A-194).
 * Context: Verifies bounded LRU caches, extended scopeMemoryLru eviction/compaction, per-scope pagination caps, DOM tokenization bounds, ResizeObserver cleanup, and SSE/subscription throttling.
 * Exports/Usage: Executed via `node --test --test-timeout=60000 packages/web-ui/tests/webview-memory-lru-and-dom-bounds.test.ts`.
 * Prerequisites: node:test, node:assert/strict, node:module, typescript, react, react-dom/server.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createDaemonClient } from '../src/api/daemonClient.ts';
import {
  MAX_HYDRATED_NESTED_CACHE_ENTRIES,
  cacheHydratedSubagentLineage,
  clearHydratedNestedCache,
  resolveHydratedNestedSubagent,
} from '../src/api/subagentSessionClient.ts';
import {
  MAX_COMPANION_CACHE_ENTRIES,
  clearCompanionCache,
  getCachedCompanionSnapshot,
  setCachedCompanionSnapshot,
} from '../src/api/companionClient.ts';
import {
  MAX_RESOLVED_STATUS_ENTRIES,
  clearResolvedSubagentStatuses,
  getResolvedSubagentStatusMap,
  recordResolvedSubagentStatus,
  recordResolvedSubagentStatuses,
} from '../src/store/subagentResolvedStatusStore.ts';
import { createInitialDaemonState } from '../src/store/daemonState.ts';
import {
  DEFAULT_MAX_RESIDENT_MESSAGES,
  capScopeMessagesWindow,
  compactMessageTrajectoryMemory,
  evictInactiveScopeMemory,
} from '../src/store/scopeMemoryLru.ts';
import { ensureScopeRowLoaded } from '../src/store/daemonStoreHistorySearch.ts';
import { MAX_HIDDEN_PENDING_DELTAS, createSseDeltaBatcher, type VisibilityAdapter } from '../src/store/sseDeltaBatcher.ts';
import { createChatVirtualizerEngine, SMALL_LIST_DIRECT_MOUNT_MAX } from '../src/features/chat/chatVirtualizerEngine.ts';
import { installDesktopNotchRecentSync, type NotchRecentSourceState } from '../src/utils/desktopNotchRecentSync.ts';
import { installDesktopDockBadgeSync } from '../src/utils/desktopDockBadgeSync.ts';
import type { ChatMessageRecord, ConversationCompanionSnapshot, DaemonStreamEnvelope, NormalizedTurnEvent, SubagentPaneEntry } from '../src/types/index.ts';
import { toScopeKey } from '../src/types/index.ts';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const WEB_UI_ROOT = path.resolve(TEST_DIR, '..');
const REPO_ROOT = path.resolve(WEB_UI_ROOT, '..', '..');

let hooksReady = false;
function ensureHooks(): void {
  if (hooksReady) return;
  hooksReady = true;
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier.endsWith('.css')) return { url: 'stub:css', shortCircuit: true };
      if (context.parentURL?.includes('hookHarness=1') && specifier === 'react') {
        return { url: 'stub:react-hook-harness-mem', shortCircuit: true };
      }
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (url === 'stub:css') return { format: 'module', source: 'export default {};', shortCircuit: true };
      if (url === 'stub:react-hook-harness-mem') {
        const source = `
          export const __state = { states: [], refs: [], effects: [], s: 0, r: 0, e: 0 };
          export function resetHarness() { __state.states = []; __state.refs = []; __state.effects = []; __state.s = 0; __state.r = 0; __state.e = 0; }
          export function runEffects() { for (const ef of __state.effects) { ef.cleanup?.(); ef.cleanup = ef.fn(); } }
          export function flushCleanups() { for (const ef of __state.effects) ef.cleanup?.(); __state.effects = []; }
          export const useState = (init) => { const i = __state.s++; if (!(i in __state.states)) __state.states[i] = typeof init === 'function' ? init() : init; return [__state.states[i], (v) => { __state.states[i] = typeof v === 'function' ? v(__state.states[i]) : v; }]; };
          export const useRef = (init) => { const i = __state.r++; if (!(i in __state.refs)) __state.refs[i] = { current: init }; return __state.refs[i]; };
          export const useCallback = (fn) => fn;
          export const useMemo = (fn) => fn();
          export const useEffect = (fn) => { const i = __state.e++; __state.effects[i] = { ...(__state.effects[i] || {}), fn }; };
          export const useLayoutEffect = useEffect;
          export const startTransition = (fn) => fn();
          export default { useState, useRef, useCallback, useMemo, useEffect, useLayoutEffect, startTransition };
        `;
        return { format: 'module', source, shortCircuit: true };
      }
      if (url.startsWith('file://') && (url.endsWith('.tsx') || url.includes('.tsx?'))) {
        const cleanUrl = url.split('?')[0];
        const source = fs.readFileSync(fileURLToPath(cleanUrl), 'utf8');
        const out = ts.transpileModule(source, {
          compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
          fileName: fileURLToPath(cleanUrl),
        });
        return { format: 'module', source: out.outputText, shortCircuit: true };
      }
      return nextLoad(url, context);
    },
  });
}

function makeMsg(convId: string, rowId: number, meta?: Record<string, unknown>): ChatMessageRecord {
  return {
    id: `msg-${convId}-${rowId}`, rowId, streamSeq: rowId, conversationId: convId, threadId: null,
    senderKind: 'partner', senderId: 'alpha', content: `Body ${rowId}`, mentions: [], meta, createdAt: '2026-12-26T00:00:00Z',
  };
}

function makeDeltaEnv(seq: number, kind: 'text_delta' | 'thinking_delta', delta: string, turnId = 'turn-1'): DaemonStreamEnvelope {
  return {
    seq, timestamp: '2026-12-26T00:00:00Z', conversationId: 'conv-1', threadId: null,
    payload: {
      type: 'turn_event', daemonSessionId: 'ds-1',
      event: { seq, timestamp: '2026-12-26T00:00:00Z', sessionId: 'ds-1', turnId, partnerId: 'alpha', kind, delta } as unknown as NormalizedTurnEvent,
    },
  };
}

test('4. Bounded LRU caches cap trajectoryCache(24), hydratedNestedCache(32), companionCache(32), and statusMap(500)', async (t) => {
  t.after(() => {
    clearHydratedNestedCache();
    clearCompanionCache();
    clearResolvedSubagentStatuses();
  });

  // 4a. daemonClient trajectoryCache max 24 + LRU refresh on hit
  let fetchCount = 0;
  const client = createDaemonClient('http://127.0.0.1:9999', {
    fetch: (async (url: string | URL | Request) => {
      fetchCount += 1;
      const u = String(url);
      return new Response(JSON.stringify({ ok: true, data: { available: true, reason: u } }), { status: 200 });
    }) as typeof globalThis.fetch,
  });
  for (let i = 1; i <= 24; i += 1) await client.fetchMessageTrajectory(`m-${i}`);
  assert.equal(fetchCount, 24);
  await client.fetchMessageTrajectory('m-1'); // Hit refreshes m-1 to MRU
  assert.equal(fetchCount, 24);
  await client.fetchMessageTrajectory('m-25'); // Evicts m-2 (oldest), keeps m-1
  assert.equal(fetchCount, 25);
  await client.fetchMessageTrajectory('m-1');
  assert.equal(fetchCount, 25, 'm-1 must still be cached');
  await client.fetchMessageTrajectory('m-2');
  assert.equal(fetchCount, 26, 'm-2 must have been evicted');

  // 4b. hydratedNestedCache max 32 + LRU refresh
  clearHydratedNestedCache();
  assert.equal(MAX_HYDRATED_NESTED_CACHE_ENTRIES, 32);
  const makeEntry = (id: string): SubagentPaneEntry => ({
    paneId: id, conversationId: 'conv-lru', threadId: null, rootToolCallId: 'root', pathToolCallIds: ['root', id], depth: 1, roleLabel: 'W',
  });
  for (let i = 1; i <= 32; i += 1) {
    cacheHydratedSubagentLineage(
      { paneId: 'root', conversationId: 'conv-lru', threadId: null, rootToolCallId: 'root', pathToolCallIds: ['root'], depth: 0, roleLabel: 'W' },
      { status: 'completed', toolCalls: [{ toolCallId: `tc-${i}`, canonicalName: 'task', kind: 'native', toolName: 'task', arguments: {}, status: 'completed' }] },
    );
  }
  assert.ok(resolveHydratedNestedSubagent(makeEntry('tc-1')), 'tc-1 hit refreshes LRU');
  cacheHydratedSubagentLineage(
    { paneId: 'root', conversationId: 'conv-lru', threadId: null, rootToolCallId: 'root', pathToolCallIds: ['root'], depth: 0, roleLabel: 'W' },
    { status: 'completed', toolCalls: [{ toolCallId: 'tc-33', canonicalName: 'task', kind: 'native', toolName: 'task', arguments: {}, status: 'completed' }] },
  );
  assert.ok(resolveHydratedNestedSubagent(makeEntry('tc-1')), 'tc-1 survives eviction after hit');
  assert.equal(resolveHydratedNestedSubagent(makeEntry('tc-2')), null, 'tc-2 evicted past 32');

  // 4c. companionCache max 32
  clearCompanionCache();
  assert.equal(MAX_COMPANION_CACHE_ENTRIES, 32);
  const fakeSnap = (id: string): ConversationCompanionSnapshot => ({
    conversationId: id, active: false, distillMode: 'auto', entries: [], activeDigests: [],
    session: { daemonSessionId: null, status: 'idle', cumulativeTokens: 0, watermarkTokens: 80000 },
  } as unknown as ConversationCompanionSnapshot);
  for (let i = 1; i <= 32; i += 1) setCachedCompanionSnapshot(`c-${i}`, fakeSnap(`c-${i}`));
  assert.ok(getCachedCompanionSnapshot('c-1'));
  setCachedCompanionSnapshot('c-33', fakeSnap('c-33'));
  assert.ok(getCachedCompanionSnapshot('c-1'));
  assert.equal(getCachedCompanionSnapshot('c-2'), null);

  // 4d. subagentResolvedStatusStore max 500
  clearResolvedSubagentStatuses();
  assert.equal(MAX_RESOLVED_STATUS_ENTRIES, 500);
  const batch = Array.from({ length: 520 }, (_, i) => ({
    toolCallId: `sub-${i + 1}`, status: 'completed' as const, isLikelyRunning: false,
  }));
  recordResolvedSubagentStatuses(batch);
  assert.equal(getResolvedSubagentStatusMap().size, 500);
  assert.equal(getResolvedSubagentStatusMap().has('sub-1'), false);
  assert.equal(getResolvedSubagentStatusMap().has('sub-20'), false);
  assert.equal(getResolvedSubagentStatusMap().has('sub-21'), true);
  recordResolvedSubagentStatus('sub-521', { status: 'completed', isLikelyRunning: false });
  assert.equal(getResolvedSubagentStatusMap().size, 500);
  assert.equal(getResolvedSubagentStatusMap().has('sub-21'), false);
});

test('5. scopeMemoryLru evicts conv caches/completed turns, compacts args/subagent/thinking/base64, and bounds pagination', async (t) => {
  const bigStr = 'A'.repeat(3000);
  const bigBase64 = 'B'.repeat(4000);
  let state = createInitialDaemonState();
  state = { ...state, activeConversationId: 'conv-1', activeThreadId: null };

  for (let i = 1; i <= 8; i += 1) {
    const cid = `conv-${i}`;
    const sk = toScopeKey(cid, null);
    const heavyMsg = makeMsg(cid, i, {
      attachments: [{ id: 'att-1', mimeType: 'image/png', dataBase64: bigBase64 }],
      trajectory: {
        thinking: bigStr,
        toolCalls: [{
          toolCallId: `tc-${i}`, canonicalName: 'task', kind: 'native', toolName: 'task',
          arguments: { prompt: bigStr, inlineImage: { dataBase64: bigBase64 } },
          status: 'completed', output: bigStr,
          subagent: {
            thinking: bigStr, finalOutput: bigStr,
            toolCalls: [{ toolCallId: `child-${i}`, canonicalName: 'bash', kind: 'native', toolName: 'bash', arguments: { cmd: bigStr }, status: 'completed', output: bigStr }],
          },
        }],
      },
    });
    state = {
      ...state,
      messagesByScope: { ...state.messagesByScope, [sk]: [heavyMsg] },
      hasMoreOlderByScope: { ...state.hasMoreOlderByScope, [sk]: true },
      oldestRowIdByScope: { ...state.oldestRowIdByScope, [sk]: i },
      blackboardByConv: { ...state.blackboardByConv, [cid]: { digests: [] } as never },
      managedHarnessesByConv: {
        ...state.managedHarnessesByConv,
        [cid]: [
          { runId: `run-done-${i}`, parentConversationId: cid, status: 'completed', startedAt: '2026-12-26T00:00:00Z' } as never,
          ...(i === 2 ? [{ runId: 'run-live-2', parentConversationId: cid, status: 'running', startedAt: '2026-12-26T00:01:00Z' } as never] : []),
        ],
      },
      activeTurnsByScope: {
        ...state.activeTurnsByScope,
        [sk]: {
          donePartner: {
            daemonSessionId: `ds-${i}`, turnId: `t-${i}`, partnerId: 'donePartner', conversationId: cid, threadId: null,
            status: 'completed', startedAt: '2026-12-26T00:00:00Z', updatedAt: '2026-12-26T00:00:00Z',
            thinkingBuffer: '', textBuffer: '', toolCalls: {}, toolCallOrder: [],
          },
        },
      },
    };
    state = evictInactiveScopeMemory(state, sk, 4);
  }

  // Evicted conversations (e.g. conv-2, conv-3) cleaned blackboard, non-running turns, and completed managed runs
  assert.equal('conv-3' in state.blackboardByConv, false);
  assert.equal(toScopeKey('conv-3', null) in state.activeTurnsByScope, false);
  assert.equal('conv-3' in state.managedHarnessesByConv, false);
  assert.deepEqual(state.managedHarnessesByConv['conv-2']?.map((r) => r.runId), ['run-live-2']);

  // Active scope (conv-1) untouched; inactive warm scope (conv-7) compacted deeply
  const activeMeta = state.messagesByScope[toScopeKey('conv-1', null)]![0].meta as Record<string, unknown>;
  assert.equal(((activeMeta.attachments as Array<{ dataBase64: string }>)[0]).dataBase64.length, 4000);
  const warmMeta = state.messagesByScope[toScopeKey('conv-7', null)]![0].meta as Record<string, unknown>;
  assert.equal(((warmMeta.attachments as Array<{ dataBase64: string }>)[0]).dataBase64, '');
  const warmTraj = warmMeta.trajectory as { thinking: string; toolCalls: Array<{ arguments: { prompt: string; inlineImage: { dataBase64: string } }; subagent: { thinking: string; toolCalls: Array<{ output: string }> } }> };
  assert.ok(warmTraj.thinking.length < 2200);
  assert.ok(warmTraj.toolCalls[0].arguments.prompt.length < 1100);
  assert.equal(warmTraj.toolCalls[0].arguments.inlineImage.dataBase64, '');
  assert.ok(warmTraj.toolCalls[0].subagent.thinking.length < 2200);
  assert.ok(warmTraj.toolCalls[0].subagent.toolCalls[0].output.length < 1100);
  assert.equal(compactMessageTrajectoryMemory(state.messagesByScope[toScopeKey('conv-7', null)]![0]), state.messagesByScope[toScopeKey('conv-7', null)]![0], 'Compaction is idempotent');

  // capScopeMessagesWindow keeps target visible while bounding length
  const many = Array.from({ length: 700 }, (_, i) => makeMsg('conv-cap', i + 1));
  const capped = capScopeMessagesWindow(many, DEFAULT_MAX_RESIDENT_MESSAGES, { targetRowId: 10 });
  assert.equal(capped.messages.length, DEFAULT_MAX_RESIDENT_MESSAGES);
  assert.ok(capped.messages.some((m) => m.rowId === 10));

  // ensureScopeRowLoaded caps loaded history per scope while locating targetRowId
  const { createDaemonStore } = await import('../src/store/daemonStore.ts');
  const fakeMessages = Array.from({ length: 650 }, (_, i) => makeMsg('conv-jump', i + 1));
  const store = createDaemonStore({
    initialBaseUrl: 'http://127.0.0.1:9999',
    createClient: () => ({
      listMessagesPage: async (input: { beforeRowId?: number; limit?: number }) => {
        const filtered = input.beforeRowId ? fakeMessages.filter((m) => m.rowId < input.beforeRowId!) : fakeMessages;
        const lim = input.limit ?? 200;
        const slice = filtered.slice(Math.max(0, filtered.length - lim));
        return { messages: slice, hasMore: slice.length < filtered.length, oldestRowId: slice[0]?.rowId ?? null, newestRowId: slice[slice.length - 1]?.rowId ?? null };
      },
    } as never),
  });
  t.after(() => store.disconnectSse());
  const { getDaemonStoreNavCapability } = await import('../src/store/daemonStore.ts');
  const jumpScope = toScopeKey('conv-jump', null);
  const initialLatest = fakeMessages.slice(-30);
  getDaemonStoreNavCapability(store)?.setState((prev) => ({
    ...prev,
    activeConversationId: 'conv-jump',
    activeThreadId: null,
    messagesByScope: { ...prev.messagesByScope, [jumpScope]: initialLatest },
    hasMoreOlderByScope: { ...prev.hasMoreOlderByScope, [jumpScope]: true },
    oldestRowIdByScope: { ...prev.oldestRowIdByScope, [jumpScope]: initialLatest[0].rowId },
  }));
  const { serverProfilesStore } = await import('../src/store/serverProfilesStore.ts');
  const found = await ensureScopeRowLoaded(store, {
    conversationId: 'conv-jump', threadId: null, targetRowId: 12,
    expectedBaseUrl: 'http://127.0.0.1:9999', expectedServerId: serverProfilesStore.getState().activeServerId,
  });
  assert.equal(found, true);
  const resident = store.getState().messagesByScope[toScopeKey('conv-jump', null)] ?? [];
  assert.ok(resident.length <= DEFAULT_MAX_RESIDENT_MESSAGES);
  assert.ok(resident.some((m) => m.rowId === 12));
});

test('6. MarkdownContent, FileViewerCodeView, virtualizer thresholds, and ResizeObserver cleanup obey DOM bounds', async (t) => {
  ensureHooks();
  const [{ MarkdownContent, COLLAPSED_CODE_PREVIEW_LINES, MAX_TOKENIZED_CODE_LINES }, { FileViewerCodeView, MAX_HIGHLIGHTED_LINES }] = await Promise.all([
    import('../src/features/chat/MarkdownContent.tsx'),
    import('../src/features/file-viewer/FileViewerCodeView.tsx'),
  ]);

  assert.equal(COLLAPSED_CODE_PREVIEW_LINES, 20);
  assert.equal(MAX_TOKENIZED_CODE_LINES, 400);
  assert.equal(MAX_HIGHLIGHTED_LINES, 1200);
  assert.equal(SMALL_LIST_DIRECT_MOUNT_MAX, 24);

  // Collapsed 500-line code block only renders first 20 preview lines
  const lines500 = Array.from({ length: 500 }, (_, i) => `const line_${i + 1} = ${i + 1};`).join('\n');
  const collapsedHtml = renderToStaticMarkup(createElement(MarkdownContent, { content: `\`\`\`ts\n${lines500}\n\`\`\``, streaming: false }));
  assert.match(collapsedHtml, /line_20/);
  assert.equal(collapsedHtml.includes('line_21'), false, 'Collapsed block must not mount hidden lines > 20');
  assert.match(collapsedHtml, /mbot-tok-keyword/, '20-line preview still highlights cleanly');

  // FileViewerCodeView skips per-token <span> highlighting above 1200 lines
  const lines1300 = Array.from({ length: 1300 }, (_, i) => `const v_${i + 1} = ${i + 1};`).join('\n');
  const fvHtml = renderToStaticMarkup(createElement(FileViewerCodeView, {
    content: lines1300, language: 'ts', initialLine: null, lineNumbers: false, wordWrap: false,
    searchQuery: '', activeMatchLine: null, matchLines: [],
  }));
  assert.equal(fvHtml.includes('mbot-tok-keyword'), false, 'Files > 1200 lines must fall back to plain text');

  // chatVirtualizerEngine virtualizes lists > 24 rows
  const engine = createChatVirtualizerEngine(0);
  engine.sync(Array.from({ length: 30 }, (_, i) => ({ key: `k-${i}`, estimateHeight: 100 })));
  const vr = engine.getVisibleRange(0, 500, 2, false);
  assert.ok(vr.endIndex < 29, 'Lists > 24 rows must virtualize instead of mounting all rows');

  // ScopeMessageStream uses overscan: 6
  const streamSrc = fs.readFileSync(path.join(WEB_UI_ROOT, 'src/features/chat/ScopeMessageStream.tsx'), 'utf8');
  assert.match(streamSrc, /overscan:\s*6\b/);

  // useChatVirtualizer unobserves nodes immediately on unmount cleanup and on null ref
  const observed = new Set<unknown>();
  const unobserved: unknown[] = [];
  const prevRo = Object.getOwnPropertyDescriptor(globalThis, 'ResizeObserver');
  Object.defineProperty(globalThis, 'ResizeObserver', {
    configurable: true,
    value: class FakeRO {
      observe(n: unknown) { observed.add(n); }
      unobserve(n: unknown) { observed.delete(n); unobserved.push(n); }
      disconnect() { observed.clear(); }
    },
  });
  const hookReact = await import('stub:react-hook-harness-mem' as string) as {
    resetHarness(): void; runEffects(): void; flushCleanups(): void;
  };
  const virtHarnessPath = '../src/features/chat/useChatVirtualizer.ts?hookHarness=1';
  const { useChatVirtualizer } = await import(virtHarnessPath) as typeof import('../src/features/chat/useChatVirtualizer.ts');
  t.after(() => {
    hookReact.flushCleanups();
    if (prevRo) Object.defineProperty(globalThis, 'ResizeObserver', prevRo);
    else Reflect.deleteProperty(globalThis, 'ResizeObserver');
  });

  hookReact.resetHarness();
  const res = useChatVirtualizer({
    scopeKey: 's1', rows: [], scrollRef: { current: null }, gapPx: 0,
    isStickToBottom: () => true, compensateScrollTop: () => undefined, scrollToOffset: () => undefined,
  });
  hookReact.runEffects();
  const nodeA = { isConnected: true } as unknown as HTMLDivElement;
  const nodeB = { isConnected: true } as unknown as HTMLDivElement;
  const cleanupA = res.measureRowRef(nodeA);
  res.measureRowRef(nodeB);
  assert.equal(observed.size, 2);
  if (typeof cleanupA === 'function') cleanupA();
  assert.equal(unobserved.includes(nodeA), true, 'React 19 ref cleanup must unobserve nodeA immediately');
  (nodeB as unknown as { isConnected: boolean }).isConnected = false;
  res.measureRowRef(null);
  assert.equal(unobserved.includes(nodeB), true, 'Calling measureRowRef(null) must prune disconnected nodeB');
});

test('7. sseDeltaBatcher bounds hidden queue and desktopNotchRecentSync / desktopDockBadgeSync throttle churn', async () => {
  // 7a. sseDeltaBatcher coalesces while hidden and stays <= MAX_HIDDEN_PENDING_DELTAS
  let vis = 'hidden';
  const visListeners = new Set<() => void>();
  const visibility: VisibilityAdapter = {
    getVisibilityState: () => vis,
    subscribe: (fn) => { visListeners.add(fn); return () => visListeners.delete(fn); },
  };
  const flushed: DaemonStreamEnvelope[][] = [];
  const batcher = createSseDeltaBatcher((b) => flushed.push([...b]), {
    visibility, scheduleFrame: () => 1, cancelFrame: () => undefined,
  });
  for (let i = 1; i <= 600; i += 1) batcher.enqueue(makeDeltaEnv(i, 'text_delta', 'x'));
  assert.equal(flushed.length, 0);
  assert.ok(batcher.pendingCount() <= MAX_HIDDEN_PENDING_DELTAS, `Hidden pending ${batcher.pendingCount()} exceeded ${MAX_HIDDEN_PENDING_DELTAS}`);
  vis = 'visible';
  for (const fn of visListeners) fn();
  assert.equal(flushed.length, 1);
  const combinedText = flushed[0].map((e) => (e.payload.type === 'turn_event' ? (e.payload.event as { delta?: string }).delta ?? '' : '')).join('');
  assert.equal(combinedText.length, 600, 'Coalesced hidden deltas must preserve all text');
  batcher.dispose();

  // 7b. desktopNotchRecentSync throttles repeated SSE delta churn & cancels pending timers on dispose
  let notchState: NotchRecentSourceState = {
    conversations: [{ id: 'c1', title: 'One', createdAt: '2026-12-26T00:00:00Z', updatedAt: '2026-12-26T00:00:00Z' }],
    partners: [], activeConversationId: 'c1',
    activeTurnsByScope: { c1: { t1: { text: '' } } },
    permissionsByConv: {},
  };
  const notchListeners = new Set<() => void>();
  let notchSyncCount = 0;
  const unsubNotch = installDesktopNotchRecentSync({ __TAURI_INTERNALS__: {} }, {
    getState: () => notchState,
    subscribe: (fn) => { notchListeners.add(fn); return () => notchListeners.delete(fn); },
    sync: () => { notchSyncCount += 1; },
    throttleMs: 60,
  });
  assert.ok(unsubNotch);
  assert.equal(notchSyncCount, 1);
  // 50 streaming delta commits while turn stays running -> zero redundant syncs
  for (let i = 0; i < 50; i += 1) {
    notchState = { ...notchState, activeTurnsByScope: { c1: { t1: { text: `tok-${i}` } } } };
    for (const fn of notchListeners) fn();
  }
  assert.equal(notchSyncCount, 1);
  // Non-key conversation timestamp churn coalesces to 1 trailing sync
  for (let i = 0; i < 10; i += 1) {
    notchState = { ...notchState, conversations: [{ id: 'c1', title: `One ${i}`, createdAt: '2026-12-26T00:00:00Z', updatedAt: '2026-12-26T00:01:00Z' }] };
    for (const fn of notchListeners) fn();
  }
  assert.equal(notchSyncCount, 1, 'Secondary conversation churn must be throttled behind trailing timer');
  await new Promise((r) => setTimeout(r, 90));
  assert.equal(notchSyncCount, 2, 'Trailing timer flushes once after burst');
  // Dispose cancels pending timer
  notchState = { ...notchState, conversations: [{ id: 'c1', title: 'After Dispose', createdAt: '2026-12-26T00:00:00Z', updatedAt: '2026-12-26T00:02:00Z' }] };
  for (const fn of notchListeners) fn();
  unsubNotch();
  await new Promise((r) => setTimeout(r, 90));
  assert.equal(notchSyncCount, 2, 'Dispose must cancel pending trailing timer');

  // 7c. desktopDockBadgeSync throttles SSE churn and cancels on dispose
  let dockState = {
    conversations: [{ id: 'c1', kind: 'dm' as const, title: 'A', replyMode: 'all' as const, cwd: '.', keepAlive: true, members: [], createdAt: '2026-12-26T00:00:00Z', updatedAt: '2026-12-26T00:00:00Z' }],
    partners: [], activeConversationId: 'c1', permissionsByConv: {}, activeTurnsByScope: {}, messagesByScope: {}, lastReadSeqByConv: {},
  };
  const dockListeners = new Set<() => void>();
  const dockCounts: number[] = [];
  const unsubDock = installDesktopDockBadgeSync({ __TAURI__: {} }, {
    getState: () => dockState,
    subscribe: (fn) => { dockListeners.add(fn); return () => dockListeners.delete(fn); },
    sync: (c) => { dockCounts.push(c); },
    throttleMs: 60,
  });
  assert.ok(unsubDock);
  assert.deepEqual(dockCounts, [0]);
  dockState = { ...dockState, activeTurnsByScope: { c1: { p1: {} } } };
  for (const fn of dockListeners) fn();
  unsubDock();
  await new Promise((r) => setTimeout(r, 90));
  assert.deepEqual(dockCounts, [0]);
});

function isFnNode(node: ts.Node): boolean {
  return ts.isFunctionDeclaration(node) || ts.isArrowFunction(node) || ts.isFunctionExpression(node) || ts.isMethodDeclaration(node);
}

function calcCC(fnNode: ts.Node): number {
  let cc = 1;
  const walk = (child: ts.Node): void => {
    if (child !== fnNode && isFnNode(child)) return;
    if (
      ts.isIfStatement(child) || ts.isConditionalExpression(child) || ts.isForStatement(child) ||
      ts.isForInStatement(child) || ts.isForOfStatement(child) || ts.isWhileStatement(child) ||
      ts.isDoStatement(child) || ts.isCaseClause(child) || ts.isCatchClause(child) ||
      (ts.isBinaryExpression(child) && (
        child.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken ||
        child.operatorToken.kind === ts.SyntaxKind.BarBarToken ||
        child.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken
      ))
    ) cc += 1;
    ts.forEachChild(child, walk);
  };
  ts.forEachChild(fnNode, walk);
  return cc;
}

test('8. All 20 modified source files satisfy <=500L, <=50L fn, CC<=10, erasableSyntaxOnly, D7, and zero Chinese', () => {
  const specs: readonly [string, number][] = [
    ['packages/web-ui/src/features/chat/ScopeMessageStream.tsx', 430],
    ['packages/web-ui/src/features/chat/MarkdownContent.tsx', 420],
    ['packages/web-ui/src/features/chat/chatVirtualizerEngine.ts', 500],
    ['packages/web-ui/src/features/chat/useChatVirtualizer.ts', 500],
    ['packages/web-ui/src/features/workspace-hub/WorkspaceHubPane.tsx', 420],
    ['packages/web-ui/src/features/file-viewer/FileViewerCodeView.tsx', 500],
    ['packages/web-ui/src/App.tsx', 460],
    ['packages/web-ui/src/hooks/useWorkbenchUrlSync.ts', 220],
    ['packages/web-ui/src/utils/workbenchNavigationReadiness.ts', 500],
    ['packages/web-ui/src/utils/desktopNotchRecentSync.ts', 160],
    ['packages/web-ui/src/utils/desktopDockBadgeSync.ts', 90],
    ['packages/web-ui/src/api/daemonClient.ts', 500],
    ['packages/web-ui/src/api/subagentSessionClient.ts', 500],
    ['packages/web-ui/src/api/companionClient.ts', 500],
    ['packages/web-ui/src/store/scopeMemoryLru.ts', 500],
    ['packages/web-ui/src/store/managedHarnessState.ts', 500],
    ['packages/web-ui/src/store/daemonStore.ts', 498],
    ['packages/web-ui/src/store/daemonStoreHistorySearch.ts', 500],
    ['packages/web-ui/src/store/subagentResolvedStatusStore.ts', 500],
    ['packages/web-ui/src/store/sseDeltaBatcher.ts', 500],
  ];
  for (const [rel, maxLines] of specs) {
    const content = fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
    assert.equal(/\/Users\//.test(content), false, `${rel} D7 violation`);
    assert.equal(/[\u4e00-\u9fff]/.test(content), false, `${rel} hardcoded Chinese`);
    const lines = content.trimEnd().split('\n').length;
    assert.ok(lines <= maxLines, `${rel} has ${lines} lines (> ${maxLines})`);
    const sf = ts.createSourceFile(rel, content, ts.ScriptTarget.ES2022, true, rel.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
    const check = (node: ts.Node): void => {
      assert.notEqual(node.kind, ts.SyntaxKind.EnumDeclaration, `${rel} uses enum`);
      if (isFnNode(node)) {
        const start = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line;
        const end = sf.getLineAndCharacterOfPosition(node.getEnd()).line;
        assert.ok(end - start + 1 <= 50, `${rel}:${start + 1} fn > 50L (${end - start + 1})`);
        assert.ok(calcCC(node) <= 10, `${rel}:${start + 1} fn CC > 10 (${calcCC(node)})`);
      }
      ts.forEachChild(node, check);
    };
    ts.forEachChild(sf, check);
  }
});
