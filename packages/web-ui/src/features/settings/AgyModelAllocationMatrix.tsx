/**
 * Purpose: Account × model allocation matrix editor for Antigravity model-weighted sticky session routing.
 * Context: Mounted inside AgyAccountsSection.tsx; delegates pure normalization and diff math to agyAllocationModel.ts.
 * Exports/Usage: Export AgyModelAllocationMatrix and AgyModelAllocationMatrixProps.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ./agyAllocationModel.ts, ./agyAllocation.css.
 */
import { useEffect, useMemo, useState } from 'react';
import { Check, SlidersHorizontal, Sparkles } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Badge, Button, type BadgeTone } from '../../components/ui/index.ts';
import {
  AGY_ACCOUNT_PLANS,
  type AgyAccountPlan,
  type AgyAccountStatus,
  type AgyModelBucket,
  type AgyPoolStrategy,
  type AntigravityAccountSummary,
  type UpdateAgyAllocationsInput,
} from '../../types/index.ts';
import {
  AGY_MODEL_BUCKET_COLUMNS,
  AGY_PLAN_META,
  applyRecommendedPresetsToAll,
  buildAllocationDrafts,
  computeAllBucketShares,
  isAllocationDraftDirty,
  resolveDraftBucketQuotaState,
  resolveRestoreBucketWeight,
  summarizeAccountPlanCounts,
  summarizeAccountPlans,
  toUpdateAllocationsPayload,
  updateDraftAccountWeight,
  updateDraftCellWeight,
  updateDraftPlan,
  type AgyAllocationDraftRow,
  type AgyPlanCountItem,
  type AgyQuotaPoolRemaining,
  type DraftBucketQuotaState,
} from './agyAllocationModel.ts';
import './agyAllocation.css';

export { summarizeAccountPlanCounts, summarizeAccountPlans, type AgyPlanCountItem };

export interface AgyModelAllocationMatrixProps {
  readonly accounts: readonly AntigravityAccountSummary[];
  readonly strategy: AgyPoolStrategy;
  readonly busy: boolean;
  readonly onSave: (payload: UpdateAgyAllocationsInput) => Promise<boolean>;
}

type MatrixFeedback = { readonly tone: 'ok' | 'danger'; readonly text: string } | null;

const STRATEGY_KEYS: Readonly<Record<AgyPoolStrategy, 'modelWeighted' | 'leastBusy' | 'roundRobin' | 'order'>> = {
  'model-weighted': 'modelWeighted',
  'least-busy': 'leastBusy',
  'round-robin': 'roundRobin',
  order: 'order',
};

const INACTIVE_STATUS_BADGES: Readonly<
  Record<Exclude<AgyAccountStatus, 'ready'>, { readonly key: 'paused' | 'cooldown' | 'loggedOut' | 'verificationRequired'; readonly tone: BadgeTone }>
> = {
  paused: { key: 'paused', tone: 'neutral' },
  cooldown: { key: 'cooldown', tone: 'warn' },
  'logged-out': { key: 'loggedOut', tone: 'neutral' },
  'verification-required': { key: 'verificationRequired', tone: 'danger' },
};

function parseNumericInput(raw: string, fallback: number): number {
  if (raw.trim() === '') return fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : fallback;
}

interface AllocationBucketCellProps {
  readonly accountName: string;
  readonly row: AgyAllocationDraftRow;
  readonly bucket: AgyModelBucket;
  readonly bucketLabel: string;
  readonly share: number;
  readonly disabled: boolean;
  readonly onChangeWeight: (next: number) => void;
}

