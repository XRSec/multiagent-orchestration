/**
 * Purpose: Pure formatting, chart scale/bar builders, share segment builders, and 20-week heatmap grid helpers for Usage UI.
 * Context: Keeps React components lean, deterministic, and directly unit-testable without DOM or chart libraries.
 * Exports/Usage: Export formatCompactTokens, formatUsd, formatPercent, buildTimeSeriesBars, buildHeatmapGrid, buildTokenShareSegments.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true), ../../../types/index.ts.
 */
import { i18n } from '../../../i18n/index.ts';
import type {
  UsageHeatmapCell,
  UsageMetricMode,
  UsageSeriesPoint,
  UsageTotalsSummary,
} from '../../../types/index.ts';

function formatScaledUnit(value: number, divisor: number, suffix: string, twoDecimalLimit: number, oneDecimalLimit: number): string {
  const scaled = value / divisor;
  const decimals = value >= oneDecimalLimit ? 0 : value >= twoDecimalLimit ? 1 : 2;
  return `${scaled.toFixed(decimals)}${suffix}`;
}

export function formatCompactTokens(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return '0';
  if (value >= 1_000_000_000) return formatScaledUnit(value, 1_000_000_000, 'B', 10_000_000_000, 100_000_000_000);
  if (value >= 1_000_000) return formatScaledUnit(value, 1_000_000, 'M', 10_000_000, 100_000_000);
  if (value >= 1_000) return `${(value / 1_000).toFixed(value >= 100_000 ? 0 : 1)}K`;
  return String(Math.round(value));
}

export function formatUsd(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return '$0.00';
  if (value < 0.01) return '<$0.01';
  if (value >= 1000) return `$${value.toLocaleString('en-US', { maximumFractionDigits: 0 })}`;
  return `$${value.toFixed(2)}`;
}

export function formatPercent(ratio: number): string {
  if (!Number.isFinite(ratio) || ratio <= 0) return '0%';
  const pct = Math.min(100, ratio * 100);
  if (pct >= 99.95) return '100%';
  if (pct < 0.1) return '<0.1%';
  return `${pct.toFixed(pct >= 10 ? 1 : 1)}%`;
}

export function formatUsageMetric(value: number, metric: UsageMetricMode): string {
  return metric === 'cost' ? formatUsd(value) : formatCompactTokens(value);
}

export interface TimeSeriesBarItem {
  readonly key: string;
  readonly label: string;
  readonly agyValue: number;
  readonly claudeValue: number;
  readonly totalValue: number;
  readonly agyTokens: number;
  readonly claudeTokens: number;
  readonly agyCostUsd: number;
  readonly claudeCostUsd: number;
  readonly totalTokens: number;
  readonly totalCostUsd: number;
}

export interface TimeSeriesChartModel {
  readonly bars: readonly TimeSeriesBarItem[];
  readonly maxScale: number;
  readonly yTicks: readonly number[];
  readonly xTickIndices: readonly number[];
}

export function computeNiceScale(peak: number, tickCount: number, minStep: number): { max: number; ticks: number[] } {
  if (!Number.isFinite(peak) || peak <= 0) return { max: 0, ticks: [0] };
  const rawStep = peak / tickCount;
  const magnitude = 10 ** Math.floor(Math.log10(rawStep));
  const normalized = rawStep / magnitude;
  const multiplier = normalized > 5 ? 10 : normalized > 2 ? 5 : normalized > 1 ? 2 : 1;
  const step = Math.max(multiplier * magnitude, minStep);
  const max = Math.ceil(peak / step) * step;
  const ticks: number[] = [];
  for (let v = 0; v <= max + step * 1e-6; v += step) {
    ticks.push(Math.round(v * 1e6) / 1e6);
  }
  return { max, ticks };
}

export function buildTimeSeriesBars(
  series: readonly UsageSeriesPoint[],
  metric: UsageMetricMode,
): TimeSeriesChartModel {
  const bars: TimeSeriesBarItem[] = series.map((point) => {
    const agy = point.byProvider.agy;
    const claude = point.byProvider['claude-code'];
    const agyValue = metric === 'cost' ? agy.costUsd : agy.tokens;
    const claudeValue = metric === 'cost' ? claude.costUsd : claude.tokens;
    return {
      key: point.key,
      label: point.label,
      agyValue,
      claudeValue,
      totalValue: agyValue + claudeValue,
      agyTokens: agy.tokens,
      claudeTokens: claude.tokens,
      agyCostUsd: agy.costUsd,
      claudeCostUsd: claude.costUsd,
      totalTokens: point.totalTokens,
      totalCostUsd: point.costUsd,
    };
  });

  const peak = bars.reduce((max, b) => Math.max(max, b.totalValue), 0);
  const scale = computeNiceScale(peak, 4, metric === 'cost' ? 0.01 : 1);
  const count = bars.length;
  const xTickIndices: number[] = [];
  if (count > 0) {
    const stride = count <= 7 ? 1 : count <= 14 ? 2 : count <= 24 ? 4 : Math.ceil(count / 6);
    for (let i = 0; i < count; i += stride) xTickIndices.push(i);
    if (xTickIndices[xTickIndices.length - 1] !== count - 1) xTickIndices.push(count - 1);
  }

  return { bars, maxScale: scale.max, yTicks: scale.ticks, xTickIndices };
}

