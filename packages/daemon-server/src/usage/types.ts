/**
 * Purpose: Frozen domain and wire contracts for the Track T58 Token Usage Analytics subsystem.
 * Context: Shared across AGY/Claude readers, scan cache, aggregator, pricing engine, and GET /api/usage/summary route.
 * Exports/Usage: Import types and constants from './types.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true).
 */

export type UsageWindow = '24h' | '7d' | '30d' | 'all';
export type UsageScope = 'all' | 'mbot';
export type UsageRecordScope = 'mbot' | 'global';
export type UsageProviderId = 'agy' | 'claude-code';
export type UsageProviderFilter = 'all' | UsageProviderId;
export type UsageSubagentKind = 'native' | 'managed';

export interface RawUsageRecord {
  readonly provider: UsageProviderId;
  readonly scope: UsageRecordScope;
  readonly accountId: string;
  readonly accountLabel: string;
  readonly sessionId: string;
  readonly parentSessionId?: string;
  readonly isNativeSubagent?: boolean;
  readonly subagentRoleHint?: string;
  readonly timestampMs: number;
  readonly model: string;
  readonly rateModel?: string;
  readonly speed?: string;
  readonly inputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheCreationTokens: number;
  readonly cacheCreation1hTokens?: number;
  readonly outputTokens: number;
  readonly reasoningTokens: number;
  readonly reportedCostUsd: number | null;
  readonly dedupeKey: string | null;
}

export interface UsageSourceFile {
  readonly provider: UsageProviderId;
  readonly scope: UsageRecordScope;
  readonly accountId: string;
  readonly accountLabel: string;
  readonly filePath: string;
}

export interface UsageSourceRoots {
  readonly stateDir?: string;
  readonly daemonDbPath?: string;
  readonly agyManagedAccountsDir?: string;
  readonly agyGlobalDirs?: readonly string[];
  readonly agySummaryDbPaths?: readonly string[];
  readonly claudeManagedDirs?: readonly string[];
  readonly claudeGlobalProjectsDir?: string;
  readonly disableDiskCache?: boolean;
}

export interface UsageSummaryQuery {
  readonly window: UsageWindow;
  readonly scope: UsageScope;
  readonly provider: UsageProviderFilter;
  readonly refresh: boolean;
  readonly timeZone: string;
  readonly nowMs?: number;
}

export interface UsageTotalsSummary {
  readonly totalTokens: number;
  readonly inputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheCreationTokens: number;
  readonly outputTokens: number;
  readonly reasoningTokens: number;
  readonly unpricedTokens: number;
  readonly sessions: number;
  readonly records: number;
  readonly costUsd: number;
  readonly cacheSavingsUsd: number;
  readonly cacheHitRate: number;
  readonly todayTokens: number;
  readonly todayCostUsd: number;
}

export interface UsageStreakSummary {
  readonly currentDays: number;
  readonly longestDays: number;
}

export interface UsageProviderSummary {
  readonly provider: UsageProviderId;
  readonly label: string;
  readonly totalTokens: number;
  readonly tokenShare: number;
  readonly inputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheCreationTokens: number;
  readonly outputTokens: number;
  readonly costUsd: number;
  readonly costShare: number;
  readonly cacheSavingsUsd: number;
  readonly cacheHitRate: number;
  readonly sessions: number;
  readonly records: number;
}

export interface UsageSeriesPointProvider {
  readonly tokens: number;
  readonly costUsd: number;
}

export interface UsageSeriesPoint {
  readonly key: string;
  readonly label: string;
  readonly totalTokens: number;
  readonly costUsd: number;
  readonly byProvider: Readonly<Record<UsageProviderId, UsageSeriesPointProvider>>;
}

export interface UsageHeatmapCell {
  readonly day: string;
  readonly tokens: number;
  readonly costUsd: number;
  readonly level: 0 | 1 | 2 | 3 | 4;
}

