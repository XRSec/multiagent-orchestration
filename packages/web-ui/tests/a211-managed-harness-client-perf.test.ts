/**
 * Purpose: Unit & store tests for A-211 client-side defensive shedding, hydrated detail preservation, lazy hydration, and debounced SSE storage.
 * Context: Verifies immediate mobile/LAN relief even against un-restarted daemons and smooth live Subagent viewing.
 * Exports/Usage: Executed via `node --test --test-timeout=30000 packages/web-ui/tests/a211-managed-harness-client-perf.test.ts`.
 * Prerequisites: Node >= 22.18.0, node:test, node:assert/strict.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { fetchManagedHarnessRun, listConversationManagedHarnesses } from '../src/api/managedHarnessesClient.ts';
import { applyStreamEnvelope, createInitialDaemonState } from '../src/store/daemonState.ts';
import { createDaemonStore } from '../src/store/daemonStore.ts';
import {
  applyManagedHarnessesSnapshot,
  compactManagedRunForStore,
  createDebouncedSseStorage,
  createManagedSseCommitThrottler,
  setConversationManagedHarnesses,
  upsertHydratedManagedHarnessRun,
  upsertManagedHarnessRun,
} from '../src/store/managedHarnessState.ts';
import type { DaemonStreamEnvelope, ManagedHarnessRunRecord } from '../src/types/index.ts';

function makeBulkyRun(runId: string, overrides: Partial<ManagedHarnessRunRecord> = {}): ManagedHarnessRunRecord {
  const toolCalls = Array.from({ length: 50 }, (_, i) => ({
    toolCallId: `${runId}-tc-${i}`,
    toolName: 'Read',
    canonicalName: 'native/Read',
    kind: 'native' as const,
    arguments: { file_path: `src/f-${i}.ts`, blob: 'A'.repeat(500) },
    status: 'completed' as const,
    summary: `Read src/f-${i}.ts`,
    output: 'B'.repeat(4000),
  }));
  return {
    runId,
    parentConversationId: 'conv-1',
    parentThreadId: null,
    parentPartnerId: 'lead',
    daemonSessionId: `ds-${runId}`,
    externalSessionId: `ext-${runId}`,
    harness: 'claude-code',
    role: 'reviewer',
    title: `Run ${runId}`,
    cwd: '/repo',
    requestedModel: null,
    resolvedModel: 'claude-sonnet-4-6',
    modelSource: 'partner-passive',
    effortLevel: 'high',
    permissionMode: 'bypass',
    status: 'completed',
    brokerManaged: true,
    prompt: 'P'.repeat(2000),
    thinkingBuffer: 'T'.repeat(8000),
    textBuffer: 'O'.repeat(8000),
    toolCalls,
    segments: [{ kind: 'text', text: 'S'.repeat(6000), startedAt: '2026-12-31T00:00:00.000Z', updatedAt: '2026-12-31T00:01:00.000Z' }],
    finalOutput: 'F'.repeat(8000),
    errorMessage: null,
    contextTokens: 3200,
    startedAt: '2026-12-31T00:00:00.000Z',
    updatedAt: '2026-12-31T00:01:00.000Z',
    completedAt: '2026-12-31T00:01:00.000Z',
    durationMs: 60_000,
    ...overrides,
  };
}

describe('A-211 web-ui defensive memory shedding, lazy hydration, and debounced SSE storage', () => {
  it('requests ?summary=1&limit=80 on listConversationManagedHarnesses and full detail on fetchManagedHarnessRun', async () => {
    const urls: string[] = [];
    const fakeFetch = (async (input: string | URL | Request) => {
      urls.push(String(input));
      if (String(input).includes('/api/managed-harnesses/')) {
        return new Response(JSON.stringify({ ok: true, data: { run: makeBulkyRun('r-1') } }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true, data: { runs: [] } }), { status: 200 });
    }) as typeof globalThis.fetch;

    await listConversationManagedHarnesses('http://127.0.0.1:4310', 'conv-1', undefined, fakeFetch);
    await fetchManagedHarnessRun('http://127.0.0.1:4310', 'r-1', undefined, fakeFetch);

    assert.equal(urls[0], 'http://127.0.0.1:4310/api/conversations/conv-1/managed-harnesses?summary=1&limit=80');
    assert.equal(urls[1], 'http://127.0.0.1:4310/api/managed-harnesses/r-1');
  });

  it('defensively sheds bulky old-daemon payloads, caps finished runs at 60, and preserves hydrated open runs on slim SSE', () => {
    const bulky = makeBulkyRun('r-old', { status: 'running', completedAt: null, durationMs: null, finalOutput: null });
    const compacted = compactManagedRunForStore(bulky);
    assert.equal(compacted.detailsOmitted, true);
    assert.equal(compacted.toolCallCount, 50);
    assert.equal(compacted.thinkingBuffer, '');
    assert.equal(compacted.segments, undefined);
    assert.ok(compacted.toolCalls.length <= 1);
    assert.deepEqual(compacted.toolCalls[0]?.arguments, {});
    assert.equal(compacted.toolCalls[0]?.output, undefined);
    assert.ok(compacted.textBuffer.length <= 2048);
    assert.ok(compacted.prompt.length <= 512);

    // Cap completed runs at 60 while keeping all running runs
    const manyRuns: ManagedHarnessRunRecord[] = [
      makeBulkyRun('run-live-1', { status: 'running', startedAt: '2026-12-31T02:00:00.000Z', completedAt: null, durationMs: null }),
      makeBulkyRun('run-live-2', { status: 'running', startedAt: '2026-12-31T02:01:00.000Z', completedAt: null, durationMs: null }),
      ...Array.from({ length: 75 }, (_, i) => makeBulkyRun(`run-done-${i}`, {
        startedAt: `2026-12-31T00:${String(Math.floor(i / 2)).padStart(2, '0')}:${String((i % 2) * 30).padStart(2, '0')}.000Z`,
      })),
    ];
    let state = setConversationManagedHarnesses(createInitialDaemonState(), 'conv-1', manyRuns);
    const stored = state.managedHarnessesByConv['conv-1'] ?? [];
    assert.equal(stored.length, 62);
    assert.equal(stored.filter((r) => r.status === 'running').length, 2);

    // Hydrate an open run and verify slim SSE update preserves hydrated toolCalls/thinkingBuffer/segments
    state = {
      ...state,
      openSubagentPanes: [{
        paneId: 'managed:run-live-1', conversationId: 'conv-1', threadId: null,
        rootToolCallId: 'run-live-1', pathToolCallIds: ['run-live-1'], depth: 1, roleLabel: 'reviewer', managedRunId: 'run-live-1',
      }],
    };
    state = upsertHydratedManagedHarnessRun(state, makeBulkyRun('run-live-1', { status: 'running', startedAt: '2026-12-31T02:00:00.000Z', completedAt: null, durationMs: null }));
    const hydrated = state.managedHarnessesByConv['conv-1']?.find((r) => r.runId === 'run-live-1');
    assert.equal(hydrated?.detailsOmitted, false);
    assert.equal(hydrated?.toolCalls.length, 50);

    const slimSseUpdate = makeBulkyRun('run-live-1', {
      status: 'completed',
      thinkingBuffer: '',
      textBuffer: '',
      toolCalls: [],
      segments: undefined,
      finalOutput: 'Done',
      detailsOmitted: true,
      toolCallCount: 51,
      latestToolName: 'Edit',
      latestToolSummary: 'Edit file',
      contextTokens: 9000,
    });
    state = upsertManagedHarnessRun(state, slimSseUpdate);
    const afterSlim = state.managedHarnessesByConv['conv-1']?.find((r) => r.runId === 'run-live-1');
    assert.equal(afterSlim?.status, 'completed');
    assert.equal(afterSlim?.contextTokens, 9000);
    assert.equal(afterSlim?.toolCallCount, 51);
    assert.equal(afterSlim?.toolCalls.length, 50);
    assert.equal(afterSlim?.thinkingBuffer.length, 8000);

    // Snapshot also sheds bulky payloads
    const snapState = applyManagedHarnessesSnapshot(createInitialDaemonState(), [makeBulkyRun('r-snap')]);
    assert.equal(snapState.managedHarnessesByConv['conv-1']?.[0]?.detailsOmitted, true);
    assert.equal(snapState.managedHarnessesByConv['conv-1']?.[0]?.thinkingBuffer, '');
  });

  it('daemonStore.hydrateManagedHarnessRun fetches full detail and deduplicates concurrent requests', async (t) => {
    let detailCalls = 0;
    let releaseFetch!: () => void;
    const gate = new Promise<void>((r) => { releaseFetch = r; });

    const jsonOk = (data: unknown) => new Response(JSON.stringify({ ok: true, data }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    const fakeFetch = (async (input: string | URL | Request) => {
      const p = new URL(String(input)).pathname;
      if (p === '/api/health') return jsonOk({ ok: true, keepDaemonAlive: true, activeSessions: 0, latestSeq: 1, partnerCount: 0 });
      if (p === '/api/partners' || p === '/api/conversations' || p === '/api/permissions/pending' || p === '/api/routines') return jsonOk([]);
      if (p === '/api/managed-harnesses/r-lazy') {
        detailCalls += 1;
        await gate;
        return jsonOk({ run: makeBulkyRun('r-lazy') });
      }
      return jsonOk({});
    }) as typeof globalThis.fetch;

    const origFetch = globalThis.fetch;
    globalThis.fetch = fakeFetch;
    t.after(() => { globalThis.fetch = origFetch; });

    const store = createDaemonStore({
      initialBaseUrl: 'http://127.0.0.1:4310',
      fetch: fakeFetch,
      createEventSource: () => ({ readyState: 1, onopen: null, onerror: null, addEventListener: () => {}, close: () => {} }),
    });
    t.after(() => store.disconnectSse());

    // Pre-seed slim run via SSE envelope
    store.connectSse(0);
    const p1 = store.hydrateManagedHarnessRun('r-lazy');
    const p2 = store.hydrateManagedHarnessRun('r-lazy');
    releaseFetch();
    const [r1, r2] = await Promise.all([p1, p2]);
    assert.equal(detailCalls, 1);
    assert.equal(r1?.toolCalls.length, 50);
    assert.equal(r2?.runId, 'r-lazy');
    const inStore = store.getState().managedHarnessesByConv['conv-1']?.find((r) => r.runId === 'r-lazy');
    assert.equal(inStore?.detailsOmitted, false);
    assert.equal(inStore?.toolCalls.length, 50);
  });

  it('debounces SSE localStorage writes and throttles non-open managed_harness_updated commits', () => {
    const seqWrites: Array<[string, number]> = [];
    const readWrites: Array<Record<string, number>> = [];
    const scheduled: Array<() => void> = [];
    const storage = createDebouncedSseStorage({
      debounceMs: 500,
      scheduleTimeout: (fn) => { scheduled.push(fn); return scheduled.length as unknown as ReturnType<typeof setTimeout>; },
      clearTimeoutFn: () => {},
      writeSeq: (u, s) => seqWrites.push([u, s]),
      writeLastRead: (m) => readWrites.push(m),
    });

    for (let i = 1; i <= 20; i += 1) {
      storage.scheduleSeq('http://127.0.0.1:4310', i);
      storage.scheduleLastRead({ 'conv-1': i });
    }
    assert.equal(seqWrites.length, 0);
    assert.equal(readWrites.length, 0);
    assert.equal(scheduled.length, 1);

    scheduled[0]!();
    assert.deepEqual(seqWrites, [['http://127.0.0.1:4310', 20]]);
    assert.deepEqual(readWrites, [{ 'conv-1': 20 }]);

    // Leading + trailing throttle for non-open running managed_harness_updated
    const committed: DaemonStreamEnvelope[] = [];
    const throttleTimers: Array<() => void> = [];
    const state = createInitialDaemonState();
    const throttler = createManagedSseCommitThrottler({
      throttleMs: 250,
      getState: () => state,
      scheduleTimeout: (fn) => { throttleTimers.push(fn); return throttleTimers.length as unknown as ReturnType<typeof setTimeout>; },
      clearTimeoutFn: () => {},
      onCommit: (env) => committed.push(env),
    });

    const mkEnv = (seq: number, status: 'running' | 'completed' = 'running'): DaemonStreamEnvelope => ({
      seq,
      conversationId: 'conv-1',
      timestamp: '2026-12-31T00:00:00.000Z',
      payload: { type: 'managed_harness_updated', run: makeBulkyRun('r-bg', { status, contextTokens: seq * 100 }) },
    });

    throttler.enqueue(mkEnv(1, 'running')); // leading immediate
    throttler.enqueue(mkEnv(2, 'running')); // buffered
    throttler.enqueue(mkEnv(3, 'running')); // overwrites buffer
    assert.equal(committed.length, 1);
    assert.equal(committed[0]?.seq, 1);

    throttleTimers[0]!(); // trailing flush
    assert.equal(committed.length, 2);
    assert.equal(committed[1]?.seq, 3);

    throttler.enqueue(mkEnv(4, 'completed')); // terminal immediate
    assert.equal(committed.length, 3);
    assert.equal(committed[2]?.seq, 4);

    // Ensure applyStreamEnvelope still routes managed_harness_updated safely
    const nextState = applyStreamEnvelope(state, mkEnv(5, 'completed'));
    assert.equal(nextState.managedHarnessesByConv['conv-1']?.[0]?.runId, 'r-bg');
  });
});
