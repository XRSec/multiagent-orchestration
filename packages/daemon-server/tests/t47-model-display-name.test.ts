/**
 * Purpose: Unit tests for Track T47 Lane 1 model display-name formatting, 3-tier resolution, and catalog/sanitizer wiring.
 * Context: Verifies pure formatting vectors, priority rules, discovery payload beautification, and nameExplicit persistence while keeping model.id byte-for-byte intact.
 * Exports/Usage: Executed via `node --test packages/daemon-server/tests/t47-model-display-name.test.ts`.
 * Prerequisites: Node >= 22.18.0 and ../src/engines/*.ts.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { AgyApiProviderService } from '../src/engines/agy-api-provider-service.ts';
import { buildClaudeCatalogModels, fetchClaudeModelsFromEndpoint } from '../src/engines/claude-model-catalog.ts';
import { buildClaudeProviderFromUpsert } from '../src/engines/claude-relay-usage.ts';
import { EngineConfigStore } from '../src/engines/engine-store.ts';
import { buildAgyApiProviderCatalogModels } from '../src/engines/model-catalog.ts';
import {
  formatModelDisplayName,
  isFreeTierModelId,
  resolveModelDisplayInfo,
} from '../src/engines/model-display-name.ts';

const tempDirs: string[] = [];

function makeTempStateDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mbot-t47-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe('T47 model-display-name pure formatting & 3-tier resolution', () => {
  it('detects free-tier suffixes case-insensitively without false positives', () => {
    assert.equal(isFreeTierModelId('deepseek-v4.1-flash-free'), true);
    assert.equal(isFreeTierModelId('mimo_v2.6_FREE'), true);
    assert.equal(isFreeTierModelId('vendor/hy4-flash:Free'), true);
    assert.equal(isFreeTierModelId('  model-free  '), true);
    assert.equal(isFreeTierModelId('free'), false);
    assert.equal(isFreeTierModelId('freedom-v1'), false);
    assert.equal(isFreeTierModelId('model-free-v2'), false);
    assert.equal(isFreeTierModelId('gpt-4o'), false);
    assert.equal(isFreeTierModelId(''), false);
  });

  it('formats required vectors and standard model IDs accurately', () => {
    assert.deepEqual(formatModelDisplayName('deepseek-v4.1-flash-free'), {
      displayName: 'DeepSeek V4.1 Flash',
      isFree: true,
      isAutoFormatted: true,
    });
    assert.deepEqual(formatModelDisplayName('mimo-v2.6-flash-free'), {
      displayName: 'MiMo V2.6 Flash',
      isFree: true,
      isAutoFormatted: true,
    });
    assert.deepEqual(formatModelDisplayName('hy4-flash-free'), {
      displayName: 'Hunyuan 4 Flash',
      isFree: true,
      isAutoFormatted: true,
    });
    assert.deepEqual(formatModelDisplayName('vendor/qwen3-coder-max'), {
      displayName: 'Qwen 3 Coder Max',
      isFree: false,
      isAutoFormatted: true,
    });
    assert.deepEqual(formatModelDisplayName('claude-sonnet-4-6'), {
      displayName: 'Claude Sonnet 4 6',
      isFree: false,
      isAutoFormatted: true,
    });
    assert.deepEqual(formatModelDisplayName('gemini-2.5-pro'), {
      displayName: 'Gemini 2.5 Pro',
      isFree: false,
      isAutoFormatted: true,
    });
    assert.deepEqual(formatModelDisplayName('glm-4.5-air'), {
      displayName: 'GLM 4.5 Air',
      isFree: false,
      isAutoFormatted: true,
    });
    assert.deepEqual(formatModelDisplayName('o3-mini'), {
      displayName: 'o3 Mini',
      isFree: false,
      isAutoFormatted: true,
    });
  });

  it('applies 3-tier priority rules in resolveModelDisplayInfo', () => {
    // Priority 1: nameExplicit === true overrides everything including -free suffix
    assert.deepEqual(
      resolveModelDisplayInfo({
        id: 'deepseek-v4.1-flash-free',
        displayName: 'My Custom -free',
        nameExplicit: true,
      }),
      { displayName: 'My Custom -free', isFree: true, isAutoFormatted: false },
    );

    // Priority 2: upstream human displayName beats auto-format and strips trailing free when isFree
    assert.deepEqual(
      resolveModelDisplayInfo({
        id: 'deepseek-v4.1-flash-free',
        displayName: 'DeepSeek V4.1 Custom (Free)',
      }),
      { displayName: 'DeepSeek V4.1 Custom', isFree: true, isAutoFormatted: false },
    );
    assert.deepEqual(
      resolveModelDisplayInfo({
        id: 'mimo-v2.6-flash:free',
        displayName: 'MiMo Fast Free',
      }),
      { displayName: 'MiMo Fast', isFree: true, isAutoFormatted: false },
    );
    assert.deepEqual(
      resolveModelDisplayInfo({
        id: 'mimo-v2.6-flash-free',
        displayName: 'Free',
      }),
      { displayName: 'Free', isFree: true, isAutoFormatted: false },
    );

    // Priority 3: raw displayName === id (case-insensitive) falls back to auto-format
    assert.deepEqual(
      resolveModelDisplayInfo({
        id: 'vendor/qwen3-coder-max',
        displayName: 'VENDOR/QWEN3-CODER-MAX',
      }),
      { displayName: 'Qwen 3 Coder Max', isFree: false, isAutoFormatted: true },
    );
  });
});

describe('T47 catalog, discovery parsers, and sanitizer wiring', () => {
  it('beautifies /v1/models discovery payloads while keeping raw id intact', async () => {
    const res = await fetchClaudeModelsFromEndpoint({
      baseUrl: 'https://relay.example.com',
      apiKey: 'sk-test',
      fetchFn: async () =>
        new Response(
          JSON.stringify({
            data: [
              { id: 'deepseek-v4.1-flash-free' },
              { id: 'vendor/qwen3-coder-max', display_name: 'vendor/qwen3-coder-max' },
              { id: 'hy4-flash-free', display_name: 'Hunyuan Fast (Free)' },
            ],
          }),
          { status: 200 },
        ),
    });

    assert.deepEqual(
      res.models.map((m) => ({ id: m.id, displayName: m.displayName })),
      [
        { id: 'deepseek-v4.1-flash-free', displayName: 'DeepSeek V4.1 Flash' },
        { id: 'vendor/qwen3-coder-max', displayName: 'Qwen 3 Coder Max' },
        { id: 'hy4-flash-free', displayName: 'Hunyuan Fast' },
      ],
    );
  });

  it('beautifies Gemini /v1beta/models discovery and AGY API catalog while keeping raw id', async () => {
    const store = new EngineConfigStore(makeTempStateDir());
    const svc = new AgyApiProviderService({
      store,
      fetchFn: async () =>
        new Response(
          JSON.stringify({
            models: [
              {
                name: 'models/gemini-2.5-pro',
                displayName: 'gemini-2.5-pro',
                supportedGenerationMethods: ['generateContent'],
              },
              {
                name: 'models/mimo-v2.6-flash-free',
                supportedGenerationMethods: ['generateContent'],
              },
            ],
          }),
          { status: 200 },
        ),
    });

    const fetched = await svc.fetchModels({ apiKey: 'AIza-test' });
    assert.deepEqual(
      fetched.models.map((m) => ({ id: m.id, displayName: m.displayName })),
      [
        { id: 'gemini-2.5-pro', displayName: 'Gemini 2.5 Pro' },
        { id: 'mimo-v2.6-flash-free', displayName: 'MiMo V2.6 Flash' },
      ],
    );

    const saved = svc.upsertProvider({
      name: 'Custom Gemini',
      apiKey: 'AIza-test',
      models: [
        { id: 'deepseek-v4.1-flash-free', displayName: 'Raw -free', nameExplicit: true, enabled: true },
        { id: 'hy4-flash-free', displayName: 'hy4-flash-free', nameExplicit: false, enabled: true },
      ],
    });
    assert.equal(saved.models[0]?.nameExplicit, true);
    assert.equal('nameExplicit' in (saved.models[1] ?? {}), false);

    const stored = svc.getStoredProvider(saved.id)!;
    const catalogModels = buildAgyApiProviderCatalogModels([stored]);
    assert.deepEqual(
      catalogModels.map((m) => ({ id: m.id, name: m.name })),
      [
        { id: 'deepseek-v4.1-flash-free', name: 'Raw -free' },
        { id: 'hy4-flash-free', name: 'Hunyuan 4 Flash' },
      ],
    );
  });

  it('preserves nameExplicit in cleanProviderModels and resolves Claude catalog display names', () => {
    const provider = buildClaudeProviderFromUpsert({
      name: 'Relay',
      providerKind: 'custom',
      baseUrl: 'https://relay.example.com',
      authToken: 'sk-1',
      models: [
        { id: 'deepseek-v4.1-flash-free', displayName: 'Pinned -free', nameExplicit: true, enabled: true },
        { id: 'vendor/qwen3-coder-max', displayName: 'vendor/qwen3-coder-max', nameExplicit: false, enabled: true },
      ],
    });
    assert.equal(provider.models?.[0]?.nameExplicit, true);
    assert.equal('nameExplicit' in (provider.models?.[1] ?? {}), false);

    const catalog = buildClaudeCatalogModels(true, undefined, { activeProvider: provider });
    assert.deepEqual(
      catalog.map((m) => ({ id: m.id, name: m.name })),
      [
        { id: 'deepseek-v4.1-flash-free', name: 'Pinned -free' },
        { id: 'vendor/qwen3-coder-max', name: 'Qwen 3 Coder Max' },
      ],
    );
  });
});
