/**
 * Purpose: Unit & React SSR tests for Track T129 Smart Route 3-tier priority presets, per-source weight editing, and dry-run attribution UI.
 * Context: Runs under Node >= 22.18 with native type stripping and React renderToStaticMarkup.
 * Exports/Usage: Executed via `node --test packages/web-ui/tests/t129-smart-route-priority-ui.test.ts`.
 * Prerequisites: Node >= 22.18.0, React 19, react-dom/server, typescript, node:test, node:assert/strict.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ts from 'typescript';
import {
  SMART_ROUTE_PRIORITY_PRESET_OPTIONS,
  buildSmartRoutePriorityUpsertPayload,
  clampSmartRouteWeight,
  describeSmartRoutePriorityPreset,
  formatSmartRoutePriorityLabel,
  formatSmartRouteWeightBadge,
  normalizeSmartRoutePriorityPreset,
  updateRouteSourceWeight,
} from '../src/features/settings/smartRoutePriorityModel.ts';
import type { ProviderAvailabilityContext } from '../src/features/settings/providerAvailability.ts';
import type {
  AgyApiProviderProfile,
  AntigravityAccountSummary,
  CatalogModelEntry,
  SmartRouteDryRunResult,
  SmartRouteRecord,
} from '../src/types/index.ts';

const WEB_UI_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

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
      if (url.endsWith('.tsx') || url.endsWith('.ts')) {
        const sourceText = fs.readFileSync(fileURLToPath(url), 'utf8');
        const out = ts.transpileModule(sourceText, {
          compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
          fileName: fileURLToPath(url),
        });
        return { format: 'module', source: out.outputText, shortCircuit: true };
      }
      return nextLoad(url, context);
    },
  });
}

const SAMPLE_CATALOG: readonly CatalogModelEntry[] = [
  {
    id: 'gemini-2.5-flash',
    name: 'Gemini 2.5 Flash',
    engine: 'agy',
    providerName: 'Antigravity',
    isOrchestrator: false,
    effortLevels: ['low', 'medium'],
    supportsUltracode: false,
    available: true,
  },
  {
    id: 'claude-opus-4-6',
    name: 'Claude Opus 4.6',
    engine: 'agy',
    providerId: 'agy-api-1',
    providerName: 'AGY Relay',
    isOrchestrator: false,
    effortLevels: ['medium', 'high'],
    supportsUltracode: false,
    available: true,
  },
];

const SAMPLE_AGY_PROVIDERS: readonly AgyApiProviderProfile[] = [
  {
    id: 'agy-api-1',
    name: 'AGY Relay',
    baseUrl: 'https://relay.example.com',
    hasApiKey: true,
    enabled: true,
    models: [{ id: 'claude-opus-4-6', enabled: true }],
    createdAt: '2026-12-12T00:00:00Z',
    updatedAt: '2026-12-12T00:00:00Z',
  },
];

const SAMPLE_ACCOUNT: AntigravityAccountSummary = {
  id: 'acc-1',
  label: 'Primary AGY',
  email: 'primary@example.com',
  fingerprint: 'fp-1',
  subscriptionTier: 'pro',
  paused: false,
  weight: 1,
  concurrencyLimit: null,
  activeLeases: 0,
  status: 'ready',
  verificationRequired: false,
  verificationUrl: null,
  quotaGroups: [],
  quotaUpdatedAt: null,
  cooldownUntil: null,
  lastError: null,
  isDefault: true,
  createdAt: '2026-12-12T00:00:00Z',
  updatedAt: '2026-12-12T00:00:00Z',
};

describe('T129 smartRoutePriorityModel pure helpers', () => {
  it('exposes 3 priority presets, labels, descriptions, and weight clamping 1..100', () => {
    assert.deepEqual(
      SMART_ROUTE_PRIORITY_PRESET_OPTIONS.map((o) => [o.value, o.label]),
      [
        ['speed', '极速优先'],
        ['balanced', '均衡默认'],
        ['quality', '质量优先'],
      ],
    );
    assert.equal(normalizeSmartRoutePriorityPreset(undefined), 'balanced');
    assert.equal(normalizeSmartRoutePriorityPreset('speed'), 'speed');
    assert.equal(formatSmartRoutePriorityLabel('speed'), '极速优先');
    assert.equal(formatSmartRoutePriorityLabel(undefined), '均衡默认');
    assert.equal(formatSmartRoutePriorityLabel('quality'), '质量优先');
    assert.match(describeSmartRoutePriorityPreset('speed'), /Flash|Haiku|延迟/);
    assert.match(describeSmartRoutePriorityPreset('quality'), /Opus|Pro|推理/);

    assert.equal(clampSmartRouteWeight(undefined), 50);
    assert.equal(clampSmartRouteWeight(null), 50);
    assert.equal(clampSmartRouteWeight(0), 1);
    assert.equal(clampSmartRouteWeight(150), 100);
    assert.equal(clampSmartRouteWeight(83.4), 83);
    assert.equal(formatSmartRouteWeightBadge(85), '权重 85');
    assert.equal(formatSmartRouteWeightBadge(undefined), '权重 50');
  });

  it('updates source weights immutably and preserves priorityPreset + weights in upsert payloads', () => {
    const route: SmartRouteRecord = {
      id: 'partner-auto',
      name: '伙伴自动路由',
      description: '智能调度',
      strategy: 'auto',
      priorityPreset: 'balanced',
      updatedAt: '2026-12-12T00:00:00Z',
      sources: [
        { engine: 'agy', modelId: 'gemini-2.5-flash', tier: 'primary', weight: 60 },
        { engine: 'agy', providerId: 'agy-api-1', modelId: 'claude-opus-4-6', tier: 'secondary' },
      ],
    };

    const nextSources = updateRouteSourceWeight(route.sources, 1, 120);
    assert.equal(nextSources[0]?.weight, 60);
    assert.equal(nextSources[1]?.weight, 100);
    assert.equal(route.sources[1]?.weight, undefined);
    assert.equal(updateRouteSourceWeight(route.sources, 99, 75).length, 2);

    const payload = buildSmartRoutePriorityUpsertPayload(route, {
      priorityPreset: 'quality',
      sources: nextSources,
    });
    assert.equal(payload.id, 'partner-auto');
    assert.equal(payload.strategy, 'auto');
    assert.equal(payload.priorityPreset, 'quality');
    assert.equal(payload.sources[0]?.weight, 60);
    assert.equal(payload.sources[1]?.weight, 100);

    const orderedRoute: SmartRouteRecord = {
      id: 'ord',
      name: '顺序路由',
      strategy: 'ordered',
      updatedAt: '2026-12-12T00:00:00Z',
      sources: [{ engine: 'agy', modelId: 'gemini-2.5-flash' }],
    };
    const orderedPayload = buildSmartRoutePriorityUpsertPayload(orderedRoute);
    assert.equal(orderedPayload.strategy, 'ordered');
    assert.equal('priorityPreset' in orderedPayload, false);
  });
});

describe('T129 UI controls, RouteRowItem, and DryRunPanel SSR rendering', () => {
  it('renders SmartRoutePriorityPresetSelector and SmartRouteWeightInput cleanly', async () => {
    ensureTsxHooks();
    const { SmartRoutePriorityPresetSelector, SmartRouteWeightInput } = await import(
      '../src/features/settings/SmartRouteStrategyControls.tsx'
    );

    const presetHtml = renderToStaticMarkup(
      createElement(SmartRoutePriorityPresetSelector, {
        value: 'quality',
        onChange: () => undefined,
      }),
    );
    assert.match(presetHtml, /极速优先/);
    assert.match(presetHtml, /均衡默认/);
    assert.match(presetHtml, /质量优先/);
    assert.match(presetHtml, /aria-checked="true"[^>]*>质量优先/);

    const weightHtml = renderToStaticMarkup(
      createElement(SmartRouteWeightInput, {
        weight: 88,
        modelLabel: 'Gemini 2.5 Flash',
        onChange: () => undefined,
      }),
    );
    assert.match(weightHtml, /aria-label="来源权重 Gemini 2.5 Flash"/);
    assert.match(weightHtml, /value="88"/);
    assert.match(weightHtml, /min="1"/);
    assert.match(weightHtml, /max="100"/);
  });

  it('renders priorityPreset badge and selectionReason line in SmartRouteDryRunCard', async () => {
    ensureTsxHooks();
    const { SmartRouteDryRunCard } = await import('../src/features/settings/SmartRouteDryRunPanel.tsx');

    const dryRun: SmartRouteDryRunResult = {
      routeId: 'partner-auto',
      strategy: 'auto',
      priorityPreset: 'speed',
      selectedSource: { engine: 'agy', modelId: 'gemini-2.5-flash', tier: 'primary', weight: 90 },
      selectedTier: 'primary',
      selectedAccount: { id: 'acc-1', label: 'Primary AGY', email: 'primary@example.com', remainingPercent: 84 },
      skippedSources: [],
      selectionReason: '智能路由「极速优先」选中主力档（gemini-2.5-flash）：权重 90 · 极速模型亲和 · 余量 84%',
      explanation: '智能自动路由（极速优先）选中主线（primary）来源「gemini-2.5-flash」。',
    };

    const html = renderToStaticMarkup(createElement(SmartRouteDryRunCard, { result: dryRun, error: null }));
    assert.match(html, /data-testid="dryrun-priority-preset"[^>]*>极速优先/);
    assert.match(html, /data-testid="dryrun-selection-reason"[^>]*>调度依据：智能路由「极速优先」/);
    assert.match(html, /权重 90/);
  });

  it('renders priorityPreset selector only for strategy=auto and per-source weight inputs in SmartRoutesDetailPane RouteRowItem', async () => {
    ensureTsxHooks();
    const { RouteRowItem } = await import('../src/features/settings/SmartRoutesDetailPane.tsx');

    const availabilityCtx: ProviderAvailabilityContext = {
      claudeProviders: [],
      activeClaudeProviderId: null,
      agyAccounts: [SAMPLE_ACCOUNT],
      agyApiProviders: [...SAMPLE_AGY_PROVIDERS],
    };

    const autoRoute: SmartRouteRecord = {
      id: 'auto-1',
      name: '自动路由',
      strategy: 'auto',
      priorityPreset: 'speed',
      updatedAt: '2026-12-12T00:00:00Z',
      sources: [
        { engine: 'agy', modelId: 'gemini-2.5-flash', tier: 'primary', weight: 80 },
        { engine: 'agy', providerId: 'agy-api-1', modelId: 'claude-opus-4-6', tier: 'secondary', weight: 30 },
      ],
    };
    const autoHtml = renderToStaticMarkup(
      createElement(RouteRowItem, {
        route: autoRoute,
        availabilityCtx,
        catalog: SAMPLE_CATALOG,
        agyApiProviders: SAMPLE_AGY_PROVIDERS,
        onEdit: () => undefined,
      }),
    );
    assert.match(autoHtml, /data-testid="route-priority-strip-auto-1"/);
    assert.match(autoHtml, /data-testid="route-weights-bar-auto-1"/);
    assert.match(autoHtml, /aria-checked="true"[^>]*>极速优先/);
    assert.match(autoHtml, /value="80"/);
    assert.match(autoHtml, /value="30"/);

    const orderedRoute: SmartRouteRecord = {
      ...autoRoute,
      id: 'ord-1',
      name: '顺序路由',
      strategy: 'ordered',
    };
    const orderedHtml = renderToStaticMarkup(
      createElement(RouteRowItem, {
        route: orderedRoute,
        availabilityCtx,
        catalog: SAMPLE_CATALOG,
        agyApiProviders: SAMPLE_AGY_PROVIDERS,
        onEdit: () => undefined,
      }),
    );
    assert.equal(orderedHtml.includes('route-priority-strip-ord-1'), false);
    assert.match(orderedHtml, /data-testid="route-weights-bar-ord-1"/);

    // Ensure owned web-ui files remain within strict line budgets
    const filesToCheck = [
      'src/types/engines.ts',
      'src/features/settings/smartRoutePriorityModel.ts',
      'src/features/settings/SmartRouteStrategyControls.tsx',
      'src/features/settings/SmartRoutesDetailPane.tsx',
      'src/features/settings/SmartRouteDryRunPanel.tsx',
    ];
    for (const rel of filesToCheck) {
      const content = fs.readFileSync(path.join(WEB_UI_ROOT, rel), 'utf8');
      const lines = content.split('\n').length - (content.endsWith('\n') ? 1 : 0);
      assert.ok(lines <= 500, `${rel} exceeds 500 lines (${lines})`);
    }
  });
});
