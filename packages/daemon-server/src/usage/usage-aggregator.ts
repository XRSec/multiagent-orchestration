/**
 * Purpose: Multi-dimensional usage aggregator producing totals, streak, provider split, time series, heatmap, and breakdowns.
 * Context: Deduplicates cross-transcript records and prices tokens via usage-pricing.ts for GET /api/usage/summary.
 * Exports/Usage: Export aggregateUsageSummary from './usage-aggregator.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true), ./types.ts, ./usage-pricing.ts, ./usage-time.ts.
 */
import { mergeDuplicateUsageRecord } from './claude-usage-reader.ts';
import {
  PROVIDER_LABELS,
  type RawUsageRecord,
  type UsageAccountBreakdownRow,
  type UsageDailyBreakdownRow,
  type UsageModelBreakdownRow,
  type UsageProviderId,
  type UsageProviderSummary,
  type UsageRecordScope,
  type UsageScanStats,
  type UsageSeriesPoint,
  type UsageSummaryQuery,
  type UsageSummarySnapshot,
} from './types.ts';
import { priceUsageRecord, recordTotalTokens } from './usage-pricing.ts';
import {
  createEmptyPartnerAttributionIndex,
  createPartnerAggregationTracker,
  type PartnerAggregationTracker,
  type PartnerAttributionIndex,
} from './usage-partner-attribution.ts';
import {
  HOUR_MS,
  buildHeatmapCells,
  buildWindowBounds,
  computeActivityStreak,
  enumerateCalendarDays,
  formatShortDayLabel,
  makeDayFormatter,
  resolveValidTimeZone,
  type WindowBounds,
} from './usage-time.ts';

interface MutableAccumulator {
  inputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  unpricedTokens: number;
  costUsd: number;
  cacheSavingsUsd: number;
  records: number;
  sessions: Set<string>;
}

function createAccumulator(): MutableAccumulator {
  return {
    inputTokens: 0,
    cacheReadTokens: 0,
    cacheCreationTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
    unpricedTokens: 0,
    costUsd: 0,
    cacheSavingsUsd: 0,
    records: 0,
    sessions: new Set<string>(),
  };
}

function roundUsd(value: number): number {
  return Math.round(value * 1e6) / 1e6;
}

function accTotalTokens(acc: MutableAccumulator): number {
  return acc.inputTokens + acc.cacheReadTokens + acc.cacheCreationTokens + acc.outputTokens;
}

function accCacheHitRate(acc: MutableAccumulator): number {
  const denom = acc.inputTokens + acc.cacheReadTokens + acc.cacheCreationTokens;
  return denom > 0 ? acc.cacheReadTokens / denom : 0;
}

function addToAccumulator(
  acc: MutableAccumulator,
  record: RawUsageRecord,
  costUsd: number,
  cacheSavingsUsd: number,
  unpricedTokens: number,
): void {
  acc.inputTokens += record.inputTokens;
  acc.cacheReadTokens += record.cacheReadTokens;
  acc.cacheCreationTokens += record.cacheCreationTokens;
  acc.outputTokens += record.outputTokens;
  acc.reasoningTokens += record.reasoningTokens;
  acc.unpricedTokens += unpricedTokens;
  acc.costUsd += costUsd;
  acc.cacheSavingsUsd += cacheSavingsUsd;
  acc.records += 1;
  if (record.sessionId) acc.sessions.add(record.sessionId);
}

function deduplicateRecords(records: readonly RawUsageRecord[], query: UsageSummaryQuery): RawUsageRecord[] {
  const keyed = new Map<string, RawUsageRecord>();
  const unkeyed: RawUsageRecord[] = [];
  for (const record of records) {
    if (query.scope === 'mbot' && record.scope !== 'mbot') continue;
    if (query.provider !== 'all' && record.provider !== query.provider) continue;
    if (record.dedupeKey === null) {
      unkeyed.push(record);
      continue;
    }
    const existing = keyed.get(record.dedupeKey);
    keyed.set(record.dedupeKey, existing ? mergeDuplicateUsageRecord(existing, record) : record);
  }
  return [...keyed.values(), ...unkeyed];
}

function isRecordInWindow(record: RawUsageRecord, day: string, bounds: WindowBounds): boolean {
  if (bounds.resolution === 'hour' && bounds.sinceTimeMs !== null && bounds.untilTimeMs !== null) {
    return record.timestampMs >= bounds.sinceTimeMs && record.timestampMs < bounds.untilTimeMs;
  }
  if (day > bounds.untilDay) return false;
  return bounds.sinceDay === null || day >= bounds.sinceDay;
}