function AllocationCellShareBadge({
  isZero, share, quotaState,
}: {
  readonly isZero: boolean;
  readonly share: number;
  readonly quotaState: DraftBucketQuotaState;
}) {
  const { t } = useTranslation('providers');
  if (isZero) return <Badge tone="neutral" size="xs">{t('agy.allocation.disabledBadge')}</Badge>;
  if (!quotaState.eligible) {
    const isExhausted = quotaState.kind === 'exhausted';
    return (
      <span className="mbot-agy-alloc-cell__share-group">
        <span className="mbot-agy-alloc-cell__share mbot-agy-alloc-cell__share--zero">0%</span>
        <Badge tone={isExhausted ? 'danger' : 'neutral'} size="xs">
          {t(isExhausted ? 'agy.allocation.exhaustedBadge' : 'agy.allocation.unavailableBadge')}
        </Badge>
      </span>
    );
  }
  if (quotaState.kind === 'critical-low' || quotaState.kind === 'warn-low') {
    const tone: BadgeTone = quotaState.kind === 'critical-low' ? 'danger' : 'warn';
    const title = t('agy.allocation.deratedTitle', { percent: quotaState.remainingPercent, factor: quotaState.weightFactor });
    return (
      <span className="mbot-agy-alloc-cell__share-group">
        <span className="mbot-agy-alloc-cell__share">{`${share}%`}</span>
        <Badge tone={tone} size="xs" title={title}>{t('agy.allocation.deratedBadge', { factor: quotaState.weightFactor })}</Badge>
      </span>
    );
  }
  return <span className="mbot-agy-alloc-cell__share">{`${share}%`}</span>;
}

function AllocationBucketCell({
  accountName, row, bucket, bucketLabel, share, disabled, onChangeWeight,
}: AllocationBucketCellProps) {
  const { t } = useTranslation('providers');
  const value = row.modelWeights[bucket];
  const isZero = value <= 0;
  const quotaState = resolveDraftBucketQuotaState(row, bucket);
  const isDimmed = isZero || !quotaState.eligible;
  const toggleWeight = () => onChangeWeight(isZero ? resolveRestoreBucketWeight(row.plan, bucket) : 0);

  return (
    <td data-bucket={bucket}>
      <div className={`mbot-agy-alloc-cell${isDimmed ? ' mbot-agy-alloc-cell--disabled' : ''}`} data-bucket={bucket}>
        <div className="mbot-agy-alloc-cell__top">
          <input
            type="number" min={0} max={100} step={1} className="mbot-agy-alloc__num"
            value={value} disabled={disabled} aria-label={t('agy.allocation.weightAria', { accountName, bucketLabel })}
            onChange={(e) => onChangeWeight(parseNumericInput(e.target.value, 0))}
          />
          <AllocationCellShareBadge isZero={isZero} share={share} quotaState={quotaState} />
        </div>
        <div className="mbot-agy-alloc-cell__bar" aria-hidden="true">
          <div className="mbot-agy-alloc-cell__fill" style={{ width: `${value}%` }} />
        </div>
        <div>
          <button type="button" className="mbot-agy-alloc-cell__toggle" disabled={disabled} onClick={toggleWeight}>
            {isZero ? t('common.actions.enable') : t('agy.allocation.setDisabled')}
          </button>
        </div>
      </div>
    </td>
  );
}

interface AllocationAccountMetaCellProps {
  readonly accountName: string;
  readonly row: AgyAllocationDraftRow;
  readonly disabled: boolean;
  readonly onPlanChange: (plan: AgyAccountPlan) => void;
  readonly onAccountWeightChange: (weight: number) => void;
}

function quotaPoolTone(percent: number): BadgeTone {
  if (percent <= 0) return 'danger';
  if (percent <= 15) return 'warn';
  return 'neutral';
}

function AccountPoolQuotaPills({ quota }: { readonly quota?: AgyQuotaPoolRemaining }) {
  const { t } = useTranslation('providers');
  if (!quota) return null;
  const gem = Math.round(quota.gemini);
  const threeP = Math.round(quota['3p']);
  return (
    <div className="mbot-agy-alloc__pool-pills">
      <Badge tone={quotaPoolTone(gem)} size="xs">{t('agy.allocation.poolRemainingHint', { pool: 'Gemini', percent: gem })}</Badge>
      <Badge tone={quotaPoolTone(threeP)} size="xs">{t('agy.allocation.poolRemainingHint', { pool: '3P', percent: threeP })}</Badge>
    </div>
  );
}

