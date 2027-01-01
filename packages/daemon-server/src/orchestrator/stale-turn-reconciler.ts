/**
 * Purpose: Startup stale-turn reconciler settling orphaned stream_events turns and zombie running tool calls.
 * Context: Prevents hot-restarted or crashed turns older than 5m with no live broker session from staying stuck running.
 * Exports/Usage: Export DEFAULT_STALE_TURN_AGE_MS, STALE_TURN_ERROR_CODE, and reconcileStaleStreamTurns.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), @multiagent/agent-bridge/contracts, ../contracts.ts, ../db/sqlite-store.ts.
 */
import type { NormalizedToolCall, NormalizedTurnEvent } from '@multiagent/agent-bridge/contracts';
import type { DaemonStreamEnvelope, DaemonStreamPayload } from '../contracts.ts';
import type { DaemonImportStore } from '../db/import-store.ts';
import type { DaemonSqliteStore } from '../db/sqlite-store.ts';
import { dt } from '../i18n/index.ts';
import { cleanReply } from './completed-reply.ts';
import { buildCompletedTurnMeta } from '../imports/trajectory-cache-reader.ts';
import type { MessageTrajectoryMeta } from '../imports/types.ts';
import type { ChatMessageAppender } from './scope-turn-handler.ts';
import { TurnTrajectoryAccumulator } from './turn-trajectory.ts';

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
  readonly appendChatMessage?: ChatMessageAppender;
  readonly importStore?: DaemonImportStore;
  readonly stateDir?: string;
  readonly nowMs?: number;
  readonly staleAgeMs?: number;
  readonly scanLimit?: number;
}

export interface ReconcileStaleStreamTurnsResult {
  readonly settledTurnIds: readonly string[];
  readonly settledToolCallIds: readonly string[];
  readonly cancelledPermissionRequestIds: readonly string[];
}

interface OpenTurnState {
  readonly turnId: string;
  readonly conversationId: string | undefined;
  readonly threadId: string | null;
  readonly daemonSessionId: string;
  readonly partnerId: string;
  lastActivityMs: number;
  lastSeq: number;
  textBuffer: string;
  readonly trajectory: TurnTrajectoryAccumulator;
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
  const trajectory = new TurnTrajectoryAccumulator();
  trajectory.applyEvent(event);
  return {
    turnId: event.turnId,
    conversationId: row.conversation_id ?? undefined,
    threadId: row.thread_id ?? null,
    daemonSessionId,
    partnerId: event.partnerId,
    lastActivityMs: tsMs,
    lastSeq: Math.max(0, event.seq ?? 0),
    textBuffer: '',
    trajectory,
    runningCalls: new Map(),
  };
}

function clearSupersededOpenTurns(
  openTurns: Map<string, OpenTurnState>,
  conversationId: string,
  threadId: string | null,
  partnerId: string,
): void {
  for (const [id, open] of openTurns) {
    if (open.conversationId === conversationId && open.threadId === threadId && open.partnerId === partnerId) {
      openTurns.delete(id);
    }
  }
}

function applyActiveTurnEvent(existing: OpenTurnState, event: NormalizedTurnEvent, tsMs: number): void {
  existing.lastActivityMs = Math.max(existing.lastActivityMs, tsMs);
  existing.lastSeq = Math.max(existing.lastSeq, event.seq ?? 0);
  if (event.kind === 'text_delta') {
    existing.textBuffer += event.delta;
    existing.trajectory.applyEvent(event);
    return;
  }
  if (event.kind === 'thinking_delta') {
    existing.trajectory.applyEvent(event);
    return;
  }
  if (event.kind === 'tool_call' || event.kind === 'tool_call_update') {
    updateTurnToolCall(existing, event.call);
    existing.trajectory.applyEvent(event);
  }
}

