/**
 * Purpose: Timezone-aware day/hour bucketing, calendar enumeration, streak calculation, and 140-day heatmap leveling.
 * Context: Supports UsageAggregator without external date libraries while matching Cindy & T3 Code calendar semantics.
 * Exports/Usage: Import makeDayFormatter, resolveValidTimeZone, buildWindowRange, computeActivityStreak, and buildHeatmapCells.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true), ./types.ts.
 */
import type { UsageHeatmapCell, UsageStreakSummary, UsageWindow } from './types.ts';

export const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const QUARTER_HOUR_MS = 15 * 60 * 1000;
const HEATMAP_DAYS = 140;

export function resolveValidTimeZone(requested?: string): string {
  const candidate = requested?.trim();
  if (candidate) {
    try {
      new Intl.DateTimeFormat('en-CA', { timeZone: candidate });
      return candidate;
    } catch {
      // Fall back to system timezone or UTC.
    }
  }
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
}

export function makeDayFormatter(timeZone: string): (timestampMs: number) => string | null {
  const format = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  });
  const slotCache = new Map<number, string | null>();

  return (timestampMs: number): string | null => {
    if (!Number.isFinite(timestampMs)) return null;
    const slot = Math.floor(timestampMs / QUARTER_HOUR_MS);
    let cached = slotCache.get(slot);
    if (cached === undefined) {
      const first = format.format(new Date(slot * QUARTER_HOUR_MS));
      const last = format.format(new Date((slot + 1) * QUARTER_HOUR_MS - 1));
      cached = first === last ? first : null;
      slotCache.set(slot, cached);
    }
    return cached ?? format.format(new Date(timestampMs));
  };
}

export function makeHourLabelFormatter(timeZone: string): (timestampMs: number) => string {
  const format = new Intl.DateTimeFormat('en-GB', {
    timeZone,
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
  return (timestampMs: number) => format.format(new Date(timestampMs));
}

export function shiftCalendarDay(dayKey: string, deltaDays: number): string {
  const [y = 1970, m = 1, d = 1] = dayKey.split('-').map(Number);
  const utc = Date.UTC(y, m - 1, d + deltaDays);
  const dt = new Date(utc);
  const yyyy = dt.getUTCFullYear();
  const mm = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(dt.getUTCDate()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}`;
}

export function enumerateCalendarDays(sinceDay: string, untilDay: string): string[] {
  if (sinceDay > untilDay) return [];
  const days: string[] = [];
  let current = sinceDay;
  while (current <= untilDay) {
    days.push(current);
    current = shiftCalendarDay(current, 1);
  }
  return days;
}

export function formatShortDayLabel(dayKey: string): string {
  return dayKey.length >= 10 ? dayKey.slice(5) : dayKey;
}

export interface WindowBounds {
  readonly resolution: 'hour' | 'day';
  readonly todayDay: string;
  readonly sinceDay: string | null;
  readonly untilDay: string;
  readonly sinceTimeMs: number | null;
  readonly untilTimeMs: number | null;
  readonly hourBuckets: readonly { readonly key: string; readonly label: string; readonly startMs: number }[];
}

export function buildWindowBounds(window: UsageWindow, timeZone: string, nowMs: number): WindowBounds {
  const toDay = makeDayFormatter(timeZone);
  const todayDay = toDay(nowMs) ?? '1970-01-01';
  if (window === '24h') {
    const currentHourStart = Math.floor(nowMs / HOUR_MS) * HOUR_MS;
    const sinceTimeMs = currentHourStart - 23 * HOUR_MS;
    const untilTimeMs = currentHourStart + HOUR_MS;
    const formatHour = makeHourLabelFormatter(timeZone);
    const hourBuckets = Array.from({ length: 24 }, (_, idx) => {
      const startMs = sinceTimeMs + idx * HOUR_MS;
      return { key: new Date(startMs).toISOString(), label: formatHour(startMs), startMs };
    });
    return {
      resolution: 'hour',
      todayDay,
      sinceDay: shiftCalendarDay(todayDay, -1),
      untilDay: todayDay,
      sinceTimeMs,
      untilTimeMs,
      hourBuckets,
    };
  }
  const sinceDay = window === '7d' ? shiftCalendarDay(todayDay, -6) : window === '30d' ? shiftCalendarDay(todayDay, -29) : null;
  return {
    resolution: 'day',
    todayDay,
    sinceDay,
    untilDay: todayDay,
    sinceTimeMs: null,
    untilTimeMs: null,
    hourBuckets: [],
  };
}

export function computeActivityStreak(
  activeDays: ReadonlySet<string>,
  todayDay: string,
): UsageStreakSummary {
  if (activeDays.size === 0) return { currentDays: 0, longestDays: 0 };

  const sorted = [...activeDays].filter((d) => d <= todayDay).sort();
  let longestDays = 0;
  let run = 0;
  let prevDay: string | null = null;
  for (const day of sorted) {
    if (prevDay !== null && shiftCalendarDay(prevDay, 1) === day) {
      run += 1;
    } else {
      run = 1;
    }
    if (run > longestDays) longestDays = run;
    prevDay = day;
  }

  let cursor = activeDays.has(todayDay) ? todayDay : shiftCalendarDay(todayDay, -1);
  let currentDays = 0;
  while (activeDays.has(cursor)) {
    currentDays += 1;
    cursor = shiftCalendarDay(cursor, -1);
  }
  return { currentDays, longestDays };
}

function resolveHeatmapLevel(value: number, thresholds: readonly [number, number, number]): 0 | 1 | 2 | 3 | 4 {
  if (value <= 0) return 0;
  if (value <= thresholds[0]) return 1;
  if (value <= thresholds[1]) return 2;
  if (value <= thresholds[2]) return 3;
  return 4;
}

export function buildHeatmapCells(
  dayTotals: ReadonlyMap<string, { readonly tokens: number; readonly costUsd: number }>,
  todayDay: string,
): UsageHeatmapCell[] {
  const startDay = shiftCalendarDay(todayDay, -(HEATMAP_DAYS - 1));
  const days = enumerateCalendarDays(startDay, todayDay);
  const nonZero = days
    .map((day) => dayTotals.get(day)?.tokens ?? 0)
    .filter((v) => v > 0)
    .sort((a, b) => a - b);

  const quantile = (p: number): number =>
    nonZero.length === 0 ? 0 : nonZero[Math.min(nonZero.length - 1, Math.floor(p * nonZero.length))]!;
  const thresholds: readonly [number, number, number] = [quantile(0.25), quantile(0.5), quantile(0.75)];

  return days.map((day) => {
    const entry = dayTotals.get(day);
    const tokens = entry?.tokens ?? 0;
    const costUsd = entry?.costUsd ?? 0;
    return {
      day,
      tokens,
      costUsd: Math.round(costUsd * 1e6) / 1e6,
      level: resolveHeatmapLevel(tokens, thresholds),
    };
  });
}

export function calendarSpanDays(startDay: string, endDay: string): number {
  const [sy = 1970, sm = 1, sd = 1] = startDay.split('-').map(Number);
  const [ey = 1970, em = 1, ed = 1] = endDay.split('-').map(Number);
  return Math.max(0, Math.round((Date.UTC(ey, em - 1, ed) - Date.UTC(sy, sm - 1, sd)) / DAY_MS));
}
