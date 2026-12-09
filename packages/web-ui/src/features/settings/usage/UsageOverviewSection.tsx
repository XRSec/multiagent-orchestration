/**
 * Purpose: Top Cindy-style 4-cell KPI strip and T3 Code 2-column overview grid (hero totals + engine rows + chart).
 * Context: Primary summary visual block inside UsageSettingsSection.
 * Exports/Usage: Export UsageOverviewSection from './UsageOverviewSection.tsx'.
 * Prerequisites: React 19, ./UsageTimeSeriesChart.tsx, ./usageFormatters.ts, ../../../types/index.ts.
 */
import { memo } from 'react';
import type { UsageMetricMode, UsageProviderSummary, UsageSummarySnapshot } from '../../../types/index.ts';
import { UsageTimeSeriesChart } from './UsageTimeSeriesChart.tsx';
import { formatCompactTokens, formatPercent, formatUsd } from './usageFormatters.ts';

function KpiCell({
  label,
  value,
  sublabel,
  testId,
}: {
  readonly label: string;
  readonly value: string;
  readonly sublabel: string;
  readonly testId: string;
}) {
  return (
    <div className="mbot-usage-kpi-cell" data-testid={testId}>
      <span className="mbot-usage-kpi-cell__label">{label}</span>
      <span className="mbot-usage-kpi-cell__value mbot-usage-tabular">{value}</span>
      <span className="mbot-usage-kpi-cell__sub mbot-usage-tabular">{sublabel}</span>
    </div>
  );
}

function ProviderBreakdownRow({
  item,
  metric,
}: {
  readonly item: UsageProviderSummary;
  readonly metric: UsageMetricMode;
}) {
  const dotClass = item.provider === 'agy' ? 'mbot-usage-dot--agy' : 'mbot-usage-dot--claude';
  const share = metric === 'cost' ? item.costShare : item.tokenShare;
  return (
    <div className="mbot-usage-provider-row" data-testid={`usage-provider-row-${item.provider}`}>
      <div className="mbot-usage-provider-row__head">
        <span className="mbot-usage-provider-row__name">
          <span className={`mbot-usage-dot ${dotClass}`} aria-hidden="true" />
          <span>{item.label}</span>
          <span className="mbot-usage-provider-row__meta">{item.sessions} 会话</span>
        </span>
        <span className="mbot-usage-provider-row__share mbot-usage-tabular">{formatPercent(share)}</span>
      </div>
      <div className="mbot-usage-provider-row__values mbot-usage-tabular">
        <span>{formatCompactTokens(item.totalTokens)} tokens</span>
        <span>{formatUsd(item.costUsd)}</span>
      </div>
    </div>
  );
}

function UsageKpiStrip({ summary, metric }: { readonly summary: UsageSummarySnapshot; readonly metric: UsageMetricMode }) {
  const { totals, streak } = summary;
  const heroPrimary = metric === 'cost' ? formatUsd(totals.costUsd) : formatCompactTokens(totals.totalTokens);
  const heroSecondary = metric === 'cost' ? `${formatCompactTokens(totals.totalTokens)} tokens` : `等效 API 费用 ${formatUsd(totals.costUsd)}`;
  const todayValue = metric === 'cost' ? formatUsd(totals.todayCostUsd) : formatCompactTokens(totals.todayTokens);
  const todaySub = metric === 'cost' ? `${formatCompactTokens(totals.todayTokens)} tokens` : `等效 ${formatUsd(totals.todayCostUsd)}`;

  return (
    <section className="mbot-usage-kpi-strip" aria-label="核心用量指标" data-testid="usage-kpi-strip">
      <KpiCell testId="usage-kpi-total" label={metric === 'cost' ? '总预估费用' : '总用量'} value={heroPrimary} sublabel={heroSecondary} />
      <KpiCell testId="usage-kpi-today" label="今日用量" value={todayValue} sublabel={todaySub} />
      <KpiCell testId="usage-kpi-cache" label="缓存命中率" value={formatPercent(totals.cacheHitRate)} sublabel={`缓存节省 ${formatUsd(totals.cacheSavingsUsd)}`} />
      <KpiCell testId="usage-kpi-streak" label="活跃连续天数" value={`当前 ${streak.currentDays} 天`} sublabel={`历史最长 ${streak.longestDays} 天`} />
    </section>
  );
}

function UsageHeroLeftPane({ summary, metric }: { readonly summary: UsageSummarySnapshot; readonly metric: UsageMetricMode }) {
  const { totals, providers } = summary;
  const heroPrimary = metric === 'cost' ? formatUsd(totals.costUsd) : formatCompactTokens(totals.totalTokens);
  const heroSecondary = metric === 'cost' ? `${formatCompactTokens(totals.totalTokens)} tokens` : `等效 API 费用 ${formatUsd(totals.costUsd)}`;
  return (
    <div className="mbot-usage-overview__left">
      <div className="mbot-usage-hero">
        <span className="mbot-usage-hero__eyebrow">{metric === 'cost' ? '窗口内 API 等效总费用' : '窗口内总消耗 Tokens'}</span>
        <strong className="mbot-usage-hero__figure mbot-usage-tabular">{heroPrimary}</strong>
        <span className="mbot-usage-hero__meta mbot-usage-tabular">{totals.sessions} 个会话 · {totals.records} 次调用 · {heroSecondary}</span>
        {totals.unpricedTokens > 0 ? (
          <span className="mbot-usage-hero__note mbot-usage-tabular">含 {formatCompactTokens(totals.unpricedTokens)} 未定价模型 tokens</span>
        ) : null}
      </div>
      <div className="mbot-usage-provider-list">
        {providers.map((item) => <ProviderBreakdownRow key={item.provider} item={item} metric={metric} />)}
      </div>
    </div>
  );
}

export const UsageOverviewSection = memo(function UsageOverviewSection({
  summary,
  metric,
}: {
  readonly summary: UsageSummarySnapshot;
  readonly metric: UsageMetricMode;
}) {
  return (
    <>
      <UsageKpiStrip summary={summary} metric={metric} />
      <section className="mbot-usage-card mbot-usage-overview" data-testid="usage-overview-grid">
        <UsageHeroLeftPane summary={summary} metric={metric} />
        <div className="mbot-usage-overview__right">
          <UsageTimeSeriesChart series={summary.series} metric={metric} resolution={summary.resolution} />
        </div>
      </section>
    </>
  );
});
