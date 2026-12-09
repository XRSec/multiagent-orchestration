/**
 * Purpose: Unit tests for Track T67 Part B Smart Route source availability skipping and SmartRouteTopologyGraph meta rendering.
 * Context: Verifies buildSmartRouteCatalogEntries skips disabled/disconnected sources and RouteNodeButton renders offlineSummary cleanly.
 * Exports/Usage: Run via `node --test packages/web-ui/tests/t67-smart-route-availability-ui.test.ts`.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true), React 19, react-dom/server, typescript, node:test.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ts from 'typescript';
import {
  buildSmartRouteCatalogEntries,
  formatSmartRouteStrategyLabel,
} from '../src/features/model-selector/modelSelectorModel.ts';
import {
  buildSmartRouteCatalogEntries as buildSmartRouteCatalogEntriesDirect,
  findMatchingCatalogEntry,
  formatSmartRouteStrategyLabel as formatStrategyLabelDirect,
} from '../src/features/model-selector/smartRouteSelectorModel.ts';
import { buildSmartRouteTopologyLayout } from '../src/features/settings/smartRouteTopologyModel.ts';
import type { CatalogModelEntry, ClaudeProviderProfile, SmartRouteRecord } from '../src/types/index.ts';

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

const ACTIVE_HYDROGEN: CatalogModelEntry = {
  id: 'gemini-4-hydrogen',
  name: 'Gemini 4 Hydrogen',
  engine: 'agy',
  providerName: 'Antigravity',
  isOrchestrator: false,
  effortLevels: ['minimal', 'low', 'medium', 'high'],
  defaultEffort: 'medium',
  supportsUltracode: false,
  available: true,
};

const ACTIVE_DEEPSEEK_UPFORCE: CatalogModelEntry = {
  id: 'deepseek-v4.1-flash',
  name: 'DeepSeek V4.1 Flash',
  engine: 'claude-code',
  providerId: 'upforce',
  providerName: 'Upforce',
  isOrchestrator: false,
  effortLevels: ['low', 'medium', 'high', 'xhigh'],
  defaultEffort: 'high',
  supportsUltracode: true,
  available: true,
};

const ROUTE_UPFORCE_FIRST: SmartRouteRecord = {
  id: 'primary-route',
  name: '主力路由',
  strategy: 'ordered',
  updatedAt: '2026-12-08T00:00:00Z',
  sources: [
    {
      engine: 'claude-code',
      providerId: 'upforce',
      providerName: 'Upforce',
      modelId: 'deepseek-v4.1-flash',
      label: 'DeepSeek V4.1 Flash',
    },
    {
      engine: 'agy',
      modelId: 'gemini-4-hydrogen',
    },
  ],
};

describe('Track T67 Part B: Smart Route source availability skipping', () => {
  it('re-exports buildSmartRouteCatalogEntries and formatSmartRouteStrategyLabel from modelSelectorModel', () => {
    assert.equal(buildSmartRouteCatalogEntries, buildSmartRouteCatalogEntriesDirect);
    assert.equal(formatSmartRouteStrategyLabel, formatStrategyLabelDirect);
    assert.equal(formatSmartRouteStrategyLabel('auto'), '自动');
    assert.equal(formatSmartRouteStrategyLabel('ordered'), '按顺序用');
    assert.equal(formatSmartRouteStrategyLabel(undefined), '按顺序用');
  });

  it('skips disabled/disconnected DeepSeek V4.1 Flash (Upforce) and promotes Gemini 4 Hydrogen when absent, disabled, or unavailable', () => {
    const absentCatalog: CatalogModelEntry[] = [ACTIVE_HYDROGEN];
    const [absentEntry] = buildSmartRouteCatalogEntries([ROUTE_UPFORCE_FIRST], absentCatalog);
    assert.equal(absentEntry?.engine, 'agy');
    assert.equal(absentEntry?.supportsUltracode, false);
    assert.equal(absentEntry?.available, true);
    assert.equal(absentEntry?.defaultEffort, 'medium');
    assert.deepEqual(absentEntry?.effortLevels, ['minimal', 'low', 'medium', 'high']);
    assert.equal(absentEntry?.description, '1/2 可用 · 按顺序用 · Gemini 4 Hydrogen');

    const disabledCatalog: CatalogModelEntry[] = [{ ...ACTIVE_DEEPSEEK_UPFORCE, enabled: false }, ACTIVE_HYDROGEN];
    const [disabledEntry] = buildSmartRouteCatalogEntries([ROUTE_UPFORCE_FIRST], disabledCatalog);
    assert.equal(disabledEntry?.engine, 'agy');
    assert.equal(disabledEntry?.available, true);
    assert.equal(disabledEntry?.description, '1/2 可用 · 按顺序用 · Gemini 4 Hydrogen');

    const unavailableCatalog: CatalogModelEntry[] = [{ ...ACTIVE_DEEPSEEK_UPFORCE, available: false }, ACTIVE_HYDROGEN];
    const [unavailableEntry] = buildSmartRouteCatalogEntries([ROUTE_UPFORCE_FIRST], unavailableCatalog);
    assert.equal(unavailableEntry?.engine, 'agy');
    assert.equal(unavailableEntry?.available, true);
    assert.equal(unavailableEntry?.description, '1/2 可用 · 按顺序用 · Gemini 4 Hydrogen');
  });

  it('handles all-disconnected routes, auto strategy, unconfigured 0-source routes, custom predicate, and healthy routes', () => {
    const allDownCatalog: CatalogModelEntry[] = [
      { ...ACTIVE_DEEPSEEK_UPFORCE, available: false },
      { ...ACTIVE_HYDROGEN, enabled: false },
    ];
    const [allDown] = buildSmartRouteCatalogEntries([ROUTE_UPFORCE_FIRST], allDownCatalog);
    assert.equal(allDown?.available, false);
    assert.equal(allDown?.description, '0/2 可用 · 已全部断开');

    const autoRoute: SmartRouteRecord = {
      ...ROUTE_UPFORCE_FIRST,
      id: 'auto-route',
      strategy: 'auto',
    };
    const [autoHealthy] = buildSmartRouteCatalogEntries([autoRoute], [ACTIVE_DEEPSEEK_UPFORCE, ACTIVE_HYDROGEN]);
    assert.equal(autoHealthy?.available, true);
    assert.equal(autoHealthy?.engine, 'claude-code');
    assert.equal(autoHealthy?.description, '2 个来源 · 自动 · DeepSeek V4.1 Flash');

    const emptyRoute: SmartRouteRecord = {
      id: 'empty-route',
      name: '空路由',
      strategy: 'ordered',
      updatedAt: '2026-12-08T00:00:00Z',
      sources: [],
    };
    const [emptyEntry] = buildSmartRouteCatalogEntries([emptyRoute], [ACTIVE_HYDROGEN]);
    assert.equal(emptyEntry?.available, false);
    assert.equal(emptyEntry?.description, '0 个来源 · 未配置');

    const [customFiltered] = buildSmartRouteCatalogEntries([ROUTE_UPFORCE_FIRST], [], {
      isSourceAvailable: (src) => src.engine === 'agy',
    });
    assert.equal(customFiltered?.available, true);
    assert.equal(customFiltered?.engine, 'agy');
    assert.equal(customFiltered?.description, '1/2 可用 · 按顺序用 · gemini-4-hydrogen');

    const [healthyOrdered] = buildSmartRouteCatalogEntries([ROUTE_UPFORCE_FIRST], [ACTIVE_DEEPSEEK_UPFORCE, ACTIVE_HYDROGEN]);
    assert.equal(healthyOrdered?.available, true);
    assert.equal(healthyOrdered?.engine, 'claude-code');
    assert.equal(healthyOrdered?.description, '2 个来源 · 按顺序用 · DeepSeek V4.1 Flash');

    // Ignores synthetic route:* entries when matching concrete catalog entries
    const syntheticOnly: CatalogModelEntry[] = [{ ...ACTIVE_HYDROGEN, id: 'route:gemini-4-hydrogen' }];
    assert.equal(findMatchingCatalogEntry({ engine: 'agy', modelId: 'gemini-4-hydrogen' }, syntheticOnly), undefined);
  });
});

describe('Track T67 Part B: SmartRouteTopologyGraph route meta text overlap fix', () => {
  it('renders offlineSummary without duplicating sourceCount meta text, and renders sourceCount when offlineSummary is null', async () => {
    ensureTsxHooks();
    const { SmartRouteTopologyGraph } = await import('../src/features/settings/SmartRouteTopologyGraph.tsx');
    const providers: ClaudeProviderProfile[] = [
      { id: 'upforce', name: 'Upforce', providerKind: 'new-api', baseUrl: 'https://upforce.example.com' },
    ];
    const routesById = new Map<string, SmartRouteRecord>([[ROUTE_UPFORCE_FIRST.id, ROUTE_UPFORCE_FIRST]]);

    // Case 1: Upforce disconnected (activeClaudeProviderId = null) -> offlineSummary = "1/2 可用 · 1 已断开"
    const degradedLayout = buildSmartRouteTopologyLayout(
      [ROUTE_UPFORCE_FIRST],
      [ACTIVE_HYDROGEN],
      providers,
      [],
      [],
      { claudeProviders: providers, activeClaudeProviderId: null, agyStatus: { loggedIn: true, authSource: 'oauth' } as never },
    );
    assert.equal(degradedLayout.routes[0]?.offlineSummary, '1/2 可用 · 1 已断开');
    const degradedHtml = renderToStaticMarkup(
      createElement(SmartRouteTopologyGraph, {
        layout: degradedLayout,
        routesById,
        onClickRoute: () => undefined,
      }),
    );
    assert.equal(degradedHtml.includes('1/2 可用 · 1 已断开'), true);
    assert.equal(degradedHtml.includes('mbot-sr-route-offline-meta'), true);
    assert.equal(degradedHtml.includes('2 个来源'), false);

    // Case 2: Both sources active -> offlineSummary = null -> renders "2 个来源"
    const healthyLayout = buildSmartRouteTopologyLayout(
      [ROUTE_UPFORCE_FIRST],
      [ACTIVE_DEEPSEEK_UPFORCE, ACTIVE_HYDROGEN],
      providers,
      [],
      [],
      { claudeProviders: providers, activeClaudeProviderId: 'upforce', agyStatus: { loggedIn: true, authSource: 'oauth' } as never },
    );
    assert.equal(healthyLayout.routes[0]?.offlineSummary, null);
    const healthyHtml = renderToStaticMarkup(
      createElement(SmartRouteTopologyGraph, {
        layout: healthyLayout,
        routesById,
        onClickRoute: () => undefined,
      }),
    );
    assert.equal(healthyHtml.includes('2 个来源'), true);
    assert.equal(healthyHtml.includes('mbot-sr-route-offline-meta'), false);
  });
});
