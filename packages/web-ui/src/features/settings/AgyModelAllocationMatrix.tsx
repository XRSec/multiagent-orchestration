/**
 * Purpose: Account × model allocation matrix editor for Antigravity model-weighted sticky session routing.
 * Context: Mounted inside AgyAccountsSection.tsx; delegates pure normalization and diff math to agyAllocationModel.ts.
 * Exports/Usage: Export AgyModelAllocationMatrix and AgyModelAllocationMatrixProps.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ./agyAllocationModel.ts, ./agyAllocation.css.
 */
import { useEffect, useMemo, useState } from 'react';
import { Check, SlidersHorizontal, Sparkles } from 'lucide-react';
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

const STRATEGY_LABELS: Readonly<Record<AgyPoolStrategy, string>> = {
  'model-weighted': '按模型比例',
  'least-busy': '最少占用',
  'round-robin': '轮询',
  order: '按顺序',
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
  return parts.length > 0 ? `账号 × 模型分配比例 · ${parts.join(' · ')}` : '账号 × 模型分配比例';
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
  const value = row.modelWeights[bucket];
  const isZero = value <= 0;
  const toggleWeight = () => onChangeWeight(isZero ? resolveRestoreWeight(row.plan, bucket) : 0);

  return (
    <td>
      <div className={`mbot-agy-alloc-cell${isZero ? ' mbot-agy-alloc-cell--disabled' : ''}`}>
        <div className="mbot-agy-alloc-cell__top">
          <input
            type="number" min={0} max={100} step={1} className="mbot-agy-alloc__num"
            value={value} disabled={disabled} aria-label={`${accountName} ${bucketLabel} 权重`}
            onChange={(e) => onChangeWeight(parseNumericInput(e.target.value, 0))}
          />
          {isZero ? <Badge tone="neutral" size="xs">禁用</Badge> : <span className="mbot-agy-alloc-cell__share">{`${share}%`}</span>}
        </div>
        <div className="mbot-agy-alloc-cell__bar" aria-hidden="true">
          <div className="mbot-agy-alloc-cell__fill" style={{ width: `${value}%` }} />
        </div>
        <div>
          <button type="button" className="mbot-agy-alloc-cell__toggle" disabled={disabled} onClick={toggleWeight}>
            {isZero ? '启用' : '设为禁用'}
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
  return (
    <td>
      <div className="mbot-agy-alloc__account-cell">
        <div className="mbot-agy-alloc__account-top">
          <span className="mbot-agy-alloc__account-name" title={accountName}>{accountName}</span>
          {row.status === 'paused' ? <Badge tone="neutral" size="xs">已暂停</Badge> : null}
        </div>
        <div className="mbot-agy-alloc__account-controls">
          <select
            className="mbot-agy-alloc__plan-select" value={row.plan} disabled={disabled}
            aria-label={`${accountName} 套餐档位`}
            onChange={(e) => onPlanChange(e.target.value as AgyAccountPlan)}
          >
            {AGY_ACCOUNT_PLANS.map((planId) => (
              <option key={planId} value={planId}>{AGY_PLAN_META[planId].label}</option>
            ))}
          </select>
          <label className="mbot-agy-alloc__weight-wrap">
            <span>权重</span>
            <input
              type="number" min={1} max={100} step={1} className="mbot-agy-alloc__num mbot-agy-alloc__num--sm"
              value={row.weight} disabled={disabled} aria-label={`${accountName} 全局权重`}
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
  const summaryText = useMemo(() => summarizeAccountPlans(accounts), [accounts]);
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
          {STRATEGY_LABELS[strategy]}
        </Badge>
        {dirty ? <Badge tone="warn" size="xs">未保存</Badge> : null}
      </span>
      <span className="mbot-agy-alloc__toggle-label">{expanded ? '收起配置 ▾' : '展开配置 ▸'}</span>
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
  return (
    <div className="mbot-agy-alloc__head">
      <div className="mbot-agy-alloc__title-block">
        <p className="mbot-agy-alloc__sub">
          为每个账号指定套餐档位与各模型（Neon / Carbon / Claude / Hydrogen）的分配倾向；新建对话绑定后将固定单号，最大化缓存命中率。
        </p>
      </div>
      <div className="mbot-agy-alloc__actions">
        <Button type="button" variant="secondary" size="xs" disabled={busy || saving} onClick={onApplyPresets}>
          <Sparkles size={12} />
          <span>按套餐自动填充推荐比例</span>
        </Button>
        <Button type="button" variant={dirty ? 'cta' : 'secondary'} size="xs" loading={saving} disabled={!dirty || busy || saving} onClick={onSave}>
          {!saving ? <Check size={12} /> : null}
          <span>保存分配比例</span>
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
  return (
    <tfoot>
      <tr>
        <td>列占比合计</td>
        {AGY_MODEL_BUCKET_COLUMNS.map((col) => {
          const total = drafts.reduce((sum, row) => sum + (sharesByBucket[col.id][row.id] ?? 0), 0);
          return (
            <td key={col.id} className={total === 0 ? 'mbot-agy-alloc__total--warn' : undefined}>
              {total === 0 ? '0% · 全禁用' : `${total}%`}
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
  return (
    <div className="mbot-agy-alloc-table-wrap">
      <table className="mbot-agy-alloc-table">
        <thead>
          <tr>
            <th>账号 &amp; 套餐</th>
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
      if (ok) setFeedback({ tone: 'ok', text: '已保存账号与模型分配比例。' });
    } catch (err) {
      setFeedback({ tone: 'danger', text: err instanceof Error ? err.message : '保存分配比例失败。' });
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="mbot-agy-alloc" aria-label="账号与模型分配比例矩阵">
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
