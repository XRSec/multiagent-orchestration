/**
 * Purpose: Comprehensive frontend verification suite for Track T58 Settings「使用情况」Token Usage Dashboard.
 * Context: Validates SettingsTabId/SettingsView mounting, pure formatters/chart/heatmap builders, SSR populated & empty states, API client, and CSS tokens.
 * Exports/Usage: Run via `node --test packages/web-ui/tests/t58-usage-dashboard-ui.test.ts` or `npm --prefix packages/web-ui run verify`.
 * Prerequisites: Node >= 22.18.0, node:test, node:assert/strict, typescript, react, react-dom/server.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { fetchUsageSummary } from '../src/api/usageAnalyticsClient.ts';
import {
  buildHeatmapGrid,
  buildTimeSeriesBars,
  buildTokenShareSegments,
  formatCompactTokens,
  formatPercent,
  formatUsd,
} from '../src/features/settings/usage/usageFormatters.ts';
import { daemonStore } from '../src/store/daemonStore.ts';
import type { SettingsTabId, UsageHeatmapCell, UsageSummarySnapshot } from '../src/types/index.ts';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const WEB_UI_SRC = path.resolve(TEST_DIR, '..', 'src');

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

function makeHeatmap140(active: boolean): UsageHeatmapCell[] {
  const startUtc = Date.UTC(2026, 6, 22);
  return Array.from({ length: 140 }, (_, i) => {
    const dt = new Date(startUtc + i * 86_400_000);
    const day = dt.toISOString().slice(0, 10);
    const tokens = active && i % 3 === 0 ? (i + 1) * 1500 : 0;
    const level = (tokens === 0 ? 0 : ((i % 4) + 1)) as 0 | 1 | 2 | 3 | 4;
    return { day, tokens, costUsd: tokens * 0.000002, level };
  });
}

function makeSampleSummary(empty: boolean): UsageSummarySnapshot {
  const heatmap = makeHeatmap140(!empty);
  if (empty) {
    return {
      generatedAt: '2026-12-08T12:00:00.000Z',
      timeZone: 'UTC',
      todayDay: '2026-12-08',
      window: '30d',
      scope: 'all',
      providerFilter: 'all',
      resolution: 'day',
      totals: {
        totalTokens: 0,
        inputTokens: 0,
        cacheReadTokens: 0,
        cacheCreationTokens: 0,
        outputTokens: 0,
        reasoningTokens: 0,
        unpricedTokens: 0,
        sessions: 0,
        records: 0,
        costUsd: 0,
        cacheSavingsUsd: 0,
        cacheHitRate: 0,
        todayTokens: 0,
        todayCostUsd: 0,
      },
      subagentTotals: {
        directTokens: 0,
        subagentTokens: 0,
        directCostUsd: 0,
        subagentCostUsd: 0,
        directSessions: 0,
        subagentSessions: 0,
        subagentTokenShare: 0,
      },
      streak: { currentDays: 0, longestDays: 0 },
      providers: [
        {
          provider: 'agy',
          label: 'Antigravity',
          totalTokens: 0,
          tokenShare: 0,
          inputTokens: 0,
          cacheReadTokens: 0,
          cacheCreationTokens: 0,
          outputTokens: 0,
          costUsd: 0,
          costShare: 0,
          cacheSavingsUsd: 0,
          cacheHitRate: 0,
          sessions: 0,
          records: 0,
        },
        {
          provider: 'claude-code',
          label: 'Claude Code',
          totalTokens: 0,
          tokenShare: 0,
          inputTokens: 0,
          cacheReadTokens: 0,
          cacheCreationTokens: 0,
          outputTokens: 0,
          costUsd: 0,
          costShare: 0,
          cacheSavingsUsd: 0,
          cacheHitRate: 0,
          sessions: 0,
          records: 0,
        },
      ],
      series: [
        {
          key: '2026-12-08',
          label: '12-08',
          totalTokens: 0,
          costUsd: 0,
          byProvider: { agy: { tokens: 0, costUsd: 0 }, 'claude-code': { tokens: 0, costUsd: 0 } },
        },
      ],
      heatmap,
      partners: [],
      models: [],
      accounts: [],
      days: [],
      scanStats: { scannedFiles: 0, cacheHits: 0, rescannedFiles: 0, skippedFiles: 0, durationMs: 0.4 },
    };
  }

  return {
    generatedAt: '2026-12-08T12:00:00.000Z',
    timeZone: 'UTC',
    todayDay: '2026-12-08',
    window: '30d',
    scope: 'all',
    providerFilter: 'all',
    resolution: 'day',
    totals: {
      totalTokens: 2_540_000,
      inputTokens: 320_000,
      cacheReadTokens: 1_900_000,
      cacheCreationTokens: 120_000,
      outputTokens: 200_000,
      reasoningTokens: 45_000,
      unpricedTokens: 0,
      sessions: 18,
      records: 142,
      costUsd: 12.84,
      cacheSavingsUsd: 5.12,
      cacheHitRate: 0.812,
      todayTokens: 410_000,
      todayCostUsd: 2.15,
    },
    subagentTotals: {
      directTokens: 2_540_000,
      subagentTokens: 0,
      directCostUsd: 12.84,
      subagentCostUsd: 0,
      directSessions: 18,
      subagentSessions: 0,
      subagentTokenShare: 0,
    },
    streak: { currentDays: 6, longestDays: 14 },
    providers: [
      {
        provider: 'agy',
        label: 'Antigravity',
        totalTokens: 1_640_000,
        tokenShare: 1_640_000 / 2_540_000,
        inputTokens: 200_000,
        cacheReadTokens: 1_240_000,
        cacheCreationTokens: 70_000,
        outputTokens: 130_000,
        costUsd: 6.42,
        costShare: 0.5,
        cacheSavingsUsd: 2.9,
        cacheHitRate: 0.821,
        sessions: 11,
        records: 94,
      },
      {
        provider: 'claude-code',
        label: 'Claude Code',
        totalTokens: 900_000,
        tokenShare: 900_000 / 2_540_000,
        inputTokens: 120_000,
        cacheReadTokens: 660_000,
        cacheCreationTokens: 50_000,
        outputTokens: 70_000,
        costUsd: 6.42,
        costShare: 0.5,
        cacheSavingsUsd: 2.22,
        cacheHitRate: 0.795,
        sessions: 7,
        records: 48,
      },
    ],
    series: [
      {
        key: '2026-12-07',
        label: '12-07',
        totalTokens: 1_200_000,
        costUsd: 6.1,
        byProvider: {
          agy: { tokens: 800_000, costUsd: 3.1 },
          'claude-code': { tokens: 400_000, costUsd: 3.0 },
        },
      },
      {
        key: '2026-12-08',
        label: '12-08',
        totalTokens: 1_340_000,
        costUsd: 6.74,
        byProvider: {
          agy: { tokens: 840_000, costUsd: 3.32 },
          'claude-code': { tokens: 500_000, costUsd: 3.42 },
        },
      },
    ],
    heatmap,
    partners: [],
    models: [
      {
        model: 'gemini-4-neon',
        provider: 'agy',
        sessions: 11,
        records: 94,
        inputTokens: 200_000,
        cacheReadTokens: 1_240_000,
        cacheCreationTokens: 70_000,
        outputTokens: 130_000,
        totalTokens: 1_640_000,
        tokenShare: 0.645,
        cacheHitRate: 0.821,
        costUsd: 6.42,
        costShare: 0.5,
        unpricedTokens: 0,
      },
      {
        model: 'claude-opus-4-6',
        provider: 'claude-code',
        sessions: 7,
        records: 48,
        inputTokens: 120_000,
        cacheReadTokens: 660_000,
        cacheCreationTokens: 50_000,
        outputTokens: 70_000,
        totalTokens: 900_000,
        tokenShare: 0.355,
        cacheHitRate: 0.795,
        costUsd: 6.42,
        costShare: 0.5,
        unpricedTokens: 0,
      },
    ],
    accounts: [
      {
        provider: 'agy',
        accountId: 'agy-1',
        label: 'dev@mbot.ai',
        scope: 'mbot',
        sessions: 11,
        records: 94,
        inputTokens: 200_000,
        cacheReadTokens: 1_240_000,
        cacheCreationTokens: 70_000,
        outputTokens: 130_000,
        totalTokens: 1_640_000,
        tokenShare: 0.645,
        cacheHitRate: 0.821,
        costUsd: 6.42,
        costShare: 0.5,
      },
    ],
    days: [
      {
        day: '2026-12-08',
        sessions: 8,
        records: 60,
        inputTokens: 160_000,
        cacheReadTokens: 980_000,
        cacheCreationTokens: 60_000,
        outputTokens: 140_000,
        totalTokens: 1_340_000,
        tokenShare: 0.527,
        cacheHitRate: 0.816,
        costUsd: 6.74,
        costShare: 0.524,
      },
    ],
    scanStats: { scannedFiles: 18, cacheHits: 16, rescannedFiles: 2, skippedFiles: 0, durationMs: 4.2 },
  };
}

describe('T58 usageFormatters pure helpers', () => {
  it('formats compact tokens, USD currency, and percentages cleanly', () => {
    assert.equal(formatCompactTokens(0), '0');
    assert.equal(formatCompactTokens(845), '845');
    assert.equal(formatCompactTokens(12_400), '12.4K');
    assert.equal(formatCompactTokens(2_540_000), '2.54M');
    assert.equal(formatCompactTokens(1_250_000_000), '1.25B');

    assert.equal(formatUsd(0), '$0.00');
    assert.equal(formatUsd(0.004), '<$0.01');
    assert.equal(formatUsd(12.84), '$12.84');

    assert.equal(formatPercent(0), '0%');
    assert.equal(formatPercent(0.812), '81.2%');
    assert.equal(formatPercent(1), '100%');
  });

  it('builds chart columns, share segments, and 20-week heatmap grid accurately', () => {
    const sample = makeSampleSummary(false);
    const tokenChart = buildTimeSeriesBars(sample.series, 'tokens');
    assert.equal(tokenChart.bars.length, 2);
    assert.ok(tokenChart.maxScale >= 1_340_000);
    assert.ok(tokenChart.yTicks.length >= 2);
    assert.deepEqual(tokenChart.xTickIndices, [0, 1]);

    const costChart = buildTimeSeriesBars(sample.series, 'cost');
    assert.equal(costChart.bars[0]?.agyValue, 3.1);
    assert.ok(costChart.maxScale >= 6.74);

    const segments = buildTokenShareSegments(sample.totals);
    assert.equal(segments.length, 4);
    const ratioSum = segments.reduce((acc, s) => acc + s.ratio, 0);
    assert.ok(Math.abs(ratioSum - 1) < 1e-6);

    const grid = buildHeatmapGrid(sample.heatmap);
    assert.ok(grid.columns.length >= 20);
    assert.ok(grid.columns.every((col) => col.length === 7));
    assert.ok(grid.monthLabels.length >= 3);
  });
});

describe('T58 UsageSettingsSection & SettingsView SSR rendering', () => {
  it('includes usage in SettingsTabId and mounts UsageSettingsSection inside SettingsView', async () => {
    ensureTsxHooks();
    const tabId: SettingsTabId = 'usage';
    assert.equal(tabId, 'usage');

    const React = await import('react');
    const { renderToStaticMarkup } = await import('react-dom/server');
    const { SettingsView } = await import('../src/features/settings/SettingsView.tsx');
    const { UsageSettingsSection } = await import('../src/features/settings/usage/UsageSettingsSection.tsx');

    daemonStore.setActiveSettingsTab('usage');
    const settingsHtml = renderToStaticMarkup(React.createElement(SettingsView));
    assert.ok(settingsHtml.includes('使用情况'));
    assert.ok(settingsHtml.includes('data-testid="usage-settings-section"'));
    assert.ok(settingsHtml.indexOf('使用情况') < settingsHtml.indexOf('守护进程'));

    const populatedHtml = renderToStaticMarkup(
      React.createElement(UsageSettingsSection, { initialSummary: makeSampleSummary(false) }),
    );
    assert.ok(populatedHtml.includes('data-testid="usage-filter-toolbar"'));
    assert.ok(populatedHtml.includes('data-testid="usage-refresh-btn"'));
    assert.ok(populatedHtml.includes('data-testid="usage-kpi-strip"'));
    assert.ok(populatedHtml.includes('data-testid="usage-overview-grid"'));
    assert.ok(populatedHtml.includes('data-testid="usage-timeseries-chart"'));
    assert.ok(populatedHtml.includes('data-testid="usage-share-bar"'));
    assert.ok(populatedHtml.includes('data-testid="usage-heatmap-card"'));
    assert.ok(populatedHtml.includes('data-testid="usage-breakdown-card"'));
    assert.ok(populatedHtml.includes('gemini-4-neon'));
    assert.ok(populatedHtml.includes('claude-opus-4-6'));
    assert.ok(populatedHtml.includes('2.54M'));
    assert.ok(populatedHtml.includes('当前 6 天'));

    const emptyHtml = renderToStaticMarkup(
      React.createElement(UsageSettingsSection, { initialSummary: makeSampleSummary(true) }),
    );
    assert.ok(emptyHtml.includes('data-testid="usage-empty-banner"'));
    assert.ok(emptyHtml.includes('当前筛选条件下暂无使用记录'));
  });

  it('serializes query parameters cleanly in fetchUsageSummary', async () => {
    let capturedUrl = '';
    const sample = makeSampleSummary(false);
    const result = await fetchUsageSummary(
      'http://127.0.0.1:4310/',
      { window: '7d', scope: 'mbot', provider: 'agy', refresh: true, timeZone: 'Asia/Shanghai' },
      async (input) => {
        capturedUrl = String(input);
        return new Response(JSON.stringify({ ok: true, data: sample }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      },
    );
    assert.equal(result.totals.totalTokens, sample.totals.totalTokens);
    const parsed = new URL(capturedUrl);
    assert.equal(parsed.pathname, '/api/usage/summary');
    assert.equal(parsed.searchParams.get('window'), '7d');
    assert.equal(parsed.searchParams.get('scope'), 'mbot');
    assert.equal(parsed.searchParams.get('provider'), 'agy');
    assert.equal(parsed.searchParams.get('refresh'), '1');
    assert.equal(parsed.searchParams.get('tz'), 'Asia/Shanghai');
  });

  it('uses only CSS custom properties defined in tokens.css inside usageSettings.css', () => {
    const tokensCss = fs.readFileSync(path.join(WEB_UI_SRC, 'styles', 'tokens.css'), 'utf8');
    const usageCss = fs.readFileSync(path.join(WEB_UI_SRC, 'features', 'settings', 'usage', 'usageSettings.css'), 'utf8');

    const definedVars = new Set<string>();
    for (const match of tokensCss.matchAll(/(--[a-z0-9-]+)\s*:/gi)) {
      definedVars.add(match[1]!);
    }

    const usedVars = new Set<string>();
    for (const match of usageCss.matchAll(/var\((--[a-z0-9-]+)/gi)) {
      usedVars.add(match[1]!);
    }

    assert.ok(usedVars.size > 15, 'Expected usageSettings.css to reference design tokens');
    const missing = [...usedVars].filter((name) => !definedVars.has(name));
    assert.deepEqual(missing, [], `Undefined CSS variables in usageSettings.css: ${missing.join(', ')}`);
  });
});
