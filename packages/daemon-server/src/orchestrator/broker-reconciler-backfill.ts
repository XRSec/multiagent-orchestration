/**
 * Purpose: Backfills missed terminal partner replies (`turn_completed` / `turn_error`) during broker hot-restart reconnect.
 * Context: Prevents dropped replies when a broker-managed turn finishes while no daemon-server is attached.
 * Exports/Usage: Export backfillMissedTerminalTurn and related input/result types from './broker-reconciler-backfill.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), @multiagent/agent-bridge, ../db/*.ts, and ./turn-trajectory.ts.
 */
import { cleanReply, completedReply } from './completed-reply.ts';
import { buildScopeKey } from '../db/sqlite-store.ts';
import type { BrokerSessionDescriptor } from '@multiagent/agent-bridge';
import type { NormalizedToolCall, NormalizedTurnEvent } from '@multiagent/agent-bridge/contracts';
import type { DaemonImportStore } from '../db/import-store.ts';
import type { DaemonSqliteStore } from '../db/sqlite-store.ts';
import { dt } from '../i18n/index.ts';
import { buildCompletedTurnMeta } from '../imports/trajectory-cache-reader.ts';
import type { MessageTrajectoryMeta } from '../imports/types.ts';
import type { ChatMessageAppender, StreamEmitter } from './scope-turn-handler.ts';
import { TurnTrajectoryAccumulator } from './turn-trajectory.ts';

export interface BackfillMissedTerminalTurnInput {
  onDispatchTurnSettled?: (input: import('./dispatch-turn.ts').DispatchSettlement) => void;
  descriptor: BrokerSessionDescriptor;
  currentTurnEvents: readonly NormalizedTurnEvent[];
  lastPersistedSeq: number;
  conversationId: string;
  threadId: string | null;
  partnerId: string;
  store: DaemonSqliteStore;
  importStore: DaemonImportStore;
  appendChatMessage: ChatMessageAppender;
  emitStreamEvent: StreamEmitter;
  agyAccountId?: string;
  stateDir?: string;
}

export interface BackfillMissedTerminalTurnResult {
  backfilled: boolean;
  nextAfterSeq: number;
}

type TerminalTurnEvent = Extract<NormalizedTurnEvent, { kind: 'turn_completed' | 'turn_error' }>;

function findLatestTerminalEvent(events: readonly NormalizedTurnEvent[]): TerminalTurnEvent | undefined {
  const sorted = [...events].sort((a, b) => a.seq - b.seq);
  for (let i = sorted.length - 1; i >= 0; i -= 1) {
    const ev = sorted[i];
    if ((ev.kind === 'turn_completed' || ev.kind === 'turn_error') && ev.turnId.trim().length > 0) {
      return ev;
    }
  }
  return undefined;
}

function reconstructSettledTurn(
  events: readonly NormalizedTurnEvent[],
  turnId: string,
): { textBuffer: string; trajectory: TurnTrajectoryAccumulator } {
  const sorted = events.filter((ev) => ev.turnId === turnId).sort((a, b) => a.seq - b.seq);
  const trajectory = new TurnTrajectoryAccumulator();
  let textBuffer = '';
  for (const ev of sorted) {
    if (ev.kind === 'text_delta') {
      textBuffer += ev.delta;
      trajectory.applyEvent(ev);
    } else if (
      ev.kind === 'turn_started' ||
      ev.kind === 'thinking_delta' ||
      ev.kind === 'tool_call' ||
      ev.kind === 'tool_call_update'
    ) {
      trajectory.applyEvent(ev);
    }
  }
  return { textBuffer, trajectory };
}

function emitTerminalTurnEvent(input: BackfillMissedTerminalTurnInput, terminalEvent: TerminalTurnEvent): void {
  if (terminalEvent.seq <= input.lastPersistedSeq) return;
  const canonical =
    'isReplay' in terminalEvent && terminalEvent.isReplay !== undefined
      ? ({ ...terminalEvent, isReplay: undefined } as NormalizedTurnEvent)
      : terminalEvent;
  input.emitStreamEvent({
    conversationId: input.conversationId,
    threadId: input.threadId,
    timestamp: canonical.timestamp,
    payload: { type: 'turn_event', daemonSessionId: input.descriptor.daemonSessionId, event: canonical },
  });
}

function backfillCompletedTurn(
  input: BackfillMissedTerminalTurnInput,
  terminalEvent: Extract<TerminalTurnEvent, { kind: 'turn_completed' }>,
  nextAfterSeq: number,
): BackfillMissedTerminalTurnResult {
  const settled = reconstructSettledTurn(input.currentTurnEvents, terminalEvent.turnId);
  const replyText = completedReply(terminalEvent, settled.textBuffer, input.descriptor.harness, settled.trajectory.snapshot().segments);
  const trimmed = replyText.trim();
  if (trimmed.length === 0 || trimmed === 'NO_REPLY') {
    return { backfilled: false, nextAfterSeq };
  }
  const built = settled.trajectory.buildMeta(terminalEvent.timestamp);
  const meta = buildCompletedTurnMeta({
    store: input.store,
    conversationId: input.conversationId,
    partnerId: input.partnerId,
    harness: input.descriptor.harness,
    externalSessionId: input.descriptor.externalSessionId,
    turnId: terminalEvent.turnId,
    trajectory: built.trajectory,
    agyAccountId: input.agyAccountId,
    roots: input.stateDir ? { stateDir: input.stateDir } : undefined,
  });
  emitTerminalTurnEvent(input, terminalEvent);
  input.appendChatMessage({
    conversationId: input.conversationId,
    threadId: input.threadId,
    senderKind: 'partner',
    senderId: input.partnerId,
    content: replyText,
    turnId: terminalEvent.turnId,
    meta: terminalEvent.progressText ? { ...meta, progressText: cleanReply(terminalEvent.progressText) } : meta,
  });
  return { backfilled: true, nextAfterSeq };
}

