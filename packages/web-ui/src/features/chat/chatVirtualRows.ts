/**
 * Purpose: Pure virtual row flattening for ScopeMessageStream (messages, dividers, segmented active turn slices, handoffs, permissions).
 * Context: Flattens heavy multi-tool active turns into atomic virtual rows so large sessions mount bounded DOM nodes.
 * Exports/Usage: Export ChatVirtualRow, BuildChatVirtualRowsInput, buildChatVirtualRows, findVirtualRowIndexByMessageId.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true), ../../types/index.ts, ./timelineMerge.ts.
 */
import type {
  ActivePartnerTurn,
  ChatMessageRecord,
  ManagedHarnessRunRecord,
  PermissionTicketRecord,
  TopicThreadRecord,
  TurnTrajectorySegment,
} from '../../types/index.ts';
import { hasLiveTurnProcessContent } from './liveTurnProcessStore.ts';
import { getLocalCalendarDayKey } from './messageDateFormatting.ts';
import type { MergedTimelineEntry } from './timelineMerge.ts';
import { coalesceLiveTurnSegments } from './turnSegmentCoalescer.ts';
import { extractManagedRunIdFromToolCall } from '../sidebar/sidebarSubagentTree.ts';

export type ChatVirtualRow =
  | { readonly kind: 'empty'; readonly key: string; readonly estimateHeight: number }
  | {
      readonly kind: 'date_divider';
      readonly key: string;
      readonly dayKey: string;
      readonly timestamp: string;
      readonly estimateHeight: number;
    }
  | { readonly kind: 'unread_divider'; readonly key: string; readonly messageId: string; readonly estimateHeight: number }
  | {
      readonly kind: 'message';
      readonly key: string;
      readonly messageId: string;
      readonly entry: Extract<MergedTimelineEntry, { kind: 'message' }>;
      readonly linkedThread?: TopicThreadRecord;
      readonly replyCount: number;
      readonly managedRuns?: readonly ManagedHarnessRunRecord[];
      readonly estimateHeight: number;
    }
  | {
      readonly kind: 'active_turn_slice';
      readonly key: string;
      readonly entry: Extract<MergedTimelineEntry, { kind: 'active_turn_slice' }>;
      readonly processExpanded?: boolean;
      readonly managedRuns?: readonly ManagedHarnessRunRecord[];
      readonly estimateHeight: number;
    }
  | {
      readonly kind: 'active_turn_process_bar';
      readonly key: string;
      readonly turn: ActivePartnerTurn;
      readonly isFirstInTurn: boolean;
      readonly isContinuationSlice: boolean;
      readonly expanded: boolean;
      readonly managedRuns?: readonly ManagedHarnessRunRecord[];
      readonly estimateHeight: number;
    }
  | {
      readonly kind: 'active_turn_segment';
      readonly key: string;
      readonly turn: ActivePartnerTurn;
      readonly segment: TurnTrajectorySegment;
      readonly segmentIndex: number;
      readonly isFirstInTurn: boolean;
      readonly isContinuationSlice: boolean;
      readonly isLastInTurn: boolean;
      readonly hasLaterToolsInTurn: boolean;
      readonly flatTools?: boolean;
      readonly managedRuns?: readonly ManagedHarnessRunRecord[];
      readonly estimateHeight: number;
    }
  | {
      readonly kind: 'active_turn_footer';
      readonly key: string;
      readonly turn: ActivePartnerTurn;
      readonly processExpanded?: boolean;
      readonly isFirstInTurn?: boolean;
      readonly managedRuns?: readonly ManagedHarnessRunRecord[];
      readonly estimateHeight: number;
    }
  | { readonly kind: 'handoff_cluster'; readonly key: string; readonly estimateHeight: number }
  | { readonly kind: 'permission_bar'; readonly key: string; readonly ticket: PermissionTicketRecord; readonly estimateHeight: number }
  | { readonly kind: 'extra_footer'; readonly key: string; readonly estimateHeight: number };

