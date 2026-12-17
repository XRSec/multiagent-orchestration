/**
 * Purpose: Settings Usage Token Usage Analytics Dashboard container with cache-first persistence, filter toolbar, and 5 unified blocks.
 * Context: Integrates Cindy KPI/heatmap cards with T3 Code stacked chart, share bar, switchable breakdown table, and T62 LRU snapshot caching.
 * Exports/Usage: Export UsageSettingsSection from './UsageSettingsSection.tsx' or './index.ts'.
 * Prerequisites: React 19, react-i18next, lucide-react, ../../../api/usageAnalyticsClient.ts, ../../../store/daemonStore.ts, ./usageSummaryCache.ts, ./usageSettings.css.
 */
import { RefreshCw } from 'lucide-react';
import { memo, useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { fetchUsageSummary } from '../../../api/usageAnalyticsClient.ts';
import { i18n } from '../../../i18n/index.ts';
import { useDaemonStore } from '../../../store/daemonStore.ts';
import type {
  UsageMetricMode,
  UsageProviderFilter,
  UsageScope,
  UsageSummarySnapshot,
  UsageWindow,
} from '../../../types/index.ts';
import { UsageBreakdownTable } from './UsageBreakdownTable.tsx';
import { UsageHeatmapCard } from './UsageHeatmapCard.tsx';
import { UsageOverviewSection } from './UsageOverviewSection.tsx';
import { UsageShareBar } from './UsageShareBar.tsx';
import {
  buildUsageCacheKey,
  formatCachedTimeLabel,
  readCachedUsageSummary,
  readUsageFilterPrefs,
  resolveUsageSummaryCacheFirst,
  writeUsageFilterPrefs,
  type UsageFilterPrefs,
} from './usageSummaryCache.ts';
import './usageSettings.css';

interface PillOption<T extends string> {
  readonly value: T;
  readonly label: string;
}

function buildFilterOptionSets(t: ReturnType<typeof useTranslation<'settings'>>['t']) {
  const windowOptions: readonly PillOption<UsageWindow>[] = [
    { value: '24h', label: t('usage.filters.window24h') },
    { value: '7d', label: t('usage.filters.window7d') },
    { value: '30d', label: t('usage.filters.window30d') },
    { value: 'all', label: t('usage.filters.windowAll') },
  ];
  const metricOptions: readonly PillOption<UsageMetricMode>[] = [
    { value: 'tokens', label: t('usage.filters.metricTokens') },
    { value: 'cost', label: t('usage.filters.metricCost') },
  ];
  const scopeOptions: readonly PillOption<UsageScope>[] = [
    { value: 'all', label: t('usage.filters.scopeAll') },
    { value: 'mbot', label: t('usage.filters.scopeMbot') },
  ];
  const providerOptions: readonly PillOption<UsageProviderFilter>[] = [
    { value: 'all', label: t('usage.filters.providerAll') },
    { value: 'agy', label: 'Antigravity' },
    { value: 'claude-code', label: 'Claude Code' },
  ];
  return { windowOptions, metricOptions, scopeOptions, providerOptions };
}

function SegmentedPills<T extends string>({
  ariaLabel,
  value,
  options,
  onChange,
}: {
  readonly ariaLabel: string;
  readonly value: T;
  readonly options: readonly PillOption<T>[];
  readonly onChange: (next: T) => void;
}) {
  return (
    <div className="mbot-usage-segmented" role="group" aria-label={ariaLabel}>
      {options.map((opt) => (
        <button
          key={opt.value}
          type="button"
          aria-pressed={value === opt.value}
          className={`mbot-usage-segmented__btn${value === opt.value ? ' mbot-usage-segmented__btn--active' : ''}`}
          onClick={() => onChange(opt.value)}
        >
          {opt.label}
        </button>
      ))}
    </div>
  );
}

function UsageLoadingSkeleton() {
  return (
    <div className="mbot-usage-skeleton" data-testid="usage-loading-skeleton" aria-busy="true">
      <div className="mbot-usage-kpi-strip">
        {[0, 1, 2, 3].map((idx) => (
          <div key={idx} className="mbot-usage-kpi-cell mbot-usage-skeleton__box" />
        ))}
      </div>
      <div className="mbot-usage-card mbot-usage-skeleton__panel" />
      <div className="mbot-usage-card mbot-usage-skeleton__bar" />
    </div>
  );
}

function buildFreshnessLabel(summary: UsageSummarySnapshot, isFromCache: boolean, cachedAt: number | null): string {
  if (isFromCache && cachedAt !== null) {
    return i18n.t('settings:usage.page.cachedFreshness', { time: formatCachedTimeLabel(cachedAt) });
  }
  const durationMs = Math.max(1, Math.round(summary.scanStats.durationMs));
  return i18n.t('settings:usage.page.liveFreshness', { files: summary.scanStats.scannedFiles, durationMs });
}

export interface UsageSettingsSectionProps {
  readonly initialSummary?: UsageSummarySnapshot | null;
}

interface UsageHeaderToolbarProps {
  readonly summary: UsageSummarySnapshot | null;
  readonly isFromCache: boolean;
  readonly cachedAt: number | null;
  readonly windowRange: UsageWindow;
  readonly metric: UsageMetricMode;
  readonly scope: UsageScope;
  readonly provider: UsageProviderFilter;
  readonly refreshing: boolean;
  readonly onWindowChange: (v: UsageWindow) => void;
  readonly onMetricChange: (v: UsageMetricMode) => void;
  readonly onScopeChange: (v: UsageScope) => void;
  readonly onProviderChange: (v: UsageProviderFilter) => void;
  readonly onRefresh: () => void;
}

const UsageHeaderToolbar = memo(function UsageHeaderToolbar(p: UsageHeaderToolbarProps) {
  const { t } = useTranslation('settings');
  const opts = buildFilterOptionSets(t);
  return (
    <header className="mbot-usage-header">
      <div className="mbot-usage-header__titles">
        <h2 className="mbot-usage-header__title">{t('usage.page.title')}</h2>
        <p className="mbot-usage-header__subtitle">
          {t('usage.page.subtitle')}
          {p.summary ? (
            <span className="mbot-usage-header__scan mbot-usage-tabular" data-testid="usage-freshness-status">
              {' '}· {buildFreshnessLabel(p.summary, p.isFromCache, p.cachedAt)}
            </span>
          ) : null}
        </p>
      </div>
      <div className="mbot-usage-toolbar" data-testid="usage-filter-toolbar">
        <SegmentedPills ariaLabel={t('usage.filters.windowAria')} value={p.windowRange} options={opts.windowOptions} onChange={p.onWindowChange} />
        <SegmentedPills ariaLabel={t('usage.filters.metricAria')} value={p.metric} options={opts.metricOptions} onChange={p.onMetricChange} />
        <SegmentedPills ariaLabel={t('usage.filters.scopeAria')} value={p.scope} options={opts.scopeOptions} onChange={p.onScopeChange} />
        <SegmentedPills ariaLabel={t('usage.filters.providerAria')} value={p.provider} options={opts.providerOptions} onChange={p.onProviderChange} />
        <button type="button" className="mbot-usage-refresh-btn" data-testid="usage-refresh-btn" aria-label={t('usage.page.refreshAria')} disabled={p.refreshing} onClick={p.onRefresh}>
          <RefreshCw size={14} className={p.refreshing ? 'mbot-usage-spin' : undefined} aria-hidden="true" />
          <span>{t('usage.page.refreshBtn')}</span>
        </button>
      </div>
    </header>
  );
});

const UsageDashboardBody = memo(function UsageDashboardBody({ summary, metric }: { readonly summary: UsageSummarySnapshot; readonly metric: UsageMetricMode }) {
  const { t } = useTranslation('settings');
  return (
    <div className="mbot-usage-sections">
      {summary.totals.totalTokens === 0 ? (
        <div className="mbot-usage-empty-banner" data-testid="usage-empty-banner">
          {t('usage.page.emptyBanner')}
        </div>
      ) : null}
      <UsageOverviewSection summary={summary} metric={metric} />
      <UsageShareBar totals={summary.totals} />
      <UsageHeatmapCard heatmap={summary.heatmap} />
      <UsageBreakdownTable summary={summary} metric={metric} />
    </div>
  );
});

interface InitialUsageHydration {
  readonly prefs: UsageFilterPrefs;
  readonly summary: UsageSummarySnapshot | null;
  readonly cachedAt: number | null;
  readonly isFromCache: boolean;
  readonly loading: boolean;
}

function hydrateInitialUsageState(
  daemonBaseUrl: string,
  initialSummary: UsageSummarySnapshot | null,
): InitialUsageHydration {
  const prefs = readUsageFilterPrefs();
  if (initialSummary !== null) {
    return { prefs, summary: initialSummary, cachedAt: null, isFromCache: false, loading: false };
  }
  const key = buildUsageCacheKey({
    baseUrl: daemonBaseUrl,
    window: prefs.window,
    scope: prefs.scope,
    provider: prefs.provider,
  });
  const cached = readCachedUsageSummary(key);
  if (cached) {
    return { prefs, summary: cached.summary, cachedAt: cached.cachedAt, isFromCache: true, loading: false };
  }
  return { prefs, summary: null, cachedAt: null, isFromCache: false, loading: true };
}

function useUsageFilterPrefsState(initialPrefs: UsageFilterPrefs) {
  const [prefs, setPrefs] = useState<UsageFilterPrefs>(initialPrefs);
  const updatePrefs = useCallback((patch: Partial<UsageFilterPrefs>) => {
    setPrefs((prev) => {
      const next: UsageFilterPrefs = { ...prev, ...patch };
      writeUsageFilterPrefs(next);
      return next;
    });
  }, []);
  const setWindowRange = useCallback((window: UsageWindow) => updatePrefs({ window }), [updatePrefs]);
  const setMetric = useCallback((metric: UsageMetricMode) => updatePrefs({ metric }), [updatePrefs]);
  const setScope = useCallback((scope: UsageScope) => updatePrefs({ scope }), [updatePrefs]);
  const setProvider = useCallback((provider: UsageProviderFilter) => updatePrefs({ provider }), [updatePrefs]);
  return { prefs, setWindowRange, setMetric, setScope, setProvider };
}

interface UsageSummaryStateSetters {
  readonly setSummary: (next: UsageSummarySnapshot | null) => void;
  readonly setCachedAt: (next: number | null) => void;
  readonly setIsFromCache: (next: boolean) => void;
  readonly setLoading: (next: boolean) => void;
  readonly setRefreshing: (next: boolean) => void;
  readonly setError: (next: string | null) => void;
}

function applyResolvedSummary(
  entry: { readonly summary: UsageSummarySnapshot; readonly cachedAt: number },
  fromCache: boolean,
  hasSummaryRef: { current: boolean },
  setters: UsageSummaryStateSetters,
): void {
  hasSummaryRef.current = true;
  setters.setSummary(entry.summary);
  setters.setCachedAt(entry.cachedAt);
  setters.setIsFromCache(fromCache);
  setters.setLoading(false);
  setters.setRefreshing(false);
  setters.setError(null);
}

async function runUsageSummaryRequest(
  query: { readonly baseUrl: string; readonly window: UsageWindow; readonly scope: UsageScope; readonly provider: UsageProviderFilter },
  forceRefresh: boolean,
  hasSummaryRef: { current: boolean },
  requestIdRef: { current: number },
  setters: UsageSummaryStateSetters,
): Promise<void> {
  const reqId = ++requestIdRef.current;
  if (!forceRefresh) {
    const hit = readCachedUsageSummary(buildUsageCacheKey(query));
    if (hit) {
      applyResolvedSummary(hit, true, hasSummaryRef, setters);
      return;
    }
  }
  if (forceRefresh || hasSummaryRef.current) setters.setRefreshing(true);
  else setters.setLoading(true);
  setters.setError(null);
  try {
    const outcome = await resolveUsageSummaryCacheFirst(query, { forceRefresh, fetchImpl: fetchUsageSummary });
    if (reqId !== requestIdRef.current) return;
    applyResolvedSummary(outcome.entry, outcome.fromCache, hasSummaryRef, setters);
  } catch (err) {
    if (reqId !== requestIdRef.current) return;
    setters.setError(err instanceof Error ? err.message : i18n.t('settings:usage.page.loadError'));
    setters.setLoading(false);
    setters.setRefreshing(false);
  }
}

function useUsageSummaryState(daemonBaseUrl: string, initialSummary: UsageSummarySnapshot | null) {
  const initialRef = useRef<InitialUsageHydration | null>(null);
  if (initialRef.current === null) {
    initialRef.current = hydrateInitialUsageState(daemonBaseUrl, initialSummary);
  }
  const { prefs, setWindowRange, setMetric, setScope, setProvider } = useUsageFilterPrefsState(initialRef.current.prefs);
  const [summary, setSummary] = useState<UsageSummarySnapshot | null>(initialRef.current.summary);
  const [cachedAt, setCachedAt] = useState<number | null>(initialRef.current.cachedAt);
  const [isFromCache, setIsFromCache] = useState<boolean>(initialRef.current.isFromCache);
  const [loading, setLoading] = useState<boolean>(initialRef.current.loading);
  const [refreshing, setRefreshing] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);
  const hasSummaryRef = useRef<boolean>(initialRef.current.summary !== null);
  const requestIdRef = useRef<number>(0);

  const loadSummary = useCallback(async (forceRefresh: boolean) => {
    if (initialSummary !== null) return;
    const query = { baseUrl: daemonBaseUrl, window: prefs.window, scope: prefs.scope, provider: prefs.provider };
    const setters: UsageSummaryStateSetters = { setSummary, setCachedAt, setIsFromCache, setLoading, setRefreshing, setError };
    await runUsageSummaryRequest(query, forceRefresh, hasSummaryRef, requestIdRef, setters);
  }, [daemonBaseUrl, initialSummary, prefs.provider, prefs.scope, prefs.window]);

  useEffect(() => {
    if (initialSummary === null) void loadSummary(false);
  }, [initialSummary, loadSummary]);

  return {
    windowRange: prefs.window, setWindowRange,
    metric: prefs.metric, setMetric,
    scope: prefs.scope, setScope,
    provider: prefs.provider, setProvider,
    summary, cachedAt, isFromCache, loading, refreshing, error, loadSummary,
  };
}

