/** Purpose: Isolate protocol markers and Claude progress from persisted prose.
 * Context: Used by live, interrupted and reattached partner sessions.
 * Exports: cleanReply and completedReply. */
import type { TurnTrajectorySegment } from './turn-segments.ts';

const LEADING_NO_REPLY_RE = /^(?:\s*NO_REPLY(?![A-Za-z0-9_])\s*)+/;
const TRAILING_WS_NO_REPLY_RE = /\s+NO_REPLY\s*$/;
const TRAILING_PUNCT_NO_REPLY_RE = /([.!?。！？；;)）\]】”"])NO_REPLY\s*$/;

function isInsideOpenCodeContext(text: string): boolean {
  let fenceOpen = false;
  let lastNonFenceLine = '';
  for (const line of text.split(/\r?\n/)) {
    if (/^[ \t]*(?:`{3,}|~{3,})/.test(line)) {
      fenceOpen = !fenceOpen;
      lastNonFenceLine = '';
    } else if (!fenceOpen) {
      lastNonFenceLine = line;
    }
  }
  if (fenceOpen) return true;
  return ((lastNonFenceLine.match(/`/g)?.length ?? 0) % 2) === 1;
}

export function cleanReply(text: string): string {
  let result = text.replace(LEADING_NO_REPLY_RE, '');
  if (!result || !result.includes('NO_REPLY') || isInsideOpenCodeContext(result)) return result;
  for (;;) {
    if (TRAILING_WS_NO_REPLY_RE.test(result)) {
      result = result.replace(TRAILING_WS_NO_REPLY_RE, '');
      continue;
    }
    if (TRAILING_PUNCT_NO_REPLY_RE.test(result)) {
      result = result.replace(TRAILING_PUNCT_NO_REPLY_RE, '$1');
      continue;
    }
    break;
  }
  return result;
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
