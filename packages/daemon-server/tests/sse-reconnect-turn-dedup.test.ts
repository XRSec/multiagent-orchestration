/**
 * Purpose: Unit and end-to-end verification for SSE turn snapshotSeq injection and replay deduplication.
 * Context: Tests turn-trajectory.ts, sse-hub.ts, daemon-http-server.ts GET /api/conversations/:id, and ConversationCoordinator.
 * Exports/Usage: Executed via `node --test --test-timeout=60000 packages/daemon-server/tests/sse-reconnect-turn-dedup.test.ts`.
 * Prerequisites: Node >= 22.18.0, @multiagent/agent-bridge/contracts, and ../src/index.ts.
 */
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import type {
  HarnessAdapter,
  HarnessSessionHandle,
  NormalizedTurnEvent,
  OpenPartnerSessionRequest,
} from '@multiagent/agent-bridge/contracts';
import {
  createMbotDaemon,
  createSseHub,
  type ActivePartnerTurnSnapshot,
  type DaemonServiceFacade,
  type DaemonStreamEnvelope,
  type PermissionTicketRecord,
} from '../src/index.ts';
import {
  buildActiveTurnSnapshots,
  createActiveTurnTracker,
  withActiveTurnSnapshotSeq,
} from '../src/orchestrator/turn-trajectory.ts';
import { resolveActiveTurnsSnapshot } from '../src/http/sse-hub.ts';

type TurnEventInput<T = NormalizedTurnEvent> = T extends unknown ? Omit<T, 'seq'> : never;
interface ParsedSseEvent {
  id?: string;
  event: string;
  data: unknown;
}

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

function createMockSseTransport() {
  const req = new EventEmitter() as unknown as IncomingMessage;
  req.headers = {};
  const chunks: string[] = [];
  const res = Object.assign(new EventEmitter(), {
    statusCode: 0,
    writableEnded: false,
    destroyed: false,
    setHeader: () => undefined,
    flushHeaders: () => undefined,
    write: (chunk: string) => {
      chunks.push(chunk);
      return true;
    },
    end: () => {
      (res as { writableEnded: boolean }).writableEnded = true;
    },
  }) as unknown as ServerResponse;
  return { req, res, chunks };
}

function parseWrittenFrames(chunks: readonly string[]): ParsedSseEvent[] {
  const raw = chunks.join('');
  const frames: ParsedSseEvent[] = [];
  for (const block of raw.split('\n\n')) {
    const lines = block.split('\n').filter((l) => !l.startsWith(':') && l.trim().length > 0);
    if (lines.length === 0) continue;
    let id: string | undefined;
    let event = 'message';
    const dataLines: string[] = [];
    for (const line of lines) {
      if (line.startsWith('id: ')) id = line.slice(4).trim();
      else if (line.startsWith('event: ')) event = line.slice(7).trim();
      else if (line.startsWith('data: ')) dataLines.push(line.slice(6));
    }
    if (dataLines.length > 0) {
      frames.push({ id, event, data: JSON.parse(dataLines.join('\n')) as unknown });
    }
  }
  return frames;
}

function makeTurnEnvelope(
  seq: number,
  turnId: string,
  event: Record<string, unknown> & { kind: NormalizedTurnEvent['kind'] },
  isReplay?: boolean,
): DaemonStreamEnvelope {
  return {
    seq,
    conversationId: 'conv-dedup',
    threadId: null,
    timestamp: `2026-12-22T04:00:${String(seq).padStart(2, '0')}.000Z`,
    ...(isReplay !== undefined ? { isReplay } : {}),
    payload: {
      type: 'turn_event',
      daemonSessionId: 'ds-1',
      event: {
        seq,
        sessionId: 'ds-1',
        turnId,
        partnerId: 'worker-alpha',
        timestamp: `2026-12-22T04:00:${String(seq).padStart(2, '0')}.000Z`,
        ...event,
      } as unknown as NormalizedTurnEvent,
    },
  };
}

