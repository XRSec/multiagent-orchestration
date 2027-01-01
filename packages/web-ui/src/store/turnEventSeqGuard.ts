/**
 * Purpose: Monotonic stream-sequence deduplication and snapshot-watermark helpers for ActivePartnerTurn state.
 * Context: Prevents duplicate segments/buffers on SSE reconnect replay and stale REST snapshot rollbacks.
 * Exports/Usage: Export isValidTurnSeq, getTurnEventWatermark, shouldSkipTurnEventBySeq, advanceTurnLastEventSeq, isTurnAlreadyPersistedInScope, normalizeSnapshotTurnsWithSeq.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true), ../types/index.ts.
 */
import type { ActivePartnerTurn, ChatMessageRecord } from '../types/index.ts';

export function isValidTurnSeq(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

export function getTurnEventWatermark(turn: ActivePartnerTurn | undefined): number {
  if (!turn) return 0;
  const snap = isValidTurnSeq(turn.snapshotSeq) ? turn.snapshotSeq : 0;
  const last = isValidTurnSeq(turn.lastEventSeq) ? turn.lastEventSeq : 0;
  return Math.max(snap, last);
}

export function shouldSkipTurnEventBySeq(
  existing: ActivePartnerTurn | undefined,
  eventTurnId: string,
  envelopeSeq: number,
): boolean {
  if (!existing || existing.turnId !== eventTurnId) return false;
  if (!isValidTurnSeq(envelopeSeq) || envelopeSeq <= 0) return false;
  return envelopeSeq <= getTurnEventWatermark(existing);
}

export function advanceTurnLastEventSeq(
  turn: ActivePartnerTurn,
  baseLastEventSeq: number | undefined,
  envelopeSeq: number,
): ActivePartnerTurn {
  if (!isValidTurnSeq(envelopeSeq) || envelopeSeq <= 0) return turn;
  const prevLast = isValidTurnSeq(baseLastEventSeq) ? baseLastEventSeq : 0;
  const nextLast = Math.max(prevLast, envelopeSeq);
  return turn.lastEventSeq === nextLast ? turn : { ...turn, lastEventSeq: nextLast };
}

export function isTurnAlreadyPersistedInScope(
  messages: readonly ChatMessageRecord[] | undefined,
  turnId: string,
): boolean {
  if (!messages || messages.length === 0 || !turnId) return false;
  return messages.some((msg) => msg.turnId === turnId && msg.senderKind === 'partner');
}

export function normalizeSnapshotTurnsWithSeq(
  turns: readonly ActivePartnerTurn[],
  fallbackSnapshotSeq?: number,
): ActivePartnerTurn[] {
  if (!isValidTurnSeq(fallbackSnapshotSeq)) return [...turns];
  return turns.map((turn) => (
    turn && !isValidTurnSeq(turn.snapshotSeq) ? { ...turn, snapshotSeq: fallbackSnapshotSeq } : turn
  ));
}