function AllocationAccountMetaCell({
  accountName, row, disabled, onPlanChange, onAccountWeightChange,
}: AllocationAccountMetaCellProps) {
  const { t } = useTranslation('providers');
  const statusMeta = row.status !== 'ready' ? INACTIVE_STATUS_BADGES[row.status] : null;
  return (
    <td>
      <div className="mbot-agy-alloc__account-cell">
        <div className="mbot-agy-alloc__account-top">
          <span className="mbot-agy-alloc__account-name" title={accountName}>{accountName}</span>
          {statusMeta ? <Badge tone={statusMeta.tone} size="xs">{t(`common.status.${statusMeta.key}`)}</Badge> : null}
        </div>
        <AccountPoolQuotaPills quota={row.quotaRemainingByPool} />
        <div className="mbot-agy-alloc__account-controls">
          <select
            className="mbot-agy-alloc__plan-select" value={row.plan} disabled={disabled}
            aria-label={t('agy.allocation.planSelectAria', { accountName })}
            onChange={(e) => onPlanChange(e.target.value as AgyAccountPlan)}
          >
            {AGY_ACCOUNT_PLANS.map((planId) => (
              <option key={planId} value={planId}>{AGY_PLAN_META[planId].label}</option>
            ))}
          </select>
          <label className="mbot-agy-alloc__weight-wrap">
            <span>{t('agy.allocation.weightLabel')}</span>
            <input
              type="number" min={1} max={100} step={1} className="mbot-agy-alloc__num mbot-agy-alloc__num--sm"
              value={row.weight} disabled={disabled} aria-label={t('agy.allocation.globalWeightAria', { accountName })}
              onChange={(e) => onAccountWeightChange(parseNumericInput(e.target.value, 1))}
            />
          </label>
        </div>
      </div>
    </td>
  );
}

interface AllocationAccountRowProps {
  readonly row: AgyAllocationDraftRow;
  readonly sharesByBucket: Readonly<Record<AgyModelBucket, Readonly<Record<string, number>>>>;
  readonly disabled: boolean;
  readonly onPlanChange: (plan: AgyAccountPlan) => void;
  readonly onAccountWeightChange: (weight: number) => void;
  readonly onBucketWeightChange: (bucket: AgyModelBucket, weight: number) => void;
}

function AllocationAccountRow({
  row, sharesByBucket, disabled, onPlanChange, onAccountWeightChange, onBucketWeightChange,
}: AllocationAccountRowProps) {
  const accountName = row.email || row.label || row.id;
  const rowClass = row.status === 'paused' ? 'mbot-agy-alloc__row--paused' : row.status !== 'ready' ? 'mbot-agy-alloc__row--inactive' : undefined;
  return (
    <tr className={rowClass}>
      <AllocationAccountMetaCell
        accountName={accountName} row={row} disabled={disabled}
        onPlanChange={onPlanChange} onAccountWeightChange={onAccountWeightChange}
      />
      {AGY_MODEL_BUCKET_COLUMNS.map((col) => (
        <AllocationBucketCell
          key={col.id} accountName={accountName} row={row} bucket={col.id} bucketLabel={col.label}
          share={sharesByBucket[col.id][row.id] ?? 0} disabled={disabled}
          onChangeWeight={(next) => onBucketWeightChange(col.id, next)}
        />
      ))}
    </tr>
  );
}

function AllocationCollapsedSummary({
  accounts,
  strategy,
  dirty,
  expanded,
  onToggle,
}: {
  readonly accounts: readonly AntigravityAccountSummary[];
  readonly strategy: AgyPoolStrategy;
  readonly dirty: boolean;
  readonly expanded: boolean;
  readonly onToggle: () => void;
}) {
  const { t } = useTranslation('providers');
  const planCounts = summarizeAccountPlanCounts(accounts);
  return (
    <button
      type="button"
      className="mbot-agy-alloc__toggle-bar"
      data-testid="agy-alloc-toggle"
      aria-expanded={expanded}
      onClick={onToggle}
    >
      <span className="mbot-agy-alloc__toggle-left">
        <span className="mbot-agy-alloc__toggle-title-row">
          <SlidersHorizontal size={13} className="mbot-agy-alloc__toggle-icon" />
          <span className="mbot-agy-alloc__title">{t('agy.allocation.titleBase')}</span>
          <Badge tone={strategy === 'model-weighted' ? 'accent' : 'neutral'} size="xs">
            {t(`agy.strategies.${STRATEGY_KEYS[strategy]}`)}
          </Badge>
          {dirty ? <Badge tone="warn" size="xs">{t('agy.allocation.unsavedBadge')}</Badge> : null}
        </span>
        {planCounts.length > 0 ? (
          <span className="mbot-agy-alloc__plan-pills">
            {planCounts.map((item) => (
              <span key={item.planId} className="mbot-agy-alloc__plan-pill">{`${item.label} × ${item.count}`}</span>
            ))}
          </span>
        ) : null}
      </span>
      <span className="mbot-agy-alloc__toggle-label">{expanded ? t('agy.allocation.collapseConfig') : t('agy.allocation.expandConfig')}</span>
    </button>
  );
}

