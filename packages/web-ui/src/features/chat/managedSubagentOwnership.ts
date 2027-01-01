/**
 * Purpose: Pure DOM-free ownership matcher attributing MCP/Broker managed subagent runs to the partner message or active turn that spawned them.
 * Context: Keeps MCP-spawned subagents anchored inside their spawning partner's execution process instead of floating as orphan timeline rows.
 * Exports/Usage: Export ManagedRunOwnershipMap and assignManagedRunsToOwners from './managedSubagentOwnership.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true), ../../types/index.ts, ../sidebar/sidebarSubagentTree.ts.
 */
import {
  extractHistoricalTrajectory,
  type ActivePartnerTurn,
  type ChatMessageRecord,
  type ManagedHarnessRunRecord,
} from '../../types/index.ts';
import { extractManagedRunIdFromToolCall } from '../sidebar/sidebarSubagentTree.ts';

export interface ManagedRunOwnershipMap {
  readonly byMessageId: Readonly<Record<string, readonly ManagedHarnessRunRecord[]>>;
  readonly byTurnId: Readonly<Record<string, readonly ManagedHarnessRunRecord[]>>;
}

const WINDOW_SLACK_MS = 10_000;
const FALLBACK_MAX_GAP_MS = 180_000;

function parseMs(iso?: string | null): number | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

function readMessageDurationMs(msg: ChatMessageRecord): number {
  const proc = msg.meta?.processSummary as Record<string, unknown> | undefined;
  const fromProc = proc && typeof proc.durationMs === 'number' && Number.isFinite(proc.durationMs) && proc.durationMs >= 0
    ? proc.durationMs
    : 0;
  if (fromProc > 0) return fromProc;
  const raw = msg.meta?.durationMs;
  return typeof raw === 'number' && Number.isFinite(raw) && raw >= 0 ? raw : 0;
}

function findExactTurnMatch(runId: string, activeTurns: readonly ActivePartnerTurn[]): string | null {
  for (const turn of activeTurns) {
    for (const id of turn.toolCallOrder) {
      const call = turn.toolCalls[id];
      if (call && extractManagedRunIdFromToolCall(call) === runId) return turn.turnId;
    }
  }
  return null;
}

function findExactMessageMatch(runId: string, messages: readonly ChatMessageRecord[]): string | null {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i];
    if (msg.senderKind !== 'partner') continue;
    const traj = extractHistoricalTrajectory(msg);
    if (!traj?.toolCalls?.length) continue;
    if (traj.toolCalls.some((call) => extractManagedRunIdFromToolCall(call) === runId)) return msg.id;
  }
  return null;
}

function findWindowMessageMatch(
  run: ManagedHarnessRunRecord,
  runStartMs: number,
  messages: readonly ChatMessageRecord[],
): string | null {
  let bestId: string | null = null;
  let bestDist = Infinity;
  for (const msg of messages) {
    if (msg.senderKind !== 'partner' || msg.senderId !== run.parentPartnerId) continue;
    const endMs = parseMs(msg.createdAt);
    if (endMs === null) continue;
    const startMs = endMs - readMessageDurationMs(msg);
    if (runStartMs >= startMs - WINDOW_SLACK_MS && runStartMs <= endMs + WINDOW_SLACK_MS) {
      const dist = Math.abs(endMs - runStartMs);
      if (dist < bestDist) {
        bestDist = dist;
        bestId = msg.id;
      }
    }
  }
  return bestId;
}

function findOwnerTurnMatch(
  run: ManagedHarnessRunRecord,
  runStartMs: number,
  activeTurns: readonly ActivePartnerTurn[],
): string | null {
  let fallbackId: string | null = null;
  for (const turn of activeTurns) {
    if (turn.partnerId !== run.parentPartnerId) continue;
    const turnStartMs = parseMs(turn.startedAt);
    if (turnStartMs !== null && runStartMs >= turnStartMs - WINDOW_SLACK_MS) {
      if (turn.status === 'running') return turn.turnId;
      fallbackId = turn.turnId;
    }
  }
  return fallbackId;
}

function findNearestOwnerMessage(
  run: ManagedHarnessRunRecord,
  runStartMs: number,
  messages: readonly ChatMessageRecord[],
): string | null {
  let afterId: string | null = null;
  let afterGap = Infinity;
  let beforeId: string | null = null;
  let beforeGap = Infinity;
  for (const msg of messages) {
    if (msg.senderKind !== 'partner' || msg.senderId !== run.parentPartnerId) continue;
    const endMs = parseMs(msg.createdAt);
    if (endMs === null) continue;
    const diff = endMs - runStartMs;
    if (diff >= 0 && diff < afterGap) {
      afterGap = diff;
      afterId = msg.id;
    } else if (diff < 0 && -diff <= FALLBACK_MAX_GAP_MS && -diff < beforeGap) {
      beforeGap = -diff;
      beforeId = msg.id;
    }
  }
  return afterId ?? beforeId;
}

function pushBucket(map: Record<string, ManagedHarnessRunRecord[]>, key: string, run: ManagedHarnessRunRecord): void {
  const existing = map[key];
  if (existing) existing.push(run);
  else map[key] = [run];
}

/** Attributes each MCP-managed subagent run to the exact partner turn or settled message that spawned it. */
export function assignManagedRunsToOwners(
  runs: readonly ManagedHarnessRunRecord[],
  messages: readonly ChatMessageRecord[],
  activeTurns: readonly ActivePartnerTurn[],
): ManagedRunOwnershipMap {
  const byMessageId: Record<string, ManagedHarnessRunRecord[]> = {};
  const byTurnId: Record<string, ManagedHarnessRunRecord[]> = {};
  if (runs.length === 0) return { byMessageId, byTurnId };

  const sorted = [...runs].sort((a, b) => (parseMs(a.startedAt) ?? 0) - (parseMs(b.startedAt) ?? 0));
  for (const run of sorted) {
    const exactTurn = findExactTurnMatch(run.runId, activeTurns);
    if (exactTurn) { pushBucket(byTurnId, exactTurn, run); continue; }
    const exactMsg = findExactMessageMatch(run.runId, messages);
    if (exactMsg) { pushBucket(byMessageId, exactMsg, run); continue; }

    const runStartMs = parseMs(run.startedAt);
    if (runStartMs === null) continue;
    const windowMsg = findWindowMessageMatch(run, runStartMs, messages);
    if (windowMsg) { pushBucket(byMessageId, windowMsg, run); continue; }
    const ownerTurn = findOwnerTurnMatch(run, runStartMs, activeTurns);
    if (ownerTurn) { pushBucket(byTurnId, ownerTurn, run); continue; }
    const nearestMsg = findNearestOwnerMessage(run, runStartMs, messages);
    if (nearestMsg) pushBucket(byMessageId, nearestMsg, run);
  }
  return { byMessageId, byTurnId };
}
