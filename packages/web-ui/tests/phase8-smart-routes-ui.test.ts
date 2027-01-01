/**
 * Purpose: Pure unit tests for Smart Routes UI state, topology layout, source ordering, and left-rail selection helpers.
 * Context: Runs under Node >= 22.18 native type stripping with zero DOM dependencies.
 * Exports/Usage: Executed via `node --test packages/web-ui/tests/phase8-smart-routes-ui.test.ts`.
 * Prerequisites: node:test, node:assert/strict, ../src/features/settings/smartRoutesModel.ts, ../src/features/settings/providerSplitModel.ts.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  SMART_ROUTE_PRESETS,
  addRouteSource,
  buildPartnerModelUpdateInput,
  buildSmartRouteGraphLayout,
  buildUpsertSmartRouteInput,
  catalogEntryToRouteSource,
  filterCatalogForRoutePicker,
  formatRouteEffortLabel,
  moveRouteSource,
  removeRouteSource,
  resolveEffectivePartnerModelDisplay,
  resolveSourceEffortOptions,
  updateRouteSourceEffort,
  validateSmartRouteDraft,
} from '../src/features/settings/smartRoutesModel.ts';
import {
  SMART_ROUTES_SELECTION,
  isProviderSelectionMatch,
  isSmartRoutesSelection,
  reconcileProviderSelection,
} from '../src/features/settings/providerSplitModel.ts';
import {
  createDefaultWorkbenchSettings,
  mergePassiveModelsConfig,
  mergeWorkbenchSettings,
  normalizeWorkbenchSettings,
  type CatalogModelEntry,
  type ClaudeProviderProfile,
  type PartnerDetailRecord,
  type SmartRouteRecord,
  type SmartRouteSource,
} from '../src/types/index.ts';

const SAMPLE_CATALOG: readonly CatalogModelEntry[] = [
  {
    id: 'claude-opus-4-6',
    name: 'Claude Opus 4.6',
    engine: 'agy',
    providerName: 'Antigravity',
    isOrchestrator: false,
    effortLevels: ['medium', 'high'],
    defaultEffort: 'high',
    supportsUltracode: false,
    available: true,
  },
  {
    id: 'claude-sonnet-4-5',
    name: 'Claude Sonnet 4.5',
    engine: 'claude-code',
    providerId: 'cpa-relay',
    providerName: 'CPA 中转',
    providerKind: 'new-api',
    isOrchestrator: false,
    effortLevels: ['low', 'medium', 'high'],
    defaultEffort: 'high',
    supportsUltracode: true,
    available: true,
  },
  {
    id: 'gemini-2.5-flash',
    name: 'Gemini 2.5 Flash',
    engine: 'agy',
    providerName: 'Antigravity',
    isOrchestrator: false,
    effortLevels: ['minimal', 'low', 'medium'],
    defaultEffort: 'medium',
    supportsUltracode: false,
    available: true,
  },
];

test('SMART_ROUTE_PRESETS includes 伙伴模型 and 辅助模型', () => {
  assert.deepEqual(
    SMART_ROUTE_PRESETS.map((p) => p.name),
    ['伙伴模型', '辅助模型'],
  );
  assert.ok(SMART_ROUTE_PRESETS.every((p) => p.description.length > 0));
});

test('buildSmartRouteGraphLayout deduplicates shared sources and connects routes with primary/fallback edges', () => {
  const empty = buildSmartRouteGraphLayout([], SAMPLE_CATALOG);
  assert.equal(empty.routeNodes.length, 0);
  assert.equal(empty.sourceNodes.length, 0);
  assert.equal(empty.edges.length, 0);
  assert.equal(empty.height, 0);

  const routes: SmartRouteRecord[] = [
    {
      id: 'partner',
      name: '伙伴模型',
      strategy: 'ordered',
      updatedAt: '2026-12-04T00:00:00Z',
      sources: [
        { engine: 'agy', modelId: 'claude-opus-4-6', label: 'Claude Opus 4.6' },
        { engine: 'claude-code', providerId: 'cpa-relay', modelId: 'claude-sonnet-4-5' },
      ],
    },
    {
      id: 'helper',
      name: '辅助模型',
      strategy: 'ordered',
      updatedAt: '2026-12-04T00:00:00Z',
      sources: [
        { engine: 'agy', modelId: 'gemini-2.5-flash' },
        { engine: 'claude-code', providerId: 'cpa-relay', modelId: 'claude-sonnet-4-5' },
      ],
    },
  ];

  const layout = buildSmartRouteGraphLayout(routes, SAMPLE_CATALOG);
  assert.equal(layout.routeNodes.length, 2);
  assert.equal(layout.sourceNodes.length, 3);
  assert.equal(layout.edges.length, 4);
  assert.ok(layout.height > 0);

  assert.equal(layout.routeNodes[0]?.name, '伙伴模型');
  assert.equal(layout.routeNodes[0]?.sourceCount, 2);
  assert.equal(layout.sourceNodes[0]?.badgeKind, 'agy');
  assert.equal(layout.sourceNodes[1]?.providerLabel, 'CPA 中转');
  assert.equal(layout.sourceNodes[1]?.badgeKind, 'cpa');
  assert.equal(layout.sourceNodes[2]?.modelLabel, 'Gemini 2.5 Flash');

  const partnerPrimary = layout.edges[0];
  const partnerFallback = layout.edges[1];
  assert.equal(partnerPrimary?.routeId, 'partner');
  assert.equal(partnerPrimary?.order, 1);
  assert.equal(partnerPrimary?.isPrimary, true);
  assert.equal(partnerPrimary?.y1, layout.routeNodes[0]?.centerY);
  assert.equal(partnerPrimary?.y2, layout.sourceNodes[0]?.centerY);
  assert.match(partnerPrimary?.pathD ?? '', /^M 0 \d+(\.\d+)? C /);

  assert.equal(partnerFallback?.order, 2);
  assert.equal(partnerFallback?.isPrimary, false);
  assert.equal(partnerFallback?.sourceKey, layout.edges[3]?.sourceKey);
});

test('moveRouteSource, addRouteSource, and removeRouteSource maintain immutable ordered source lists', () => {
  const s1 = catalogEntryToRouteSource(SAMPLE_CATALOG[0]!);
  const s2 = catalogEntryToRouteSource(SAMPLE_CATALOG[1]!);
  const s3 = catalogEntryToRouteSource(SAMPLE_CATALOG[2]!);

  let list: SmartRouteSource[] = [];
  list = addRouteSource(list, s1);
  list = addRouteSource(list, s2);
  list = addRouteSource(list, s2); // duplicate ignored
  list = addRouteSource(list, s3);
  assert.deepEqual(list.map((s) => s.modelId), ['claude-opus-4-6', 'claude-sonnet-4-5', 'gemini-2.5-flash']);

  // Move up from index 0 is no-op
  assert.deepEqual(moveRouteSource(list, 0, -1).map((s) => s.modelId), ['claude-opus-4-6', 'claude-sonnet-4-5', 'gemini-2.5-flash']);
  // Move down from last index is no-op
  assert.deepEqual(moveRouteSource(list, 2, 1).map((s) => s.modelId), ['claude-opus-4-6', 'claude-sonnet-4-5', 'gemini-2.5-flash']);

  const moved = moveRouteSource(list, 1, -1);
  assert.deepEqual(moved.map((s) => s.modelId), ['claude-sonnet-4-5', 'claude-opus-4-6', 'gemini-2.5-flash']);

  const removed = removeRouteSource(moved, 1);
  assert.deepEqual(removed.map((s) => s.modelId), ['claude-sonnet-4-5', 'gemini-2.5-flash']);
  assert.equal(removeRouteSource(removed, 99).length, 2);
});

test('filterCatalogForRoutePicker, validateSmartRouteDraft, and buildUpsertSmartRouteInput handle picker & save payloads', () => {
  assert.equal(filterCatalogForRoutePicker(SAMPLE_CATALOG, '', 'all').length, 3);
  assert.equal(filterCatalogForRoutePicker(SAMPLE_CATALOG, '', 'agy').length, 2);
  assert.equal(filterCatalogForRoutePicker(SAMPLE_CATALOG, 'CPA', 'all').length, 1);

  assert.match(validateSmartRouteDraft('  ', []) ?? '', /路由名称/);
  assert.match(validateSmartRouteDraft('伙伴模型', []) ?? '', /来源/);
  assert.equal(validateSmartRouteDraft('伙伴模型', [catalogEntryToRouteSource(SAMPLE_CATALOG[0]!)]), null);

  const payload = buildUpsertSmartRouteInput(null, ' 伙伴模型 ', '主力路由', [
    catalogEntryToRouteSource(SAMPLE_CATALOG[0]!),
  ]);
  assert.deepEqual(payload, {
    name: '伙伴模型',
    description: '主力路由',
    strategy: 'ordered',
    sources: [{ engine: 'agy', providerName: 'Antigravity', modelId: 'claude-opus-4-6', label: 'Claude Opus 4.6' }],
  });
});

test('providerSplitModel supports { kind: "smart-routes" } selection matching and reconciliation', () => {
  const providers: ClaudeProviderProfile[] = [
    { id: 'cpa-relay', name: 'CPA 中转', providerKind: 'new-api', baseUrl: 'https://cpa.example.com' },
  ];

  assert.equal(isSmartRoutesSelection(SMART_ROUTES_SELECTION), true);
  assert.equal(isSmartRoutesSelection('agy'), false);
  assert.equal(isSmartRoutesSelection({ providerId: 'cpa-relay' }), false);

  assert.equal(isProviderSelectionMatch(SMART_ROUTES_SELECTION, { kind: 'smart-routes' }), true);
  assert.equal(isProviderSelectionMatch(SMART_ROUTES_SELECTION, { providerId: 'cpa-relay' }), false);
  assert.equal(isProviderSelectionMatch(SMART_ROUTES_SELECTION, 'agy'), false);

  assert.deepEqual(
    reconcileProviderSelection(SMART_ROUTES_SELECTION, providers, 'cpa-relay', true),
    SMART_ROUTES_SELECTION,
  );
  assert.deepEqual(
    reconcileProviderSelection(SMART_ROUTES_SELECTION, [], null, false),
    SMART_ROUTES_SELECTION,
  );
});

test('updateRouteSourceEffort, resolveSourceEffortOptions, and graph/upsert preserve and clear per-source effortLevel', () => {
  const s1 = catalogEntryToRouteSource(SAMPLE_CATALOG[0]!);
  const s2 = catalogEntryToRouteSource(SAMPLE_CATALOG[1]!);

  const withEffort = updateRouteSourceEffort([s1, s2], 0, 'max');
  assert.equal(withEffort[0]?.effortLevel, 'max');
  assert.equal(withEffort[1]?.effortLevel, undefined);
  assert.equal('effortLevel' in (withEffort[1] ?? {}), false);
  assert.equal(updateRouteSourceEffort(withEffort, 99, 'low').length, 2);

  const cleared = updateRouteSourceEffort(withEffort, 0, undefined);
  assert.equal(cleared[0]?.effortLevel, undefined);
  assert.equal('effortLevel' in (cleared[0] ?? {}), false);

  assert.deepEqual(resolveSourceEffortOptions(s1, SAMPLE_CATALOG), ['medium', 'high']);
  assert.deepEqual(resolveSourceEffortOptions(withEffort[0]!, SAMPLE_CATALOG), ['medium', 'high', 'max']);
  assert.deepEqual(resolveSourceEffortOptions({ engine: 'agy', modelId: 'unknown' }, SAMPLE_CATALOG), ['low', 'medium', 'high', 'max']);
  assert.equal(formatRouteEffortLabel('max'), '最高');

  const payload = buildUpsertSmartRouteInput('partner', '伙伴模型', '', withEffort);
  assert.equal(payload.sources[0]?.effortLevel, 'max');
  assert.equal('effortLevel' in (payload.sources[1] ?? {}), false);

  const layout = buildSmartRouteGraphLayout([
    { id: 'partner', name: '伙伴模型', strategy: 'ordered', updatedAt: '2026-12-04T00:00:00Z', sources: withEffort },
  ], SAMPLE_CATALOG);
  assert.equal(layout.sourceNodes[0]?.effortLevel, 'max');
  assert.equal(layout.sourceNodes[1]?.effortLevel, undefined);
});

test('resolveEffectivePartnerModelDisplay resolves explicit Smart Route, concrete model, and defaultStartupModel inheritance', () => {
  const routes: SmartRouteRecord[] = [
    {
      id: 'partner',
      name: '伙伴模型',
      strategy: 'ordered',
      updatedAt: '2026-12-04T00:00:00Z',
      sources: [{ engine: 'agy', modelId: 'claude-opus-4-6' }],
    },
    {
      id: 'helper',
      name: '辅助模型',
      strategy: 'ordered',
      updatedAt: '2026-12-04T00:00:00Z',
      sources: [{ engine: 'agy', modelId: 'gemini-2.5-flash' }],
    },
  ];

  // Explicit Smart Route
  const routeRes = resolveEffectivePartnerModelDisplay(
    { defaultModel: 'route:partner', model: null },
    'gemini-2.5-flash',
    routes,
    SAMPLE_CATALOG,
  );
  assert.equal(routeRes.mode, 'route');
  assert.equal(routeRes.isInherited, false);
  assert.equal(routeRes.modelId, 'route:partner');
  assert.equal(routeRes.label, '✨ 伙伴模型');
  assert.match(routeRes.hint, /伙伴模型.*1 个来源/);

  // Explicit concrete model
  const modelRes = resolveEffectivePartnerModelDisplay(
    { defaultModel: 'claude-sonnet-4-5', model: null },
    'route:helper',
    routes,
    SAMPLE_CATALOG,
  );
  assert.equal(modelRes.mode, 'model');
  assert.equal(modelRes.isInherited, false);
  assert.equal(modelRes.modelId, 'claude-sonnet-4-5');
  assert.equal(modelRes.label, 'Claude Sonnet 4.5');

  // Inheriting defaultStartupModel (Smart Route)
  const inheritRoute = resolveEffectivePartnerModelDisplay(
    { defaultModel: null, model: 'claude-opus-4-6' },
    'route:helper',
    routes,
    SAMPLE_CATALOG,
  );
  assert.equal(inheritRoute.mode, 'inherit');
  assert.equal(inheritRoute.isInherited, true);
  assert.equal(inheritRoute.modelId, null);
  assert.equal(inheritRoute.inheritedLabel, '✨ 辅助模型');
  assert.equal(inheritRoute.label, '跟随默认启动模型（✨ 辅助模型）');

  // Inheriting defaultStartupModel (concrete model)
  const inheritConcrete = resolveEffectivePartnerModelDisplay(
    { defaultModel: undefined, model: null },
    'gemini-2.5-flash',
    routes,
    SAMPLE_CATALOG,
  );
  assert.equal(inheritConcrete.mode, 'inherit');
  assert.equal(inheritConcrete.inheritedLabel, 'Gemini 2.5 Flash');
  assert.equal(inheritConcrete.label, '跟随默认启动模型（Gemini 2.5 Flash）');

  // Inheriting when defaultStartupModel is also null
  const inheritSystem = resolveEffectivePartnerModelDisplay(
    { defaultModel: null, model: null },
    null,
    routes,
    SAMPLE_CATALOG,
  );
  assert.equal(inheritSystem.mode, 'inherit');
  assert.equal(inheritSystem.inheritedLabel, null);
  assert.equal(inheritSystem.label, '跟随默认启动模型');
});

test('buildPartnerModelUpdateInput preserves soul, skills, mcpConfig, and grants while updating or clearing model override', () => {
  const detail: PartnerDetailRecord = {
    id: 'architect',
    builtIn: false,
    readOnly: false,
    sourceOrigin: 'workspace',
    defaultHarness: 'agy',
    runtimeEpochSha256: 'abc123',
    manifest: {
      id: 'architect',
      name: '架构师',
      description: 'System architect',
      modelTier: 'pro',
      harnessModels: { agy: 'claude-opus-4-6' },
      nativeTools: ['read_file', 'grep_search'],
      skills: ['review', 'design'],
      mcpServers: ['context7'],
      tags: ['core'],
      mainAgent: true,
      subagent: true,
      defaultHarness: 'agy',
      defaultModel: 'claude-opus-4-6',
      defaultEffort: 'high',
      ultracode: false,
      fallbackModels: ['gemini-2.5-pro'],
      defaultPermissionMode: 'accept-edits',
      skillGrants: { review: { enabled: true, pinned: true } },
      delegatesTo: ['coder'],
    },
    soulMarkdown: '# Architect\nPreserve me',
    mcpConfig: { servers: { context7: { type: 'http', url: 'https://mcp.example.com' } } },
    mountedSkills: [],
  };

  const bound = buildPartnerModelUpdateInput(detail, {
    engine: 'claude-code',
    modelId: 'route:partner',
    effortLevel: 'max',
    ultracode: true,
  });
  assert.equal(bound.defaultHarness, 'claude-code');
  assert.equal(bound.defaultModel, 'route:partner');
  assert.equal(bound.defaultEffort, 'max');
  assert.equal(bound.ultracode, true);
  assert.deepEqual(bound.harnessModels, { 'claude-code': 'route:partner' });
  assert.equal(bound.soulMarkdown, '# Architect\nPreserve me');
  assert.deepEqual(bound.skills, ['review', 'design']);
  assert.deepEqual(bound.mcpConfig?.servers, detail.mcpConfig.servers);
  assert.deepEqual(bound.fallbackModels, ['gemini-2.5-pro']);
  assert.equal(bound.defaultPermissionMode, 'accept-edits');
  assert.deepEqual(bound.skillGrants, { review: { enabled: true, pinned: true } });
  assert.deepEqual(bound.delegatesTo, ['coder']);

  const cleared = buildPartnerModelUpdateInput(detail, {
    engine: 'agy',
    modelId: null,
    effortLevel: 'high',
    ultracode: false,
  });
  assert.equal(cleared.defaultModel, null);
  assert.equal(cleared.harnessModels, undefined);
  assert.equal(cleared.soulMarkdown, '# Architect\nPreserve me');
  assert.deepEqual(cleared.skills, ['review', 'design']);
});

test('normalizeWorkbenchSettings normalizes defaultStartupModel, defaultAuxModel, defaultCompanionModel, defaultMemoryCurationModel, and defaultPassiveModels', () => {
  const defaults = createDefaultWorkbenchSettings();
  assert.equal(defaults.defaultStartupModel, null);
  assert.equal(defaults.defaultAuxModel, null);
  assert.equal(defaults.defaultCompanionModel, null);
  assert.equal(defaults.defaultMemoryCurationModel, null);
  assert.deepEqual(defaults.defaultPassiveModels, { agy: 'inherit', 'claude-code': 'inherit' });

  const normalized = normalizeWorkbenchSettings({
    defaultCwd: '/tmp/ws',
    permissionPolicy: 'ask',
    defaultHarness: 'claude-code',
    defaultStartupModel: ' route:partner ',
    defaultAuxModel: '  ',
    defaultCompanionModel: ' route:companion ',
    defaultMemoryCurationModel: ' gemini-4-hydrogen ',
    defaultPassiveModels: { agy: 'flash_lite', 'claude-code': ' claude-haiku-4-5 ' },
    updatedAt: '2026-12-04T10:00:00Z',
  });
  assert.equal(normalized.defaultStartupModel, 'route:partner');
  assert.equal(normalized.defaultAuxModel, null);
  assert.equal(normalized.defaultCompanionModel, 'route:companion');
  assert.equal(normalized.defaultMemoryCurationModel, 'gemini-4-hydrogen');
  assert.deepEqual(normalized.defaultPassiveModels, { agy: 'flash_lite', 'claude-code': 'claude-haiku-4-5' });
});

test('mergeWorkbenchSettings preserves, partially updates, and clears defaultStartupModel, defaultAuxModel, defaultCompanionModel, defaultMemoryCurationModel, and defaultPassiveModels', () => {
  const base = normalizeWorkbenchSettings({
    defaultStartupModel: 'route:partner',
    defaultCompanionModel: 'route:companion',
    defaultMemoryCurationModel: 'gemini-4-hydrogen',
    defaultPassiveModels: { agy: 'flash_lite', 'claude-code': 'claude-haiku-4-5' },
  });
  const partial = mergeWorkbenchSettings(base, {
    defaultAuxModel: 'route:helper',
    defaultCompanionModel: 'claude-haiku-4-5',
    defaultPassiveModels: { agy: 'pro' },
  });
  assert.equal(partial.defaultStartupModel, 'route:partner');
  assert.equal(partial.defaultAuxModel, 'route:helper');
  assert.equal(partial.defaultCompanionModel, 'claude-haiku-4-5');
  assert.equal(partial.defaultMemoryCurationModel, 'gemini-4-hydrogen');
  assert.deepEqual(partial.defaultPassiveModels, { agy: 'pro', 'claude-code': 'claude-haiku-4-5' });

  const clearedClaude = mergeWorkbenchSettings(partial, {
    defaultStartupModel: null,
    defaultMemoryCurationModel: null,
    defaultPassiveModels: { 'claude-code': null },
  });
  assert.equal(clearedClaude.defaultStartupModel, null);
  assert.equal(clearedClaude.defaultCompanionModel, 'claude-haiku-4-5');
  assert.equal(clearedClaude.defaultMemoryCurationModel, null);
  assert.deepEqual(clearedClaude.defaultPassiveModels, { agy: 'pro', 'claude-code': null });
  assert.equal(mergeWorkbenchSettings(clearedClaude, { defaultPassiveModels: null }).defaultPassiveModels, null);
  assert.deepEqual(mergePassiveModelsConfig(null, { agy: 'flash' }), { agy: 'flash' });
  assert.deepEqual(normalizeWorkbenchSettings(clearedClaude).defaultPassiveModels, { agy: 'pro', 'claude-code': null });
});

test('partner override reset clears defaultModel and passiveModels while preserving soul, skills, and mcpConfig', () => {
  const detail: PartnerDetailRecord = {
    id: 'reviewer',
    builtIn: false,
    readOnly: false,
    sourceOrigin: 'workspace',
    defaultHarness: 'agy',
    runtimeEpochSha256: 'hash1',
    manifest: {
      id: 'reviewer',
      name: '代码审查官',
      description: 'Code reviewer',
      modelTier: 'pro',
      passiveModels: { agy: 'flash_lite', 'claude-code': 'haiku' },
      nativeTools: ['read_file', 'grep_search'],
      skills: ['code-review'],
      mcpServers: [],
      defaultHarness: 'agy',
      defaultModel: 'route:partner',
      defaultEffort: 'high',
    },
    soulMarkdown: '# Reviewer',
    mcpConfig: { servers: {} },
    mountedSkills: [],
  };

  const resetPayload = {
    ...buildPartnerModelUpdateInput(detail, {
      engine: detail.defaultHarness,
      modelId: null,
      effortLevel: detail.manifest.defaultEffort ?? 'high',
      ultracode: false,
    }),
    passiveModels: null,
  };

  assert.equal(resetPayload.defaultModel, null);
  assert.equal(resetPayload.harnessModels, undefined);
  assert.equal(resetPayload.passiveModels, null);
  assert.equal(resetPayload.soulMarkdown, '# Reviewer');
  assert.deepEqual(resetPayload.skills, ['code-review']);
  assert.deepEqual(mergePassiveModelsConfig(detail.manifest.passiveModels, { agy: null, 'claude-code': null }), {
    agy: null,
    'claude-code': null,
  });
});
