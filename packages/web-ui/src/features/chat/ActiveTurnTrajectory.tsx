/**
 * Purpose: Active partner turn trajectory renderer using a single-layer ExecutionChainFold with nested ThinkingFold.
 * Context: Extracted from TrajectoryTree.tsx to keep every source file <= 500 lines and every function <= 50 lines.
 * Exports/Usage: Export PartnerTurnTrajectory and PartnerTurnTrajectoryProps from './ActiveTurnTrajectory.tsx'.
 * Prerequisites: React 19, ../../components/ui/index.ts, ./TrajectoryTree.tsx, ./trajectoryFold.tsx, ./ThinkingFold.tsx, ./InlinePermissionBar.tsx.
 */
import { Badge } from '../../components/ui/index.ts';
import type { ActivePartnerTurn, NormalizedToolCall, PermissionTicketRecord, TurnTrajectorySegment } from '../../types/index.ts';
import { InlinePermissionBar } from './InlinePermissionBar.tsx';
import { InterleavedTurnSegments } from './InterleavedTurnSegments.tsx';
import { MarkdownContent } from './MarkdownContent.tsx';
import { ThinkingFold } from './ThinkingFold.tsx';
import { getPartnerAvatarStyle, getPartnerInitials } from './TrajectoryTree.tsx';
import { ExecutionChainFold, FlatTrajectoryGroups } from './trajectoryFold.tsx';
import {
  buildPendingTicketsSignature,
  buildTrajectoryGroups,
  matchPermissionsToTurn,
  summarizeExecutionChain,
} from './trajectoryModel.ts';
import './interleavedSegments.css';

export interface PartnerTurnTrajectoryProps {
  turn: ActivePartnerTurn;
  partnerName: string;
  tickets: readonly PermissionTicketRecord[];
  conversationId?: string;
  threadId?: string | null;
  compact?: boolean;
  segmentsOverride?: readonly TurnTrajectorySegment[];
  isContinuation?: boolean;
  isFinalSlice?: boolean;
  hasLaterToolsAfterSlice?: boolean;
}

function ActiveTurnTrajectoryBody(props: {
  turn: ActivePartnerTurn;
  orderedCalls: readonly NormalizedToolCall[];
  byCallId: Record<string, PermissionTicketRecord[]>;
  partnerName: string;
  conversationId?: string;
  threadId: string | null;
  isStreamingThinking: boolean;
}) {
  const { turn, orderedCalls, byCallId, partnerName, conversationId, threadId, isStreamingThinking } = props;
  if (orderedCalls.length === 0) {
    return (
      <div className="mbot-trajectory">
        <ThinkingFold thinkingBuffer={turn.thinkingBuffer} isStreamingThinking={isStreamingThinking} startedAt={turn.startedAt} updatedAt={turn.updatedAt} />
      </div>
    );
  }
  const groups = buildTrajectoryGroups(orderedCalls);
  const summary = summarizeExecutionChain(orderedCalls);
  const pendingSignature = buildPendingTicketsSignature(byCallId);

  return (
    <div className="mbot-trajectory">
      <ExecutionChainFold summary={summary} pendingSignature={pendingSignature} testId="unified-execution-chain" triggerTestId="unified-execution-chain-trigger">
        <ThinkingFold thinkingBuffer={turn.thinkingBuffer} isStreamingThinking={false} startedAt={turn.startedAt} updatedAt={turn.updatedAt} />
        <FlatTrajectoryGroups
          groups={groups} permissionsByCallId={byCallId} partnerName={partnerName}
          conversationId={conversationId ?? turn.conversationId} threadId={threadId ?? turn.threadId ?? null}
          turnId={turn.turnId} startedAt={turn.startedAt} updatedAt={turn.updatedAt}
        />
      </ExecutionChainFold>
    </div>
  );
}

function renderTurnSliceContent(props: {
  turn: ActivePartnerTurn;
  effectiveSegments: readonly TurnTrajectorySegment[] | undefined;
  orderedCalls: readonly NormalizedToolCall[];
  byCallId: Record<string, PermissionTicketRecord[]>;
  partnerName: string;
  conversationId?: string;
  threadId: string | null;
  isStreamingThinking: boolean;
  trimmedText: string;
  isNoReply: boolean;
  isFinalSlice: boolean;
  hasLaterToolsAfterSlice?: boolean;
  compact: boolean;
}) {
  const {
    turn, effectiveSegments, orderedCalls, byCallId, partnerName, conversationId,
    threadId, isStreamingThinking, trimmedText, isNoReply, isFinalSlice, hasLaterToolsAfterSlice, compact,
  } = props;
  if (effectiveSegments && effectiveSegments.length > 0) {
    return (
      <InterleavedTurnSegments
        segments={effectiveSegments}
        toolCallsById={turn.toolCalls}
        isRunning={turn.status === 'running' && isFinalSlice}
        partnerName={partnerName}
        permissionsByCallId={byCallId}
        conversationId={conversationId ?? turn.conversationId}
        threadId={threadId ?? turn.threadId ?? null}
        turnId={turn.turnId}
        hasLaterToolsAfterSlice={hasLaterToolsAfterSlice}
        compact={compact}
      />
    );
  }
  return (
    <>
      <ActiveTurnTrajectoryBody
        turn={turn} orderedCalls={orderedCalls} byCallId={byCallId} partnerName={partnerName}
        conversationId={conversationId} threadId={threadId} isStreamingThinking={isStreamingThinking}
      />
      {trimmedText.length > 0 && !isNoReply ? (
        <div className="mbot-msg-bubble mbot-msg-bubble--partner">
          <MarkdownContent content={turn.textBuffer} streaming={turn.status === 'running'} />
        </div>
      ) : null}
    </>
  );
}

