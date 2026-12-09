/**
 * Purpose: Startup stale-turn reconciler settling orphaned stream_events turns and zombie running tool calls.
 * Context: Prevents hot-restarted or crashed turns older than 5m with no live broker session from staying stuck running.
 * Exports/Usage: Export DEFAULT_STALE_TURN_AGE_MS, STALE_TURN_ERROR_CODE, and reconcileStaleStreamTurns.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), @multiagent/agent-bridge/contracts, ../contracts.ts, ../db/sqlite-store.ts.
 */
import type { NormalizedToolCall, NormalizedTurnEvent } from '@multiagent/agent-bridge/contracts';
import type { DaemonStreamEnvelope, DaemonStreamPayload } from '../contracts.ts';
import type { DaemonSqliteStore } from '../db/sqlite-store.ts';

export const DEFAULT_STALE_TURN_AGE_MS = 5 * 60 * 1000;
export const DEFAULT_STALE_SCAN_LIMIT = 4_000;
export const STALE_TURN_ERROR_CODE = 'DAEMON_RESTART_INTERRUPTED';

export interface ReconcileStaleStreamTurnsInput {
  readonly store: DaemonSqliteStore;
  readonly emitStreamEvent: (input: {
    conversationId?: string;
    threadId?: string | null;
    timestamp?: string;
    payload: DaemonStreamPayload;
  }) => DaemonStreamEnvelope;
  readonly liveDaemonSessionIds: ReadonlySet<string>;
  readonly nowMs?: number;
  readonly staleAgeMs?: number;
  readonly scanLimit?: number;
}

export interface ReconcileStaleStreamTurnsResult {
  readonly settledTurnIds: readonly string[];
  readonly settledToolCallIds: readonly string[];
}

interface OpenTurnState {
  readonly turnId: string;
  readonly conversationId: string | undefined;
  readonly threadId: string | null;
  readonly daemonSessionId: string;
  readonly partnerId: string;
  lastActivityMs: number;
  lastSeq: number;
  readonly runningCalls: Map<string, NormalizedToolCall>;
}

interface RawStreamRow {
  readonly seq: number;
  readonly conversation_id: string | null;
  readonly thread_id: string | null;
  readonly timestamp: string;
  readonly payload_json: string;
}

function parseTimestampMs(raw: string, fallbackMs: number): number {
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? parsed : fallbackMs;
}

function listRecentStreamRows(store: DaemonSqliteStore, limit: number): RawStreamRow[] {
  const rows = store.db
    .prepare(
      `SELECT seq, conversation_id, thread_id, timestamp, payload_json
       FROM stream_events
       ORDER BY seq DESC
       LIMIT ?`,
    )
    .all(Math.max(1, Math.floor(limit))) as unknown as RawStreamRow[];
  return rows.reverse();
}

function updateTurnToolCall(state: OpenTurnState, call: NormalizedToolCall): void {
  const subRunning = call.subagent?.status === 'running' || call.subagent?.status === 'pending';
  if (call.status === 'running' || call.status === 'pending' || subRunning) {
    state.runningCalls.set(call.toolCallId, call);
  } else {
    state.runningCalls.delete(call.toolCallId);
  }
}

function parseTurnEventRow(row: RawStreamRow): { daemonSessionId: string; event: NormalizedTurnEvent } | undefined {
  let payload: DaemonStreamPayload;
  try { payload = JSON.parse(row.payload_json) as DaemonStreamPayload; } catch { return undefined; }
  if (payload.type !== 'turn_event') return undefined;
  if (!payload.event || typeof payload.event.turnId !== 'string' || !payload.event.turnId) return undefined;
  return { daemonSessionId: payload.daemonSessionId, event: payload.event };
}

function createOpenTurnState(row: RawStreamRow, daemonSessionId: string, event: NormalizedTurnEvent, tsMs: number): OpenTurnState {
  return {
    turnId: event.turnId,
    conversationId: row.conversation_id ?? undefined,
    threadId: row.thread_id ?? null,
    daemonSessionId,
    partnerId: event.partnerId,
    lastActivityMs: tsMs,
    lastSeq: Math.max(0, event.seq ?? 0),
    runningCalls: new Map(),
  };
}

