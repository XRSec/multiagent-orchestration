/**
 * Purpose: T3 Code style horizontal Token composition share bar (Input / Cache Read / Cache Write / Output).
 * Context: Displays proportional composition segments and inline tabular legend inside UsageSettingsSection.
 * Exports/Usage: Export UsageShareBar from './UsageShareBar.tsx'.
 * Prerequisites: React 19, ./usageFormatters.ts, ../../../types/index.ts.
 */
import { memo, useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import type { UsageTotalsSummary } from '../../../types/index.ts';
import { buildTokenShareSegments, formatCompactTokens, formatPercent, formatUsd } from './usageFormatters.ts';

export const UsageShareBar = memo(function UsageShareBar({ totals }: { readonly totals: UsageTotalsSummary }) {
  const { t } = useTranslation('settings');
  const segments = useMemo(() => buildTokenShareSegments(totals), [totals]);
  const visible = useMemo(() => segments.filter((seg) => seg.tokens > 0), [segments]);

  return (
    <section className="mbot-usage-card mbot-usage-share" data-testid="usage-share-bar">
      <div className="mbot-usage-section-head">
        <h3 className="mbot-usage-section-title">{t('usage.share.title')}</h3>
        <span className="mbot-usage-section-meta mbot-usage-tabular">
          {t('usage.share.meta', { hitRate: formatPercent(totals.cacheHitRate), savings: formatUsd(totals.cacheSavingsUsd) })}
        </span>
      </div>

      <div className="mbot-usage-share__track" role="img" aria-label={t('usage.share.trackAria')}>
        {visible.length === 0 ? (
          <div className="mbot-usage-share__empty" />
        ) : (
          visible.map((seg) => (
            <div
              key={seg.id}
              className="mbot-usage-share__segment"
              style={{ flex: `${seg.tokens} 1 0`, backgroundColor: seg.colorVar }}
              title={`${seg.label} · ${formatCompactTokens(seg.tokens)} tokens · ${formatPercent(seg.ratio)}`}
            />
          ))
        )}
      </div>

      <ul className="mbot-usage-share__legend" aria-label={t('usage.share.legendAria')}>
        {segments.map((seg) => (
          <li key={seg.id} className="mbot-usage-share__legend-item">
            <span className="mbot-usage-share__swatch" style={{ backgroundColor: seg.colorVar }} aria-hidden="true" />
            <span className="mbot-usage-share__label">{seg.label}</span>
            <span className="mbot-usage-share__value mbot-usage-tabular">{formatCompactTokens(seg.tokens)}</span>
            <span className="mbot-usage-share__pct mbot-usage-tabular">{formatPercent(seg.ratio)}</span>
          </li>
        ))}
      </ul>
    </section>
  );
});
