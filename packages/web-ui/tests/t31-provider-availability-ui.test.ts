/**
 * Purpose: Pure unit tests for Track T31 provider availability, Smart Route offline states, delete cascade sync, and Claude UI hiding.
 * Context: Runs under Node >= 22.18 native type stripping with zero DOM dependencies.
 * Exports/Usage: Executed via `node --test packages/web-ui/tests/t31-provider-availability-ui.test.ts`.
 * Prerequisites: node:test, node:assert/strict, ../src/features/settings/providerAvailability.ts, ../src/store/daemonStore.ts.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  filterCatalogForRoutePicker,
} from '../src/features/settings/smartRoutesModel.ts';
import {
  findFirstAvailableSourceIndex,
  formatPassiveSummary,
  getSmartRouteSourceAvailability,
  isAgyHarnessAvailable,
  isClaudeHarnessAvailable,
  shouldShowClaudeCatalogTab,
  summarizeRouteAvailability,
  type ProviderAvailabilityContext,
} from '../src/features/settings/providerAvailability.ts';
import { createDaemonStore } from '../src/store/daemonStore.ts';
import type { DaemonApiClient } from '../src/api/daemonClient.ts';
import {
  createEmptyEngineStatus,
  type AntigravityAccountSummary,
  type CatalogModelEntry,
  type ClaudeProviderProfile,
  type SmartRouteRecord,
  type SmartRouteSource,
} from '../src/types/index.ts';

const WEB_UI_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const CPA_PROVIDER: ClaudeProviderProfile = {
  id: 'cpa-1',
  name: 'CPA Relay',
  providerKind: 'new-api',
  baseUrl: 'https://cpa.example.com',
};

const AGY_ACCOUNT: AntigravityAccountSummary = {
  id: 'agy-1',
  label: 'Primary AGY',
  email: 'dev@example.com',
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
  createdAt: '2026-12-07T00:00:00Z',
  updatedAt: '2026-12-07T00:00:00Z',
};

test('isClaudeHarnessAvailable checks non-null activeClaudeProviderId matching a configured profile', () => {
  assert.equal(isClaudeHarnessAvailable([], null), false);
  assert.equal(isClaudeHarnessAvailable([CPA_PROVIDER], null), false);
  assert.equal(isClaudeHarnessAvailable([CPA_PROVIDER], 'other-id'), false);
  assert.equal(isClaudeHarnessAvailable([CPA_PROVIDER], 'cpa-1'), true);
});

test('isAgyHarnessAvailable handles accounts pool and loggedIn authSource states', () => {
  const unauth = createEmptyEngineStatus('agy');
  const loggedIn = { ...unauth, loggedIn: true, authSource: 'default' as const };
  const loggedInUnauthSource = { ...unauth, loggedIn: true, authSource: 'unauthenticated' as const };

  assert.equal(isAgyHarnessAvailable([], unauth), false);
  assert.equal(isAgyHarnessAvailable(undefined, loggedInUnauthSource), false);
  assert.equal(isAgyHarnessAvailable([AGY_ACCOUNT], unauth), true);
  assert.equal(isAgyHarnessAvailable([], loggedIn), true);
  assert.equal(isAgyHarnessAvailable(undefined, null), false);
});

test('getSmartRouteSourceAvailability detects active, disconnected, and missing sources across engines', () => {
  const cpaSource: SmartRouteSource = { engine: 'claude-code', providerId: 'cpa-1', modelId: 'claude-sonnet-4-5' };
  const genericClaudeSource: SmartRouteSource = { engine: 'claude-code', modelId: 'claude-opus-4-6' };
  const agySource: SmartRouteSource = { engine: 'agy', modelId: 'gemini-2.5-flash' };

  const activeCtx: ProviderAvailabilityContext = {
    claudeProviders: [CPA_PROVIDER],
    activeClaudeProviderId: 'cpa-1',
    agyAccounts: [AGY_ACCOUNT],
    agyStatus: createEmptyEngineStatus('agy'),
  };
  assert.deepEqual(getSmartRouteSourceAvailability(cpaSource, activeCtx), { available: true });
  assert.deepEqual(getSmartRouteSourceAvailability(genericClaudeSource, activeCtx), { available: true });
  assert.deepEqual(getSmartRouteSourceAvailability(agySource, activeCtx), { available: true });

  const disabledCpaCtx: ProviderAvailabilityContext = {
    claudeProviders: [CPA_PROVIDER],
    activeClaudeProviderId: null,
    agyAccounts: [],
    agyStatus: createEmptyEngineStatus('agy'),
  };
  assert.deepEqual(getSmartRouteSourceAvailability(cpaSource, disabledCpaCtx), { available: false, reason: 'disconnected' });
  assert.deepEqual(getSmartRouteSourceAvailability(genericClaudeSource, disabledCpaCtx), { available: false, reason: 'disconnected' });
  assert.deepEqual(getSmartRouteSourceAvailability(agySource, disabledCpaCtx), { available: false, reason: 'disconnected' });

  const deletedCpaCtx: ProviderAvailabilityContext = {
    claudeProviders: [],
    activeClaudeProviderId: null,
  };
  assert.deepEqual(getSmartRouteSourceAvailability(cpaSource, deletedCpaCtx), { available: false, reason: 'missing' });
  assert.deepEqual(getSmartRouteSourceAvailability(agySource, deletedCpaCtx), { available: true });
});

test('findFirstAvailableSourceIndex and summarizeRouteAvailability compute fallback index and offline summary', () => {
  const sources: SmartRouteSource[] = [
    { engine: 'claude-code', providerId: 'cpa-1', modelId: 'claude-haiku-4-5' },
    { engine: 'claude-code', providerId: 'cpa-1', modelId: 'claude-sonnet-4-5' },
    { engine: 'claude-code', providerId: 'cpa-1', modelId: 'claude-opus-4-6' },
    { engine: 'agy', modelId: 'gemini-2.5-flash' },
  ];
  const disconnectedCtx: ProviderAvailabilityContext = {
    claudeProviders: [CPA_PROVIDER],
    activeClaudeProviderId: null,
    agyAccounts: [AGY_ACCOUNT],
  };

  assert.equal(findFirstAvailableSourceIndex(sources, disconnectedCtx), 3);
  assert.deepEqual(summarizeRouteAvailability(sources, disconnectedCtx), {
    availableCount: 1,
    offlineCount: 3,
    deletedCount: 0,
    disconnectedCount: 3,
    totalCount: 4,
    summaryLabel: '1/4 可用 · 3 已断开',
  });

  const allReadyCtx: ProviderAvailabilityContext = {
    claudeProviders: [CPA_PROVIDER],
    activeClaudeProviderId: 'cpa-1',
    agyAccounts: [AGY_ACCOUNT],
  };
  assert.equal(findFirstAvailableSourceIndex(sources, allReadyCtx), 0);
  assert.deepEqual(summarizeRouteAvailability(sources, allReadyCtx), {
    availableCount: 4,
    offlineCount: 0,
    deletedCount: 0,
    disconnectedCount: 0,
    totalCount: 4,
    summaryLabel: null,
  });

  const allDownCtx: ProviderAvailabilityContext = {
    claudeProviders: [],
    activeClaudeProviderId: null,
    agyAccounts: [],
    agyStatus: createEmptyEngineStatus('agy'),
  };
  assert.equal(findFirstAvailableSourceIndex(sources, allDownCtx), -1);
});

test('formatPassiveSummary and shouldShowClaudeCatalogTab reflect claude availability', () => {
  assert.equal(formatPassiveSummary({ agy: 'flash_lite', 'claude-code': 'haiku' }, false), 'AGY flash_lite');
  assert.equal(formatPassiveSummary(null, false), 'AGY inherit');
  assert.equal(formatPassiveSummary({ agy: 'pro', 'claude-code': 'sonnet' }, true), 'AGY pro · Claude sonnet');

  const agyOnlyCatalog: CatalogModelEntry[] = [
    { id: 'gemini-2.5-flash', name: 'Gemini 2.5 Flash', engine: 'agy', isOrchestrator: false, effortLevels: ['low'], supportsUltracode: false, available: true },
  ];
  const unavailableClaudeCatalog: CatalogModelEntry[] = [
    ...agyOnlyCatalog,
    { id: 'claude-sonnet-4-5', name: 'Claude Sonnet 4.5', engine: 'claude-code', isOrchestrator: false, effortLevels: ['high'], supportsUltracode: true, available: false },
  ];
  const readyClaudeCatalog: CatalogModelEntry[] = [
    ...agyOnlyCatalog,
    { id: 'claude-sonnet-4-5', name: 'Claude Sonnet 4.5', engine: 'claude-code', isOrchestrator: false, effortLevels: ['high'], supportsUltracode: true, available: true, enabled: true },
  ];

  assert.equal(shouldShowClaudeCatalogTab(false, agyOnlyCatalog), false);
  assert.equal(shouldShowClaudeCatalogTab(false, unavailableClaudeCatalog), false);
  assert.equal(shouldShowClaudeCatalogTab(false, readyClaudeCatalog), true);
  assert.equal(shouldShowClaudeCatalogTab(true, agyOnlyCatalog), true);

  // Route picker hides all claude-code entries under 'all' when claudeAvailable is false
  assert.deepEqual(
    filterCatalogForRoutePicker(readyClaudeCatalog, '', 'all', { claudeAvailable: false }).map((m) => m.id),
    ['gemini-2.5-flash'],
  );
  assert.deepEqual(
    filterCatalogForRoutePicker(readyClaudeCatalog, '', 'all', { claudeAvailable: true }).map((m) => m.id),
    ['gemini-2.5-flash', 'claude-sonnet-4-5'],
  );
});

test('deleteClaudeProvider immediately syncs smartRoutes from response or falls back to listSmartRoutes', async () => {
  const prunedRoutes: SmartRouteRecord[] = [
    {
      id: 'helper',
      name: '辅助模型',
      strategy: 'ordered',
      updatedAt: '2026-12-07T01:00:00Z',
      sources: [{ engine: 'agy', modelId: 'gemini-2.5-flash' }],
    },
  ];
  let listCalls = 0;

  const mockClient = {
    deleteClaudeProvider: async () => ({
      deletedId: 'cpa-1',
      providers: [],
      activeProviderId: null,
      prunedRouteSourcesCount: 2,
      smartRoutes: prunedRoutes,
    }),
    listSmartRoutes: async () => {
      listCalls += 1;
      return prunedRoutes;
    },
    getModelsCatalog: async () => ({ models: [], agyModes: [], fetchedAt: '', fromCache: true }),
    getEnginesStatus: async () => ({ agy: createEmptyEngineStatus('agy'), claude: createEmptyEngineStatus('claude-code') }),
  } as unknown as DaemonApiClient;

  const store = createDaemonStore({ createClient: () => mockClient });
  await store.deleteClaudeProvider('cpa-1');
  assert.equal(listCalls, 0);
  assert.deepEqual(store.getState().smartRoutes, prunedRoutes);

  const fallbackClient = {
    ...mockClient,
    deleteClaudeProvider: async () => ({
      deletedId: 'cpa-1',
      providers: [],
      activeProviderId: null,
    }),
  } as unknown as DaemonApiClient;

  const storeFallback = createDaemonStore({ createClient: () => fallbackClient });
  await storeFallback.deleteClaudeProvider('cpa-1');
  assert.equal(listCalls, 1);
  assert.deepEqual(storeFallback.getState().smartRoutes, prunedRoutes);
});

test('T31 UI modules wire offline indicators and Claude visibility guards while preserving ProviderRailSidebar', () => {
  const readSrc = (rel: string) => fs.readFileSync(path.join(WEB_UI_ROOT, rel), 'utf8');

  const smartRoutesCss = readSrc('src/features/settings/smartRoutes.css');
  for (const cls of [
    '.mbot-sr-ordered-row--offline',
    '.mbot-sr-source-pill--offline',
    '.mbot-sr-badge--offline',
    '.mbot-sr-graph-node--offline',
    '.mbot-sr-edge--offline',
    '.mbot-sr-route-offline-meta',
  ]) {
    assert.ok(smartRoutesCss.includes(cls), `smartRoutes.css missing ${cls}`);
  }

  assert.match(readSrc('src/features/settings/SmartRoutesPassiveControls.tsx'), /showClaude\?:\s*boolean/);
  assert.match(readSrc('src/features/settings/SmartRoutesDefaultsSection.tsx'), /formatPassiveSummary/);
  assert.match(readSrc('src/features/settings/SmartRoutesDefaultsSection.tsx'), /showClaude=\{claudeAvailable\}/);
  assert.match(readSrc('src/features/settings/SmartRouteEditor.tsx'), /getSmartRouteSourceAvailability/);
  assert.match(readSrc('src/features/settings/SmartRouteEditor.tsx'), /findFirstAvailableSourceIndex/);
  assert.match(readSrc('src/features/settings/SmartRouteEditor.tsx'), /filterCatalogForRoutePicker\(catalog,\s*query,\s*effectiveFilter,\s*\{\s*claudeAvailable\s*\}\)/);
  assert.match(readSrc('src/features/settings/SmartRoutesDetailPane.tsx'), /summarizeRouteAvailability/);
  assert.match(readSrc('src/features/settings/ModelsCatalogTable.tsx'), /shouldShowClaudeCatalogTab/);
  assert.match(readSrc('src/features/settings/GeneralSettingsSection.tsx'), /isClaudeHarnessAvailable/);
  assert.match(readSrc('src/features/partners/PartnerModelSubpage.tsx'), /showClaude=\{claudeAvailable\}/);
  assert.match(readSrc('src/features/model-selector/ModelSelectorRail.tsx'), /isClaudeHarnessAvailable/);

  // Provider re-enablement rail remains completely intact
  const railSidebar = readSrc('src/features/settings/ProviderRailSidebar.tsx');
  const providersZh = readSrc('src/i18n/locales/zh-CN/providers.json');
  assert.match(railSidebar, /rail\.inactiveGroup/);
  assert.match(railSidebar, /rail\.addProvider/);
  assert.match(providersZh, /已停用 \/ 未激活/);
  assert.match(providersZh, /添加供应商/);
});
