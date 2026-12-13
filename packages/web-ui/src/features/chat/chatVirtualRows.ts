/**
 * Purpose: Pure virtual row flattening for ScopeMessageStream (messages, dividers, segmented active turn slices, handoffs, permissions).
 * Context: Flattens heavy multi-tool active turns into atomic virtual rows so large sessions mount bounded DOM nodes.
 * Exports/Usage: Export ChatVirtualRow, BuildChatVirtualRowsInput, buildChatVirtualRows, findVirtualRowIndexByMessageId.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true), ../../types/index.ts, ./timelineMerge.ts.
 */
import type {
  ActivePartnerTurn,
  ChatMessageRecord,
  PermissionTicketRecord,
  TopicThreadRecord,
  TurnTrajectorySegment,
} from '../../types/index.ts';
import { hasLiveTurnProcessContent } from './liveTurnProcessStore.ts';
import type { MergedTimelineEntry } from './timelineMerge.ts';

export type ChatVirtualRow =
  | { readonly kind: 'empty'; readonly key: string; readonly estimateHeight: number }
  | { readonly kind: 'unread_divider'; readonly key: string; readonly messageId: string; readonly estimateHeight: number }
  | {
      readonly kind: 'message';
      readonly key: string;
      readonly messageId: string;
      readonly entry: Extract<MergedTimelineEntry, { kind: 'message' }>;
      readonly linkedThread?: TopicThreadRecord;
      readonly replyCount: number;
      readonly estimateHeight: number;
    }
  | {
      readonly kind: 'active_turn_slice';
      readonly key: string;
      readonly entry: Extract<MergedTimelineEntry, { kind: 'active_turn_slice' }>;
      readonly processExpanded?: boolean;
      readonly estimateHeight: number;
    }
  | {
      readonly kind: 'active_turn_process_bar';
      readonly key: string;
      readonly turn: ActivePartnerTurn;
      readonly isFirstInTurn: boolean;
      readonly isContinuationSlice: boolean;
      readonly expanded: boolean;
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
      readonly estimateHeight: number;
    }
  | {
      readonly kind: 'active_turn_footer';
      readonly key: string;
      readonly turn: ActivePartnerTurn;
      readonly processExpanded?: boolean;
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

function buildTurnSegmentRow(
  entry: Extract<MergedTimelineEntry, { kind: 'active_turn_slice' }>,
  segIdx: number,
  options?: { isFirstInTurn?: boolean; flatTools?: boolean },
): ChatVirtualRow {
  const seg = entry.segments[segIdx];
  const isFirstInTurn = options?.isFirstInTurn ?? (entry.isFirstSlice && segIdx === 0);
  const isLastInTurn = entry.isLastSlice && segIdx === entry.segments.length - 1;
  const hasLaterToolsInTurn =
    Boolean(entry.hasLaterToolsInTurn) || entry.segments.slice(segIdx + 1).some((s) => s.kind === 'tools');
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
    estimateHeight: estimateSegmentHeight(seg) + (isFirstInTurn ? 32 : 8),
  };
}

function shouldSkipSegmentWhenCollapsed(seg: TurnTrajectorySegment, collapseControlled: boolean, isExpanded: boolean): boolean {
  return collapseControlled && !isExpanded && !isVisibleTextSegment(seg);
}

function buildTurnProcessBarRow(entry: Extract<MergedTimelineEntry, { kind: 'active_turn_slice' }>, expanded: boolean): ChatVirtualRow {
  return {
    kind: 'active_turn_process_bar',
    key: `${entry.key}::process-bar`,
    turn: entry.turn,
    isFirstInTurn: true,
    isContinuationSlice: false,
    expanded,
    estimateHeight: 62,
  };
}

function appendMultiSegmentTurnRows(
  rows: ChatVirtualRow[],
  entry: Extract<MergedTimelineEntry, { kind: 'active_turn_slice' }>,
  expandedLiveTurnIds?: ReadonlySet<string>,
): void {
  const collapseControlled = expandedLiveTurnIds !== undefined;
  const isExpanded = !collapseControlled || expandedLiveTurnIds.has(entry.turn.turnId);
  let headerEmitted = !entry.isFirstSlice;
  if (collapseControlled && entry.isFirstSlice && hasLiveTurnProcessContent(entry.turn)) {
    rows.push(buildTurnProcessBarRow(entry, isExpanded));
    headerEmitted = true;
  }
  for (let i = 0; i < entry.segments.length; i += 1) {
    if (shouldSkipSegmentWhenCollapsed(entry.segments[i], collapseControlled, isExpanded)) continue;
    rows.push(buildTurnSegmentRow(entry, i, { isFirstInTurn: !headerEmitted, flatTools: collapseControlled }));
    headerEmitted = true;
  }
  if (!entry.isLastSlice) return;
  rows.push({
    kind: 'active_turn_footer',
    key: `${entry.key}::footer`,
    turn: entry.turn,
    ...(collapseControlled ? { processExpanded: isExpanded } : {}),
    estimateHeight: entry.turn.status === 'error' ? 68 : 1,
  });
}

function appendActiveTurnRows(
  rows: ChatVirtualRow[],
  entry: Extract<MergedTimelineEntry, { kind: 'active_turn_slice' }>,
  expandedLiveTurnIds?: ReadonlySet<string>,
): void {
  if (entry.fallbackUnsegmented || entry.segments.length <= 1) {
    const processExpanded = expandedLiveTurnIds !== undefined ? expandedLiveTurnIds.has(entry.turn.turnId) : undefined;
    rows.push({
      kind: 'active_turn_slice',
      key: entry.key,
      entry,
      ...(processExpanded !== undefined ? { processExpanded } : {}),
      estimateHeight: estimateActiveSliceHeight(entry),
    });
    return;
  }
  appendMultiSegmentTurnRows(rows, entry, expandedLiveTurnIds);
}

function appendMessageEntryRows(
  rows: ChatVirtualRow[],
  entry: Extract<MergedTimelineEntry, { kind: 'message' }>,
  input: BuildChatVirtualRowsInput,
): void {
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
  rows.push({
    kind: 'message',
    key: entry.key,
    messageId: entry.message.id,
    entry,
    linkedThread,
    replyCount,
    estimateHeight: estimateMessageRowHeight(entry.message),
  });
}

export function buildChatVirtualRows(input: BuildChatVirtualRowsInput): ChatVirtualRow[] {
  const rows: ChatVirtualRow[] = [];
  if (!input.hasContent) rows.push({ kind: 'empty', key: 'empty', estimateHeight: 96 });
  for (const entry of input.timelineEntries) {
    if (entry.kind === 'message') appendMessageEntryRows(rows, entry, input);
    else appendActiveTurnRows(rows, entry, input.expandedLiveTurnIds);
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
