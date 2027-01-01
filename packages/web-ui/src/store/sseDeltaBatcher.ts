/**
 * Purpose: Animation-frame and visibility-aware batching for high-frequency SSE text_delta and thinking_delta turn events.
 * Context: Coalesces bursty streaming deltas to at most one React store commit per frame, pauses delta commits when hidden, and flushes once on return to visible.
 * Exports/Usage: Export isBatchableDeltaEnvelope, createSseDeltaBatcher, DeltaBatcherOptions, VisibilityAdapter, and SseDeltaBatcher.
 * Prerequisites: ../types/index.ts.
 */
import type { DaemonStreamEnvelope } from '../types/index.ts';

export interface VisibilityAdapter {
  getVisibilityState(): string;
  subscribe(listener: () => void): () => void;
  setHiddenAttribute?(hidden: boolean): void;
}

export interface DeltaBatcherOptions {
  /** Force immediate synchronous passthrough (used when tests provide deterministic schedulers or opt out). */
  synchronous?: boolean;
  /** Frame scheduler override (defaults to globalThis.requestAnimationFrame when present). */
  scheduleFrame?: (callback: () => void) => number;
  /** Frame cancellation override (defaults to globalThis.cancelAnimationFrame when present). */
  cancelFrame?: (handle: number) => void;
  /** Visibility source override (defaults to globalThis.document when available). */
  visibility?: VisibilityAdapter;
}

export interface SseDeltaBatcher {
  enqueue(envelope: DaemonStreamEnvelope): void;
  flush(): void;
  dispose(): void;
  pendingCount(): number;
  isVisibilityPaused(): boolean;
}

interface BatcherRuntime {
  readonly schedule: ((cb: () => void) => number) | null;
  readonly cancel: ((id: number) => void) | null;
  readonly visibility: VisibilityAdapter;
  readonly onFlush: (envelopes: readonly DaemonStreamEnvelope[]) => void;
  pending: DaemonStreamEnvelope[];
  frameHandle: number | null;
  hidden: boolean;
}

export const MAX_HIDDEN_PENDING_DELTAS = 256;

export function isBatchableDeltaEnvelope(envelope: DaemonStreamEnvelope): boolean {
  if (envelope.payload.type !== 'turn_event') return false;
  const kind = envelope.payload.event.kind;
  return kind === 'text_delta' || kind === 'thinking_delta';
}

function canCoalesceDeltaEnvelopes(a: DaemonStreamEnvelope, b: DaemonStreamEnvelope): boolean {
  if (a.payload.type !== 'turn_event' || b.payload.type !== 'turn_event') return false;
  if (a.conversationId !== b.conversationId || (a.threadId ?? null) !== (b.threadId ?? null)) return false;
  if (a.payload.daemonSessionId !== b.payload.daemonSessionId) return false;
  const ea = a.payload.event;
  const eb = b.payload.event;
  return ea.turnId === eb.turnId && ea.partnerId === eb.partnerId && ea.kind === eb.kind;
}

function mergeDeltaEnvelopes(a: DaemonStreamEnvelope, b: DaemonStreamEnvelope): DaemonStreamEnvelope {
  if (a.payload.type !== 'turn_event' || b.payload.type !== 'turn_event') return b;
  const ea = a.payload.event as { kind: 'text_delta' | 'thinking_delta'; delta: string };
  const eb = b.payload.event as { kind: 'text_delta' | 'thinking_delta'; delta: string };
  return {
    ...b,
    payload: {
      ...b.payload,
      event: { ...b.payload.event, delta: `${ea.delta}${eb.delta}` } as DaemonStreamEnvelope['payload'] extends { type: 'turn_event' } ? DaemonStreamEnvelope['payload']['event'] : never,
    },
  };
}

function coalescePendingDeltas(pending: readonly DaemonStreamEnvelope[]): DaemonStreamEnvelope[] {
  const out: DaemonStreamEnvelope[] = [];
  for (const env of pending) {
    const prev = out.length > 0 ? out[out.length - 1] : null;
    if (prev && canCoalesceDeltaEnvelopes(prev, env)) out[out.length - 1] = mergeDeltaEnvelopes(prev, env);
    else out.push(env);
  }
  return out;
}

