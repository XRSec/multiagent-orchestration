/**
 * Purpose: Pure timestamped trajectory segment reducer and active-turn event reduction helpers.
 * Context: Maintains chronological thinking/tools/text segments in ActivePartnerTurn while keeping daemonState.ts <= 500L.
 * Exports/Usage: Export TurnSegmentEvent, appendEventToSegments, hydrateTurnSegments, reconcileActiveTurnSegments, createTurnRecord, reduceTurnEvent.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true, verbatimModuleSyntax: true), ../types/index.ts.
 */
import {
  extractTrajectorySegments,
  type ActivePartnerTurn,
  type NormalizedToolCall,
  type NormalizedTurnEvent,
  type TurnTrajectorySegment,
} from '../types/index.ts';

export interface TurnSegmentEvent {
  type: 'thinking_delta' | 'tool_call' | 'tool_call_update' | 'text_delta' | string;
  timestamp?: string;
  delta?: string;
  callId?: string;
  toolCall?: { callId?: string };
}

type SegmentInputEvent = TurnSegmentEvent | NormalizedTurnEvent;

function resolveEventType(event: SegmentInputEvent): string {
  if ('type' in event && typeof event.type === 'string') return event.type;
  if ('kind' in event && typeof event.kind === 'string') return event.kind;
  return '';
}

function resolveToolCallId(event: SegmentInputEvent): string | undefined {
  if ('call' in event && event.call && typeof event.call.toolCallId === 'string') {
    return event.call.toolCallId || undefined;
  }
  const seg = event as TurnSegmentEvent;
  const raw = seg.toolCall?.callId ?? seg.callId;
  return typeof raw === 'string' && raw.length > 0 ? raw : undefined;
}

function appendTextLikeSegment(
  segments: readonly TurnTrajectorySegment[],
  kind: 'thinking' | 'text',
  delta: string | undefined,
  ts: string,
): TurnTrajectorySegment[] {
  if (!delta) return [...segments];
  const last = segments[segments.length - 1];
  if (last && last.kind === kind) {
    return [...segments.slice(0, -1), { ...last, text: `${last.text}${delta}`, updatedAt: ts }];
  }
  return [...segments, { kind, text: delta, startedAt: ts, updatedAt: ts }];
}

function findExistingToolSegmentIndex(
  segments: readonly TurnTrajectorySegment[],
  callId: string,
): number {
  for (let i = segments.length - 1; i >= 0; i -= 1) {
    const seg = segments[i];
    if (seg.kind === 'tools' && seg.callIds.includes(callId)) return i;
  }
  return -1;
}

function appendToolsSegment(
  segments: readonly TurnTrajectorySegment[],
  callId: string | undefined,
  ts: string,
): TurnTrajectorySegment[] {
  if (!callId) return [...segments];
  const existingIdx = findExistingToolSegmentIndex(segments, callId);
  if (existingIdx >= 0) {
    const target = segments[existingIdx];
    return segments.map((seg, idx) => (idx === existingIdx ? { ...target, updatedAt: ts } : seg));
  }
  const last = segments[segments.length - 1];
  if (last && last.kind === 'tools') {
    return [...segments.slice(0, -1), { ...last, callIds: [...last.callIds, callId], updatedAt: ts }];
  }
  return [...segments, { kind: 'tools', callIds: [callId], startedAt: ts, updatedAt: ts }];
}

export function appendEventToSegments(
  segments: readonly TurnTrajectorySegment[],
  event: SegmentInputEvent,
): TurnTrajectorySegment[] {
  const kind = resolveEventType(event);
  const ts = typeof event.timestamp === 'string' && event.timestamp.length > 0 ? event.timestamp : new Date().toISOString();
  if (kind === 'thinking_delta') {
    return appendTextLikeSegment(segments, 'thinking', 'delta' in event ? event.delta : undefined, ts);
  }
  if (kind === 'text_delta') {
    return appendTextLikeSegment(segments, 'text', 'delta' in event ? event.delta : undefined, ts);
  }
  if (kind === 'tool_call' || kind === 'tool_call_update') {
    return appendToolsSegment(segments, resolveToolCallId(event), ts);
  }
  return [...segments];
}

export function hydrateTurnSegments(raw: unknown): TurnTrajectorySegment[] {
  return extractTrajectorySegments(raw).map((seg) =>
    seg.kind === 'tools' ? { ...seg, callIds: [...seg.callIds] } : { ...seg },
  );
}

export function reconcileActiveTurnSegments(
  incoming: ActivePartnerTurn,
  existing?: ActivePartnerTurn,
): ActivePartnerTurn {
  const hydrated = hydrateTurnSegments(incoming.segments);
  const existingSegments =
    existing && existing.turnId === incoming.turnId && Array.isArray(existing.segments)
      ? existing.segments
      : [];
  if (hydrated.length > 0 && hydrated.length >= existingSegments.length) {
    return { ...incoming, segments: hydrated };
  }
  if (existingSegments.length > 0) {
    return { ...incoming, segments: hydrateTurnSegments(existingSegments) };
  }
  return incoming;
}

export function createTurnRecord(
  conversationId: string,
  threadId: string | null,
  daemonSessionId: string,
  event: NormalizedTurnEvent,
): ActivePartnerTurn {
  return {
    daemonSessionId, turnId: event.turnId, partnerId: event.partnerId, conversationId, threadId,
    status: 'running', textBuffer: '', thinkingBuffer: '', toolCalls: {}, toolCallOrder: [],
    segments: [], startedAt: event.timestamp, updatedAt: event.timestamp,
  };
}

function upsertToolCall(turn: ActivePartnerTurn, call: NormalizedToolCall): ActivePartnerTurn {
  const exists = call.toolCallId in turn.toolCalls;
  return {
    ...turn,
    toolCalls: { ...turn.toolCalls, [call.toolCallId]: call },
    toolCallOrder: exists ? turn.toolCallOrder : [...turn.toolCallOrder, call.toolCallId],
  };
}

export function reduceTurnEvent(
  turn: ActivePartnerTurn,
  event: NormalizedTurnEvent,
): ActivePartnerTurn {
  const segments = appendEventToSegments(turn.segments ?? [], event);
  const updated: ActivePartnerTurn = { ...turn, updatedAt: event.timestamp, segments };
  switch (event.kind) {
    case 'text_delta':
      return { ...updated, textBuffer: `${updated.textBuffer}${event.delta}` };
    case 'thinking_delta':
      return { ...updated, thinkingBuffer: `${updated.thinkingBuffer}${event.delta}` };
    case 'tool_call':
    case 'tool_call_update':
      return upsertToolCall(updated, event.call);
    case 'turn_completed':
      return turn.status === 'error'
        ? { ...updated, stopReason: event.stopReason }
        : { ...updated, status: 'completed', stopReason: event.stopReason };
    case 'turn_error':
      return { ...updated, status: 'error', errorMessage: event.message };
    default:
      return updated;
  }
}
