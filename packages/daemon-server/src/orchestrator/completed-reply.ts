/** Purpose: Isolate protocol markers and Claude progress from persisted prose.
 * Context: Used by live, interrupted and reattached partner sessions.
 * Exports: cleanReply and completedReply. */
import type { TurnTrajectorySegment } from './turn-segments.ts';

export function cleanReply(text: string): string {
  return text.replace(/^(?:\s*NO_REPLY(?![a-z0-9_])\s*)+/, '');
}

export function completedReply(
  event: { finalText?: string }, text: string, harness: string, segments: readonly TurnTrajectorySegment[] = [],
): string {
  if (harness !== 'claude-code') return cleanReply(text);
  if (event.finalText !== undefined) return cleanReply(event.finalText);
  const lastTool = segments.map((s) => s.kind).lastIndexOf('tools');
  if (lastTool < 0) return cleanReply(text);
  const progress = segments.slice(0, lastTool).map((s) => s.kind === 'text' ? s.text : '').join('');
  return cleanReply(text.startsWith(progress) ? text.slice(progress.length) : text);
}