export function PartnerTurnAvatar({ partnerId, partnerName, compact, isContinuation }: {
  partnerId: string; partnerName: string; compact: boolean; isContinuation: boolean;
}) {
  if (isContinuation) {
    return <div className={`mbot-avatar mbot-avatar--spacer ${compact ? 'mbot-avatar--compact' : ''}`} aria-hidden="true" />;
  }
  return (
    <div className={`mbot-avatar ${compact ? 'mbot-avatar--compact' : ''}`} style={getPartnerAvatarStyle(partnerId)} aria-hidden="true">
      {getPartnerInitials(partnerName)}
    </div>
  );
}

export function PartnerTurnHeader({ partnerId, partnerName, isRunning }: {
  partnerId: string; partnerName: string; isRunning: boolean;
}) {
  return (
    <div className="mbot-msg-meta">
      <span className="mbot-avatar mbot-avatar--inline" style={getPartnerAvatarStyle(partnerId)} aria-hidden="true">
        {getPartnerInitials(partnerName)}
      </span>
      <span className="mbot-msg-sender">{partnerName}</span>
      {isRunning ? <Badge tone="thinking" size="xs">进行中</Badge> : null}
    </div>
  );
}

export function PartnerTurnFooter({ isFinalSlice, turn, unmatched, partnerName }: {
  isFinalSlice: boolean; turn: ActivePartnerTurn; unmatched: readonly PermissionTicketRecord[]; partnerName: string;
}) {
  if (!isFinalSlice) return null;
  return (
    <>
      {turn.status === 'error' && turn.errorMessage ? <div className="mbot-turn-error" role="alert">{turn.errorMessage}</div> : null}
      {unmatched.map((ticket) => <InlinePermissionBar key={ticket.requestId} ticket={ticket} partnerName={partnerName} />)}
    </>
  );
}

function shouldSkipPartnerTurn(turn: ActivePartnerTurn, isNoReply: boolean, orderedCallCount: number): boolean {
  return turn.status !== 'running' && isNoReply && orderedCallCount === 0 && !turn.errorMessage;
}

export function PartnerTurnTrajectory({
  turn, partnerName, tickets, conversationId, threadId = null, compact = false,
  segmentsOverride, isContinuation = false, isFinalSlice = true, hasLaterToolsAfterSlice,
}: PartnerTurnTrajectoryProps) {
  const orderedCalls = turn.toolCallOrder.map((id) => turn.toolCalls[id]).filter((c): c is NormalizedToolCall => Boolean(c));
  const { byCallId, unmatched } = matchPermissionsToTurn(turn, tickets);
  const trimmedText = turn.textBuffer.trim();
  const isNoReply = trimmedText === 'NO_REPLY';
  if (shouldSkipPartnerTurn(turn, isNoReply, orderedCalls.length)) return null;

  const isStreamingThinking =
    turn.status === 'running' && turn.thinkingBuffer.length > 0 && orderedCalls.length === 0 && trimmedText.length === 0;
  const content = renderTurnSliceContent({
    turn, effectiveSegments: segmentsOverride ?? turn.segments, orderedCalls, byCallId, partnerName, conversationId,
    threadId, isStreamingThinking, trimmedText, isNoReply, isFinalSlice, hasLaterToolsAfterSlice, compact,
  });

  return (
    <div className={`mbot-msg-row mbot-msg-row--partner${isContinuation ? ' mbot-msg-row--continuation' : ''}`}>
      <PartnerTurnAvatar partnerId={turn.partnerId} partnerName={partnerName} compact={compact} isContinuation={isContinuation} />
      <div className="mbot-msg-body">
        {!isContinuation ? <PartnerTurnHeader partnerId={turn.partnerId} partnerName={partnerName} isRunning={turn.status === 'running'} /> : null}
        {isContinuation ? <div className="mbot-turn-continuation">{content}</div> : content}
        <PartnerTurnFooter isFinalSlice={isFinalSlice} turn={turn} unmatched={unmatched} partnerName={partnerName} />
      </div>
    </div>
  );
}
