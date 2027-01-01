/**
 * Purpose: Virtual row presentation component mapping ChatVirtualRow variants to memoized message, turn-segment, and banner UI.
 * Context: Keeps ScopeMessageStream.tsx <= 500 lines and isolates per-row React reconciliation.
 * Exports/Usage: Export ChatVirtualRowView and ChatVirtualRowViewProps from './ChatVirtualRowView.tsx'.
 * Prerequisites: React 19, ./MessageBubble.tsx, ./ActiveTurnTrajectory.tsx, ./InterleavedTurnSegments.tsx, ./TrajectoryTree.tsx.
 */
import { memo, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { ActivePartnerTurn, AvatarHue, ChatMessageRecord, NormalizedToolCall, PermissionTicketRecord, TaskHandoffRecord } from '../../types/index.ts';
import {
  hasVisiblePartnerTurnFooter,
  PartnerTurnAvatar,
  PartnerTurnFooter,
  PartnerTurnHeader,
  PartnerTurnTrajectory,
} from './ActiveTurnTrajectory.tsx';
import type { ChatVirtualRow } from './chatVirtualRows.ts';
import { InlinePermissionBar } from './InlinePermissionBar.tsx';
import { InterleavedTurnSegments } from './InterleavedTurnSegments.tsx';
import { LiveTurnProcessBar } from './LiveTurnProcessBar.tsx';
import { MessageBubble } from './MessageBubble.tsx';
import { formatChatDateDividerLabel } from './messageDateFormatting.ts';
import { partnerLabelFromMap, resolveSenderLabelFromMap } from './scopeStreamModel.ts';
import { extractSettledAskAnswersFromActiveTurn } from './settledAskAnswers.ts';
import { useResolvedAskRegistryVersion } from './SettledAskAnswersCard.tsx';
import { SubagentAnchorStrip } from './SubagentAnchorStrip.tsx';
import { HandoffSubagentCluster } from './TrajectoryTree.tsx';
import { extractVisibleSubagentCalls, matchPermissionsToTurn } from './trajectoryModel.ts';

export interface ChatVirtualRowViewProps {
  row: ChatVirtualRow;
  conversationId: string;
  normalizedThreadId: string | null;
  compact: boolean;
  emptyText: string;
  isDedicatedPartner: boolean;
  highlightedMsgId: string | null;
  partnerNames: Readonly<Record<string, string>>;
  partnerMetaById?: Readonly<Record<string, { readonly avatar?: string | null; readonly avatarColor?: AvatarHue | null }>>;
  scopePermissions: readonly PermissionTicketRecord[];
  scopeHandoffs: readonly TaskHandoffRecord[];
  onInspectProcess?: (message: ChatMessageRecord) => void;
  renderExtraFooter?: (conversationId: string) => ReactNode;
}

function ChatDateDivider({ timestamp }: { timestamp: string }) {
  const { t } = useTranslation('chat');
  const label = formatChatDateDividerLabel(timestamp);
  if (!label) return null;
  return (
    <div className="mbot-date-divider" role="separator" aria-label={t('dateDivider.ariaLabel', { label })} data-testid="chat-date-divider">
      <span className="mbot-date-divider__line" />
      <span className="mbot-date-divider__pill">{label}</span>
      <span className="mbot-date-divider__line" />
    </div>
  );
}

function UnreadMessageDivider() {
  const { t } = useTranslation('chat');
  return (
    <div className="mbot-unread-divider" role="separator" aria-label={t('unread.dividerAria')}>
      <span className="mbot-unread-divider__line" />
      <span className="mbot-unread-divider__pill">NEW</span>
      <span className="mbot-unread-divider__line" />
    </div>
  );
}

function ActiveTurnProcessBarRow({
  row, conversationId, normalizedThreadId, compact, partnerNames, scopePermissions,
}: {
  row: Extract<ChatVirtualRow, { kind: 'active_turn_process_bar' }>;
  conversationId: string;
  normalizedThreadId: string | null;
  compact: boolean;
  partnerNames: Readonly<Record<string, string>>;
  partnerMetaById?: Readonly<Record<string, { readonly avatar?: string | null; readonly avatarColor?: AvatarHue | null }>>;
  scopePermissions: readonly PermissionTicketRecord[];
}) {
  const { turn, isFirstInTurn, isContinuationSlice, expanded, managedRuns = [] } = row;
  const partnerName = partnerLabelFromMap(partnerNames, turn.partnerId);
  const orderedCalls = !expanded
    ? turn.toolCallOrder.map((id) => turn.toolCalls[id]).filter((c): c is NormalizedToolCall => Boolean(c))
    : [];
  const collapsedSubagentCalls = !expanded ? extractVisibleSubagentCalls(orderedCalls) : [];
  const { byCallId } = collapsedSubagentCalls.length > 0 ? matchPermissionsToTurn(turn, scopePermissions) : { byCallId: {} };
  const barNode = (
    <>
      <LiveTurnProcessBar turn={turn} expanded={expanded} />
      {collapsedSubagentCalls.length > 0 || managedRuns.length > 0 ? (
        <SubagentAnchorStrip
          calls={collapsedSubagentCalls}
          managedRuns={managedRuns}
          conversationId={conversationId}
          threadId={normalizedThreadId}
          turnId={turn.turnId}
          permissionsByCallId={byCallId}
          partnerName={partnerName}
        />
      ) : null}
    </>
  );
  return (
    <div className={`mbot-msg-row mbot-msg-row--partner${!isFirstInTurn ? ' mbot-msg-row--continuation' : ''}`}>
      <PartnerTurnAvatar partnerId={turn.partnerId} partnerName={partnerName} compact={compact} isContinuation={!isFirstInTurn} />
      <div className="mbot-msg-body">
        {isFirstInTurn ? <PartnerTurnHeader partnerId={turn.partnerId} partnerName={partnerName} isRunning={turn.status === 'running'} /> : null}
        {isContinuationSlice ? <div className="mbot-turn-continuation">{barNode}</div> : barNode}
      </div>
    </div>
  );
}

function ActiveTurnSegmentRow({
  row, conversationId, normalizedThreadId, compact, partnerNames, scopePermissions,
}: {
  row: Extract<ChatVirtualRow, { kind: 'active_turn_segment' }>;
  conversationId: string;
  normalizedThreadId: string | null;
  compact: boolean;
  partnerNames: Readonly<Record<string, string>>;
  partnerMetaById?: Readonly<Record<string, { readonly avatar?: string | null; readonly avatarColor?: AvatarHue | null }>>;
  scopePermissions: readonly PermissionTicketRecord[];
}) {
  const { turn, segment, isFirstInTurn, isContinuationSlice, isLastInTurn, hasLaterToolsInTurn, flatTools, managedRuns } = row;
  useResolvedAskRegistryVersion();
  const hasSettledAsk = extractSettledAskAnswersFromActiveTurn(turn).length > 0;
  const partnerName = partnerLabelFromMap(partnerNames, turn.partnerId);
  const { byCallId } = matchPermissionsToTurn(turn, scopePermissions);
  const segNode = (
    <InterleavedTurnSegments
      segments={[segment]} toolCallsById={turn.toolCalls} isRunning={turn.status === 'running' && isLastInTurn}
      partnerName={partnerName} permissionsByCallId={byCallId} conversationId={conversationId}
      threadId={normalizedThreadId} turnId={turn.turnId} hasLaterToolsAfterSlice={hasLaterToolsInTurn} compact={compact}
      flatTools={flatTools} hideAskInlineSummary={hasSettledAsk} managedRuns={managedRuns}
    />
  );
  return (
    <div className={`mbot-msg-row mbot-msg-row--partner${!isFirstInTurn ? ' mbot-msg-row--continuation' : ''}`}>
      <PartnerTurnAvatar partnerId={turn.partnerId} partnerName={partnerName} compact={compact} isContinuation={!isFirstInTurn} />
      <div className="mbot-msg-body">
        {isFirstInTurn ? <PartnerTurnHeader partnerId={turn.partnerId} partnerName={partnerName} isRunning={turn.status === 'running'} /> : null}
        {isContinuationSlice ? <div className="mbot-turn-continuation">{segNode}</div> : segNode}
      </div>
    </div>
  );
}

function resolveVisibleFooterTickets(
  turn: ActivePartnerTurn,
  scopePermissions: readonly PermissionTicketRecord[],
  collapsed: boolean,
): PermissionTicketRecord[] {
  const { byCallId, unmatched } = matchPermissionsToTurn(turn, scopePermissions);
  return collapsed ? [...Object.values(byCallId).flat(), ...unmatched] : unmatched;
}

function shouldRenderActiveTurnFooter(
  turn: ActivePartnerTurn,
  visibleTickets: readonly PermissionTicketRecord[],
  managedRunsCount: number,
  isFirstInTurn: boolean,
  collapsed: boolean,
): boolean {
  const hasFooter = hasVisiblePartnerTurnFooter(turn, visibleTickets, collapsed);
  if (!hasFooter && managedRunsCount === 0 && !isFirstInTurn) return false;
  return hasFooter || turn.status === 'running' || turn.status === 'error' || visibleTickets.length > 0 || managedRunsCount > 0;
}

function ActiveTurnFooterRow({
  row, conversationId, normalizedThreadId, compact, partnerNames, scopePermissions,
}: {
  row: Extract<ChatVirtualRow, { kind: 'active_turn_footer' }>;
  conversationId: string;
  normalizedThreadId: string | null;
  compact: boolean;
  partnerNames: Readonly<Record<string, string>>;
  partnerMetaById?: Readonly<Record<string, { readonly avatar?: string | null; readonly avatarColor?: AvatarHue | null }>>;
  scopePermissions: readonly PermissionTicketRecord[];
}) {
  const { turn, processExpanded, isFirstInTurn = false, managedRuns = [] } = row;
  useResolvedAskRegistryVersion();
  const partnerName = partnerLabelFromMap(partnerNames, turn.partnerId);
  const collapsed = processExpanded === false;
  const visibleTickets = resolveVisibleFooterTickets(turn, scopePermissions, collapsed);
  if (!shouldRenderActiveTurnFooter(turn, visibleTickets, managedRuns.length, isFirstInTurn, collapsed)) return null;
  return (
    <div className={`mbot-msg-row mbot-msg-row--partner${!isFirstInTurn ? ' mbot-msg-row--continuation' : ''}`}>
      <PartnerTurnAvatar partnerId={turn.partnerId} partnerName={partnerName} compact={compact} isContinuation={!isFirstInTurn} />
      <div className="mbot-msg-body">
        {isFirstInTurn ? <PartnerTurnHeader partnerId={turn.partnerId} partnerName={partnerName} isRunning={turn.status === 'running'} /> : null}
        {managedRuns.length > 0 ? (
          <SubagentAnchorStrip
            calls={[]} managedRuns={managedRuns} conversationId={conversationId}
            threadId={normalizedThreadId} turnId={turn.turnId} partnerName={partnerName}
          />
        ) : null}
        <PartnerTurnFooter isFinalSlice turn={turn} unmatched={visibleTickets} partnerName={partnerName} compact={compact} />
      </div>
    </div>
  );
}

function renderPrimaryChatRow(props: ChatVirtualRowViewProps): ReactNode {
  const { row, conversationId, normalizedThreadId, compact, isDedicatedPartner, highlightedMsgId, partnerNames, partnerMetaById, scopePermissions, onInspectProcess } = props;
  if (row.kind === 'message') {
    const meta = partnerMetaById?.[row.entry.message.senderId];
    return (
      <MessageBubble
        message={row.entry.message} conversationId={conversationId} threadId={normalizedThreadId}
        senderLabel={resolveSenderLabelFromMap(row.entry.message, partnerNames)}
        partnerAvatar={meta?.avatar} partnerAvatarColor={meta?.avatarColor}
        linkedThread={row.linkedThread} linkedThreadReplyCount={row.replyCount}
        compact={compact} isDedicatedPartnerChat={isDedicatedPartner}
        highlighted={highlightedMsgId === row.messageId}
        isMidTurnSteer={row.entry.isMidTurnSteer} onInspectProcess={onInspectProcess}
        managedRuns={row.managedRuns}
      />
    );
  }
  if (row.kind === 'active_turn_slice') {
    return (
      <PartnerTurnTrajectory
        turn={row.entry.turn} conversationId={conversationId} threadId={normalizedThreadId}
        partnerName={partnerLabelFromMap(partnerNames, row.entry.turn.partnerId)}
        tickets={scopePermissions} compact={compact}
        segmentsOverride={row.entry.fallbackUnsegmented ? undefined : row.entry.segments}
        isContinuation={!row.entry.isFirstSlice} isFinalSlice={row.entry.isLastSlice}
        hasLaterToolsAfterSlice={row.entry.hasLaterToolsInTurn}
        collapsibleProcess={row.processExpanded !== undefined}
        processExpanded={row.processExpanded}
        managedRuns={row.managedRuns}
      />
    );
  }
  if (row.kind === 'active_turn_process_bar') {
    return (
      <ActiveTurnProcessBarRow
        row={row}
        conversationId={conversationId}
        normalizedThreadId={normalizedThreadId}
        compact={compact}
        partnerNames={partnerNames}
        scopePermissions={scopePermissions}
      />
    );
  }
  return <ActiveTurnSegmentRow row={row as Extract<ChatVirtualRow, { kind: 'active_turn_segment' }>} conversationId={conversationId} normalizedThreadId={normalizedThreadId} compact={compact} partnerNames={partnerNames} scopePermissions={scopePermissions} />;
}

function renderSecondaryChatRow(props: ChatVirtualRowViewProps): ReactNode {
  const { row, conversationId, normalizedThreadId, compact, emptyText, partnerNames, scopePermissions, scopeHandoffs, renderExtraFooter } = props;
  if (row.kind === 'empty') return <div className="mbot-chat-stream__empty">{emptyText}</div>;
  if (row.kind === 'date_divider') return <ChatDateDivider timestamp={row.timestamp} />;
  if (row.kind === 'unread_divider') return <UnreadMessageDivider />;
  if (row.kind === 'active_turn_footer') {
    return (
      <ActiveTurnFooterRow
        row={row} conversationId={conversationId} normalizedThreadId={normalizedThreadId}
        compact={compact} partnerNames={partnerNames} scopePermissions={scopePermissions}
      />
    );
  }
  if (row.kind === 'handoff_cluster') return <HandoffSubagentCluster handoffs={scopeHandoffs} partnerNames={partnerNames} />;
  if (row.kind === 'permission_bar') return <InlinePermissionBar ticket={row.ticket} partnerName={partnerLabelFromMap(partnerNames, row.ticket.partnerId)} />;
  return renderExtraFooter ? <>{renderExtraFooter(conversationId)}</> : null;
}

export const ChatVirtualRowView = memo(function ChatVirtualRowView(props: ChatVirtualRowViewProps) {
  const { kind } = props.row;
  if (kind === 'message' || kind === 'active_turn_slice' || kind === 'active_turn_segment' || kind === 'active_turn_process_bar') {
    return renderPrimaryChatRow(props);
  }
  return renderSecondaryChatRow(props);
});
