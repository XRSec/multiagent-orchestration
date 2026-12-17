/**
 * Purpose: Cindy-style 20-week (140-day) GitHub-like activity heatmap with month headers, legend, and hover tooltip.
 * Context: Visualizes long-horizon daily Token activity across Antigravity and Claude Code inside UsageSettingsSection.
 * Exports/Usage: Export UsageHeatmapCard from './UsageHeatmapCard.tsx'.
 * Prerequisites: React 19, ./usageFormatters.ts, ../../../types/index.ts.
 */
import { memo, useCallback, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { UsageHeatmapCell } from '../../../types/index.ts';
import { buildHeatmapGrid, formatCompactTokens, formatUsd } from './usageFormatters.ts';

const CELL_PX = 12;
const GAP_PX = 3;
const COL_PITCH = CELL_PX + GAP_PX;

function HeatmapStatusLegend({ hovered }: { readonly hovered: UsageHeatmapCell | null }) {
  const { t } = useTranslation('settings');
  if (hovered) {
    return (
      <span>
        {hovered.day} · {formatCompactTokens(hovered.tokens)} tokens · {formatUsd(hovered.costUsd)}
      </span>
    );
  }
  return (
    <span className="mbot-usage-heatmap__legend" aria-label={t('usage.heatmap.legendAria')}>
      <span>{t('usage.heatmap.less')}</span>
      {([0, 1, 2, 3, 4] as const).map((lvl) => (
        <span key={lvl} className={`mbot-usage-heat-cell mbot-usage-heat-cell--l${lvl}`} aria-hidden="true" />
      ))}
      <span>{t('usage.heatmap.more')}</span>
    </span>
  );
}

export const HeatmapColumns = memo(function HeatmapColumns({
  heatmap,
  onHover,
}: {
  readonly heatmap: readonly UsageHeatmapCell[];
  readonly onHover: (cell: UsageHeatmapCell) => void;
}) {
  useTranslation('settings');
  const grid = useMemo(() => buildHeatmapGrid(heatmap), [heatmap]);
  return (
    <div className="mbot-usage-heatmap__grid-wrap" data-testid="usage-heatmap-grid">
      <div className="mbot-usage-heatmap__months" style={{ width: Math.max(0, grid.columns.length * COL_PITCH - GAP_PX) }}>
        {grid.monthLabels.map((m) => (
          <span key={`${m.col}-${m.label}`} className="mbot-usage-heatmap__month-label" style={{ left: m.col * COL_PITCH }}>
            {m.label}
          </span>
        ))}
      </div>
      <div className="mbot-usage-heatmap__cols">
        {grid.columns.map((col, colIdx) => (
          <div key={colIdx} className="mbot-usage-heatmap__col">
            {col.map((cell) =>
              cell.placeholder ? (
                <span key={cell.day} className="mbot-usage-heat-cell mbot-usage-heat-cell--pad" aria-hidden="true" />
              ) : (
                <button
                  key={cell.day}
                  type="button"
                  className={`mbot-usage-heat-cell mbot-usage-heat-cell--l${cell.level}`}
                  title={`${cell.day} · ${formatCompactTokens(cell.tokens)} tokens · ${formatUsd(cell.costUsd)}`}
                  aria-label={`${cell.day} ${formatCompactTokens(cell.tokens)} tokens ${formatUsd(cell.costUsd)}`}
                  onMouseEnter={() => onHover(cell)}
                  onFocus={() => onHover(cell)}
                />
              ),
            )}
          </div>
        ))}
      </div>
    </div>
  );
});

export const UsageHeatmapCard = memo(function UsageHeatmapCard({ heatmap }: { readonly heatmap: readonly UsageHeatmapCell[] }) {
  const { t } = useTranslation('settings');
  const [hovered, setHovered] = useState<UsageHeatmapCell | null>(null);
  const activeDayCount = useMemo(() => heatmap.filter((c) => c.tokens > 0).length, [heatmap]);
  const handleMouseLeave = useCallback(() => setHovered(null), []);

  return (
    <section className="mbot-usage-card mbot-usage-heatmap" data-testid="usage-heatmap-card">
      <div className="mbot-usage-section-head">
        <div className="mbot-usage-heatmap__title-group">
          <h3 className="mbot-usage-section-title">{t('usage.heatmap.title')}</h3>
          <span className="mbot-usage-section-meta mbot-usage-tabular">{t('usage.heatmap.activeDays', { active: activeDayCount, total: heatmap.length })}</span>
        </div>
        <div className="mbot-usage-heatmap__status mbot-usage-tabular">
          <HeatmapStatusLegend hovered={hovered} />
        </div>
      </div>
      <div className="mbot-usage-heatmap__scroll" onMouseLeave={handleMouseLeave}>
        <div className="mbot-usage-heatmap__inner">
          <div className="mbot-usage-heatmap__weekdays" aria-hidden="true">
            <span /><span>{t('usage.heatmap.weekdayMon')}</span><span /><span>{t('usage.heatmap.weekdayWed')}</span><span /><span>{t('usage.heatmap.weekdayFri')}</span><span />
          </div>
          <HeatmapColumns heatmap={heatmap} onHover={setHovered} />
        </div>
      </div>
    </section>
  );
});
