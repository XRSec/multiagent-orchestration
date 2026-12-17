/**
 * Purpose: Card 3 in Settings Task Callbacks displaying the 10 most recent callback deliveries and one-click retry on failed rows.
 * Context: Consumes /api/callbacks/deliveries and /api/callbacks/deliveries/:id/retry via CallbackSettingsSection.
 * Exports/Usage: Export CallbackDeliveriesCard from './CallbackDeliveriesCard.tsx'.
 * Prerequisites: React 19, react-i18next, lucide-react, ../../../components/ui/index.ts, ../../../types/index.ts.
 */
import { useTranslation } from 'react-i18next';
import { History, RefreshCw, RotateCcw } from 'lucide-react';
import { Badge, Button, type BadgeTone } from '../../../components/ui/index.ts';
import type { CallbackDeliveryRecord, CallbackDeliveryStatus } from '../../../types/index.ts';
import { formatDeliveryTimestamp } from './callbackChannelFormModel.ts';

export interface CallbackDeliveriesCardProps {
  readonly deliveries: readonly CallbackDeliveryRecord[];
  readonly loading: boolean;
  readonly retryingId: string | null;
  readonly errorMsg: string | null;
  readonly onRefresh: () => void;
  readonly onRetry: (deliveryId: string) => void;
}

const STATUS_TONES: Record<CallbackDeliveryStatus, BadgeTone> = {
  delivered: 'ok',
  failed: 'danger',
  retrying: 'warn',
  skipped: 'neutral',
};

function resolveStatusMeta(
  status: CallbackDeliveryStatus,
  t: ReturnType<typeof useTranslation<'settings'>>['t'],
): { readonly label: string; readonly tone: BadgeTone } {
  const keyMap: Record<CallbackDeliveryStatus, 'statusDelivered' | 'statusFailed' | 'statusRetrying' | 'statusSkipped'> = {
    delivered: 'statusDelivered',
    failed: 'statusFailed',
    retrying: 'statusRetrying',
    skipped: 'statusSkipped',
  };
  const key = keyMap[status];
  return key
    ? { label: t(`callbacks.deliveries.${key}`), tone: STATUS_TONES[status] }
    : { label: status, tone: 'neutral' };
}

function DeliveryRow({ record, retrying, onRetry }: { readonly record: CallbackDeliveryRecord; readonly retrying: boolean; readonly onRetry: (id: string) => void }) {
  const { t } = useTranslation('settings');
  const statusMeta = resolveStatusMeta(record.status, t);
  const titleText = record.label || record.targetSummary || record.channelId;
  return (
    <div className="mbot-callbacks-delivery-row" data-testid={`callback-delivery-row-${record.id}`}>
      <div className="mbot-callbacks-delivery-row__main">
        <div className="mbot-callbacks-delivery-row__top">
          <span className="mbot-callbacks-row__title">{titleText}</span>
          <Badge tone="neutral" size="xs" mono>{record.channelKind || record.channelId}</Badge>
          <Badge tone={statusMeta.tone} size="xs" title={record.errorMessage ?? record.responsePreview ?? undefined} data-testid={`callback-delivery-status-${record.id}`}>
            {statusMeta.label}
          </Badge>
          <span className="mbot-callbacks-delivery-row__time">{formatDeliveryTimestamp(record.createdAt)}</span>
        </div>
        <span className="mbot-callbacks-mono">
          {record.targetSummary}{record.attempts > 1 ? t('callbacks.deliveries.attempts', { count: record.attempts }) : ''}
        </span>
        {record.errorMessage ? (
          <span className="mbot-callbacks-delivery-row__err" title={record.errorMessage}>{record.errorMessage}</span>
        ) : null}
      </div>
      {record.status === 'failed' ? (
        <Button variant="secondary" size="xs" loading={retrying} data-testid={`retry-callback-delivery-btn-${record.id}`} onClick={() => onRetry(record.id)}>
          <RotateCcw size={12} aria-hidden="true" /><span>{t('callbacks.deliveries.retryBtn')}</span>
        </Button>
      ) : null}
    </div>
  );
}

export function CallbackDeliveriesCard({ deliveries, loading, retryingId, errorMsg, onRefresh, onRetry }: CallbackDeliveriesCardProps) {
  const { t } = useTranslation('settings');
  return (
    <section className="mbot-callbacks-card" aria-label={t('callbacks.deliveries.ariaLabel')} data-testid="callback-deliveries-card">
      <div className="mbot-callbacks-card__head">
        <div className="mbot-callbacks-card__title-wrap">
          <div className="mbot-callbacks-card__title-row">
            <History size={15} aria-hidden="true" />
            <h3 className="mbot-callbacks-card__title">{t('callbacks.deliveries.title')}</h3>
            <Badge tone="neutral" size="xs">{t('callbacks.deliveries.recentBadge')}</Badge>
          </div>
          <p className="mbot-callbacks-card__desc">{t('callbacks.deliveries.desc')}</p>
        </div>
        <Button variant="secondary" size="sm" loading={loading} data-testid="refresh-callback-deliveries-btn" onClick={onRefresh}>
          <RefreshCw size={13} aria-hidden="true" /><span>{t('callbacks.deliveries.refreshBtn')}</span>
        </Button>
      </div>
      {errorMsg ? <div className="mbot-callbacks-row"><span className="mbot-callbacks-error" role="alert">{errorMsg}</span></div> : null}
      {deliveries.length === 0 ? (
        <div className="mbot-callbacks-empty" data-testid="callback-deliveries-empty">{loading ? t('callbacks.deliveries.loading') : t('callbacks.deliveries.empty')}</div>
      ) : (
        <div className="mbot-callbacks-delivery-list">
          {deliveries.slice(0, 10).map((record) => (
            <DeliveryRow key={record.id} record={record} retrying={retryingId === record.id} onRetry={onRetry} />
          ))}
        </div>
      )}
    </section>
  );
}