function createSandbox(): { workspaceRoot: string; partnersRootDir: string; dbPath: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mbot-sse-dedup-'));
  tempDirs.push(root);
  const partnersRootDir = path.join(root, 'partners');
  const partnerDir = path.join(partnersRootDir, 'worker-alpha');
  fs.mkdirSync(partnerDir, { recursive: true });
  fs.writeFileSync(
    path.join(partnerDir, 'manifest.json'),
    JSON.stringify({
      id: 'worker-alpha',
      name: 'Worker Alpha',
      description: 'SSE dedup test worker',
      modelTier: 'flash',
      nativeTools: ['bash'],
      skills: [],
      mcpServers: [],
    }),
  );
  fs.writeFileSync(path.join(partnerDir, 'SOUL.md'), 'Execute tasks reliably.\n');
  return { workspaceRoot: root, partnersRootDir, dbPath: path.join(root, 'daemon.sqlite') };
}

function createMidTurnPermissionRig() {
  let seqSeed = 0;
  const adapter: HarnessAdapter = {
    id: 'agy',
    async openSession(request: OpenPartnerSessionRequest): Promise<HarnessSessionHandle> {
      seqSeed += 1;
      const sessionId = `dedup_sess_${seqSeed}`;
      const partnerId = request.artifact.partnerId;
      const listeners = new Set<(ev: NormalizedTurnEvent) => void>();
      let seq = 0;
      let turnSeq = 0;
      let state: 'idle' | 'running' | 'closed' = 'idle';
      let pendingResolve: ((input: { optionId?: string; cancelled?: boolean }) => void) | null = null;
      let activeTurnId = '';

      const emit = (ev: TurnEventInput) => {
        const stamped = { ...ev, seq: ++seq } as NormalizedTurnEvent;
        for (const fn of [...listeners]) fn(stamped);
      };

      return {
        sessionId,
        externalSessionId: `ext_${sessionId}`,
        partnerId,
        harness: 'agy',
        snapshot: request.artifact.snapshot,
        getState: () => ({
          sessionId,
          partnerId,
          harness: 'agy',
          cwd: request.cwd,
          state,
          activeTurnId: state === 'running' ? activeTurnId : undefined,
          latestSeq: seq,
          runtimeEpochSha256: request.artifact.snapshot.runtimeEpochSha256,
          driftDetected: false,
          updatedAt: new Date().toISOString(),
        }),
        async sendPrompt({ turnId, text }) {
          const tid = turnId ?? `turn_${++turnSeq}`;
          activeTurnId = tid;
          state = 'running';
          queueMicrotask(() => {
            if (state === 'closed') return;
            const ts = new Date().toISOString();
            emit({ kind: 'turn_started', sessionId, turnId: tid, partnerId, timestamp: ts, promptText: text });
            if (text.includes('MID_TURN_PERM')) {
              emit({ kind: 'thinking_delta', sessionId, turnId: tid, partnerId, timestamp: ts, delta: 'Thinking... ' });
              emit({ kind: 'text_delta', sessionId, turnId: tid, partnerId, timestamp: ts, delta: 'Part 1 ' });
              const reqId = `perm_${tid}`;
              emit({
                kind: 'permission_requested',
                sessionId,
                turnId: tid,
                partnerId,
                timestamp: ts,
                requestId: reqId,
                toolName: 'bash',
                summary: 'Run check',
                options: [{ optionId: 'allow', name: 'Allow' }],
              });
              pendingResolve = ({ optionId, cancelled }) => {
                const now = new Date().toISOString();
                emit({
                  kind: 'permission_resolved',
                  sessionId,
                  turnId: tid,
                  partnerId,
                  timestamp: now,
                  requestId: reqId,
                  outcome: cancelled ? 'cancelled' : 'selected',
                  optionId,
                });
                emit({ kind: 'text_delta', sessionId, turnId: tid, partnerId, timestamp: now, delta: 'Part 2!' });
                state = 'idle';
                emit({ kind: 'turn_completed', sessionId, turnId: tid, partnerId, timestamp: now, stopReason: 'end_turn' });
              };
              return;
            }
            emit({ kind: 'text_delta', sessionId, turnId: tid, partnerId, timestamp: ts, delta: 'First reply.' });
            state = 'idle';
            emit({ kind: 'turn_completed', sessionId, turnId: tid, partnerId, timestamp: ts, stopReason: 'end_turn' });
          });
          return { turnId: tid };
        },
        async steer() {
          return { outcome: 'fallback_queued', reason: 'INPUT_BOUNDARY_BUSY' };
        },
        async respondPermission(input) {
          const resolve = pendingResolve;
          pendingResolve = null;
          resolve?.(input);
        },
        async updateSessionConfig() {},
        async abort() {
          pendingResolve = null;
          state = 'idle';
        },
        async close() {
          pendingResolve = null;
          state = 'closed';
          listeners.clear();
        },
        subscribe(listener) {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
      };
    },
  };
  return adapter;
}

function openSseClient(port: number, pathWithQuery: string) {
  const events: ParsedSseEvent[] = [];
  const waiters: Array<() => void> = [];
  let buffer = '';
  let reqRef: http.ClientRequest | undefined;
  let resRef: http.IncomingMessage | undefined;

  const ready = new Promise<void>((resolve, reject) => {
    reqRef = http.request({ host: '127.0.0.1', port, method: 'GET', path: pathWithQuery }, (res) => {
      resRef = res;
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => {
        buffer += chunk;
        let idx: number;
        while ((idx = buffer.indexOf('\n\n')) !== -1) {
          const parsed = parseWrittenFrames([buffer.slice(0, idx + 2)]);
          buffer = buffer.slice(idx + 2);
          for (const frame of parsed) {
            events.push(frame);
            while (waiters.length > 0) waiters.shift()!();
          }
        }
      });
      resolve();
    });
    reqRef.on('error', (err) => {
      if ((err as NodeJS.ErrnoException).code !== 'ECONNRESET') reject(err);
    });
    reqRef.end();
  });

  return {
    ready,
    events,
    async waitFor(predicate: (ev: ParsedSseEvent) => boolean, label: string): Promise<ParsedSseEvent> {
      const deadline = Date.now() + 3000;
      while (Date.now() < deadline) {
        const hit = events.find(predicate);
        if (hit) return hit;
        await new Promise<void>((resolve) => {
          const t = setTimeout(resolve, 20);
          waiters.push(() => {
            clearTimeout(t);
            resolve();
          });
        });
      }
      throw new Error(`Timed out waiting for SSE event: ${label}`);
    },
    abort() {
      resRef?.destroy();
      reqRef?.destroy();
    },
  };
}