export interface BuildChatVirtualRowsInput {
  readonly conversationId: string;
  readonly normalizedThreadId: string | null;
  readonly hasContent: boolean;
  readonly timelineEntries: readonly MergedTimelineEntry[];
  readonly threadByRootId: ReadonlyMap<string, TopicThreadRecord>;
  readonly threadReplyCounts: Readonly<Record<string, number>>;
  readonly unreadDividerMsgId: string | null;
  readonly hasHandoffs: boolean;
  readonly fallbackPermissions: readonly PermissionTicketRecord[];
  readonly hasExtraFooter: boolean;
  readonly expandedLiveTurnIds?: ReadonlySet<string>;
  readonly managedRunsByMessageId?: Readonly<Record<string, readonly ManagedHarnessRunRecord[]>>;
  readonly managedRunsByTurnId?: Readonly<Record<string, readonly ManagedHarnessRunRecord[]>>;
}

export function estimateMessageRowHeight(message: ChatMessageRecord): number {
  if (message.senderKind === 'system') return 42;
  const len = message.content.length;
  if (message.senderKind === 'user') return len > 260 ? 140 : 84;
  const lines = Math.min(18, Math.max(2, Math.ceil(len / 72)));
  return Math.min(540, 68 + lines * 22);
}

function estimateSegmentHeight(segment: TurnTrajectorySegment): number {
  if (segment.kind === 'thinking') return 44;
  if (segment.kind === 'tools') return 52;
  const lines = Math.min(14, Math.max(2, Math.ceil(segment.text.length / 72)));
  return Math.min(420, 48 + lines * 22);
}

function estimateActiveSliceHeight(entry: Extract<MergedTimelineEntry, { kind: 'active_turn_slice' }>): number {
  if (entry.fallbackUnsegmented) {
    const lines = Math.min(12, Math.max(2, Math.ceil(entry.turn.textBuffer.length / 72)));
    return 72 + lines * 22;
  }
  return entry.segments.reduce((sum, seg) => sum + estimateSegmentHeight(seg), 52);
}

function isVisibleTextSegment(seg: TurnTrajectorySegment): boolean {
  if (seg.kind !== 'text') return false;
  const trimmed = seg.text.trim();
  return trimmed.length > 0 && trimmed !== 'NO_REPLY';
}

function isRenderableLiveSegment(seg: TurnTrajectorySegment): boolean {
  if (seg.kind === 'tools') return seg.callIds.length > 0;
  if (seg.kind === 'thinking') return seg.text.trim().length > 0;
  return isVisibleTextSegment(seg);
}

function findRunSegmentIndex(
  segments: readonly TurnTrajectorySegment[],
  turn: ActivePartnerTurn,
  run: ManagedHarnessRunRecord,
): number {
  let lastToolsIdx = -1;
  let windowToolsIdx = -1;
  const runMs = Date.parse(run.startedAt);
  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i];
    if (seg.kind !== 'tools') continue;
    lastToolsIdx = i;
    if (seg.callIds.some((id) => {
      const call = turn.toolCalls[id];
      return Boolean(call && extractManagedRunIdFromToolCall(call) === run.runId);
    })) return i;
    const segMs = Date.parse(seg.startedAt);
    if (Number.isFinite(runMs) && Number.isFinite(segMs) && segMs <= runMs) windowToolsIdx = i;
  }
  return windowToolsIdx >= 0 ? windowToolsIdx : lastToolsIdx;
}

function assignRunsToTurnSegments(
  segments: readonly TurnTrajectorySegment[],
  turn: ActivePartnerTurn,
  managedRuns?: readonly ManagedHarnessRunRecord[],
): { bySegIdx: Record<number, ManagedHarnessRunRecord[]>; fallback: ManagedHarnessRunRecord[] } {
  const bySegIdx: Record<number, ManagedHarnessRunRecord[]> = {};
  const fallback: ManagedHarnessRunRecord[] = [];
  if (!managedRuns || managedRuns.length === 0) return { bySegIdx, fallback };
  for (const run of managedRuns) {
    const idx = findRunSegmentIndex(segments, turn, run);
    if (idx < 0) fallback.push(run);
    else (bySegIdx[idx] ??= []).push(run);
  }
  return { bySegIdx, fallback };
}

