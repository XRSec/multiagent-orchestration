/**
 * Purpose: Unit & integration tests for Claude Code structured provider management (state/model helpers, payload building, client/store CRUD & /v1/models fetch).
 * Context: Runs under Node >= 22.18 native type stripping with zero DOM dependencies.
 * Exports/Usage: Executed via `npm --prefix packages/web-ui run test`.
 * Prerequisites: node:test, node:assert/strict, node:http, ../src/api/daemonClient.ts, ../src/store/daemonStore.ts.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { createDaemonClient } from '../src/api/daemonClient.ts';
import {
  CLAUDE_PROVIDER_PRESETS,
  addManualClaudeModel,
  applySnippetToClaudeDraft,
  autoFillClaudeModelSlots,
  buildFetchModelsInput,
  countEnabledClaudeModels,
  createEmptyClaudeProviderDraft,
  draftToClaudeProviderProfile,
  filterClaudeProviderModels,
  mergeFetchedClaudeModels,
  normalizeClaudeProviderBaseUrl,
  profileToClaudeProviderDraft,
  setFilteredClaudeModelsEnabled,
  toggleClaudeModelEnabled,
  validateClaudeProviderDraft,
} from '../src/features/settings/claudeProviderModel.ts';
import {
  filterAgyCatalogModels,
  isProviderSelectionMatch,
  reconcileProviderSelection,
  resolveDefaultProviderSelection,
  resolveProviderBadgeInitial,
} from '../src/features/settings/providerSplitModel.ts';
import { createDaemonStore, type EventSourceLike } from '../src/store/daemonStore.ts';
import {
  FALLBACK_CATALOG_MODELS,
  filterCatalogModels,
  resolveActiveCustomProviderName,
  resolveEffectiveCatalog,
  resolveRailHeaderTitle,
} from '../src/features/model-selector/modelSelectorModel.ts';
import type { CatalogModelEntry, ClaudeProviderProfile, ModelsCatalogSnapshot } from '../src/types/index.ts';

class NoopEventSource implements EventSourceLike {
  readonly url: string;
  readyState = 1;
  onopen: ((event: unknown) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  constructor(url: string) {
    this.url = url;
  }
  addEventListener(): void {}
  close(): void {
    this.readyState = 2;
  }
}

test('claudeProviderModel converts drafts & profiles, normalizes URLs, validates fields, and builds fetch-models payloads', () => {
  assert.equal(CLAUDE_PROVIDER_PRESETS.length, 5);
  assert.equal(normalizeClaudeProviderBaseUrl(' "relay.example.com/v1/" '), 'https://relay.example.com/v1');
  assert.equal(normalizeClaudeProviderBaseUrl('localhost:3000/'), 'http://localhost:3000');

  const defaultDraft = createEmptyClaudeProviderDraft(undefined, 'custom-1');
  assert.equal(defaultDraft.providerKind, 'custom');
  assert.equal(defaultDraft.baseUrl, '');
  assert.match(validateClaudeProviderDraft(defaultDraft) ?? '', /供应商名称/);
  assert.match(validateClaudeProviderDraft({ ...defaultDraft, name: 'My Custom' }) ?? '', /Base URL/);

  const officialDraft = createEmptyClaudeProviderDraft('anthropic-official', 'official-1');
  assert.equal(officialDraft.baseUrl, 'https://api.anthropic.com');
  assert.equal(validateClaudeProviderDraft(officialDraft), null);

  const newApiDraft = createEmptyClaudeProviderDraft('new-api', 'relay-1');
  assert.match(validateClaudeProviderDraft(newApiDraft) ?? '', /供应商名称/);

  const populatedDraft = {
    ...newApiDraft,
    name: 'My New-API',
    baseUrl: 'newapi.internal/anthropic/',
    authToken: '"sk-token-12345678"',
    customHeadersText: 'X-Tenant: acme\nX-Env: prod',
    websiteUrl: 'console.newapi.internal',
    defaultModel: 'claude-sonnet-4-5',
    fableModel: 'fable-custom',
    fableName: 'Fable Pro',
    opusModel: 'claude-opus-4-6',
    opusName: 'Opus 4.6',
    sonnetModel: 'claude-sonnet-4-5',
    haikuModel: 'claude-haiku-4-5',
    subagentModel: 'claude-haiku-4-5',
    maxContextTokensText: '200000',
    models: [
      { id: 'claude-opus-4-6', displayName: 'Claude Opus 4.6', enabled: true, source: 'fetched' },
      { id: 'claude-sonnet-4-5', displayName: 'Claude Sonnet 4.5', enabled: false, source: 'fetched' },
    ],
  };

  assert.equal(validateClaudeProviderDraft(populatedDraft), null);
  const profile = draftToClaudeProviderProfile(populatedDraft);
  assert.equal(profile.id, 'relay-1');
  assert.equal(profile.baseUrl, 'https://newapi.internal/anthropic');
  assert.equal(profile.authToken, 'sk-token-12345678');
  assert.deepEqual(profile.customHeaders, { 'X-Tenant': 'acme', 'X-Env': 'prod' });
  assert.equal(profile.websiteUrl, 'https://console.newapi.internal');
  assert.equal(profile.modelSlots?.fableModel, 'fable-custom');
  assert.equal(profile.modelSlots?.fableName, 'Fable Pro');
  assert.equal(profile.modelSlots?.maxContextTokens, '200000');
  assert.equal(profile.models?.length, 2);

  const roundTripped = profileToClaudeProviderDraft(profile);
  assert.equal(roundTripped.name, 'My New-API');
  assert.equal(roundTripped.fableModel, 'fable-custom');
  assert.equal(roundTripped.fableName, 'Fable Pro');
  assert.equal(roundTripped.maxContextTokensText, '200000');
  assert.match(roundTripped.customHeadersText, /X-Tenant: acme/);

  const fetchInput = buildFetchModelsInput(populatedDraft);
  assert.deepEqual(fetchInput, {
    providerKind: 'new-api',
    baseUrl: 'https://newapi.internal/anthropic',
    authToken: 'sk-token-12345678',
    customHeaders: { 'X-Tenant': 'acme', 'X-Env': 'prod' },
  });
});

test('claudeProviderModel merges fetched models while preserving enabled flags, supports manual add, search, and bulk toggles', () => {
  const existing = [
    { id: 'claude-sonnet-4-5', displayName: 'Sonnet Old', enabled: false, source: 'fetched' },
    { id: 'custom-local-model', displayName: 'custom-local-model', enabled: true, source: 'manual' },
  ];
  const fetched = [
    { id: 'claude-sonnet-4-5', displayName: 'Claude Sonnet 4.5', enabled: true, source: 'v1-models' },
    { id: 'claude-opus-4-6', displayName: 'Claude Opus 4.6', enabled: true, source: 'v1-models' },
  ];

  const merged = mergeFetchedClaudeModels(existing, fetched);
  assert.deepEqual(
    merged.map((m) => ({ id: m.id, enabled: m.enabled, displayName: m.displayName })),
    [
      { id: 'claude-sonnet-4-5', enabled: false, displayName: 'Claude Sonnet 4.5' },
      { id: 'claude-opus-4-6', enabled: true, displayName: 'Claude Opus 4.6' },
      { id: 'custom-local-model', enabled: true, displayName: 'custom-local-model' },
    ],
  );

  const withManual = addManualClaudeModel(merged, 'claude-haiku-4-5');
  assert.equal(withManual.length, 4);
  assert.deepEqual(countEnabledClaudeModels(withManual), { enabled: 3, total: 4 });

  const toggled = toggleClaudeModelEnabled(withManual, 'claude-sonnet-4-5', true);
  assert.deepEqual(countEnabledClaudeModels(toggled), { enabled: 4, total: 4 });

  const filteredOpus = filterClaudeProviderModels(toggled, 'opus');
  assert.deepEqual(filteredOpus.map((m) => m.id), ['claude-opus-4-6']);

  const bulkDisabled = setFilteredClaudeModelsEnabled(toggled, 'opus', false);
  assert.equal(bulkDisabled.find((m) => m.id === 'claude-opus-4-6')?.enabled, false);
  assert.equal(bulkDisabled.find((m) => m.id === 'claude-sonnet-4-5')?.enabled, true);

  const snippetDraft = applySnippetToClaudeDraft(
    createEmptyClaudeProviderDraft('sub2api', 's2-1'),
    [
      'export ANTHROPIC_BASE_URL=sub2api.example.com/',
      'export ANTHROPIC_AUTH_TOKEN="sk-sub-secret-9999"',
      'export ANTHROPIC_DEFAULT_FABLE_MODEL=claude-fable-4-6',
      'export ANTHROPIC_DEFAULT_OPUS_MODEL=claude-opus-4-6',
      'export CLAUDE_CODE_SUBAGENT_MODEL=claude-haiku-4-5',
    ].join('\n'),
  );
  assert.equal(snippetDraft.baseUrl, 'https://sub2api.example.com');
  assert.equal(snippetDraft.authToken, 'sk-sub-secret-9999');
  assert.equal(snippetDraft.fableModel, 'claude-fable-4-6');
  assert.equal(snippetDraft.opusModel, 'claude-opus-4-6');
  assert.equal(snippetDraft.subagentModel, 'claude-haiku-4-5');
});

test('daemonClient & daemonStore manage Claude provider CRUD, activation, and /v1/models fetch', async () => {
  const requests: Array<{ method: string; path: string; body?: string }> = [];
  let savedProviders: ClaudeProviderProfile[] = [
    {
      id: 'official',
      name: 'Anthropic 官方',
      providerKind: 'anthropic-official',
      baseUrl: 'https://api.anthropic.com',
      models: [{ id: 'claude-sonnet-4-5', enabled: true }],
    },
  ];
  let activeProviderId: string | null = 'official';

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      requests.push({ method: req.method ?? 'GET', path: url.pathname, ...(body ? { body } : {}) });
      res.setHeader('Content-Type', 'application/json');

      if (req.method === 'GET' && url.pathname === '/api/engines/claude/providers') {
        res.end(JSON.stringify({ ok: true, data: { providers: savedProviders, activeProviderId } }));
        return;
      }
      if (req.method === 'PUT' && url.pathname === '/api/engines/claude/providers') {
        const incoming = JSON.parse(body) as ClaudeProviderProfile;
        const exists = savedProviders.some((p) => p.id === incoming.id);
        savedProviders = exists
          ? savedProviders.map((p) => (p.id === incoming.id ? incoming : p))
          : [...savedProviders, incoming];
        res.end(JSON.stringify({ ok: true, data: { providers: savedProviders, activeProviderId } }));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/engines/claude/providers/newapi-1/activate') {
        activeProviderId = 'newapi-1';
        res.end(JSON.stringify({ ok: true, data: { providers: savedProviders, activeProviderId } }));
        return;
      }
      if (req.method === 'DELETE' && url.pathname === '/api/engines/claude/providers/newapi-1') {
        savedProviders = savedProviders.filter((p) => p.id !== 'newapi-1');
        if (activeProviderId === 'newapi-1') activeProviderId = 'official';
        res.end(JSON.stringify({ ok: true, data: { providers: savedProviders, activeProviderId } }));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/engines/claude/fetch-models') {
        res.end(JSON.stringify({
          ok: true,
          data: {
            models: [
              { id: 'claude-opus-4-6', displayName: 'Claude Opus 4.6', enabled: true, source: 'v1-models' },
              { id: 'claude-sonnet-4-5', displayName: 'Claude Sonnet 4.5', enabled: true, source: 'v1-models' },
            ],
          },
        }));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/engines/status') {
        res.end(JSON.stringify({
          ok: true,
          data: {
            agy: {
              engine: 'agy', binaryPath: null, customPath: null, isCustomPath: false,
              installed: false, version: null, loggedIn: false, authSource: 'unauthenticated',
              email: null, subscriptionTier: null, quotaGroups: [], checkedAt: '',
            },
            claude: {
              engine: 'claude-code', binaryPath: '/usr/local/bin/claude', customPath: null, isCustomPath: false,
              installed: true, version: '2.1.0', loggedIn: true, authSource: 'env-override',
              email: null, subscriptionTier: 'New-API', endpointUrl: 'https://newapi.example.com',
              quotaGroups: [], checkedAt: '2026-12-03T00:00:00Z',
            },
          },
        }));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/models/catalog') {
        res.end(JSON.stringify({
          ok: true,
          data: { models: [], agyModes: [], fetchedAt: '2026-12-03T00:00:00Z', fromCache: false },
        }));
        return;
      }
      res.writeHead(404);
      res.end(JSON.stringify({ ok: false, error: { code: 'NOT_FOUND', message: 'missing' } }));
    });
  });

  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as AddressInfo).port;

  try {
    const baseUrl = `http://127.0.0.1:${port}`;
    const client = createDaemonClient(baseUrl);
    const store = createDaemonStore({
      initialBaseUrl: baseUrl,
      createClient: () => client,
      createEventSource: (u) => new NoopEventSource(u),
    });

    const initial = await store.loadClaudeProviders();
    assert.equal(initial.providers.length, 1);
    assert.equal(store.getState().activeClaudeProviderId, 'official');

    const fetched = await store.fetchClaudeProviderModels({
      providerKind: 'new-api',
      baseUrl: 'https://newapi.example.com',
      authToken: 'sk-relay-1234',
    });
    assert.equal(fetched.models.length, 2);

    const newProfile: ClaudeProviderProfile = {
      id: 'newapi-1',
      name: 'Team New-API',
      providerKind: 'new-api',
      baseUrl: 'https://newapi.example.com',
      authToken: 'sk-relay-1234',
      modelSlots: { defaultModel: 'claude-sonnet-4-5', opusModel: 'claude-opus-4-6' },
      models: fetched.models,
    };

    const afterSave = await store.saveClaudeProvider(newProfile);
    assert.equal(afterSave.providers.length, 2);
    assert.equal(store.getState().claudeProviders.length, 2);

    const afterActivate = await store.activateClaudeProvider('newapi-1');
    assert.equal(afterActivate.activeProviderId, 'newapi-1');
    assert.equal(store.getState().activeClaudeProviderId, 'newapi-1');

    const afterDelete = await store.deleteClaudeProvider('newapi-1');
    assert.equal(afterDelete.providers.length, 1);
    assert.equal(store.getState().activeClaudeProviderId, 'official');

    const paths = requests.map((r) => `${r.method} ${r.path}`);
    assert.equal(paths.includes('GET /api/engines/claude/providers'), true);
    assert.equal(paths.includes('POST /api/engines/claude/fetch-models'), true);
    assert.equal(paths.includes('PUT /api/engines/claude/providers'), true);
    assert.equal(paths.includes('POST /api/engines/claude/providers/newapi-1/activate'), true);
    assert.equal(paths.includes('DELETE /api/engines/claude/providers/newapi-1'), true);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())));
  }
});

test('resolveEffectiveCatalog never injects FALLBACK_CATALOG_MODELS once modelsCatalog is loaded and preserves custom provider metadata', () => {
  assert.deepEqual(resolveEffectiveCatalog(null), FALLBACK_CATALOG_MODELS);
  assert.deepEqual(resolveEffectiveCatalog(undefined), FALLBACK_CATALOG_MODELS);
  assert.deepEqual(resolveEffectiveCatalog({} as ModelsCatalogSnapshot), FALLBACK_CATALOG_MODELS);

  const emptyLoadedCatalog: ModelsCatalogSnapshot = {
    models: [],
    agyModes: [],
    fetchedAt: '2026-12-03T00:00:00Z',
    fromCache: false,
  };
  assert.deepEqual(resolveEffectiveCatalog(emptyLoadedCatalog), []);

  const agyOnlyCatalog: ModelsCatalogSnapshot = {
    models: [
      {
        id: 'gemini-2.5-pro',
        name: 'Gemini 2.5 Pro',
        engine: 'agy',
        isOrchestrator: false,
        effortLevels: ['low', 'medium', 'high'],
        defaultEffort: 'high',
        supportsUltracode: false,
        available: true,
      },
    ],
    agyModes: [],
    fetchedAt: '2026-12-03T00:00:00Z',
    fromCache: false,
  };
  const resolvedAgyOnly = resolveEffectiveCatalog(agyOnlyCatalog);
  assert.equal(resolvedAgyOnly.length, 1);
  assert.equal(resolvedAgyOnly.some((m) => m.engine === 'claude-code'), false);

  const customCatalog: ModelsCatalogSnapshot = {
    models: [
      {
        id: 'deepseek-r1',
        name: 'DeepSeek R1',
        engine: 'claude-code',
        providerId: 'newapi-1',
        providerName: 'Team New-API',
        providerKind: 'new-api',
        isOrchestrator: false,
        effortLevels: ['medium', 'high'],
        defaultEffort: 'high',
        supportsUltracode: false,
        available: true,
      } satisfies CatalogModelEntry,
    ],
    agyModes: [],
    fetchedAt: '2026-12-03T00:00:00Z',
    fromCache: false,
  };
  const resolvedCustom = resolveEffectiveCatalog(customCatalog);
  assert.equal(resolvedCustom.length, 1);
  assert.equal(resolvedCustom[0]?.providerId, 'newapi-1');
  assert.equal(resolvedCustom[0]?.providerName, 'Team New-API');
  assert.equal(resolvedCustom[0]?.providerKind, 'new-api');
  assert.equal(filterCatalogModels(resolvedCustom, 'Team New-API').length, 1);
});

test('resolveActiveCustomProviderName and resolveRailHeaderTitle isolate custom provider labels from Claude Code', () => {
  const providers: ClaudeProviderProfile[] = [
    {
      id: 'official',
      name: 'Anthropic 官方',
      providerKind: 'anthropic-official',
      baseUrl: 'https://api.anthropic.com',
    },
    {
      id: 'newapi-1',
      name: 'My New-API',
      providerKind: 'new-api',
      baseUrl: 'https://newapi.example.com',
      models: [],
    },
  ];

  assert.equal(resolveActiveCustomProviderName(providers, 'official', []), null);
  assert.equal(resolveRailHeaderTitle('claude-code', false, null), 'Claude Code');

  const customName = resolveActiveCustomProviderName(providers, 'newapi-1', []);
  assert.equal(customName, 'My New-API');
  assert.equal(resolveRailHeaderTitle('claude-code', false, customName), 'My New-API');
  assert.equal(resolveRailHeaderTitle('claude-code', true, customName), '搜索结果');
  assert.equal(resolveRailHeaderTitle('agy', false, customName), 'Antigravity');
});

test('providerSplitModel resolves 2-pane selection defaults, reconciliation, badge initials, and AGY model filtering', () => {
  const providers: ClaudeProviderProfile[] = [
    { id: 'cindy-1', name: 'cindy', providerKind: 'custom', baseUrl: 'https://relay.example.com' },
    { id: 'relay-2', name: '  my relay', providerKind: 'new-api', baseUrl: 'https://api.example.com' },
  ];

  assert.equal(resolveProviderBadgeInitial('cindy'), 'C');
  assert.equal(resolveProviderBadgeInitial('  my relay'), 'M');
  assert.equal(resolveProviderBadgeInitial('   '), 'C');

  assert.deepEqual(resolveDefaultProviderSelection(providers, 'cindy-1'), { providerId: 'cindy-1' });
  assert.equal(resolveDefaultProviderSelection(providers, null), 'agy');
  assert.equal(resolveDefaultProviderSelection([], 'missing'), 'agy');

  // Async load of activeClaudeProviderId promotes default 'agy' when user has not explicitly clicked
  assert.deepEqual(reconcileProviderSelection('agy', providers, 'cindy-1', false), { providerId: 'cindy-1' });
  // Explicit user selection of 'agy' stays 'agy'
  assert.equal(reconcileProviderSelection('agy', providers, 'cindy-1', true), 'agy');
  // Deleted selected provider falls back to active provider or 'agy'
  assert.deepEqual(reconcileProviderSelection({ providerId: 'deleted' }, providers, 'cindy-1', true), { providerId: 'cindy-1' });
  assert.equal(reconcileProviderSelection({ providerId: 'deleted' }, [], null, true), 'agy');

  assert.equal(isProviderSelectionMatch({ providerId: 'cindy-1' }, { providerId: 'cindy-1' }), true);
  assert.equal(isProviderSelectionMatch({ providerId: 'cindy-1' }, 'agy'), false);

  const agyModels: CatalogModelEntry[] = [
    {
      id: 'gemini-2.5-pro',
      name: 'Gemini 2.5 Pro',
      engine: 'agy',
      group: 'Direct',
      isOrchestrator: false,
      effortLevels: ['low', 'high'],
      defaultEffort: 'high',
      supportsUltracode: false,
      available: true,
    },
    {
      id: 'carbon',
      name: 'Carbon',
      engine: 'agy',
      group: 'Orchestrator',
      isOrchestrator: true,
      effortLevels: ['medium', 'high'],
      defaultEffort: 'high',
      supportsUltracode: false,
      available: true,
    },
  ];
  assert.equal(filterAgyCatalogModels(agyModels, '').length, 2);
  assert.deepEqual(filterAgyCatalogModels(agyModels, 'carbon').map((m) => m.id), ['carbon']);
  assert.deepEqual(filterAgyCatalogModels(agyModels, 'gemini').map((m) => m.id), ['gemini-2.5-pro']);
});

test('autoFillClaudeModelSlots maps Gemini-4, Fable, standard Claude, disabled-fallback, and empty model lists', () => {
  assert.deepEqual(
    autoFillClaudeModelSlots([
      { id: 'gemini-4-carbon', enabled: true }, { id: 'gemini-4-neon', enabled: true },
      { id: 'gemini-4-hydrogen', enabled: true }, { id: 'gemini-4-flash-lite', enabled: true },
    ]),
    { sonnetModel: 'gemini-4-neon', opusModel: 'gemini-4-carbon', fableModel: 'gemini-4-hydrogen', haikuModel: 'gemini-4-flash-lite', subagentModel: 'gemini-4-hydrogen', defaultModel: 'gemini-4-hydrogen' },
  );
  assert.deepEqual(
    autoFillClaudeModelSlots([
      { id: 'claude-opus-4-0', enabled: false }, { id: 'claude-opus-4-6', enabled: true },
      { id: 'claude-sonnet-4-5', enabled: true }, { id: 'claude-haiku-4-5', enabled: true },
    ]),
    { sonnetModel: 'claude-sonnet-4-5', opusModel: 'claude-opus-4-6', fableModel: 'claude-sonnet-4-5', haikuModel: 'claude-haiku-4-5', subagentModel: 'claude-sonnet-4-5', defaultModel: 'claude-sonnet-4-5' },
  );
  assert.equal(autoFillClaudeModelSlots([{ id: 'glm-5-sonnet', enabled: true }, { id: 'glm-5-fable', enabled: true }]).fableModel, 'glm-5-fable');
  assert.deepEqual(
    autoFillClaudeModelSlots([{ id: 'alpha', enabled: false }, { id: 'omega', enabled: false }]),
    { sonnetModel: 'alpha', opusModel: 'alpha', fableModel: 'alpha', haikuModel: 'omega', subagentModel: 'alpha', defaultModel: 'alpha' },
  );
  assert.deepEqual(autoFillClaudeModelSlots([]), { sonnetModel: '', opusModel: '', fableModel: '', haikuModel: '', subagentModel: '', defaultModel: '' });
  assert.deepEqual(
    autoFillClaudeModelSlots([], { sonnetModel: 'keep-me', fableModel: 'keep-fable', defaultModel: 'keep-def' }),
    { sonnetModel: 'keep-me', opusModel: '', fableModel: 'keep-fable', haikuModel: '', subagentModel: '', defaultModel: 'keep-def' },
  );
});
