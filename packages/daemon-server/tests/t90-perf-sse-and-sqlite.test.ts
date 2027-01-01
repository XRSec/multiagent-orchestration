/**
 * Purpose: Track T90 verification suite for daemon server-side SSE delta coalescing, tool preview bounding, and SQLite pragmas/transactions.
 * Context: Tests sse-delta-coalescer.ts, sse-hub.ts, sqlite-maintenance.ts, schema.ts, sqlite-store.ts, turn-snapshot-store.ts, and usage SQLite readers.
 * Exports/Usage: Executed via `node --test tests/t90-perf-sse-and-sqlite.test.ts`.
 * Prerequisites: Node >= 22.18.0 (built-in node:sqlite, node:test, node:assert/strict).
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { EventEmitter } from 'node:events';
import type { IncomingMessage, ServerResponse } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { NormalizedTurnEvent } from '@multiagent/agent-bridge/contracts';
import type { DaemonServiceFacade, DaemonStreamEnvelope } from '../src/contracts.ts';
import { DaemonSqliteStore } from '../src/db/sqlite-store.ts';
import { TurnSnapshotStore } from '../src/db/turn-snapshot-store.ts';
import { createSseDeltaCoalescer, truncateToolCallOutputPreview } from '../src/http/sse-delta-coalescer.ts';
import { createSseHub } from '../src/http/sse-hub.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const SRC_ROOT = path.resolve(__dirname, '../src');
const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeTurnEnv(seq: number, event: Record<string, unknown> & { kind: NormalizedTurnEvent['kind'] }): DaemonStreamEnvelope {
  return {
    seq,
    conversationId: 'conv-t90',
    threadId: null,
    timestamp: `2026-12-10T12:00:${String(seq).padStart(2, '0')}.000Z`,
    payload: {
      type: 'turn_event',
      daemonSessionId: 'ds-t90',
      event: {
        seq,
        sessionId: 'ds-t90',
        turnId: 'turn-t90',
        partnerId: 'lead-orchestrator',
        timestamp: `2026-12-10T12:00:${String(seq).padStart(2, '0')}.000Z`,
        ...event,
      } as unknown as NormalizedTurnEvent,
    },
  };
}

describe('T90.6 Daemon SSE delta coalescer & tool output guard', () => {
  it('coalesces consecutive deltas within 24ms window and flushes strictly before non-delta events', async () => {
    const flushed: DaemonStreamEnvelope[][] = [];
    const coalescer = createSseDeltaCoalescer({
      coalesceMs: 25,
      onFlush: (batch) => flushed.push([...batch]),
    });

    coalescer.enqueue(makeTurnEnv(1, { kind: 'thinking_delta', delta: 'A' }));
    coalescer.enqueue(makeTurnEnv(2, { kind: 'thinking_delta', delta: 'B' }));
    coalescer.enqueue(makeTurnEnv(3, { kind: 'text_delta', delta: 'Hello ' }));
    coalescer.enqueue(makeTurnEnv(4, { kind: 'text_delta', delta: 'world!' }));
    assert.equal(flushed.length, 0);
    assert.equal(coalescer.pendingCount(), 2, 'Expected 1 coalesced thinking_delta + 1 coalesced text_delta');

    // Non-delta event must flush pending coalesced deltas strictly before itself
    coalescer.enqueue(makeTurnEnv(5, { kind: 'turn_completed', stopReason: 'end_turn' }));
    assert.equal(flushed.length, 2);
    assert.equal(flushed[0].length, 2);
    const ev0 = flushed[0][0].payload.type === 'turn_event' ? flushed[0][0].payload.event : null;
    const ev1 = flushed[0][1].payload.type === 'turn_event' ? flushed[0][1].payload.event : null;
    assert.equal(ev0?.kind, 'thinking_delta');
    assert.equal((ev0 as { delta: string }).delta, 'AB');
    assert.equal(ev1?.kind, 'text_delta');
    assert.equal((ev1 as { delta: string }).delta, 'Hello world!');
    assert.equal(flushed[1][0].seq, 5);

    // Timer-driven flush after coalesceMs
    coalescer.enqueue(makeTurnEnv(6, { kind: 'text_delta', delta: 'Part1-' }));
    coalescer.enqueue(makeTurnEnv(7, { kind: 'text_delta', delta: 'Part2' }));
    await new Promise((r) => setTimeout(r, 45));
    assert.equal(flushed.length, 3);
    const ev2 = flushed[2][0].payload.type === 'turn_event' ? flushed[2][0].payload.event : null;
    assert.equal((ev2 as { delta: string }).delta, 'Part1-Part2');
    coalescer.dispose();
  });

  it('truncates oversized tool outputs on stream envelopes and streams coalesced chunks via createSseHub', async () => {
    const oversizedCall = truncateToolCallOutputPreview(
      {
        toolCallId: 'tc-big',
        canonicalName: 'bash',
        kind: 'native',
        toolName: 'bash',
        arguments: {},
        status: 'completed',
        output: 'Z'.repeat(20_000),
      },
      1024,
    );
    assert.equal(typeof oversizedCall.output, 'string');
    assert.ok((oversizedCall.output as string).length < 1100);
    assert.match(oversizedCall.output as string, /truncated 18976 chars/);

    const hub = createSseHub({ keepaliveMs: 0, deltaCoalesceMs: 20, maxToolOutputPreviewChars: 512 });
    const req = new EventEmitter() as unknown as IncomingMessage;
    req.headers = {};
    const chunks: string[] = [];
    const resEmitter = new EventEmitter();
    const res = Object.assign(resEmitter, {
      statusCode: 0,
      writableEnded: false,
      destroyed: false,
      setHeader: () => undefined,
      flushHeaders: () => undefined,
      write: (chunk: string) => { chunks.push(chunk); return true; },
      end: () => { (res as { writableEnded: boolean }).writableEnded = true; },
    }) as unknown as ServerResponse;

    const listeners: Array<(env: DaemonStreamEnvelope) => void> = [];
    const facade = {
      listPendingPermissions: () => [],
      subscribeStream: (listener: (env: DaemonStreamEnvelope) => void) => {
        listeners.push(listener);
        return () => {
          const idx = listeners.indexOf(listener);
          if (idx >= 0) listeners.splice(idx, 1);
        };
      },
    } as unknown as DaemonServiceFacade;

    hub.handleStreamRequest(req, res, facade, new URLSearchParams('afterSeq=0'));
    assert.equal(hub.getActiveClientCount(), 1);
    assert.equal(listeners.length, 1);

    listeners[0](makeTurnEnv(10, { kind: 'text_delta', delta: 'Hi ' }));
    listeners[0](makeTurnEnv(11, { kind: 'text_delta', delta: 'there' }));
    await new Promise((r) => setTimeout(r, 40));

    const dataChunks = chunks.filter((c) => c.includes('event: turn_event'));
    assert.equal(dataChunks.length, 1, 'Expected 2 deltas coalesced into 1 SSE event frame');
    assert.match(dataChunks[0], /Hi there/);

    hub.closeAllClients();
    assert.equal(hub.getActiveClientCount(), 0);
  });

  it('records active_turns snapshotSeq and skips redundant replayed turn_events <= snapshotSeq', () => {
    const hub = createSseHub({ keepaliveMs: 0, deltaCoalesceMs: 0 });
    const req = new EventEmitter() as unknown as IncomingMessage;
    req.headers = {};
    const chunks: string[] = [];
    const res = Object.assign(new EventEmitter(), {
      statusCode: 0,
      writableEnded: false,
      destroyed: false,
      setHeader: () => undefined,
      flushHeaders: () => undefined,
      write: (chunk: string) => { chunks.push(chunk); return true; },
      end: () => { (res as { writableEnded: boolean }).writableEnded = true; },
    }) as unknown as ServerResponse;

    const facade = {
      listPendingPermissions: () => [],
      listActiveTurns: () => [{
        daemonSessionId: 'ds-t90',
        turnId: 'turn-t90',
        partnerId: 'lead-orchestrator',
        conversationId: 'conv-t90',
        threadId: null,
        status: 'running' as const,
        textBuffer: 'Buffered',
        thinkingBuffer: '',
        toolCalls: {},
        toolCallOrder: [],
        startedAt: '2026-12-10T12:00:00.000Z',
        updatedAt: '2026-12-10T12:00:05.000Z',
        snapshotSeq: 5,
      }],
      subscribeStream: (listener: (env: DaemonStreamEnvelope) => void) => {
        listener({ ...makeTurnEnv(4, { kind: 'text_delta', delta: 'Buffered' }), isReplay: true });
        listener({ ...makeTurnEnv(5, { kind: 'text_delta', delta: '!' }), isReplay: true });
        listener({
          seq: 5,
          conversationId: 'conv-t90',
          threadId: null,
          timestamp: '2026-12-10T12:00:05.000Z',
          isReplay: true,
          payload: { type: 'queue_updated', conversationId: 'conv-t90', threadId: null, items: [] },
        });
        listener(makeTurnEnv(6, { kind: 'text_delta', delta: ' Live' }));
        return () => {};
      },
    } as unknown as DaemonServiceFacade;

    hub.handleStreamRequest(req, res, facade, new URLSearchParams('afterSeq=0'));
    const raw = chunks.join('');
    assert.match(raw, /event: active_turns\ndata: .*"snapshotSeq":5/);
    assert.match(raw, /event: queue_updated/);
    assert.equal(raw.includes('Buffered'), true);
    assert.equal(raw.includes('id: 4\nevent: turn_event'), false);
    assert.equal(raw.includes('id: 5\nevent: turn_event'), false);
    assert.equal(raw.includes('id: 6\nevent: turn_event'), true);
    hub.closeAllClients();
  });
});

describe('T90.7 SQLite pragma hardening, checkpointing, BEGIN IMMEDIATE, and usage busy_timeout', () => {
  it('configures WAL, synchronous=NORMAL, busy_timeout=5000, cache_size=-16000, temp_store=MEMORY and supports checkpointAndShrink', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mbot-t90-sqlite-'));
    tempDirs.push(dir);
    const dbPath = path.join(dir, 'daemon.sqlite');
    const store = new DaemonSqliteStore(dbPath);
    try {
      const journalMode = (store.db.prepare('PRAGMA journal_mode;').get() as { journal_mode: string }).journal_mode;
      const syncMode = (store.db.prepare('PRAGMA synchronous;').get() as { synchronous: number }).synchronous;
      const busyTimeout = (store.db.prepare('PRAGMA busy_timeout;').get() as { timeout: number }).timeout;
      const cacheSize = (store.db.prepare('PRAGMA cache_size;').get() as { cache_size: number }).cache_size;
      const tempStore = (store.db.prepare('PRAGMA temp_store;').get() as { temp_store: number }).temp_store;

      assert.equal(journalMode.toLowerCase(), 'wal');
      assert.equal(syncMode, 1);
      assert.equal(busyTimeout, 5000);
      assert.equal(cacheSize, -16000);
      assert.equal(tempStore, 2);

      store.appendStreamEvent({
        conversationId: 'c1',
        payload: { type: 'partner_skipped', partnerId: 'p1', reason: 'not_mentioned' },
      });
      const ckpt = store.checkpointAndShrink('TRUNCATE');
      assert.ok(ckpt !== null);
      assert.equal(ckpt.busy, 0);

      // Verify TurnSnapshotStore multi-step truncate/fork wraps in BEGIN IMMEDIATE safely
      const snaps = new TurnSnapshotStore(store.db);
      const res = snaps.truncateConversationAtMessage({
        conversationId: 'c1',
        threadId: null,
        targetRowId: 1,
        includeTarget: true,
      });
      assert.deepEqual(res, { removedMessages: [], removedMessageIds: [] });
    } finally {
      store.close();
    }
  });

  it('unifies busy_timeout = 5000 across usage SQLite readers', () => {
    const agyReader = fs.readFileSync(path.join(SRC_ROOT, 'usage/agy-usage-reader.ts'), 'utf8');
    const partnerAttr = fs.readFileSync(path.join(SRC_ROOT, 'usage/usage-partner-attribution.ts'), 'utf8');

    assert.match(agyReader, /PRAGMA busy_timeout = 5000/);
    assert.equal(/PRAGMA busy_timeout = 100\b/.test(agyReader), false);
    assert.match(partnerAttr, /PRAGMA busy_timeout = 5000/);
    assert.equal(/PRAGMA busy_timeout = 100\b/.test(partnerAttr), false);
  });
});
