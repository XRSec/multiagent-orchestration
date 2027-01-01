/**
 * Purpose: Active partner turn trajectory renderer using a single-layer ExecutionChainFold with nested ThinkingFold.
 * Context: Extracted from TrajectoryTree.tsx to keep every source file <= 500 lines and every function <= 50 lines.
 * Exports/Usage: Export PartnerTurnTrajectory and PartnerTurnTrajectoryProps from './ActiveTurnTrajectory.tsx'.
 * Prerequisites: React 19, ../../components/ui/index.ts, ./TrajectoryTree.tsx, ./trajectoryFold.tsx, ./ThinkingFold.tsx, ./InlinePermissionBar.tsx.
 */
import { useTranslation } from 'react-i18next';
import { Badge } from '../../components/ui/index.ts';
import { useDaemonStore } from '../../store/daemonStore.ts';
import type { ActivePartnerTurn, ManagedHarnessRunRecord, NormalizedToolCall, PermissionTicketRecord, TurnTrajectorySegment } from '../../types/index.ts';
import { EntityAvatar } from '../avatar/index.ts';
import { InlinePermissionBar } from './InlinePermissionBar.tsx';
import { InterleavedTurnSegments } from './InterleavedTurnSegments.tsx';
import { LiveTurnProcessBar } from './LiveTurnProcessBar.tsx';
import { hasLiveTurnProcessContent } from './liveTurnProcessStore.ts';
import { MarkdownContent } from './MarkdownContent.tsx';
import { extractSettledAskAnswersFromActiveTurn } from './settledAskAnswers.ts';
import { SettledAskAnswersCard, useResolvedAskRegistryVersion } from './SettledAskAnswersCard.tsx';
import { LiveWorkingIndicator, StepChecklistCard } from './StepChecklistCard.tsx';
import { extractLatestFocusText, extractLatestStepChecklist, resolveLiveWorkingStatusText } from './stepChecklistModel.ts';
import { SubagentAnchorStrip } from './SubagentAnchorStrip.tsx';
import { ThinkingFold } from './ThinkingFold.tsx';
import { resolveChatSenderDisplayName } from './senderBadgeVisibility.ts';
import { ExecutionChainFold, FlatTrajectoryGroups } from './trajectoryFold.tsx';
import {
  buildPendingTicketsSignature,
  buildTrajectoryGroups,
  extractVisibleSubagentCalls,
  matchPermissionsToTurn,
  summarizeExecutionChain,
} from './trajectoryModel.ts';
import { hasActiveTrailingThinkingSegment } from './turnSegmentCoalescer.ts';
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
  managedRuns?: readonly ManagedHarnessRunRecord[];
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
          grouped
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
  hasSettledAskAnswers: boolean;
  managedRuns?: readonly ManagedHarnessRunRecord[];
}

function renderSegmentedTurnSlice(props: TurnSliceContentProps, segments: readonly TurnTrajectorySegment[]) {
  const visibleSegments = props.collapsibleProcess && !props.processExpanded
    ? segments.filter((seg) => seg.kind === 'text')
    : segments;
  if (visibleSegments.length === 0) return null;
  const isLiveUnwrapped = !props.collapsibleProcess && props.turn.status === 'running';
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
      flatTools={props.collapsibleProcess || isLiveUnwrapped}
      hideAskInlineSummary={props.hasSettledAskAnswers}
      managedRuns={isLiveUnwrapped ? props.managedRuns : undefined}
    />
  );
}

