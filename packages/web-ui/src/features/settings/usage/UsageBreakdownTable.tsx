/**
 * Purpose: T3 Code style switchable breakdown table (By Model / By Account & Source / By Date).
 * Context: Displays proportional share bars and tabular Token/cost figures inside UsageSettingsSection.
 * Exports/Usage: Export UsageBreakdownTable from './UsageBreakdownTable.tsx'.
 * Prerequisites: React 19, ./usageFormatters.ts, ../../../types/index.ts.
 */
import { memo, useMemo, useState } from 'react';
import type {
  UsageBreakdownTab,
  UsageMetricMode,
  UsageProviderId,
  UsageSummarySnapshot,
} from '../../../types/index.ts';
import { formatCompactTokens, formatPercent, formatUsd } from './usageFormatters.ts';
import { UsagePartnerTable } from './UsagePartnerTable.tsx';

interface NormalizedBreakdownRow {
  readonly key: string;
  readonly primary: string;
  readonly badge?: string;
  readonly provider?: UsageProviderId;
  readonly sessions: number;
  readonly inputTokens: number;
  readonly cacheReadTokens: number;
  readonly outputTokens: number;
  readonly cacheHitRate: number;
  readonly totalTokens: number;
  readonly costUsd: number;
  readonly share: number;
}

const TABS: readonly { readonly id: UsageBreakdownTab; readonly label: string }[] = [
  { id: 'partners', label: '按伙伴' },
  { id: 'models', label: '按模型' },
  { id: 'accounts', label: '按账号 / 来源' },
  { id: 'days', label: '按日期' },
];

function buildRows(
  summary: UsageSummarySnapshot,
  tab: UsageBreakdownTab,
  metric: UsageMetricMode,
): NormalizedBreakdownRow[] {
  if (tab === 'models') {
    return summary.models.map((row) => ({
      key: `${row.provider}:${row.model}`,
      primary: row.model,
      badge: row.provider === 'agy' ? 'AGY' : 'Claude',
      provider: row.provider,
      sessions: row.sessions,
      inputTokens: row.inputTokens,
      cacheReadTokens: row.cacheReadTokens,
      outputTokens: row.outputTokens,
      cacheHitRate: row.cacheHitRate,
      totalTokens: row.totalTokens,
      costUsd: row.costUsd,
      share: metric === 'cost' ? row.costShare : row.tokenShare,
    }));
  }
  if (tab === 'accounts') {
    return summary.accounts.map((row) => ({
      key: `${row.provider}:${row.scope}:${row.accountId}`,
      primary: row.label,
      badge: row.scope === 'mbot' ? 'MBot' : '全局',
      provider: row.provider,
      sessions: row.sessions,
      inputTokens: row.inputTokens,
      cacheReadTokens: row.cacheReadTokens,
      outputTokens: row.outputTokens,
      cacheHitRate: row.cacheHitRate,
      totalTokens: row.totalTokens,
      costUsd: row.costUsd,
      share: metric === 'cost' ? row.costShare : row.tokenShare,
    }));
  }
  return summary.days.map((row) => ({
    key: row.day,
    primary: row.day,
    sessions: row.sessions,
    inputTokens: row.inputTokens,
    cacheReadTokens: row.cacheReadTokens,
    outputTokens: row.outputTokens,
    cacheHitRate: row.cacheHitRate,
    totalTokens: row.totalTokens,
    costUsd: row.costUsd,
    share: metric === 'cost' ? row.costShare : row.tokenShare,
  }));
}

