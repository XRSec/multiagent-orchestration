/**
 * Purpose: Unit & HTTP integration tests for Track T32 Pillar A Antigravity Gemini API custom providers.
 * Context: Verifies 0o600 storage, zero raw apiKey leakage, /v1beta/models discovery, catalog merge, cascade SmartRoute pruning, and direct env injection without --gemini-dir.
 * Exports/Usage: Executed via `node --test packages/daemon-server/tests/agy-api-providers.test.ts`.
 * Prerequisites: Node >= 22.18.0 and ../src/index.ts.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { redactEnvForLaunch } from '@multiagent/agent-bridge/contracts';
import {
  createEngineRouteSourceAvailabilityChecker,
  createMbotDaemon,
  EngineService,
  resolveEngineExtraEnvWithProvider,
  resolveScopeRuntimeModelAndEnv,
  type AgyApiFetchModelsResponse,
  type AgyApiProviderMutationResult,
  type AgyApiProvidersResponse,
  type ModelsCatalogResponse,
  type SmartRouteRecord,
} from '../src/index.ts';

const tempDirs: string[] = [];

function makeSandbox() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mbot-agy-api-'));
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

describe('AGY API provider CRUD, 0o600 persistence, redaction, and HTTP cascade pruning', () => {
  it('enforces 0o600 storage, preserves stored apiKey on empty update, and never leaks raw apiKey over HTTP', async () => {
    const sb = makeSandbox();
    const daemon = createMbotDaemon({
      stateDir: sb.stateDir,
      workspaceRoot: sb.root,
      partnersRootDir: sb.partnersRootDir,
      dbPath: sb.dbPath,
      host: '127.0.0.1',
      port: 0,
      autoStartScheduler: false,
      webUiDistDir: false,
      brokerMode: 'in-process',
      engineServiceOptions: {
        binaryOptions: { env: { PATH: sb.binDir } },
        probeAgyModelsFn: async () => ({
          models: [
            {
              id: 'gemini-2.5-pro',
              name: 'Gemini 2.5 Pro (OAuth)',
              engine: 'agy',
              isOrchestrator: false,
              effortLevels: ['low', 'medium', 'high'],
              defaultEffort: 'high',
              supportsUltracode: false,
              available: true,
            },
          ],
          agyModes: ['default', 'auto'],
          subscriptionTier: 'pro',
        }),
        probeClaudeModelsFn: async () => [],
      },
    });
    const addr = await daemon.start();
    try {
      const base = `http://${addr.host}:${addr.port}`;
      const rawSecret = 'AIzaSyTestSecretKey9876543210';

      // Create without apiKey fails 400
      const badCreate = await fetch(`${base}/api/engines/antigravity/api-providers`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Missing Key Proxy', baseUrl: 'https://proxy.example.com/' }),
      });
      assert.equal(badCreate.status, 400);

      // PUT create
      const putRes = await fetch(`${base}/api/engines/antigravity/api-providers`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 'agy-proxy-1',
          name: 'Gemini Reverse Proxy',
          baseUrl: 'https://gemini-proxy.example.com///',
          apiKey: rawSecret,
          models: [
            { id: 'gemini-2.5-pro', displayName: 'Gemini 2.5 Pro Proxy', enabled: true, source: 'discovered' },
            { id: 'gemini-2.5-flash', displayName: 'Gemini 2.5 Flash Proxy', enabled: false, source: 'discovered' },
          ],
        }),
      });
      assert.equal(putRes.status, 200);
      const putJson = (await putRes.json()) as { ok: true; data: AgyApiProviderMutationResult };
      const putText = JSON.stringify(putJson);
      assert.equal(putText.includes(rawSecret), false, 'PUT response must never contain raw apiKey');
      assert.equal(putJson.data.provider?.baseUrl, 'https://gemini-proxy.example.com');
      assert.equal(putJson.data.provider?.hasApiKey, true);
      assert.ok(putJson.data.provider?.maskedApiKey?.includes('***'));
      assert.equal('apiKey' in (putJson.data.provider ?? {}), false);

      // Verify 0o600 permissions on engines.json
      const storePath = path.join(sb.stateDir, 'engines.json');
      const mode = fs.statSync(storePath).mode & 0o777;
      assert.equal(mode, 0o600);

      // GET list
      const getRes = await fetch(`${base}/api/engines/antigravity/api-providers`);
      assert.equal(getRes.status, 200);
      const getJson = (await getRes.json()) as { ok: true; data: AgyApiProvidersResponse };
      assert.equal(JSON.stringify(getJson).includes(rawSecret), false, 'GET response must never contain raw apiKey');
      assert.equal(getJson.data.providers.length, 1);

      // Update with omitted/empty apiKey preserves stored key and normalizes blank baseUrl away
      const updateRes = await fetch(`${base}/api/engines/antigravity/api-providers`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 'agy-proxy-1',
          name: 'Gemini Reverse Proxy Renamed',
          apiKey: '',
        }),
      });
      assert.equal(updateRes.status, 200);
      const updateJson = (await updateRes.json()) as { ok: true; data: AgyApiProviderMutationResult };
      assert.equal(JSON.stringify(updateJson).includes(rawSecret), false);
      assert.equal(updateJson.data.provider?.hasApiKey, true);
      assert.equal(daemon.service.engineService.getStoredAgyApiProvider('agy-proxy-1')?.apiKey, rawSecret);

      // Catalog includes enabled AGY API provider model without colliding with OAuth pool model of same id
      const catalogRes = await fetch(`${base}/api/models/catalog`);
      const catalogJson = (await catalogRes.json()) as { ok: true; data: ModelsCatalogResponse };
      const oauthPro = catalogJson.data.models.find((m) => m.engine === 'agy' && !m.providerId && m.id === 'gemini-2.5-pro');
      const proxyPro = catalogJson.data.models.find((m) => m.engine === 'agy' && m.providerId === 'agy-proxy-1' && m.id === 'gemini-2.5-pro');
      const proxyFlash = catalogJson.data.models.find((m) => m.engine === 'agy' && m.providerId === 'agy-proxy-1' && m.id === 'gemini-2.5-flash');
      assert.ok(oauthPro, 'OAuth gemini-2.5-pro should still exist');
      assert.ok(proxyPro, 'Enabled AGY API provider model should appear in catalog');
      assert.equal(proxyPro.providerName, 'Gemini Reverse Proxy Renamed');
      assert.equal(proxyPro.isOrchestrator, true);
      assert.deepEqual(proxyPro.effortLevels, ['low', 'medium', 'high']);
      assert.equal(proxyPro.defaultEffort, 'high');
      assert.equal(proxyPro.supportsUltracode, false);
      assert.equal(proxyPro.available, true);
      assert.equal(proxyPro.enabled, true);
      assert.equal(proxyFlash, undefined, 'Disabled model inside provider must be excluded from catalog');

      // Disabling OAuth model does not disable custom AGY API provider model of same id
      await daemon.service.engineService.updateAgyModels({ modelId: 'gemini-2.5-pro', enabled: false });
      const afterDisableOauth = daemon.service.engineService.getCachedModelsCatalog();
      assert.equal(
        afterDisableOauth.models.find((m) => m.engine === 'agy' && m.providerId === 'agy-proxy-1' && m.id === 'gemini-2.5-pro')?.enabled,
        true,
      );

      // Toggle provider disabled -> excluded from catalog & zero raw apiKey leak
      const toggleOffRes = await fetch(`${base}/api/engines/antigravity/api-providers/agy-proxy-1/toggle`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: false }),
      });
      assert.equal(toggleOffRes.status, 200);
      const toggleOffJson = (await toggleOffRes.json()) as { ok: true; data: AgyApiProviderMutationResult };
      assert.equal(JSON.stringify(toggleOffJson).includes(rawSecret), false);
      assert.equal(toggleOffJson.data.provider?.enabled, false);
      assert.equal(
        toggleOffJson.data.catalog?.models.some((m) => m.providerId === 'agy-proxy-1'),
        false,
      );

      // Create a SmartRoute referencing agy-proxy-1 and another source, then DELETE provider and verify cascade prune
      const routePut = await fetch(`${base}/api/models/routes`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 'combo-route',
          name: 'Combo Route',
          sources: [
            { engine: 'agy', providerId: 'agy-proxy-1', modelId: 'gemini-2.5-pro' },
            { engine: 'agy', modelId: 'gemini-2.5-pro' },
          ],
        }),
      });
      assert.equal(routePut.status, 200);

      const delRes = await fetch(`${base}/api/engines/antigravity/api-providers/agy-proxy-1`, { method: 'DELETE' });
      assert.equal(delRes.status, 200);
      const delJson = (await delRes.json()) as { ok: true; data: AgyApiProviderMutationResult };
      assert.equal(JSON.stringify(delJson).includes(rawSecret), false);
      assert.equal(delJson.data.providers.length, 0);
      assert.equal(delJson.data.smartRoutes?.length, 1);
      assert.equal(delJson.data.smartRoutes?.[0]?.sources.length, 1);
      assert.equal(delJson.data.smartRoutes?.[0]?.sources[0]?.providerId, undefined);
      assert.equal(delJson.data.catalog?.models.some((m) => m.providerId === 'agy-proxy-1'), false);
    } finally {
      await daemon.stop();
    }
  });
});

describe('AGY API native /v1beta/models discovery, availability check, and direct runtime env', () => {
  it('fetches /v1beta/models with x-goog-api-key header, strips models/ prefix, and filters generateContent', async () => {
    const sb = makeSandbox();
    const calls: Array<{ url: string; headers: Record<string, string> }> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      calls.push({ url: String(input), headers });
      return new Response(
        JSON.stringify({
          models: [
            { name: 'models/gemini-2.5-pro', displayName: 'Gemini 2.5 Pro', supportedGenerationMethods: ['generateContent', 'countTokens'] },
            { name: 'models/text-embedding-004', displayName: 'Embedding', supportedGenerationMethods: ['embedContent'] },
            { name: 'models/gemini-2.5-flash', displayName: 'Gemini 2.5 Flash' },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    };

    const engineService = new EngineService({
      stateDir: sb.stateDir,
      workspaceRoot: sb.root,
      binaryOptions: { env: { PATH: sb.binDir } },
      fetchFn: mockFetch,
    });

    const fetched: AgyApiFetchModelsResponse = await engineService.fetchAgyApiProviderModels({
      baseUrl: 'https://relay.example.com/v1beta/',
      apiKey: 'AIzaTestFetchKey1234',
    });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, 'https://relay.example.com/v1beta/models', 'Must avoid double /v1beta and omit key from URL');
    assert.equal(calls[0].headers['x-goog-api-key'], 'AIzaTestFetchKey1234');
    assert.equal(fetched.source, 'remote');
    assert.deepEqual(
      fetched.models.map((m) => m.id),
      ['gemini-2.5-pro', 'gemini-2.5-flash'],
    );

    // Also test stored providerId fallback when baseUrl/apiKey are omitted
    await engineService.upsertAgyApiProvider({
      id: 'stored-proxy',
      name: 'Stored Proxy',
      baseUrl: 'https://custom.proxy.local',
      apiKey: 'AIzaStoredProxyKey9999',
      models: [],
    });
    await engineService.fetchAgyApiProviderModels({ providerId: 'stored-proxy' });
    assert.equal(calls[1].url, 'https://custom.proxy.local/v1beta/models');
    assert.equal(calls[1].headers['x-goog-api-key'], 'AIzaStoredProxyKey9999');
  });

  it('checks SmartRoute source availability and injects GEMINI_API_KEY + GOOGLE_GEMINI_BASE_URL with isolated api-home', async () => {
    const sb = makeSandbox();
    const engineService = new EngineService({
      stateDir: sb.stateDir,
      workspaceRoot: sb.root,
      binaryOptions: { env: { PATH: sb.binDir } },
    });

    // Seed an OAuth pool account so OAuth AGY route also works for contrast
    engineService.configStore.upsertAgyAccount(
      {
        id: 'oauth-acc-1',
        label: 'OAuth 1',
        email: 'oauth@example.com',
        fingerprint: 'fp-1',
        subscriptionTier: 'pro',
        paused: false,
        weight: 1,
        concurrencyLimit: null,
        verificationRequired: false,
        verificationUrl: null,
        quotaGroups: [],
        quotaUpdatedAt: null,
        cooldownUntil: null,
        lastError: null,
        createdAt: '2026-12-01T00:00:00Z',
        updatedAt: '2026-12-01T00:00:00Z',
      },
      { setDefault: true },
    );

    await engineService.upsertAgyApiProvider({
      id: 'proxy-enabled',
      name: 'Enabled Proxy',
      baseUrl: 'https://gemini.proxy.example.com/',
      apiKey: 'AIzaDirectRuntimeKey111',
      models: [{ id: 'gemini-2.5-pro', enabled: true }],
      enabled: true,
    });
    await engineService.upsertAgyApiProvider({
      id: 'proxy-disabled',
      name: 'Disabled Proxy',
      baseUrl: 'https://disabled.proxy.example.com',
      apiKey: 'AIzaDisabledKey222',
      models: [{ id: 'gemini-2.5-pro', enabled: true }],
      enabled: false,
    });

    // Availability checker
    const checker = createEngineRouteSourceAvailabilityChecker(engineService);
    assert.ok(checker);
    assert.equal(checker({ engine: 'agy', providerId: 'proxy-enabled', modelId: 'gemini-2.5-pro' }), true);
    assert.equal(checker({ engine: 'agy', providerId: 'proxy-disabled', modelId: 'gemini-2.5-pro' }), false);
    assert.equal(checker({ engine: 'agy', providerId: 'proxy-deleted', modelId: 'gemini-2.5-pro' }), false);
    assert.equal(checker({ engine: 'agy', modelId: 'gemini-2.5-pro' }), true);

    // Direct env resolver
    assert.deepEqual(resolveEngineExtraEnvWithProvider(engineService, 'agy', 'proxy-enabled'), {
      GEMINI_API_KEY: 'AIzaDirectRuntimeKey111',
      GOOGLE_GEMINI_BASE_URL: 'https://gemini.proxy.example.com',
    });
    assert.equal(resolveEngineExtraEnvWithProvider(engineService, 'agy', 'proxy-disabled'), undefined);

    // Safe launch command env redaction keeps GOOGLE_GEMINI_BASE_URL visible and masks GEMINI_API_KEY
    const redactedEnvKeys = redactEnvForLaunch({
      GEMINI_API_KEY: 'AIzaDirectRuntimeKey111',
      GOOGLE_GEMINI_BASE_URL: 'https://gemini.proxy.example.com',
    });
    assert.deepEqual(redactedEnvKeys, [
      'GEMINI_API_KEY',
      'GOOGLE_GEMINI_BASE_URL=https://gemini.proxy.example.com',
    ]);

    // SmartRoute targeting AGY API provider skips OAuth lease while isolating --gemini-dir / --app-data-dir to api-home
    const routes: SmartRouteRecord[] = [
      {
        id: 'api-first',
        name: 'API First',
        strategy: 'ordered',
        updatedAt: '2026-12-07T00:00:00Z',
        sources: [
          { engine: 'agy', providerId: 'proxy-disabled', modelId: 'gemini-2.5-pro' },
          { engine: 'agy', providerId: 'proxy-enabled', modelId: 'gemini-2.5-pro' },
        ],
      },
      {
        id: 'oauth-only',
        name: 'OAuth Only',
        strategy: 'ordered',
        updatedAt: '2026-12-07T00:00:00Z',
        sources: [{ engine: 'agy', modelId: 'gemini-2.5-pro' }],
      },
    ];

    const apiResolved = resolveScopeRuntimeModelAndEnv({
      rawModelOverride: 'route:api-first',
      harness: 'agy',
      smartRoutes: routes,
      engineService,
    });
    assert.equal(apiResolved.providerId, 'proxy-enabled');
    assert.equal(apiResolved.effectiveModel, 'gemini-2.5-pro');
    assert.equal(apiResolved.agyAccountId, undefined);
    assert.equal(apiResolved.geminiDir, path.join(sb.stateDir, 'engines', 'antigravity', 'api-home', '.gemini'));
    assert.equal(apiResolved.appDataDir, 'antigravity-cli');
    assert.deepEqual(apiResolved.extraEnv, {
      AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1',
      GEMINI_API_KEY: 'AIzaDirectRuntimeKey111',
      GOOGLE_GEMINI_BASE_URL: 'https://gemini.proxy.example.com',
    });

    // Contrast: OAuth AGY route (no providerId) still uses --gemini-dir pool isolation
    const oauthResolved = resolveScopeRuntimeModelAndEnv({
      rawModelOverride: 'route:oauth-only',
      harness: 'agy',
      smartRoutes: routes,
      engineService,
    });
    assert.equal(oauthResolved.providerId, undefined);
    assert.equal(oauthResolved.agyAccountId, 'oauth-acc-1');
    assert.ok(oauthResolved.geminiDir);
    assert.ok(oauthResolved.appDataDir);
  });
});