function resolveFrameScheduler(options?: DeltaBatcherOptions): {
  schedule: ((cb: () => void) => number) | null;
  cancel: ((id: number) => void) | null;
} {
  if (options?.synchronous) return { schedule: null, cancel: null };
  const schedule =
    options?.scheduleFrame ??
    (typeof globalThis.requestAnimationFrame === 'function'
      ? (cb: () => void) => globalThis.requestAnimationFrame(cb)
      : null);
  const cancel =
    options?.cancelFrame ??
    (typeof globalThis.cancelAnimationFrame === 'function'
      ? (id: number) => globalThis.cancelAnimationFrame(id)
      : null);
  return { schedule, cancel };
}

function resolveVisibilityAdapter(options?: DeltaBatcherOptions): VisibilityAdapter {
  if (options?.visibility) return options.visibility;
  const doc = (globalThis as { document?: Document }).document;
  if (!doc || typeof doc.addEventListener !== 'function') {
    return { getVisibilityState: () => 'visible', subscribe: () => () => undefined };
  }
  return {
    getVisibilityState: () => doc.visibilityState,
    subscribe: (listener) => {
      doc.addEventListener('visibilitychange', listener);
      return () => doc.removeEventListener('visibilitychange', listener);
    },
    setHiddenAttribute: (hidden) => {
      const root = doc.documentElement;
      if (!root) return;
      if (hidden) root.dataset.windowHidden = 'true';
      else delete root.dataset.windowHidden;
    },
  };
}

function cancelScheduledFrame(rt: BatcherRuntime): void {
  if (rt.frameHandle === null) return;
  const handle = rt.frameHandle;
  rt.frameHandle = null;
  rt.cancel?.(handle);
}

function flushBatcher(rt: BatcherRuntime): void {
  cancelScheduledFrame(rt);
  if (rt.pending.length === 0) return;
  const batch = rt.pending;
  rt.pending = [];
  rt.onFlush(batch);
}

function enqueueBatcherEnvelope(rt: BatcherRuntime, envelope: DaemonStreamEnvelope): void {
  if (!rt.schedule || !isBatchableDeltaEnvelope(envelope)) {
    flushBatcher(rt);
    rt.onFlush([envelope]);
    return;
  }
  if (rt.hidden && rt.pending.length >= MAX_HIDDEN_PENDING_DELTAS) {
    rt.pending = coalescePendingDeltas(rt.pending);
    if (rt.pending.length >= MAX_HIDDEN_PENDING_DELTAS) flushBatcher(rt);
  }
  rt.pending.push(envelope);
  if (!rt.hidden && rt.frameHandle === null) {
    rt.frameHandle = rt.schedule(() => {
      rt.frameHandle = null;
      if (!rt.hidden) flushBatcher(rt);
    });
  }
}

function subscribeVisibilityPause(rt: BatcherRuntime): () => void {
  if (!rt.schedule) return () => undefined;
  return rt.visibility.subscribe(() => {
    const nextHidden = rt.visibility.getVisibilityState() === 'hidden';
    if (nextHidden === rt.hidden) return;
    rt.hidden = nextHidden;
    rt.visibility.setHiddenAttribute?.(nextHidden);
    if (nextHidden) cancelScheduledFrame(rt);
    else flushBatcher(rt);
  });
}

export function createSseDeltaBatcher(
  onFlush: (envelopes: readonly DaemonStreamEnvelope[]) => void,
  options?: DeltaBatcherOptions,
): SseDeltaBatcher {
  const { schedule, cancel } = resolveFrameScheduler(options);
  const visibility = resolveVisibilityAdapter(options);
  const rt: BatcherRuntime = {
    schedule, cancel, visibility, onFlush, pending: [], frameHandle: null,
    hidden: Boolean(schedule) && visibility.getVisibilityState() === 'hidden',
  };
  visibility.setHiddenAttribute?.(rt.hidden);
  const unsubVisibility = subscribeVisibilityPause(rt);

  return {
    enqueue: (env) => enqueueBatcherEnvelope(rt, env),
    flush: () => flushBatcher(rt),
    dispose: () => { unsubVisibility(); visibility.setHiddenAttribute?.(false); flushBatcher(rt); },
    pendingCount: () => rt.pending.length,
    isVisibilityPaused: () => rt.hidden,
  };
}
