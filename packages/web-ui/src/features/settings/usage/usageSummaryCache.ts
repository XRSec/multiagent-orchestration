/**
 * Purpose: Dual-layer (in-memory Map + localStorage) LRU snapshot cache and filter preferences for Settings「使用情况」.
 * Context: Enables 0ms cache-first rendering on tab revisit/filter switch with explicit manual refresh and quota-safe persistence.
 * Exports/Usage: Export cache keys, read/write/clear helpers, filter prefs helpers, and resolveUsageSummaryCacheFirst.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true), ../../../api/daemonClient.ts, ../../../api/usageAnalyticsClient.ts.
 */
import { normalizeBaseUrl } from '../../../api/daemonClient.ts';
import { fetchUsageSummary } from '../../../api/usageAnalyticsClient.ts';
import type {
  UsageMetricMode,
  UsageProviderFilter,
  UsageScope,
  UsageSummarySnapshot,
  UsageWindow,
} from '../../../types/index.ts';

export const USAGE_SUMMARY_CACHE_KEY = 'mbot.usageSummaryCache.v1';
export const USAGE_FILTER_PREFS_KEY = 'mbot.usageFilterPrefs.v1';
export const MAX_CACHED_USAGE_ENTRIES = 8;

export interface CachedUsageEntry {
  readonly key: string;
  readonly cachedAt: number;
  readonly summary: UsageSummarySnapshot;
}

export interface UsageFilterPrefs {
  readonly window: UsageWindow;
  readonly metric: UsageMetricMode;
  readonly scope: UsageScope;
  readonly provider: UsageProviderFilter;
}

export interface UsageCacheKeyInput {
  readonly baseUrl: string;
  readonly window: UsageWindow;
  readonly scope: UsageScope;
  readonly provider: UsageProviderFilter;
}

export interface UsageSummaryLoadOptions {
  readonly forceRefresh?: boolean;
  readonly fetchImpl?: typeof fetchUsageSummary;
  readonly now?: number;
}

export interface UsageSummaryLoadResult {
  readonly entry: CachedUsageEntry;
  readonly fromCache: boolean;
  readonly fetched: boolean;
}

interface StoredUsageCachePayload {
  readonly version: 1;
  readonly entries: readonly CachedUsageEntry[];
}

export const DEFAULT_USAGE_FILTER_PREFS: UsageFilterPrefs = {
  window: '30d',
  metric: 'tokens',
  scope: 'all',
  provider: 'all',
};

const VALID_WINDOWS = new Set<UsageWindow>(['24h', '7d', '30d', 'all']);
const VALID_METRICS = new Set<UsageMetricMode>(['tokens', 'cost']);
const VALID_SCOPES = new Set<UsageScope>(['all', 'mbot']);
const VALID_PROVIDERS = new Set<UsageProviderFilter>(['all', 'agy', 'claude-code']);

const memoryCache = new Map<string, CachedUsageEntry>();

function getSafeStorage(): Storage | null {
  try {
    if (typeof globalThis.localStorage === 'undefined') return null;
    return globalThis.localStorage;
  } catch {
    return null;
  }
}

function isValidCachedEntry(raw: unknown): raw is CachedUsageEntry {
  if (!raw || typeof raw !== 'object') return false;
  const candidate = raw as Partial<CachedUsageEntry>;
  return (
    typeof candidate.key === 'string' &&
    candidate.key.length > 0 &&
    typeof candidate.cachedAt === 'number' &&
    Number.isFinite(candidate.cachedAt) &&
    candidate.summary !== null &&
    typeof candidate.summary === 'object'
  );
}

