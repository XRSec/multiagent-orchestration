/**
 * Purpose: Pure timestamp-ordered timeline merging for persisted messages, interleaved active turn slices, and DM queue deduplication.
 * Context: Consumed by ScopeMessageStream and unit-tested directly under Node >= 22.18 with zero React/DOM dependencies.
 * Exports/Usage: Export MergedTimelineEntry, isEpochRolloverMessage, isMidTurnSteerMessage, filterQueuedDmMessages, and buildMergedTimeline.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true, verbatimModuleSyntax: true) and ../../types/index.ts.
 */
import { i18n } from '../../i18n/index.ts';
import {
  formatMessageFullTimestamp,
  formatMessageTime,
} from './messageDateFormatting.ts';
import type {
  ActivePartnerTurn,
  ChatMessageRecord,
  ConversationQueueItem,
  GroupWakeRecord,
  TurnTrajectorySegment,
} from '../../types/index.ts';

export type MergedTimelineEntry =
  | {
      kind: 'message';
      key: string;
      timestamp: string;
      message: ChatMessageRecord;
      isMidTurnSteer: boolean;
    }
  | {
      kind: 'active_turn_slice';
      key: string;
      timestamp: string;
      turn: ActivePartnerTurn;
      segments: TurnTrajectorySegment[];
      sliceIndex: number;
      isFirstSlice: boolean;
      isLastSlice: boolean;
      fallbackUnsegmented: boolean;
      hasLaterToolsInTurn?: boolean;
    };

interface SortableTimelineItem {
  entry: MergedTimelineEntry;
  sourceOrder: number;
}

