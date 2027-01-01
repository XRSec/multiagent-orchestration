/**
 * Purpose: Timestamped interleaved turn trajectory segment contract and pure event reducer.
 * Context: Preserves chronological thinking/tools/text segment ordering for TurnTrajectoryAccumulator and SSE replay.
 * Exports/Usage: Export TurnTrajectorySegment and appendEventToSegments from './turn-segments.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly) and @multiagent/agent-bridge/contracts.
 */
import type { NormalizedTurnEvent } from '@multiagent/agent-bridge/contracts';

export type TurnTrajectorySegment =
  | { readonly kind: 'thinking'; readonly text: string; readonly startedAt: string; readonly updatedAt: string }
  | { readonly kind: 'tools'; readonly callIds: readonly string[]; readonly startedAt: string; readonly updatedAt: string }
  | { readonly kind: 'text'; readonly text: string; readonly startedAt: string; readonly updatedAt: string };

function appendThinkingSegment(
  segments: readonly TurnTrajectorySegment[],
  delta: string,
  timestamp: string,
): TurnTrajectorySegment[] {
  if (!delta) return [...segments];
  const last = segments[segments.length - 1];
  if (last && last.kind === 'thinking') {
    return [...segments.slice(0, -1), { ...last, text: `${last.text}${delta}`, updatedAt: timestamp }];
  }
  if (!delta.trim()) return [...segments];
  return [...segments, { kind: 'thinking', text: delta, startedAt: timestamp, updatedAt: timestamp }];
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
  callId: string,
  timestamp: string,
): TurnTrajectorySegment[] {
  if (!callId) return [...segments];
  const existingIdx = findExistingToolSegmentIndex(segments, callId);
  if (existingIdx >= 0) {
    const target = segments[existingIdx];
    return segments.map((seg, idx) => (idx === existingIdx ? { ...target, updatedAt: timestamp } : seg));
  }
  const last = segments[segments.length - 1];
  if (last && last.kind === 'tools') {
    return [...segments.slice(0, -1), { ...last, callIds: [...last.callIds, callId], updatedAt: timestamp }];
  }
  return [...segments, { kind: 'tools', callIds: [callId], startedAt: timestamp, updatedAt: timestamp }];
}

function appendTextSegment(
  segments: readonly TurnTrajectorySegment[],
  delta: string,
  timestamp: string,
): TurnTrajectorySegment[] {
  if (!delta) return [...segments];
  const last = segments[segments.length - 1];
  if (last && last.kind === 'text') {
    return [...segments.slice(0, -1), { ...last, text: `${last.text}${delta}`, updatedAt: timestamp }];
  }
  return [...segments, { kind: 'text', text: delta, startedAt: timestamp, updatedAt: timestamp }];
}

export function appendEventToSegments(
  segments: readonly TurnTrajectorySegment[],
  event: NormalizedTurnEvent,
): TurnTrajectorySegment[] {
  const ts = event.timestamp || new Date().toISOString();
  if (event.kind === 'thinking_delta') return appendThinkingSegment(segments, event.delta, ts);
  if (event.kind === 'tool_call' || event.kind === 'tool_call_update') {
    return appendToolsSegment(segments, event.call.toolCallId, ts);
  }
  if (event.kind === 'text_delta') return appendTextSegment(segments, event.delta, ts);
  return [...segments];
}
