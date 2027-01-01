/**
 * Purpose: Unit tests for Cindy-style model search filtering, pinned favorites, and recent-models persistence.
 * Context: Runs directly under Node >= 22.18 native type stripping with zero DOM dependencies.
 * Exports/Usage: Executed via `node --test tests/cindy-model-search-favs.test.ts`.
 * Prerequisites: node:test, node:assert/strict, ../src/store/storage.ts, ../src/features/model-selector/modelSelectorModel.ts.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MODEL_RECENTS_LIMIT,
  pushStoredModelRecent,
  readStoredModelFavorites,
  readStoredModelRecents,
  toggleStoredModelFavorite,
  writeStoredModelFavorites,
  writeStoredModelRecents,
} from '../src/store/storage.ts';
import {
  buildModelSelectionPatch,
  FALLBACK_CATALOG_MODELS,
  filterCatalogModels,
  filterModelsByRail,
  formatEffortCompactLabel,
  formatEngineQuotaSummary,
  MODEL_RAIL_ITEMS,
  pushRecentModelId,
  resolveQuickAccessModels,
  resolveRailHeaderTitle,
  resolveRailModelList,
  resolveSelectorTriggerSummary,
  resolveUltracodeControlState,
  sortCatalogModels,
  toggleFavoriteId,
} from '../src/features/model-selector/modelSelectorModel.ts';
import { createDefaultEnginesStatus } from '../src/types/index.ts';

function withMockLocalStorage(run: (backing: Map<string, string>) => void): void {
  const backing = new Map<string, string>();
  const mockStorage: Storage = {
    get length() {
      return backing.size;
    },
    clear() {
      backing.clear();
    },
    getItem(key: string) {
      return backing.get(key) ?? null;
    },
    key(index: number) {
      return Array.from(backing.keys())[index] ?? null;
    },
    removeItem(key: string) {
      backing.delete(key);
    },
    setItem(key: string, value: string) {
      backing.set(key, value);
    },
  };
  const prevDesc = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', {
    value: mockStorage,
    configurable: true,
    writable: true,
  });
  try {
    run(backing);
  } finally {
    if (prevDesc) {
      Object.defineProperty(globalThis, 'localStorage', prevDesc);
    } else {
      Reflect.deleteProperty(globalThis, 'localStorage');
    }
  }
}

test('storage.ts persists mbot.modelFavorites and mbot.modelRecents with deduplication and cap of 6', () => {
  assert.deepEqual(readStoredModelFavorites(), []);
  assert.deepEqual(readStoredModelRecents(), []);

  withMockLocalStorage((backing) => {
    writeStoredModelFavorites(['claude-sonnet-4-5', 'gemini-2.5-pro', 'claude-sonnet-4-5', '']);
    assert.deepEqual(readStoredModelFavorites(), ['claude-sonnet-4-5', 'gemini-2.5-pro']);
    assert.equal(backing.get('mbot.modelFavorites'), '["claude-sonnet-4-5","gemini-2.5-pro"]');

    const afterToggleOff = toggleStoredModelFavorite('claude-sonnet-4-5');
    assert.deepEqual(afterToggleOff, ['gemini-2.5-pro']);
    const afterToggleOn = toggleStoredModelFavorite('claude-opus-4-6');
    assert.deepEqual(afterToggleOn, ['gemini-2.5-pro', 'claude-opus-4-6']);

    writeStoredModelRecents(['m1', 'm2', 'm3', 'm4', 'm5', 'm6', 'm7']);
    assert.equal(MODEL_RECENTS_LIMIT, 6);
    assert.deepEqual(readStoredModelRecents(), ['m1', 'm2', 'm3', 'm4', 'm5', 'm6']);

    const afterPushExisting = pushStoredModelRecent('m4');
    assert.deepEqual(afterPushExisting, ['m4', 'm1', 'm2', 'm3', 'm5', 'm6']);

    const afterPushNew = pushStoredModelRecent('m8');
    assert.deepEqual(afterPushNew, ['m8', 'm4', 'm1', 'm2', 'm3', 'm5']);
  });
});

test('filterCatalogModels matches by id, label, engine, and display engine alias', () => {
  const models = sortCatalogModels(FALLBACK_CATALOG_MODELS, 'all');
  assert.equal(filterCatalogModels(models, '').length, models.length);
  assert.equal(filterCatalogModels(models, '   ').length, models.length);

  const byId = filterCatalogModels(models, '4-carbon');
  assert.deepEqual(byId.map((m) => m.id), ['gemini-4-carbon']);

  const byName = filterCatalogModels(models, 'Opus 5.5');
  assert.deepEqual(byName.map((m) => m.id), ['agy/claude-opus-5-5']);

  const byEngineAlias = filterCatalogModels(models, 'antigravity');
  assert.deepEqual(
    byEngineAlias.map((m) => m.id),
    [
      'gemini-4-neon',
      'gemini-4-carbon',
      'gemini-4-hydrogen',
      'gemini-helium',
      'claude-opus-5-6',
      'claude-sonnet-5-6',
      'gemini-pro-orchestrator',
    ],
  );

  const byClaude = filterCatalogModels(models, 'claude-code');
  assert.deepEqual(
    byClaude.map((m) => m.id),
    [
      'auto/gemini-4-hydrogen[1m]',
      'agy/gemini-4-neon',
      'agy/claude-opus-5-5',
      'claude-opus-5-6',
      'claude-sonnet-5-6',
      'claude-haiku-5-5',
      'claude-haiku-4-5',
    ],
  );

  assert.deepEqual(filterCatalogModels(models, 'nonexistent-xyz'), []);
});

test('resolveQuickAccessModels prioritizes favorites, appends non-duplicate recents, and ignores unknown ids', () => {
  const models = sortCatalogModels(FALLBACK_CATALOG_MODELS, 'all');
  let favs = toggleFavoriteId([], 'agy/claude-opus-5-5');
  favs = toggleFavoriteId(favs, 'agy:gemini-4-hydrogen');
  assert.deepEqual(favs, ['agy/claude-opus-5-5', 'agy:gemini-4-hydrogen']);

  let recents: string[] = [];
  for (const id of ['gemini-4-carbon', 'agy/claude-opus-5-5', 'auto/gemini-4-hydrogen[1m]', 'unknown-model']) {
    recents = pushRecentModelId(recents, id);
  }

  const quick = resolveQuickAccessModels(models, favs, recents);
  assert.deepEqual(quick.favorites.map((m) => m.id), ['agy/claude-opus-5-5', 'gemini-4-hydrogen']);
  assert.deepEqual(quick.recents.map((m) => m.id), ['auto/gemini-4-hydrogen[1m]', 'gemini-4-carbon']);
  assert.deepEqual(
    quick.combined.map((m) => m.id),
    ['agy/claude-opus-5-5', 'gemini-4-hydrogen', 'auto/gemini-4-hydrogen[1m]', 'gemini-4-carbon'],
  );

  const unpinned = toggleFavoriteId(favs, 'agy/claude-opus-5-5');
  assert.deepEqual(unpinned, ['agy:gemini-4-hydrogen']);
});

test('selector preserves Default/Inherit summary, direct-before-orchestrator order, engine switch, and Ultracode', () => {
  const sorted = sortCatalogModels(FALLBACK_CATALOG_MODELS, 'all');
  const firstOrchestratorIdx = sorted.findIndex((m) => m.isOrchestrator);
  assert.equal(firstOrchestratorIdx, sorted.length - 1);

  const inherit = resolveSelectorTriggerSummary('agy', null, sorted, '自动默认');
  assert.equal(inherit.isInherit, true);
  assert.equal(inherit.displayName, '自动默认');

  const claudeEntry = sorted.find((m) => m.id === 'auto/gemini-4-hydrogen[1m]')!;
  const patch = buildModelSelectionPatch(claudeEntry, 'high', true);
  assert.deepEqual(patch, {
    engine: 'claude-code',
    modelId: 'auto/gemini-4-hydrogen[1m]',
    effortLevel: 'high',
    ultracode: true,
  });

  const agyEntry = sorted.find((m) => m.id === 'gemini-4-carbon')!;
  const agyPatch = buildModelSelectionPatch(agyEntry, 'max', true);
  assert.equal(agyPatch.engine, 'agy');
  assert.equal(agyPatch.ultracode, false);
  assert.equal(resolveUltracodeControlState('claude-code', true).activeBadge, true);
});

test('rail filtering (recent, favorites, routes, all, agy, claude-code), search override, and compact effort badges', () => {
  assert.deepEqual(MODEL_RAIL_ITEMS, ['recent', 'favorites', 'routes', 'all', 'agy', 'claude-code']);

  const models = sortCatalogModels(FALLBACK_CATALOG_MODELS, 'all');
  const favs = ['agy/claude-opus-5-5', 'agy:gemini-4-hydrogen'];
  const recents = ['gemini-4-carbon', 'auto/gemini-4-hydrogen[1m]'];

  assert.equal(filterModelsByRail(models, 'all', favs, recents).length, models.length);
  assert.deepEqual(
    filterModelsByRail(models, 'favorites', favs, recents).map((m) => m.id),
    ['agy/claude-opus-5-5', 'gemini-4-hydrogen'],
  );
  assert.deepEqual(
    filterModelsByRail(models, 'recent', favs, recents).map((m) => m.id),
    ['gemini-4-carbon', 'auto/gemini-4-hydrogen[1m]'],
  );
  assert.deepEqual(
    filterModelsByRail(models, 'agy', favs, recents).map((m) => m.id),
    [
      'gemini-4-neon',
      'gemini-4-carbon',
      'gemini-4-hydrogen',
      'gemini-helium',
      'claude-opus-5-6',
      'claude-sonnet-5-6',
      'gemini-pro-orchestrator',
    ],
  );
  assert.deepEqual(
    filterModelsByRail(models, 'claude-code', favs, recents).map((m) => m.id),
    [
      'auto/gemini-4-hydrogen[1m]',
      'agy/gemini-4-neon',
      'agy/claude-opus-5-5',
      'claude-opus-5-6',
      'claude-sonnet-5-6',
      'claude-haiku-5-5',
      'claude-haiku-4-5',
    ],
  );

  // Active search overrides rail to 'all' and searches across all engines
  const searching = resolveRailModelList({
    models,
    rail: 'agy',
    query: 'opus',
    favoriteIds: favs,
    recentIds: recents,
  });
  assert.equal(searching.isSearching, true);
  assert.equal(searching.effectiveRail, 'all');
  assert.deepEqual(searching.items.map((m) => m.id), ['claude-opus-5-6', 'agy/claude-opus-5-5', 'claude-opus-5-6']);
  assert.equal(resolveRailHeaderTitle(searching.effectiveRail, searching.isSearching), '搜索结果');

  // Empty search restores selected rail
  const idle = resolveRailModelList({
    models,
    rail: 'claude-code',
    query: '   ',
    favoriteIds: favs,
    recentIds: recents,
  });
  assert.equal(idle.isSearching, false);
  assert.equal(idle.effectiveRail, 'claude-code');
  assert.equal(resolveRailHeaderTitle(idle.effectiveRail, idle.isSearching), 'Claude Code');

  // Compact Chinese effort labels
  assert.equal(formatEffortCompactLabel('minimal'), '极低');
  assert.equal(formatEffortCompactLabel('low'), '低');
  assert.equal(formatEffortCompactLabel('medium'), '中');
  assert.equal(formatEffortCompactLabel('high'), '高');
  assert.equal(formatEffortCompactLabel('xhigh'), '极高');
  assert.equal(formatEffortCompactLabel('max'), '最大');
});

test('formatEngineQuotaSummary formats Antigravity and Claude Code quota groups for rail header', () => {
  const base = createDefaultEnginesStatus();
  assert.equal(formatEngineQuotaSummary(base, 'agy'), null);
  assert.equal(formatEngineQuotaSummary(base, 'all'), null);

  const populated = {
    ...base,
    agy: {
      ...base.agy,
      quotaGroups: [
        {
          groupName: 'Gemini',
          buckets: [{ id: 'g1', label: 'Gemini', window: '5h', remainingPercent: 84.6, resetTime: null }],
        },
        {
          groupName: 'Claude & GPT',
          buckets: [{ id: 'c1', label: 'Claude & GPT', window: '5h', remainingPercent: 60.2, resetTime: null }],
        },
      ],
    },
    claude: {
      ...base.claude,
      subscriptionTier: 'Max 5x',
    },
  };

  assert.equal(formatEngineQuotaSummary(populated, 'agy'), 'Gemini 85% · Claude & GPT 60%');
  assert.equal(formatEngineQuotaSummary(populated, 'claude-code'), 'Max 5x');
  assert.equal(formatEngineQuotaSummary(populated, 'favorites'), null);
});
