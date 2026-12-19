/**
 * Purpose: Virtual row presentation component mapping ChatVirtualRow variants to memoized message, turn-segment, and banner UI.
 * Context: Keeps ScopeMessageStream.tsx <= 500 lines and isolates per-row React reconciliation.
 * Exports/Usage: Export ChatVirtualRowView and ChatVirtualRowViewProps from './ChatVirtualRowView.tsx'.
 * Prerequisites: React 19, ./MessageBubble.tsx, ./ActiveTurnTrajectory.tsx, ./InterleavedTurnSegments.tsx, ./TrajectoryTree.tsx.
 */
import { memo, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { ChatMessageRecord, PermissionTicketRecord, TaskHandoffRecord } from '../../types/index.ts';
import { PartnerTurnAvatar, PartnerTurnFooter, PartnerTurnHeader, PartnerTurnTrajectory } from './ActiveTurnTrajectory.tsx';
import type { ChatVirtualRow } from './chatVirtualRows.ts';
import { InlinePermissionBar } from './InlinePermissionBar.tsx';
import { InterleavedTurnSegments } from './InterleavedTurnSegments.tsx';
import { LiveTurnProcessBar } from './LiveTurnProcessBar.tsx';
import { MessageBubble } from './MessageBubble.tsx';
import { partnerLabelFromMap, resolveSenderLabelFromMap } from './scopeStreamModel.ts';
import { HandoffSubagentCluster } from './TrajectoryTree.tsx';
import { matchPermissionsToTurn } from './trajectoryModel.ts';

export interface ChatVirtualRowViewProps {
  row: ChatVirtualRow;
  conversationId: string;
  normalizedThreadId: string | null;
  compact: boolean;
  emptyText: string;
  isDedicatedPartner: boolean;
  highlightedMsgId: string | null;
  partnerNames: Readonly<Record<string, string>>;
  scopePermissions: readonly PermissionTicketRecord[];
  scopeHandoffs: readonly TaskHandoffRecord[];
  onInspectProcess?: (message: ChatMessageRecord) => void;
  renderExtraFooter?: (conversationId: string) => ReactNode;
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
  row, compact, partnerNames,
}: {
  row: Extract<ChatVirtualRow, { kind: 'active_turn_process_bar' }>;
  compact: boolean;
  partnerNames: Readonly<Record<string, string>>;
}) {
  const { turn, isFirstInTurn, isContinuationSlice, expanded } = row;
  const partnerName = partnerLabelFromMap(partnerNames, turn.partnerId);
  const barNode = <LiveTurnProcessBar turn={turn} expanded={expanded} />;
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
  scopePermissions: readonly PermissionTicketRecord[];
}) {
  const { turn, segment, isFirstInTurn, isContinuationSlice, isLastInTurn, hasLaterToolsInTurn, flatTools } = row;
  const partnerName = partnerLabelFromMap(partnerNames, turn.partnerId);
  const { byCallId } = matchPermissionsToTurn(turn, scopePermissions);
  const segNode = (
    <InterleavedTurnSegments
      segments={[segment]} toolCallsById={turn.toolCalls} isRunning={turn.status === 'running' && isLastInTurn}
      partnerName={partnerName} permissionsByCallId={byCallId} conversationId={conversationId}
      threadId={normalizedThreadId} turnId={turn.turnId} hasLaterToolsAfterSlice={hasLaterToolsInTurn} compact={compact}
      flatTools={flatTools}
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

function ActiveTurnFooterRow({
  row, partnerNames, scopePermissions,
}: {
  row: Extract<ChatVirtualRow, { kind: 'active_turn_footer' }>;
  partnerNames: Readonly<Record<string, string>>;
  scopePermissions: readonly PermissionTicketRecord[];
}) {
  const { turn, processExpanded } = row;
  const partnerName = partnerLabelFromMap(partnerNames, turn.partnerId);
  const { byCallId, unmatched } = matchPermissionsToTurn(turn, scopePermissions);
  const visibleTickets = processExpanded === false
    ? [...Object.values(byCallId).flat(), ...unmatched]
    : unmatched;
  if (turn.status !== 'error' && visibleTickets.length === 0) return null;
  return (
    <div className="mbot-msg-row mbot-msg-row--partner mbot-msg-row--continuation">
      <div className="mbot-avatar mbot-avatar--spacer" aria-hidden="true" />
      <div className="mbot-msg-body">
        <PartnerTurnFooter isFinalSlice turn={turn} unmatched={visibleTickets} partnerName={partnerName} />
      </div>
    </div>
  );
}

function renderPrimaryChatRow(props: ChatVirtualRowViewProps): ReactNode {
  const { row, conversationId, normalizedThreadId, compact, isDedicatedPartner, highlightedMsgId, partnerNames, scopePermissions, onInspectProcess } = props;
  if (row.kind === 'message') {
    return (
      <MessageBubble
        message={row.entry.message} conversationId={conversationId} threadId={normalizedThreadId}
        senderLabel={resolveSenderLabelFromMap(row.entry.message, partnerNames)}
        linkedThread={row.linkedThread} linkedThreadReplyCount={row.replyCount}
        compact={compact} isDedicatedPartnerChat={isDedicatedPartner}
        highlighted={highlightedMsgId === row.messageId}
        isMidTurnSteer={row.entry.isMidTurnSteer} onInspectProcess={onInspectProcess}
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
      />
    );
  }
  if (row.kind === 'active_turn_process_bar') {
    return <ActiveTurnProcessBarRow row={row} compact={compact} partnerNames={partnerNames} />;
  }
  return <ActiveTurnSegmentRow row={row as Extract<ChatVirtualRow, { kind: 'active_turn_segment' }>} conversationId={conversationId} normalizedThreadId={normalizedThreadId} compact={compact} partnerNames={partnerNames} scopePermissions={scopePermissions} />;
}

function renderSecondaryChatRow(props: ChatVirtualRowViewProps): ReactNode {
  const { row, conversationId, emptyText, partnerNames, scopePermissions, scopeHandoffs, renderExtraFooter } = props;
  if (row.kind === 'empty') return <div className="mbot-chat-stream__empty">{emptyText}</div>;
  if (row.kind === 'unread_divider') return <UnreadMessageDivider />;
  if (row.kind === 'active_turn_footer') return <ActiveTurnFooterRow row={row} partnerNames={partnerNames} scopePermissions={scopePermissions} />;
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
