/**
 * Purpose: Unit tests for Track T3 fallback model catalog defaults and engine-scoped model compatibility guard.
 * Context: Verifies FALLBACK_CATALOG_MODELS and isModelEntryCompatibleWithEngine across rails and sorting.
 * Exports/Usage: Executed via `node --test packages/web-ui/tests/modelSelectorCompatibility.test.ts`.
 * Prerequisites: Node >= 22.18.0 and ../src/features/model-selector/modelSelectorModel.ts.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  FALLBACK_CATALOG_MODELS,
  filterModelsByRail,
  isModelEntryCompatibleWithEngine,
  sortCatalogModels,
} from '../src/features/model-selector/modelSelectorModel.ts';
import type { CatalogModelEntry } from '../src/types/index.ts';

test('FALLBACK_CATALOG_MODELS exposes accurate Gemini 4 / Helium and Claude 5.5 / 5.6 / CPA defaults', () => {
  const agyIds = FALLBACK_CATALOG_MODELS.filter((m) => m.engine === 'agy').map((m) => m.id);
  const ccIds = FALLBACK_CATALOG_MODELS.filter((m) => m.engine === 'claude-code').map((m) => m.id);

  assert.deepEqual(agyIds, [
    'gemini-4-neon',
    'gemini-4-carbon',
    'gemini-4-hydrogen',
    'gemini-helium',
    'claude-opus-5-6',
    'claude-sonnet-5-6',
    'gemini-pro-orchestrator',
  ]);
  assert.deepEqual(ccIds, [
    'auto/gemini-4-hydrogen[1m]',
    'agy/gemini-4-neon',
    'agy/claude-opus-5-5',
    'claude-opus-5-6',
    'claude-sonnet-5-6',
    'claude-haiku-5-5',
    'claude-haiku-4-5',
  ]);

  const helium = FALLBACK_CATALOG_MODELS.find((m) => m.id === 'gemini-helium');
  assert.equal(helium?.name, 'Gemini Helium');
  assert.deepEqual(helium?.effortLevels, ['minimal', 'low', 'medium', 'high', 'xhigh']);
  assert.equal(helium?.defaultEffort, 'high');

  const opus56 = FALLBACK_CATALOG_MODELS.find((m) => m.id === 'claude-opus-5-6' && m.engine === 'agy');
  assert.equal(opus56?.name, 'Claude Opus 5.6');
  assert.deepEqual(opus56?.effortLevels, ['low', 'medium', 'high', 'xhigh', 'max']);
  assert.equal(opus56?.defaultEffort, 'high');

  const opus56Cc = FALLBACK_CATALOG_MODELS.find((m) => m.id === 'claude-opus-5-6' && m.engine === 'claude-code');
  assert.equal(opus56Cc?.name, 'Claude Opus 5.6');
  assert.equal(opus56Cc?.supportsFastMode, true);
  assert.deepEqual(opus56Cc?.effortLevels, ['default', 'low', 'medium', 'high', 'xhigh', 'max']);
  assert.equal(opus56Cc?.defaultEffort, 'high');

  const sonnet56Cc = FALLBACK_CATALOG_MODELS.find((m) => m.id === 'claude-sonnet-5-6' && m.engine === 'claude-code');
  assert.equal(sonnet56Cc?.name, 'Claude Sonnet 5.6');
  assert.equal(sonnet56Cc?.supportsFastMode, false);
  assert.deepEqual(sonnet56Cc?.effortLevels, ['default', 'low', 'medium', 'high', 'xhigh', 'max']);
  assert.equal(sonnet56Cc?.defaultEffort, 'high');
});

test('isModelEntryCompatibleWithEngine blocks Gemini Helium & 3.x/4.x/orchestrator on Claude Code while keeping gateway prefixes', () => {
  const mixed: CatalogModelEntry[] = [
    ...FALLBACK_CATALOG_MODELS,
    {
      id: 'gemini-pro-orchestrator',
      name: 'Leaked AGY slug on CC',
      engine: 'claude-code',
      isOrchestrator: false,
      effortLevels: ['high'],
      supportsUltracode: true,
      available: true,
    },
    {
      id: 'gemini-helium',
      name: 'Leaked Gemini Helium on CC',
      engine: 'claude-code',
      isOrchestrator: false,
      effortLevels: ['high'],
      supportsUltracode: true,
      available: true,
    },
    {
      id: 'auto/gemini-4-hydrogen[1m]',
      name: 'Leaked CC slug on AGY',
      engine: 'agy',
      isOrchestrator: false,
      effortLevels: ['high'],
      supportsUltracode: false,
      available: true,
    },
  ];

  assert.equal(isModelEntryCompatibleWithEngine({ id: 'gemini-pro-orchestrator', engine: 'claude-code' }, 'claude-code'), false);
  assert.equal(isModelEntryCompatibleWithEngine({ id: 'gemini-helium', engine: 'claude-code' }, 'claude-code'), false);
  assert.equal(isModelEntryCompatibleWithEngine({ id: 'gemini-helium', engine: 'agy' }, 'agy'), true);
  assert.equal(isModelEntryCompatibleWithEngine({ id: 'gemini-3.5-pro', engine: 'claude-code' }, 'claude-code'), false);
  assert.equal(isModelEntryCompatibleWithEngine({ id: 'auto/gemini-4-hydrogen[1m]', engine: 'claude-code' }, 'claude-code'), true);
  assert.equal(isModelEntryCompatibleWithEngine({ id: 'auto/gemini-helium', engine: 'claude-code' }, 'claude-code'), true);
  assert.equal(isModelEntryCompatibleWithEngine({ id: 'agy/gemini-helium', engine: 'claude-code' }, 'claude-code'), true);
  assert.equal(isModelEntryCompatibleWithEngine({ id: 'auto/gemini-4-hydrogen[1m]', engine: 'agy' }, 'agy'), false);
  assert.equal(isModelEntryCompatibleWithEngine({ id: 'route:partner-model', engine: 'claude-code' }, 'claude-code'), true);

  const ccRail = filterModelsByRail(mixed, 'claude-code', [], [], []);
  assert.equal(ccRail.some((m) => m.id === 'gemini-pro-orchestrator'), false);
  assert.equal(ccRail.some((m) => m.id === 'gemini-helium'), false);
  assert.deepEqual(ccRail.map((m) => m.id), [
    'auto/gemini-4-hydrogen[1m]',
    'agy/gemini-4-neon',
    'agy/claude-opus-5-5',
    'claude-opus-5-6',
    'claude-sonnet-5-6',
    'claude-haiku-5-5',
    'claude-haiku-4-5',
  ]);

  const agySorted = sortCatalogModels(mixed, 'agy');
  assert.equal(agySorted.some((m) => m.id === 'auto/gemini-4-hydrogen[1m]'), false);
  assert.equal(agySorted.at(-1)?.id, 'gemini-pro-orchestrator');
});
