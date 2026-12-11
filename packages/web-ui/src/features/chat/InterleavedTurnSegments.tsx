/**
 * Purpose: Chronological interleaved renderer for thinking, tools, and progress/final text segments within a turn.
 * Context: Shared by ActiveTurnTrajectory (live turn slices) and MessageBubble (persisted historical messages with segments).
 * Exports/Usage: Export InterleavedTurnSegments and InterleavedTurnSegmentsProps from './InterleavedTurnSegments.tsx'.
 * Prerequisites: React 19, ../../types/index.ts, ./trajectoryFold.tsx, ./ThinkingFold.tsx, ./MarkdownContent.tsx, ./interleavedSegments.css.
 */
import type { ReactNode } from 'react';
import type { NormalizedToolCall, PermissionTicketRecord, TurnTrajectorySegment } from '../../types/index.ts';
import { MarkdownContent } from './MarkdownContent.tsx';
import { ThinkingFold } from './ThinkingFold.tsx';
import { ExecutionChainFold, FlatTrajectoryGroups } from './trajectoryFold.tsx';
import {
  buildPendingTicketsSignature,
  buildTrajectoryGroups,
  summarizeExecutionChain,
} from './trajectoryModel.ts';
import './interleavedSegments.css';

export type SegmentPermissionsMap = Record<string, PermissionTicketRecord[] | PermissionTicketRecord>;

export interface InterleavedTurnSegmentsProps {
  segments: readonly TurnTrajectorySegment[];
  toolCallsById: Record<string, NormalizedToolCall>;
  isRunning?: boolean;
  partnerName?: string;
  permissionsByCallId?: SegmentPermissionsMap;
  conversationId?: string;
  threadId?: string | null;
  messageId?: string;
  turnId?: string;
  hasLaterToolsAfterSlice?: boolean;
  compact?: boolean;
}

function resolveSegmentCalls(
  callIds: readonly string[],
  toolCallsById: Record<string, NormalizedToolCall>,
): NormalizedToolCall[] {
  const calls: NormalizedToolCall[] = [];
  for (const id of callIds) {
    const call = toolCallsById[id];
    if (call) calls.push(call);
  }
  return calls;
}

function normalizePermissionsForCalls(
  calls: readonly NormalizedToolCall[],
  permissionsByCallId?: SegmentPermissionsMap,
): Record<string, PermissionTicketRecord[]> {
  if (!permissionsByCallId) return {};
  const result: Record<string, PermissionTicketRecord[]> = {};
  for (const call of calls) {
    const entry = permissionsByCallId[call.toolCallId];
    if (!entry) continue;
    result[call.toolCallId] = Array.isArray(entry) ? entry : [entry];
  }
  return result;
}

function hasSubsequentToolsSegment(
  segments: readonly TurnTrajectorySegment[],
  currentIdx: number,
  toolCallsById: Record<string, NormalizedToolCall>,
  hasLaterToolsAfterSlice?: boolean,
): boolean {
  if (hasLaterToolsAfterSlice) return true;
  for (let i = currentIdx + 1; i < segments.length; i += 1) {
    const seg = segments[i];
    if (seg.kind === 'tools' && resolveSegmentCalls(seg.callIds, toolCallsById).length > 0) {
      return true;
    }
  }
  return false;
}

function renderToolsSegment(
  segment: Extract<TurnTrajectorySegment, { kind: 'tools' }>,
  idx: number,
  props: InterleavedTurnSegmentsProps,
): ReactNode {
  const calls = resolveSegmentCalls(segment.callIds, props.toolCallsById);
  if (calls.length === 0) return null;
  const groups = buildTrajectoryGroups(calls);
  const summary = summarizeExecutionChain(calls);
  const slicePerms = normalizePermissionsForCalls(calls, props.permissionsByCallId);
  const pendingSignature = buildPendingTicketsSignature(slicePerms);

  return (
    <div key={`seg-tools-${idx}-${segment.startedAt}`} className="mbot-trajectory">
      <ExecutionChainFold
        summary={summary}
        pendingSignature={pendingSignature}
        testId={`segment-execution-chain-${idx}`}
        triggerTestId={`segment-execution-chain-trigger-${idx}`}
      >
        <FlatTrajectoryGroups
          groups={groups}
          permissionsByCallId={slicePerms}
          partnerName={props.partnerName}
          conversationId={props.conversationId}
          threadId={props.threadId ?? null}
          messageId={props.messageId}
          turnId={props.turnId}
          startedAt={segment.startedAt}
          updatedAt={segment.updatedAt}
        />
      </ExecutionChainFold>
    </div>
  );
}

function renderTextSegment(
  segment: Extract<TurnTrajectorySegment, { kind: 'text' }>,
  idx: number,
  isProgress: boolean,
  isStreaming: boolean,
): ReactNode {
  const trimmed = segment.text.trim();
  if (!trimmed || trimmed === 'NO_REPLY') return null;
  if (isProgress) {
    return (
      <div
        key={`seg-text-${idx}-${segment.startedAt}`}
        className="mbot-msg-bubble mbot-msg-bubble--partner mbot-msg-bubble--progress"
        data-segment-role="progress"
      >
        <MarkdownContent content={segment.text} streaming={isStreaming} />
      </div>
    );
  }
  return (
    <div
      key={`seg-text-${idx}-${segment.startedAt}`}
      className="mbot-msg-bubble mbot-msg-bubble--partner"
      data-segment-role="final"
    >
      <MarkdownContent content={segment.text} streaming={isStreaming} />
    </div>
  );
}

function renderThinkingSegment(
  segment: Extract<TurnTrajectorySegment, { kind: 'thinking' }>,
  idx: number,
  isStreamingThinking: boolean,
): ReactNode {
  if (!segment.text.trim()) return null;
  return (
    <div key={`seg-thinking-${idx}-${segment.startedAt}`} className="mbot-trajectory">
      <ThinkingFold
        thinkingBuffer={segment.text}
        isStreamingThinking={isStreamingThinking}
        startedAt={segment.startedAt}
        updatedAt={segment.updatedAt}
      />
    </div>
  );
}

function renderInterleavedSegment(
  seg: TurnTrajectorySegment,
  idx: number,
  props: InterleavedTurnSegmentsProps,
): ReactNode {
  const { segments, toolCallsById, isRunning = false, hasLaterToolsAfterSlice } = props;
  if (seg.kind === 'tools') return renderToolsSegment(seg, idx, props);
  const isTrailing = Boolean(isRunning && idx === segments.length - 1);
  if (seg.kind === 'thinking') return renderThinkingSegment(seg, idx, isTrailing);
  const isProgress = hasSubsequentToolsSegment(segments, idx, toolCallsById, hasLaterToolsAfterSlice);
  return renderTextSegment(seg, idx, isProgress, isTrailing);
}

export function InterleavedTurnSegments(props: InterleavedTurnSegmentsProps) {
  const { segments, compact = false } = props;
  const nodes: ReactNode[] = [];

  for (let idx = 0; idx < segments.length; idx += 1) {
    const node = renderInterleavedSegment(segments[idx], idx, props);
    if (node) nodes.push(node);
  }

  if (nodes.length === 0) return null;
  return (
    <div className={`mbot-interleaved-segments${compact ? ' mbot-interleaved-segments--compact' : ''}`} data-testid="interleaved-turn-segments">
      {nodes}
    </div>
  );
}