function BreakdownTableRow({ row }: { readonly row: NormalizedBreakdownRow }) {
  const barPct = `${Math.max(row.share > 0 ? 2 : 0, Math.min(100, row.share * 100)).toFixed(1)}%`;
  return (
    <tr>
      <td className="mbot-usage-table__primary-cell">
        <div className="mbot-usage-table__name-row">
          {row.provider ? (
            <span className={`mbot-usage-dot ${row.provider === 'agy' ? 'mbot-usage-dot--agy' : 'mbot-usage-dot--claude'}`} aria-hidden="true" />
          ) : null}
          <span className="mbot-usage-table__name">{row.primary}</span>
          {row.badge ? <span className="mbot-usage-badge">{row.badge}</span> : null}
        </div>
        <div className="mbot-usage-mini-bar" aria-hidden="true">
          <span className="mbot-usage-mini-bar__fill" style={{ width: barPct }} />
        </div>
      </td>
      <td className="mbot-usage-num mbot-usage-tabular">{row.sessions}</td>
      <td className="mbot-usage-num mbot-usage-tabular">{formatCompactTokens(row.inputTokens)}</td>
      <td className="mbot-usage-num mbot-usage-tabular">{formatCompactTokens(row.cacheReadTokens)}</td>
      <td className="mbot-usage-num mbot-usage-tabular">{formatCompactTokens(row.outputTokens)}</td>
      <td className="mbot-usage-num mbot-usage-tabular">{formatPercent(row.cacheHitRate)}</td>
      <td className="mbot-usage-num mbot-usage-tabular mbot-usage-table__strong">{formatCompactTokens(row.totalTokens)}</td>
      <td className="mbot-usage-num mbot-usage-tabular mbot-usage-table__strong">{formatUsd(row.costUsd)}</td>
    </tr>
  );
}

function BreakdownTableContent({ primaryColLabel, rows }: { readonly primaryColLabel: string; readonly rows: readonly NormalizedBreakdownRow[] }) {
  if (rows.length === 0) return <div className="mbot-usage-table-empty">当前筛选条件下暂无使用记录</div>;
  return (
    <div className="mbot-usage-table-wrap">
      <table className="mbot-usage-table">
        <thead>
          <tr>
            <th>{primaryColLabel}</th>
            <th className="mbot-usage-num">会话数</th>
            <th className="mbot-usage-num">输入</th>
            <th className="mbot-usage-num">缓存读取</th>
            <th className="mbot-usage-num">输出</th>
            <th className="mbot-usage-num">缓存命中率</th>
            <th className="mbot-usage-num">总计</th>
            <th className="mbot-usage-num">预估费用</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => <BreakdownTableRow key={row.key} row={row} />)}
        </tbody>
      </table>
    </div>
  );
}

function BreakdownTabsHeader({
  tab,
  itemCount,
  onSelectTab,
}: {
  readonly tab: UsageBreakdownTab;
  readonly itemCount: number;
  readonly onSelectTab: (next: UsageBreakdownTab) => void;
}) {
  return (
    <div className="mbot-usage-section-head">
      <div className="mbot-usage-segmented" role="tablist" aria-label="用量拆解维度">
        {TABS.map((item) => (
          <button
            key={item.id}
            type="button"
            role="tab"
            aria-selected={tab === item.id}
            className={`mbot-usage-segmented__btn${tab === item.id ? ' mbot-usage-segmented__btn--active' : ''}`}
            onClick={() => onSelectTab(item.id)}
          >
            {item.label}
          </button>
        ))}
      </div>
      <span className="mbot-usage-section-meta mbot-usage-tabular">共 {itemCount} 项</span>
    </div>
  );
}

export const UsageBreakdownTable = memo(function UsageBreakdownTable({
  summary,
  metric,
  defaultTab,
  defaultExpandedPartnerIds,
}: {
  readonly summary: UsageSummarySnapshot;
  readonly metric: UsageMetricMode;
  readonly defaultTab?: UsageBreakdownTab;
  readonly defaultExpandedPartnerIds?: readonly string[];
}) {
  const initialTab: UsageBreakdownTab =
    defaultTab ?? (summary.partners.length > 0 || summary.models.length === 0 ? 'partners' : 'models');
  const [tab, setTab] = useState<UsageBreakdownTab>(initialTab);
  const rows = useMemo(() => (tab === 'partners' ? [] : buildRows(summary, tab, metric)), [summary, tab, metric]);
  const itemCount = tab === 'partners' ? summary.partners.length : rows.length;
  const primaryColLabel = tab === 'models' ? '模型' : tab === 'accounts' ? '账号 / 来源' : '日期';

  return (
    <section className="mbot-usage-card mbot-usage-breakdown" data-testid="usage-breakdown-card">
      <BreakdownTabsHeader tab={tab} itemCount={itemCount} onSelectTab={setTab} />
      {tab === 'partners' ? (
        <UsagePartnerTable
          partners={summary.partners}
          subagentTotals={summary.subagentTotals}
          metric={metric}
          defaultExpandedPartnerIds={defaultExpandedPartnerIds}
        />
      ) : (
        <BreakdownTableContent primaryColLabel={primaryColLabel} rows={rows} />
      )}
    </section>
  );
});
