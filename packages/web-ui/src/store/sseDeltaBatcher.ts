/**
 * Purpose: Animation-frame batching for high-frequency SSE text_delta and thinking_delta turn events.
 * Context: Coalesces bursty streaming deltas to at most one React store commit per frame while preserving strict ordering before any non-delta event.
 * Exports/Usage: Export isBatchableDeltaEnvelope, createSseDeltaBatcher, DeltaBatcherOptions, and SseDeltaBatcher.
 * Prerequisites: ../types/index.ts.
 */
import type { DaemonStreamEnvelope } from '../types/index.ts';

export interface DeltaBatcherOptions {
  /** Force immediate synchronous passthrough (used when tests provide deterministic schedulers or opt out). */
  synchronous?: boolean;
  /** Frame scheduler override (defaults to globalThis.requestAnimationFrame when present). */
  scheduleFrame?: (callback: () => void) => number;
  /** Frame cancellation override (defaults to globalThis.cancelAnimationFrame when present). */
  cancelFrame?: (handle: number) => void;
}

export interface SseDeltaBatcher {
  enqueue(envelope: DaemonStreamEnvelope): void;
  flush(): void;
  dispose(): void;
  pendingCount(): number;
}

export function isBatchableDeltaEnvelope(envelope: DaemonStreamEnvelope): boolean {
  if (envelope.payload.type !== 'turn_event') return false;
  const kind = envelope.payload.event.kind;
  return kind === 'text_delta' || kind === 'thinking_delta';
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

export function createSseDeltaBatcher(
  onFlush: (envelopes: readonly DaemonStreamEnvelope[]) => void,
  options?: DeltaBatcherOptions,
): SseDeltaBatcher {
  const { schedule, cancel } = resolveFrameScheduler(options);
  let pending: DaemonStreamEnvelope[] = [];
  let frameHandle: number | null = null;

  const cancelPendingFrame = (): void => {
    if (frameHandle === null) return;
    const handle = frameHandle;
    frameHandle = null;
    cancel?.(handle);
  };

  const flush = (): void => {
    cancelPendingFrame();
    if (pending.length === 0) return;
    const batch = pending;
    pending = [];
    onFlush(batch);
  };

  const enqueue = (envelope: DaemonStreamEnvelope): void => {
    if (!schedule || !isBatchableDeltaEnvelope(envelope)) {
      flush();
      onFlush([envelope]);
      return;
    }
    pending.push(envelope);
    if (frameHandle === null) {
      frameHandle = schedule(() => {
        frameHandle = null;
        flush();
      });
    }
  };

  const dispose = (): void => {
    flush();
  };

  return {
    enqueue,
    flush,
    dispose,
    pendingCount: () => pending.length,
  };
}
