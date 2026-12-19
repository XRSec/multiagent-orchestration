/**
 * Purpose: Pre-send input boundary guard for active-turn steering across Claude Code and AGY sessions.
 * Context: Rejects unsent steers with INPUT_BOUNDARY_BUSY when no turn is active, the turn changed during async prep, or a permission/elicitation gate is pending.
 * Exports/Usage: Export SteerBoundarySnapshot, SteerInputPayload, SteerPreSendPrepHook, SteerBoundaryOutcome, isSteerBoundaryOpen, runPreSendSteerGuard.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly TS), ../contracts.ts.
 */
import type { ImageAttachment, SessionRunState, SteerFallbackReason } from '../contracts.ts';

export interface SteerBoundarySnapshot {
  readonly closed: boolean;
  readonly state: SessionRunState;
  readonly activeTurnId?: string;
  readonly pendingPromptCount: number;
  readonly hasPendingGate: boolean;
}

export interface SteerInputPayload {
  readonly text: string;
  readonly attachments?: readonly ImageAttachment[];
}

export type SteerPreSendPrepHook = (input: SteerInputPayload) => Promise<void> | void;

export type SteerBoundaryOutcome = {
  outcome: 'injected' | 'fallback_queued';
  reason?: SteerFallbackReason;
};

export interface RunPreSendSteerGuardOptions<TPrepared> {
  readonly sessionId: string;
  readonly readSnapshot: () => SteerBoundarySnapshot;
  readonly prepare: () => Promise<TPrepared> | TPrepared;
  readonly submitPrepared: (prepared: TPrepared, turnId: string) => Promise<SteerBoundaryOutcome> | SteerBoundaryOutcome;
  readonly emitBusyFallback: (turnId: string) => void;
}

function isPromiseLike<T>(value: T | PromiseLike<T>): value is PromiseLike<T> {
  return (
    value !== null &&
    (typeof value === 'object' || typeof value === 'function') &&
    typeof (value as { then?: unknown }).then === 'function'
  );
}

export function isSteerBoundaryOpen(
  snapshot: SteerBoundarySnapshot,
  expectedTurnId?: string,
): boolean {
  if (snapshot.closed || snapshot.state !== 'running') return false;
  if (snapshot.pendingPromptCount <= 0) return false;
  if (snapshot.hasPendingGate) return false;
  if (!snapshot.activeTurnId) return false;
  if (expectedTurnId !== undefined && snapshot.activeTurnId !== expectedTurnId) return false;
  return true;
}

export async function runPreSendSteerGuard<TPrepared>(
  options: RunPreSendSteerGuardOptions<TPrepared>,
): Promise<SteerBoundaryOutcome> {
  const initial = options.readSnapshot();
  if (initial.closed) {
    throw new Error(`Cannot steer closed session "${options.sessionId}"`);
  }
  const capturedTurnId = initial.activeTurnId;
  if (!isSteerBoundaryOpen(initial)) {
    options.emitBusyFallback(capturedTurnId ?? 'session');
    return { outcome: 'fallback_queued', reason: 'INPUT_BOUNDARY_BUSY' };
  }

  const maybePrepared = options.prepare();
  const prepared = isPromiseLike(maybePrepared) ? await maybePrepared : maybePrepared;

  const current = options.readSnapshot();
  if (!isSteerBoundaryOpen(current, capturedTurnId)) {
    options.emitBusyFallback(capturedTurnId ?? 'session');
    return { outcome: 'fallback_queued', reason: 'INPUT_BOUNDARY_BUSY' };
  }

  return options.submitPrepared(prepared, capturedTurnId!);
}
