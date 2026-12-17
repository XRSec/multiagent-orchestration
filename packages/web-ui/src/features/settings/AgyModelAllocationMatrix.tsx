/**
 * Purpose: Account × model allocation matrix editor for Antigravity model-weighted sticky session routing.
 * Context: Mounted inside AgyAccountsSection.tsx; delegates pure normalization and diff math to agyAllocationModel.ts.
 * Exports/Usage: Export AgyModelAllocationMatrix and AgyModelAllocationMatrixProps.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ./agyAllocationModel.ts, ./agyAllocation.css.
 */
import { useEffect, useMemo, useState } from 'react';
import { Check, SlidersHorizontal, Sparkles } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { i18n } from '../../i18n/index.ts';
import { Badge, Button } from '../../components/ui/index.ts';
import {
  AGY_ACCOUNT_PLANS,
  type AgyAccountPlan,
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
  computeBucketColumnShares,
  getRecommendedModelWeightsForPlan,
  isAllocationDraftDirty,
  resolveAccountPlan,
  toUpdateAllocationsPayload,
  updateDraftAccountWeight,
  updateDraftCellWeight,
  updateDraftPlan,
  type AgyAllocationDraftRow,
} from './agyAllocationModel.ts';
import './agyAllocation.css';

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

export function summarizeAccountPlans(accounts: readonly AntigravityAccountSummary[]): string {
  const counts = new Map<AgyAccountPlan, number>();
  for (const acc of accounts) {
    const plan = resolveAccountPlan(acc);
    counts.set(plan, (counts.get(plan) ?? 0) + 1);
  }
  const parts: string[] = [];
  for (const planId of AGY_ACCOUNT_PLANS) {
    const n = counts.get(planId) ?? 0;
    if (n > 0) parts.push(`${AGY_PLAN_META[planId].label} × ${n}`);
  }
  return parts.length > 0
    ? i18n.t('providers:agy.allocation.titleWithSummary', { summary: parts.join(' · ') })
    : i18n.t('providers:agy.allocation.titleBase');
}

function parseNumericInput(raw: string, fallback: number): number {
  if (raw.trim() === '') return fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function resolveRestoreWeight(plan: AgyAccountPlan, bucket: AgyModelBucket): number {
  const rec = getRecommendedModelWeightsForPlan(plan)[bucket];
  return rec > 0 ? rec : 50;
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

function AllocationBucketCell({
  accountName, row, bucket, bucketLabel, share, disabled, onChangeWeight,
}: AllocationBucketCellProps) {
  const { t } = useTranslation('providers');
  const value = row.modelWeights[bucket];
  const isZero = value <= 0;
  const toggleWeight = () => onChangeWeight(isZero ? resolveRestoreWeight(row.plan, bucket) : 0);

  return (
    <td>
      <div className={`mbot-agy-alloc-cell${isZero ? ' mbot-agy-alloc-cell--disabled' : ''}`}>
        <div className="mbot-agy-alloc-cell__top">
          <input
            type="number" min={0} max={100} step={1} className="mbot-agy-alloc__num"
            value={value} disabled={disabled} aria-label={t('agy.allocation.weightAria', { accountName, bucketLabel })}
            onChange={(e) => onChangeWeight(parseNumericInput(e.target.value, 0))}
          />
          {isZero ? <Badge tone="neutral" size="xs">{t('agy.allocation.disabledBadge')}</Badge> : <span className="mbot-agy-alloc-cell__share">{`${share}%`}</span>}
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

function AllocationAccountMetaCell({
  accountName, row, disabled, onPlanChange, onAccountWeightChange,
}: AllocationAccountMetaCellProps) {
  const { t } = useTranslation('providers');
  return (
    <td>
      <div className="mbot-agy-alloc__account-cell">
        <div className="mbot-agy-alloc__account-top">
          <span className="mbot-agy-alloc__account-name" title={accountName}>{accountName}</span>
          {row.status === 'paused' ? <Badge tone="neutral" size="xs">{t('common.status.paused')}</Badge> : null}
        </div>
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
  return (
    <tr className={row.status === 'paused' ? 'mbot-agy-alloc__row--paused' : undefined}>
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
  const summaryText = summarizeAccountPlans(accounts);
  return (
    <button
      type="button"
      className="mbot-agy-alloc__toggle-bar"
      data-testid="agy-alloc-toggle"
      aria-expanded={expanded}
      onClick={onToggle}
    >
      <span className="mbot-agy-alloc__toggle-left">
        <SlidersHorizontal size={13} />
        <span className="mbot-agy-alloc__title">{summaryText}</span>
        <Badge tone={strategy === 'model-weighted' ? 'accent' : 'neutral'} size="xs">
          {t(`agy.strategies.${STRATEGY_KEYS[strategy]}`)}
        </Badge>
        {dirty ? <Badge tone="warn" size="xs">{t('agy.allocation.unsavedBadge')}</Badge> : null}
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
            <td key={col.id} className={total === 0 ? 'mbot-agy-alloc__total--warn' : undefined}>
              {total === 0 ? t('agy.allocation.allDisabledTotal') : `${total}%`}
            </td>
          );
        })}
      </tr>
    </tfoot>
  );
}

function computeAllBucketShares(
  drafts: readonly AgyAllocationDraftRow[],
): Record<AgyModelBucket, Readonly<Record<string, number>>> {
  return {
    neon: computeBucketColumnShares(drafts, 'neon'),
    carbon: computeBucketColumnShares(drafts, 'carbon'),
    claude: computeBucketColumnShares(drafts, 'claude'),
    hydrogen: computeBucketColumnShares(drafts, 'hydrogen'),
  };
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
              <th key={col.id}>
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