function isUnfinished(status: unknown): boolean {
  return status === 'running' || status === 'pending';
}

function finalizeErrorToolCall(call: NormalizedToolCall, nowIso: string): NormalizedToolCall {
  const sub = call.subagent;
  const subRunning = sub && isUnfinished(sub.status);
  const nextSub = subRunning ? { ...sub, status: 'failed' as const, completedAt: sub.completedAt ?? nowIso } : sub;
  const callRunning = isUnfinished(call.status);
  if (!callRunning && !subRunning) return call;
  return {
    ...call,
    ...(callRunning ? { status: 'failed' as const } : {}),
    ...(nextSub ? { subagent: nextSub } : {}),
  };
}

function buildErrorTurnMeta(
  input: BackfillMissedTerminalTurnInput,
  terminalEvent: Extract<TerminalTurnEvent, { kind: 'turn_error' }>,
): Record<string, unknown> {
  const baseErrorMeta: Record<string, unknown> = {
    kind: 'turn_error',
    turnId: terminalEvent.turnId,
    errorCode: terminalEvent.code,
  };
  const settled = reconstructSettledTurn(input.currentTurnEvents, terminalEvent.turnId);
  const snap = settled.trajectory.snapshot();
  const hasObservable =
    snap.toolCalls.length > 0 || snap.thinking.trim().length > 0 || Boolean(input.descriptor.externalSessionId);
  if (!hasObservable) return baseErrorMeta;
  const built = settled.trajectory.buildMeta(terminalEvent.timestamp);
  const finalizedTrajectory: MessageTrajectoryMeta = {
    ...built.trajectory,
    status: 'failed',
    toolCalls: built.trajectory.toolCalls.map((call) => finalizeErrorToolCall(call, terminalEvent.timestamp)),
  };
  const baseMeta = buildCompletedTurnMeta({
    store: input.store,
    conversationId: input.conversationId,
    partnerId: input.partnerId,
    harness: input.descriptor.harness,
    externalSessionId: input.descriptor.externalSessionId,
    turnId: terminalEvent.turnId,
    trajectory: finalizedTrajectory,
    agyAccountId: input.agyAccountId,
    roots: input.stateDir ? { stateDir: input.stateDir } : undefined,
  });
  return {
    ...baseErrorMeta,
    trajectory: (baseMeta.trajectory as MessageTrajectoryMeta | undefined) ?? finalizedTrajectory,
    ...(baseMeta.processSummary ? { processSummary: baseMeta.processSummary } : {}),
    ...(baseMeta.trajectoryRef ? { trajectoryRef: baseMeta.trajectoryRef } : {}),
  };
}

function backfillErrorTurn(
  input: BackfillMissedTerminalTurnInput,
  terminalEvent: Extract<TerminalTurnEvent, { kind: 'turn_error' }>,
  nextAfterSeq: number,
): BackfillMissedTerminalTurnResult {
  const content = terminalEvent.message?.trim() || dt('orchestrator.turnErrorFallback');
  const meta = buildErrorTurnMeta(input, terminalEvent);
  emitTerminalTurnEvent(input, terminalEvent);
  input.appendChatMessage({
    conversationId: input.conversationId,
    threadId: input.threadId,
    senderKind: 'partner',
    senderId: input.partnerId,
    content,
    turnId: terminalEvent.turnId,
    meta,
  });
  return { backfilled: true, nextAfterSeq };
}

export function backfillMissedTerminalTurn(
  input: BackfillMissedTerminalTurnInput,
): BackfillMissedTerminalTurnResult {
  const terminalEvent = findLatestTerminalEvent(input.currentTurnEvents);
  if (!terminalEvent) {
    return { backfilled: false, nextAfterSeq: input.lastPersistedSeq };
  }
  if (input.onDispatchTurnSettled && terminalEvent.turnId.startsWith('dispatch:')) {
    const { conversationId, threadId, partnerId } = input;
    const turn = reconstructSettledTurn(input.currentTurnEvents, terminalEvent.turnId);
    const summary = terminalEvent.kind === 'turn_error' ? terminalEvent.message
      : completedReply(terminalEvent, turn.textBuffer, input.descriptor.harness, turn.trajectory.snapshot().segments);
    const settlement = {
      conversationId, threadId, partnerId, turnId: terminalEvent.turnId, summary,
      scopeKey: buildScopeKey(conversationId, threadId, partnerId),
      outcome: terminalEvent.kind === 'turn_error' ? 'error' as const : 'completed' as const,
    };
    queueMicrotask(() => input.onDispatchTurnSettled?.(settlement));
  }
  const nextAfterSeq = Math.max(input.lastPersistedSeq, terminalEvent.seq);
  if (input.importStore.hasPartnerMessageForTurn(input.conversationId, terminalEvent.turnId, input.threadId)) {
    return { backfilled: false, nextAfterSeq };
  }
  if (terminalEvent.kind === 'turn_completed') {
    return backfillCompletedTurn(input, terminalEvent, nextAfterSeq);
  }
  return backfillErrorTurn(input, terminalEvent, nextAfterSeq);
}
