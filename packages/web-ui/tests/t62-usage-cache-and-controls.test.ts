/**
 * Purpose: Track T62 frontend unit test suite for Settings「使用情况」cache-first snapshot persistence and manual refresh controls.
 * Context: Verifies usageSummaryCache LRU eviction, filter preferences persistence, quota failure tolerance, and UsageSettingsSection SSR/cache-hit/refresh semantics.
 * Exports/Usage: Run via `node --test packages/web-ui/tests/t62-usage-cache-and-controls.test.ts`.
 * Prerequisites: Node >= 22.18.0, node:test, node:assert/strict, typescript, react, react-dom/server.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import {
  buildUsageCacheKey,
  clearUsageSummaryCache,
  DEFAULT_USAGE_FILTER_PREFS,
  formatCachedTimeLabel,
  MAX_CACHED_USAGE_ENTRIES,
  readCachedUsageSummary,
  readUsageFilterPrefs,
  resetUsageMemoryCache,
  resolveUsageSummaryCacheFirst,
  USAGE_FILTER_PREFS_KEY,
  USAGE_SUMMARY_CACHE_KEY,
  writeCachedUsageSummary,
  writeUsageFilterPrefs,
} from '../src/features/settings/usage/usageSummaryCache.ts';
import { daemonStore } from '../src/store/daemonStore.ts';
import type { UsageSummaryQueryParams, UsageSummarySnapshot, UsageWindow } from '../src/types/index.ts';

let tsxHooksRegistered = false;
function ensureTsxHooks(): void {
  if (tsxHooksRegistered) return;
  tsxHooksRegistered = true;
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier.endsWith('.css')) return { url: 'stub:css', shortCircuit: true };
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (url === 'stub:css') return { format: 'module', source: 'export default {};', shortCircuit: true };
      if (url.startsWith('file://') && url.endsWith('.tsx')) {
        const source = fs.readFileSync(fileURLToPath(url), 'utf8');
        const out = ts.transpileModule(source, {
          compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
          fileName: fileURLToPath(url),
        });
        return { format: 'module', source: out.outputText, shortCircuit: true };
      }
      return nextLoad(url, context);
    },
  });
}

class MemoryStorage implements Storage {
  readonly #map = new Map<string, string>();
  readonly #maxBytes?: number;
  setCalls = 0;

  constructor(maxBytes?: number) {
    this.#maxBytes = maxBytes;
  }

  get length(): number {
    return this.#map.size;
  }

  clear(): void {
    this.#map.clear();
  }

  getItem(key: string): string | null {
    return this.#map.get(key) ?? null;
  }

  key(index: number): string | null {
    return [...this.#map.keys()][index] ?? null;
  }

  removeItem(key: string): void {
    this.#map.delete(key);
  }

  setItem(key: string, value: string): void {
    this.setCalls += 1;
    if (this.#maxBytes !== undefined && value.length > this.#maxBytes) {
      const err = new Error('QuotaExceededError');
      err.name = 'QuotaExceededError';
      throw err;
    }
    this.#map.set(key, value);
  }
}

const originalLocalStorageDesc = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
const originalFetch = globalThis.fetch;

function installMockStorage(storage: Storage | undefined): void {
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    writable: true,
    value: storage,
  });
}

function restoreGlobals(): void {
  clearUsageSummaryCache();
  if (originalLocalStorageDesc) {
    Object.defineProperty(globalThis, 'localStorage', originalLocalStorageDesc);
  } else {
    delete (globalThis as { localStorage?: unknown }).localStorage;
  }
  globalThis.fetch = originalFetch;
}

afterEach(() => {
  restoreGlobals();
});

function makeSnapshot(totalTokens: number, window: UsageWindow = '30d', scannedFiles = 12): UsageSummarySnapshot {
  const startUtc = Date.UTC(2026, 6, 22);
  const heatmap = Array.from({ length: 140 }, (_, i) => ({
    day: new Date(startUtc + i * 86_400_000).toISOString().slice(0, 10),
    tokens: i === 139 ? totalTokens : 0,
    costUsd: i === 139 ? 1.5 : 0,
    level: (i === 139 && totalTokens > 0 ? 3 : 0) as 0 | 1 | 2 | 3 | 4,
  }));
  return {
    generatedAt: '2026-12-08T14:20:00.000Z',
    timeZone: 'UTC',
    todayDay: '2026-12-08',
    window,
    scope: 'all',
    providerFilter: 'all',
    resolution: 'day',
    totals: {
      totalTokens,
      inputTokens: Math.round(totalTokens * 0.2),
      cacheReadTokens: Math.round(totalTokens * 0.6),
      cacheCreationTokens: Math.round(totalTokens * 0.1),
      outputTokens: Math.round(totalTokens * 0.1),
      reasoningTokens: 0,
      unpricedTokens: 0,
      sessions: 5,
      records: 24,
      costUsd: 4.5,
      cacheSavingsUsd: 1.2,
      cacheHitRate: 0.75,
      todayTokens: totalTokens,
      todayCostUsd: 4.5,
    },
    subagentTotals: {
      directTokens: totalTokens,
      subagentTokens: 0,
      directCostUsd: 4.5,
      subagentCostUsd: 0,
      directSessions: 5,
      subagentSessions: 0,
      subagentTokenShare: 0,
    },
    streak: { currentDays: 3, longestDays: 7 },
    providers: [
      {
        provider: 'agy',
        label: 'Antigravity',
        totalTokens,
        tokenShare: 1,
        inputTokens: Math.round(totalTokens * 0.2),
        cacheReadTokens: Math.round(totalTokens * 0.6),
        cacheCreationTokens: Math.round(totalTokens * 0.1),
        outputTokens: Math.round(totalTokens * 0.1),
        costUsd: 4.5,
        costShare: 1,
        cacheSavingsUsd: 1.2,
        cacheHitRate: 0.75,
        sessions: 5,
        records: 24,
      },
    ],
    series: [
      {
        key: '2026-12-08',
        label: '12-08',
        totalTokens,
        costUsd: 4.5,
        byProvider: {
          agy: { tokens: totalTokens, costUsd: 4.5 },
          'claude-code': { tokens: 0, costUsd: 0 },
        },
      },
    ],
    heatmap,
    partners: [],
    models: [],
    accounts: [],
    days: [],
    scanStats: { scannedFiles, cacheHits: scannedFiles, rescannedFiles: 0, skippedFiles: 0, durationMs: 6.4 },
  };
}

describe('T62 Part A: usageSummaryCache dual-layer LRU & filter preferences', () => {
  it('stores and hydrates snapshots by normalized (baseUrl, window, scope, provider) and enforces 8-entry LRU eviction', () => {
    const storage = new MemoryStorage();
    installMockStorage(storage);

    const k1 = buildUsageCacheKey({ baseUrl: 'http://127.0.0.1:4310/', window: '30d', scope: 'all', provider: 'all' });
    const k1Dup = buildUsageCacheKey({ baseUrl: 'http://127.0.0.1:4310', window: '30d', scope: 'all', provider: 'all' });
    assert.equal(k1, k1Dup);
    assert.equal(k1, 'http://127.0.0.1:4310|30d|all|all');

    // Fill 8 entries (k0..k7)
    const keys: string[] = [];
    for (let i = 0; i < MAX_CACHED_USAGE_ENTRIES; i += 1) {
      const key = `http://127.0.0.1:431${i}|30d|all|all`;
      keys.push(key);
      writeCachedUsageSummary(key, makeSnapshot((i + 1) * 1000), 1_700_000_000_000 + i * 1000);
    }

    // Touch keys[0] so it becomes MRU; keys[1] becomes the LRU victim
    const promoted = readCachedUsageSummary(keys[0]!);
    assert.equal(promoted?.summary.totals.totalTokens, 1000);

    // Insert 9th entry -> must evict keys[1], keeping keys[0] and keys[2..7] + new entry
    const ninthKey = 'http://127.0.0.1:4399|7d|mbot|agy';
    writeCachedUsageSummary(ninthKey, makeSnapshot(99_000, '7d'), 1_700_000_099_000);

    assert.equal(readCachedUsageSummary(keys[1]!), null, 'Least-recently-used entry should be evicted');
    assert.equal(readCachedUsageSummary(keys[0]!)?.summary.totals.totalTokens, 1000);
    assert.equal(readCachedUsageSummary(ninthKey)?.summary.totals.totalTokens, 99_000);

    // Cold reload simulation: clear memory Map only and verify localStorage hydration
    resetUsageMemoryCache();
    const hydrated = readCachedUsageSummary(ninthKey);
    assert.equal(hydrated?.summary.totals.totalTokens, 99_000);
    assert.equal(hydrated?.cachedAt, 1_700_000_099_000);

    clearUsageSummaryCache();
    assert.equal(storage.getItem(USAGE_SUMMARY_CACHE_KEY), null);
    assert.equal(readCachedUsageSummary(ninthKey), null);
  });

  it('persists filter preferences safely, validates enums, and recovers from corrupt JSON or QuotaExceededError', () => {
    const storage = new MemoryStorage();
    installMockStorage(storage);

    assert.deepEqual(readUsageFilterPrefs(), DEFAULT_USAGE_FILTER_PREFS);

    writeUsageFilterPrefs({ window: '7d', metric: 'cost', scope: 'mbot', provider: 'agy' });
    assert.deepEqual(readUsageFilterPrefs(), { window: '7d', metric: 'cost', scope: 'mbot', provider: 'agy' });

    // Partial invalid enum values fall back per-field
    storage.setItem(USAGE_FILTER_PREFS_KEY, JSON.stringify({ window: '999d', metric: 'cost', scope: 'invalid', provider: 'claude-code' }));
    assert.deepEqual(readUsageFilterPrefs(), { window: '30d', metric: 'cost', scope: 'all', provider: 'claude-code' });

    // Corrupt JSON does not throw
    storage.setItem(USAGE_FILTER_PREFS_KEY, '{broken json');
    assert.deepEqual(readUsageFilterPrefs(), DEFAULT_USAGE_FILTER_PREFS);

    // Unavailable storage (SSR) never throws
    installMockStorage(undefined);
    assert.deepEqual(readUsageFilterPrefs(), DEFAULT_USAGE_FILTER_PREFS);
    assert.doesNotThrow(() => writeUsageFilterPrefs({ window: '24h', metric: 'tokens', scope: 'all', provider: 'all' }));

    // QuotaExceededError evicts oldest entries cleanly without throwing
    const singleEntryLen = JSON.stringify({
      version: 1,
      entries: [{ key: 'http://127.0.0.1:4310|30d|all|all', cachedAt: 1000, summary: makeSnapshot(5000) }],
    }).length;
    const tightStorage = new MemoryStorage(singleEntryLen + 64);
    installMockStorage(tightStorage);

    writeCachedUsageSummary('http://127.0.0.1:4310|24h|all|all', makeSnapshot(1000, '24h'), 1000);
    assert.doesNotThrow(() => {
      writeCachedUsageSummary('http://127.0.0.1:4310|30d|all|all', makeSnapshot(2000, '30d'), 2000);
    });
    resetUsageMemoryCache();
    assert.equal(readCachedUsageSummary('http://127.0.0.1:4310|30d|all|all')?.summary.totals.totalTokens, 2000);
    assert.equal(readCachedUsageSummary('http://127.0.0.1:4310|24h|all|all'), null);
  });
});

describe('T62 Part A: Cache-first loader & UsageSettingsSection rendering', () => {
  it('returns cached snapshot with 0 fetches on hit, fetches once on miss, and sends refresh=true only on manual refresh', async () => {
    const storage = new MemoryStorage();
    installMockStorage(storage);

    const calls: UsageSummaryQueryParams[] = [];
    let fetchCount = 0;
    const stubFetch = async (_baseUrl: string, params: UsageSummaryQueryParams): Promise<UsageSummarySnapshot> => {
      fetchCount += 1;
      calls.push(params);
      return makeSnapshot(fetchCount * 10_000, params.window, 10 + fetchCount);
    };

    const query30d = { baseUrl: 'http://127.0.0.1:4310', window: '30d' as const, scope: 'all' as const, provider: 'all' as const };
    const query7d = { baseUrl: 'http://127.0.0.1:4310', window: '7d' as const, scope: 'all' as const, provider: 'all' as const };

    // 1. Cold miss -> fetches once with refresh: false
    const missResult = await resolveUsageSummaryCacheFirst(query30d, { fetchImpl: stubFetch, now: 1_700_000_100_000 });
    assert.equal(missResult.fromCache, false);
    assert.equal(missResult.fetched, true);
    assert.equal(fetchCount, 1);
    assert.equal(calls[0]?.refresh, false);
    assert.equal(missResult.entry.summary.totals.totalTokens, 10_000);

    // 2. Subsequent revisit -> cache hit with 0 fetches
    const hitResult = await resolveUsageSummaryCacheFirst(query30d, { fetchImpl: stubFetch });
    assert.equal(hitResult.fromCache, true);
    assert.equal(hitResult.fetched, false);
    assert.equal(fetchCount, 1);
    assert.equal(hitResult.entry.summary.totals.totalTokens, 10_000);

    // 3. Switch to uncached 7d -> fetches once with refresh: false
    const miss7d = await resolveUsageSummaryCacheFirst(query7d, { fetchImpl: stubFetch, now: 1_700_000_200_000 });
    assert.equal(miss7d.fromCache, false);
    assert.equal(fetchCount, 2);
    assert.equal(calls[1]?.refresh, false);
    assert.equal(calls[1]?.window, '7d');

    // 4. Switch back to 30d -> 0 fetches (cache hit)
    const back30d = await resolveUsageSummaryCacheFirst(query30d, { fetchImpl: stubFetch });
    assert.equal(back30d.fromCache, true);
    assert.equal(fetchCount, 2);

    // 5. Explicit manual refresh -> fetches with refresh: true and updates cache
    const refreshed = await resolveUsageSummaryCacheFirst(query30d, { forceRefresh: true, fetchImpl: stubFetch, now: 1_700_000_300_000 });
    assert.equal(refreshed.fromCache, false);
    assert.equal(refreshed.fetched, true);
    assert.equal(fetchCount, 3);
    assert.equal(calls[2]?.refresh, true);
    assert.equal(refreshed.entry.summary.totals.totalTokens, 30_000);
    assert.equal(readCachedUsageSummary(buildUsageCacheKey(query30d))?.summary.totals.totalTokens, 30_000);
  });

  it('renders cached snapshot synchronously with 0 skeleton and 0 fetches on cache hit, and skeleton on cache miss', async () => {
    ensureTsxHooks();
    const storage = new MemoryStorage();
    installMockStorage(storage);

    let networkCalls = 0;
    globalThis.fetch = (async () => {
      networkCalls += 1;
      throw new Error('Unexpected network fetch during cache-hit render');
    }) as typeof globalThis.fetch;

    const React = await import('react');
    const { renderToStaticMarkup } = await import('react-dom/server');
    const { UsageSettingsSection } = await import('../src/features/settings/usage/UsageSettingsSection.tsx');

    const baseUrl = daemonStore.getState().daemonBaseUrl;

    // 1. Cache miss -> renders loading skeleton without throwing
    const missHtml = renderToStaticMarkup(React.createElement(UsageSettingsSection));
    assert.ok(missHtml.includes('data-testid="usage-loading-skeleton"'));
    assert.equal(networkCalls, 0);

    // 2. Warm cache -> renders dashboard immediately (0 skeleton, 0 fetch, cached freshness status)
    const cachedAt = new Date(2026, 11, 8, 9, 5).getTime();
    const cacheKey = buildUsageCacheKey({ baseUrl, window: '30d', scope: 'all', provider: 'all' });
    writeCachedUsageSummary(cacheKey, makeSnapshot(1_230_000, '30d', 22), cachedAt);

    const hitHtml = renderToStaticMarkup(React.createElement(UsageSettingsSection));
    assert.equal(hitHtml.includes('data-testid="usage-loading-skeleton"'), false);
    assert.ok(hitHtml.includes('data-testid="usage-kpi-strip"'));
    assert.ok(hitHtml.includes('data-testid="usage-refresh-btn"'));
    assert.ok(hitHtml.includes('data-testid="usage-freshness-status"'));
    assert.ok(hitHtml.includes(`缓存快照 · 更新于 ${formatCachedTimeLabel(cachedAt)} · 点击刷新重新扫描`));
    assert.ok(hitHtml.includes('1.23M'));
    assert.equal(networkCalls, 0);

    // 3. initialSummary test override -> renders fresh status & never triggers fetch
    const injectedHtml = renderToStaticMarkup(
      React.createElement(UsageSettingsSection, { initialSummary: makeSnapshot(450_000, '30d', 15) }),
    );
    assert.ok(injectedHtml.includes('刚刚刷新 · 已扫描 15 个会话文件'));
    assert.equal(networkCalls, 0);
  });
});
