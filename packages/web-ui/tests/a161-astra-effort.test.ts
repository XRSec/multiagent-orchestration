// Purpose: Verify exact catalog effort propagation through Claude Code and Smart Routes.
// Context: Uses fixture model IDs and capabilities for provider isolation.
// Usage: Run with Node's test runner. No provider or model traffic is sent.
import assert from 'node:assert/strict';
import test from 'node:test';
import { buildClaudeCodeSpawnArgs } from '../../agent-bridge/src/harness/claude-code-stdio-transport.ts';
import { resolveSmartRouteTarget } from '../../daemon-server/src/engines/smart-route-resolver.ts';
import { buildModelSelectionPatch, resolveSelectorTriggerSummary } from '../src/features/model-selector/modelSelectorModel.ts';
import { buildSmartRouteCatalogEntries } from '../src/features/model-selector/smartRouteSelectorModel.ts';
import { resolveSourceEffortOptions, updateRouteSourceEffort } from '../src/features/settings/smartRoutesModel.ts';
import { buildSmartRouteUpsertPayload } from '../src/features/settings/smartRouteTopologyModel.ts';
import type { CatalogModelEntry, SmartRouteRecord } from '../src/types/index.ts';

const model: CatalogModelEntry = {
  engine: 'claude-code', providerId: 'fixture-relay', id: 'fixture/astra', name: 'Astra fixture',
  effortLevels: ['low', 'medium', 'high', 'xhigh', 'max'], defaultEffort: 'high',
  available: true, isOrchestrator: false, supportsUltracode: true,
};
const route: SmartRouteRecord = {
  id: 'fixture', name: 'Fixture route', strategy: 'ordered', updatedAt: '',
  sources: [
    { engine: 'agy', modelId: 'fixture/primary', effortLevel: 'low' },
    { engine: 'claude-code', providerId: model.providerId, modelId: model.id, effortLevel: 'max' },
  ],
};

function cliEffort(modelId: string, effortLevel: 'xhigh' | 'max') {
  const args = buildClaudeCodeSpawnArgs({ systemPrompt: 'Test fixture', model: modelId, effortLevel });
  const settings = args[args.indexOf('--settings') + 1];
  return { model: args[args.indexOf('--model') + 1], effortLevel: JSON.parse(settings).effortLevel };
}

test('an exact Claude relay entry keeps its effort through model selection and CLI settings', () => {
  const other = { ...model, engine: 'agy' as const, effortLevels: ['low', 'medium', 'high'] as const };
  const summary = resolveSelectorTriggerSummary('claude-code', model.id, [other, model]);
  assert.equal(summary.activeModel, model);
  const patch = buildModelSelectionPatch(model, 'max', false);
  assert.deepEqual(patch, { engine: 'claude-code', modelId: model.id, effortLevel: 'max', ultracode: false });
  assert.deepEqual(cliEffort(patch.modelId, 'max'), { model: model.id, effortLevel: patch.effortLevel });
});

test('the selected route candidate uses provider-scoped stops, excluding obsolete saved effort', () => {
  const other = { ...model, providerId: 'other-provider', effortLevels: ['high'] as const };
  const supported = { ...model, effortLevels: ['low', 'high', 'xhigh'] as const };
  const catalog = [other, supported];
  assert.deepEqual(resolveSourceEffortOptions(route.sources[1], catalog, { includeSaved: false }), supported.effortLevels);
  const [preview] = buildSmartRouteCatalogEntries([route], catalog);
  assert.deepEqual(preview.effortLevels, supported.effortLevels);
  assert.equal(preview.defaultEffort, 'high');
  assert.equal(route.sources[1].effortLevel, 'max');
});

test('a fallback candidate keeps its model ID, order and chosen effort through persistence and CLI settings', () => {
  const sources = updateRouteSourceEffort(route.sources, 1, 'xhigh');
  const payload = buildSmartRouteUpsertPayload(route.id, route.name, '', 'ordered', sources);
  assert.deepEqual(payload.sources, [route.sources[0], { ...route.sources[1], effortLevel: 'xhigh' }]);
  const target = resolveSmartRouteTarget('route:fixture', [{ ...route, sources: payload.sources }], undefined,
    (source) => source.providerId === model.providerId);
  assert.equal(target?.sourceIndex, 1);
  assert.equal(target?.engine, 'claude-code');
  assert.equal(target?.providerId, model.providerId);
  assert.equal(target?.effortLevel, 'xhigh');
  assert.deepEqual(cliEffort(target!.modelId, 'xhigh'), { model: model.id, effortLevel: target!.effortLevel });
});
