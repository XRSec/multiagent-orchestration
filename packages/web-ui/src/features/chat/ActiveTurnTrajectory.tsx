/**
 * Purpose: Active partner turn trajectory renderer using a single-layer ExecutionChainFold with nested ThinkingFold.
 * Context: Extracted from TrajectoryTree.tsx to keep every source file <= 500 lines and every function <= 50 lines.
 * Exports/Usage: Export PartnerTurnTrajectory and PartnerTurnTrajectoryProps from './ActiveTurnTrajectory.tsx'.
 * Prerequisites: React 19, ../../components/ui/index.ts, ./TrajectoryTree.tsx, ./trajectoryFold.tsx, ./ThinkingFold.tsx, ./InlinePermissionBar.tsx.
 */
import { Badge } from '../../components/ui/index.ts';
import type { ActivePartnerTurn, NormalizedToolCall, PermissionTicketRecord } from '../../types/index.ts';
import { InlinePermissionBar } from './InlinePermissionBar.tsx';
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

export interface PartnerTurnTrajectoryProps {
  turn: ActivePartnerTurn;
  partnerName: string;
  tickets: readonly PermissionTicketRecord[];
  conversationId?: string;
  threadId?: string | null;
  compact?: boolean;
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

export function PartnerTurnTrajectory({
  turn,
  partnerName,
  tickets,
  conversationId,
  threadId = null,
  compact = false,
}: PartnerTurnTrajectoryProps) {
  const orderedCalls = turn.toolCallOrder.map((id) => turn.toolCalls[id]).filter((c): c is NormalizedToolCall => Boolean(c));
  const { byCallId, unmatched } = matchPermissionsToTurn(turn, tickets);
  const trimmedText = turn.textBuffer.trim();
  const isNoReply = trimmedText === 'NO_REPLY';
  const isStreamingThinking =
    turn.status === 'running' && turn.thinkingBuffer.length > 0 && orderedCalls.length === 0 && trimmedText.length === 0;

  if (turn.status !== 'running' && isNoReply && orderedCalls.length === 0 && !turn.errorMessage) return null;

  return (
    <div className="mbot-msg-row mbot-msg-row--partner">
      <div className={`mbot-avatar ${compact ? 'mbot-avatar--compact' : ''}`} style={getPartnerAvatarStyle(turn.partnerId)} aria-hidden="true">
        {getPartnerInitials(partnerName)}
      </div>
      <div className="mbot-msg-body">
        <div className="mbot-msg-meta">
          <span className="mbot-avatar mbot-avatar--inline" style={getPartnerAvatarStyle(turn.partnerId)} aria-hidden="true">
            {getPartnerInitials(partnerName)}
          </span>
          <span className="mbot-msg-sender">{partnerName}</span>
          {turn.status === 'running' ? <Badge tone="thinking" size="xs">进行中</Badge> : null}
        </div>
        <ActiveTurnTrajectoryBody
          turn={turn} orderedCalls={orderedCalls} byCallId={byCallId} partnerName={partnerName}
          conversationId={conversationId} threadId={threadId} isStreamingThinking={isStreamingThinking}
        />
        {trimmedText.length > 0 && !isNoReply ? (
          <div className="mbot-msg-bubble mbot-msg-bubble--partner">
            <MarkdownContent content={turn.textBuffer} />
          </div>
        ) : null}
        {turn.status === 'error' && turn.errorMessage ? <div className="mbot-turn-error" role="alert">{turn.errorMessage}</div> : null}
        {unmatched.map((ticket) => (
          <InlinePermissionBar key={ticket.requestId} ticket={ticket} partnerName={partnerName} />
        ))}
      </div>
    </div>
  );
}
