/**
 * Purpose: Unit & component tests for Track T47 provider model display-name beautification, explicit rename persistence, and free-tier badge parity.
 * Context: Executes pure helpers directly and renders ProviderModelRowItem / ModelOptionRow via Node registerHooks + TypeScript transpiler.
 * Exports/Usage: Executed via `node --test packages/web-ui/tests/t47-provider-model-rename-ui.test.ts`.
 * Prerequisites: node:test, node:assert/strict, node:fs, node:module, node:path, typescript.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';
import {
  addManualClaudeModel,
  draftToClaudeProviderProfile,
  mergeFetchedClaudeModels,
} from '../src/features/settings/claudeProviderModel.ts';
import { addManualAgyModel, buildAgyApiUpsertInput } from '../src/features/settings/agyApiProviderModel.ts';
import {
  formatModelDisplayName,
  isFreeTierModelId,
  normalizeProviderModelSource,
  renameProviderModel,
  resolveModelDisplayInfo,
  serializeProviderModels,
} from '../src/features/settings/modelDisplayName.ts';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const WEB_UI_ROOT = path.resolve(TEST_DIR, '..');

function buildStatefulReactStub(): string {
  return [
    'let stateSlots = []; let cursor = 0;',
    'export const __resetHooks = () => { stateSlots = []; cursor = 0; };',
    'export const __resetCursor = () => { cursor = 0; };',
    'export const useState = (init) => {',
    '  const idx = cursor++;',
    '  if (!(idx in stateSlots)) stateSlots[idx] = typeof init === "function" ? init() : init;',
    '  const setter = (val) => { stateSlots[idx] = typeof val === "function" ? val(stateSlots[idx]) : val; };',
    '  return [stateSlots[idx], setter];',
    '};',
    'export const useEffect = () => {};',
    'export const useLayoutEffect = () => {};',
    'export const useId = () => "stub-id";',
    'export const useRef = (v) => ({ current: v ?? null });',
    'export const useCallback = (fn) => fn;',
    'export const useMemo = (fn) => fn();',
    'export const useContext = (ctx) => ctx?._defaultValue;',
    'export const createContext = (v) => ({ _defaultValue: v });',
    'export const useSyncExternalStore = (_s, g) => g();',
    'export const Fragment = Symbol("Fragment");',
    'export const isValidElement = (v) => Boolean(v && typeof v === "object" && "type" in v);',
    'export const createElement = (type, props, ...children) => ({ type, props: { ...(props ?? {}), ...(children.length === 1 ? { children: children[0] } : children.length > 1 ? { children } : {}) } });',
    'export const cloneElement = (el, props, ...children) => createElement(el?.type, { ...(el?.props ?? {}), ...(props ?? {}) }, ...children);',
    'export const Children = { toArray: (c) => (Array.isArray(c) ? c.flat() : c == null ? [] : [c]), map: (c, fn) => Children.toArray(c).map(fn), count: (c) => Children.toArray(c).length };',
    'export const forwardRef = (fn) => fn;',
    'export const memo = (fn) => fn;',
    'export default { useState, useEffect, useLayoutEffect, useId, useRef, useCallback, useMemo, useContext, createContext, useSyncExternalStore, Fragment, isValidElement, createElement, cloneElement, Children, forwardRef, memo };',
  ].join('\n');
}

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'react' || specifier === 'react/jsx-runtime' || specifier === 'lucide-react' || specifier === 'react-i18next') {
      return { url: `stub:${specifier}`, shortCircuit: true };
    }
    if (specifier.endsWith('.css')) return { url: 'stub:css', shortCircuit: true };
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === 'stub:css') return { format: 'module', source: 'export default {};', shortCircuit: true };
    if (url === 'stub:react') return { format: 'module', source: buildStatefulReactStub(), shortCircuit: true };
    if (url === 'stub:react-i18next') {
      const i18nUrl = pathToFileURL(path.join(WEB_UI_ROOT, 'src/i18n/index.ts')).href;
      return {
        format: 'module',
        source: [
          `import { i18n } from ${JSON.stringify(i18nUrl)};`,
          'export const useTranslation = (ns) => ({ t: i18n.getFixedT(null, ns), i18n, ready: true });',
          'export const initReactI18next = { type: "3rdParty", init() {} };',
        ].join('\n'),
        shortCircuit: true,
      };
    }
    if (url === 'stub:react/jsx-runtime') {
      return {
        format: 'module',
        source: [
          'export const jsx = (type, props) => ({ type, props: props ?? {} });',
          'export const jsxs = (type, props) => ({ type, props: props ?? {} });',
          'export const Fragment = Symbol("Fragment");',
        ].join('\n'),
        shortCircuit: true,
      };
    }
    if (url === 'stub:lucide-react') {
      const icons = [
        'Bot',
        'Check',
        'ChevronDown',
        'CircleCheck',
        'CircleX',
        'Gauge',
        'History',
        'Info',
        'LayoutGrid',
        'Pencil',
        'RotateCcw',
        'Search',
        'Sparkles',
        'Star',
        'Trash2',
        'TriangleAlert',
        'X',
        'Zap',
      ];
      return {
        format: 'module',
        source: icons.map((n) => `export const ${n} = () => null;`).join('\n'),
        shortCircuit: true,
      };
    }
    if (url.endsWith('.tsx')) {
      const filePath = fileURLToPath(url);
      const { outputText } = ts.transpileModule(fs.readFileSync(filePath, 'utf8'), {
        fileName: filePath,
        compilerOptions: {
          jsx: ts.JsxEmit.ReactJSX,
          module: ts.ModuleKind.ESNext,
          target: ts.ScriptTarget.ES2022,
          verbatimModuleSyntax: false,
        },
      });
      return { format: 'module', source: outputText, shortCircuit: true };
    }
    return nextLoad(url, context);
  },
});

const reactStub = (await import('react')) as unknown as { __resetHooks: () => void; __resetCursor: () => void };
const rowMod = await import('../src/features/settings/ProviderModelRowItem.tsx');
const selectorItemsMod = await import('../src/features/model-selector/ModelSelectorItems.tsx');

interface VNodeLike {
  type: unknown;
  props: Record<string, unknown>;
}

function renderDeep(node: unknown): unknown {
  if (!node || typeof node !== 'object') return node;
  if (Array.isArray(node)) return node.map(renderDeep);
  const v = node as Partial<VNodeLike>;
  if (typeof v.type === 'function') {
    return renderDeep((v.type as (p: Record<string, unknown>) => unknown)(v.props ?? {}));
  }
  if (v.props && 'children' in v.props) {
    return { ...v, props: { ...v.props, children: renderDeep(v.props.children) } };
  }
  return node;
}

function findNodes(node: unknown, predicate: (v: VNodeLike) => boolean): VNodeLike[] {
  if (!node || typeof node !== 'object') return [];
  if (Array.isArray(node)) return node.flatMap((item) => findNodes(item, predicate));
  const candidate = node as Partial<VNodeLike>;
  const results: VNodeLike[] = [];
  if ('type' in candidate && candidate.props && predicate(candidate as VNodeLike)) {
    results.push(candidate as VNodeLike);
  }
  if (candidate.props && 'children' in candidate.props) {
    results.push(...findNodes(candidate.props.children, predicate));
  }
  return results;
}

function collectText(node: unknown): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(collectText).join('');
  if (node && typeof node === 'object' && 'props' in node) {
    return collectText((node as { props?: { children?: unknown } }).props?.children);
  }
  return '';
}

test('formatModelDisplayName & resolveModelDisplayInfo implement Option B beautifier and 3-tier priority', () => {
  assert.equal(isFreeTierModelId('deepseek-v4.1-flash-free'), true);
  assert.equal(isFreeTierModelId('model_FREE'), true);
  assert.equal(isFreeTierModelId('org/model:free'), true);
  assert.equal(isFreeTierModelId('vendor/qwen3-coder-max'), false);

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
  assert.equal(formatModelDisplayName('openai/o3-mini').displayName, 'o3 Mini');
  assert.equal(formatModelDisplayName('deepseek-r1-distill').displayName, 'DeepSeek R1 Distill');

  // Priority 1: explicit name wins verbatim
  assert.deepEqual(
    resolveModelDisplayInfo({ id: 'deepseek-v4.1-flash-free', displayName: '我的深度求索 (free)', nameExplicit: true }),
    { displayName: '我的深度求索 (free)', isFree: true, isAutoFormatted: false },
  );
  // Priority 2: non-id displayName strips trailing free suffix when model id is free-tier
  assert.deepEqual(
    resolveModelDisplayInfo({ id: 'deepseek-v4.1-flash-free', displayName: 'DeepSeek V4.1 (free)' }),
    { displayName: 'DeepSeek V4.1', isFree: true, isAutoFormatted: false },
  );
  // Priority 3: identical displayName falls back to Option B beautifier
  assert.deepEqual(
    resolveModelDisplayInfo({ id: 'mimo-v2.6-flash-free', displayName: 'mimo-v2.6-flash-free' }),
    { displayName: 'MiMo V2.6 Flash', isFree: true, isAutoFormatted: true },
  );
});

test('mergeFetchedClaudeModels preserves nameExplicit across repeated fetches and auto-beautifies others', () => {
  const existing = [
    { id: 'deepseek-v4.1-flash-free', displayName: '主力免费高速', nameExplicit: true, enabled: false, source: 'fetched' },
    { id: 'mimo-v2.6-flash-free', displayName: 'mimo-v2.6-flash-free', enabled: true, source: 'fetched' },
    { id: 'custom-manual-1', displayName: '自定义手动', nameExplicit: true, enabled: true, source: 'manual' },
  ];
  const fetched = [
    { id: 'deepseek-v4.1-flash-free', displayName: 'deepseek-v4.1-flash-free', enabled: true, source: 'v1-models' },
    { id: 'mimo-v2.6-flash-free', displayName: 'mimo-v2.6-flash-free', enabled: true, source: 'v1-models' },
    { id: 'hy4-flash-free', displayName: 'hy4-flash-free', enabled: true, source: 'v1-models' },
  ];

  const mergedOnce = mergeFetchedClaudeModels(existing, fetched);
  const mergedTwice = mergeFetchedClaudeModels(mergedOnce, fetched);

  assert.deepEqual(mergedTwice, [
    { id: 'deepseek-v4.1-flash-free', displayName: '主力免费高速', nameExplicit: true, enabled: false, source: 'discovered' },
    { id: 'mimo-v2.6-flash-free', displayName: 'MiMo V2.6 Flash', enabled: true, source: 'discovered' },
    { id: 'hy4-flash-free', displayName: 'Hunyuan 4 Flash', enabled: true, source: 'discovered' },
    { id: 'custom-manual-1', displayName: '自定义手动', nameExplicit: true, enabled: true, source: 'manual' },
  ]);
});

test('normalizeProviderModelSource, mergeFetchedClaudeModels, and serializeProviderModels enforce canonical source enum', () => {
  assert.equal(normalizeProviderModelSource(undefined), undefined);
  assert.equal(normalizeProviderModelSource('   '), undefined);
  assert.equal(normalizeProviderModelSource('discovered'), 'discovered');
  assert.equal(normalizeProviderModelSource('manual'), 'manual');
  assert.equal(normalizeProviderModelSource('slot'), 'slot');
  assert.equal(normalizeProviderModelSource('canonical'), 'canonical');
  assert.equal(normalizeProviderModelSource('fetched'), 'discovered');
  assert.equal(normalizeProviderModelSource('remote'), 'discovered');
  assert.equal(normalizeProviderModelSource('v1-models'), 'discovered');

  const mergedOmitted = mergeFetchedClaudeModels(
    [{ id: 'legacy-only', displayName: 'Legacy Only', enabled: true, source: 'fetched' }],
    [{ id: 'fresh-no-source', displayName: 'fresh-no-source', enabled: true }],
  );
  assert.deepEqual(mergedOmitted.map((m) => ({ id: m.id, source: m.source })), [
    { id: 'fresh-no-source', source: 'discovered' },
    { id: 'legacy-only', source: 'discovered' },
  ]);

  const serialized = serializeProviderModels([
    { id: 'm-fetched', enabled: true, source: 'fetched' },
    { id: 'm-remote', enabled: true, source: 'remote' },
    { id: 'm-manual', enabled: true, source: 'manual' },
    { id: 'm-slot', enabled: true, source: 'slot' },
    { id: 'm-canonical', enabled: true, source: 'canonical' },
    { id: 'm-empty', enabled: false, source: '  ' },
    { id: 'm-none', enabled: false },
  ]);
  const allowed = new Set(['discovered', 'manual', 'slot', 'canonical']);
  for (const item of serialized) {
    if (item.source !== undefined) assert.ok(allowed.has(item.source), `unexpected source: ${item.source}`);
  }
  assert.deepEqual(
    serialized.map((m) => [m.id, m.source]),
    [
      ['m-fetched', 'discovered'],
      ['m-remote', 'discovered'],
      ['m-manual', 'manual'],
      ['m-slot', 'slot'],
      ['m-canonical', 'canonical'],
      ['m-empty', undefined],
      ['m-none', undefined],
    ],
  );
});

test('renameProviderModel and manual add helpers preserve raw model.id and nameExplicit invariants', () => {
  const initial = addManualClaudeModel([], 'deepseek-v4.1-flash-free');
  assert.deepEqual(initial, [
    { id: 'deepseek-v4.1-flash-free', displayName: 'DeepSeek V4.1 Flash', enabled: true, source: 'manual' },
  ]);

  const withCustom = addManualAgyModel(initial, 'hy4-flash-free', '  混元4极速  ');
  assert.deepEqual(withCustom[1], {
    id: 'hy4-flash-free',
    displayName: '混元4极速',
    nameExplicit: true,
    enabled: true,
    source: 'manual',
  });

  const renamed = renameProviderModel(withCustom, 'deepseek-v4.1-flash-free', '  极速 DeepSeek  ');
  assert.equal(renamed[0].id, 'deepseek-v4.1-flash-free');
  assert.equal(renamed[0].displayName, '极速 DeepSeek');
  assert.equal(renamed[0].nameExplicit, true);

  const cleared = renameProviderModel(renamed, 'deepseek-v4.1-flash-free', '   ');
  assert.equal(cleared[0].id, 'deepseek-v4.1-flash-free');
  assert.equal(cleared[0].displayName, 'DeepSeek V4.1 Flash');
  assert.equal(cleared[0].nameExplicit, undefined);

  const claudeProfile = draftToClaudeProviderProfile({
    id: 'cp-1',
    name: 'Test',
    providerKind: 'custom',
    source: 'manual',
    baseUrl: 'https://api.example.com',
    authToken: '',
    apiKey: 'sk-test',
    customHeadersText: '',
    websiteUrl: '',
    defaultModel: '',
    defaultName: '',
    fableModel: '',
    fableName: '',
    opusModel: '',
    opusName: '',
    sonnetModel: '',
    sonnetName: '',
    haikuModel: '',
    haikuName: '',
    subagentModel: '',
    subagentName: '',
    maxContextTokensText: '',
    models: renamed,
  });
  assert.equal(claudeProfile.models?.[1]?.nameExplicit, true);

  const agyPayload = buildAgyApiUpsertInput({
    id: 'agy-1',
    name: 'Gemini Relay',
    baseUrl: 'https://gemini.example.com',
    apiKey: 'AIzaTestKey',
    hasApiKey: true,
    maskedApiKey: 'AIza***ey',
    models: renamed,
    enabled: true,
  });
  assert.equal(agyPayload.models?.[1]?.nameExplicit, true);
});

test('ProviderModelRowItem renders beautified displayName, monospace raw id, green free badge, and inline rename flow', () => {
  reactStub.__resetHooks();
  const renamedCalls: Array<[string, string]> = [];
  const renderRow = () => {
    reactStub.__resetCursor();
    return renderDeep(
      rowMod.ProviderModelRowItem({
        model: { id: 'deepseek-v4.1-flash-free', displayName: 'deepseek-v4.1-flash-free', enabled: true, source: 'fetched' },
        busy: false,
        onToggle: () => {},
        onRename: (id: string, nextName: string) => renamedCalls.push([id, nextName]),
      }),
    );
  };

  const tree1 = renderRow();
  const titleNode = findNodes(tree1, (n) => n.type === 'span' && n.props.className === 'mbot-cp-model-row__name')[0];
  const rawIdNode = findNodes(tree1, (n) => n.type === 'code' && n.props.className === 'mbot-cp-model-row__id')[0];
  const freeBadges = findNodes(tree1, (n) => n.type === 'span' && String(n.props.className ?? '').includes('mbot-badge--ok'));
  const renameBtn = findNodes(
    tree1,
    (n) => n.type === 'button' && n.props['data-testid'] === 'provider-model-rename-btn-deepseek-v4.1-flash-free',
  )[0];

  assert.equal(collectText(titleNode), 'DeepSeek V4.1 Flash');
  assert.equal(collectText(rawIdNode), 'deepseek-v4.1-flash-free');
  assert.equal(collectText(freeBadges[0]), 'free');
  assert.ok(renameBtn);

  // Enter inline edit mode and submit custom name via Enter
  (renameBtn.props.onClick as () => void)();
  const tree2 = renderRow();
  const inputNode = findNodes(
    tree2,
    (n) => n.type === 'input' && n.props['data-testid'] === 'provider-model-rename-input-deepseek-v4.1-flash-free',
  )[0];
  assert.ok(inputNode);
  assert.equal(inputNode.props.value, 'DeepSeek V4.1 Flash');

  (inputNode.props.onChange as (e: { target: { value: string } }) => void)({ target: { value: '自定义名称' } });
  const tree3 = renderRow();
  const inputNode3 = findNodes(
    tree3,
    (n) => n.type === 'input' && n.props['data-testid'] === 'provider-model-rename-input-deepseek-v4.1-flash-free',
  )[0];
  (inputNode3.props.onKeyDown as (e: { key: string; preventDefault: () => void }) => void)({
    key: 'Enter',
    preventDefault: () => {},
  });
  assert.deepEqual(renamedCalls, [['deepseek-v4.1-flash-free', '自定义名称']]);

  // Re-open and submit whitespace to restore auto-beautified name
  const tree4 = renderRow();
  const renameBtn4 = findNodes(
    tree4,
    (n) => n.type === 'button' && n.props['data-testid'] === 'provider-model-rename-btn-deepseek-v4.1-flash-free',
  )[0];
  (renameBtn4.props.onClick as () => void)();
  const tree5 = renderRow();
  const inputNode5 = findNodes(
    tree5,
    (n) => n.type === 'input' && n.props['data-testid'] === 'provider-model-rename-input-deepseek-v4.1-flash-free',
  )[0];
  (inputNode5.props.onChange as (e: { target: { value: string } }) => void)({ target: { value: '   ' } });
  const tree6 = renderRow();
  const inputNode6 = findNodes(
    tree6,
    (n) => n.type === 'input' && n.props['data-testid'] === 'provider-model-rename-input-deepseek-v4.1-flash-free',
  )[0];
  (inputNode6.props.onKeyDown as (e: { key: string; preventDefault: () => void }) => void)({
    key: 'Enter',
    preventDefault: () => {},
  });
  assert.deepEqual(renamedCalls[1], ['deepseek-v4.1-flash-free', '']);
});

test('ModelSelectorItems renders green free badge on free-tier model entries', () => {
  reactStub.__resetHooks();
  reactStub.__resetCursor();
  const freeRow = renderDeep(
    selectorItemsMod.ModelOptionRow({
      entry: {
        id: 'mimo-v2.6-flash-free',
        name: 'MiMo V2.6 Flash',
        engine: 'claude-code',
        effortLevels: ['low', 'high'],
        defaultEffort: 'high',
        isOrchestrator: false,
        supportsUltracode: false,
        available: true,
      },
      selected: false,
      isFavorite: false,
      activeEffort: 'high',
      onSelect: () => {},
      onToggleFavorite: () => {},
    }),
  );
  const freeBadge = findNodes(freeRow, (n) => n.type === 'span' && String(n.props.className ?? '').includes('mbot-badge--ok'));
  assert.equal(freeBadge.length, 1);
  assert.equal(collectText(freeBadge[0]), 'free');

  reactStub.__resetHooks();
  reactStub.__resetCursor();
  const paidRow = renderDeep(
    selectorItemsMod.ModelOptionRow({
      entry: {
        id: 'vendor/qwen3-coder-max',
        name: 'Qwen 3 Coder Max',
        engine: 'claude-code',
        effortLevels: ['high'],
        defaultEffort: 'high',
        isOrchestrator: false,
        supportsUltracode: false,
        available: true,
      },
      selected: false,
      isFavorite: false,
      activeEffort: 'high',
      onSelect: () => {},
      onToggleFavorite: () => {},
    }),
  );
  const paidFreeBadges = findNodes(paidRow, (n) => n.type === 'span' && String(n.props.className ?? '').includes('mbot-badge--ok'));
  assert.equal(paidFreeBadges.length, 0);
});

test('CustomProviderDetailPane, AgyApiProviderDetailPane, and ModelSelectorItems preserve wiring and file-size constraints', () => {
  const customPaneSrc = fs.readFileSync(
    path.join(WEB_UI_ROOT, 'src/features/settings/CustomProviderDetailPane.tsx'),
    'utf8',
  );
  const agyPaneSrc = fs.readFileSync(
    path.join(WEB_UI_ROOT, 'src/features/settings/AgyApiProviderDetailPane.tsx'),
    'utf8',
  );
  const selectorSrc = fs.readFileSync(
    path.join(WEB_UI_ROOT, 'src/features/model-selector/ModelSelectorItems.tsx'),
    'utf8',
  );

  const providersZh = fs.readFileSync(
    path.join(WEB_UI_ROOT, 'src/i18n/locales/zh-CN/providers.json'),
    'utf8',
  );
  for (const src of [customPaneSrc, agyPaneSrc]) {
    assert.match(src, /ProviderModelRowItem/);
    assert.match(src, /renameProviderModel/);
    assert.match(src, /serializeProviderModels/);
    assert.match(src, /common\.models\.displayNamePlaceholder/);
  }
  assert.match(providersZh, /显示名（留空自动美化）/);
  assert.match(selectorSrc, /isFreeTierModelId/);

  const guardedFiles = [
    'src/types/settings.ts',
    'src/features/settings/modelDisplayName.ts',
    'src/features/settings/claudeProviderModel.ts',
    'src/features/settings/agyApiProviderModel.ts',
    'src/features/settings/ProviderModelRowItem.tsx',
    'src/features/settings/agyApiProvider.css',
    'src/features/settings/CustomProviderDetailPane.tsx',
    'src/features/settings/AgyApiProviderDetailPane.tsx',
    'src/features/model-selector/ModelSelectorItems.tsx',
  ];
  for (const rel of guardedFiles) {
    const lineCount = fs.readFileSync(path.join(WEB_UI_ROOT, rel), 'utf8').split(/\r?\n/).length;
    assert.ok(lineCount <= 500, `${rel} exceeds 500 lines (${lineCount})`);
  }
});
