/**
 * Purpose: Unit, TSX render, and AST-budget tests for Track T32 Pillar A (Multi-Harness AGY Gemini API UI) & Pillar B (ProviderDetailHeaderShell unification).
 * Context: Uses Node >= 22.18 registerHooks + TypeScript compiler to execute real .ts/.tsx modules without DOM globals or daemon server.
 * Exports/Usage: Executed via `node --test packages/web-ui/tests/t32-multi-harness-providers-ui.test.ts`.
 * Prerequisites: node:test, node:assert/strict, node:fs, node:module, node:path, typescript.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const WEB_UI_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function buildStubReactSource(): string {
  return [
    'export const useState = (v) => [typeof v === "function" ? v() : v, () => {}];',
    'export const useEffect = () => {};',
    'export const useLayoutEffect = () => {};',
    'export const useId = () => "stub-id";',
    'export const useRef = (v) => ({ current: v ?? null });',
    'export const useCallback = (fn) => fn;',
    'export const useMemo = (fn) => fn();',
    'export const useContext = (ctx) => ctx?._defaultValue;',
    'export const createContext = (v) => ({ _defaultValue: v });',
    'export const useSyncExternalStore = (_sub, getSnap) => getSnap();',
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
    if (specifier === 'react' || specifier === 'react/jsx-runtime' || specifier === 'lucide-react') {
      return { url: `stub:${specifier}`, shortCircuit: true };
    }
    if (specifier.endsWith('.css')) return { url: 'stub:css', shortCircuit: true };
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === 'stub:css') return { format: 'module', source: 'export default {};', shortCircuit: true };
    if (url === 'stub:react') return { format: 'module', source: buildStubReactSource(), shortCircuit: true };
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
      return {
        format: 'module',
        source: 'const Icon = () => null;\nexport default Icon;\n' +
          ['AlertTriangle', 'ArrowDown', 'ArrowLeft', 'ArrowUp', 'Bot', 'CheckCircle2', 'CheckSquare', 'ChevronDown', 'ChevronRight', 'Copy', 'Download', 'DownloadCloud',
           'Eye', 'EyeOff', 'FileCode2', 'FolderCode', 'History', 'Info', 'LayoutGrid', 'LogOut', 'MoreHorizontal', 'Plus', 'RefreshCw', 'RotateCcw',
           'Search', 'Shield', 'ShieldAlert', 'ShieldCheck', 'ShieldOff', 'SlidersHorizontal', 'Sparkles', 'Square', 'Terminal', 'Trash2', 'Upload', 'Globe', 'KeyRound',
           'Layers', 'X', 'Zap', 'CircleCheck', 'CircleX', 'TriangleAlert', 'AlertCircle', 'ChevronUp', 'Check', 'Pause',
           'Play', 'Pencil', 'Star', 'ExternalLink'].map((n) => `export const ${n} = Icon;`).join('\n'),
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

const modelMod = await import('../src/features/settings/agyApiProviderModel.ts');
const splitMod = await import('../src/features/settings/providerSplitModel.ts');
const agyEditorMod = await import('../src/features/settings/AgyApiProviderEditor.tsx');
const claudeEditorMod = await import('../src/features/settings/ClaudeProviderEditor.tsx');
const agyApiPaneMod = await import('../src/features/settings/AgyApiProviderDetailPane.tsx');
const agyPaneMod = await import('../src/features/settings/AntigravityDetailPane.tsx');
const customPaneMod = await import('../src/features/settings/CustomProviderDetailPane.tsx');
const railMod = await import('../src/features/settings/ProviderRailSidebar.tsx');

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
    const props = (node as { props?: { children?: unknown } }).props;
    return collectText(props?.children);
  }
  return '';
}

test('agyApiProviderModel validates, builds create/update payloads, and manages models', () => {
  const empty = modelMod.createEmptyAgyApiDraft();
  assert.equal(modelMod.validateAgyApiDraft(empty), '请填写供应商名称。');
  assert.equal(modelMod.validateAgyApiDraft({ ...empty, name: 'Gemini Proxy', apiKey: 'AIzaTest', baseUrl: 'ftp://bad.local' }), 'Base URL 仅支持 http:// 或 https:// 协议。');
  assert.equal(modelMod.validateAgyApiDraft({ ...empty, name: 'Gemini Proxy' }), '请填写 GEMINI_API_KEY。');
  assert.equal(modelMod.validateAgyApiDraft({ ...empty, name: 'Gemini Proxy', apiKey: 'AIzaTest' }), null);

  const createPayload = modelMod.buildAgyApiUpsertInput({
    ...empty,
    name: '  Gemini Relay  ',
    baseUrl: 'proxy.example.com/gemini/',
    apiKey: '"AIza-Secret-1"',
    models: [{ id: 'gemini-2.5-pro', enabled: true }, { id: 'gemini-2.5-pro', enabled: false }],
  });
  assert.equal(createPayload.name, 'Gemini Relay');
  assert.equal(createPayload.baseUrl, 'https://proxy.example.com/gemini');
  assert.equal(createPayload.apiKey, 'AIza-Secret-1');
  assert.equal(createPayload.models?.length, 1);

  const existingProfile = {
    id: 'agy-api-1',
    name: 'Existing Gemini',
    baseUrl: 'https://generativelanguage.googleapis.com',
    maskedApiKey: 'AIza***89',
    hasApiKey: true,
    models: [{ id: 'gemini-2.5-pro', displayName: 'Gemini 2.5 Pro', enabled: false, source: 'remote' }],
    enabled: true,
    createdAt: '2026-12-07T00:00:00.000Z',
    updatedAt: '2026-12-07T00:00:00.000Z',
  };
  const editDraft = modelMod.draftFromAgyApiProfile(existingProfile);
  assert.equal(modelMod.validateAgyApiDraft(editDraft), null);
  const editPayload = modelMod.buildAgyApiUpsertInput(editDraft);
  assert.equal('apiKey' in editPayload, false);
  assert.equal(editPayload.id, 'agy-api-1');

  const merged = modelMod.mergeFetchedAgyModels(existingProfile.models, [
    { id: 'gemini-2.5-pro', displayName: 'Gemini 2.5 Pro', enabled: true, source: 'remote' },
    { id: 'gemini-2.5-flash', displayName: 'Gemini 2.5 Flash', enabled: true, source: 'remote' },
  ]);
  assert.deepEqual(merged.map((m) => ({ id: m.id, enabled: m.enabled })), [
    { id: 'gemini-2.5-pro', enabled: false },
    { id: 'gemini-2.5-flash', enabled: true },
  ]);

  const withManual = modelMod.addManualAgyModel(merged, 'gemini-2.0-flash');
  assert.equal(withManual.length, 3);
  const toggled = modelMod.toggleAgyModelEnabled(withManual, 'gemini-2.0-flash', false);
  assert.equal(toggled.find((m) => m.id === 'gemini-2.0-flash')?.enabled, false);
  const removed = modelMod.removeAgyModel(toggled, 'gemini-2.0-flash');
  assert.equal(removed.length, 2);
});

test('providerSplitModel partitions AGY Gemini API providers and distinguishes selection matching', () => {
  const agyProviders = [
    { id: 'agy-1', name: 'Active Gemini', hasApiKey: true, models: [], enabled: true, createdAt: '', updatedAt: '' },
    { id: 'agy-2', name: 'Disabled Gemini', hasApiKey: true, models: [], enabled: false, createdAt: '', updatedAt: '' },
  ];
  const part = splitMod.partitionAgyApiProviders(agyProviders);
  assert.deepEqual(part.active.map((p) => p.id), ['agy-1']);
  assert.deepEqual(part.inactive.map((p) => p.id), ['agy-2']);

  assert.equal(splitMod.isProviderSelectionMatch({ kind: 'agy-api', providerId: 'agy-1' }, { kind: 'agy-api', providerId: 'agy-1' }), true);
  assert.equal(splitMod.isProviderSelectionMatch({ kind: 'agy-api', providerId: 'agy-1' }, { kind: 'agy-api', providerId: 'agy-2' }), false);
  assert.equal(splitMod.isProviderSelectionMatch({ kind: 'agy-api', providerId: 'agy-1' }, { providerId: 'agy-1' }), false);
  assert.equal(splitMod.isProviderSelectionMatch({ kind: 'agy-api', providerId: 'agy-1' }, splitMod.SMART_ROUTES_SELECTION), false);

  const reconciledKeep = splitMod.reconcileProviderSelection({ kind: 'agy-api', providerId: 'agy-1' }, [], null, true, agyProviders);
  assert.deepEqual(reconciledKeep, { kind: 'agy-api', providerId: 'agy-1' });
  const reconciledDeleted = splitMod.reconcileProviderSelection({ kind: 'agy-api', providerId: 'missing' }, [], null, true, agyProviders);
  assert.equal(reconciledDeleted, 'agy');
});

test('ClaudeProviderEditor exposes Harness selector and switches cleanly to AGY Gemini API form', () => {
  assert.deepEqual(agyEditorMod.CREATE_HARNESS_OPTIONS.map((o) => o.value), ['claude-code', 'agy']);

  const claudeTree = renderDeep(claudeEditorMod.ClaudeProviderEditor({
    mode: 'create',
    editingProfile: null,
    isActiveProfile: false,
  }));
  const claudeText = collectText(claudeTree);
  assert.match(claudeText, /Claude Code · Anthropic 协议/);
  assert.match(claudeText, /Antigravity · Gemini 协议/);
  assert.match(claudeText, /API Key \/ Auth Token/);

  const agyTree = renderDeep(claudeEditorMod.ClaudeProviderEditor({
    mode: 'create',
    initialHarness: 'agy',
    editingProfile: null,
    isActiveProfile: false,
  }));
  const agyText = collectText(agyTree);
  assert.match(agyText, /GEMINI_API_KEY/);
  assert.match(agyText, /GOOGLE_GEMINI_BASE_URL/);
  assert.match(agyText, /无本地协议转换/);
  assert.match(agyText, /拉取模型/);
});

test('All 3 provider detail panes adopt ProviderDetailHeaderShell and rail aligns smart header + AGY grouping', () => {
  const agyApiProfile = {
    id: 'agy-api-1',
    name: 'Gemini Relay',
    baseUrl: 'https://proxy.gemini.example/v1beta',
    maskedApiKey: 'AIza***42',
    hasApiKey: true,
    models: [{ id: 'gemini-2.5-pro', enabled: true, source: 'remote' }],
    enabled: true,
    createdAt: '',
    updatedAt: '',
  };
  const agyApiTree = renderDeep(agyApiPaneMod.AgyApiProviderDetailPane({
    profile: agyApiProfile,
    onAfterDelete: () => {},
  }));
  const agyApiHeader = findNodes(agyApiTree, (n) => n.props['data-testid'] === 'agy-api-provider-detail-header');
  assert.equal(agyApiHeader.length, 1);
  assert.match(collectText(agyApiTree), /Gemini API/);
  assert.match(collectText(agyApiTree), /https:\/\/proxy\.gemini\.example\/v1beta/);

  const agyStatus = {
    engine: 'agy' as const,
    binaryPath: '/usr/local/bin/agy',
    customPath: null,
    isCustomPath: false,
    installed: true,
    version: '1.2.3',
    loggedIn: true,
    authSource: 'imported-token' as const,
    email: 'dev@example.com',
    subscriptionTier: 'Pro',
    quotaGroups: [],
    quotaStale: false,
    checkedAt: '',
  };
  const agyPoolTree = renderDeep(agyPaneMod.AntigravityDetailPane({
    agyStatus,
    loading: false,
    onRefreshQuota: () => {},
    onSaveCustomPath: () => {},
  }));
  const agyPoolHeader = findNodes(agyPoolTree, (n) => n.props['data-testid'] === 'antigravity-detail-header');
  assert.equal(agyPoolHeader.length, 1);
  assert.match(collectText(agyPoolHeader[0]), /OAuth 多账号池/);

  const customProfile = {
    id: 'claude-1',
    name: 'My Anthropic Relay',
    providerKind: 'custom' as const,
    baseUrl: 'https://relay.claude.example',
    authToken: 'sk-ant-1234',
    models: [{ id: 'claude-sonnet-4-5', enabled: true }],
    updatedAt: '',
  };
  const customTree = renderDeep(customPaneMod.CustomProviderDetailPane({
    profile: customProfile,
    isActive: true,
    claudeStatus: { ...agyStatus, engine: 'claude-code' },
    enginesSaving: false,
    onSaveCustomPath: async () => {},
    onAfterDelete: () => {},
  }));
  const customHeader = findNodes(customTree, (n) => n.props['data-testid'] === 'custom-provider-detail-header');
  assert.equal(customHeader.length, 1);
  assert.match(collectText(customHeader[0]), /Anthropic API/);

  const railTree = renderDeep(railMod.ProviderRailSidebar({
    providers: [customProfile],
    activeProviderId: customProfile.id,
    agyApiProviders: [
      agyApiProfile,
      { ...agyApiProfile, id: 'agy-api-off', name: 'Disabled Gemini', enabled: false },
    ],
    agyStatus,
    agyModelCounts: { enabled: 1, total: 2 },
    localProviders: [],
    selection: { kind: 'agy-api', providerId: 'agy-api-1' },
    smartRoutesCount: 2,
    quickImporting: false,
    onSelect: () => {},
    onQuickImportLocal: () => {},
  }));
  const smartHeaderWrap = findNodes(railTree, (n) => typeof n.props.className === 'string' && n.props.className.includes('mbot-pr-smart-rail-header'));
  assert.equal(smartHeaderWrap.length, 1);
  assert.match(collectText(railTree), /Gemini API/);
  assert.match(collectText(railTree), /已停用 \/ 未激活 \(1\)/);
});

function countLines(filePath: string): number {
  const raw = fs.readFileSync(filePath, 'utf8');
  return raw.split('\n').length - (raw.endsWith('\n') ? 1 : 0);
}

function isFunctionLikeNode(node: ts.Node): node is ts.FunctionLikeDeclaration {
  return ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node) || ts.isArrowFunction(node) || ts.isMethodDeclaration(node);
}

function computeCC(node: ts.Node): number {
  let cc = 1;
  const walk = (n: ts.Node): void => {
    if (n !== node && isFunctionLikeNode(n)) return;
    if (ts.isIfStatement(n) || ts.isForStatement(n) || ts.isForOfStatement(n) || ts.isForInStatement(n) ||
        ts.isWhileStatement(n) || ts.isDoStatement(n) || ts.isCaseClause(n) || ts.isConditionalExpression(n) || ts.isCatchClause(n)) {
      cc += 1;
    } else if (ts.isBinaryExpression(n) && (n.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken || n.operatorToken.kind === ts.SyntaxKind.BarBarToken || n.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken)) {
      cc += 1;
    }
    ts.forEachChild(n, walk);
  };
  ts.forEachChild(node, walk);
  return cc;
}

test('All Pillar A/B owned non-test files obey <= 500L, functions <= 50L, and CC <= 10', () => {
  const newFiles = new Set([
    'src/features/settings/agyApiProviderModel.ts',
    'src/features/settings/AgyApiProviderEditor.tsx',
    'src/features/settings/AgyApiProviderDetailPane.tsx',
  ]);
  const tsFiles = [
    'src/features/settings/agyApiProviderModel.ts',
    'src/features/settings/AgyApiProviderEditor.tsx',
    'src/features/settings/AgyApiProviderDetailPane.tsx',
    'src/features/settings/ClaudeProviderEditor.tsx',
    'src/features/settings/ProviderRailSidebar.tsx',
    'src/features/settings/providerSplitModel.ts',
    'src/features/settings/EnginesSettingsSection.tsx',
    'src/features/settings/AntigravityDetailPane.tsx',
    'src/features/settings/CustomProviderDetailPane.tsx',
  ];
  const violations: string[] = [];
  for (const rel of [...tsFiles, 'src/features/settings/agyApiProvider.css']) {
    const abs = path.join(WEB_UI_ROOT, rel);
    const lines = countLines(abs);
    if (lines > 500) violations.push(`${rel}: ${lines} lines (> 500)`);
  }
  for (const rel of tsFiles) {
    const abs = path.join(WEB_UI_ROOT, rel);
    const content = fs.readFileSync(abs, 'utf8');
    if (newFiles.has(rel)) assert.match(content, /^\/\*\*\n \* Purpose:/);
    const sf = ts.createSourceFile(abs, content, ts.ScriptTarget.Latest, true, rel.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
    const visit = (node: ts.Node): void => {
      if (isFunctionLikeNode(node)) {
        const start = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
        const end = sf.getLineAndCharacterOfPosition(node.getEnd()).line + 1;
        if (end - start + 1 > 50) violations.push(`${rel}:${start} length ${end - start + 1} (> 50)`);
        const cc = computeCC(node);
        if (cc > 10) violations.push(`${rel}:${start} CC ${cc} (> 10)`);
      }
      ts.forEachChild(node, visit);
    };
    ts.forEachChild(sf, visit);
  }
  assert.deepEqual(violations, []);
});
