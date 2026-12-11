/**
 * Purpose: Server-side SSE delta coalescing (20-30ms window) and oversized tool output preview truncation guard.
 * Context: Reduces WKWebView IPC/HTTP chunk storms during fast token streaming while preserving strict ordering before non-delta events.
 * Exports/Usage: Export createSseDeltaCoalescer, truncateToolCallOutputPreview, guardEnvelopePayloadSize, guardActiveTurnsPreview.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true) and ../contracts.ts.
 */
import type { NormalizedToolCall } from '@multiagent/agent-bridge/contracts';
import type { DaemonStreamEnvelope } from '../contracts.ts';

export const DEFAULT_DELTA_COALESCE_MS = 24;
export const DEFAULT_MAX_TOOL_OUTPUT_PREVIEW_CHARS = 16_384;

export interface SseDeltaCoalescerOptions {
  readonly coalesceMs?: number;
  readonly maxToolOutputPreviewChars?: number;
  readonly onFlush: (envelopes: readonly DaemonStreamEnvelope[]) => void;
}

export interface SseDeltaCoalescer {
  enqueue(envelope: DaemonStreamEnvelope): void;
  flush(): void;
  dispose(): void;
  pendingCount(): number;
}

function truncateText(raw: string, maxChars: number): string {
  if (raw.length <= maxChars) return raw;
  const omitted = raw.length - maxChars;
  return `${raw.slice(0, maxChars)}\n... [truncated ${omitted} chars]`;
}

function truncateToolOutputValue(output: unknown, maxChars: number): { value: unknown; changed: boolean } {
  if (typeof output === 'string' && output.length > maxChars) {
    return { value: truncateText(output, maxChars), changed: true };
  }
  if (output !== undefined && output !== null && typeof output === 'object') {
    const serialized = JSON.stringify(output);
    if (serialized && serialized.length > maxChars) {
      return { value: truncateText(serialized, maxChars), changed: true };
    }
  }
  return { value: output, changed: false };
}

export function truncateToolCallOutputPreview(
  call: NormalizedToolCall,
  maxChars = DEFAULT_MAX_TOOL_OUTPUT_PREVIEW_CHARS,
): NormalizedToolCall {
  if (maxChars <= 0) return call;
  const outRes = truncateToolOutputValue(call.output, maxChars);
  const sub = call.subagent;
  const hasBigSub = Boolean(sub && typeof sub.finalOutput === 'string' && sub.finalOutput.length > maxChars);
  if (!outRes.changed && !hasBigSub) return call;
  const nextSub = hasBigSub && sub ? { ...sub, finalOutput: truncateText(sub.finalOutput!, maxChars) } : undefined;
  return { ...call, output: outRes.value, ...(nextSub ? { subagent: nextSub } : {}) };
}

export function guardEnvelopePayloadSize(
  envelope: DaemonStreamEnvelope,
  maxToolOutputChars = DEFAULT_MAX_TOOL_OUTPUT_PREVIEW_CHARS,
): DaemonStreamEnvelope {
  if (envelope.payload.type !== 'turn_event') return envelope;
  const event = envelope.payload.event;
  if (event.kind !== 'tool_call' && event.kind !== 'tool_call_update') return envelope;
  const nextCall = truncateToolCallOutputPreview(event.call, maxToolOutputChars);
  if (nextCall === event.call) return envelope;
  return {
    ...envelope,
    payload: {
      ...envelope.payload,
      event: { ...event, call: nextCall },
    },
  };
}

