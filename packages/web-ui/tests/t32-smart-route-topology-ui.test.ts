/**
 * Purpose: Pure unit tests for Track T32 Pillar C 3-column SmartRouteTopologyGraph, tier/strategy helpers, and dry-run client wiring.
 * Context: Runs under Node >= 22.18 native type stripping with zero DOM dependencies.
 * Exports/Usage: Executed via `node --test packages/web-ui/tests/t32-smart-route-topology-ui.test.ts`.
 * Prerequisites: node:test, node:assert/strict, ../src/features/settings/smartRouteTopologyModel.ts, ../src/api/agyApiProvidersClient.ts.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildAgyApiProvidersClientMethods } from '../src/api/agyApiProvidersClient.ts';
import type { DaemonApiClient } from '../src/api/daemonClient.ts';
import { inferDefaultSmartRouteSourceTier } from '../src/features/settings/providerAvailability.ts';
import {
  buildSmartRouteTopologyLayout,
  buildSmartRouteUpsertPayload,
  classifyQuotaTone,
  computeConnectedNodeIds,
  computeTightestAccountQuotaPercent,
  formatAgyAccountPoolStatus,
  updateRouteSourceTier,
} from '../src/features/settings/smartRouteTopologyModel.ts';
import { createDaemonStore } from '../src/store/daemonStore.ts';
import type {
  AgyApiProviderProfile,
  AntigravityAccountSummary,
  CatalogModelEntry,
  ClaudeProviderProfile,
  SmartRouteDryRunResult,
  SmartRouteRecord,
} from '../src/types/index.ts';

const WEB_UI_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function makeAccount(
  id: string,
  overrides: Partial<AntigravityAccountSummary> = {},
): AntigravityAccountSummary {
  return {
    id,
    label: id,
    email: `${id}@example.com`,
    fingerprint: `fp-${id}`,
    subscriptionTier: 'pro',
    paused: false,
    weight: 1,
    concurrencyLimit: 2,
    activeLeases: 0,
    status: 'ready',
    verificationRequired: false,
    verificationUrl: null,
    quotaGroups: [
      {
        groupName: 'Gemini',
        buckets: [
          { id: '5h', label: '5h', window: '5h', remainingPercent: 80, resetTime: null },
          { id: 'weekly', label: 'Weekly', window: 'weekly', remainingPercent: 25, resetTime: null },
        ],
      },
    ],
    quotaUpdatedAt: null,
    cooldownUntil: null,
    lastError: null,
    isDefault: id === 'acc-1',
    createdAt: '2026-12-07T00:00:00Z',
    updatedAt: '2026-12-07T00:00:00Z',
    ...overrides,
  };
}

const SAMPLE_CATALOG: readonly CatalogModelEntry[] = [
  {
    id: 'gemini-2.5-pro',
    name: 'Gemini 2.5 Pro',
    engine: 'agy',
    providerName: 'Antigravity',
    isOrchestrator: false,
    effortLevels: ['low', 'medium', 'high'],
    supportsUltracode: false,
    available: true,
  },
  {
    id: 'gemini-2.5-flash',
    name: 'Gemini 2.5 Flash',
    engine: 'agy',
    providerId: 'agy-api-1',
    providerName: 'Gemini Relay',
    isOrchestrator: false,
    effortLevels: ['low', 'medium'],
    supportsUltracode: false,
    available: true,
  },
  {
    id: 'claude-sonnet-4-5',
    name: 'Claude Sonnet 4.5',
    engine: 'claude-code',
    providerId: 'cpa-1',
    providerName: 'CPA Relay',
    isOrchestrator: false,
    effortLevels: ['medium', 'high'],
    supportsUltracode: true,
    available: true,
  },
];

const CLAUDE_PROVIDERS: readonly ClaudeProviderProfile[] = [
  { id: 'cpa-1', name: 'CPA Relay', providerKind: 'new-api', baseUrl: 'https://cpa.example.com' },
];

const AGY_API_PROVIDERS: readonly AgyApiProviderProfile[] = [
  {
    id: 'agy-api-1',
    name: 'Gemini Relay',
    baseUrl: 'https://gemini-proxy.example.com',
    hasApiKey: true,
    models: [{ id: 'gemini-2.5-flash', displayName: 'Gemini 2.5 Flash', enabled: true }],
    enabled: true,
    createdAt: '2026-12-07T00:00:00Z',
    updatedAt: '2026-12-07T00:00:00Z',
  },
];

test('computeTightestAccountQuotaPercent, classifyQuotaTone, and formatAgyAccountPoolStatus handle pool states', () => {
  const emptyAcc = makeAccount('empty', { quotaGroups: [] });
  assert.equal(computeTightestAccountQuotaPercent(emptyAcc), null);
  assert.equal(classifyQuotaTone(null), 'neutral');

  const warnAcc = makeAccount('warn');
  assert.equal(computeTightestAccountQuotaPercent(warnAcc), 25);
  assert.equal(classifyQuotaTone(25), 'warn');
  assert.equal(classifyQuotaTone(30), 'neutral');
  assert.equal(classifyQuotaTone(9), 'danger');

  assert.deepEqual(formatAgyAccountPoolStatus('ready'), { label: '就绪', tone: 'ready' });
  assert.deepEqual(formatAgyAccountPoolStatus('cooldown'), { label: '冷却中', tone: 'cooldown' });
  assert.deepEqual(formatAgyAccountPoolStatus('paused'), { label: '已暂停', tone: 'paused' });
  assert.deepEqual(formatAgyAccountPoolStatus('verification-required'), { label: '需重登', tone: 'warning' });
  assert.deepEqual(formatAgyAccountPoolStatus('verification_required'), { label: '需重登', tone: 'warning' });
  assert.deepEqual(formatAgyAccountPoolStatus('auth_error'), { label: '需重登', tone: 'warning' });
});

test('buildSmartRouteTopologyLayout switches between 2-column and 3-column modes and computes bidirectional chains', () => {
  const routes: SmartRouteRecord[] = [
    {
      id: 'partner',
      name: '伙伴模型',
      strategy: 'auto',
      updatedAt: '2026-12-07T00:00:00Z',
      sources: [
        { engine: 'agy', modelId: 'gemini-2.5-pro', tier: 'primary' },
        { engine: 'claude-code', providerId: 'cpa-1', modelId: 'claude-sonnet-4-5', tier: 'fallback' },
      ],
    },
    {
      id: 'api-only',
      name: '仅 API 路由',
      strategy: 'ordered',
      updatedAt: '2026-12-07T00:00:00Z',
      sources: [
        { engine: 'agy', providerId: 'agy-api-1', modelId: 'gemini-2.5-flash' },
        { engine: 'claude-code', providerId: 'cpa-1', modelId: 'claude-sonnet-4-5' },
      ],
    },
  ];

  // 2-column mode when agyAccounts is empty
  const twoCol = buildSmartRouteTopologyLayout(routes, SAMPLE_CATALOG, CLAUDE_PROVIDERS, AGY_API_PROVIDERS, []);
  assert.equal(twoCol.hasAccountsColumn, false);
  assert.equal(twoCol.accounts.length, 0);
  assert.equal(twoCol.edgesSourceToAccount.length, 0);
  assert.equal(twoCol.routes.length, 2);
  assert.equal(twoCol.sources.length, 3);

  // 3-column mode when agyAccounts is populated
  const accounts = [
    makeAccount('acc-1', { activeLeases: 1 }),
    makeAccount('acc-2', { paused: true, status: 'paused', quotaGroups: [] }),
  ];
  const threeCol = buildSmartRouteTopologyLayout(
    routes,
    SAMPLE_CATALOG,
    CLAUDE_PROVIDERS,
    AGY_API_PROVIDERS,
    accounts,
    { claudeProviders: CLAUDE_PROVIDERS, activeClaudeProviderId: 'cpa-1', agyAccounts: accounts, agyApiProviders: AGY_API_PROVIDERS },
  );
  assert.equal(threeCol.hasAccountsColumn, true);
  assert.equal(threeCol.accounts.length, 2);
  assert.equal(threeCol.accounts[0]?.enabled, true);
  assert.equal(threeCol.accounts[0]?.remainingPercent, 25);
  assert.equal(threeCol.accounts[1]?.enabled, false);
  assert.equal(threeCol.accounts[1]?.statusLabel, '已暂停');
  // Only the AGY OAuth pool source (gemini-2.5-pro) connects to the 2 accounts
  assert.equal(threeCol.edgesSourceToAccount.length, 2);
  assert.equal(threeCol.edgesSourceToAccount[0]?.isOffline, false);
  assert.equal(threeCol.edgesSourceToAccount[1]?.isOffline, true);

  // Hovering Col 1 route 'partner' highlights its 2 sources + both accounts, excluding 'api-only' and 'gemini-2.5-flash'
  const fromPartner = computeConnectedNodeIds('route:partner', threeCol);
  assert.equal(fromPartner.nodeIds.has('route:partner'), true);
  assert.equal(fromPartner.nodeIds.has('route:api-only'), false);
  assert.equal(fromPartner.nodeIds.has('source:agy::::gemini-2.5-pro'), true);
  assert.equal(fromPartner.nodeIds.has('source:claude-code::cpa-1::claude-sonnet-4-5'), true);
  assert.equal(fromPartner.nodeIds.has('source:agy::agy-api-1::gemini-2.5-flash'), false);
  assert.equal(fromPartner.nodeIds.has('account:acc-1'), true);
  assert.equal(fromPartner.nodeIds.has('account:acc-2'), true);

  // Hovering Col 1 route 'api-only' does NOT highlight accounts
  const fromApiOnly = computeConnectedNodeIds('route:api-only', threeCol);
  assert.equal(fromApiOnly.nodeIds.has('account:acc-1'), false);
  assert.equal(fromApiOnly.nodeIds.has('source:agy::agy-api-1::gemini-2.5-flash'), true);

  // Hovering Col 3 account highlights ONLY OAuth pool source + 'partner', excluding custom Claude & Gemini API sources
  const fromAcc1 = computeConnectedNodeIds('account:acc-1', threeCol);
  assert.equal(fromAcc1.nodeIds.has('account:acc-1'), true);
  assert.equal(fromAcc1.nodeIds.has('account:acc-2'), false);
  assert.equal(fromAcc1.nodeIds.has('source:agy::::gemini-2.5-pro'), true);
  assert.equal(fromAcc1.nodeIds.has('source:agy::agy-api-1::gemini-2.5-flash'), false);
  assert.equal(fromAcc1.nodeIds.has('source:claude-code::cpa-1::claude-sonnet-4-5'), false);
  assert.equal(fromAcc1.nodeIds.has('route:partner'), true);
  assert.equal(fromAcc1.nodeIds.has('route:api-only'), false);

  // Hovering null returns empty highlight
  const empty = computeConnectedNodeIds(null, threeCol);
  assert.equal(empty.nodeIds.size, 0);
  assert.equal(empty.edgeIds.size, 0);
});

test('buildSmartRouteTopologyLayout marks disabled/missing AGY API provider sources as offline with reason label', () => {
  const routes: SmartRouteRecord[] = [
    {
      id: 'r1',
      name: '反代路由',
      strategy: 'ordered',
      updatedAt: '2026-12-07T00:00:00Z',
      sources: [
        { engine: 'agy', providerId: 'agy-disabled', modelId: 'gemini-2.5-flash' },
        { engine: 'agy', providerId: 'agy-nokey', modelId: 'gemini-2.5-pro' },
        { engine: 'agy', providerId: 'agy-deleted', modelId: 'gemini-2.0-flash' },
      ],
    },
  ];
  const providers: AgyApiProviderProfile[] = [
    { ...AGY_API_PROVIDERS[0]!, id: 'agy-disabled', name: '停用反代', enabled: false },
    { ...AGY_API_PROVIDERS[0]!, id: 'agy-nokey', name: '无密钥反代', hasApiKey: false, enabled: true },
  ];

  const layout = buildSmartRouteTopologyLayout(routes, SAMPLE_CATALOG, [], providers, []);
  assert.equal(layout.sources[0]?.available, false);
  assert.equal(layout.sources[0]?.offlineLabel, '已停用');
  assert.equal(layout.sources[0]?.providerLabel, '停用反代');
  assert.equal(layout.sources[1]?.available, false);
  assert.equal(layout.sources[1]?.offlineLabel, '未配置密钥');
  assert.equal(layout.sources[2]?.available, false);
  assert.equal(layout.sources[2]?.offlineLabel, '已删除');
  assert.equal(layout.edgesRouteToSource.every((e) => e.isOffline), true);
});

test('inferDefaultSmartRouteSourceTier, updateRouteSourceTier, and buildSmartRouteUpsertPayload preserve strategy and tiers', () => {
  const oauthSrc = { engine: 'agy' as const, modelId: 'gemini-2.5-pro' };
  const apiSrc = { engine: 'agy' as const, providerId: 'agy-api-1', modelId: 'gemini-2.5-flash' };
  const claudeSrc = { engine: 'claude-code' as const, providerId: 'cpa-1', modelId: 'claude-sonnet-4-5' };

  assert.equal(inferDefaultSmartRouteSourceTier(oauthSrc), 'primary');
  assert.equal(inferDefaultSmartRouteSourceTier(apiSrc), 'fallback');
  assert.equal(inferDefaultSmartRouteSourceTier({ ...claudeSrc, tier: 'secondary' }), 'secondary');

  const updated = updateRouteSourceTier([oauthSrc, apiSrc], 1, 'secondary');
  assert.equal(updated[1]?.tier, 'secondary');
  assert.equal(updateRouteSourceTier(updated, 99, 'primary').length, 2);

  const autoPayload = buildSmartRouteUpsertPayload('partner', ' 伙伴模型 ', ' 自动分层 ', 'auto', updated);
  assert.equal(autoPayload.strategy, 'auto');
  assert.equal(autoPayload.sources[0]?.tier, 'primary');
  assert.equal(autoPayload.sources[1]?.tier, 'secondary');

  const orderedPayload = buildSmartRouteUpsertPayload('partner', '伙伴模型', '', 'ordered', updated);
  assert.equal(orderedPayload.strategy, 'ordered');
  assert.equal(orderedPayload.sources[1]?.tier, 'secondary');
});

test('dryRunSmartRoute client & store hit POST /api/smart-routes/:id/dry-run and return attribution payload', async () => {
  const calls: Array<{ method: string; path: string; body: unknown }> = [];
  const dryRunResponse: SmartRouteDryRunResult = {
    routeId: 'partner',
    strategy: 'auto',
    selectedSource: { engine: 'agy', modelId: 'gemini-2.5-pro', tier: 'primary' },
    selectedTier: 'primary',
    selectedAccount: { id: 'acc-1', label: 'Primary', email: 'acc-1@example.com', remainingPercent: 68 },
    skippedSources: [
      { sourceKey: 'agy::agy-api-1::gemini-2.5-flash', engine: 'agy', providerId: 'agy-api-1', modelId: 'gemini-2.5-flash', tier: 'fallback', reason: '主档位已就绪，无需回退' },
    ],
    explanation: '已按「自动」策略命中主力档 Antigravity 账号 acc-1@example.com（剩余 68%）。',
  };

  const clientMethods = buildAgyApiProvidersClientMethods(
    async () => ({ providers: [] }) as never,
    async (method, reqPath, body) => {
      calls.push({ method, path: reqPath, body });
      return dryRunResponse as never;
    },
  );
  const resFromClient = await clientMethods.dryRunSmartRoute('partner/test');
  assert.equal(calls[0]?.method, 'POST');
  assert.equal(calls[0]?.path, '/api/smart-routes/partner%2Ftest/dry-run');
  assert.deepEqual(resFromClient, dryRunResponse);

  const store = createDaemonStore({
    createClient: () => ({ dryRunSmartRoute: clientMethods.dryRunSmartRoute } as unknown as DaemonApiClient),
  });
  const resFromStore = await store.dryRunSmartRoute('partner');
  assert.equal(calls[1]?.path, '/api/smart-routes/partner/dry-run');
  assert.deepEqual(resFromStore, dryRunResponse);
});

test('Pillar C files stay <= 500 lines and wire topology, strategy/tier, and dry-run components', () => {
  const readSrc = (rel: string) => fs.readFileSync(path.join(WEB_UI_ROOT, rel), 'utf8');
  const ownedNonTest = [
    'src/features/settings/smartRouteTopologyModel.ts',
    'src/features/settings/SmartRouteTopologyGraph.tsx',
    'src/features/settings/SmartRouteDryRunPanel.tsx',
    'src/features/settings/SmartRouteStrategyControls.tsx',
    'src/features/settings/smartRouteTopology.css',
    'src/features/settings/SmartRoutesDetailPane.tsx',
    'src/features/settings/SmartRouteEditor.tsx',
  ];

  for (const rel of ownedNonTest) {
    const content = readSrc(rel);
    const lines = content.split('\n').length - (content.endsWith('\n') ? 1 : 0);
    assert.ok(lines <= 500, `${rel} exceeds 500 lines (${lines})`);
  }

  const detailPane = readSrc('src/features/settings/SmartRoutesDetailPane.tsx');
  const providersZh = readSrc('src/i18n/locales/zh-CN/providers.json');
  assert.match(detailPane, /SmartRouteTopologyGraph/);
  assert.match(detailPane, /SmartRouteDryRunCard/);
  assert.match(detailPane, /routes\.dryRun\.tryBtn/);
  assert.match(providersZh, /试一下/);

  const editor = readSrc('src/features/settings/SmartRouteEditor.tsx');
  assert.match(editor, /SmartRouteStrategySelector/);
  assert.match(editor, /SmartRouteDryRunPanel/);
  assert.match(editor, /agyApiProviders/);
});
