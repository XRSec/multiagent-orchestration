/**
 * Purpose: Persists interrupted active-turn trajectories and emits terminal TURN_INTERRUPTED events on abort or close.
 * Context: Prevents silent loss of tool call chains and thinking when a session is aborted, trashed, or cwd-reset mid-turn.
 * Exports/Usage: Export TurnInterruptReason, PersistInterruptedTurnInput, and persistInterruptedTurnIfNeeded.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), @multiagent/agent-bridge/contracts, ../db/sqlite-store.ts, and ./scope-turn-handler.ts.
 */
import { cleanReply } from './completed-reply.ts';
import { randomUUID } from 'node:crypto';
import type {
  NormalizedToolCall,
  NormalizedTurnEvent,
  SubagentChildToolCall,
  SubagentTrajectory,
} from '@multiagent/agent-bridge/contracts';
import type { DaemonSqliteStore } from '../db/sqlite-store.ts';
import { dt } from '../i18n/index.ts';
import { buildCompletedTurnMeta } from '../imports/trajectory-cache-reader.ts';
import type { MessageTrajectoryMeta } from '../imports/types.ts';
import {
  settleScopeHandoffs,
  type ChatMessageAppender,
  type ScopeTurnTarget,
  type StreamEmitter,
} from './scope-turn-handler.ts';
import type { ActiveTurnTracker } from './turn-trajectory.ts';

export type TurnInterruptReason = 'conversation_trashed' | 'session_closed' | 'aborted' | 'cwd_changed';

export interface PersistInterruptedTurnInput {
  readonly target: ScopeTurnTarget;
  readonly reason: TurnInterruptReason;
  readonly appendChatMessage: ChatMessageAppender;
  readonly emitStreamEvent: StreamEmitter;
  readonly store: DaemonSqliteStore;
  readonly handledErrorTurnIds?: Set<string>;
}

const INTERRUPTED_TOOL_OUTPUT = 'Interrupted before completion';

function getInterruptReasonLabel(reason: TurnInterruptReason): string {
  return dt(`orchestrator.interruptReason.${reason}`);
}

function finalizeChildToolCall(call: SubagentChildToolCall): SubagentChildToolCall {
  const nextSubagent = call.subagent ? finalizeSubagentTrajectory(call.subagent) : undefined;
  const incomplete = call.status === 'running' || call.status === 'pending';
  if (!incomplete && nextSubagent === call.subagent) return call;
  return {
    ...call,
    ...(incomplete ? { status: 'failed' as const, output: call.output ?? INTERRUPTED_TOOL_OUTPUT } : {}),
    ...(nextSubagent ? { subagent: nextSubagent } : {}),
  };
}

function finalizeSubagentTrajectory(sub: SubagentTrajectory): SubagentTrajectory {
  const incomplete = sub.status === 'running' || sub.status === 'pending';
  const nextCalls = sub.toolCalls?.map(finalizeChildToolCall);
  return {
    ...sub,
    ...(incomplete ? { status: 'failed' as const } : {}),
    ...(nextCalls ? { toolCalls: nextCalls } : {}),
  };
}

function finalizeToolCall(call: NormalizedToolCall): NormalizedToolCall {
  const nextSubagent = call.subagent ? finalizeSubagentTrajectory(call.subagent) : undefined;
  const incomplete = call.status === 'running' || call.status === 'pending';
  if (!incomplete && nextSubagent === call.subagent) return call;
  return {
    ...call,
    ...(incomplete ? { status: 'failed' as const, output: call.output ?? INTERRUPTED_TOOL_OUTPUT } : {}),
    ...(nextSubagent ? { subagent: nextSubagent } : {}),
  };
}

function formatInterruptedContent(textBuffer: string, reasonLabel: string, toolCount: number): string {
  const trimmed = cleanReply(textBuffer).trim();
  if (trimmed.length > 0) return `${trimmed}\n\n${dt('orchestrator.interruptedNotice', { reasonLabel })}`;
  return dt('orchestrator.interruptedNoticeToolsOnly', { reasonLabel, toolCount });
}

