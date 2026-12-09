/**
 * Purpose: Partner and subagent usage aggregation tracker producing UsagePartnerBreakdownRow[] and UsageSubagentTotalsSummary.
 * Context: Companion module to usage-partner-attribution.ts keeping file sizes and function complexity well within repository budgets.
 * Exports/Usage: Export PartnerAggregationTracker and createPartnerAggregationTracker from './usage-partner-tracker.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true), ./types.ts, ./usage-partner-attribution.ts.
 */
import type {
  RawUsageRecord,
  UsagePartnerBreakdownRow,
  UsagePartnerSubagentRow,
  UsageSubagentKind,
  UsageSubagentTotalsSummary,
} from './types.ts';
import type { PartnerAttributionIndex, ResolvedPartnerAttribution } from './usage-partner-attribution.ts';

interface TokenBucket {
  inputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  outputTokens: number;
  costUsd: number;
  records: number;
  sessions: Set<string>;
}

interface PartnerAccumulator {
  readonly partnerId: string;
  readonly partnerName: string;
  readonly isUnassigned: boolean;
  readonly total: TokenBucket;
  readonly direct: TokenBucket;
  readonly subagentTotal: TokenBucket;
  readonly subagents: Map<string, { readonly role: string; readonly kind: UsageSubagentKind; readonly bucket: TokenBucket }>;
}

export interface PartnerAggregationTracker {
  add(record: RawUsageRecord, costUsd: number): void;
  finalize(grandTokens: number, grandCost: number): {
    readonly partners: readonly UsagePartnerBreakdownRow[];
    readonly subagentTotals: UsageSubagentTotalsSummary;
  };
}

function roundUsd(value: number): number {
  return Math.round(value * 1e6) / 1e6;
}

function makeBucket(): TokenBucket {
  return { inputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0, outputTokens: 0, costUsd: 0, records: 0, sessions: new Set() };
}

function addBucket(bucket: TokenBucket, rec: RawUsageRecord, costUsd: number): void {
  bucket.inputTokens += rec.inputTokens;
  bucket.cacheReadTokens += rec.cacheReadTokens;
  bucket.cacheCreationTokens += rec.cacheCreationTokens;
  bucket.outputTokens += rec.outputTokens;
  bucket.costUsd += costUsd;
  bucket.records += 1;
  if (rec.sessionId) bucket.sessions.add(rec.sessionId);
}

function bucketTokens(b: TokenBucket): number {
  return b.inputTokens + b.cacheReadTokens + b.cacheCreationTokens + b.outputTokens;
}

function bucketCacheHitRate(b: TokenBucket): number {
  const denom = b.inputTokens + b.cacheReadTokens + b.cacheCreationTokens;
  return denom > 0 ? b.cacheReadTokens / denom : 0;
}

function getOrCreatePartnerAccumulator(
  map: Map<string, PartnerAccumulator>,
  attr: ResolvedPartnerAttribution,
): PartnerAccumulator {
  let entry = map.get(attr.partnerId);
  if (!entry) {
    entry = {
      partnerId: attr.partnerId,
      partnerName: attr.partnerName,
      isUnassigned: attr.isUnassigned,
      total: makeBucket(),
      direct: makeBucket(),
      subagentTotal: makeBucket(),
      subagents: new Map(),
    };
    map.set(attr.partnerId, entry);
  }
  return entry;
}

function recordSubagentUsage(
  entry: PartnerAccumulator,
  attr: ResolvedPartnerAttribution,
  record: RawUsageRecord,
  costUsd: number,
  globalSubagent: TokenBucket,
): void {
  addBucket(entry.subagentTotal, record, costUsd);
  addBucket(globalSubagent, record, costUsd);
  const kind: UsageSubagentKind = attr.subagentKind ?? 'native';
  const role = attr.subagentRole || 'subagent';
  const subKey = `${kind}\u0000${role}`;
  let subEntry = entry.subagents.get(subKey);
  if (!subEntry) {
    subEntry = { role, kind, bucket: makeBucket() };
    entry.subagents.set(subKey, subEntry);
  }
  addBucket(subEntry.bucket, record, costUsd);
}

