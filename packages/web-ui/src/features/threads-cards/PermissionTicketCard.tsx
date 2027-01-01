/**
 * Purpose: Interactive permission ticket approval card with neutral Cindy operation chrome and anti-wrap pill buttons.
 * Context: Maps ACP/Claude permission options to right-aligned Allow/Deny pill actions backed by daemonStore.respondPermission.
 * Exports/Usage: Export PermissionTicketCard and PermissionTicketCardProps from './PermissionTicketCard.tsx'.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ../../store/daemonStore.ts, ./threadsCardsModel.ts.
 */
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { CheckCircle2, ShieldAlert, ShieldOff } from 'lucide-react';
import { Badge, Button } from '../../components/ui/index.ts';
import { daemonStore, useDaemonStore } from '../../store/daemonStore.ts';
import type { PermissionTicketRecord } from '../../types/index.ts';
import { formatPermissionToolLabel } from '../chat/permissionDisplayFormat.ts';
import {
  buildPermissionActionPlan,
  formatClockTime,
  resolvePartnerLabel,
  resolvePermissionStatusMeta,
  type LocalPermissionResolution,
  type PermissionButtonSpec,
} from './threadsCardsModel.ts';
import './threadsCards.css';

export interface PermissionTicketCardProps {
  ticket: PermissionTicketRecord;
  partnerName?: string;
  compact?: boolean;
  onResolved?: (ticket: PermissionTicketRecord, resolution: LocalPermissionResolution) => void;
}

function TicketStatusIcon({ resolved, tone }: { resolved: boolean; tone: string }) {
  if (!resolved) {
    return <ShieldAlert size={14} aria-hidden="true" style={{ color: 'var(--status-warn)', flexShrink: 0 }} />;
  }
  if (tone === 'ok') {
    return <CheckCircle2 size={14} aria-hidden="true" style={{ color: 'var(--status-ok)', flexShrink: 0 }} />;
  }
  return <ShieldOff size={14} aria-hidden="true" style={{ color: 'var(--text-tertiary)', flexShrink: 0 }} />;
}

function TicketCardHeader({
  ticket,
  displayName,
  statusMeta,
}: {
  ticket: PermissionTicketRecord;
  displayName: string;
  statusMeta: { label: string; tone: 'neutral' | 'outline' | 'accent' | 'ok' | 'warn' | 'danger' | 'thinking' | 'info'; resolved: boolean };
}) {
  const { t } = useTranslation('chat');
  const toolLabel = formatPermissionToolLabel(ticket.toolName);
  return (
    <div className="mbot-card-head">
      <div className="mbot-card-title">
        <TicketStatusIcon resolved={statusMeta.resolved} tone={statusMeta.tone} />
        <span className="mbot-card-title__name" title={ticket.partnerId}>{displayName}</span>
        <Badge tone={!statusMeta.resolved ? 'warn' : 'neutral'} size="xs" mono className="mbot-card-title__tool" title={ticket.toolName}>
          <span className="mbot-card-title__tool-text">{toolLabel || ticket.toolName}</span>
        </Badge>
      </div>
      <div className="mbot-card-badges">
        <Badge tone={ticket.threadId ? 'info' : 'outline'} size="xs">{ticket.threadId ? t('threads.scope.thread') : t('threads.scope.main')}</Badge>
        <Badge tone={statusMeta.tone} size="xs">{statusMeta.label}</Badge>
      </div>
    </div>
  );
}

function PermissionActionsRow(props: {
  specs: readonly PermissionButtonSpec[];
  compact: boolean;
  submittingKey: string | null;
  onSelect: (spec: PermissionButtonSpec) => void;
}) {
  return (
    <div className="mbot-ticket-card__actions">
      {props.specs.map((spec) => (
        <Button
          key={spec.key}
          size={props.compact ? 'xs' : 'sm'}
          variant={spec.variant}
          loading={props.submittingKey === spec.key}
          disabled={props.submittingKey !== null}
          onClick={() => props.onSelect(spec)}
        >
          <span>{spec.label}</span>
        </Button>
      ))}
    </div>
  );
}

function usePermissionTicketAction(
  ticket: PermissionTicketRecord,
  onResolved?: (ticket: PermissionTicketRecord, resolution: LocalPermissionResolution) => void,
) {
  const { t } = useTranslation('chat');
  const [submittingKey, setSubmittingKey] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [localResolution, setLocalResolution] = useState<LocalPermissionResolution | null>(null);

  useEffect(() => {
    setLocalResolution(null);
    setSubmittingKey(null);
    setErrorMsg(null);
  }, [ticket.requestId]);

  const respond = async (spec: PermissionButtonSpec): Promise<void> => {
    setSubmittingKey(spec.key);
    setErrorMsg(null);
    const payload = spec.cancelled ? { cancelled: true } : { optionId: spec.optionId };
    try {
      await daemonStore.respondPermission(ticket.requestId, payload);
      const resolution: LocalPermissionResolution = spec.cancelled
        ? { status: 'cancelled' }
        : { status: 'selected', selectedOptionId: spec.optionId };
      setLocalResolution(resolution);
      onResolved?.(ticket, resolution);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : t('threads.permission.respondFailed'));
    } finally {
      setSubmittingKey(null);
    }
  };

  return { submittingKey, errorMsg, localResolution, respond };
}

export function PermissionTicketCard({
  ticket,
  partnerName,
  compact = false,
  onResolved,
}: PermissionTicketCardProps) {
  const { t } = useTranslation('chat');
  const partners = useDaemonStore((s) => s.partners);
  const action = usePermissionTicketAction(ticket, onResolved);
  const displayName = resolvePartnerLabel(ticket.partnerId, partners, partnerName);
  const statusMeta = resolvePermissionStatusMeta(ticket, action.localResolution);
  const timeText = formatClockTime(ticket.resolvedAt ?? ticket.createdAt);
  const toolLabel = formatPermissionToolLabel(ticket.toolName);
  const operationText = ticket.summary || (toolLabel !== ticket.toolName.trim() ? ticket.toolName : '');
  const cardClass = ['mbot-ticket-card', compact ? 'mbot-ticket-card--compact' : '', !statusMeta.resolved ? 'mbot-ticket-card--pending' : '']
    .filter(Boolean)
    .join(' ');

  return (
    <article
      className={cardClass}
      data-permission-id={ticket.requestId}
      data-status={statusMeta.resolved ? 'resolved' : 'pending'}
      aria-label={t('threads.permission.ariaLabel', { toolName: toolLabel || ticket.toolName })}
    >
      <TicketCardHeader ticket={ticket} displayName={displayName} statusMeta={statusMeta} />
      {operationText ? <div className="mbot-ticket-card__operation chat-content-text">{operationText}</div> : null}
      {!statusMeta.resolved ? (
        <PermissionActionsRow specs={buildPermissionActionPlan(ticket.options)} compact={compact} submittingKey={action.submittingKey} onSelect={(spec) => void action.respond(spec)} />
      ) : timeText ? (
        <div className="mbot-handoff-card__footer">
          <span>{t('threads.permission.requestId', { id: ticket.requestId.slice(0, 8) })}</span>
          <span className="mbot-thread-drawer__time">{timeText}</span>
        </div>
      ) : null}
      {action.errorMsg ? <div className="mbot-thread-drawer__err">{action.errorMsg}</div> : null}
    </article>
  );
}
