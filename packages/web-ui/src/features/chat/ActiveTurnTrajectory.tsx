/**
 * Purpose: Active partner turn trajectory renderer using a single-layer ExecutionChainFold with nested ThinkingFold.
 * Context: Extracted from TrajectoryTree.tsx to keep every source file <= 500 lines and every function <= 50 lines.
 * Exports/Usage: Export PartnerTurnTrajectory and PartnerTurnTrajectoryProps from './ActiveTurnTrajectory.tsx'.
 * Prerequisites: React 19, ../../components/ui/index.ts, ./TrajectoryTree.tsx, ./trajectoryFold.tsx, ./ThinkingFold.tsx, ./InlinePermissionBar.tsx.
 */
import { useTranslation } from 'react-i18next';
import { Badge } from '../../components/ui/index.ts';
import { useDaemonStore } from '../../store/daemonStore.ts';
import type { ActivePartnerTurn, NormalizedToolCall, PermissionTicketRecord, TurnTrajectorySegment } from '../../types/index.ts';
import { EntityAvatar } from '../avatar/index.ts';
import { InlinePermissionBar } from './InlinePermissionBar.tsx';
import { InterleavedTurnSegments } from './InterleavedTurnSegments.tsx';
import { LiveTurnProcessBar } from './LiveTurnProcessBar.tsx';
import { hasLiveTurnProcessContent } from './liveTurnProcessStore.ts';
import { MarkdownContent } from './MarkdownContent.tsx';
import { ThinkingFold } from './ThinkingFold.tsx';
import { resolveChatSenderDisplayName } from './senderBadgeVisibility.ts';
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
  collapsibleProcess?: boolean;
  processExpanded?: boolean;
  onToggleProcess?: () => void;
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

function FlatUnsegmentedTurnBody(props: {
  turn: ActivePartnerTurn;
  orderedCalls: readonly NormalizedToolCall[];
  byCallId: Record<string, PermissionTicketRecord[]>;
  partnerName: string;
  conversationId?: string;
  threadId: string | null;
  isStreamingThinking: boolean;
}) {
  const { turn, orderedCalls, byCallId, partnerName, conversationId, threadId, isStreamingThinking } = props;
  const groups = buildTrajectoryGroups(orderedCalls);
  return (
    <div className="mbot-trajectory mbot-trajectory--flat">
      <ThinkingFold thinkingBuffer={turn.thinkingBuffer} isStreamingThinking={isStreamingThinking} startedAt={turn.startedAt} updatedAt={turn.updatedAt} />
      {orderedCalls.length > 0 ? (
        <FlatTrajectoryGroups
          groups={groups} permissionsByCallId={byCallId} partnerName={partnerName}
          conversationId={conversationId ?? turn.conversationId} threadId={threadId ?? turn.threadId ?? null}
          turnId={turn.turnId} startedAt={turn.startedAt} updatedAt={turn.updatedAt}
        />
      ) : null}
    </div>
  );
}

interface TurnSliceContentProps {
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
  collapsibleProcess: boolean;
  processExpanded: boolean;
}

function renderSegmentedTurnSlice(props: TurnSliceContentProps, segments: readonly TurnTrajectorySegment[]) {
  const visibleSegments = props.collapsibleProcess && !props.processExpanded
    ? segments.filter((seg) => seg.kind === 'text')
    : segments;
  if (visibleSegments.length === 0) return null;
  return (
    <InterleavedTurnSegments
      segments={visibleSegments}
      toolCallsById={props.turn.toolCalls}
      isRunning={props.turn.status === 'running' && props.isFinalSlice}
      partnerName={props.partnerName}
      permissionsByCallId={props.byCallId}
      conversationId={props.conversationId ?? props.turn.conversationId}
      threadId={props.threadId ?? props.turn.threadId ?? null}
      turnId={props.turn.turnId}
      hasLaterToolsAfterSlice={props.hasLaterToolsAfterSlice}
      compact={props.compact}
      flatTools={props.collapsibleProcess}
    />
  );
}

function renderUnsegmentedProcessBody(props: TurnSliceContentProps) {
  if (props.collapsibleProcess && !props.processExpanded) return null;
  const bodyProps = {
    turn: props.turn, orderedCalls: props.orderedCalls, byCallId: props.byCallId,
    partnerName: props.partnerName, conversationId: props.conversationId,
    threadId: props.threadId, isStreamingThinking: props.isStreamingThinking,
  };
  return props.collapsibleProcess ? <FlatUnsegmentedTurnBody {...bodyProps} /> : <ActiveTurnTrajectoryBody {...bodyProps} />;
}

function renderTurnSliceContent(props: TurnSliceContentProps) {
  if (props.effectiveSegments && props.effectiveSegments.length > 0) {
    return renderSegmentedTurnSlice(props, props.effectiveSegments);
  }
  return (
    <>
      {renderUnsegmentedProcessBody(props)}
      {props.trimmedText.length > 0 && !props.isNoReply ? (
        <div className="mbot-msg-bubble mbot-msg-bubble--partner">
          <MarkdownContent content={props.turn.textBuffer} streaming={props.turn.status === 'running'} />
        </div>
      ) : null}
    </>
  );
}

