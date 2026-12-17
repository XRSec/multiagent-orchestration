/**
 * Purpose: Pure-SVG stacked column time-series chart for Antigravity and Claude Code usage trends.
 * Context: Renders 24h hourly or 7d/30d/all daily bars with Y-axis ticks, X-axis labels, and hover tooltip.
 * Exports/Usage: Export UsageTimeSeriesChart from './UsageTimeSeriesChart.tsx'.
 * Prerequisites: React 19, ./usageFormatters.ts, ../../../types/index.ts.
 */
import { memo, useCallback, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { UsageMetricMode, UsageSeriesPoint } from '../../../types/index.ts';
import {
  buildTimeSeriesBars,
  formatCompactTokens,
  formatUsageMetric,
  formatUsd,
  type TimeSeriesBarItem,
} from './usageFormatters.ts';

const SVG_WIDTH = 640;
const SVG_HEIGHT = 204;
const PAD_LEFT = 46;
const PAD_RIGHT = 12;
const PAD_TOP = 12;
const PAD_BOTTOM = 26;
const PLOT_W = SVG_WIDTH - PAD_LEFT - PAD_RIGHT;
const PLOT_H = SVG_HEIGHT - PAD_TOP - PAD_BOTTOM;

function valueToY(value: number, maxScale: number): number {
  if (maxScale <= 0 || value <= 0) return PAD_TOP + PLOT_H;
  return PAD_TOP + PLOT_H - (value / maxScale) * PLOT_H;
}

function SeriesTooltip({
  bar,
  metric,
  anchorRatio,
}: {
  readonly bar: TimeSeriesBarItem;
  readonly metric: UsageMetricMode;
  readonly anchorRatio: number;
}) {
  const { t } = useTranslation('settings');
  const alignRight = anchorRatio > 0.65;
  const leftPercent = Math.min(92, Math.max(8, anchorRatio * 100));
  return (
    <div
      className={`mbot-usage-tooltip${alignRight ? ' mbot-usage-tooltip--right' : ''}`}
      style={{ left: `${leftPercent.toFixed(1)}%` }}
      role="status"
    >
      <div className="mbot-usage-tooltip__head">{bar.label}</div>
      <div className="mbot-usage-tooltip__row">
        <span className="mbot-usage-tooltip__label">
          <span className="mbot-usage-dot mbot-usage-dot--agy" aria-hidden="true" />
          Antigravity
        </span>
        <span className="mbot-usage-tabular">
          {formatCompactTokens(bar.agyTokens)} · {formatUsd(bar.agyCostUsd)}
        </span>
      </div>
      <div className="mbot-usage-tooltip__row">
        <span className="mbot-usage-tooltip__label">
          <span className="mbot-usage-dot mbot-usage-dot--claude" aria-hidden="true" />
          Claude Code
        </span>
        <span className="mbot-usage-tabular">
          {formatCompactTokens(bar.claudeTokens)} · {formatUsd(bar.claudeCostUsd)}
        </span>
      </div>
      <div className="mbot-usage-tooltip__total">
        <span>{t('usage.chart.total')}</span>
        <span className="mbot-usage-tabular">
          {metric === 'cost'
            ? `${formatUsd(bar.totalCostUsd)} (${formatCompactTokens(bar.totalTokens)})`
            : `${formatCompactTokens(bar.totalTokens)} (${formatUsd(bar.totalCostUsd)})`}
        </span>
      </div>
    </div>
  );
}

function ChartGridLines({
  yTicks,
  maxScale,
  metric,
}: {
  readonly yTicks: readonly number[];
  readonly maxScale: number;
  readonly metric: UsageMetricMode;
}) {
  return (
    <>
      {yTicks.map((tick) => {
        const y = valueToY(tick, maxScale);
        return (
          <g key={tick}>
            <line x1={PAD_LEFT} y1={y} x2={SVG_WIDTH - PAD_RIGHT} y2={y} className="mbot-usage-chart__gridline" />
            <text x={PAD_LEFT - 6} y={y + 3.5} textAnchor="end" className="mbot-usage-chart__tick">
              {formatUsageMetric(tick, metric)}
            </text>
          </g>
        );
      })}
    </>
  );
}

function StaticStackedBar({
  bar,
  idx,
  stepX,
  barWidth,
  maxScale,
}: {
  readonly bar: TimeSeriesBarItem;
  readonly idx: number;
  readonly stepX: number;
  readonly barWidth: number;
  readonly maxScale: number;
}) {
  const x = PAD_LEFT + idx * stepX + stepX / 2 - barWidth / 2;
  const baselineY = PAD_TOP + PLOT_H;
  const agyTopY = valueToY(bar.agyValue, maxScale);
  const agyHeight = Math.max(0, baselineY - agyTopY);
  const totalTopY = valueToY(bar.totalValue, maxScale);
  const claudeHeight = Math.max(0, agyTopY - totalTopY);

  return (
    <g>
      {agyHeight > 0 ? <rect x={x} y={agyTopY} width={barWidth} height={agyHeight} rx={claudeHeight > 0 ? 0 : 2} className="mbot-usage-bar mbot-usage-bar--agy" /> : null}
      {claudeHeight > 0 ? <rect x={x} y={totalTopY} width={barWidth} height={claudeHeight} rx={2} className="mbot-usage-bar mbot-usage-bar--claude" /> : null}
    </g>
  );
}

export interface StaticTimeSeriesPlotProps {
  readonly bars: readonly TimeSeriesBarItem[];
  readonly yTicks: readonly number[];
  readonly xTickIndices: readonly number[];
  readonly maxScale: number;
  readonly metric: UsageMetricMode;
  readonly stepX: number;
  readonly barWidth: number;
}

export const StaticTimeSeriesPlot = memo(function StaticTimeSeriesPlot({
  bars,
  yTicks,
  xTickIndices,
  maxScale,
  metric,
  stepX,
  barWidth,
}: StaticTimeSeriesPlotProps) {
  return (
    <g data-testid="usage-timeseries-static-plot">
      <ChartGridLines yTicks={yTicks} maxScale={maxScale} metric={metric} />
      {bars.map((bar, idx) => (
        <StaticStackedBar key={bar.key} bar={bar} idx={idx} stepX={stepX} barWidth={barWidth} maxScale={maxScale} />
      ))}
      {xTickIndices.map((idx) => {
        const bar = bars[idx];
        if (!bar) return null;
        return (
          <text key={`x-${bar.key}`} x={PAD_LEFT + idx * stepX + stepX / 2} y={SVG_HEIGHT - 6} textAnchor="middle" className="mbot-usage-chart__tick">
            {bar.label}
          </text>
        );
      })}
    </g>
  );
});

const ChartHoverHitTargets = memo(function ChartHoverHitTargets({
  count,
  stepX,
  onHover,
}: {
  readonly count: number;
  readonly stepX: number;
  readonly onHover: (index: number) => void;
}) {
  return (
    <g>
      {Array.from({ length: count }, (_, idx) => (
        <rect
          key={idx}
          x={PAD_LEFT + idx * stepX}
          y={PAD_TOP}
          width={stepX}
          height={PLOT_H}
          fill="transparent"
          onMouseEnter={() => onHover(idx)}
        />
      ))}
    </g>
  );
});

const ChartHeader = memo(function ChartHeader({ resolution }: { readonly resolution: 'hour' | 'day' }) {
  const { t } = useTranslation('settings');
  return (
    <div className="mbot-usage-chart__header">
      <span className="mbot-usage-chart__title">
        {t(resolution === 'hour' ? 'usage.chart.titleHour' : 'usage.chart.titleDay')}
      </span>
      <div className="mbot-usage-chart__legend">
        <span className="mbot-usage-legend-item"><span className="mbot-usage-dot mbot-usage-dot--agy" aria-hidden="true" />Antigravity</span>
        <span className="mbot-usage-legend-item"><span className="mbot-usage-dot mbot-usage-dot--claude" aria-hidden="true" />Claude Code</span>
      </div>
    </div>
  );
});

export const UsageTimeSeriesChart = memo(function UsageTimeSeriesChart({
  series,
  metric,
  resolution,
}: {
  readonly series: readonly UsageSeriesPoint[];
  readonly metric: UsageMetricMode;
  readonly resolution: 'hour' | 'day';
}) {
  const { t } = useTranslation('settings');
  const [hoveredIdx, setHoveredIdx] = useState<number | null>(null);
  const chart = useMemo(() => buildTimeSeriesBars(series, metric), [series, metric]);
  const count = chart.bars.length;
  const stepX = count > 0 ? PLOT_W / count : PLOT_W;
  const barWidth = Math.max(3, Math.min(24, stepX * 0.62));
  const hoveredBar = hoveredIdx !== null ? chart.bars[hoveredIdx] : undefined;
  const handleMouseLeave = useCallback(() => setHoveredIdx(null), []);

  return (
    <div className="mbot-usage-chart" data-testid="usage-timeseries-chart" onMouseLeave={handleMouseLeave}>
      <ChartHeader resolution={resolution} />
      <div className="mbot-usage-chart__canvas">
        <svg className="mbot-usage-chart__svg" viewBox={`0 0 ${SVG_WIDTH} ${SVG_HEIGHT}`} role="img" aria-label={t(resolution === 'hour' ? 'usage.chart.ariaHour' : 'usage.chart.ariaDay')}>
          {hoveredIdx !== null ? (
            <rect x={PAD_LEFT + hoveredIdx * stepX} y={PAD_TOP} width={stepX} height={PLOT_H} className="mbot-usage-chart__hover-band" />
          ) : null}
          <StaticTimeSeriesPlot
            bars={chart.bars}
            yTicks={chart.yTicks}
            xTickIndices={chart.xTickIndices}
            maxScale={chart.maxScale}
            metric={metric}
            stepX={stepX}
            barWidth={barWidth}
          />
          <ChartHoverHitTargets count={count} stepX={stepX} onHover={setHoveredIdx} />
        </svg>
        {hoveredBar && hoveredIdx !== null ? (
          <SeriesTooltip bar={hoveredBar} metric={metric} anchorRatio={(hoveredIdx + 0.5) / Math.max(1, count)} />
        ) : null}
      </div>
    </div>
  );
});