function buildTurnSegmentRow(
  entry: Extract<MergedTimelineEntry, { kind: 'active_turn_slice' }>,
  segIdx: number,
  options?: { isFirstInTurn?: boolean; flatTools?: boolean; managedRuns?: readonly ManagedHarnessRunRecord[] },
): ChatVirtualRow {
  const seg = entry.segments[segIdx];
  const isFirstInTurn = options?.isFirstInTurn ?? (entry.isFirstSlice && segIdx === 0);
  const isLastInTurn = entry.isLastSlice && segIdx === entry.segments.length - 1;
  const hasLaterToolsInTurn =
    Boolean(entry.hasLaterToolsInTurn) || entry.segments.slice(segIdx + 1).some((s) => s.kind === 'tools');
  const runs = options?.managedRuns;
  return {
    kind: 'active_turn_segment',
    key: `${entry.key}::seg-${segIdx}-${seg.startedAt}`,
    turn: entry.turn,
    segment: seg,
    segmentIndex: segIdx,
    isFirstInTurn,
    isContinuationSlice: !entry.isFirstSlice,
    isLastInTurn,
    hasLaterToolsInTurn,
    ...(options?.flatTools ? { flatTools: true } : {}),
    ...(runs && runs.length > 0 ? { managedRuns: runs } : {}),
    estimateHeight: estimateSegmentHeight(seg) + (isFirstInTurn ? 32 : 8) + (runs ? runs.length * 64 : 0),
  };
}

function shouldSkipSegmentWhenCollapsed(seg: TurnTrajectorySegment, collapseControlled: boolean, isExpanded: boolean): boolean {
  return collapseControlled && !isExpanded && !isVisibleTextSegment(seg);
}

function buildTurnProcessBarRow(
  entry: Extract<MergedTimelineEntry, { kind: 'active_turn_slice' }>,
  expanded: boolean,
  managedRuns?: readonly ManagedHarnessRunRecord[],
): ChatVirtualRow {
  return {
    kind: 'active_turn_process_bar',
    key: `${entry.key}::process-bar`,
    turn: entry.turn,
    isFirstInTurn: true,
    isContinuationSlice: false,
    expanded,
    ...(managedRuns && managedRuns.length > 0 ? { managedRuns } : {}),
    estimateHeight: 62 + (managedRuns ? managedRuns.length * 64 : 0),
  };
}

function buildLiveFooterRow(
  entry: Extract<MergedTimelineEntry, { kind: 'active_turn_slice' }>,
  headerEmitted: boolean,
  fallback: readonly ManagedHarnessRunRecord[],
): ChatVirtualRow {
  const baseHeight = entry.turn.status === 'error' ? 68 : 40;
  return {
    kind: 'active_turn_footer',
    key: `${entry.key}::footer`,
    turn: entry.turn,
    ...(!headerEmitted ? { isFirstInTurn: true } : {}),
    ...(fallback.length > 0 ? { managedRuns: fallback } : {}),
    estimateHeight: baseHeight + fallback.length * 64,
  };
}

function appendLiveInterleavedTurnRows(
  rows: ChatVirtualRow[],
  entry: Extract<MergedTimelineEntry, { kind: 'active_turn_slice' }>,
  managedRuns?: readonly ManagedHarnessRunRecord[],
): void {
  const segments = coalesceLiveTurnSegments(entry.segments, entry.turn.toolCalls);
  const coalescedEntry = { ...entry, segments };
  let headerEmitted = !coalescedEntry.isFirstSlice;
  const { bySegIdx, fallback } = assignRunsToTurnSegments(segments, coalescedEntry.turn, managedRuns);
  for (let i = 0; i < segments.length; i += 1) {
    const segRuns = bySegIdx[i];
    if (!isRenderableLiveSegment(segments[i]) && !segRuns?.length) continue;
    rows.push(buildTurnSegmentRow(coalescedEntry, i, { isFirstInTurn: !headerEmitted, flatTools: true, managedRuns: segRuns }));
    headerEmitted = true;
  }
  if (coalescedEntry.isLastSlice) rows.push(buildLiveFooterRow(coalescedEntry, headerEmitted, fallback));
}

