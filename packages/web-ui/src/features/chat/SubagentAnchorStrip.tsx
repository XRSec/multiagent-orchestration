/**
 * Purpose: Always-visible Column 2 Subagent Anchor Cards that launch Column 3 cascading subagent panes on click.
 * Context: Ensures subagent invocations are never hidden inside collapsed WorkedForCollapsible or ProcessSummaryBar drawers.
 * Exports/Usage: Export SubagentAnchorStrip, SubagentAnchorCard, and SubagentAnchorStripProps.
 * Prerequisites: React 19, lucide-react, ../../store/daemonStore.ts, ./trajectoryModel.ts, ./SubagentNestedTrace.tsx.
 */
import { useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { AlertCircle, ArrowRight, CheckCircle2, ChevronDown, ChevronRight } from 'lucide-react';
import { Badge } from '../../components/ui/index.ts';
import { countNestedSubagents } from '../../store/subagentPaneSelectors.ts';
import { daemonStore, useDaemonStore } from '../../store/daemonStore.ts';
import type { NormalizedToolCall, PermissionTicketRecord, SubagentPaneEntry } from '../../types/index.ts';
import { InlinePermissionBar } from './InlinePermissionBar.tsx';
import { SubagentNestedTrace, resolveSubagentStatusLabel, statusToBadgeTone } from './SubagentNestedTrace.tsx';
import { describeSubagentCall, formatDurationMs, type SubagentCallSummary } from './trajectoryModel.ts';
import './subagentAnchor.css';

export interface SubagentAnchorStripProps {
  calls: readonly NormalizedToolCall[];
  conversationId?: string;
  threadId?: string | null;
  messageId?: string;
  turnId?: string;
  fallbackDuration?: string;
  permissionsByCallId?: Record<string, PermissionTicketRecord[]>;
  partnerName?: string;
}

export interface SubagentAnchorCardProps {
  call: NormalizedToolCall;
  conversationId?: string;
  threadId?: string | null;
  messageId?: string;
  turnId?: string;
  fallbackDuration?: string;
  tickets?: readonly PermissionTicketRecord[];
  partnerName?: string;
}

function renderAnchorLeadIcon(status: string): ReactNode {
  if (status === 'failed' || status === 'cancelled') {
    return (
      <span className="mbot-subagent-anchor__lead-icon mbot-subagent-anchor__lead-icon--failed" aria-hidden="true">
        <AlertCircle size={13} />
      </span>
    );
  }
  if (status === 'running' || status === 'pending' || status === 'steered') {
    return <span className="mbot-pulse-dot" aria-hidden="true" />;
  }
  return (
    <span className="mbot-subagent-anchor__lead-icon" aria-hidden="true">
      <CheckCircle2 size={13} />
    </span>
  );
}

function buildPaneId(conversationId: string, callId: string, messageId?: string, turnId?: string): string {
  return `${conversationId}:${messageId ?? turnId ?? 'live'}:${callId}`;
}

function AnchorCardBadges({
  summary,
  nestedCount,
  durationLabel,
}: {
  summary: SubagentCallSummary;
  nestedCount: number;
  durationLabel: string;
}) {
  const { t } = useTranslation('chat');
  return (
    <span className="mbot-subagent-anchor__left">
      {renderAnchorLeadIcon(summary.status)}
      <Badge tone={summary.isDefine ? 'neutral' : 'info'} size="xs">
        {summary.isDefine ? `define · ${summary.roleLabel}` : summary.roleLabel}
      </Badge>
      {summary.modelLabel ? <Badge tone="outline" size="xs" mono>{summary.modelLabel}</Badge> : null}
      {summary.childToolCount > 0 ? <Badge tone="neutral" size="xs">{t('trajectory.subagentToolSteps', { count: summary.childToolCount })}</Badge> : null}
      {nestedCount > 0 ? <Badge tone="thinking" size="xs">{t('trajectory.nestedSubagents', { count: nestedCount })}</Badge> : null}
      {durationLabel ? <span className="mbot-step-row__duration">{durationLabel}</span> : null}
    </span>
  );
}

function AnchorCardButton({
  summary,
  nestedCount,
  durationLabel,
  canOpen,
  isSelected,
  onOpen,
}: {
  summary: SubagentCallSummary;
  nestedCount: number;
  durationLabel: string;
  canOpen: boolean;
  isSelected: boolean;
  onOpen: () => void;
}) {
  const { t } = useTranslation('chat');
  return (
    <button
      type="button"
      className="mbot-subagent-anchor__btn"
      disabled={!canOpen}
      aria-pressed={canOpen ? isSelected : undefined}
      onClick={onOpen}
    >
      <div className="mbot-subagent-anchor__head">
        <AnchorCardBadges summary={summary} nestedCount={nestedCount} durationLabel={durationLabel} />
        <span className="mbot-subagent-anchor__right">
          <Badge tone={statusToBadgeTone(summary.status)} size="xs">
            {resolveSubagentStatusLabel(summary.status)}
          </Badge>
          {canOpen ? (
            <span className="mbot-subagent-anchor__cta">
              <span>{isSelected ? t('trajectory.subagentSelected') : t('trajectory.subagentEnter')}</span>
              <ArrowRight size={11} aria-hidden="true" />
            </span>
          ) : null}
        </span>
      </div>
      {summary.promptPreview ? (
        <div className="mbot-subagent-anchor__preview" title={summary.promptPreview}>
          {summary.promptPreview}
        </div>
      ) : null}
    </button>
  );
}

function hasQuickPeekContent(summary: SubagentCallSummary): boolean {
  const sub = summary.subagent;
  const hasTrace = Boolean(
    sub && (sub.thinking || sub.finalOutput || sub.description || (sub.toolCalls?.length ?? 0) > 0),
  );
  return hasTrace || Boolean(summary.promptPreview) || Boolean(summary.outputPreview);
}

function buildRootSubagentPaneEntry(input: {
  paneId: string;
  conversationId: string;
  threadId: string | null;
  messageId?: string;
  turnId?: string;
  toolCallId: string;
  summary: SubagentCallSummary;
}): SubagentPaneEntry {
  const { paneId, conversationId, threadId, messageId, turnId, toolCallId, summary } = input;
  return {
    paneId,
    conversationId,
    threadId,
    ...(messageId ? { messageId } : {}),
    ...(turnId ? { turnId } : {}),
    rootToolCallId: toolCallId,
    pathToolCallIds: [toolCallId],
    depth: 1,
    roleLabel: summary.isDefine ? `define · ${summary.roleLabel}` : summary.roleLabel,
    ...(summary.modelLabel ? { modelLabel: summary.modelLabel } : {}),
  };
}

function AnchorCardExtras({
  peekOpen,
  hasQuickPeek,
  summary,
  tickets,
  partnerName,
}: {
  peekOpen: boolean;
  hasQuickPeek: boolean;
  summary: SubagentCallSummary;
  tickets: readonly PermissionTicketRecord[];
  partnerName?: string;
}) {
  return (
    <>
      {peekOpen && hasQuickPeek ? (
        <div className="mbot-subagent-anchor__trace">
          <SubagentNestedTrace subagent={summary.subagent} objectiveFallback={summary.promptPreview} outputFallback={summary.outputPreview} />
        </div>
      ) : null}
      {tickets.length > 0 ? (
        <div className="mbot-subagent-anchor__perms">
          {tickets.map((ticket) => <InlinePermissionBar key={ticket.requestId} ticket={ticket} partnerName={partnerName} />)}
        </div>
      ) : null}
    </>
  );
}

function AnchorQuickPeekToggle({ peekOpen, onToggle }: { peekOpen: boolean; onToggle: () => void }) {
  const { t } = useTranslation('chat');
  return (
    <button
      type="button"
      className="mbot-subagent-anchor__peek"
      aria-label={peekOpen ? t('trajectory.collapseInlinePreview') : t('trajectory.expandInlinePreview')}
      title={peekOpen ? t('trajectory.collapseInlinePreview') : t('trajectory.expandInlinePreview')}
      aria-expanded={peekOpen}
      onClick={(e) => { e.stopPropagation(); onToggle(); }}
    >
      {peekOpen ? <ChevronDown size={13} aria-hidden="true" /> : <ChevronRight size={13} aria-hidden="true" />}
    </button>
  );
}

export function SubagentAnchorCard({
  call, conversationId, threadId = null, messageId, turnId, fallbackDuration = '', tickets = [], partnerName,
}: SubagentAnchorCardProps) {
  const [peekOpen, setPeekOpen] = useState(false);
  const firstPane = useDaemonStore((s) => s.openSubagentPanes[0] ?? null);
  const summary = describeSubagentCall(call);
  const nestedCount = countNestedSubagents(summary.subagent);
  const durationLabel = summary.durationMs !== undefined ? formatDurationMs(summary.durationMs) : fallbackDuration;
  const paneId = conversationId ? buildPaneId(conversationId, call.toolCallId, messageId, turnId) : '';
  const isSelected = Boolean(
    conversationId && firstPane?.conversationId === conversationId &&
      firstPane.rootToolCallId === call.toolCallId && (!paneId || firstPane.paneId === paneId),
  );
  const hasQuickPeek = hasQuickPeekContent(summary);
  const handleOpenColumn = (): void => {
    if (!conversationId) return;
    daemonStore.openSubagentPane(
      buildRootSubagentPaneEntry({ paneId, conversationId, threadId, messageId, turnId, toolCallId: call.toolCallId, summary }),
    );
  };

  return (
    <div
      className={`mbot-subagent-anchor${isSelected ? ' mbot-subagent-anchor--selected' : ''}`}
      data-testid="subagent-anchor-card"
      data-subagent-selected={isSelected ? 'true' : 'false'}
    >
      <div className="mbot-subagent-anchor__row">
        <AnchorCardButton
          summary={summary} nestedCount={nestedCount} durationLabel={durationLabel}
          canOpen={Boolean(conversationId)} isSelected={isSelected} onOpen={handleOpenColumn}
        />
        {hasQuickPeek ? <AnchorQuickPeekToggle peekOpen={peekOpen} onToggle={() => setPeekOpen((v) => !v)} /> : null}
      </div>
      <AnchorCardExtras peekOpen={peekOpen} hasQuickPeek={hasQuickPeek} summary={summary} tickets={tickets} partnerName={partnerName} />
    </div>
  );
}

export function SubagentAnchorStrip({
  calls,
  conversationId,
  threadId = null,
  messageId,
  turnId,
  fallbackDuration = '',
  permissionsByCallId = {},
  partnerName,
}: SubagentAnchorStripProps) {
  if (calls.length === 0) return null;
  return (
    <div className="mbot-subagent-anchor-strip" data-testid="subagent-anchor-strip">
      {calls.map((call) => (
        <SubagentAnchorCard
          key={call.toolCallId}
          call={call}
          conversationId={conversationId}
          threadId={threadId}
          messageId={messageId}
          turnId={turnId}
          fallbackDuration={fallbackDuration}
          tickets={permissionsByCallId[call.toolCallId] ?? []}
          partnerName={partnerName}
        />
      ))}
    </div>
  );
}
