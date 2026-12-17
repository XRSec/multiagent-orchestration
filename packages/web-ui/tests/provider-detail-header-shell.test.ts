/**
 * Purpose: Unit & contract tests for ProviderDetailHeaderShell, canonical overflow menu ordering, URL sanitization, CSS alignment, and AST limits.
 * Context: Uses Node >= 22.18 registerHooks + TypeScript transpiler to execute real .tsx exports without DOM globals.
 * Exports/Usage: Executed via `node --test packages/web-ui/tests/provider-detail-header-shell.test.ts`.
 * Prerequisites: node:test, node:assert/strict, node:fs, node:module, node:path, typescript.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const WEB_UI_ROOT = path.resolve(TEST_DIR, '..');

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
      const icons = ['MoreHorizontal', 'CircleCheck', 'CircleX', 'Info', 'TriangleAlert', 'X'];
      return { format: 'module', source: icons.map((n) => `export const ${n} = () => null;`).join('\n'), shortCircuit: true };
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

const shellMod = await import('../src/features/settings/ProviderDetailHeaderShell.tsx');

interface VNodeLike {
  type: unknown;
  props: Record<string, unknown>;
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

test('buildCanonicalProviderMenuItems enforces canonical Cindy ordering and omits unsupported actions', () => {
  const called: string[] = [];
  const full = shellMod.buildCanonicalProviderMenuItems({
    onRename: () => called.push('rename'),
    onEditSettings: () => called.push('edit'),
    onToggleEnabled: () => called.push('toggle'),
    isEnabled: true,
    customMenuItems: [{ id: 'custom-probe', label: '测试连接', onSelect: () => called.push('custom') }],
    onDelete: () => called.push('delete'),
  });

  assert.deepEqual(
    full.map((item: { id: string; label: string; variant?: string; dividerBefore?: boolean }) => ({
      id: item.id,
      label: item.label,
      variant: item.variant ?? 'default',
      dividerBefore: Boolean(item.dividerBefore),
    })),
    [
      { id: 'rename', label: '重命名', variant: 'default', dividerBefore: false },
      { id: 'edit-settings', label: '编辑连接设置', variant: 'default', dividerBefore: false },
      { id: 'toggle-enabled', label: '停用', variant: 'default', dividerBefore: false },
      { id: 'custom-probe', label: '测试连接', variant: 'default', dividerBefore: false },
      { id: 'delete', label: '删除连接', variant: 'danger', dividerBefore: true },
    ],
  );
  full.forEach((item: { onSelect: () => void }) => item.onSelect());
  assert.deepEqual(called, ['rename', 'edit', 'toggle', 'custom', 'delete']);

  const disabledToggle = shellMod.buildCanonicalProviderMenuItems({
    onEditSettings: () => {},
    onToggleEnabled: () => {},
    isEnabled: false,
    toggleDisabled: true,
  });
  assert.deepEqual(disabledToggle.map((i: { label: string }) => i.label), ['编辑连接设置', '启用']);
  assert.equal(disabledToggle[1]?.disabled, true);
});

test('buildCanonicalProviderMenuItems omits divider when delete is the sole action', () => {
  const deleteOnly = shellMod.buildCanonicalProviderMenuItems({
    onDelete: () => {},
  });
  assert.equal(deleteOnly.length, 1);
  assert.equal(deleteOnly[0]?.id, 'delete');
  assert.equal(deleteOnly[0]?.variant, 'danger');
  assert.equal(deleteOnly[0]?.dividerBefore, false);

  assert.deepEqual(shellMod.buildCanonicalProviderMenuItems({}), []);
});

test('sanitizeProviderSubtitleUrl strips userinfo, query strings, and fragments and handles invalid inputs', () => {
  assert.equal(
    shellMod.sanitizeProviderSubtitleUrl('https://user:secret@host/path?key=abc#frag'),
    'https://host/path',
  );
  assert.equal(
    shellMod.sanitizeProviderSubtitleUrl('https://proxy.example.com/v1beta/?api_key=secret'),
    'https://proxy.example.com/v1beta',
  );
  assert.equal(
    shellMod.sanitizeProviderSubtitleUrl('  http://127.0.0.1:8080/  '),
    'http://127.0.0.1:8080',
  );
  assert.equal(shellMod.sanitizeProviderSubtitleUrl(''), null);
  assert.equal(shellMod.sanitizeProviderSubtitleUrl('   '), null);
  assert.equal(shellMod.sanitizeProviderSubtitleUrl(null), null);
  assert.equal(shellMod.sanitizeProviderSubtitleUrl(undefined), null);
  assert.equal(shellMod.sanitizeProviderSubtitleUrl('not-a-valid-url'), null);
  assert.equal(shellMod.sanitizeProviderSubtitleUrl('javascript:alert(1)'), null);
  assert.equal(shellMod.sanitizeProviderSubtitleUrl('ftp://files.example.com/a'), null);
});

test('ProviderDetailHeaderShell renders fixed slots, badges, single primary action, overflow button, and noticeSlot', () => {
  let primaryClicked = 0;
  const tree = renderDeep(
    shellMod.ProviderDetailHeaderShell({
      avatar: 'G',
      name: 'Gemini Proxy',
      accessBadge: 'Gemini API',
      extraBadges: [
        { label: '官方直连', tone: 'success' },
        { label: '实验性', tone: 'warning' },
      ],
      subtitle: 'https://proxy.example.com/v1beta',
      statusBadge: { label: '已连接', tone: 'connected' },
      primaryAction: {
        label: '刷新模型',
        variant: 'primary',
        onClick: () => { primaryClicked += 1; },
      },
      overflowItems: shellMod.buildCanonicalProviderMenuItems({
        onRename: () => {},
        onDelete: () => {},
      }),
      noticeSlot: '请检查 API 配额状态',
      testId: 'gemini-header',
    }),
  );

  const headerNodes = findNodes(tree, (v) => v.type === 'header');
  assert.equal(headerNodes.length, 1);
  assert.equal(headerNodes[0]?.props['data-testid'], 'gemini-header');
  assert.equal(headerNodes[0]?.props.className, 'mbot-pdh-wrap');

  const titleNodes = findNodes(tree, (v) => v.type === 'h3' && v.props.className === 'mbot-pdh__title');
  assert.equal(collectText(titleNodes[0]), 'Gemini Proxy');

  const badgeNodes = findNodes(tree, (v) => typeof v.props.className === 'string' && v.props.className.includes('mbot-badge'));
  assert.deepEqual(badgeNodes.map((b) => collectText(b)), ['Gemini API', '官方直连', '实验性', '已连接']);

  const subtitleNodes = findNodes(tree, (v) => v.type === 'p' && v.props.className === 'mbot-pdh__subtitle');
  assert.equal(collectText(subtitleNodes[0]), 'https://proxy.example.com/v1beta');

  const buttons = findNodes(tree, (v) => v.type === 'button');
  assert.equal(buttons.length, 2);
  assert.equal(collectText(buttons[0]), '刷新模型');
  (buttons[0]?.props.onClick as () => void)();
  assert.equal(primaryClicked, 1);
  assert.equal(buttons[1]?.props['aria-haspopup'], 'menu');
  assert.equal(buttons[1]?.props['aria-expanded'], false);

  const noticeNodes = findNodes(tree, (v) => v.props.className === 'mbot-pdh__notice');
  assert.equal(collectText(noticeNodes[0]), '请检查 API 配额状态');

  const minimalTree = renderDeep(
    shellMod.ProviderDetailHeaderShell({
      avatar: 'A',
      name: 'Antigravity',
      accessBadge: 'OAuth 多账号池',
    }),
  );
  assert.equal(findNodes(minimalTree, (v) => v.props.className === 'mbot-pdh__actions').length, 0);
  assert.equal(findNodes(minimalTree, (v) => v.props.className === 'mbot-pdh__subtitle').length, 0);
  assert.equal(findNodes(minimalTree, (v) => v.props.className === 'mbot-pdh__notice').length, 0);
});

function computeCyclomaticComplexity(fnNode: ts.Node): number {
  let cc = 1;
  const visit = (child: ts.Node): void => {
    if (child !== fnNode && (ts.isFunctionDeclaration(child) || ts.isArrowFunction(child) || ts.isFunctionExpression(child))) {
      return;
    }
    if (
      ts.isIfStatement(child) ||
      ts.isForStatement(child) ||
      ts.isForOfStatement(child) ||
      ts.isWhileStatement(child) ||
      ts.isCatchClause(child) ||
      ts.isConditionalExpression(child)
    ) {
      cc += 1;
    } else if (
      ts.isBinaryExpression(child) &&
      (child.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken ||
        child.operatorToken.kind === ts.SyntaxKind.BarBarToken ||
        child.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken)
    ) {
      cc += 1;
    }
    ts.forEachChild(child, visit);
  };
  ts.forEachChild(fnNode, visit);
  return cc;
}

test('CSS layout invariants and AST file/function size/complexity limits hold for Pillar B files', () => {
  const tsxPath = path.join(WEB_UI_ROOT, 'src/features/settings/ProviderDetailHeaderShell.tsx');
  const cssPath = path.join(WEB_UI_ROOT, 'src/features/settings/providerDetailHeader.css');
  const tsxSrc = fs.readFileSync(tsxPath, 'utf8');
  const cssSrc = fs.readFileSync(cssPath, 'utf8');

  const tsxLines = tsxSrc.split('\n').length - (tsxSrc.endsWith('\n') ? 1 : 0);
  const cssLines = cssSrc.split('\n').length - (cssSrc.endsWith('\n') ? 1 : 0);
  assert.ok(tsxLines <= 250, `ProviderDetailHeaderShell.tsx has ${tsxLines} lines (> 250)`);
  assert.ok(cssLines <= 250, `providerDetailHeader.css has ${cssLines} lines (> 250)`);

  assert.match(cssSrc, /\.mbot-pdh-wrap\s*\{[^}]*min-height:\s*72px;/s);
  assert.match(cssSrc, /\.mbot-pdh-wrap\s*\{[^}]*border-bottom:\s*1px solid var\(--border-subtle\);/s);
  assert.match(cssSrc, /\.mbot-pr-smart-rail-header\s*\{[^}]*min-height:\s*72px;/s);
  assert.match(cssSrc, /\.mbot-pdh__identity\s*\{[^}]*flex:\s*1 1 220px;/s);
  assert.match(cssSrc, /\.mbot-pdh-more-btn\s*\{[^}]*width:\s*32px;\s*height:\s*32px;/s);
  assert.match(cssSrc, /\.mbot-pdh__avatar\s*\{[^}]*width:\s*36px;\s*height:\s*36px;/s);

  const sf = ts.createSourceFile(tsxPath, tsxSrc, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const violations: string[] = [];
  const audit = (node: ts.Node): void => {
    if (ts.isFunctionDeclaration(node) || ts.isArrowFunction(node) || ts.isFunctionExpression(node)) {
      const start = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
      const end = sf.getLineAndCharacterOfPosition(node.getEnd()).line + 1;
      const len = end - start + 1;
      const cc = computeCyclomaticComplexity(node);
      if (len > 50) violations.push(`line ${start}: length ${len} (> 50)`);
      if (cc > 10) violations.push(`line ${start}: CC ${cc} (> 10)`);
    }
    ts.forEachChild(node, audit);
  };
  ts.forEachChild(sf, audit);
  assert.deepEqual(violations, []);
});