function buildSettledTurnFooterRow(
  entry: Extract<MergedTimelineEntry, { kind: 'active_turn_slice' }>,
  collapseControlled: boolean,
  isExpanded: boolean,
): ChatVirtualRow {
  return {
    kind: 'active_turn_footer',
    key: `${entry.key}::footer`,
    turn: entry.turn,
    ...(collapseControlled ? { processExpanded: isExpanded } : {}),
    estimateHeight: entry.turn.status === 'error' ? 68 : 1,
  };
}

type ActiveTurnSliceTimelineEntry = Extract<MergedTimelineEntry, { kind: 'active_turn_slice' }>;

function resolveSettledSegmentedEntry(entry: ActiveTurnSliceTimelineEntry): ActiveTurnSliceTimelineEntry {
  const coalescedSegments = coalesceLiveTurnSegments(entry.segments, entry.turn.toolCalls);
  return coalescedSegments === entry.segments ? entry : { ...entry, segments: coalescedSegments };
}

function appendMultiSegmentTurnRows(
  rows: ChatVirtualRow[],
  entry: ActiveTurnSliceTimelineEntry,
  expandedLiveTurnIds?: ReadonlySet<string>,
  managedRuns?: readonly ManagedHarnessRunRecord[],
): void {
  if (entry.turn.status === 'running') {
    appendLiveInterleavedTurnRows(rows, entry, managedRuns);
    return;
  }
  const settledEntry = resolveSettledSegmentedEntry(entry);
  const collapseControlled = expandedLiveTurnIds !== undefined;
  const isExpanded = !collapseControlled || expandedLiveTurnIds.has(settledEntry.turn.turnId);
  let headerEmitted = !settledEntry.isFirstSlice;
  const hasBarContent = hasLiveTurnProcessContent(settledEntry.turn) || Boolean(managedRuns?.length);
  if (collapseControlled && settledEntry.isFirstSlice && hasBarContent) {
    rows.push(buildTurnProcessBarRow(settledEntry, isExpanded, managedRuns));
    headerEmitted = true;
  }
  for (let i = 0; i < settledEntry.segments.length; i += 1) {
    if (shouldSkipSegmentWhenCollapsed(settledEntry.segments[i], collapseControlled, isExpanded)) continue;
    rows.push(buildTurnSegmentRow(settledEntry, i, { isFirstInTurn: !headerEmitted, flatTools: collapseControlled }));
    headerEmitted = true;
  }
  if (settledEntry.isLastSlice) rows.push(buildSettledTurnFooterRow(settledEntry, collapseControlled, isExpanded));
}

function appendActiveTurnRows(
  rows: ChatVirtualRow[],
  entry: Extract<MergedTimelineEntry, { kind: 'active_turn_slice' }>,
  expandedLiveTurnIds?: ReadonlySet<string>,
  managedRuns?: readonly ManagedHarnessRunRecord[],
): void {
  if (entry.fallbackUnsegmented || entry.segments.length <= 1) {
    const processExpanded = entry.turn.status !== 'running' && expandedLiveTurnIds !== undefined
      ? expandedLiveTurnIds.has(entry.turn.turnId)
      : undefined;
    rows.push({
      kind: 'active_turn_slice',
      key: entry.key,
      entry,
      ...(processExpanded !== undefined ? { processExpanded } : {}),
      ...(managedRuns && managedRuns.length > 0 ? { managedRuns } : {}),
      estimateHeight: estimateActiveSliceHeight(entry) + (managedRuns ? managedRuns.length * 64 : 0),
    });
    return;
  }
  appendMultiSegmentTurnRows(rows, entry, expandedLiveTurnIds, managedRuns);
}