function readStoredEntries(): CachedUsageEntry[] {
  const storage = getSafeStorage();
  if (!storage) return [];
  try {
    const raw = storage.getItem(USAGE_SUMMARY_CACHE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as Partial<StoredUsageCachePayload>;
    if (!Array.isArray(parsed.entries)) return [];
    return parsed.entries.filter(isValidCachedEntry).slice(-MAX_CACHED_USAGE_ENTRIES);
  } catch {
    return [];
  }
}

function trimMemoryCacheToLimit(): void {
  while (memoryCache.size > MAX_CACHED_USAGE_ENTRIES) {
    const oldestKey = memoryCache.keys().next().value;
    if (oldestKey === undefined) break;
    memoryCache.delete(oldestKey);
  }
}

function persistEntriesToStorage(entries: readonly CachedUsageEntry[]): void {
  const storage = getSafeStorage();
  if (!storage) return;
  const candidate = entries.slice(-MAX_CACHED_USAGE_ENTRIES);
  while (candidate.length > 0) {
    try {
      const payload: StoredUsageCachePayload = { version: 1, entries: candidate };
      storage.setItem(USAGE_SUMMARY_CACHE_KEY, JSON.stringify(payload));
      return;
    } catch {
      candidate.shift();
    }
  }
}

function promoteEntry(key: string, entry: CachedUsageEntry): CachedUsageEntry {
  memoryCache.delete(key);
  memoryCache.set(key, entry);
  trimMemoryCacheToLimit();
  return entry;
}

export function buildUsageCacheKey(input: UsageCacheKeyInput): string {
  const normalizedBase = normalizeBaseUrl(input.baseUrl);
  return `${normalizedBase}|${input.window}|${input.scope}|${input.provider}`;
}

export function readCachedUsageSummary(key: string): CachedUsageEntry | null {
  const memHit = memoryCache.get(key);
  if (memHit) {
    const promoted = promoteEntry(key, memHit);
    persistEntriesToStorage([...memoryCache.values()]);
    return promoted;
  }
  const stored = readStoredEntries();
  if (stored.length === 0) return null;
  for (const entry of stored) {
    if (!memoryCache.has(entry.key)) memoryCache.set(entry.key, entry);
  }
  trimMemoryCacheToLimit();
  const hydratedHit = memoryCache.get(key);
  if (!hydratedHit) return null;
  const promoted = promoteEntry(key, hydratedHit);
  persistEntriesToStorage([...memoryCache.values()]);
  return promoted;
}

export function writeCachedUsageSummary(
  key: string,
  summary: UsageSummarySnapshot,
  now?: number,
): CachedUsageEntry {
  if (memoryCache.size === 0) {
    for (const stored of readStoredEntries()) {
      memoryCache.set(stored.key, stored);
    }
  }
  const entry: CachedUsageEntry = { key, cachedAt: now ?? Date.now(), summary };
  promoteEntry(key, entry);
  persistEntriesToStorage([...memoryCache.values()]);
  return entry;
}

export function clearUsageSummaryCache(): void {
  memoryCache.clear();
  const storage = getSafeStorage();
  if (!storage) return;
  try {
    storage.removeItem(USAGE_SUMMARY_CACHE_KEY);
  } catch {
    // Ignore storage unavailability
  }
}

export function resetUsageMemoryCache(): void {
  memoryCache.clear();
}

export function readUsageFilterPrefs(): UsageFilterPrefs {
  const storage = getSafeStorage();
  if (!storage) return DEFAULT_USAGE_FILTER_PREFS;
  try {
    const raw = storage.getItem(USAGE_FILTER_PREFS_KEY);
    if (!raw) return DEFAULT_USAGE_FILTER_PREFS;
    const parsed = JSON.parse(raw) as Partial<Record<keyof UsageFilterPrefs, unknown>>;
    return {
      window: VALID_WINDOWS.has(parsed.window as UsageWindow)
        ? (parsed.window as UsageWindow)
        : DEFAULT_USAGE_FILTER_PREFS.window,
      metric: VALID_METRICS.has(parsed.metric as UsageMetricMode)
        ? (parsed.metric as UsageMetricMode)
        : DEFAULT_USAGE_FILTER_PREFS.metric,
      scope: VALID_SCOPES.has(parsed.scope as UsageScope)
        ? (parsed.scope as UsageScope)
        : DEFAULT_USAGE_FILTER_PREFS.scope,
      provider: VALID_PROVIDERS.has(parsed.provider as UsageProviderFilter)
        ? (parsed.provider as UsageProviderFilter)
        : DEFAULT_USAGE_FILTER_PREFS.provider,
    };
  } catch {
    return DEFAULT_USAGE_FILTER_PREFS;
  }
}

export function writeUsageFilterPrefs(prefs: UsageFilterPrefs): void {
  const storage = getSafeStorage();
  if (!storage) return;
  try {
    storage.setItem(USAGE_FILTER_PREFS_KEY, JSON.stringify(prefs));
  } catch {
    // Ignore storage quota or unavailability errors
  }
}

export function formatCachedTimeLabel(cachedAt: number): string {
  const dt = new Date(cachedAt);
  if (Number.isNaN(dt.getTime())) return '--:--';
  const hh = String(dt.getHours()).padStart(2, '0');
  const mm = String(dt.getMinutes()).padStart(2, '0');
  return `${hh}:${mm}`;
}

export async function resolveUsageSummaryCacheFirst(
  params: UsageCacheKeyInput,
  options?: UsageSummaryLoadOptions,
): Promise<UsageSummaryLoadResult> {
  const key = buildUsageCacheKey(params);
  const forceRefresh = options?.forceRefresh === true;
  if (!forceRefresh) {
    const cached = readCachedUsageSummary(key);
    if (cached) {
      return { entry: cached, fromCache: true, fetched: false };
    }
  }
  const fetcher = options?.fetchImpl ?? fetchUsageSummary;
  const summary = await fetcher(params.baseUrl, {
    window: params.window,
    scope: params.scope,
    provider: params.provider,
    refresh: forceRefresh,
  });
  const entry = writeCachedUsageSummary(key, summary, options?.now);
  return { entry, fromCache: false, fetched: true };
}