export interface UsageModelBreakdownRow {
  readonly model: string;
  readonly provider: UsageProviderId;
  readonly sessions: number;
  readonly records: number;
  readonly inputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheCreationTokens: number;
  readonly outputTokens: number;
  readonly totalTokens: number;
  readonly tokenShare: number;
  readonly cacheHitRate: number;
  readonly costUsd: number;
  readonly costShare: number;
  readonly unpricedTokens: number;
}

export interface UsageAccountBreakdownRow {
  readonly provider: UsageProviderId;
  readonly accountId: string;
  readonly label: string;
  readonly scope: UsageRecordScope;
  readonly sessions: number;
  readonly records: number;
  readonly inputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheCreationTokens: number;
  readonly outputTokens: number;
  readonly totalTokens: number;
  readonly tokenShare: number;
  readonly cacheHitRate: number;
  readonly costUsd: number;
  readonly costShare: number;
}

export interface UsageDailyBreakdownRow {
  readonly day: string;
  readonly sessions: number;
  readonly records: number;
  readonly inputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheCreationTokens: number;
  readonly outputTokens: number;
  readonly totalTokens: number;
  readonly tokenShare: number;
  readonly cacheHitRate: number;
  readonly costUsd: number;
  readonly costShare: number;
}

export interface UsageSubagentTotalsSummary {
  readonly directTokens: number;
  readonly subagentTokens: number;
  readonly directCostUsd: number;
  readonly subagentCostUsd: number;
  readonly directSessions: number;
  readonly subagentSessions: number;
  readonly subagentTokenShare: number;
}

export interface UsagePartnerSubagentRow {
  readonly role: string;
  readonly kind: UsageSubagentKind;
  readonly sessions: number;
  readonly records: number;
  readonly inputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheCreationTokens: number;
  readonly outputTokens: number;
  readonly totalTokens: number;
  readonly tokenShare: number;
  readonly cacheHitRate: number;
  readonly costUsd: number;
  readonly costShare: number;
}

export interface UsagePartnerBreakdownRow {
  readonly partnerId: string;
  readonly partnerName: string;
  readonly isUnassigned?: boolean;
  readonly totalTokens: number;
  readonly tokenShare: number;
  readonly costUsd: number;
  readonly costShare: number;
  readonly cacheHitRate: number;
  readonly sessions: number;
  readonly records: number;
  readonly inputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheCreationTokens: number;
  readonly outputTokens: number;
  readonly directTokens: number;
  readonly directCostUsd: number;
  readonly directSessions: number;
  readonly subagentTokens: number;
  readonly subagentCostUsd: number;
  readonly subagentSessions: number;
  readonly subagentTokenShare: number;
  readonly subagents: readonly UsagePartnerSubagentRow[];
}

export interface UsageScanStats {
  readonly scannedFiles: number;
  readonly cacheHits: number;
  readonly rescannedFiles: number;
  readonly skippedFiles: number;
  readonly durationMs: number;
}

export interface UsageSummarySnapshot {
  readonly generatedAt: string;
  readonly timeZone: string;
  readonly todayDay: string;
  readonly window: UsageWindow;
  readonly scope: UsageScope;
  readonly providerFilter: UsageProviderFilter;
  readonly resolution: 'hour' | 'day';
  readonly totals: UsageTotalsSummary;
  readonly subagentTotals: UsageSubagentTotalsSummary;
  readonly streak: UsageStreakSummary;
  readonly providers: readonly UsageProviderSummary[];
  readonly series: readonly UsageSeriesPoint[];
  readonly heatmap: readonly UsageHeatmapCell[];
  readonly partners: readonly UsagePartnerBreakdownRow[];
  readonly models: readonly UsageModelBreakdownRow[];
  readonly accounts: readonly UsageAccountBreakdownRow[];
  readonly days: readonly UsageDailyBreakdownRow[];
  readonly scanStats: UsageScanStats;
}

export const PROVIDER_LABELS: Readonly<Record<UsageProviderId, string>> = {
  agy: 'Antigravity',
  'claude-code': 'Claude Code',
};
