/**
 * Purpose: Card 3 in Settings ->「任务回调」displaying the 10 most recent callback deliveries and one-click retry on failed rows.
 * Context: Consumes /api/callbacks/deliveries and /api/callbacks/deliveries/:id/retry via CallbackSettingsSection.
 * Exports/Usage: Export CallbackDeliveriesCard from './CallbackDeliveriesCard.tsx'.
 * Prerequisites: React 19, lucide-react, ../../../components/ui/index.ts, ../../../types/index.ts.
 */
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

const STATUS_META: Record<CallbackDeliveryStatus, { readonly label: string; readonly tone: BadgeTone }> = {
  delivered: { label: '已送达', tone: 'ok' },
  failed: { label: '失败', tone: 'danger' },
  retrying: { label: '重试中', tone: 'warn' },
  skipped: { label: '已跳过', tone: 'neutral' },
};

function DeliveryRow({ record, retrying, onRetry }: { readonly record: CallbackDeliveryRecord; readonly retrying: boolean; readonly onRetry: (id: string) => void }) {
  const statusMeta = STATUS_META[record.status] ?? { label: record.status, tone: 'neutral' as BadgeTone };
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
          {record.targetSummary}{record.attempts > 1 ? ` · 尝试 ${record.attempts} 次` : ''}
        </span>
        {record.errorMessage ? (
          <span className="mbot-callbacks-delivery-row__err" title={record.errorMessage}>{record.errorMessage}</span>
        ) : null}
      </div>
      {record.status === 'failed' ? (
        <Button variant="secondary" size="xs" loading={retrying} data-testid={`retry-callback-delivery-btn-${record.id}`} onClick={() => onRetry(record.id)}>
          <RotateCcw size={12} aria-hidden="true" /><span>重试</span>
        </Button>
      ) : null}
    </div>
  );
}

export function CallbackDeliveriesCard({ deliveries, loading, retryingId, errorMsg, onRefresh, onRetry }: CallbackDeliveriesCardProps) {
  return (
    <section className="mbot-callbacks-card" aria-label="最近回调记录" data-testid="callback-deliveries-card">
      <div className="mbot-callbacks-card__head">
        <div className="mbot-callbacks-card__title-wrap">
          <div className="mbot-callbacks-card__title-row">
            <History size={15} aria-hidden="true" />
            <h3 className="mbot-callbacks-card__title">最近回调记录</h3>
            <Badge tone="neutral" size="xs">最近 10 条</Badge>
          </div>
          <p className="mbot-callbacks-card__desc">展示最近一次投递结果与失败原因，支持对失败记录手动重试。</p>
        </div>
        <Button variant="secondary" size="sm" loading={loading} data-testid="refresh-callback-deliveries-btn" onClick={onRefresh}>
          <RefreshCw size={13} aria-hidden="true" /><span>刷新</span>
        </Button>
      </div>
      {errorMsg ? <div className="mbot-callbacks-row"><span className="mbot-callbacks-error" role="alert">{errorMsg}</span></div> : null}
      {deliveries.length === 0 ? (
        <div className="mbot-callbacks-empty" data-testid="callback-deliveries-empty">{loading ? '正在加载回调记录…' : '暂无回调投递记录。'}</div>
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