function applyRowToOpenTurns(row: RawStreamRow, openTurns: Map<string, OpenTurnState>, fallbackMs: number): void {
  const parsed = parseTurnEventRow(row);
  if (!parsed) return;
  const { daemonSessionId, event } = parsed;
  if (event.kind === 'turn_completed' || event.kind === 'turn_error') {
    openTurns.delete(event.turnId);
    if (event.kind === 'turn_completed' && row.conversation_id) {
      clearSupersededOpenTurns(openTurns, row.conversation_id, row.thread_id ?? null, event.partnerId);
    }
    return;
  }
  const tsMs = parseTimestampMs(event.timestamp || row.timestamp, fallbackMs);
  if (event.kind === 'turn_started') {
    openTurns.set(event.turnId, createOpenTurnState(row, daemonSessionId, event, tsMs));
    return;
  }
  const existing = openTurns.get(event.turnId);
  if (!existing) return;
  applyActiveTurnEvent(existing, event, tsMs);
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

function hasPersistedPartnerTurn(
  input: ReconcileStaleStreamTurnsInput,
  conversationId: string,
  turnId: string,
  threadId: string | null,
): boolean {
  if (input.importStore?.hasPartnerMessageForTurn(conversationId, turnId, threadId)) return true;
  const row = input.store.db
    .prepare(
      `SELECT 1 FROM messages
       WHERE conversation_id = ? AND turn_id = ? AND sender_kind = 'partner' AND thread_id IS ?
       LIMIT 1`,
    )
    .get(conversationId, turnId, threadId);
  return Boolean(row);
}

function formatStaleTurnContent(textBuffer: string, toolCallCount: number): string {
  const trimmed = cleanReply(textBuffer).trim();
  if (trimmed.length > 0) return `${trimmed}\n\n${dt('orchestrator.staleTurnNotice')}`;
  return dt('orchestrator.staleTurnNoticeToolsOnly', { toolCount: toolCallCount });
}

function buildStaleTurnMeta(
  input: ReconcileStaleStreamTurnsInput,
  turn: OpenTurnState,
  conversationId: string,
  nowIso: string,
): { meta: Record<string, unknown>; toolCount: number } {
  const scope =
    input.store.getPartnerScopeSessionByDaemonId(turn.daemonSessionId) ??
    input.store.getPartnerScopeSession(conversationId, turn.threadId, turn.partnerId);
  const built = turn.trajectory.buildMeta(nowIso);
  const finalizedTrajectory: MessageTrajectoryMeta = {
    ...built.trajectory,
    interrupted: true,
    interruptReason: 'daemon_restart',
  };
  const baseMeta = buildCompletedTurnMeta({
    store: input.store,
    conversationId,
    partnerId: turn.partnerId,
    harness: scope?.harness ?? 'agy',
    externalSessionId: scope?.externalSessionId,
    turnId: turn.turnId,
    trajectory: finalizedTrajectory,
    agyAccountId: scope?.agyAccountId ?? undefined,
    roots: input.stateDir ? { stateDir: input.stateDir } : undefined,
  });
  const trajectory = (baseMeta.trajectory as MessageTrajectoryMeta | undefined) ?? finalizedTrajectory;
  return {
    toolCount: finalizedTrajectory.toolCalls.length,
    meta: {
      ...baseMeta,
      trajectory,
      interrupted: true,
      interruptReason: 'daemon_restart',
      errorCode: STALE_TURN_ERROR_CODE,
    },
  };
}

function persistStaleTurnMessage(
  input: ReconcileStaleStreamTurnsInput,
  turn: OpenTurnState,
  nowIso: string,
): void {
  if (!input.appendChatMessage || !turn.conversationId) return;
  if (hasPersistedPartnerTurn(input, turn.conversationId, turn.turnId, turn.threadId)) return;
  const snap = turn.trajectory.snapshot();
  const hasWork = snap.toolCalls.length > 0 || snap.thinking.trim().length > 0 || cleanReply(turn.textBuffer).trim().length > 0;
  if (!hasWork) return;
  const { meta, toolCount } = buildStaleTurnMeta(input, turn, turn.conversationId, nowIso);
  input.appendChatMessage({
    conversationId: turn.conversationId,
    threadId: turn.threadId,
    senderKind: 'partner',
    senderId: turn.partnerId,
    content: formatStaleTurnContent(turn.textBuffer, toolCount),
    turnId: turn.turnId,
    meta,
  });
}

function emitRunningCallSettlements(
  turn: OpenTurnState,
  nowIso: string,
  emitStreamEvent: ReconcileStaleStreamTurnsInput['emitStreamEvent'],
): { settledCalls: string[]; nextSeq: number } {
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
    turn.trajectory.applyEvent(ev);
    emitStreamEvent({
      conversationId: turn.conversationId,
      threadId: turn.threadId,
      timestamp: nowIso,
      payload: { type: 'turn_event', daemonSessionId: turn.daemonSessionId, event: ev },
    });
    settledCalls.push(call.toolCallId);
  }
  return { settledCalls, nextSeq: seq };
}

function emitTerminalStaleTurnError(
  turn: OpenTurnState,
  nowIso: string,
  lastSeq: number,
  emitStreamEvent: ReconcileStaleStreamTurnsInput['emitStreamEvent'],
): void {
  const errEvent: NormalizedTurnEvent = {
    seq: lastSeq + 1,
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
}

function cancelOrphanedPendingPermissionTickets(
  input: ReconcileStaleStreamTurnsInput,
  settledDaemonSessionIds: ReadonlySet<string>,
  nowMs: number,
  staleAgeMs: number,
  nowIso: string,
): string[] {
  const cancelledIds: string[] = [];
  for (const ticket of input.store.listPendingPermissionTickets()) {
    if (input.liveDaemonSessionIds.has(ticket.daemonSessionId)) continue;
    const createdMs = parseTimestampMs(ticket.createdAt, nowMs);
    if (!settledDaemonSessionIds.has(ticket.daemonSessionId) && nowMs - createdMs < staleAgeMs) continue;
    const resolved = input.store.resolvePermissionTicket(ticket.requestId, {
      status: 'cancelled',
      resolvedAt: nowIso,
    });
    input.emitStreamEvent({
      conversationId: resolved.conversationId,
      threadId: resolved.threadId,
      timestamp: nowIso,
      payload: { type: 'permission_ticket', ticket: resolved },
    });
    cancelledIds.push(resolved.requestId);
  }
  return cancelledIds;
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
  const settledDaemonSessionIds = new Set<string>();
  for (const turn of openTurns.values()) {
    if (input.liveDaemonSessionIds.has(turn.daemonSessionId)) continue;
    if (nowMs - turn.lastActivityMs < staleAgeMs) continue;
    const { settledCalls, nextSeq } = emitRunningCallSettlements(turn, nowIso, input.emitStreamEvent);
    persistStaleTurnMessage(input, turn, nowIso);
    emitTerminalStaleTurnError(turn, nowIso, nextSeq, input.emitStreamEvent);
    settledTurnIds.push(turn.turnId);
    settledToolCallIds.push(...settledCalls);
    settledDaemonSessionIds.add(turn.daemonSessionId);
  }
  const cancelledPermissionRequestIds = cancelOrphanedPendingPermissionTickets(
    input, settledDaemonSessionIds, nowMs, staleAgeMs, nowIso,
  );
  return { settledTurnIds, settledToolCallIds, cancelledPermissionRequestIds };
}