function compareTimestamps(a: string, b: string): number {
  const ta = Date.parse(a);
  const tb = Date.parse(b);
  if (Number.isFinite(ta) && Number.isFinite(tb)) {
    if (ta !== tb) return ta - tb;
    return 0;
  }
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

function hasSteerMetaFlag(message: ChatMessageRecord): boolean {
  return message.meta?.deliveryMode === 'steer' || message.meta?.interruptedActiveTurn === true;
}

export function isMidTurnSteerMessage(
  message: ChatMessageRecord,
  activeTurns?: readonly ActivePartnerTurn[],
): boolean {
  if (message.senderKind !== 'user') return false;
  if (hasSteerMetaFlag(message)) return true;
  if (message.meta?.sourceSynced === true) return false;
  if (!activeTurns || activeTurns.length === 0) return false;
  return activeTurns.some(
    (turn) =>
      turn.status === 'running' &&
      compareTimestamps(turn.startedAt, message.createdAt) < 0 &&
      Boolean(turn.segments?.some((seg) => compareTimestamps(seg.startedAt, message.createdAt) < 0)),
  );
}

export { formatMessageFullTimestamp, formatMessageTime };

export function formatQueuedTimeTooltip(message: ChatMessageRecord): string | undefined {
  const queuedAt = typeof message.meta?.queuedAt === 'string' ? message.meta.queuedAt : undefined;
  if (!queuedAt || queuedAt === message.createdAt) return undefined;
  const queuedLabel = formatMessageTime(queuedAt);
  const deliveredLabel = formatMessageTime(message.createdAt);
  if (!queuedLabel || !deliveredLabel || queuedLabel === deliveredLabel) return undefined;
  return i18n.t('chat:timeline.queuedTooltip', { delivered: deliveredLabel, queued: queuedLabel });
}

function collectQueuedMessageIds(queuedItems: readonly ConversationQueueItem[] | undefined): Set<string> {
  const ids = new Set<string>();
  for (const item of queuedItems ?? []) {
    if (item.messageId) ids.add(item.messageId);
  }
  return ids;
}

function collectWakePendingMessageIds(groupWakes: readonly GroupWakeRecord[] | undefined): Set<string> {
  const ids = new Set<string>();
  for (const wake of groupWakes ?? []) {
    const pendingList = wake.pendingMessageIds;
    if (pendingList && pendingList.length > 0) {
      for (const msgId of pendingList) {
        if (msgId) ids.add(msgId);
      }
    } else if (wake.latestUserMessageId) {
      ids.add(wake.latestUserMessageId);
    }
  }
  return ids;
}

export function filterQueuedDmMessages(
  messages: readonly ChatMessageRecord[],
  queuedItems: readonly ConversationQueueItem[] | undefined,
  isGroupChat: boolean,
  groupWakes?: readonly GroupWakeRecord[],
  pendingClientMsgIds?: ReadonlySet<string>,
): ChatMessageRecord[] {
  const queuedIds = isGroupChat ? null : collectQueuedMessageIds(queuedItems);
  const wakePendingIds = isGroupChat && groupWakes && groupWakes.length > 0
    ? collectWakePendingMessageIds(groupWakes)
    : null;
  return messages.filter((msg) => {
    if (msg.clientMsgId && pendingClientMsgIds?.has(msg.clientMsgId)) return false;
    if (msg.meta?.queuedPending === true) return false;
    if (wakePendingIds?.has(msg.id)) return false;
    if (queuedIds?.has(msg.id)) return false;
    return true;
  });
}

export function isEpochRolloverMessage(message: ChatMessageRecord): boolean {
  return message.senderKind === 'system' && message.meta?.kind === 'epoch_rollover';
}

function collectTurnBoundaries(messages: readonly ChatMessageRecord[], turnStartedAt: string): string[] {
  const raw = messages
    .filter((m) => m.senderKind === 'user' && m.meta?.sourceSynced !== true && compareTimestamps(m.createdAt, turnStartedAt) > 0)
    .map((m) => m.createdAt)
    .sort(compareTimestamps);
  const unique: string[] = [];
  for (const ts of raw) {
    if (unique.length === 0 || compareTimestamps(unique[unique.length - 1], ts) !== 0) {
      unique.push(ts);
    }
  }
  return unique;
}

function resolveSegmentTimestamp(seg: TurnTrajectorySegment, fallback: string): string {
  return seg.startedAt || fallback;
}

function findBoundaryBucket(segTs: string, boundaries: readonly string[]): number {
  for (let i = 0; i < boundaries.length; i += 1) {
    if (compareTimestamps(segTs, boundaries[i]) < 0) return i;
  }
  return boundaries.length;
}

function partitionSegmentsByBoundaries(
  segments: readonly TurnTrajectorySegment[],
  boundaries: readonly string[],
  turnStartedAt: string,
): TurnTrajectorySegment[][] {
  const buckets: TurnTrajectorySegment[][] = Array.from({ length: boundaries.length + 1 }, () => []);
  for (const seg of segments) {
    const idx = findBoundaryBucket(resolveSegmentTimestamp(seg, turnStartedAt), boundaries);
    buckets[idx].push(seg);
  }
  return buckets.filter((bucket) => bucket.length > 0);
}

function resolveFallbackTimestamp(
  turn: ActivePartnerTurn,
  messages: readonly ChatMessageRecord[],
  lastMessageTs: string | null,
): string {
  const hasSteerAfter = messages.some(
    (m) => isMidTurnSteerMessage(m, [turn]) && compareTimestamps(m.createdAt, turn.startedAt) > 0,
  );
  if (hasSteerAfter || !lastMessageTs) return turn.startedAt;
  return compareTimestamps(lastMessageTs, turn.startedAt) > 0 ? lastMessageTs : turn.startedAt;
}

const TURN_DEDUP_SKEW_MS = 2_000;

function isWithinTurnWindow(msgTs: string, turnStartedAt: string): boolean {
  const m = Date.parse(msgTs);
  const t = Date.parse(turnStartedAt);
  if (Number.isFinite(m) && Number.isFinite(t)) return m >= t - TURN_DEDUP_SKEW_MS;
  return compareTimestamps(msgTs, turnStartedAt) >= 0;
}

function collectPersistedPartnerTextsInTurnWindow(
  messages: readonly ChatMessageRecord[],
  turn: ActivePartnerTurn,
): Set<string> {
  const texts = new Set<string>();
  for (const msg of messages) {
    if (msg.senderKind !== 'partner' || msg.senderId !== turn.partnerId) continue;
    if (!isWithinTurnWindow(msg.createdAt, turn.startedAt)) continue;
    const trimmed = msg.content.trim();
    if (trimmed) texts.add(trimmed);
  }
  return texts;
}

function filterDuplicateLiveTextSegments(
  segments: readonly TurnTrajectorySegment[],
  persistedTexts: ReadonlySet<string>,
): TurnTrajectorySegment[] {
  if (persistedTexts.size === 0) return [...segments];
  return segments.filter((seg) => seg.kind !== 'text' || !persistedTexts.has(seg.text.trim()));
}

function buildSegmentedSliceEntries(
  turn: ActivePartnerTurn,
  messages: readonly ChatMessageRecord[],
  persistedTexts: ReadonlySet<string>,
  lastMessageTs: string | null,
): MergedTimelineEntry[] {
  const segments = filterDuplicateLiveTextSegments(turn.segments ?? [], persistedTexts);
  if (segments.length === 0) return [];
  const boundaries = collectTurnBoundaries(messages, turn.startedAt);
  const slices = partitionSegmentsByBoundaries(segments, boundaries, turn.startedAt);
  return slices.map((sliceSegments, sliceIndex) => {
    const hasLaterToolsInTurn = slices
      .slice(sliceIndex + 1)
      .some((later) => later.some((seg) => seg.kind === 'tools'));
    const segTimestamp = resolveSegmentTimestamp(sliceSegments[0], turn.startedAt);
    const isUnsteeredTail = boundaries.length === 0 && sliceIndex === slices.length - 1;
    const timestamp = isUnsteeredTail && lastMessageTs && compareTimestamps(lastMessageTs, segTimestamp) > 0
      ? lastMessageTs
      : segTimestamp;
    return {
      kind: 'active_turn_slice',
      key: `turn-${turn.partnerId}-${turn.turnId}-slice-${sliceIndex}`,
      timestamp,
      turn,
      segments: sliceSegments,
      sliceIndex,
      isFirstSlice: sliceIndex === 0,
      isLastSlice: sliceIndex === slices.length - 1,
      fallbackUnsegmented: false,
      hasLaterToolsInTurn,
    };
  });
}

function buildTurnSliceEntries(
  turn: ActivePartnerTurn,
  messages: readonly ChatMessageRecord[],
  lastMessageTs: string | null,
): MergedTimelineEntry[] {
  const persistedTexts = collectPersistedPartnerTextsInTurnWindow(messages, turn);
  if (!turn.segments || turn.segments.length === 0) {
    const trimmedBuf = turn.textBuffer.trim();
    const duplicateOnly = Boolean(trimmedBuf && persistedTexts.has(trimmedBuf)) && turn.toolCallOrder.length === 0 && !turn.thinkingBuffer.trim();
    if (duplicateOnly) return [];
    return [
      {
        kind: 'active_turn_slice',
        key: `turn-${turn.partnerId}-${turn.turnId}-slice-0`,
        timestamp: resolveFallbackTimestamp(turn, messages, lastMessageTs),
        turn,
        segments: [],
        sliceIndex: 0,
        isFirstSlice: true,
        isLastSlice: true,
        fallbackUnsegmented: true,
      },
    ];
  }
  return buildSegmentedSliceEntries(turn, messages, persistedTexts, lastMessageTs);
}

function compareTimelineItems(a: SortableTimelineItem, b: SortableTimelineItem): number {
  const cmp = compareTimestamps(a.entry.timestamp, b.entry.timestamp);
  if (cmp !== 0) return cmp;
  if (a.entry.kind !== b.entry.kind) {
    return a.entry.kind === 'message' ? -1 : 1;
  }
  return a.sourceOrder - b.sourceOrder;
}

export function buildMergedTimeline(
  messages: readonly ChatMessageRecord[],
  activeTurns: readonly ActivePartnerTurn[],
): MergedTimelineEntry[] {
  if (activeTurns.length === 0) {
    return messages.map((message) => ({
      kind: 'message',
      key: `msg-${message.id}`,
      timestamp: message.createdAt,
      message,
      isMidTurnSteer: isMidTurnSteerMessage(message),
    }));
  }

  const lastMessageTs = messages.length > 0 ? messages[messages.length - 1].createdAt : null;
  const items: SortableTimelineItem[] = [];

  for (const message of messages) {
    items.push({
      entry: {
        kind: 'message',
        key: `msg-${message.id}`,
        timestamp: message.createdAt,
        message,
        isMidTurnSteer: isMidTurnSteerMessage(message, activeTurns),
      },
      sourceOrder: items.length,
    });
  }

  for (const turn of activeTurns) {
    for (const sliceEntry of buildTurnSliceEntries(turn, messages, lastMessageTs)) {
      items.push({ entry: sliceEntry, sourceOrder: items.length });
    }
  }

  items.sort(compareTimelineItems);
  return items.map((item) => item.entry);
}
