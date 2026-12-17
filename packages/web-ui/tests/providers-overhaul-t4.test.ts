/**
 * Purpose: Unit & contract tests for Track T4 Model Providers overhaul (AGY local auth import, per-model toggles with quota preservation, disabled-model filtering, secret clearing, and rail/disabled partitioning).
 * Context: Runs directly under Node >= 22.18 type stripping without DOM or backend daemon dependencies.
 * Exports/Usage: Executed via `node --test tests/*.test.ts`.
 * Prerequisites: node:test, node:assert/strict, node:http, node:fs, node:path.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createDaemonClient } from '../src/api/daemonClient.ts';
import { resolveEffectiveCatalog } from '../src/features/model-selector/modelSelectorModel.ts';
import {
  createEmptyClaudeProviderDraft,
  draftToClaudeProviderProfile,
  profileToClaudeProviderDraft,
} from '../src/features/settings/claudeProviderModel.ts';
import {
  computeNextDisabledAgyModelIds,
  countAgyCatalogModels,
  isAntigravityConfigured,
  partitionAgyCatalogModels,
  partitionClaudeModelsByEnabled,
  partitionCustomProvidersForRail,
} from '../src/features/settings/providerSplitModel.ts';
import { filterCatalogForRoutePicker } from '../src/features/settings/smartRoutesModel.ts';
import { createDaemonStore } from '../src/store/daemonStore.ts';
import type {
  CatalogModelEntry,
  ClaudeProviderProfile,
  EnginesStatusSnapshot,
  ModelsCatalogSnapshot,
} from '../src/types/index.ts';

const WEB_UI_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const SAMPLE_CATALOG: readonly CatalogModelEntry[] = [
  { id: 'auto/gemini-4-hydrogen', name: 'Gemini 4 Hydrogen', engine: 'agy', isOrchestrator: false, effortLevels: ['low', 'high'], supportsUltracode: false, available: true, enabled: true },
  { id: 'agy/gemini-4-neon', name: 'Gemini 4 Neon', engine: 'agy', isOrchestrator: false, effortLevels: ['low', 'high'], supportsUltracode: false, available: true, enabled: false },
  { id: 'claude-sonnet-4-5', name: 'Claude Sonnet 4.5', engine: 'claude-code', providerName: 'My Relay', isOrchestrator: false, effortLevels: ['low', 'high'], supportsUltracode: true, available: true, enabled: true },
  { id: 'claude-haiku-4-5', name: 'Claude Haiku 4.5', engine: 'claude-code', providerName: 'My Relay', isOrchestrator: false, effortLevels: ['low', 'high'], supportsUltracode: true, available: true, enabled: false },
];

test('resolveEffectiveCatalog and filterCatalogForRoutePicker exclude enabled:false unless includeDisabled is true', () => {
  const snapshot: ModelsCatalogSnapshot = {
    models: [...SAMPLE_CATALOG],
    agyModes: [],
    fetchedAt: '2026-12-04T00:00:00.000Z',
    fromCache: false,
  };
  assert.deepEqual(
    resolveEffectiveCatalog(snapshot).map((m) => m.id),
    ['auto/gemini-4-hydrogen', 'claude-sonnet-4-5'],
  );
  assert.deepEqual(
    resolveEffectiveCatalog(snapshot, { includeDisabled: true }).map((m) => m.id),
    SAMPLE_CATALOG.map((m) => m.id),
  );
  assert.deepEqual(
    filterCatalogForRoutePicker(SAMPLE_CATALOG, '', 'all').map((m) => m.id),
    ['auto/gemini-4-hydrogen', 'claude-sonnet-4-5'],
  );
  assert.deepEqual(
    filterCatalogForRoutePicker(SAMPLE_CATALOG, 'neon', 'agy'),
    [],
  );
});

test('daemonStore.importAntigravityLocalAuth and updateAntigravityModels preserve AGY quota fields while updating catalog', async () => {
  const requests: Array<{ method: string; path: string; body?: string }> = [];
  const quotaGroups = [{ groupName: 'Gemini', buckets: [{ id: 'g-5h', label: '5h', window: '5h', remainingPercent: 88, resetTime: null }] }];
  const initialEngines: EnginesStatusSnapshot = {
    agy: {
      engine: 'agy',
      binaryPath: '/usr/local/bin/agy',
      customPath: null,
      isCustomPath: false,
      installed: true,
      version: '1.2.3',
      loggedIn: false,
      authSource: 'unauthenticated',
      email: null,
      subscriptionTier: null,
      quotaGroups,
      quotaStale: true,
      quotaError: 'cached-warning',
      quotaUpdatedAt: '2026-12-04T00:00:00.000Z',
      checkedAt: '2026-12-04T00:00:00.000Z',
    },
    claude: {
      engine: 'claude-code',
      binaryPath: '/usr/local/bin/claude',
      customPath: null,
      isCustomPath: false,
      installed: true,
      version: '2.1.0',
      loggedIn: true,
      authSource: 'default',
      email: null,
      subscriptionTier: null,
      quotaGroups: [],
      checkedAt: '2026-12-04T00:00:00.000Z',
    },
  };

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      requests.push({ method: req.method ?? 'GET', path: url.pathname, ...(body ? { body } : {}) });
      res.setHeader('Content-Type', 'application/json');

      if (req.method === 'GET' && url.pathname === '/api/engines/status') {
        res.end(JSON.stringify({ ok: true, data: initialEngines }));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/engines/antigravity/import-local') {
        res.end(JSON.stringify({
          ok: true,
          data: {
            imported: true,
            source: 'gemini-file',
            maskedToken: '1//0g***abcd',
            email: 'dev@example.com',
            status: { ...initialEngines.agy, loggedIn: true, authSource: 'imported-token', email: 'dev@example.com' },
          },
        }));
        return;
      }
      if (req.method === 'PUT' && url.pathname === '/api/engines/antigravity/models') {
        res.end(JSON.stringify({
          ok: true,
          data: {
            disabledModelIds: ['agy/gemini-4-neon'],
            catalog: { models: [...SAMPLE_CATALOG], agyModes: ['auto'], fetchedAt: '2026-12-04T01:00:00.000Z', fromCache: false },
          },
        }));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/models/catalog') {
        res.end(JSON.stringify({ ok: true, data: { models: [...SAMPLE_CATALOG], agyModes: ['auto'], fetchedAt: '2026-12-04T00:30:00.000Z', fromCache: false } }));
        return;
      }
      res.end(JSON.stringify({ ok: true, data: {} }));
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  try {
    const baseUrl = `http://127.0.0.1:${port}`;
    const client = createDaemonClient(baseUrl);
    const store = createDaemonStore({ initialBaseUrl: baseUrl, createClient: () => client });
    await store.refreshEnginesStatus();

    const imported = await store.importAntigravityLocalAuth({ skipLiveVerify: true });
    assert.equal(imported.source, 'gemini-file');
    assert.equal(store.getState().enginesStatus.agy.loggedIn, true);
    assert.equal(store.getState().enginesStatus.agy.email, 'dev@example.com');

    const updated = await store.updateAntigravityModels({ modelId: 'agy/gemini-4-neon', enabled: false });
    assert.deepEqual(updated.disabledModelIds, ['agy/gemini-4-neon']);
    const agyState = store.getState().enginesStatus.agy;
    assert.deepEqual(agyState.disabledModelIds, ['agy/gemini-4-neon']);
    assert.deepEqual(agyState.quotaGroups, quotaGroups);
    assert.equal(agyState.quotaStale, true);
    assert.equal(agyState.quotaError, 'cached-warning');
    assert.equal(agyState.quotaUpdatedAt, '2026-12-04T00:00:00.000Z');
    assert.equal(store.getState().modelsCatalog.models.length, 4);
    assert.ok(requests.some((r) => r.method === 'POST' && r.path === '/api/engines/antigravity/import-local'));
    assert.ok(requests.some((r) => r.method === 'PUT' && r.path === '/api/engines/antigravity/models'));
  } finally {
    server.close();
  }
});

test('claudeProviderModel loads verbatim credentials, emits explicit "" when cleared, and canonicalizes maxContextTokens as string', () => {
  const profile: ClaudeProviderProfile = {
    id: 'p1',
    name: 'Relay',
    providerKind: 'new-api',
    baseUrl: 'https://relay.example.com',
    authToken: 'sk-plain-token-1234',
    apiKey: 'sk-backup-key-5678',
    modelSlots: { maxContextTokens: '200000' },
    models: [{ id: 'claude-sonnet-4-5', enabled: true }],
  };
  const draft = profileToClaudeProviderDraft(profile);
  assert.equal(draft.authToken, 'sk-plain-token-1234');
  assert.equal(draft.apiKey, 'sk-backup-key-5678');
  assert.equal(draft.maxContextTokensText, '200000');

  const legacyNumDraft = profileToClaudeProviderDraft({ ...profile, modelSlots: { maxContextTokens: 1000000 } });
  assert.equal(legacyNumDraft.maxContextTokensText, '1000000');

  const populatedPayload = draftToClaudeProviderProfile({ ...draft, maxContextTokensText: '200000' });
  assert.equal(populatedPayload.modelSlots?.maxContextTokens, '200000');
  assert.equal(typeof populatedPayload.modelSlots?.maxContextTokens, 'string');

  const clearedPayload = draftToClaudeProviderProfile({ ...draft, authToken: '', apiKey: '   ' });
  assert.equal(clearedPayload.authToken, '');
  assert.equal(clearedPayload.apiKey, '');

  const emptyDraft = createEmptyClaudeProviderDraft('custom', 'p2');
  assert.equal(emptyDraft.authToken, '');
});

test('providerSplitModel handles AGY status, model partitioning, and custom provider rail collapsing', () => {
  assert.equal(isAntigravityConfigured({ loggedIn: false, authSource: 'unauthenticated' }), false);
  assert.equal(isAntigravityConfigured({ loggedIn: true, authSource: 'unauthenticated' }), false);
  assert.equal(isAntigravityConfigured({ loggedIn: true, authSource: 'imported-token' }), true);

  assert.deepEqual(countAgyCatalogModels(SAMPLE_CATALOG), { enabled: 1, total: 2 });
  const agyPart = partitionAgyCatalogModels(SAMPLE_CATALOG.filter((m) => m.engine === 'agy'));
  assert.deepEqual(agyPart.enabled.map((m) => m.id), ['auto/gemini-4-hydrogen']);
  assert.deepEqual(agyPart.disabled.map((m) => m.id), ['agy/gemini-4-neon']);

  assert.deepEqual(
    computeNextDisabledAgyModelIds(SAMPLE_CATALOG.filter((m) => m.engine === 'agy'), [SAMPLE_CATALOG[0]!], false),
    ['agy/gemini-4-neon', 'auto/gemini-4-hydrogen'],
  );

  const providers: ClaudeProviderProfile[] = [
    { id: 'active-1', name: 'Active', providerKind: 'new-api', authToken: 'sk-1', models: [] },
    { id: 'ready-2', name: 'Ready', providerKind: 'sub2api', authToken: 'sk-2', models: [{ id: 'm1', enabled: true }] },
    { id: 'disabled-3', name: 'AllDisabled', providerKind: 'custom', authToken: 'sk-3', models: [{ id: 'm2', enabled: false }] },
    { id: 'nocreds-4', name: 'NoCreds', providerKind: 'custom', models: [{ id: 'm3', enabled: true }] },
  ];
  const split = partitionCustomProvidersForRail(providers, 'active-1');
  assert.deepEqual(split.mainProviders.map((p) => p.id), ['active-1', 'ready-2']);
  assert.deepEqual(split.inactiveProviders.map((p) => p.id), ['disabled-3', 'nocreds-4']);

  const claudePart = partitionClaudeModelsByEnabled([
    { id: 'm1', enabled: true },
    { id: 'm2', enabled: false },
  ]);
  assert.deepEqual(claudePart.enabled.map((m) => m.id), ['m1']);
  assert.deepEqual(claudePart.disabled.map((m) => m.id), ['m2']);
});

test('Track T4 UI invariants and <= 500 line budget hold across modified/created files', () => {
  const agyPaneSrc = fs.readFileSync(path.join(WEB_UI_ROOT, 'src/features/settings/AntigravityDetailPane.tsx'), 'utf8');
  const tokenPanelSrc = fs.readFileSync(path.join(WEB_UI_ROOT, 'src/features/settings/TokenImportPanels.tsx'), 'utf8');
  const formSrc = fs.readFileSync(path.join(WEB_UI_ROOT, 'src/features/settings/CustomProviderConfigForm.tsx'), 'utf8');
  const railSrc = fs.readFileSync(path.join(WEB_UI_ROOT, 'src/features/settings/ProviderRailSidebar.tsx'), 'utf8');

  const providersZh = fs.readFileSync(path.join(WEB_UI_ROOT, 'src/i18n/locales/zh-CN/providers.json'), 'utf8');

  assert.match(agyPaneSrc, /agy\.detail\.unconfiguredCreds/);
  assert.match(agyPaneSrc, /AgyAccountsSection/);
  assert.match(agyPaneSrc, /agy\.detail\.cliPathSection/);
  assert.match(agyPaneSrc, /includeDisabled: true/);
  assert.match(tokenPanelSrc, /tokens\.importPanel\.clearCredsBtn/);
  assert.match(formSrc, /SLOT_ROWS/);
  assert.match(formSrc, /claude\.slots\.colDisplayName/);
  assert.match(railSrc, /rail\.inactiveGroup/);
  assert.match(providersZh, /未配置 MBot 凭证/);
  assert.match(providersZh, /CLI 路径与存储隔离/);
  assert.match(providersZh, /清除 MBot 凭证/);
  assert.match(providersZh, /显示名称/);
  assert.match(providersZh, /已停用 \/ 未激活/);

  const files = [
    'src/types/engines.ts',
    'src/api/daemonClientPhase6.ts',
    'src/api/daemonClient.ts',
    'src/store/daemonStoreAntigravity.ts',
    'src/store/daemonStorePhase6.ts',
    'src/features/model-selector/modelSelectorModel.ts',
    'src/features/settings/smartRoutesModel.ts',
    'src/features/settings/SmartRoutesPassiveControls.tsx',
    'src/features/settings/CustomProviderConfigForm.tsx',
    'src/features/settings/CustomProviderDetailPane.tsx',
    'src/features/settings/ClaudeProviderEditor.tsx',
    'src/features/settings/ClaudeProviderModelsSection.tsx',
    'src/features/settings/AntigravityDetailPane.tsx',
    'src/features/settings/AntigravityModelsSection.tsx',
    'src/features/settings/TokenImportPanels.tsx',
    'src/features/settings/ProviderRailSidebar.tsx',
    'src/features/settings/providerSplitModel.ts',
    'src/features/settings/EnginesSettingsSection.tsx',
    'src/features/settings/providersOverhaul.css',
  ];
  for (const rel of files) {
    const lines = fs.readFileSync(path.join(WEB_UI_ROOT, rel), 'utf8').split('\n').length;
    assert.ok(lines <= 500, `${rel} exceeded 500 lines (${lines})`);
  }
});