function AllocationMatrixHeader({
  dirty,
  busy,
  saving,
  onApplyPresets,
  onSave,
}: {
  readonly dirty: boolean;
  readonly busy: boolean;
  readonly saving: boolean;
  readonly onApplyPresets: () => void;
  readonly onSave: () => void;
}) {
  const { t } = useTranslation('providers');
  return (
    <div className="mbot-agy-alloc__head">
      <div className="mbot-agy-alloc__title-block">
        <p className="mbot-agy-alloc__sub">{t('agy.allocation.desc')}</p>
      </div>
      <div className="mbot-agy-alloc__actions">
        <Button type="button" variant="secondary" size="xs" disabled={busy || saving} onClick={onApplyPresets}>
          <Sparkles size={12} />
          <span>{t('agy.allocation.applyPresets')}</span>
        </Button>
        <Button type="button" variant={dirty ? 'cta' : 'secondary'} size="xs" loading={saving} disabled={!dirty || busy || saving} onClick={onSave}>
          {!saving ? <Check size={12} /> : null}
          <span>{t('agy.allocation.saveAllocations')}</span>
        </Button>
      </div>
    </div>
  );
}

function AllocationFooterRow({
  drafts,
  sharesByBucket,
}: {
  readonly drafts: readonly AgyAllocationDraftRow[];
  readonly sharesByBucket: Readonly<Record<AgyModelBucket, Readonly<Record<string, number>>>>;
}) {
  const { t } = useTranslation('providers');
  return (
    <tfoot>
      <tr>
        <td>{t('agy.allocation.columnTotal')}</td>
        {AGY_MODEL_BUCKET_COLUMNS.map((col) => {
          const total = drafts.reduce((sum, row) => sum + (sharesByBucket[col.id][row.id] ?? 0), 0);
          return (
            <td key={col.id} data-bucket={col.id} className={total === 0 ? 'mbot-agy-alloc__total--warn' : undefined}>
              {total === 0 ? t('agy.allocation.allDisabledTotal') : `${total}%`}
            </td>
          );
        })}
      </tr>
    </tfoot>
  );
}

