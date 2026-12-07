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

test('FALLBACK_CATALOG_MODELS exposes accurate Gemini 4 and Claude 5.5 / CPA defaults', () => {
  const agyIds = FALLBACK_CATALOG_MODELS.filter((m) => m.engine === 'agy').map((m) => m.id);
  const ccIds = FALLBACK_CATALOG_MODELS.filter((m) => m.engine === 'claude-code').map((m) => m.id);

  assert.deepEqual(agyIds, [
    'gemini-4-neon',
    'gemini-4-carbon',
    'gemini-4-hydrogen',
    'gemini-pro-orchestrator',
  ]);
  assert.deepEqual(ccIds, [
    'auto/gemini-4-hydrogen[1m]',
    'agy/gemini-4-neon',
    'agy/claude-opus-5-5',
  ]);
});

test('isModelEntryCompatibleWithEngine blocks cross-harness slugs in rail filtering and sorting', () => {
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
  assert.equal(isModelEntryCompatibleWithEngine({ id: 'auto/gemini-4-hydrogen[1m]', engine: 'agy' }, 'agy'), false);
  assert.equal(isModelEntryCompatibleWithEngine({ id: 'route:partner-model', engine: 'claude-code' }, 'claude-code'), true);

  const ccRail = filterModelsByRail(mixed, 'claude-code', [], [], []);
  assert.equal(ccRail.some((m) => m.id === 'gemini-pro-orchestrator'), false);
  assert.deepEqual(ccRail.map((m) => m.id), [
    'auto/gemini-4-hydrogen[1m]',
    'agy/gemini-4-neon',
    'agy/claude-opus-5-5',
  ]);

  const agySorted = sortCatalogModels(mixed, 'agy');
  assert.equal(agySorted.some((m) => m.id === 'auto/gemini-4-hydrogen[1m]'), false);
  assert.equal(agySorted.at(-1)?.id, 'gemini-pro-orchestrator');
});