export interface TokenShareSegment {
  readonly id: 'input' | 'cacheRead' | 'cacheWrite' | 'output';
  readonly label: string;
  readonly tokens: number;
  readonly ratio: number;
  readonly colorVar: string;
}

type TokenSegmentLabelKey =
  | 'settings:usage.formatters.segInput'
  | 'settings:usage.formatters.segCacheRead'
  | 'settings:usage.formatters.segCacheWrite'
  | 'settings:usage.formatters.segOutput';

export function buildTokenShareSegments(totals: UsageTotalsSummary): TokenShareSegment[] {
  const raw: ReadonlyArray<{
    readonly id: TokenShareSegment['id'];
    readonly labelKey: TokenSegmentLabelKey;
    readonly tokens: number;
    readonly colorVar: string;
  }> = [
    { id: 'input', labelKey: 'settings:usage.formatters.segInput', tokens: totals.inputTokens, colorVar: 'var(--focus-ring)' },
    { id: 'cacheRead', labelKey: 'settings:usage.formatters.segCacheRead', tokens: totals.cacheReadTokens, colorVar: 'var(--status-ok)' },
    { id: 'cacheWrite', labelKey: 'settings:usage.formatters.segCacheWrite', tokens: totals.cacheCreationTokens, colorVar: 'var(--status-warn)' },
    { id: 'output', labelKey: 'settings:usage.formatters.segOutput', tokens: totals.outputTokens, colorVar: 'var(--accent-thinking)' },
  ];
  const sum = raw.reduce((acc, item) => acc + item.tokens, 0);
  return raw.map((item) => ({
    id: item.id,
    get label() { return i18n.t(item.labelKey); },
    tokens: item.tokens,
    ratio: sum > 0 ? item.tokens / sum : 0,
    colorVar: item.colorVar,
  }));
}

export interface HeatmapGridCell extends UsageHeatmapCell {
  readonly placeholder: boolean;
}

export interface HeatmapMonthLabel {
  readonly col: number;
  readonly label: string;
}

export interface HeatmapGridModel {
  readonly columns: readonly (readonly HeatmapGridCell[])[];
  readonly monthLabels: readonly HeatmapMonthLabel[];
}

const MONTH_KEYS = [
  'settings:usage.formatters.months.1',
  'settings:usage.formatters.months.2',
  'settings:usage.formatters.months.3',
  'settings:usage.formatters.months.4',
  'settings:usage.formatters.months.5',
  'settings:usage.formatters.months.6',
  'settings:usage.formatters.months.7',
  'settings:usage.formatters.months.8',
  'settings:usage.formatters.months.9',
  'settings:usage.formatters.months.10',
  'settings:usage.formatters.months.11',
  'settings:usage.formatters.months.12',
] as const;

function weekdayOfDayKey(dayKey: string): number {
  const [y = 1970, m = 1, d = 1] = dayKey.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay();
}

function collectMonthLabels(columns: readonly (readonly HeatmapGridCell[])[]): HeatmapMonthLabel[] {
  const monthLabels: HeatmapMonthLabel[] = [];
  let lastMonth = -1;
  for (let colIdx = 0; colIdx < columns.length; colIdx += 1) {
    const firstReal = columns[colIdx]!.find((c) => !c.placeholder);
    if (!firstReal) continue;
    const monthNum = Number(firstReal.day.slice(5, 7));
    if (monthNum === lastMonth || monthNum < 1 || monthNum > 12) continue;
    const prevCol = monthLabels[monthLabels.length - 1]?.col;
    const monthKey = MONTH_KEYS[monthNum - 1];
    if (monthKey && (prevCol === undefined || colIdx - prevCol >= 2)) {
      monthLabels.push({
        col: colIdx,
        get label() { return i18n.t(monthKey); },
      });
    }
    lastMonth = monthNum;
  }
  return monthLabels;
}

export function buildHeatmapGrid(cells: readonly UsageHeatmapCell[]): HeatmapGridModel {
  if (cells.length === 0) return { columns: [], monthLabels: [] };
  const padded: HeatmapGridCell[] = [];
  const leadingPad = weekdayOfDayKey(cells[0]!.day);
  for (let i = 0; i < leadingPad; i += 1) {
    padded.push({ day: `pad-start-${i}`, tokens: 0, costUsd: 0, level: 0, placeholder: true });
  }
  for (const cell of cells) padded.push({ ...cell, placeholder: false });
  while (padded.length % 7 !== 0) {
    padded.push({ day: `pad-end-${padded.length}`, tokens: 0, costUsd: 0, level: 0, placeholder: true });
  }
  const columns: HeatmapGridCell[][] = [];
  for (let i = 0; i < padded.length; i += 7) columns.push(padded.slice(i, i + 7));
  return { columns, monthLabels: collectMonthLabels(columns) };
}