function renderUnsegmentedProcessBody(props: TurnSliceContentProps) {
  if (props.collapsibleProcess && !props.processExpanded) return null;
  const isLiveUnwrapped = !props.collapsibleProcess && props.turn.status === 'running';
  const bodyProps = {
    turn: props.turn, orderedCalls: props.orderedCalls, byCallId: props.byCallId,
    partnerName: props.partnerName, conversationId: props.conversationId,
    threadId: props.threadId, isStreamingThinking: props.isStreamingThinking,
  };
  return props.collapsibleProcess || isLiveUnwrapped
    ? <FlatUnsegmentedTurnBody {...bodyProps} />
    : <ActiveTurnTrajectoryBody {...bodyProps} />;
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

function shouldSuppressFooterWorkingIndicator(
  turn: ActivePartnerTurn,
  orderedCalls: readonly NormalizedToolCall[],
  processCollapsed: boolean,
): boolean {
  if (processCollapsed || turn.status !== 'running') return false;
  if (orderedCalls.some((c) => c.status === 'running' || c.status === 'pending')) return true;
  if (turn.segments && turn.segments.length > 0) {
    return hasActiveTrailingThinkingSegment(turn.segments, turn.toolCalls);
  }
  return turn.thinkingBuffer.trim().length > 0 && orderedCalls.length === 0 && turn.textBuffer.trim().length === 0;
}

export function hasVisiblePartnerTurnFooter(
  turn: ActivePartnerTurn,
  unmatched: readonly PermissionTicketRecord[],
  processCollapsed = false,
): boolean {
  if (extractSettledAskAnswersFromActiveTurn(turn).length > 0) return true;
  if (turn.status === 'error' && Boolean(turn.errorMessage)) return true;
  if (unmatched.length > 0) return true;
  if (turn.status !== 'running') return false;
  const orderedCalls = turn.toolCallOrder
    .map((id) => turn.toolCalls[id])
    .filter((c): c is NormalizedToolCall => Boolean(c));
  if (!processCollapsed && extractLatestStepChecklist(orderedCalls).length > 0) return true;
  return !shouldSuppressFooterWorkingIndicator(turn, orderedCalls, processCollapsed);
}

export function PartnerTurnFooter({ isFinalSlice, turn, unmatched, partnerName, processCollapsed = false, compact = false }: {
  isFinalSlice: boolean;
  turn: ActivePartnerTurn;
  unmatched: readonly PermissionTicketRecord[];
  partnerName: string;
  processCollapsed?: boolean;
  compact?: boolean;
}) {
  const { t } = useTranslation('chat');
  useResolvedAskRegistryVersion();
  if (!isFinalSlice) return null;
  const settledAskEntries = extractSettledAskAnswersFromActiveTurn(turn);
  const isRunning = turn.status === 'running';
  const orderedCalls = isRunning
    ? turn.toolCallOrder.map((id) => turn.toolCalls[id]).filter((c): c is NormalizedToolCall => Boolean(c))
    : [];
  const checklistItems = !processCollapsed && isRunning ? extractLatestStepChecklist(orderedCalls) : [];
  const focusText = isRunning ? extractLatestFocusText(orderedCalls) : null;
  const suppressWorking = shouldSuppressFooterWorkingIndicator(turn, orderedCalls, processCollapsed);
  const showWorking = isRunning && !suppressWorking;
  const showError = turn.status === 'error' && Boolean(turn.errorMessage);
  if (settledAskEntries.length === 0 && checklistItems.length === 0 && !showWorking && !showError && unmatched.length === 0) return null;
  const hasThinking = turn.thinkingBuffer.trim().length > 0;
  const isOptimisticStart = isRunning && orderedCalls.length === 0 && !hasThinking && turn.textBuffer.trim().length === 0;
  const liveStatusText = !showWorking
    ? null
    : isOptimisticStart
      ? t('liveTurn.partnerThinking', { name: partnerName || turn.partnerId })
      : resolveLiveWorkingStatusText(orderedCalls, hasThinking);
  return (
    <>
      {settledAskEntries.length > 0 ? <SettledAskAnswersCard entries={settledAskEntries} compact={compact} /> : null}
      {checklistItems.length > 0 ? <StepChecklistCard items={checklistItems} /> : null}
      {showWorking ? (
        <LiveWorkingIndicator focusText={liveStatusText} startedAt={turn.startedAt} isFocus={Boolean(focusText)} />
      ) : null}
      {showError ? <div className="mbot-turn-error" role="alert">{turn.errorMessage}</div> : null}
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

function resolveTopAnchorData(props: {
  turn: ActivePartnerTurn;
  orderedCalls: readonly NormalizedToolCall[];
  effectiveSegments: readonly TurnTrajectorySegment[] | undefined;
  collapsibleProcess: boolean;
  processExpanded: boolean;
  isContinuation: boolean;
  managedRuns: readonly ManagedHarnessRunRecord[];
}) {
  const isLiveSegmented = !props.collapsibleProcess && props.turn.status === 'running' && Boolean(props.effectiveSegments?.length);
  const topManagedRuns = !props.isContinuation && !isLiveSegmented ? props.managedRuns : [];
  const collapsedSubagentCalls = props.collapsibleProcess && !props.processExpanded && !props.isContinuation
    ? extractVisibleSubagentCalls(props.orderedCalls)
    : [];
  return { topManagedRuns, collapsedSubagentCalls };
}

function PartnerTurnTopRegion(props: {
  turn: ActivePartnerTurn;
  resolvedPartnerName: string;
  conversationId?: string;
  threadId: string | null;
  byCallId: Record<string, PermissionTicketRecord[]>;
  collapsibleProcess: boolean;
  processExpanded: boolean;
  isContinuation: boolean;
  onToggleProcess?: () => void;
  collapsedSubagentCalls: readonly NormalizedToolCall[];
  topManagedRuns: readonly ManagedHarnessRunRecord[];
}) {
  const { turn, resolvedPartnerName, conversationId, threadId, byCallId, collapsibleProcess, processExpanded, isContinuation, onToggleProcess, collapsedSubagentCalls, topManagedRuns } = props;
  const showBar = shouldShowLiveProcessBar(collapsibleProcess, isContinuation, turn);
  const showAnchors = collapsedSubagentCalls.length > 0 || topManagedRuns.length > 0;
  return (
    <>
      {!isContinuation ? <PartnerTurnHeader partnerId={turn.partnerId} partnerName={resolvedPartnerName} isRunning={turn.status === 'running'} /> : null}
      {showBar ? <LiveTurnProcessBar turn={turn} expanded={processExpanded} onToggle={onToggleProcess} /> : null}
      {showAnchors ? (
        <SubagentAnchorStrip
          calls={collapsedSubagentCalls} managedRuns={topManagedRuns}
          conversationId={conversationId ?? turn.conversationId} threadId={threadId ?? turn.threadId ?? null}
          turnId={turn.turnId} permissionsByCallId={byCallId} partnerName={resolvedPartnerName}
        />
      ) : null}
    </>
  );
}

export function PartnerTurnTrajectory({
  turn, partnerName, tickets, conversationId, threadId = null, compact = false,
  segmentsOverride, isContinuation = false, isFinalSlice = true, hasLaterToolsAfterSlice,
  collapsibleProcess = false, processExpanded = false, onToggleProcess, managedRuns = [],
}: PartnerTurnTrajectoryProps) {
  useResolvedAskRegistryVersion();
  const hasSettledAskAnswers = extractSettledAskAnswersFromActiveTurn(turn).length > 0;
  const orderedCalls = turn.toolCallOrder.map((id) => turn.toolCalls[id]).filter((c): c is NormalizedToolCall => Boolean(c));
  const { byCallId, unmatched } = matchPermissionsToTurn(turn, tickets);
  const trimmedText = turn.textBuffer.trim();
  const isNoReply = trimmedText === 'NO_REPLY';
  if (shouldSkipPartnerTurn(turn, isNoReply, orderedCalls.length) && !hasSettledAskAnswers) return null;

  const resolvedPartnerName = resolveChatSenderDisplayName({ senderKind: 'partner', displayName: partnerName });
  const effectiveSegments = segmentsOverride ?? turn.segments;
  const { topManagedRuns, collapsedSubagentCalls } = resolveTopAnchorData({
    turn, orderedCalls, effectiveSegments, collapsibleProcess, processExpanded, isContinuation, managedRuns,
  });
  const content = renderTurnSliceContent({
    turn, effectiveSegments, orderedCalls, byCallId, partnerName: resolvedPartnerName, conversationId,
    threadId, isStreamingThinking: isTurnStreamingThinking(turn, orderedCalls.length, trimmedText),
    trimmedText, isNoReply, isFinalSlice, hasLaterToolsAfterSlice, compact,
    collapsibleProcess, processExpanded, hasSettledAskAnswers, managedRuns: isContinuation ? [] : managedRuns,
  });
  const rowClass = isContinuation ? 'mbot-msg-row mbot-msg-row--partner mbot-msg-row--continuation' : 'mbot-msg-row mbot-msg-row--partner';
  const footerTickets = resolveFooterTickets(byCallId, unmatched, collapsibleProcess && !processExpanded);

  return (
    <div className={rowClass}>
      <PartnerTurnAvatar partnerId={turn.partnerId} partnerName={resolvedPartnerName} compact={compact} isContinuation={isContinuation} />
      <div className="mbot-msg-body">
        <PartnerTurnTopRegion
          turn={turn} resolvedPartnerName={resolvedPartnerName} conversationId={conversationId} threadId={threadId}
          byCallId={byCallId} collapsibleProcess={collapsibleProcess} processExpanded={processExpanded}
          isContinuation={isContinuation} onToggleProcess={onToggleProcess}
          collapsedSubagentCalls={collapsedSubagentCalls} topManagedRuns={topManagedRuns}
        />
        {wrapContinuationContent(isContinuation, content)}
        <PartnerTurnFooter
          isFinalSlice={isFinalSlice} turn={turn} unmatched={footerTickets}
          partnerName={resolvedPartnerName} processCollapsed={collapsibleProcess && !processExpanded} compact={compact}
        />
      </div>
    </div>
  );
}