function buildSeriesPoints(
  bounds: WindowBounds,
  seriesMap: ReadonlyMap<string, Record<UsageProviderId, { tokens: number; costUsd: number }>>,
  earliestDay: string | null,
): UsageSeriesPoint[] {
  if (bounds.resolution === 'hour') {
    return bounds.hourBuckets.map(({ key, label }) => {
      const entry = seriesMap.get(key);
      const agy = entry?.agy ?? { tokens: 0, costUsd: 0 };
      const claude = entry?.['claude-code'] ?? { tokens: 0, costUsd: 0 };
      return {
        key,
        label,
        totalTokens: agy.tokens + claude.tokens,
        costUsd: roundUsd(agy.costUsd + claude.costUsd),
        byProvider: {
          agy: { tokens: agy.tokens, costUsd: roundUsd(agy.costUsd) },
          'claude-code': { tokens: claude.tokens, costUsd: roundUsd(claude.costUsd) },
        },
      };
    });
  }

  const startDay = bounds.sinceDay ?? earliestDay ?? bounds.todayDay;
  const days = enumerateCalendarDays(startDay, bounds.untilDay);
  return days.map((day) => {
    const entry = seriesMap.get(day);
    const agy = entry?.agy ?? { tokens: 0, costUsd: 0 };
    const claude = entry?.['claude-code'] ?? { tokens: 0, costUsd: 0 };
    return {
      key: day,
      label: formatShortDayLabel(day),
      totalTokens: agy.tokens + claude.tokens,
      costUsd: roundUsd(agy.costUsd + claude.costUsd),
      byProvider: {
        agy: { tokens: agy.tokens, costUsd: roundUsd(agy.costUsd) },
        'claude-code': { tokens: claude.tokens, costUsd: roundUsd(claude.costUsd) },
      },
    };
  });
}

function finalizeProviders(
  providerMap: ReadonlyMap<UsageProviderId, MutableAccumulator>,
  grandTokens: number,
  grandCost: number,
): UsageProviderSummary[] {
  const ids: readonly UsageProviderId[] = ['agy', 'claude-code'];
  return ids.map((provider) => {
    const acc = providerMap.get(provider) ?? createAccumulator();
    const totalTokens = accTotalTokens(acc);
    return {
      provider,
      label: PROVIDER_LABELS[provider],
      totalTokens,
      tokenShare: grandTokens > 0 ? totalTokens / grandTokens : 0,
      inputTokens: acc.inputTokens,
      cacheReadTokens: acc.cacheReadTokens,
      cacheCreationTokens: acc.cacheCreationTokens,
      outputTokens: acc.outputTokens,
      costUsd: roundUsd(acc.costUsd),
      costShare: grandCost > 0 ? acc.costUsd / grandCost : 0,
      cacheSavingsUsd: roundUsd(acc.cacheSavingsUsd),
      cacheHitRate: accCacheHitRate(acc),
      sessions: acc.sessions.size,
      records: acc.records,
    };
  });
}

function finalizeModels(
  modelMap: ReadonlyMap<string, { readonly provider: UsageProviderId; readonly model: string; readonly acc: MutableAccumulator }>,
  grandTokens: number,
  grandCost: number,
): UsageModelBreakdownRow[] {
  return [...modelMap.values()]
    .map(({ provider, model, acc }) => {
      const totalTokens = accTotalTokens(acc);
      return {
        model,
        provider,
        sessions: acc.sessions.size,
        records: acc.records,
        inputTokens: acc.inputTokens,
        cacheReadTokens: acc.cacheReadTokens,
        cacheCreationTokens: acc.cacheCreationTokens,
        outputTokens: acc.outputTokens,
        totalTokens,
        tokenShare: grandTokens > 0 ? totalTokens / grandTokens : 0,
        cacheHitRate: accCacheHitRate(acc),
        costUsd: roundUsd(acc.costUsd),
        costShare: grandCost > 0 ? acc.costUsd / grandCost : 0,
        unpricedTokens: acc.unpricedTokens,
      };
    })
    .sort((a, b) => b.totalTokens - a.totalTokens || b.costUsd - a.costUsd || a.model.localeCompare(b.model));
}

function finalizeAccounts(
  accountMap: ReadonlyMap<
    string,
    { readonly provider: UsageProviderId; readonly accountId: string; readonly label: string; readonly scope: UsageRecordScope; readonly acc: MutableAccumulator }
  >,
  grandTokens: number,
  grandCost: number,
): UsageAccountBreakdownRow[] {
  return [...accountMap.values()]
    .map(({ provider, accountId, label, scope, acc }) => {
      const totalTokens = accTotalTokens(acc);
      return {
        provider,
        accountId,
        label,
        scope,
        sessions: acc.sessions.size,
        records: acc.records,
        inputTokens: acc.inputTokens,
        cacheReadTokens: acc.cacheReadTokens,
        cacheCreationTokens: acc.cacheCreationTokens,
        outputTokens: acc.outputTokens,
        totalTokens,
        tokenShare: grandTokens > 0 ? totalTokens / grandTokens : 0,
        cacheHitRate: accCacheHitRate(acc),
        costUsd: roundUsd(acc.costUsd),
        costShare: grandCost > 0 ? acc.costUsd / grandCost : 0,
      };
    })
    .sort((a, b) => b.totalTokens - a.totalTokens || a.label.localeCompare(b.label));
}

