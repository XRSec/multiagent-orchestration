/**
 * Purpose: Unit & HTTP integration tests for Claude provider profiles, modelSlots, env merging, /v1/models discovery, and relay quota.
 * Context: Verifies EngineService.getExtraEnv merge fix, cc-switch metadata scan, catalog priority, relay usage, and REST endpoints.
 * Exports/Usage: Executed via `npm --prefix packages/daemon-server test -- tests/claude-provider-catalog.test.ts`.
 * Prerequisites: Node >= 22.18.0 and ../src/index.ts.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, it } from 'node:test';
import {
  buildClaudeCatalogModels,
  createMbotDaemon,
  EngineConfigStore,
  EngineService,
  ensureIsolatedAgyDirs,
  parseClaudeEnvOrJsonSnippet,
  resolveIsolatedAgyAuthPaths,
  scanLocalClaudeProviders,
  type ClaudeFetchModelsResponse,
  type ClaudeProviderMutationResult,
  type ClaudeProvidersResponse,
  type EnginesStatusSnapshot,
  type ModelsCatalogResponse,
} from '../src/index.ts';
import { probeClaudeRelayUsage } from '../src/engines/claude-relay-usage.ts';
import { resolveMbotClaudeHomeDir } from '../src/engines/harness-runtime-isolation.ts';

const tempDirs: string[] = [];

function makeSandbox() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mbot-claude-prov-'));
  tempDirs.push(root);
  const stateDir = path.join(root, '.mbot');
  const partnersRootDir = path.join(root, 'partners');
  const binDir = path.join(root, 'bin');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(partnersRootDir, { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });
  fs.writeFileSync(path.join(binDir, 'agy'), '#!/bin/sh\necho "1.5.22"\n', { mode: 0o755 });
  fs.writeFileSync(path.join(binDir, 'claude'), '#!/bin/sh\necho "2.1.331"\n', { mode: 0o755 });
  return { root, stateDir, partnersRootDir, binDir, dbPath: path.join(stateDir, 'daemon.sqlite') };
}

afterEach(() => {
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe('Claude provider import, slots, and kind inference', () => {
  it('extracts all modelSlots and infers providerKind from env snippet and cc-switch.db without discarding official/slot-only rows', () => {
    const sb = makeSandbox();
    const snippet = [
      'export ANTHROPIC_BASE_URL=https://relay.newapi.example/v1',
      'export ANTHROPIC_AUTH_TOKEN=sk-test-token-9988',
      'ANTHROPIC_MODEL=glm-5',
      'ANTHROPIC_DEFAULT_FABLE_MODEL=glm-5-fable',
      'ANTHROPIC_DEFAULT_FABLE_MODEL_NAME="GLM 5 Fable"',
      'ANTHROPIC_DEFAULT_OPUS_MODEL=glm-5-opus',
      'ANTHROPIC_DEFAULT_OPUS_MODEL_NAME="GLM 5 Opus"',
      'ANTHROPIC_DEFAULT_SONNET_MODEL=glm-5-sonnet',
      'ANTHROPIC_DEFAULT_SONNET_MODEL_NAME="GLM 5 Sonnet"',
      'ANTHROPIC_DEFAULT_HAIKU_MODEL=glm-4-haiku',
      'ANTHROPIC_DEFAULT_HAIKU_MODEL_NAME="GLM 4 Haiku"',
      'CLAUDE_CODE_SUBAGENT_MODEL=glm-4-air',
      'CLAUDE_CODE_MAX_CONTEXT_TOKENS=200000',
    ].join('\n');
    const parsed = parseClaudeEnvOrJsonSnippet(snippet);
    assert.equal(parsed.providerKind, 'new-api');
    assert.deepEqual(parsed.modelSlots, {
      defaultModel: 'glm-5',
      fableModel: 'glm-5-fable',
      fableName: 'GLM 5 Fable',
      opusModel: 'glm-5-opus',
      opusName: 'GLM 5 Opus',
      sonnetModel: 'glm-5-sonnet',
      sonnetName: 'GLM 5 Sonnet',
      haikuModel: 'glm-4-haiku',
      haikuName: 'GLM 4 Haiku',
      subagentModel: 'glm-4-air',
      maxContextTokens: '200000',
    });

    const ccDbPath = path.join(sb.root, 'cc-switch.db');
    const db = new DatabaseSync(ccDbPath);
    db.exec(`CREATE TABLE providers (
      id TEXT, app_type TEXT, name TEXT, settings_config TEXT,
      is_current INTEGER, sort_index INTEGER, category TEXT, website_url TEXT
    );`);
    db.prepare('INSERT INTO providers VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
      'official-1', 'claude', 'Claude Official', '{}', 0, 1, 'official', 'https://claude.ai',
    );
    db.prepare('INSERT INTO providers VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
      'slots-only', 'claude', 'Slot Alias Profile',
      JSON.stringify({ env: { ANTHROPIC_DEFAULT_OPUS_MODEL: 'custom-opus-1' } }),
      0, 2, 'custom', 'https://custom.local',
    );
    db.prepare('INSERT INTO providers VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
      'sub2-1', 'claude', 'My Sub2API',
      JSON.stringify({ env: { ANTHROPIC_BASE_URL: 'https://sub2api.example.com', ANTHROPIC_AUTH_TOKEN: 'sk-sub2-123456' } }),
      1, 0, 'sub2api', 'https://sub2api.example.com',
    );
    db.close();

    const scanned = scanLocalClaudeProviders({ ccSwitchDbPath: ccDbPath, claudeSettingsPath: path.join(sb.root, 'missing.json') });
    assert.equal(scanned.length, 3);
    const sub2 = scanned.find((p) => p.id === 'cc-switch:sub2-1');
    assert.equal(sub2?.providerKind, 'sub2api');
    assert.equal(sub2?.isCurrent, true);
    assert.equal(sub2?.websiteUrl, 'https://sub2api.example.com');
    const official = scanned.find((p) => p.id === 'cc-switch:official-1');
    assert.equal(official?.providerKind, 'anthropic-official');
    assert.equal(official?.category, 'official');
    const slotOnly = scanned.find((p) => p.id === 'cc-switch:slots-only');
    assert.equal(slotOnly?.modelSlots?.opusModel, 'custom-opus-1');
  });
});

describe('EngineConfigStore & EngineService env merging + catalog isolation', () => {
  it('strictly isolates custom manual providers from ~/.claude/settings.json, CLI probes, and CANONICAL_CLAUDE_MODELS', async () => {
    const sb = makeSandbox();
    const settingsPath = path.join(sb.root, 'claude-settings.json');
    fs.writeFileSync(settingsPath, JSON.stringify({
      env: {
        ANTHROPIC_BASE_URL: 'https://old-settings.example.com',
        ANTHROPIC_API_KEY: 'sk-settings-stale-key',
        ANTHROPIC_MODEL: 'settings-leaked-model',
        ANTHROPIC_DEFAULT_FABLE_MODEL: 'glm-5',
        ANTHROPIC_DEFAULT_OPUS_MODEL: 'glm-5',
        ANTHROPIC_DEFAULT_FABLE_MODEL_NAME: 'GLM-5 Fable',
      },
    }));

    // Legacy imported:* profile with matching baseUrl and empty modelSlots merges settings fallback
    const store = new EngineConfigStore(sb.stateDir);
    store.setClaudeOverride({
      source: 'snippet',
      name: 'Legacy Relay',
      baseUrl: 'https://old-settings.example.com',
      authToken: 'sk-relay-token-0001',
      updatedAt: new Date().toISOString(),
    });
    const migrated = store.getConfig();
    assert.equal(migrated.claudeProviders.length, 1);
    assert.ok(migrated.activeClaudeProviderId);

    let cliProbes = 0;
    let fetchCalls = 0;
    const svc = new EngineService({
      stateDir: sb.stateDir,
      workspaceRoot: sb.root,
      binaryOptions: { homeDir: sb.root, env: { PATH: sb.binDir, ANTHROPIC_MODEL: 'host-env-leaked-model' } },
      claudeProbePaths: { claudeSettingsPath: settingsPath },
      probeClaudeModelsFn: async () => {
        cliProbes += 1;
        return [{
          id: 'claude-opus-4-1', name: 'Opus 4.1', engine: 'claude-code',
          isOrchestrator: false, effortLevels: ['high'], supportsUltracode: true, available: true,
        }];
      },
      fetchFn: async () => {
        fetchCalls += 1;
        return new Response(JSON.stringify({ data: [] }), { status: 200 });
      },
    });

    const extraEnv = svc.getExtraEnv('claude-code');
    assert.equal(extraEnv?.ANTHROPIC_BASE_URL, 'https://old-settings.example.com');
    assert.equal(extraEnv?.ANTHROPIC_AUTH_TOKEN, 'sk-relay-token-0001');
    assert.equal(extraEnv?.ANTHROPIC_API_KEY, undefined);
    assert.equal(extraEnv?.ANTHROPIC_DEFAULT_FABLE_MODEL, 'glm-5');

    // Custom manual provider with explicit models & slots: NO settings/env leak, NO CLI probe, NO canonical models
    await svc.upsertClaudeProvider({
      id: 'custom-manual',
      name: 'My Custom Relay',
      providerKind: 'anthropic-compatible',
      source: 'manual',
      baseUrl: 'https://old-settings.example.com',
      authToken: 'sk-manual-1',
      modelSlots: { sonnetModel: 'deepseek-v3', sonnetName: 'DeepSeek V3' },
      models: [
        { id: 'qwen-3-coder', displayName: 'Qwen 3 Coder', enabled: true, source: 'manual' },
        { id: 'disabled-x', enabled: false, source: 'discovered' },
      ],
      activate: true,
    });
    const manualEnv = svc.getExtraEnv('claude-code');
    assert.equal(manualEnv?.ANTHROPIC_DEFAULT_FABLE_MODEL, undefined);
    assert.equal(manualEnv?.ANTHROPIC_MODEL, undefined);
    assert.equal(manualEnv?.ANTHROPIC_DEFAULT_SONNET_MODEL, 'deepseek-v3');

    const manualCatalog = await svc.getModelsCatalog({ refresh: true });
    const manualClaude = manualCatalog.models.filter((m) => m.engine === 'claude-code');
    assert.deepEqual(manualClaude.map((m) => m.id), ['qwen-3-coder', 'deepseek-v3']);
    assert.equal(manualClaude[0]?.providerId, 'custom-manual');
    assert.equal(manualClaude[0]?.providerName, 'My Custom Relay');
    assert.equal(manualClaude[0]?.providerKind, 'anthropic-compatible');
    assert.equal(cliProbes, 0);
    assert.equal(fetchCalls, 0);

    // Custom provider with explicit models: [] and no slots returns 0 Claude models
    await svc.upsertClaudeProvider({
      id: 'custom-empty',
      name: 'Empty Relay',
      providerKind: 'custom',
      source: 'manual',
      baseUrl: 'https://empty.example.com',
      authToken: 'sk-empty',
      models: [],
      activate: true,
    });
    const emptyCatalog = await svc.getModelsCatalog({ refresh: true });
    assert.equal(emptyCatalog.models.filter((m) => m.engine === 'claude-code').length, 0);
    assert.equal(cliProbes, 0);
    assert.equal(fetchCalls, 0);

    // Switching to anthropic-official stops merging third-party settings.json env and restores official catalog
    await svc.upsertClaudeProvider({
      id: 'official-profile',
      name: 'Anthropic Official',
      providerKind: 'anthropic-official',
      activate: true,
    });
    assert.deepEqual(svc.getExtraEnv('claude-code'), {
      CLAUDE_CONFIG_DIR: resolveMbotClaudeHomeDir(sb.stateDir),
    });
    const officialCatalog = await svc.getModelsCatalog({ refresh: true });
    assert.ok(officialCatalog.models.some((m) => m.engine === 'claude-code' && m.id === 'claude-opus-4-6'));
    assert.equal(cliProbes, 1);
  });

  it('discards stale pre-v2 cached catalog on read and clears persisted catalog on provider mutations while preserving lastKnownAgyQuota', async () => {
    const sb = makeSandbox();
    const isolatedPaths = resolveIsolatedAgyAuthPaths(sb.stateDir);
    ensureIsolatedAgyDirs(isolatedPaths);
    fs.writeFileSync(isolatedPaths.tokenFilePath, JSON.stringify({ auth_method: 'consumer', token: { refresh_token: '1//0isolated' } }), { mode: 0o600 });
    fs.writeFileSync(path.join(sb.stateDir, 'engines.json'), JSON.stringify({ agyUseImportedTokenFile: true, claudeProviders: [], activeClaudeProviderId: null, agyDisabledModelIds: [] }), { mode: 0o600 });
    fs.writeFileSync(path.join(sb.stateDir, 'engines-cache.json'), JSON.stringify({
      catalogSchemaVersion: 1,
      catalog: {
        models: [{ id: 'claude-opus-4-1', name: 'Opus 4.1', engine: 'claude-code', isOrchestrator: false, effortLevels: ['high'], supportsUltracode: true, available: true }],
        agyModes: ['default'],
        fetchedAt: new Date().toISOString(),
        fromCache: false,
      },
      lastKnownAgyQuota: {
        quotaGroups: [{ groupName: 'Gemini', buckets: [{ id: 'g-5h', label: '5h', window: '5h', remainingPercent: 88, resetTime: null }] }],
        updatedAt: new Date().toISOString(),
      },
    }));

    let fetchCalls = 0;
    const svc = new EngineService({
      stateDir: sb.stateDir,
      workspaceRoot: sb.root,
      binaryOptions: { homeDir: sb.root, env: { PATH: sb.binDir } },
      claudeProbePaths: { claudeSettingsPath: path.join(sb.root, 'missing.json') },
      probeClaudeModelsFn: async () => [],
      fetchFn: async () => {
        fetchCalls += 1;
        return new Response(JSON.stringify({ data: [{ id: 'fetched-model', display_name: 'Fetched Model' }] }), { status: 200 });
      },
    });
    // Pre-v2 stale catalog is discarded immediately on cold read (refresh: false)
    const preRead = await svc.getModelsCatalog({ refresh: false });
    assert.equal(preRead.fromCache, false);
    assert.equal(preRead.models.some((m) => m.id === 'claude-opus-4-1'), false);

    // Custom provider with models: undefined + refresh: true fetches /v1/models once
    await svc.upsertClaudeProvider({
      id: 'p-clean', name: 'Clean Custom', providerKind: 'custom', baseUrl: 'https://clean.test',
      authToken: 'sk-1', activate: true,
    });
    const fetchedCat = await svc.getModelsCatalog({ refresh: true });
    assert.equal(fetchCalls, 1);
    assert.deepEqual(fetchedCat.models.filter((m) => m.engine === 'claude-code').map((m) => m.id), ['fetched-model']);

    // Mutating provider clears catalog from engines-cache.json while keeping lastKnownAgyQuota
    await svc.upsertClaudeProvider({ id: 'p-clean', name: 'Clean Custom 2', models: [] });
    const rawCache = JSON.parse(fs.readFileSync(path.join(sb.stateDir, 'engines-cache.json'), 'utf8')) as Record<string, unknown>;
    assert.equal(rawCache.catalog, undefined);
    assert.ok(rawCache.lastKnownAgyQuota);
  });

  it('orders enabled provider models and preserves slot display labels while excluding disabled models', () => {
    const models = buildClaudeCatalogModels(true, undefined, {
      activeProvider: {
        id: 'p1',
        name: 'Custom Relay',
        providerKind: 'new-api',
        source: 'manual',
        baseUrl: 'https://relay.test',
        modelSlots: {
          fableModel: 'glm-5-fast',
          fableName: 'GLM-5 Fast',
          opusModel: 'deepseek-r1',
          opusName: 'DeepSeek Opus',
          sonnetModel: 'qwen-coder',
          sonnetName: 'Qwen Sonnet',
          haikuModel: 'glm-4-flash',
          haikuName: 'GLM-4 Haiku',
        },
        models: [
          { id: 'disabled-model', enabled: false, source: 'discovered' },
          { id: 'glm-5-fast', enabled: true, source: 'discovered' },
          { id: 'extra-enabled', displayName: 'Extra Model', enabled: true, source: 'manual' },
        ],
        updatedAt: new Date().toISOString(),
      },
      discoveredModels: [
        {
          id: 'discovered-only',
          name: 'Discovered Only',
          engine: 'claude-code',
          isOrchestrator: false,
          effortLevels: ['high'],
          supportsUltracode: true,
          available: true,
        },
      ],
    });
    const byId = new Map(models.map((m) => [m.id, m]));
    assert.equal(byId.has('disabled-model'), false);
    assert.equal(byId.has('claude-opus-4-6'), false);
    assert.equal(byId.get('glm-5-fast')?.name, 'GLM-5 Fast');
    assert.equal(byId.get('deepseek-r1')?.name, 'DeepSeek Opus');
    assert.equal(byId.get('extra-enabled')?.name, 'Extra Model');
    assert.equal(byId.get('discovered-only')?.name, 'Discovered Only');
  });
});

describe('Relay usage probing (New-API & Sub2API) & HTTP CRUD routes', () => {
  it('maps Sub2API and New-API relay responses into QuotaGroupStatus[] and tolerates failures', async () => {
    const sub2Groups = await probeClaudeRelayUsage({
      providerKind: 'sub2api',
      baseUrl: 'https://sub2.test/v1',
      authToken: 'sk-sub2',
      fetchFn: async (url) => {
        assert.equal(String(url), 'https://sub2.test/v1/usage');
        return new Response(JSON.stringify({
          mode: 'quota_limited',
          isValid: true,
          quota: { limit: 100, used: 25 },
          rate_limits: [{ window: '5h', limit: 20, used: 5, reset_at: '2026-12-03T18:00:00Z' }],
        }), { status: 200 });
      },
    });
    assert.equal(sub2Groups[0]?.buckets[0]?.remainingPercent, 75);
    assert.equal(sub2Groups[0]?.buckets[1]?.window, '5h');
    assert.equal(sub2Groups[0]?.buckets[1]?.remainingPercent, 75);

    const newApiGroups = await probeClaudeRelayUsage({
      providerKind: 'new-api',
      baseUrl: 'https://newapi.test/v1',
      authToken: 'sk-newapi',
      fetchFn: async (url) => {
        assert.equal(String(url), 'https://newapi.test/api/usage/token/');
        return new Response(JSON.stringify({
          code: true,
          data: { unlimited_quota: false, total_granted: 1000, total_used: 400, total_available: 600 },
        }), { status: 200 });
      },
    });
    assert.equal(newApiGroups[0]?.buckets[0]?.remainingPercent, 60);

    const failGroups = await probeClaudeRelayUsage({
      providerKind: 'new-api',
      baseUrl: 'https://newapi.test',
      authToken: 'sk-newapi',
      fetchFn: async () => new Response('not found', { status: 404 }),
    });
    assert.deepEqual(failGroups, []);
  });

  it('serves provider CRUD, /v1/models discovery, activation, deletion, and relay quota over HTTP', async () => {
    const sb = makeSandbox();
    const fetchedHeaders: Record<string, string>[] = [];
    const daemon = createMbotDaemon({
      host: '127.0.0.1', port: 0, dbPath: sb.dbPath, stateDir: sb.stateDir,
      workspaceRoot: sb.root, partnersRootDir: sb.partnersRootDir,
      autoStartScheduler: false, sseKeepaliveMs: 0,
      brokerMode: 'in-process',
      engineServiceOptions: {
        binaryOptions: { homeDir: sb.root, env: { PATH: sb.binDir } },
        claudeProbePaths: { claudeSettingsPath: path.join(sb.root, 'missing.json') },
        probeAgyUsageFn: async () => ({ ok: true, quotaGroups: [] }),
        fetchFn: async (url, init) => {
          const u = String(url);
          fetchedHeaders.push((init?.headers as Record<string, string>) ?? {});
          if (u.endsWith('/v1/models')) {
            return new Response(JSON.stringify({
              data: [
                { id: 'glm-5', display_name: 'GLM-5 Relay' },
                { id: 'deepseek-chat', display_name: 'DeepSeek Chat' },
              ],
            }), { status: 200 });
          }
          if (u.endsWith('/api/usage/token/')) {
            return new Response('server error', { status: 500 });
          }
          return new Response('{}', { status: 404 });
        },
      },
    });

    try {
      const addr = await daemon.start();

      // 1. PUT /api/engines/claude/providers (create + activate)
      const upsertRes = await fetch(`${addr.baseUrl}/api/engines/claude/providers`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 'newapi-1',
          name: 'NewAPI Relay',
          providerKind: 'new-api',
          baseUrl: 'relay.newapi.test',
          authToken: 'sk-secret-value-1234',
          customHeaders: { 'X-Custom-Header': 'demo' },
          modelSlots: { fableModel: 'glm-5', fableName: 'GLM-5 Slot', maxContextTokens: '200000' },
          activate: true,
        }),
      });
      assert.equal(upsertRes.status, 200);
      const upserted = ((await upsertRes.json()) as { data: ClaudeProviderMutationResult }).data;
      assert.equal(upserted.activeProviderId, 'newapi-1');
      assert.equal(upserted.provider.baseUrl, 'https://relay.newapi.test');
      assert.equal(upserted.provider.authToken, 'sk-secret-value-1234');
      assert.equal(upserted.provider.hasCredential, true);
      // Relay usage failed 500, yet loggedIn MUST stay true
      assert.equal(upserted.status.loggedIn, true);
      assert.equal(upserted.status.authSource, 'env-override');

      // 2. POST /api/engines/claude/fetch-models
      const fetchRes = await fetch(`${addr.baseUrl}/api/engines/claude/fetch-models`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ providerId: 'newapi-1' }),
      });
      assert.equal(fetchRes.status, 200);
      const discovered = ((await fetchRes.json()) as { data: ClaudeFetchModelsResponse }).data;
      assert.equal(discovered.endpointUrl, 'https://relay.newapi.test/v1/models');
      assert.equal(discovered.models.length, 2);
      assert.equal(fetchedHeaders[1]?.Authorization, 'Bearer sk-secret-value-1234');
      assert.equal(fetchedHeaders[1]?.['X-Custom-Header'], 'demo');

      // 3. Edit without re-sending authToken preserves existing secret
      const editRes = await fetch(`${addr.baseUrl}/api/engines/claude/providers`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 'newapi-1',
          name: 'NewAPI Relay Renamed',
          models: discovered.models,
        }),
      });
      assert.equal(editRes.status, 200);
      const edited = ((await editRes.json()) as { data: ClaudeProviderMutationResult }).data;
      assert.equal(edited.provider.hasCredential, true);
      assert.equal(daemon.service.engineService.getExtraEnv('claude-code')?.ANTHROPIC_AUTH_TOKEN, 'sk-secret-value-1234');
      assert.equal(daemon.service.engineService.getExtraEnv('claude-code')?.ANTHROPIC_DEFAULT_FABLE_MODEL, 'glm-5');

      // 4. GET /api/models/catalog shows discovered models with slot label and no bogus Anthropic 4.6 models
      const cat = ((await (await fetch(`${addr.baseUrl}/api/models/catalog?refresh=true`)).json()) as { data: ModelsCatalogResponse }).data;
      const claudeCat = cat.models.filter((m) => m.engine === 'claude-code');
      assert.ok(claudeCat.some((m) => m.id === 'glm-5' && m.name === 'GLM-5 Relay'));
      assert.equal(claudeCat.some((m) => m.id === 'claude-opus-4-6'), false);

      // 5. Add second provider, list, activate, and delete
      await fetch(`${addr.baseUrl}/api/engines/claude/providers`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: 'official-2', name: 'Official', providerKind: 'anthropic-official' }),
      });
      const actRes = await fetch(`${addr.baseUrl}/api/engines/claude/providers/official-2/activate`, { method: 'POST' });
      assert.equal(actRes.status, 200);
      const listRes = ((await (await fetch(`${addr.baseUrl}/api/engines/claude/providers`)).json()) as { data: ClaudeProvidersResponse }).data;
      assert.equal(listRes.activeProviderId, 'official-2');
      assert.equal(listRes.providers.length, 2);

      const delRes = await fetch(`${addr.baseUrl}/api/engines/claude/providers/official-2`, { method: 'DELETE' });
      assert.equal(delRes.status, 200);
      const afterDel = ((await (await fetch(`${addr.baseUrl}/api/engines/claude/providers`)).json()) as { data: ClaudeProvidersResponse }).data;
      assert.equal(afterDel.activeProviderId, null);
      assert.equal(afterDel.providers.length, 1);

      const st = ((await (await fetch(`${addr.baseUrl}/api/engines/status?refresh=true`)).json()) as { data: EnginesStatusSnapshot }).data;
      assert.equal(st.claude.installed, true);
    } finally {
      await daemon.stop({ shutdownSessions: true, killSessions: true });
    }
  });
});