describe('SSE turn dedup: snapshotSeq & sse-hub replay filter', () => {
  it('attaches snapshotSeq in buildActiveTurnSnapshots and withActiveTurnSnapshotSeq', () => {
    const tracker = createActiveTurnTracker({ turnId: 'turn-alpha' });
    tracker.textBuffer = 'Partial reply';
    const session = {
      conversationId: 'conv-1',
      threadId: null,
      partnerId: 'worker-alpha',
      handle: { sessionId: 'ds-alpha' },
      activeTurn: tracker,
    };

    const withoutSeq = buildActiveTurnSnapshots([session], 'conv-1');
    assert.equal(withoutSeq.length, 1);
    assert.equal(withoutSeq[0].snapshotSeq, undefined);

    const withSeq = buildActiveTurnSnapshots([session], 'conv-1', 42);
    assert.equal(withSeq.length, 1);
    assert.equal(withSeq[0].snapshotSeq, 42);

    const stamped = withActiveTurnSnapshotSeq(withoutSeq, 99);
    assert.equal(stamped[0].snapshotSeq, 99);
    assert.equal(withoutSeq[0].snapshotSeq, undefined);
  });

  it('skips redundant replayed turn_events <= snapshotSeq while preserving non-turn_event catch-up and > snapshotSeq live events', async () => {
    const hub = createSseHub({ keepaliveMs: 0, deltaCoalesceMs: 0 });
    const { req, res, chunks } = createMockSseTransport();

    const activeTurn: ActivePartnerTurnSnapshot = {
      daemonSessionId: 'ds-1',
      turnId: 'turn-active',
      partnerId: 'worker-alpha',
      conversationId: 'conv-dedup',
      threadId: null,
      status: 'running',
      textBuffer: 'Covered text',
      thinkingBuffer: 'Covered thinking',
      toolCalls: {},
      toolCallOrder: [],
      startedAt: '2026-12-22T04:00:00.000Z',
      updatedAt: '2026-12-22T04:00:10.000Z',
      snapshotSeq: 10,
    };

    const nonTurnPayloads: DaemonStreamEnvelope[] = [
      {
        seq: 4,
        conversationId: 'conv-dedup',
        threadId: null,
        timestamp: '2026-12-22T04:00:04.000Z',
        isReplay: true,
        payload: {
          type: 'message_created',
          message: {
            rowId: 1,
            id: 'msg-old',
            streamSeq: 4,
            conversationId: 'conv-dedup',
            threadId: null,
            senderKind: 'partner',
            senderId: 'worker-alpha',
            content: 'Earlier completed turn',
            mentions: [],
            turnId: 'turn-old',
            createdAt: '2026-12-22T04:00:04.000Z',
          },
        },
      },
      {
        seq: 7,
        conversationId: 'conv-dedup',
        threadId: null,
        timestamp: '2026-12-22T04:00:07.000Z',
        isReplay: true,
        payload: {
          type: 'permission_ticket',
          ticket: {
            requestId: 'perm-1',
            daemonSessionId: 'ds-1',
            conversationId: 'conv-dedup',
            threadId: null,
            partnerId: 'worker-alpha',
            toolName: 'bash',
            summary: 'Check',
            options: [{ optionId: 'allow', name: 'Allow' }],
            status: 'pending',
            createdAt: '2026-12-22T04:00:07.000Z',
          },
        },
      },
      {
        seq: 8,
        conversationId: 'conv-dedup',
        threadId: null,
        timestamp: '2026-12-22T04:00:08.000Z',
        isReplay: true,
        payload: { type: 'queue_updated', conversationId: 'conv-dedup', threadId: null, items: [] },
      },
      {
        seq: 9,
        conversationId: 'conv-dedup',
        threadId: null,
        timestamp: '2026-12-22T04:00:09.000Z',
        isReplay: true,
        payload: {
          type: 'handoff_updated',
          handoff: {
            handoffId: 'hoff-1',
            conversationId: 'conv-dedup',
            threadId: null,
            fromPartnerId: 'lead',
            toPartnerId: 'worker-alpha',
            objective: 'Check',
            deliveryMode: 'queue',
            status: 'running',
            createdAt: '2026-12-22T04:00:09.000Z',
            updatedAt: '2026-12-22T04:00:09.000Z',
          },
        },
      },
    ];

    let liveListener: ((env: DaemonStreamEnvelope) => void) | undefined;
    const facade = {
      listPendingPermissions: () => [],
      listActiveTurns: () => [activeTurn],
      subscribeStream: (listener: (env: DaemonStreamEnvelope) => void) => {
        liveListener = listener;
        // Superseded older turn events <= snapshotSeq (must be skipped)
        listener(makeTurnEnvelope(2, 'turn-old', { kind: 'turn_started', promptText: 'hi' }, true));
        listener(makeTurnEnvelope(3, 'turn-old', { kind: 'text_delta', delta: 'Earlier' }, true));
        listener(nonTurnPayloads[0]);
        // Active covered turn events <= snapshotSeq (must be skipped)
        listener(makeTurnEnvelope(5, 'turn-active', { kind: 'turn_started', promptText: 'go' }, true));
        listener(makeTurnEnvelope(6, 'turn-active', { kind: 'text_delta', delta: 'Covered text' }, true));
        listener(nonTurnPayloads[1]);
        listener(nonTurnPayloads[2]);
        listener(nonTurnPayloads[3]);
        listener(makeTurnEnvelope(10, 'turn-active', { kind: 'thinking_delta', delta: 'Covered thinking' }, true));
        // Future event > snapshotSeq (must NOT be skipped)
        listener(makeTurnEnvelope(11, 'turn-active', { kind: 'text_delta', delta: ' after snapshot' }));
        return () => {};
      },
    } as unknown as DaemonServiceFacade;

    hub.handleStreamRequest(req, res, facade, new URLSearchParams('afterSeq=1'));
    assert.ok(liveListener);
    liveListener(makeTurnEnvelope(12, 'turn-active', { kind: 'turn_completed', stopReason: 'end_turn' }));

    const frames = parseWrittenFrames(chunks);
    const activeFrame = frames.find((f) => f.event === 'active_turns');
    assert.ok(activeFrame);
    const activeData = activeFrame.data as { turns: ActivePartnerTurnSnapshot[]; snapshotSeq?: number };
    assert.equal(activeData.snapshotSeq, 10);
    assert.equal(activeData.turns[0].snapshotSeq, 10);

    const streamedSeqs = frames
      .filter((f) => f.id !== undefined)
      .map((f) => ({ seq: Number(f.id), event: f.event }));
    assert.deepEqual(streamedSeqs, [
      { seq: 4, event: 'message_created' },
      { seq: 7, event: 'permission_ticket' },
      { seq: 8, event: 'queue_updated' },
      { seq: 9, event: 'handoff_updated' },
      { seq: 11, event: 'turn_event' },
      { seq: 12, event: 'turn_event' },
    ]);
    hub.closeAllClients();
  });

  it('backfills snapshotSeq from getHealth().latestSeq when activeTurns is empty or missing snapshotSeq', () => {
    const emptySnap = resolveActiveTurnsSnapshot({
      listActiveTurns: () => [],
      getHealth: () => ({ latestSeq: 15 } as ReturnType<DaemonServiceFacade['getHealth']>),
    }, 'conv-1');
    assert.equal(emptySnap.snapshotSeq, 15);
    assert.equal(emptySnap.turns.length, 0);

    const hub = createSseHub({ keepaliveMs: 0, deltaCoalesceMs: 0 });
    const { req, res, chunks } = createMockSseTransport();
    const facade = {
      listPendingPermissions: () => [],
      listActiveTurns: () => [],
      getHealth: () => ({ latestSeq: 15 }),
      subscribeStream: (listener: (env: DaemonStreamEnvelope) => void) => {
        listener(makeTurnEnvelope(14, 'turn-settled', { kind: 'text_delta', delta: 'stale' }, true));
        listener(makeTurnEnvelope(15, 'turn-settled', { kind: 'turn_completed', stopReason: 'end_turn' }, true));
        listener(makeTurnEnvelope(16, 'turn-next', { kind: 'turn_started', promptText: 'next' }));
        return () => {};
      },
    } as unknown as DaemonServiceFacade;

    hub.handleStreamRequest(req, res, facade, new URLSearchParams('afterSeq=10'));
    const frames = parseWrittenFrames(chunks);
    const activeFrame = frames.find((f) => f.event === 'active_turns');
    assert.deepEqual(activeFrame?.data, { turns: [], snapshotSeq: 15 });
    const turnFrames = frames.filter((f) => f.event === 'turn_event');
    assert.equal(turnFrames.length, 1);
    assert.equal(Number(turnFrames[0].id), 16);
    hub.closeAllClients();
  });

  it('carries authoritative snapshotSeq in GET /api/conversations/:id and deduplicates mid-turn SSE reconnect over real HTTP', async () => {
    const { workspaceRoot, partnersRootDir, dbPath } = createSandbox();
    const adapter = createMidTurnPermissionRig();
    const daemon = createMbotDaemon({
      host: '127.0.0.1',
      port: 0,
      dbPath,
      workspaceRoot,
      partnersRootDir,
      brokerMode: 'in-process',
      adapters: { agy: adapter, 'claude-code': adapter },
      autoStartScheduler: false,
      sseKeepaliveMs: 0,
    });

    let client1: ReturnType<typeof openSseClient> | undefined;
    let client2: ReturnType<typeof openSseClient> | undefined;

    try {
      const addr = await daemon.start();
      const convRes = await fetch(`${addr.baseUrl}/api/conversations`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 'conv_e2e_dedup',
          kind: 'dm',
          title: 'SSE Dedup',
          cwd: workspaceRoot,
          members: [{ partnerId: 'worker-alpha', role: 'lead' }],
        }),
      });
      assert.equal(convRes.status, 201);

      client1 = openSseClient(addr.port, '/api/events?conversationId=conv_e2e_dedup');
      await client1.ready;
      await client1.waitFor((e) => e.event === 'active_turns', 'client1 active_turns');

      // Run a completed turn first so superseded turn_events + message_created exist in stream_events
      await fetch(`${addr.baseUrl}/api/conversations/conv_e2e_dedup/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: 'First prompt' }),
      });
      await client1.waitFor(
        (e) =>
          e.event === 'message_created' &&
          ((e.data as DaemonStreamEnvelope).payload as { message: { senderKind: string } }).message.senderKind === 'partner',
        'first partner message_created',
      );

      // Start second turn that pauses on permission mid-stream
      await fetch(`${addr.baseUrl}/api/conversations/conv_e2e_dedup/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: 'MID_TURN_PERM check' }),
      });
      const permEv = await client1.waitFor((e) => e.event === 'permission_ticket', 'client1 permission_ticket');
      const permEnv = permEv.data as DaemonStreamEnvelope;
      assert.equal(permEnv.payload.type, 'permission_ticket');
      const requestId = permEnv.payload.ticket.requestId;
      client1.abort();

      // Verify GET /api/conversations/:id returns activeTurns with authoritative snapshotSeq
      const detailRes = await fetch(`${addr.baseUrl}/api/conversations/conv_e2e_dedup`);
      assert.equal(detailRes.status, 200);
      const detailJson = (await detailRes.json()) as {
        ok: true;
        data: { activeTurns: ActivePartnerTurnSnapshot[] };
      };
      assert.equal(detailJson.data.activeTurns.length, 1);
      const detailTurn = detailJson.data.activeTurns[0];
      assert.equal(detailTurn.textBuffer, 'Part 1 ');
      assert.equal(detailTurn.thinkingBuffer, 'Thinking... ');
      assert.equal(typeof detailTurn.snapshotSeq, 'number');
      const snapSeq = detailTurn.snapshotSeq!;
      assert.ok(snapSeq >= Number(permEv.id));

      // Reconnect with afterSeq=0 -> must receive active_turns + non-turn_event catch-up, NO turn_event <= snapSeq
      client2 = openSseClient(addr.port, '/api/events?conversationId=conv_e2e_dedup&afterSeq=0');
      await client2.ready;
      const snapEv = await client2.waitFor((e) => e.event === 'active_turns', 'client2 active_turns');
      const snapPayload = snapEv.data as { turns: ActivePartnerTurnSnapshot[]; snapshotSeq?: number };
      assert.equal(snapPayload.turns.length, 1);
      assert.equal(snapPayload.turns[0].turnId, detailTurn.turnId);
      assert.equal(snapPayload.turns[0].snapshotSeq, snapSeq);
      assert.equal(snapPayload.snapshotSeq, snapSeq);

      const replayedPerm = await client2.waitFor(
        (e) =>
          e.event === 'permission_ticket' &&
          ((e.data as DaemonStreamEnvelope).payload as { ticket: PermissionTicketRecord }).ticket.requestId === requestId,
        'client2 replayed permission_ticket',
      );
      assert.ok(Number(replayedPerm.id) <= snapSeq);

      const replayedMsg = await client2.waitFor(
        (e) =>
          e.event === 'message_created' &&
          ((e.data as DaemonStreamEnvelope).payload as { message: { content: string } }).message.content === 'First reply.',
        'client2 replayed earlier partner message_created',
      );
      assert.ok(Number(replayedMsg.id) <= snapSeq);

      const leakedReplayTurnEvents = client2.events.filter(
        (e) => e.event === 'turn_event' && Number(e.id) <= snapSeq,
      );
      assert.deepEqual(leakedReplayTurnEvents, []);

      // Approve permission -> live turn_events (> snapSeq) and final message_created must arrive
      const respondRes = await fetch(`${addr.baseUrl}/api/permissions/${requestId}/respond`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ optionId: 'allow' }),
      });
      assert.equal(respondRes.status, 200);

      const postSnapDelta = await client2.waitFor(
        (e) =>
          e.event === 'turn_event' &&
          Number(e.id) > snapSeq &&
          ((e.data as DaemonStreamEnvelope).payload as { event: { kind: string; delta?: string } }).event.kind === 'text_delta',
        'client2 post-snapshot text_delta',
      );
      assert.equal(
        ((postSnapDelta.data as DaemonStreamEnvelope).payload as { event: { delta: string } }).event.delta,
        'Part 2!',
      );

      const finalMsg = await client2.waitFor(
        (e) =>
          e.event === 'message_created' &&
          Number(e.id) > snapSeq &&
          ((e.data as DaemonStreamEnvelope).payload as { message: { senderKind: string } }).message.senderKind === 'partner',
        'client2 final partner message_created',
      );
      assert.equal(
        ((finalMsg.data as DaemonStreamEnvelope).payload as { message: { content: string } }).message.content,
        'Part 1 Part 2!',
      );
    } finally {
      client1?.abort();
      client2?.abort();
      await daemon.stop({ shutdownSessions: true });
    }
  });
});
