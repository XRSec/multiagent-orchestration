/**
 * Purpose: Priority-ranked turn matching and multi-segment contiguous merge for raw CLI session trajectories.
 * Context: Reassembles multi-announcement Antigravity turns (plus intermediate tool-only turns) into a single matched trajectory.
 * Exports/Usage: Export selectMatchedTurn and mergeTrajectoryTurns for TrajectoryCacheReader.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly TS), ./trajectory-cache-reader.ts, and ./types.ts.
 */
import type { NormalizedToolCall } from '@multiagent/agent-bridge/contracts';
import type { TurnTrajectorySegment } from '../orchestrator/turn-segments.ts';
import type { SessionTrajectoryTurn } from './trajectory-cache-reader.ts';
import type { MessageTrajectoryMeta } from './types.ts';

interface TurnMatchCandidate {
  readonly start: number;
  readonly end: number;
  readonly matchedCount: number;
  readonly matchedChars: number;
}

const SYNTHETIC_TOOL_ONLY_RE = /^\[Executed \d+ tool steps?\]$/i;
const SHORT_BOUNDARY_RE = /[\s.,;:!?()[\]{}"'。，！？、\-/\\]/;

function normalizeWhitespace(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

function isToolOnlyTurnText(normText: string, normalizedMsg: string): boolean {
  if (!normText) return true;
  if (normText === '[Thinking recorded]' || SYNTHETIC_TOOL_ONLY_RE.test(normText)) {
    return !normalizedMsg.includes(normText);
  }
  return false;
}

function hasCleanBoundary(text: string, idx: number, len: number): boolean {
  const beforeOk = idx === 0 || SHORT_BOUNDARY_RE.test(text[idx - 1]!);
  const afterIdx = idx + len;
  const afterOk = afterIdx >= text.length || SHORT_BOUNDARY_RE.test(text[afterIdx]!);
  return beforeOk && afterOk;
}

function findSegmentPosition(haystack: string, needle: string, fromIdx: number): number {
  if (needle.length < 2) return -1;
  let pos = haystack.indexOf(needle, fromIdx);
  if (needle.length >= 4) return pos;
  while (pos !== -1) {
    if (hasCleanBoundary(haystack, pos, needle.length)) return pos;
    pos = haystack.indexOf(needle, pos + 1);
  }
  return -1;
}

function findContiguousCandidate(
  turns: readonly SessionTrajectoryTurn[],
  normalizedMsg: string,
  startIdx: number,
): TurnMatchCandidate | undefined {
  const firstText = normalizeWhitespace(turns[startIdx]!.content);
  if (isToolOnlyTurnText(firstText, normalizedMsg) || firstText.length < 2) return undefined;
  const firstPos = findSegmentPosition(normalizedMsg, firstText, 0);
  if (firstPos === -1) return undefined;

  let cursor = firstPos + firstText.length;
  let matchedCount = 1;
  let matchedChars = firstText.length;
  let lastMatchedEnd = startIdx;

  for (let j = startIdx + 1; j < turns.length; j += 1) {
    const segText = normalizeWhitespace(turns[j]!.content);
    if (isToolOnlyTurnText(segText, normalizedMsg)) continue;
    const pos = findSegmentPosition(normalizedMsg, segText, cursor);
    if (pos === -1) break;
    cursor = pos + segText.length;
    matchedCount += 1;
    matchedChars += segText.length;
    lastMatchedEnd = j;
  }

  if (matchedCount === 1 && firstText.length < 4 && !hasCleanBoundary(normalizedMsg, firstPos, firstText.length)) {
    return undefined;
  }
  return { start: startIdx, end: lastMatchedEnd, matchedCount, matchedChars };
}

function isBetterCandidate(next: TurnMatchCandidate, current: TurnMatchCandidate | undefined): boolean {
  if (!current) return true;
  if (next.matchedChars !== current.matchedChars) return next.matchedChars > current.matchedChars;
  if (next.matchedCount !== current.matchedCount) return next.matchedCount > current.matchedCount;
  return next.end > current.end;
}

function pickEarlierTimestamp(a: string | undefined, b: string | undefined): string | undefined {
  if (!a) return b;
  if (!b) return a;
  const ta = Date.parse(a);
  const tb = Date.parse(b);
  if (Number.isFinite(ta) && Number.isFinite(tb)) return ta <= tb ? a : b;
  return a <= b ? a : b;
}

function pickLaterTimestamp(a: string | undefined, b: string | undefined): string | undefined {
  if (!a) return b;
  if (!b) return a;
  const ta = Date.parse(a);
  const tb = Date.parse(b);
  if (Number.isFinite(ta) && Number.isFinite(tb)) return ta >= tb ? a : b;
  return a >= b ? a : b;
}

interface MetaAccumulator {
  readonly toolCalls: NormalizedToolCall[];
  readonly thinkingParts: string[];
  readonly segments: TurnTrajectorySegment[];
  startedAt?: string;
  completedAt?: string;
  durationSum: number;
  hasDuration: boolean;
  stepCountSum: number;
  hasStepCount: boolean;
  model?: string;
  agentName?: string | null;
  interrupted: boolean;
  interruptReason?: string;
}

function accumulateTrajectoryMeta(acc: MetaAccumulator, meta: MessageTrajectoryMeta): void {
  acc.toolCalls.push(...meta.toolCalls);
  const trimmedThinking = meta.thinking?.trim();
  if (trimmedThinking) acc.thinkingParts.push(trimmedThinking);
  if (meta.segments?.length) acc.segments.push(...meta.segments);
  acc.startedAt = pickEarlierTimestamp(acc.startedAt, meta.startedAt);
  acc.completedAt = pickLaterTimestamp(acc.completedAt, meta.completedAt);
  if (typeof meta.durationMs === 'number') { acc.durationSum += meta.durationMs; acc.hasDuration = true; }
  if (typeof meta.stepCount === 'number') { acc.stepCountSum += meta.stepCount; acc.hasStepCount = true; }
  if (meta.model) acc.model = meta.model;
  if (acc.agentName === undefined && meta.agentName !== undefined) acc.agentName = meta.agentName;
  if (meta.interrupted) acc.interrupted = true;
  if (meta.interruptReason) acc.interruptReason = meta.interruptReason;
}

function buildMergedMetaCore(acc: MetaAccumulator): Pick<
  MessageTrajectoryMeta,
  'thinking' | 'durationMs' | 'startedAt' | 'completedAt' | 'toolCalls' | 'segments'
> {
  const thinking = acc.thinkingParts.join('\n\n');
  return {
    ...(thinking ? { thinking } : {}),
    ...(acc.hasDuration ? { durationMs: acc.durationSum } : {}),
    ...(acc.startedAt ? { startedAt: acc.startedAt } : {}),
    ...(acc.completedAt ? { completedAt: acc.completedAt } : {}),
    toolCalls: acc.toolCalls,
    ...(acc.segments.length > 0 ? { segments: acc.segments } : {}),
  };
}

function buildMergedMetaDetails(acc: MetaAccumulator): Pick<
  MessageTrajectoryMeta,
  'model' | 'agentName' | 'stepCount' | 'interrupted' | 'interruptReason'
> {
  return {
    ...(acc.model ? { model: acc.model } : {}),
    ...(acc.agentName !== undefined ? { agentName: acc.agentName } : {}),
    ...(acc.hasStepCount ? { stepCount: acc.stepCountSum } : {}),
    ...(acc.interrupted ? { interrupted: true } : {}),
    ...(acc.interruptReason ? { interruptReason: acc.interruptReason } : {}),
  };
}

function mergeTrajectoryMetas(metas: readonly MessageTrajectoryMeta[]): MessageTrajectoryMeta | undefined {
  if (metas.length === 0) return undefined;
  if (metas.length === 1) return metas[0];
  const acc: MetaAccumulator = {
    toolCalls: [],
    thinkingParts: [],
    segments: [],
    durationSum: 0,
    hasDuration: false,
    stepCountSum: 0,
    hasStepCount: false,
    interrupted: false,
  };
  for (const meta of metas) accumulateTrajectoryMeta(acc, meta);
  return {
    ...buildMergedMetaCore(acc),
    ...buildMergedMetaDetails(acc),
  };
}

export function mergeTrajectoryTurns(slice: readonly SessionTrajectoryTurn[]): SessionTrajectoryTurn {
  if (slice.length === 1) return slice[0]!;
  const first = slice[0]!;
  const last = slice[slice.length - 1]!;
  const userText = slice.find((t) => Boolean(t.userText))?.userText;
  const content = slice.map((t) => t.content.trim()).filter((c) => c.length > 0).join('\n\n');
  const metas = slice.map((t) => t.trajectory).filter((m): m is MessageTrajectoryMeta => Boolean(m));
  const mergedTrajectory = mergeTrajectoryMetas(metas);
  return {
    ...(first.turnId ? { turnId: first.turnId } : {}),
    createdAt: last.createdAt,
    ...(userText ? { userText } : {}),
    content,
    ...(mergedTrajectory ? { trajectory: mergedTrajectory } : {}),
  };
}

function findExactContentTurn(
  turns: readonly SessionTrajectoryTurn[],
  trimmedMsg: string,
): SessionTrajectoryTurn | undefined {
  for (let i = turns.length - 1; i >= 0; i -= 1) {
    if (turns[i]!.content.trim() === trimmedMsg) return turns[i];
  }
  return undefined;
}

function findBestContiguousTurn(
  turns: readonly SessionTrajectoryTurn[],
  trimmedMsg: string,
): SessionTrajectoryTurn | undefined {
  const normalizedMsg = normalizeWhitespace(trimmedMsg);
  if (!normalizedMsg) return undefined;
  let best: TurnMatchCandidate | undefined;
  for (let i = turns.length - 1; i >= 0; i -= 1) {
    const candidate = findContiguousCandidate(turns, normalizedMsg, i);
    if (candidate && isBetterCandidate(candidate, best)) best = candidate;
  }
  return best ? mergeTrajectoryTurns(turns.slice(best.start, best.end + 1)) : undefined;
}

export function selectMatchedTurn(
  turns: readonly SessionTrajectoryTurn[],
  turnId?: string,
  messageContent?: string,
): SessionTrajectoryTurn | undefined {
  if (turns.length === 0) return undefined;
  const byId = turnId ? turns.find((t) => t.turnId === turnId) : undefined;
  if (byId) return byId;
  const trimmedMsg = messageContent?.trim();
  if (trimmedMsg) {
    const exact = findExactContentTurn(turns, trimmedMsg);
    if (exact) return exact;
    const contiguous = findBestContiguousTurn(turns, trimmedMsg);
    if (contiguous) return contiguous;
  }
  return turns[turns.length - 1];
}