export function PartnerTurnAvatar({ partnerId, partnerName, compact, isContinuation }: {
  partnerId: string; partnerName: string; compact: boolean; isContinuation: boolean;
}) {
  useTranslation('chat');
  const avatar = useDaemonStore((s) => s.partners.find((p) => p.partnerId === partnerId)?.avatar);
  const avatarColor = useDaemonStore((s) => s.partners.find((p) => p.partnerId === partnerId)?.avatarColor);
  if (isContinuation) {
    return <div className={`mbot-avatar mbot-avatar--spacer ${compact ? 'mbot-avatar--compact' : ''}`} aria-hidden="true" />;
  }
  const resolvedPartnerName = resolveChatSenderDisplayName({ senderKind: 'partner', displayName: partnerName });
  return (
    <EntityAvatar
      id={partnerId}
      name={resolvedPartnerName}
      avatar={avatar}
      avatarColor={avatarColor}
      size={compact ? 'xs' : 'sm'}
      className={`mbot-avatar ${compact ? 'mbot-avatar--compact' : ''}`}
    />
  );
}

export function PartnerTurnHeader({ partnerId, partnerName, isRunning }: {
  partnerId: string; partnerName: string; isRunning: boolean;
}) {
  const { t } = useTranslation('chat');
  const avatar = useDaemonStore((s) => s.partners.find((p) => p.partnerId === partnerId)?.avatar);
  const avatarColor = useDaemonStore((s) => s.partners.find((p) => p.partnerId === partnerId)?.avatarColor);
  const resolvedPartnerName = resolveChatSenderDisplayName({ senderKind: 'partner', displayName: partnerName });
  return (
    <div className="mbot-msg-meta">
      <EntityAvatar id={partnerId} name={resolvedPartnerName} avatar={avatar} avatarColor={avatarColor} size="xs" className="mbot-avatar--inline" />
      <span className="mbot-msg-sender">{resolvedPartnerName}</span>
      {isRunning ? <Badge tone="thinking" size="xs">{t('liveTurn.running')}</Badge> : null}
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

function resolveFooterTickets(
  byCallId: Record<string, PermissionTicketRecord[]>,
  unmatched: readonly PermissionTicketRecord[],
  includeAll: boolean,
): readonly PermissionTicketRecord[] {
  return includeAll ? [...Object.values(byCallId).flat(), ...unmatched] : unmatched;
}

function isTurnStreamingThinking(turn: ActivePartnerTurn, orderedCallCount: number, trimmedText: string): boolean {
  return turn.status === 'running' && turn.thinkingBuffer.length > 0 && orderedCallCount === 0 && trimmedText.length === 0;
}

function shouldShowLiveProcessBar(collapsibleProcess: boolean, isContinuation: boolean, turn: ActivePartnerTurn): boolean {
  return collapsibleProcess && !isContinuation && hasLiveTurnProcessContent(turn);
}

function wrapContinuationContent(isContinuation: boolean, content: import('react').ReactNode) {
  return isContinuation && content ? <div className="mbot-turn-continuation">{content}</div> : content;
}

export function PartnerTurnTrajectory({
  turn, partnerName, tickets, conversationId, threadId = null, compact = false,
  segmentsOverride, isContinuation = false, isFinalSlice = true, hasLaterToolsAfterSlice,
  collapsibleProcess = false, processExpanded = false, onToggleProcess,
}: PartnerTurnTrajectoryProps) {
  const orderedCalls = turn.toolCallOrder.map((id) => turn.toolCalls[id]).filter((c): c is NormalizedToolCall => Boolean(c));
  const { byCallId, unmatched } = matchPermissionsToTurn(turn, tickets);
  const trimmedText = turn.textBuffer.trim();
  const isNoReply = trimmedText === 'NO_REPLY';
  if (shouldSkipPartnerTurn(turn, isNoReply, orderedCalls.length)) return null;

  const resolvedPartnerName = resolveChatSenderDisplayName({ senderKind: 'partner', displayName: partnerName });
  const isStreamingThinking = isTurnStreamingThinking(turn, orderedCalls.length, trimmedText);
  const showProcessBar = shouldShowLiveProcessBar(collapsibleProcess, isContinuation, turn);
  const footerTickets = resolveFooterTickets(byCallId, unmatched, collapsibleProcess && !processExpanded);
  const content = renderTurnSliceContent({
    turn, effectiveSegments: segmentsOverride ?? turn.segments, orderedCalls, byCallId, partnerName: resolvedPartnerName, conversationId,
    threadId, isStreamingThinking, trimmedText, isNoReply, isFinalSlice, hasLaterToolsAfterSlice, compact,
    collapsibleProcess, processExpanded,
  });
  const rowClass = isContinuation ? 'mbot-msg-row mbot-msg-row--partner mbot-msg-row--continuation' : 'mbot-msg-row mbot-msg-row--partner';

  return (
    <div className={rowClass}>
      <PartnerTurnAvatar partnerId={turn.partnerId} partnerName={resolvedPartnerName} compact={compact} isContinuation={isContinuation} />
      <div className="mbot-msg-body">
        {!isContinuation ? <PartnerTurnHeader partnerId={turn.partnerId} partnerName={resolvedPartnerName} isRunning={turn.status === 'running'} /> : null}
        {showProcessBar ? <LiveTurnProcessBar turn={turn} expanded={processExpanded} onToggle={onToggleProcess} /> : null}
        {wrapContinuationContent(isContinuation, content)}
        <PartnerTurnFooter isFinalSlice={isFinalSlice} turn={turn} unmatched={footerTickets} partnerName={resolvedPartnerName} />
      </div>
    </div>
  );
}