export function UsageSettingsSection(props: UsageSettingsSectionProps) {
  const { t } = useTranslation('settings');
  const daemonBaseUrl = useDaemonStore((s) => s.daemonBaseUrl);
  const state = useUsageSummaryState(daemonBaseUrl, props.initialSummary ?? null);
  const handleRefresh = useCallback(() => {
    void state.loadSummary(true);
  }, [state.loadSummary]);

  return (
    <div className="mbot-usage-page" data-testid="usage-settings-section">
      <UsageHeaderToolbar
        summary={state.summary}
        isFromCache={state.isFromCache}
        cachedAt={state.cachedAt}
        windowRange={state.windowRange}
        metric={state.metric}
        scope={state.scope}
        provider={state.provider}
        refreshing={state.refreshing}
        onWindowChange={state.setWindowRange}
        onMetricChange={state.setMetric}
        onScopeChange={state.setScope}
        onProviderChange={state.setProvider}
        onRefresh={handleRefresh}
      />
      {state.error ? (
        <div className="mbot-usage-error" role="alert">
          <span>{t('usage.page.loadErrorPrefix', { error: state.error })}</span>
          <button type="button" className="mbot-usage-refresh-btn" onClick={handleRefresh}>{t('usage.page.retryBtn')}</button>
        </div>
      ) : null}
      {state.loading && state.summary === null ? (
        <UsageLoadingSkeleton />
      ) : state.summary ? (
        <UsageDashboardBody summary={state.summary} metric={state.metric} />
      ) : null}
    </div>
  );
}
