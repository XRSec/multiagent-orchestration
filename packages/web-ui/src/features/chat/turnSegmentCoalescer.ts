/**
 * Purpose: Pure segment coalescing and concise step-target helpers for multi-round tool loops.
 * Context: Collapses fragmented `thinking -> tools -> thinking -> tools` runs between narration texts and formats `#L` / command hints.
 * Exports/Usage: Export coalesceLiveTurnSegments, hasActiveTrailingThinkingSegment, extractCallLineRangeLabel, summarizeFallbackCommand, formatConciseTargetHint, and formatSemanticGroupHint.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true), ../../types/index.ts, ./trajectoryModel.ts.
 */
import type { NormalizedToolCall, TurnTrajectorySegment } from '../../types/index.ts';
import type { StepCallDetail } from './trajectoryModel.ts';

type ToolsSegment = Extract<TurnTrajectorySegment, { kind: 'tools' }>;
type ThinkingSegment = Extract<TurnTrajectorySegment, { kind: 'thinking' }>;

const START_LINE_KEYS = ['StartLine', 'startLine', 'start_line'] as const;
const END_LINE_KEYS = ['EndLine', 'endLine', 'end_line'] as const;
const COMMAND_KEYS = ['CommandLine', 'command', 'cmd', 'script'] as const;
const LEADING_CD_RE = /^(?:cd\s+(?:'[^']*'|"[^"]*"|\S+)\s*(?:&&|;)\s*)+/i;
const MAX_CMD_SUMMARY_LEN = 48;
const MAX_HINT_CMD_LEN = 28;

function isVisibleNarrationSegment(seg: TurnTrajectorySegment): boolean {
  if (seg.kind !== 'text') return false;
  const trimmed = seg.text.trim();
  return trimmed.length > 0 && trimmed !== 'NO_REPLY';
}

function pickBoundaryTimestamp(timestamps: readonly string[], mode: 'earliest' | 'latest'): string {
  let best = '';
  let bestMs = mode === 'earliest' ? Number.POSITIVE_INFINITY : Number.NEGATIVE_INFINITY;
  for (const raw of timestamps) {
    if (!raw) continue;
    const ms = Date.parse(raw);
    if (!Number.isFinite(ms)) {
      if (!best) best = raw;
      continue;
    }
    const isBetter = mode === 'earliest' ? ms < bestMs : ms > bestMs;
    if (isBetter) {
      bestMs = ms;
      best = raw;
    }
  }
  return best;
}

function mergeToolsSegments(toolsRuns: readonly ToolsSegment[]): ToolsSegment {
  const seen = new Set<string>();
  const callIds: string[] = [];
  for (const seg of toolsRuns) {
    for (const id of seg.callIds) {
      if (id && !seen.has(id)) {
        seen.add(id);
        callIds.push(id);
      }
    }
  }
  return {
    kind: 'tools',
    callIds,
    startedAt: pickBoundaryTimestamp(toolsRuns.map((s) => s.startedAt), 'earliest'),
    updatedAt: pickBoundaryTimestamp(toolsRuns.map((s) => s.updatedAt || s.startedAt), 'latest'),
  };
}

function mergeTrailingThinking(segments: readonly TurnTrajectorySegment[]): ThinkingSegment | null {
  const nonEmpty = segments.filter((s): s is ThinkingSegment => s.kind === 'thinking' && s.text.trim().length > 0);
  if (nonEmpty.length === 0) return null;
  if (nonEmpty.length === 1) return nonEmpty[0];
  return {
    kind: 'thinking',
    text: nonEmpty.map((s) => s.text.trim()).join('\n\n'),
    startedAt: pickBoundaryTimestamp(nonEmpty.map((s) => s.startedAt), 'earliest'),
    updatedAt: pickBoundaryTimestamp(nonEmpty.map((s) => s.updatedAt || s.startedAt), 'latest'),
  };
}

function flushNonTextRun(
  out: TurnTrajectorySegment[],
  run: readonly TurnTrajectorySegment[],
  _toolCallsById: Readonly<Record<string, NormalizedToolCall>>,
): void {
  if (run.length === 0) return;
  let lastToolsIdx = -1;
  const toolsRuns: ToolsSegment[] = [];
  for (let idx = 0; idx < run.length; idx += 1) {
    const seg = run[idx];
    if (seg.kind === 'tools' && seg.callIds.length > 0) {
      toolsRuns.push(seg);
      lastToolsIdx = idx;
    }
  }
  if (toolsRuns.length < 2) {
    out.push(...run);
    return;
  }
  out.push(mergeToolsSegments(toolsRuns));
  const trailingThinking = mergeTrailingThinking(run.slice(lastToolsIdx + 1));
  if (trailingThinking) out.push(trailingThinking);
}

/**
 * Coalesces multi-round `thinking`/`tools` runs between visible `text` boundaries into a single unified
 * `tools` segment (plus active trailing `thinking` if present), while keeping 0- or 1-tool runs untouched.
 */
export function coalesceLiveTurnSegments(
  segments: readonly TurnTrajectorySegment[],
  toolCallsById: Readonly<Record<string, NormalizedToolCall>>,
): TurnTrajectorySegment[] {
  if (segments.length <= 1) return [...segments];
  const out: TurnTrajectorySegment[] = [];
  let run: TurnTrajectorySegment[] = [];
  for (const seg of segments) {
    if (seg.kind === 'text') {
      if (!isVisibleNarrationSegment(seg)) continue;
      flushNonTextRun(out, run, toolCallsById);
      run = [];
      out.push(seg);
    } else {
      run.push(seg);
    }
  }
  flushNonTextRun(out, run, toolCallsById);
  return out;
}

function pickPositiveIntArg(args: Record<string, unknown>, keys: readonly string[]): number | null {
  for (const key of keys) {
    const val = args[key];
    if (typeof val === 'number' && Number.isFinite(val) && val >= 1) return Math.floor(val);
    if (typeof val === 'string' && /^\d+$/.test(val.trim())) {
      const parsed = Number.parseInt(val.trim(), 10);
      if (parsed >= 1) return parsed;
    }
  }
  return null;
}

/** Extracts `#L10-45` or `#L10` line-range annotation from tool call arguments, or `null` if absent. */
export function extractCallLineRangeLabel(call: NormalizedToolCall): string | null {
  const args = call.arguments;
  const start = pickPositiveIntArg(args, START_LINE_KEYS);
  if (start === null) return null;
  const end = pickPositiveIntArg(args, END_LINE_KEYS);
  if (end !== null && end > start) return `#L${start}-${end}`;
  return `#L${start}`;
}

function truncateSingleLine(raw: string, maxLen: number): string {
  const single = raw.replace(/\s+/g, ' ').trim();
  if (single.length <= maxLen) return single;
  return `${single.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`;
}

/** Extracts a concise single-line command snippet when `semanticSummary` is unavailable. */
export function summarizeFallbackCommand(call: NormalizedToolCall): string {
  for (const key of COMMAND_KEYS) {
    const val = call.arguments[key];
    if (typeof val !== 'string' || !val.trim()) continue;
    const collapsed = val.replace(/\s+/g, ' ').trim();
    const stripped = collapsed.replace(LEADING_CD_RE, '').trim();
    return truncateSingleLine(stripped || collapsed, MAX_CMD_SUMMARY_LEN);
  }
  return call.summary?.trim() ? truncateSingleLine(call.summary, MAX_CMD_SUMMARY_LEN) : '';
}

function extractDetailTargetHint(detail: StepCallDetail): string {
  if (detail.category === 'plan') return '';
  if (detail.category === 'command') {
    const cmd = detail.semanticSummary?.trim() || summarizeFallbackCommand(detail.call) || detail.targetSnippet.trim();
    return cmd ? truncateSingleLine(cmd, MAX_HINT_CMD_LEN) : '';
  }
  return detail.targetSnippet.trim() || detail.mcpLabel?.trim() || '';
}

/** Extracts 1-2 short file basenames or command snippets for group summaries lacking explicit focus titles. */
export function formatConciseTargetHint(details: readonly StepCallDetail[]): string | null {
  const seen = new Set<string>();
  const hints: string[] = [];
  for (const detail of details) {
    const hint = extractDetailTargetHint(detail);
    if (!hint || seen.has(hint)) continue;
    seen.add(hint);
    hints.push(hint);
    if (hints.length >= 2) break;
  }
  return hints.length > 0 ? hints.join(', ') : null;
}

function extractSemanticHintRaw(detail: StepCallDetail): string {
  if (detail.category === 'plan') return '';
  if (detail.category === 'command') return detail.semanticSummary?.trim() ?? '';
  return detail.semanticSummary?.trim() || detail.targetSnippet.trim() || detail.mcpLabel?.trim() || '';
}

/** Extracts up to 2 semantic tool descriptions or file/MCP targets without leaking raw shell CommandLine text. */
export function formatSemanticGroupHint(details: readonly StepCallDetail[]): string | null {
  const seen = new Set<string>();
  const hints: string[] = [];
  for (const detail of details) {
    const raw = extractSemanticHintRaw(detail);
    if (!raw) continue;
    const hint = truncateSingleLine(raw, 36);
    if (!hint || seen.has(hint)) continue;
    seen.add(hint);
    hints.push(hint);
    if (hints.length >= 2) break;
  }
  return hints.length > 0 ? hints.join(' · ') : null;
}

/**
 * Returns true when a live segmented turn already renders an active trailing `ThinkingFold`
 * and has no active (`running`/`pending`) tool calls needing a separate footer working line.
 */
function hasRunningOrPendingCall(toolCallsById: Readonly<Record<string, NormalizedToolCall>>): boolean {
  for (const call of Object.values(toolCallsById)) {
    if (call.status === 'running' || call.status === 'pending') return true;
  }
  return false;
}

function pickLastSignificantSegment(coalesced: readonly TurnTrajectorySegment[]): TurnTrajectorySegment | null {
  for (let i = coalesced.length - 1; i >= 0; i -= 1) {
    const seg = coalesced[i];
    if (seg.kind === 'text' && !isVisibleNarrationSegment(seg)) continue;
    return seg;
  }
  return null;
}

export function hasActiveTrailingThinkingSegment(
  segments: readonly TurnTrajectorySegment[] | undefined,
  toolCallsById: Readonly<Record<string, NormalizedToolCall>>,
): boolean {
  if (!segments || segments.length === 0 || hasRunningOrPendingCall(toolCallsById)) return false;
  const last = pickLastSignificantSegment(coalesceLiveTurnSegments(segments, toolCallsById));
  return Boolean(last && last.kind === 'thinking' && last.text.trim().length > 0);
}