function settleInterruptedWork(
  store: DaemonSqliteStore,
  emitStreamEvent: StreamEmitter,
  active: ActiveTurnTracker,
  summary: string,
): void {
  settleScopeHandoffs(store, emitStreamEvent, active.handoffIds, 'failed', summary);
  if (active.waiters.length === 0) return;
  const err = new Error(summary);
  for (const w of active.waiters) w.reject(err);
}

function buildInterruptedTurnMeta(
  input: PersistInterruptedTurnInput,
  active: ActiveTurnTracker,
  turnId: string,
  now: string,
  finalizedToolCalls: readonly NormalizedToolCall[],
): Record<string, unknown> {
  const built = active.trajectory.buildMeta(now);
  const segments = built.trajectory.segments;
  const finalizedTrajectory: MessageTrajectoryMeta = {
    ...built.trajectory,
    toolCalls: finalizedToolCalls,
    ...(segments && segments.length > 0 ? { segments } : {}),
    interrupted: true,
    interruptReason: input.reason,
  };
  const baseMeta = buildCompletedTurnMeta({
    store: input.store,
    conversationId: input.target.conversationId,
    partnerId: input.target.partnerId,
    harness: input.target.harness,
    externalSessionId: input.target.handle.externalSessionId,
    turnId,
    trajectory: finalizedTrajectory,
  });
  return {
    ...baseMeta,
    trajectory: (baseMeta.trajectory as MessageTrajectoryMeta | undefined) ?? finalizedTrajectory,
    interrupted: true,
    interruptReason: input.reason,
  };
}

function emitInterruptedTurnEvent(
  emitStreamEvent: StreamEmitter,
  target: ScopeTurnTarget,
  turnId: string,
  now: string,
  reasonLabel: string,
): void {
  const event: NormalizedTurnEvent = {
    seq: target.handle.getState().latestSeq,
    sessionId: target.handle.sessionId,
    turnId,
    partnerId: target.partnerId,
    timestamp: now,
    kind: 'turn_error',
    code: 'TURN_INTERRUPTED',
    message: reasonLabel,
  };
  emitStreamEvent({
    conversationId: target.conversationId,
    threadId: target.threadId,
    timestamp: now,
    payload: { type: 'turn_event', daemonSessionId: target.handle.sessionId, event },
  });
}

export function persistInterruptedTurnIfNeeded(input: PersistInterruptedTurnInput): boolean {
  const active = input.target.activeTurn;
  if (!active) return false;
  input.target.activeTurn = null;
  const reasonLabel = getInterruptReasonLabel(input.reason);
  const snap = active.trajectory.snapshot();
  const hasObservableWork =
    snap.toolCalls.length > 0 || snap.thinking.trim().length > 0 || cleanReply(active.textBuffer).trim().length > 0;
  if (!hasObservableWork) {
    settleInterruptedWork(input.store, input.emitStreamEvent, active, `[TURN_INTERRUPTED] ${reasonLabel}`);
    return false;
  }
  const now = new Date().toISOString();
  const turnId = active.turnId ?? `int_${randomUUID()}`;
  if (input.handledErrorTurnIds && active.turnId) {
    if (input.handledErrorTurnIds.size >= 500) input.handledErrorTurnIds.clear();
    input.handledErrorTurnIds.add(active.turnId);
  }
  const finalizedCalls = snap.toolCalls.map(finalizeToolCall);
  const meta = buildInterruptedTurnMeta(input, active, turnId, now, finalizedCalls);
  const content = formatInterruptedContent(active.textBuffer, reasonLabel, finalizedCalls.length);
  input.appendChatMessage({
    conversationId: input.target.conversationId,
    threadId: input.target.threadId,
    senderKind: 'partner',
    senderId: input.target.partnerId,
    content,
    turnId,
    meta,
  });
  emitInterruptedTurnEvent(input.emitStreamEvent, input.target, turnId, now, reasonLabel);
  settleInterruptedWork(input.store, input.emitStreamEvent, active, `[TURN_INTERRUPTED] ${reasonLabel}`);
  return true;
}