function applyRowToOpenTurns(row: RawStreamRow, openTurns: Map<string, OpenTurnState>, fallbackMs: number): void {
  const parsed = parseTurnEventRow(row);
  if (!parsed) return;
  const { daemonSessionId, event } = parsed;
  if (event.kind === 'turn_completed' || event.kind === 'turn_error') {
    openTurns.delete(event.turnId);
    return;
  }
  const tsMs = parseTimestampMs(event.timestamp || row.timestamp, fallbackMs);
  if (event.kind === 'turn_started') {
    openTurns.set(event.turnId, createOpenTurnState(row, daemonSessionId, event, tsMs));
    return;
  }
  const existing = openTurns.get(event.turnId);
  if (!existing) return;
  existing.lastActivityMs = Math.max(existing.lastActivityMs, tsMs);
  existing.lastSeq = Math.max(existing.lastSeq, event.seq ?? 0);
  if (event.kind === 'tool_call' || event.kind === 'tool_call_update') updateTurnToolCall(existing, event.call);
}

function settleCallRecord(call: NormalizedToolCall, nowIso: string): NormalizedToolCall {
  const sub = call.subagent;
  const settledSub =
    sub && (sub.status === 'running' || sub.status === 'pending')
      ? { ...sub, status: 'failed' as const, completedAt: sub.completedAt ?? nowIso }
      : sub;
  return {
    ...call,
    status: 'failed',
    ...(settledSub ? { subagent: settledSub } : {}),
  };
}

function emitSettledTurnEvents(
  turn: OpenTurnState,
  nowIso: string,
  emitStreamEvent: ReconcileStaleStreamTurnsInput['emitStreamEvent'],
): string[] {
  const settledCalls: string[] = [];
  let seq = turn.lastSeq;
  for (const call of turn.runningCalls.values()) {
    seq += 1;
    const settledCall = settleCallRecord(call, nowIso);
    const ev: NormalizedTurnEvent = {
      seq,
      sessionId: turn.daemonSessionId,
      turnId: turn.turnId,
      partnerId: turn.partnerId,
      timestamp: nowIso,
      kind: 'tool_call_update',
      call: settledCall,
    };
    emitStreamEvent({
      conversationId: turn.conversationId,
      threadId: turn.threadId,
      timestamp: nowIso,
      payload: { type: 'turn_event', daemonSessionId: turn.daemonSessionId, event: ev },
    });
    settledCalls.push(call.toolCallId);
  }
  seq += 1;
  const errEvent: NormalizedTurnEvent = {
    seq,
    sessionId: turn.daemonSessionId,
    turnId: turn.turnId,
    partnerId: turn.partnerId,
    timestamp: nowIso,
    kind: 'turn_error',
    code: STALE_TURN_ERROR_CODE,
    message: 'Turn interrupted by daemon restart before completion.',
  };
  emitStreamEvent({
    conversationId: turn.conversationId,
    threadId: turn.threadId,
    timestamp: nowIso,
    payload: { type: 'turn_event', daemonSessionId: turn.daemonSessionId, event: errEvent },
  });
  return settledCalls;
}

export function reconcileStaleStreamTurns(input: ReconcileStaleStreamTurnsInput): ReconcileStaleStreamTurnsResult {
  const nowMs = input.nowMs ?? Date.now();
  const staleAgeMs = Math.max(0, input.staleAgeMs ?? DEFAULT_STALE_TURN_AGE_MS);
  const rows = listRecentStreamRows(input.store, input.scanLimit ?? DEFAULT_STALE_SCAN_LIMIT);
  const openTurns = new Map<string, OpenTurnState>();
  for (const row of rows) applyRowToOpenTurns(row, openTurns, nowMs);

  const nowIso = new Date(nowMs).toISOString();
  const settledTurnIds: string[] = [];
  const settledToolCallIds: string[] = [];
  for (const turn of openTurns.values()) {
    if (input.liveDaemonSessionIds.has(turn.daemonSessionId)) continue;
    if (nowMs - turn.lastActivityMs < staleAgeMs) continue;
    const calls = emitSettledTurnEvents(turn, nowIso, input.emitStreamEvent);
    settledTurnIds.push(turn.turnId);
    settledToolCallIds.push(...calls);
  }
  return { settledTurnIds, settledToolCallIds };
}
