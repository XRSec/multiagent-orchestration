/**
 * Purpose: Antigravity-style StepChecklistCard, lightweight clickable SemanticCommandTagRow, LiveCommandTagsStrip, and LiveWorkingIndicator.
 * Context: Surfaces live checklist progress, clickable command summary tags, and bottom Working shimmer while folding cleanly into SettledExecutionSummary when settled.
 * Exports/Usage: Export StepChecklistCard, SemanticCommandTagRow, LiveCommandTagsStrip, LiveWorkingIndicator, and resolveCommandTagHeadline.
 * Prerequisites: React 19, lucide-react, ./stepChecklistModel.ts, ./StepCommandDetails.tsx, ./trajectoryModel.ts, ./stepChecklist.css.
 */
import { useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { AlertCircle, CheckCircle2, ChevronRight, Circle, MinusCircle, Terminal } from 'lucide-react';
import type { NormalizedToolCall, PermissionTicketRecord } from '../../types/index.ts';
import { AgyShimmerText } from './AgyTextMotion.tsx';
import { GroupElapsedClock } from './GroupElapsedClock.tsx';
import { InlinePermissionBar } from './InlinePermissionBar.tsx';
import { StepCallDetailsPanel } from './StepCommandDetails.tsx';
import type { StepChecklistItem, StepChecklistStatus } from './stepChecklistModel.ts';
import { describeStepCall, formatToolOutputPreview, isSubagentToolCall, type StepCallDetail } from './trajectoryModel.ts';
import { summarizeFallbackCommand } from './turnSegmentCoalescer.ts';
import './stepChecklist.css';

function renderChecklistIcon(status: StepChecklistStatus): ReactNode {
  if (status === 'done') return <CheckCircle2 size={14} aria-hidden="true" className="mbot-step-checklist__icon mbot-step-checklist__icon--done" />;
  if (status === 'in_progress') return <span className="mbot-step-checklist__spinner" aria-hidden="true" />;
  if (status === 'failed') return <AlertCircle size={14} aria-hidden="true" className="mbot-step-checklist__icon mbot-step-checklist__icon--failed" />;
  if (status === 'skipped') return <MinusCircle size={14} aria-hidden="true" className="mbot-step-checklist__icon mbot-step-checklist__icon--skipped" />;
  return <Circle size={14} aria-hidden="true" className="mbot-step-checklist__icon mbot-step-checklist__icon--pending" />;
}

export function StepChecklistCard({ items }: { readonly items: readonly StepChecklistItem[] }) {
  const { t } = useTranslation('chat');
  if (items.length === 0) return null;
  return (
    <div className="mbot-step-checklist" role="region" aria-label={t('trajectory.checklistAria')} data-testid="step-checklist-card">
      <ul className="mbot-step-checklist__list">
        {items.map((item, idx) => (
          <li key={`${idx}-${item.title}`} className={`mbot-step-checklist__item mbot-step-checklist__item--${item.status}`} data-step-status={item.status}>
            {renderChecklistIcon(item.status)}
            <span className="mbot-step-checklist__title">{item.title}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

type CommandTagI18nKey = 'trajectory.commandRunning' | 'trajectory.commandFailed' | 'trajectory.commandRan';

export function resolveCommandTagHeadline(
  detail: StepCallDetail,
  t: (key: CommandTagI18nKey, opts: { summary: string }) => string,
): string {
  const summary = detail.semanticSummary || summarizeFallbackCommand(detail.call) || detail.targetSnippet;
  if (!summary) return detail.label;
  const status = detail.call.status;
  if (status === 'running' || status === 'pending') return t('trajectory.commandRunning', { summary });
  if (status === 'failed') return t('trajectory.commandFailed', { summary });
  return t('trajectory.commandRan', { summary });
}

function renderDetailsChevron(hasDetails: boolean, isOpen: boolean): ReactNode {
  if (!hasDetails) return null;
  return (
    <ChevronRight
      size={13}
      aria-hidden="true"
      className={`mbot-cmd-tag__chevron mbot-fold-chevron${isOpen ? ' mbot-fold-chevron--open' : ''}`}
    />
  );
}

function renderCommandLeadStatus(status: NormalizedToolCall['status']): ReactNode {
  if (status === 'running' || status === 'pending') return <span className="mbot-pulse-dot" aria-hidden="true" />;
  if (status === 'failed') return <AlertCircle size={13} aria-hidden="true" />;
  return null;
}

export function SemanticCommandTagRow({
  detail,
  tickets = [],
  partnerName,
}: {
  readonly detail: StepCallDetail;
  readonly tickets?: readonly PermissionTicketRecord[];
  readonly partnerName?: string;
}) {
  const { t } = useTranslation('chat');
  const [open, setOpen] = useState(false);
  const { call } = detail;
  const hasDetails = Object.keys(call.arguments).length > 0 || Boolean(formatToolOutputPreview(call.output));
  const isOpen = open || tickets.length > 0;
  const headline = resolveCommandTagHeadline(detail, t);
  const isFailed = call.status === 'failed';
  const rawToolName = detail.mcpLabel ?? (call.toolName || call.canonicalName);

  return (
    <div className="mbot-cmd-tag" data-testid="semantic-command-tag" data-tool-name={rawToolName}>
      <button
        type="button"
        className={`mbot-cmd-tag__trigger${isFailed ? ' mbot-cmd-tag__trigger--failed' : ''}`}
        aria-expanded={hasDetails ? isOpen : undefined}
        disabled={!hasDetails}
        title={headline}
        onClick={() => { if (hasDetails) setOpen((v) => !v); }}
      >
        {renderCommandLeadStatus(call.status)}
        {call.status === 'running' || call.status === 'pending' ? (
          <AgyShimmerText active className="mbot-cmd-tag__text">{headline}</AgyShimmerText>
        ) : (
          <span className="mbot-cmd-tag__text">{headline}</span>
        )}
        {renderDetailsChevron(hasDetails, isOpen)}
      </button>
      {isOpen && hasDetails ? <StepCallDetailsPanel detail={detail} /> : null}
      {tickets.map((ticket) => <InlinePermissionBar key={ticket.requestId} ticket={ticket} partnerName={partnerName} />)}
    </div>
  );
}

export function selectLiveCommandTagDetails(calls: readonly NormalizedToolCall[]): StepCallDetail[] {
  const activeDetails: StepCallDetail[] = [];
  for (const call of calls) {
    if (isSubagentToolCall(call)) continue;
    if (call.status !== 'running' && call.status !== 'pending') continue;
    const detail = describeStepCall(call);
    if (detail.category === 'command') activeDetails.push(detail);
  }
  return activeDetails;
}

function RunningShellCardRow({
  detail,
  tickets = [],
  partnerName,
}: {
  readonly detail: StepCallDetail;
  readonly tickets?: readonly PermissionTicketRecord[];
  readonly partnerName?: string;
}) {
  const [open, setOpen] = useState(false);
  const { call } = detail;
  const hasDetails = Object.keys(call.arguments).length > 0 || Boolean(formatToolOutputPreview(call.output));
  const isOpen = open || tickets.length > 0;
  const title = detail.semanticSummary || detail.targetSnippet || detail.label;

  return (
    <div className="mbot-bg-shell-card__row-wrap" data-testid="live-bg-shell-row">
      <button
        type="button"
        className="mbot-bg-shell-card__row"
        aria-expanded={hasDetails ? isOpen : undefined}
        disabled={!hasDetails}
        title={title}
        onClick={() => { if (hasDetails) setOpen((v) => !v); }}
      >
        <Terminal size={14} aria-hidden="true" className="mbot-bg-shell-card__icon" />
        <span className="mbot-bg-shell-card__title">{title}</span>
        {hasDetails ? (
          <ChevronRight
            size={13}
            aria-hidden="true"
            className={`mbot-cmd-tag__chevron mbot-fold-chevron${isOpen ? ' mbot-fold-chevron--open' : ''}`}
          />
        ) : null}
      </button>
      {isOpen && hasDetails ? <StepCallDetailsPanel detail={detail} /> : null}
      {tickets.map((ticket) => <InlinePermissionBar key={ticket.requestId} ticket={ticket} partnerName={partnerName} />)}
    </div>
  );
}

export function LiveBackgroundShellCard({
  details,
  permissionsByCallId = {},
  partnerName,
}: {
  readonly details: readonly StepCallDetail[];
  readonly permissionsByCallId?: Readonly<Record<string, readonly PermissionTicketRecord[]>>;
  readonly partnerName?: string;
}) {
  const { t } = useTranslation('chat');
  if (details.length === 0) return null;
  return (
    <div className="mbot-bg-shell-card" role="region" aria-label={t('liveTasks.cardTitle')} data-testid="live-bg-shell-card">
      <div className="mbot-bg-shell-card__head">
        <span className="mbot-pulse-dot" aria-hidden="true" />
        <span>{t('liveTasks.cardTitle')}</span>
      </div>
      <div className="mbot-bg-shell-card__list">
        {details.map((detail) => (
          <RunningShellCardRow
            key={detail.call.toolCallId}
            detail={detail}
            tickets={permissionsByCallId[detail.call.toolCallId] ?? []}
            partnerName={partnerName}
          />
        ))}
      </div>
    </div>
  );
}

export function LiveCommandTagsStrip({
  calls,
  permissionsByCallId = {},
  partnerName,
}: {
  readonly calls: readonly NormalizedToolCall[];
  readonly permissionsByCallId?: Readonly<Record<string, readonly PermissionTicketRecord[]>>;
  readonly partnerName?: string;
}) {
  const activeDetails = selectLiveCommandTagDetails(calls);
  if (activeDetails.length === 0) return null;
  return (
    <div className="mbot-cmd-tags-strip" data-testid="live-command-tags-strip">
      <LiveBackgroundShellCard details={activeDetails} permissionsByCallId={permissionsByCallId} partnerName={partnerName} />
    </div>
  );
}

export function LiveWorkingIndicator({
  focusText,
  startedAt,
  isFocus = false,
}: {
  readonly focusText?: string | null;
  readonly startedAt?: string;
  readonly isFocus?: boolean;
}) {
  const { t } = useTranslation('chat');
  const label = focusText?.trim() || t('liveTurn.working');
  const cls = isFocus ? 'mbot-live-working mbot-live-working--focus' : 'mbot-live-working';
  return (
    <div className={cls} data-testid="live-turn-working-indicator">
      <AgyShimmerText>{label}</AgyShimmerText>
      {isFocus && startedAt ? <GroupElapsedClock startedAt={startedAt} className="mbot-action-group-fold__elapsed" /> : null}
    </div>
  );
}