function finalizeDays(
  dayMap: ReadonlyMap<string, MutableAccumulator>,
  grandTokens: number,
  grandCost: number,
): UsageDailyBreakdownRow[] {
  return [...dayMap.entries()]
    .map(([day, acc]) => {
      const totalTokens = accTotalTokens(acc);
      return {
        day,
        sessions: acc.sessions.size,
        records: acc.records,
        inputTokens: acc.inputTokens,
        cacheReadTokens: acc.cacheReadTokens,
        cacheCreationTokens: acc.cacheCreationTokens,
        outputTokens: acc.outputTokens,
        totalTokens,
        tokenShare: grandTokens > 0 ? totalTokens / grandTokens : 0,
        cacheHitRate: accCacheHitRate(acc),
        costUsd: roundUsd(acc.costUsd),
        costShare: grandCost > 0 ? acc.costUsd / grandCost : 0,
      };
    })
    .sort((a, b) => b.day.localeCompare(a.day));
}

interface AggregationState {
  readonly totalAcc: MutableAccumulator;
  readonly providerMap: Map<UsageProviderId, MutableAccumulator>;
  readonly modelMap: Map<string, { readonly provider: UsageProviderId; readonly model: string; readonly acc: MutableAccumulator }>;
  readonly accountMap: Map<
    string,
    { readonly provider: UsageProviderId; readonly accountId: string; readonly label: string; readonly scope: UsageRecordScope; readonly acc: MutableAccumulator }
  >;
  readonly dayBreakdownMap: Map<string, MutableAccumulator>;
  readonly seriesMap: Map<string, Record<UsageProviderId, { tokens: number; costUsd: number }>>;
  readonly allDayTotals: Map<string, { tokens: number; costUsd: number }>;
  readonly activeDays: Set<string>;
  readonly partnerTracker: PartnerAggregationTracker;
  todayTokens: number;
  todayCostUsd: number;
  earliestInWindowDay: string | null;
}

function recordSeriesContribution(
  state: AggregationState,
  bounds: WindowBounds,
  day: string,
  record: RawUsageRecord,
  tokens: number,
  costUsd: number,
): void {
  const bucketKey =
    bounds.resolution === 'hour' && bounds.sinceTimeMs !== null
      ? new Date(bounds.sinceTimeMs + Math.floor((record.timestampMs - bounds.sinceTimeMs) / HOUR_MS) * HOUR_MS).toISOString()
      : day;
  let slot = state.seriesMap.get(bucketKey);
  if (!slot) {
    slot = { agy: { tokens: 0, costUsd: 0 }, 'claude-code': { tokens: 0, costUsd: 0 } };
    state.seriesMap.set(bucketKey, slot);
  }
  slot[record.provider].tokens += tokens;
  slot[record.provider].costUsd += costUsd;
}

function getOrCreateAccumulator<K>(map: Map<K, MutableAccumulator>, key: K): MutableAccumulator {
  let acc = map.get(key);
  if (!acc) {
    acc = createAccumulator();
    map.set(key, acc);
  }
  return acc;
}

function accumulateWindowRecord(
  state: AggregationState,
  bounds: WindowBounds,
  day: string,
  record: RawUsageRecord,
  costUsd: number,
  cacheSavingsUsd: number,
  unpricedTokens: number,
): void {
  if (state.earliestInWindowDay === null || day < state.earliestInWindowDay) {
    state.earliestInWindowDay = day;
  }
  addToAccumulator(state.totalAcc, record, costUsd, cacheSavingsUsd, unpricedTokens);
  addToAccumulator(getOrCreateAccumulator(state.providerMap, record.provider), record, costUsd, cacheSavingsUsd, unpricedTokens);
  addToAccumulator(getOrCreateAccumulator(state.dayBreakdownMap, day), record, costUsd, cacheSavingsUsd, unpricedTokens);

  const modelKey = `${record.provider}\u0000${record.model}`;
  let modelEntry = state.modelMap.get(modelKey);
  if (!modelEntry) {
    modelEntry = { provider: record.provider, model: record.model, acc: createAccumulator() };
    state.modelMap.set(modelKey, modelEntry);
  }
  addToAccumulator(modelEntry.acc, record, costUsd, cacheSavingsUsd, unpricedTokens);

  const accountKey = `${record.provider}\u0000${record.scope}\u0000${record.accountId}`;
  let accountEntry = state.accountMap.get(accountKey);
  if (!accountEntry) {
    accountEntry = { provider: record.provider, accountId: record.accountId, label: record.accountLabel, scope: record.scope, acc: createAccumulator() };
    state.accountMap.set(accountKey, accountEntry);
  }
  addToAccumulator(accountEntry.acc, record, costUsd, cacheSavingsUsd, unpricedTokens);
  state.partnerTracker.add(record, costUsd);
  recordSeriesContribution(state, bounds, day, record, recordTotalTokens(record), costUsd);
}