export function guardActiveTurnsPreview<T extends { toolCalls: Record<string, NormalizedToolCall> }>(
  turns: readonly T[],
  maxToolOutputChars = DEFAULT_MAX_TOOL_OUTPUT_PREVIEW_CHARS,
): T[] {
  let anyChanged = false;
  const nextTurns = turns.map((turn) => {
    let callsChanged = false;
    const nextCalls: Record<string, NormalizedToolCall> = {};
    for (const [id, call] of Object.entries(turn.toolCalls)) {
      const guarded = truncateToolCallOutputPreview(call, maxToolOutputChars);
      if (guarded !== call) callsChanged = true;
      nextCalls[id] = guarded;
    }
    if (!callsChanged) return turn;
    anyChanged = true;
    return { ...turn, toolCalls: nextCalls };
  });
  return anyChanged ? nextTurns : (turns as T[]);
}

type DeltaTurnEvent = Extract<
  Extract<DaemonStreamEnvelope['payload'], { type: 'turn_event' }>['event'],
  { kind: 'text_delta' | 'thinking_delta' }
>;

function isCoalescibleDeltaEnvelope(envelope: DaemonStreamEnvelope): boolean {
  if (envelope.payload.type !== 'turn_event') return false;
  const kind = envelope.payload.event.kind;
  return kind === 'text_delta' || kind === 'thinking_delta';
}

function deltaOriginKey(env: DaemonStreamEnvelope): string | null {
  if (!isCoalescibleDeltaEnvelope(env) || env.payload.type !== 'turn_event') return null;
  const ev = env.payload.event;
  return `${env.conversationId ?? ''}::${env.threadId ?? ''}::${Boolean(env.isReplay)}::${env.payload.daemonSessionId}::${ev.turnId}::${ev.partnerId}::${ev.kind}`;
}

function canMergeDeltaEnvelopes(prev: DaemonStreamEnvelope, next: DaemonStreamEnvelope): boolean {
  const prevKey = deltaOriginKey(prev);
  return prevKey !== null && prevKey === deltaOriginKey(next);
}

function mergeDeltaEnvelopes(prev: DaemonStreamEnvelope, next: DaemonStreamEnvelope): DaemonStreamEnvelope {
  if (prev.payload.type !== 'turn_event' || next.payload.type !== 'turn_event') return next;
  const prevEv = prev.payload.event as DeltaTurnEvent;
  const nextEv = next.payload.event as DeltaTurnEvent;
  return {
    ...next,
    payload: {
      ...next.payload,
      event: {
        ...nextEv,
        delta: `${prevEv.delta}${nextEv.delta}`,
      },
    },
  };
}

export function createSseDeltaCoalescer(options: SseDeltaCoalescerOptions): SseDeltaCoalescer {
  const coalesceMs = options.coalesceMs ?? DEFAULT_DELTA_COALESCE_MS;
  const maxToolOutputChars = options.maxToolOutputPreviewChars ?? DEFAULT_MAX_TOOL_OUTPUT_PREVIEW_CHARS;
  let pending: DaemonStreamEnvelope[] = [];
  let timer: ReturnType<typeof setTimeout> | null = null;

  const clearTimer = (): void => {
    if (timer === null) return;
    clearTimeout(timer);
    timer = null;
  };

  const flush = (): void => {
    clearTimer();
    if (pending.length === 0) return;
    const batch = pending;
    pending = [];
    options.onFlush(batch);
  };

  const enqueue = (rawEnvelope: DaemonStreamEnvelope): void => {
    const envelope = guardEnvelopePayloadSize(rawEnvelope, maxToolOutputChars);
    if (coalesceMs <= 0 || !isCoalescibleDeltaEnvelope(envelope)) {
      flush();
      options.onFlush([envelope]);
      return;
    }
    const lastIdx = pending.length - 1;
    if (lastIdx >= 0 && canMergeDeltaEnvelopes(pending[lastIdx], envelope)) {
      pending[lastIdx] = mergeDeltaEnvelopes(pending[lastIdx], envelope);
    } else {
      pending.push(envelope);
    }
    if (timer === null) {
      timer = setTimeout(flush, coalesceMs);
      timer.unref?.();
    }
  };

  const dispose = (): void => {
    clearTimer();
    pending = [];
  };

  return { enqueue, flush, dispose, pendingCount: () => pending.length };
}
