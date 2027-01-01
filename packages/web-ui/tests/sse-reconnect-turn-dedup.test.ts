/**
 * Purpose: Unit & store integration tests for SSE reconnect active-turn seq deduplication, segment healing, and bootstrap/focusSync races.
 * Context: Verifies frozen contracts for snapshotSeq/lastEventSeq propagation, applyTurnEventPayload idempotency, and reconcileActiveTurnSegments.
 * Exports/Usage: Executed via `node --test --test-timeout=60000 packages/web-ui/tests/sse-reconnect-turn-dedup.test.ts`.
 * Prerequisites: Node >= 22.18.0, node:test, node:assert/strict, node:fs, node:path, typescript.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import type { DaemonApiClient } from '../src/api/daemonClient.ts';
import {
  applyActiveTurnsSnapshot,
  applyStreamEnvelope,
  createInitialDaemonState,
  type DaemonState,
} from '../src/store/daemonState.ts';
import { createDaemonStore, type EventSourceLike } from '../src/store/daemonStore.ts';
import { createFocusTurnsSync, reconcileConversationActiveTurns } from '../src/store/activeTurnsReconcile.ts';
import { writeStoredSeq } from '../src/store/storage.ts';
import { reconcileActiveTurnSegments } from '../src/store/turnSegments.ts';
import {
  toScopeKey,
  type ActivePartnerTurn,
  type ChatMessageRecord,
  type ConversationRecord,
  type DaemonStreamEnvelope,
  type NormalizedToolCall,
  type NormalizedTurnEvent,
  type TurnTrajectorySegment,
} from '../src/types/index.ts';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(TEST_DIR, '..', '..', '..');

function makeToolCall(id: string, status: NormalizedToolCall['status'] = 'completed'): NormalizedToolCall {
  return {
    toolCallId: id,
    canonicalName: 'read_file',
    kind: 'native',
    toolName: 'read_file',
    arguments: { path: `src/${id}.ts` },
    status,
  };
}

function makeTurn(overrides: Partial<ActivePartnerTurn> = {}): ActivePartnerTurn {
  return {
    daemonSessionId: 'ds-1',
    turnId: 'turn-1',
    partnerId: 'alpha',
    conversationId: 'conv-1',
    threadId: null,
    status: 'running',
    textBuffer: '',
    thinkingBuffer: '',
    toolCalls: {},
    toolCallOrder: [],
    startedAt: '2026-12-22T00:00:00.000Z',
    updatedAt: '2026-12-22T00:00:01.000Z',
    ...overrides,
  };
}

function makeTurnEnv(
  seq: number,
  event: NormalizedTurnEvent,
  conversationId = 'conv-1',
  threadId: string | null = null,
): DaemonStreamEnvelope {
  return {
    seq,
    conversationId,
    threadId,
    timestamp: event.timestamp,
    payload: { type: 'turn_event', daemonSessionId: 'ds-1', event },
  };
}

function makeConv(id: string): ConversationRecord {
  return {
    id,
    kind: 'dm',
    title: `Conv ${id}`,
    replyMode: 'all',
    cwd: '/repo',
    keepAlive: true,
    members: [{ conversationId: id, partnerId: 'alpha', harness: 'agy', role: 'lead', position: 0, lastSeenSeq: 0 }],
    createdAt: '2026-12-22T00:00:00.000Z',
    updatedAt: '2026-12-22T00:00:00.000Z',
  };
}

function createMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() { return map.size; },
    clear: () => map.clear(),
    getItem: (key: string) => map.get(key) ?? null,
    key: (index: number) => Array.from(map.keys())[index] ?? null,
    removeItem: (key: string) => { map.delete(key); },
    setItem: (key: string, value: string) => { map.set(key, String(value)); },
  };
}

type StreamListener = (event: MessageEvent<string>) => void;

class MockSseSource implements EventSourceLike {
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

  emitOpen(): void {
    this.readyState = 1;
    this.onopen?.({});
  }

  close(): void {
    this.readyState = 2;
  }
}

test('applyActiveTurnsSnapshot + applyStreamEnvelope skips replayed turn_events <= snapshotSeq/lastEventSeq and applies newer seqs', () => {
  const scopeKey = toScopeKey('conv-1', null);
  const segThinking: TurnTrajectorySegment = {
    kind: 'thinking',
    text: 'Inspecting files',
    startedAt: '2026-12-22T00:00:01.000Z',
    updatedAt: '2026-12-22T00:00:02.000Z',
  };
  const segTools: TurnTrajectorySegment = {
    kind: 'tools',
    callIds: ['tc-1'],
    startedAt: '2026-12-22T00:00:03.000Z',
    updatedAt: '2026-12-22T00:00:04.000Z',
  };
  const segText: TurnTrajectorySegment = {
    kind: 'text',
    text: 'Initial summary',
    startedAt: '2026-12-22T00:00:05.000Z',
    updatedAt: '2026-12-22T00:00:06.000Z',
  };

  const snapshotTurn = makeTurn({
    snapshotSeq: 20,
    thinkingBuffer: 'Inspecting files',
    textBuffer: 'Initial summary',
    toolCalls: { 'tc-1': makeToolCall('tc-1') },
    toolCallOrder: ['tc-1'],
    segments: [segThinking, segTools, segText],
  });

  let state = applyActiveTurnsSnapshot(createInitialDaemonState(), [snapshotTurn]);
  const baseEvent = { seq: 11, sessionId: 'ds-1', turnId: 'turn-1', partnerId: 'alpha', timestamp: '2026-12-22T00:00:01.000Z' };

  // Replayed events (<= snapshotSeq 20), including replayed turn_started and boundary seq=20, must be skipped.
  state = applyStreamEnvelope(state, makeTurnEnv(11, { ...baseEvent, seq: 11, kind: 'turn_started', promptText: 'go' }));
  state = applyStreamEnvelope(state, makeTurnEnv(12, { ...baseEvent, seq: 12, kind: 'thinking_delta', delta: 'Inspecting files' }));
  state = applyStreamEnvelope(state, makeTurnEnv(14, { ...baseEvent, seq: 14, kind: 'tool_call', call: makeToolCall('tc-1', 'running') }));
  state = applyStreamEnvelope(state, makeTurnEnv(20, { ...baseEvent, seq: 20, kind: 'text_delta', delta: 'Initial summary' }));

  const afterReplay = state.activeTurnsByScope[scopeKey]?.alpha;
  assert.ok(afterReplay);
  assert.equal(afterReplay.thinkingBuffer, 'Inspecting files');
  assert.equal(afterReplay.textBuffer, 'Initial summary');
  assert.deepEqual(afterReplay.toolCallOrder, ['tc-1']);
  assert.equal(afterReplay.toolCalls['tc-1']?.status, 'completed');
  assert.deepEqual(afterReplay.segments, [segThinking, segTools, segText]);
  assert.equal(afterReplay.snapshotSeq, 20);
  assert.equal(afterReplay.lastEventSeq, undefined);

  // Newer events (> snapshotSeq 20) apply cleanly and advance lastEventSeq.
  state = applyStreamEnvelope(state, makeTurnEnv(21, { ...baseEvent, seq: 21, kind: 'text_delta', delta: ' + live delta', timestamp: '2026-12-22T00:00:07.000Z' }));
  state = applyStreamEnvelope(state, makeTurnEnv(22, { ...baseEvent, seq: 22, kind: 'tool_call', call: makeToolCall('tc-2', 'running'), timestamp: '2026-12-22T00:00:08.000Z' }));
  // Re-delivery of seq=21 and seq=22 must be skipped idempotently.
  state = applyStreamEnvelope(state, makeTurnEnv(21, { ...baseEvent, seq: 21, kind: 'text_delta', delta: ' + live delta', timestamp: '2026-12-22T00:00:07.000Z' }));
  state = applyStreamEnvelope(state, makeTurnEnv(22, { ...baseEvent, seq: 22, kind: 'tool_call', call: makeToolCall('tc-2', 'running'), timestamp: '2026-12-22T00:00:08.000Z' }));

  const afterLive = state.activeTurnsByScope[scopeKey]?.alpha;
  assert.ok(afterLive);
  assert.equal(afterLive.textBuffer, 'Initial summary + live delta');
  assert.deepEqual(afterLive.toolCallOrder, ['tc-1', 'tc-2']);
  assert.equal(afterLive.segments?.length, 4);
  assert.equal(afterLive.lastEventSeq, 22);

  // Brand-new turn_started for a new turnId resets cleanly and tracks new lastEventSeq.
  state = applyStreamEnvelope(state, makeTurnEnv(25, { ...baseEvent, seq: 25, turnId: 'turn-2', kind: 'turn_started', promptText: 'next', timestamp: '2026-12-22T00:00:10.000Z' }));
  const turn2 = state.activeTurnsByScope[scopeKey]?.alpha;
  assert.equal(turn2?.turnId, 'turn-2');
  assert.equal(turn2?.textBuffer, '');
  assert.equal(turn2?.lastEventSeq, 25);
});

test('reconcileActiveTurnSegments heals locally duplicated segments under valid snapshotSeq, rejects stale snapshots, and preserves legacy fallback', () => {
  const segA: TurnTrajectorySegment = { kind: 'thinking', text: 'Plan', startedAt: '2026-12-22T00:00:01Z', updatedAt: '2026-12-22T00:00:02Z' };
  const segB: TurnTrajectorySegment = { kind: 'text', text: 'Answer', startedAt: '2026-12-22T00:00:03Z', updatedAt: '2026-12-22T00:00:04Z' };
  const segC: TurnTrajectorySegment = { kind: 'text', text: 'Tail', startedAt: '2026-12-22T00:00:05Z', updatedAt: '2026-12-22T00:00:06Z' };

  // 1. Dirty-length lock-in healed when snapshotSeq >= existing watermark (even when hydrated.length < existing.segments.length).
  const locallyInflated = makeTurn({
    turnId: 'turn-1',
    lastEventSeq: 18,
    textBuffer: 'AnswerAnswer',
    segments: [segA, segB, { ...segA }, { ...segB }, segC],
  });
  const authoritative = makeTurn({
    turnId: 'turn-1',
    snapshotSeq: 20,
    textBuffer: 'Answer',
    segments: [segA, segB],
  });
  const healed = reconcileActiveTurnSegments(authoritative, locallyInflated);
  assert.deepEqual(healed.segments, [segA, segB]);
  assert.equal(healed.snapshotSeq, 20);
  assert.equal(healed.lastEventSeq, 18);

  // Equal watermark (snapshotSeq === lastEventSeq) also heals local drift.
  const healedEqual = reconcileActiveTurnSegments(
    makeTurn({ turnId: 'turn-1', snapshotSeq: 18, textBuffer: 'Answer', segments: [segA, segB] }),
    locallyInflated,
  );
  assert.deepEqual(healedEqual.segments, [segA, segB]);

  // 2. Stale REST snapshot (snapshotSeq < existing watermark) must NOT overwrite newer live SSE state.
  const liveAhead = makeTurn({
    turnId: 'turn-1',
    snapshotSeq: 20,
    lastEventSeq: 24,
    textBuffer: 'Answer + more',
    segments: [segA, segB, segC],
  });
  const staleSnapshot = makeTurn({
    turnId: 'turn-1',
    snapshotSeq: 19,
    textBuffer: 'Answer',
    segments: [segA, segB],
  });
  const preserved = reconcileActiveTurnSegments(staleSnapshot, liveAhead);
  assert.equal(preserved.textBuffer, 'Answer + more');
  assert.deepEqual(preserved.segments, [segA, segB, segC]);
  assert.equal(preserved.lastEventSeq, 24);

  // 3. Backward compatibility when snapshotSeq is omitted: preserves longer existing segments and propagates seq metadata.
  const legacyShorterIncoming = makeTurn({ turnId: 'turn-1', textBuffer: 'Answer', segments: [segA] });
  const legacyMerged = reconcileActiveTurnSegments(legacyShorterIncoming, liveAhead);
  assert.deepEqual(legacyMerged.segments, [segA, segB, segC]);
  assert.equal(legacyMerged.snapshotSeq, 20);
  assert.equal(legacyMerged.lastEventSeq, 24);

  const legacyLongerIncoming = makeTurn({ turnId: 'turn-1', textBuffer: 'Answer', segments: [segA, segB, segC] });
  const legacyShortExisting = makeTurn({ turnId: 'turn-1', segments: [segA] });
  assert.deepEqual(reconcileActiveTurnSegments(legacyLongerIncoming, legacyShortExisting).segments, [segA, segB, segC]);
});

test('reconcileConversationActiveTurns and applyActiveTurnsSnapshot do not resurrect turns already persisted in messagesByScope', () => {
  const scopeKey = toScopeKey('conv-1', null);
  const persistedMsg: ChatMessageRecord = {
    rowId: 5,
    id: 'msg-5',
    streamSeq: 30,
    conversationId: 'conv-1',
    threadId: null,
    senderKind: 'partner',
    senderId: 'alpha',
    content: 'Completed reply',
    mentions: [],
    turnId: 'turn-done',
    createdAt: '2026-12-22T00:00:10.000Z',
  };
  const base: DaemonState = {
    ...createInitialDaemonState(),
    messagesByScope: { [scopeKey]: [persistedMsg] },
  };
  const staleRunningTurn = makeTurn({ turnId: 'turn-done', snapshotSeq: 28, textBuffer: 'Partial' });

  const afterRest = reconcileConversationActiveTurns(base, 'conv-1', [staleRunningTurn]);
  assert.equal(afterRest.activeTurnsByScope[scopeKey], undefined);

  const afterSse = applyActiveTurnsSnapshot(base, [staleRunningTurn]);
  assert.equal(afterSse.activeTurnsByScope[scopeKey], undefined);
});

test('bootstrap + focusSync + SSE active_turns/replay flow yields zero duplicate segments and handles DB seq regression', async (t) => {
  const prevStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  const storage = createMemoryStorage();
  const baseUrl = 'http://127.0.0.1:4310';
  Object.defineProperty(globalThis, 'localStorage', { value: storage, configurable: true });
  writeStoredSeq(baseUrl, 10);

  const conv = makeConv('conv-boot');
  const sources: MockSseSource[] = [];
  let healthSeq = 25;
  let restSnapshot: ActivePartnerTurn = makeTurn({
    conversationId: 'conv-boot',
    turnId: 'turn-boot',
    snapshotSeq: 25,
    thinkingBuffer: 'Plan',
    textBuffer: 'Step 1',
    toolCalls: { 'tc-1': makeToolCall('tc-1') },
    toolCallOrder: ['tc-1'],
    segments: [
      { kind: 'thinking', text: 'Plan', startedAt: '2026-12-22T00:00:01Z', updatedAt: '2026-12-22T00:00:02Z' },
      { kind: 'tools', callIds: ['tc-1'], startedAt: '2026-12-22T00:00:03Z', updatedAt: '2026-12-22T00:00:04Z' },
      { kind: 'text', text: 'Step 1', startedAt: '2026-12-22T00:00:05Z', updatedAt: '2026-12-22T00:00:06Z' },
    ],
  });

  const client = {
    baseUrl,
    buildEventsUrl: (afterSeq = 0) => `${baseUrl}/api/events?afterSeq=${afterSeq}`,
    getHealth: async () => ({ ok: true, keepDaemonAlive: true, activeSessions: 1, latestSeq: healthSeq, partnerCount: 1 }),
    listPartners: async () => [],
    listConversations: async () => [conv],
    listPendingPermissions: async () => [],
    listRoutines: async () => [],
    listThreads: async () => [],
    listTaskHandoffs: async () => [],
    listMessagesPage: async () => ({ messages: [], hasMore: false, oldestRowId: null, newestRowId: null }),
    listMessages: async () => [],
    getConversation: async () => ({ ...conv, pendingPermissions: [], activeTurns: [restSnapshot] }),
    scanImports: async () => [],
  } as unknown as DaemonApiClient;

  const store = createDaemonStore({
    initialBaseUrl: baseUrl,
    createClient: () => client,
    createEventSource: (url) => {
      const es = new MockSseSource(url);
      sources.push(es);
      return es;
    },
  });

  t.after(() => {
    store.disconnectSse();
    if (prevStorage) Object.defineProperty(globalThis, 'localStorage', prevStorage);
    else Reflect.deleteProperty(globalThis, 'localStorage');
  });

  await store.bootstrap();
  assert.equal(sources.length, 1);
  assert.ok(sources[0].url.includes('afterSeq=10'));
  sources[0].emitOpen();

  // Server emits active_turns (snapshotSeq: 26) followed by replayed turn_events (seq 11..26) and live event (seq 27).
  const sseTurn = { ...restSnapshot, snapshotSeq: 26 };
  sources[0].emit('active_turns', { turns: [sseTurn] });
  const evBase = { seq: 11, sessionId: 'ds-1', turnId: 'turn-boot', partnerId: 'alpha', timestamp: '2026-12-22T00:00:01Z' };
  sources[0].emit('turn_event', makeTurnEnv(11, { ...evBase, seq: 11, kind: 'turn_started', promptText: 'hi' }, 'conv-boot'));
  sources[0].emit('turn_event', makeTurnEnv(12, { ...evBase, seq: 12, kind: 'thinking_delta', delta: 'Plan' }, 'conv-boot'));
  sources[0].emit('turn_event', makeTurnEnv(15, { ...evBase, seq: 15, kind: 'tool_call', call: makeToolCall('tc-1') }, 'conv-boot'));
  sources[0].emit('turn_event', makeTurnEnv(26, { ...evBase, seq: 26, kind: 'text_delta', delta: 'Step 1' }, 'conv-boot'));
  sources[0].emit('turn_event', makeTurnEnv(27, { ...evBase, seq: 27, kind: 'text_delta', delta: ' Step 2', timestamp: '2026-12-22T00:00:07Z' }, 'conv-boot'));

  const scopeKey = toScopeKey('conv-boot', null);
  const turn = store.getState().activeTurnsByScope[scopeKey]?.alpha;
  assert.ok(turn);
  assert.equal(turn.thinkingBuffer, 'Plan');
  assert.equal(turn.textBuffer, 'Step 1 Step 2');
  assert.equal(turn.segments?.length, 3);
  assert.equal(turn.snapshotSeq, 26);
  assert.equal(turn.lastEventSeq, 27);

  // Focus sync returning a stale REST snapshot (snapshotSeq=25 < lastEventSeq=27) must not lose live Step 2.
  let syncedState = store.getState();
  const focusSync = createFocusTurnsSync({
    client,
    getState: () => syncedState,
    setState: (updater) => { syncedState = updater(syncedState); },
  });
  assert.equal(await focusSync.trigger(), true);
  assert.equal(syncedState.activeTurnsByScope[scopeKey]?.alpha?.textBuffer, 'Step 1 Step 2');
  assert.equal(syncedState.activeTurnsByScope[scopeKey]?.alpha?.lastEventSeq, 27);

  // Daemon DB seq regression on next bootstrap clears stale activeTurnsByScope and resets cursor to 0.
  healthSeq = 2;
  restSnapshot = makeTurn({ conversationId: 'conv-boot', turnId: 'turn-new-daemon', snapshotSeq: 2, textBuffer: 'Fresh' });
  await store.bootstrap();
  assert.equal(sources.length, 2);
  assert.ok(sources[1].url.includes('afterSeq=0'));
  assert.equal(store.getState().activeTurnsByScope[scopeKey]?.alpha?.turnId, 'turn-new-daemon');
});

test('AST & line-count guard: modified and created source files stay <= 500 lines and functions <= 50 lines', () => {
  const files = [
    'packages/web-ui/src/types/index.ts',
    'packages/web-ui/src/store/daemonState.ts',
    'packages/web-ui/src/store/turnSegments.ts',
    'packages/web-ui/src/store/activeTurnsReconcile.ts',
    'packages/web-ui/src/store/daemonSse.ts',
    'packages/web-ui/src/store/turnEventSeqGuard.ts',
  ];
  for (const relPath of files) {
    const absPath = path.join(REPO_ROOT, relPath);
    const content = fs.readFileSync(absPath, 'utf8');
    const lineCount = content.split(/\r?\n/).length;
    assert.ok(lineCount <= 500, `${relPath} lineCount=${lineCount} exceeds 500`);

    const sf = ts.createSourceFile(absPath, content, ts.ScriptTarget.Latest, true);
    const visit = (node: ts.Node): void => {
      if (ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node)) {
        const start = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line;
        const end = sf.getLineAndCharacterOfPosition(node.getEnd()).line;
        const fnLen = end - start + 1;
        assert.ok(fnLen <= 50, `${relPath} function at L${start + 1} has ${fnLen} lines (> 50)`);
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
});