function AllocationMatrixTable({
  drafts,
  sharesByBucket,
  disabled,
  onPlanChange,
  onAccountWeightChange,
  onBucketWeightChange,
}: {
  readonly drafts: readonly AgyAllocationDraftRow[];
  readonly sharesByBucket: Readonly<Record<AgyModelBucket, Readonly<Record<string, number>>>>;
  readonly disabled: boolean;
  readonly onPlanChange: (accountId: string, plan: AgyAccountPlan) => void;
  readonly onAccountWeightChange: (accountId: string, weight: number) => void;
  readonly onBucketWeightChange: (accountId: string, bucket: AgyModelBucket, weight: number) => void;
}) {
  const { t } = useTranslation('providers');
  return (
    <div className="mbot-agy-alloc-table-wrap">
      <table className="mbot-agy-alloc-table">
        <thead>
          <tr>
            <th>{t('agy.allocation.accountAndPlanCol')}</th>
            {AGY_MODEL_BUCKET_COLUMNS.map((col) => (
              <th key={col.id} data-bucket={col.id}>
                <div>{col.label}</div>
                <div className="mbot-agy-alloc__col-hint">{col.hint}</div>
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {drafts.map((row) => (
            <AllocationAccountRow
              key={row.id}
              row={row}
              sharesByBucket={sharesByBucket}
              disabled={disabled}
              onPlanChange={(plan) => onPlanChange(row.id, plan)}
              onAccountWeightChange={(w) => onAccountWeightChange(row.id, w)}
              onBucketWeightChange={(b, w) => onBucketWeightChange(row.id, b, w)}
            />
          ))}
        </tbody>
        <AllocationFooterRow drafts={drafts} sharesByBucket={sharesByBucket} />
      </table>
    </div>
  );
}

interface AllocationExpandedBodyProps {
  readonly dirty: boolean;
  readonly busy: boolean;
  readonly saving: boolean;
  readonly feedback: MatrixFeedback;
  readonly drafts: readonly AgyAllocationDraftRow[];
  readonly sharesByBucket: Readonly<Record<AgyModelBucket, Readonly<Record<string, number>>>>;
  readonly onApplyPresets: () => void;
  readonly onSave: () => void;
  readonly onPlanChange: (accountId: string, plan: AgyAccountPlan) => void;
  readonly onAccountWeightChange: (accountId: string, weight: number) => void;
  readonly onBucketWeightChange: (accountId: string, bucket: AgyModelBucket, weight: number) => void;
}

function AllocationExpandedBody({
  dirty, busy, saving, feedback, drafts, sharesByBucket, onApplyPresets, onSave,
  onPlanChange, onAccountWeightChange, onBucketWeightChange,
}: AllocationExpandedBodyProps) {
  return (
    <div className="mbot-agy-alloc__body">
      <AllocationMatrixHeader dirty={dirty} busy={busy} saving={saving} onApplyPresets={onApplyPresets} onSave={onSave} />
      {feedback ? <div className={`mbot-eng-feedback mbot-eng-feedback--${feedback.tone}`}>{feedback.text}</div> : null}
      <AllocationMatrixTable
        drafts={drafts} sharesByBucket={sharesByBucket} disabled={busy || saving}
        onPlanChange={onPlanChange} onAccountWeightChange={onAccountWeightChange} onBucketWeightChange={onBucketWeightChange}
      />
    </div>
  );
}

export function AgyModelAllocationMatrix({ accounts, strategy, busy, onSave }: AgyModelAllocationMatrixProps) {
  const { t } = useTranslation('providers');
  const [expanded, setExpanded] = useState(false);
  const [drafts, setDrafts] = useState<AgyAllocationDraftRow[]>(() => buildAllocationDrafts(accounts));
  const [saving, setSaving] = useState(false);
  const [feedback, setFeedback] = useState<MatrixFeedback>(null);

  useEffect(() => { setDrafts(buildAllocationDrafts(accounts)); }, [accounts]);

  const dirty = useMemo(() => isAllocationDraftDirty(accounts, drafts), [accounts, drafts]);
  const sharesByBucket = useMemo(() => computeAllBucketShares(drafts), [drafts]);

  const handleSave = async (): Promise<void> => {
    setSaving(true);
    setFeedback(null);
    try {
      const ok = await onSave(toUpdateAllocationsPayload(drafts, strategy));
      if (ok) setFeedback({ tone: 'ok', text: t('agy.allocation.savedFeedback') });
    } catch (err) {
      setFeedback({ tone: 'danger', text: err instanceof Error ? err.message : t('agy.allocation.saveFailed') });
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="mbot-agy-alloc" aria-label={t('agy.allocation.matrixAria')}>
      <AllocationCollapsedSummary
        accounts={accounts} strategy={strategy} dirty={dirty} expanded={expanded}
        onToggle={() => setExpanded((v) => !v)}
      />
      {expanded ? (
        <AllocationExpandedBody
          dirty={dirty} busy={busy} saving={saving} feedback={feedback} drafts={drafts} sharesByBucket={sharesByBucket}
          onApplyPresets={() => { setFeedback(null); setDrafts((prev) => applyRecommendedPresetsToAll(prev)); }}
          onSave={() => void handleSave()}
          onPlanChange={(id, plan) => { setFeedback(null); setDrafts((prev) => updateDraftPlan(prev, id, plan)); }}
          onAccountWeightChange={(id, w) => { setFeedback(null); setDrafts((prev) => updateDraftAccountWeight(prev, id, w)); }}
          onBucketWeightChange={(id, b, w) => { setFeedback(null); setDrafts((prev) => updateDraftCellWeight(prev, id, b, w)); }}
        />
      ) : null}
    </div>
  );
}