function resolveDateDividerKey(dayKey: string, messageId: string, seenDayKeys: Set<string>): string {
  if (!seenDayKeys.has(dayKey)) {
    seenDayKeys.add(dayKey);
    return `date-divider-${dayKey}`;
  }
  return `date-divider-${dayKey}-${messageId}`;
}

function appendMessageDateDivider(
  rows: ChatVirtualRow[],
  messageId: string,
  timestamp: string,
  dayState: { lastDayKey: string | null; seenDayKeys: Set<string> },
): void {
  const dayKey = getLocalCalendarDayKey(timestamp);
  if (dayKey === null || dayKey === dayState.lastDayKey) return;
  dayState.lastDayKey = dayKey;
  rows.push({
    kind: 'date_divider',
    key: resolveDateDividerKey(dayKey, messageId, dayState.seenDayKeys),
    dayKey,
    timestamp,
    estimateHeight: 34,
  });
}

function appendMessageEntryRows(
  rows: ChatVirtualRow[],
  entry: Extract<MergedTimelineEntry, { kind: 'message' }>,
  input: BuildChatVirtualRowsInput,
  dayState: { lastDayKey: string | null; seenDayKeys: Set<string> },
): void {
  const timestamp = entry.message.createdAt || entry.timestamp;
  appendMessageDateDivider(rows, entry.message.id, timestamp, dayState);
  if (input.unreadDividerMsgId === entry.message.id) {
    rows.push({
      kind: 'unread_divider',
      key: `unread-divider-${entry.message.id}`,
      messageId: entry.message.id,
      estimateHeight: 30,
    });
  }
  const linkedThread = input.normalizedThreadId === null ? input.threadByRootId.get(entry.message.id) : undefined;
  const replyCount = linkedThread ? (input.threadReplyCounts[linkedThread.id] ?? 0) : 0;
  const managedRuns = input.managedRunsByMessageId?.[entry.message.id];
  rows.push({
    kind: 'message',
    key: entry.key,
    messageId: entry.message.id,
    entry,
    linkedThread,
    replyCount,
    ...(managedRuns && managedRuns.length > 0 ? { managedRuns } : {}),
    estimateHeight: estimateMessageRowHeight(entry.message) + (managedRuns ? managedRuns.length * 64 : 0),
  });
}

export function buildChatVirtualRows(input: BuildChatVirtualRowsInput): ChatVirtualRow[] {
  const rows: ChatVirtualRow[] = [];
  const dayState = { lastDayKey: null as string | null, seenDayKeys: new Set<string>() };
  if (!input.hasContent) rows.push({ kind: 'empty', key: 'empty', estimateHeight: 96 });
  for (const entry of input.timelineEntries) {
    if (entry.kind === 'message') {
      appendMessageEntryRows(rows, entry, input, dayState);
    } else {
      const turnRuns = entry.isFirstSlice ? input.managedRunsByTurnId?.[entry.turn.turnId] : undefined;
      appendActiveTurnRows(rows, entry, input.expandedLiveTurnIds, turnRuns);
    }
  }
  if (input.hasHandoffs) rows.push({ kind: 'handoff_cluster', key: `handoffs-${input.conversationId}`, estimateHeight: 110 });
  for (const ticket of input.fallbackPermissions) {
    rows.push({ kind: 'permission_bar', key: `perm-${ticket.requestId}`, ticket, estimateHeight: 116 });
  }
  if (input.hasExtraFooter) rows.push({ kind: 'extra_footer', key: `extra-footer-${input.conversationId}`, estimateHeight: 72 });
  return rows;
}

export function findVirtualRowIndexByMessageId(rows: readonly ChatVirtualRow[], messageId: string): number {
  return rows.findIndex((row) => row.kind === 'message' && row.messageId === messageId);
}