function finalizePartnerSubagents(
  acc: PartnerAccumulator,
  partnerTokens: number,
  partnerCost: number,
): UsagePartnerSubagentRow[] {
  return [...acc.subagents.values()]
    .map(({ role, kind, bucket }) => {
      const totalTokens = bucketTokens(bucket);
      return {
        role,
        kind,
        sessions: bucket.sessions.size,
        records: bucket.records,
        inputTokens: bucket.inputTokens,
        cacheReadTokens: bucket.cacheReadTokens,
        cacheCreationTokens: bucket.cacheCreationTokens,
        outputTokens: bucket.outputTokens,
        totalTokens,
        tokenShare: partnerTokens > 0 ? totalTokens / partnerTokens : 0,
        cacheHitRate: bucketCacheHitRate(bucket),
        costUsd: roundUsd(bucket.costUsd),
        costShare: partnerCost > 0 ? bucket.costUsd / partnerCost : 0,
      };
    })
    .sort((a, b) => b.totalTokens - a.totalTokens || b.costUsd - a.costUsd || a.role.localeCompare(b.role));
}

function finalizePartnerRow(acc: PartnerAccumulator, grandTokens: number, grandCost: number): UsagePartnerBreakdownRow {
  const totalTokens = bucketTokens(acc.total);
  const directTokens = bucketTokens(acc.direct);
  const subagentTokens = bucketTokens(acc.subagentTotal);
  return {
    partnerId: acc.partnerId,
    partnerName: acc.partnerName,
    ...(acc.isUnassigned ? { isUnassigned: true } : {}),
    totalTokens,
    tokenShare: grandTokens > 0 ? totalTokens / grandTokens : 0,
    costUsd: roundUsd(acc.total.costUsd),
    costShare: grandCost > 0 ? acc.total.costUsd / grandCost : 0,
    cacheHitRate: bucketCacheHitRate(acc.total),
    sessions: acc.total.sessions.size,
    records: acc.total.records,
    inputTokens: acc.total.inputTokens,
    cacheReadTokens: acc.total.cacheReadTokens,
    cacheCreationTokens: acc.total.cacheCreationTokens,
    outputTokens: acc.total.outputTokens,
    directTokens,
    directCostUsd: roundUsd(acc.direct.costUsd),
    directSessions: acc.direct.sessions.size,
    subagentTokens,
    subagentCostUsd: roundUsd(acc.subagentTotal.costUsd),
    subagentSessions: acc.subagentTotal.sessions.size,
    subagentTokenShare: totalTokens > 0 ? subagentTokens / totalTokens : 0,
    subagents: finalizePartnerSubagents(acc, totalTokens, acc.total.costUsd),
  };
}

export function createPartnerAggregationTracker(index: PartnerAttributionIndex): PartnerAggregationTracker {
  const partnerMap = new Map<string, PartnerAccumulator>();
  const globalDirect = makeBucket();
  const globalSubagent = makeBucket();

  return {
    add(record: RawUsageRecord, costUsd: number): void {
      const attr = index.resolve(record);
      const entry = getOrCreatePartnerAccumulator(partnerMap, attr);
      addBucket(entry.total, record, costUsd);
      if (attr.isSubagent) {
        recordSubagentUsage(entry, attr, record, costUsd, globalSubagent);
      } else {
        addBucket(entry.direct, record, costUsd);
        addBucket(globalDirect, record, costUsd);
      }
    },
    finalize(grandTokens: number, grandCost: number) {
      const partners = [...partnerMap.values()]
        .map((acc) => finalizePartnerRow(acc, grandTokens, grandCost))
        .sort((a, b) => b.totalTokens - a.totalTokens || b.costUsd - a.costUsd || a.partnerName.localeCompare(b.partnerName));
      const directTokens = bucketTokens(globalDirect);
      const subagentTokens = bucketTokens(globalSubagent);
      const total = directTokens + subagentTokens;
      return {
        partners,
        subagentTotals: {
          directTokens,
          subagentTokens,
          directCostUsd: roundUsd(globalDirect.costUsd),
          subagentCostUsd: roundUsd(globalSubagent.costUsd),
          directSessions: globalDirect.sessions.size,
          subagentSessions: globalSubagent.sessions.size,
          subagentTokenShare: total > 0 ? subagentTokens / total : 0,
        },
      };
    },
  };
}