function createAggregationState(attribution: PartnerAttributionIndex): AggregationState {
  return {
    totalAcc: createAccumulator(),
    providerMap: new Map(),
    modelMap: new Map(),
    accountMap: new Map(),
    dayBreakdownMap: new Map(),
    seriesMap: new Map(),
    allDayTotals: new Map(),
    activeDays: new Set(),
    partnerTracker: createPartnerAggregationTracker(attribution),
    todayTokens: 0,
    todayCostUsd: 0,
    earliestInWindowDay: null,
  };
}

function finalizeTotals(state: AggregationState, grandTokens: number, grandCost: number): UsageSummarySnapshot['totals'] {
  return {
    totalTokens: grandTokens,
    inputTokens: state.totalAcc.inputTokens,
    cacheReadTokens: state.totalAcc.cacheReadTokens,
    cacheCreationTokens: state.totalAcc.cacheCreationTokens,
    outputTokens: state.totalAcc.outputTokens,
    reasoningTokens: state.totalAcc.reasoningTokens,
    unpricedTokens: state.totalAcc.unpricedTokens,
    sessions: state.totalAcc.sessions.size,
    records: state.totalAcc.records,
    costUsd: roundUsd(grandCost),
    cacheSavingsUsd: roundUsd(state.totalAcc.cacheSavingsUsd),
    cacheHitRate: accCacheHitRate(state.totalAcc),
    todayTokens: state.todayTokens,
    todayCostUsd: roundUsd(state.todayCostUsd),
  };
}

function ingestRecordIntoState(
  state: AggregationState,
  record: RawUsageRecord,
  day: string,
  bounds: WindowBounds,
): void {
  const tokens = recordTotalTokens(record);
  const priced = priceUsageRecord(record);
  if (tokens > 0) {
    state.activeDays.add(day);
    const dayEntry = state.allDayTotals.get(day) ?? { tokens: 0, costUsd: 0 };
    dayEntry.tokens += tokens;
    dayEntry.costUsd += priced.costUsd;
    state.allDayTotals.set(day, dayEntry);
  }
  if (day === bounds.todayDay) {
    state.todayTokens += tokens;
    state.todayCostUsd += priced.costUsd;
  }
  if (isRecordInWindow(record, day, bounds)) {
    accumulateWindowRecord(state, bounds, day, record, priced.costUsd, priced.cacheSavingsUsd, priced.unpricedTokens);
  }
}

export function aggregateUsageSummary(
  rawRecords: readonly RawUsageRecord[],
  query: UsageSummaryQuery,
  scanStats: UsageScanStats,
  attribution: PartnerAttributionIndex = createEmptyPartnerAttributionIndex(),
): UsageSummarySnapshot {
  const nowMs = query.nowMs ?? Date.now();
  const timeZone = resolveValidTimeZone(query.timeZone);
  const bounds = buildWindowBounds(query.window, timeZone, nowMs);
  const toDay = makeDayFormatter(timeZone);
  const state = createAggregationState(attribution);

  for (const record of deduplicateRecords(rawRecords, query)) {
    const day = toDay(record.timestampMs);
    if (day !== null) ingestRecordIntoState(state, record, day, bounds);
  }

  const grandTokens = accTotalTokens(state.totalAcc);
  const grandCost = state.totalAcc.costUsd;
  const partnerSummary = state.partnerTracker.finalize(grandTokens, grandCost);
  return {
    generatedAt: new Date(nowMs).toISOString(),
    timeZone,
    todayDay: bounds.todayDay,
    window: query.window,
    scope: query.scope,
    providerFilter: query.provider,
    resolution: bounds.resolution,
    totals: finalizeTotals(state, grandTokens, grandCost),
    subagentTotals: partnerSummary.subagentTotals,
    streak: computeActivityStreak(state.activeDays, bounds.todayDay),
    providers: finalizeProviders(state.providerMap, grandTokens, grandCost),
    series: buildSeriesPoints(bounds, state.seriesMap, state.earliestInWindowDay),
    heatmap: buildHeatmapCells(state.allDayTotals, bounds.todayDay),
    partners: partnerSummary.partners,
    models: finalizeModels(state.modelMap, grandTokens, grandCost),
    accounts: finalizeAccounts(state.accountMap, grandTokens, grandCost),
    days: finalizeDays(state.dayBreakdownMap, grandTokens, grandCost),
    scanStats,
  };
}
