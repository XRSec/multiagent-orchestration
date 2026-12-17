/**
 * Purpose: Live task handoff status card showing partner-to-partner delegation lifecycle, anti-wrap pills, and results.
 * Context: Transitions in-place across queued -> running -> steered -> completed -> failed -> cancelled via SSE updates.
 * Exports/Usage: Export TaskHandoffCard and TaskHandoffCardProps from './TaskHandoffCard.tsx'.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ../../store/daemonStore.ts, ./threadsCardsModel.ts.
 */
import { useTranslation } from 'react-i18next';
import { ArrowRight } from 'lucide-react';
import { Badge } from '../../components/ui/index.ts';
import { useDaemonStore } from '../../store/daemonStore.ts';
import type { TaskHandoffRecord } from '../../types/index.ts';
import {
  DELIVERY_MODE_LABELS,
  formatClockTime,
  HANDOFF_STATUS_META,
  resolvePartnerLabel,
  WAKE_KIND_LABELS,
} from './threadsCardsModel.ts';
import './threadsCards.css';

export interface TaskHandoffCardProps {
  handoff: TaskHandoffRecord;
  fromPartnerName?: string;
  toPartnerName?: string;
  compact?: boolean;
}

function HandoffHeader({
  handoff,
  fromLabel,
  toLabel,
}: {
  handoff: TaskHandoffRecord;
  fromLabel: string;
  toLabel: string;
}) {
  const statusMeta = HANDOFF_STATUS_META[handoff.status];
  return (
    <div className="mbot-card-head">
      <div className="mbot-card-title">
        <span className="mbot-card-title__name" title={handoff.fromPartnerId}>
          {fromLabel}
        </span>
        <ArrowRight size={13} aria-hidden="true" style={{ color: 'var(--text-tertiary)', flexShrink: 0 }} />
        <span className="mbot-card-title__name" title={handoff.toPartnerId}>
          {toLabel}
        </span>
      </div>
      <div className="mbot-card-badges">
        <Badge tone="neutral" size="xs" mono>
          {DELIVERY_MODE_LABELS[handoff.deliveryMode]}
        </Badge>
        {handoff.wakeKind ? (
          <Badge tone="outline" size="xs">
            {WAKE_KIND_LABELS[handoff.wakeKind]}
          </Badge>
        ) : null}
        <Badge tone={statusMeta.tone} size="xs">
          {handoff.status === 'running' ? (
            <span className="mbot-thinking-pulse" aria-hidden="true">
              ●
            </span>
          ) : null}
          <span>{statusMeta.label}</span>
        </Badge>
      </div>
    </div>
  );
}

export function TaskHandoffCard({
  handoff,
  fromPartnerName,
  toPartnerName,
  compact = false,
}: TaskHandoffCardProps) {
  const { t } = useTranslation('chat');
  const partners = useDaemonStore((s) => s.partners);
  const fromLabel = resolvePartnerLabel(handoff.fromPartnerId, partners, fromPartnerName);
  const toLabel = resolvePartnerLabel(handoff.toPartnerId, partners, toPartnerName);
  const timeText = formatClockTime(handoff.updatedAt || handoff.createdAt);
  const cardClass = ['mbot-handoff-card', compact ? 'mbot-handoff-card--compact' : '']
    .filter(Boolean)
    .join(' ');

  return (
    <article
      className={cardClass}
      data-handoff-id={handoff.handoffId}
      data-status={handoff.status}
      aria-label={t('threads.handoffCard.ariaLabel', { from: fromLabel, to: toLabel })}
    >
      <HandoffHeader handoff={handoff} fromLabel={fromLabel} toLabel={toLabel} />
      <div className="mbot-card-summary chat-content-text">{handoff.objective}</div>
      {handoff.resultSummary ? (
        <div className="mbot-handoff-card__result chat-content-text">
          <strong>{t('threads.handoffCard.resultLabel')}</strong>
          {handoff.resultSummary}
        </div>
      ) : null}
      <div className="mbot-handoff-card__footer">
        <Badge tone="outline" size="xs">
          {handoff.threadId ? t('threads.handoffCard.scopeThread') : t('threads.handoffCard.scopeMain')}
        </Badge>
        <span className="mbot-thread-drawer__time">{timeText}</span>
      </div>
    </article>
  );
}
