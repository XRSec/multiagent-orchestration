/**
 * Purpose: Top Cindy-style 4-cell KPI strip and T3 Code 2-column overview grid (hero totals + engine rows + chart).
 * Context: Primary summary visual block inside UsageSettingsSection.
 * Exports/Usage: Export UsageOverviewSection from './UsageOverviewSection.tsx'.
 * Prerequisites: React 19, ./UsageTimeSeriesChart.tsx, ./usageFormatters.ts, ../../../types/index.ts.
 */
import { memo } from 'react';
import { useTranslation } from 'react-i18next';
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
  const { t } = useTranslation('settings');
  const dotClass = item.provider === 'agy' ? 'mbot-usage-dot--agy' : 'mbot-usage-dot--claude';
  const share = metric === 'cost' ? item.costShare : item.tokenShare;
  return (
    <div className="mbot-usage-provider-row" data-testid={`usage-provider-row-${item.provider}`}>
      <div className="mbot-usage-provider-row__head">
        <span className="mbot-usage-provider-row__name">
          <span className={`mbot-usage-dot ${dotClass}`} aria-hidden="true" />
          <span>{item.label}</span>
          <span className="mbot-usage-provider-row__meta">{t('usage.overview.providerSessions', { count: item.sessions })}</span>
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
  const { t } = useTranslation('settings');
  const { totals, streak } = summary;
  const heroPrimary = metric === 'cost' ? formatUsd(totals.costUsd) : formatCompactTokens(totals.totalTokens);
  const heroSecondary = metric === 'cost'
    ? `${formatCompactTokens(totals.totalTokens)} tokens`
    : t('usage.overview.equivApiCost', { usd: formatUsd(totals.costUsd) });
  const todayValue = metric === 'cost' ? formatUsd(totals.todayCostUsd) : formatCompactTokens(totals.todayTokens);
  const todaySub = metric === 'cost'
    ? `${formatCompactTokens(totals.todayTokens)} tokens`
    : t('usage.overview.equivShort', { usd: formatUsd(totals.todayCostUsd) });

  return (
    <section className="mbot-usage-kpi-strip" aria-label={t('usage.overview.kpiAria')} data-testid="usage-kpi-strip">
      <KpiCell testId="usage-kpi-total" label={t(metric === 'cost' ? 'usage.overview.kpiTotalCost' : 'usage.overview.kpiTotalTokens')} value={heroPrimary} sublabel={heroSecondary} />
      <KpiCell testId="usage-kpi-today" label={t('usage.overview.kpiToday')} value={todayValue} sublabel={todaySub} />
      <KpiCell testId="usage-kpi-cache" label={t('usage.overview.kpiCache')} value={formatPercent(totals.cacheHitRate)} sublabel={t('usage.overview.kpiCacheSaved', { usd: formatUsd(totals.cacheSavingsUsd) })} />
      <KpiCell testId="usage-kpi-streak" label={t('usage.overview.kpiStreak')} value={t('usage.overview.kpiStreakValue', { days: streak.currentDays })} sublabel={t('usage.overview.kpiStreakSub', { days: streak.longestDays })} />
    </section>
  );
}

function UsageHeroLeftPane({ summary, metric }: { readonly summary: UsageSummarySnapshot; readonly metric: UsageMetricMode }) {
  const { t } = useTranslation('settings');
  const { totals, providers } = summary;
  const heroPrimary = metric === 'cost' ? formatUsd(totals.costUsd) : formatCompactTokens(totals.totalTokens);
  const heroSecondary = metric === 'cost'
    ? `${formatCompactTokens(totals.totalTokens)} tokens`
    : t('usage.overview.equivApiCost', { usd: formatUsd(totals.costUsd) });
  return (
    <div className="mbot-usage-overview__left">
      <div className="mbot-usage-hero">
        <span className="mbot-usage-hero__eyebrow">{t(metric === 'cost' ? 'usage.overview.heroCostEyebrow' : 'usage.overview.heroTokensEyebrow')}</span>
        <strong className="mbot-usage-hero__figure mbot-usage-tabular">{heroPrimary}</strong>
        <span className="mbot-usage-hero__meta mbot-usage-tabular">
          {t('usage.overview.heroMeta', { sessions: totals.sessions, records: totals.records, secondary: heroSecondary })}
        </span>
        {totals.unpricedTokens > 0 ? (
          <span className="mbot-usage-hero__note mbot-usage-tabular">
            {t('usage.overview.unpricedNote', { tokens: formatCompactTokens(totals.unpricedTokens) })}
          </span>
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
