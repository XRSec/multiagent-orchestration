/**
 * Purpose: Component-render and normalizer unit tests for T35 Group Affairs verdict badges, receipts, and awaiting_verify flow.
 * Context: Executes real .ts/.tsx modules via Node >= 22.18 registerHooks + TypeScript transpilation without browser DOM.
 * Exports/Usage: Executed via `npm --prefix packages/web-ui test` or `node --test packages/web-ui/tests/t35-affairs-verdict-ui.test.ts`.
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

const ICON_NAMES = [
  'Check', 'ChevronDown', 'ChevronRight', 'CircleCheck', 'CircleX',
  'GitBranch', 'Info', 'ListTodo', 'TriangleAlert', 'X',
];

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
    if (url === 'stub:react') {
      return {
        format: 'module',
        source: [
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
      return {
        format: 'module',
        source: 'const Icon = () => null;\nexport default Icon;\n' +
          ICON_NAMES.map((n) => `export const ${n} = Icon;`).join('\n'),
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

interface VNodeLike {
  type: unknown;
  props: Record<string, unknown>;
}

const typesMod = await import('../src/types/index.ts');
const affairsMod = await import('../src/features/chat/GroupAffairsSection.tsx');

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

function collectText(node: unknown): string {
  if (node === null || node === undefined || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(collectText).join('');
  const v = node as Partial<VNodeLike>;
  return v.props && 'children' in v.props ? collectText(v.props.children) : '';
}

function findElements(node: unknown, pred: (v: VNodeLike) => boolean): VNodeLike[] {
  const out: VNodeLike[] = [];
  const visit = (cur: unknown): void => {
    if (!cur || typeof cur !== 'object') return;
    if (Array.isArray(cur)) {
      for (const item of cur) visit(item);
      return;
    }
    const v = cur as Partial<VNodeLike>;
    if ('type' in v && v.props) {
      if (pred(v as VNodeLike)) out.push(v as VNodeLike);
      if ('children' in v.props) visit(v.props.children);
    }
  };
  visit(node);
  return out;
}

test('GroupAffairsSection renders awaiting_verify, verdict badges, deliverables/evidence counts, and zero forms', () => {
  const affairs = {
    awaitingVerify: [
      {
        id: 'aff-pending',
        conversationId: 'c-t35',
        affairKey: 'A-351',
        status: 'awaiting_verify' as const,
        revision: 2,
        verdict: 'pending' as const,
        title: '等待核验实现交付',
        outcome: null,
        owner: 'lead',
        assignee: 'coder',
        workflowRunId: 'run-35',
        stage: 'verify',
        dependsOn: [],
        fromEntries: [],
        files: ['GroupAffairsSection.tsx'],
        deliverables: [
          { actorId: 'coder', summary: '完成渲染', files: ['GroupAffairsSection.tsx'], checks: ['tsc'], recordedAt: '2026-12-07T18:10:00Z' },
          { actorId: 'coder', summary: '补充样式', files: [], checks: ['build'], recordedAt: '2026-12-07T18:12:00Z' },
        ],
        evidence: [
          { verifierId: 'qa', verdict: 'passed' as const, summary: '初轮核验', checks: ['unit'], recordedAt: '2026-12-07T18:15:00Z' },
        ],
        updatedAt: '2026-12-07T18:15:00Z',
        createdAt: '2026-12-07T18:00:00Z',
      },
    ],
    inProgress: [
      {
        id: 'aff-failed',
        conversationId: 'c-t35',
        affairKey: 'A-352',
        status: 'in_progress' as const,
        revision: 1,
        verdict: 'failed' as const,
        title: '修复边界条件退化',
        outcome: '等待二次核验',
        owner: 'coder',
        assignee: null,
        workflowRunId: null,
        stage: 'fix',
        dependsOn: [],
        fromEntries: [],
        files: [],
        deliverables: [
          { actorId: 'coder', summary: '提交修复', files: [], checks: [], recordedAt: '2026-12-07T18:18:00Z' },
        ],
        evidence: [
          { verifierId: 'qa', verdict: 'failed' as const, summary: '缺少单测', checks: ['test'], failedCriteria: ['missing test'], recordedAt: '2026-12-07T18:20:00Z' },
          { verifierId: 'qa', verdict: 'failed' as const, summary: '复核未过', checks: ['test'], recordedAt: '2026-12-07T18:21:00Z' },
        ],
        updatedAt: '2026-12-07T18:21:00Z',
        createdAt: '2026-12-07T18:05:00Z',
      },
      {
        id: 'aff-passed',
        conversationId: 'c-t35',
        affairKey: 'A-353',
        status: 'in_progress' as const,
        revision: 3,
        verdict: 'passed' as const,
        title: '契约归一化已通过核验',
        outcome: '已通过全部断言',
        owner: 'arch',
        assignee: 'arch',
        workflowRunId: null,
        stage: 'verify',
        dependsOn: [],
        fromEntries: [],
        files: [],
        deliverables: [],
        evidence: [],
        updatedAt: '2026-12-07T18:22:00Z',
        createdAt: '2026-12-07T18:06:00Z',
      },
    ],
    todo: [
      {
        id: 'aff-todo',
        conversationId: 'c-t35',
        affairKey: 'A-354',
        status: 'todo' as const,
        revision: 1,
        verdict: 'pending' as const,
        title: '尚未开始的待办项',
        outcome: null,
        owner: null,
        assignee: null,
        workflowRunId: null,
        stage: null,
        dependsOn: [],
        fromEntries: [],
        files: [],
        deliverables: [],
        evidence: [],
        updatedAt: '2026-12-07T18:07:00Z',
        createdAt: '2026-12-07T18:07:00Z',
      },
    ],
    done: [],
  };

  const tree = renderDeep(affairsMod.GroupAffairsSection({ affairs, workflow: null }));
  const text = collectText(tree);

  assert.ok(text.includes('群内事宜 (4)'));
  assert.ok(text.includes('待验收 (1)'));
  assert.ok(text.includes('进行中 (2)'));
  assert.ok(text.includes('待办 (1)'));
  assert.ok(text.includes('回执 2'));
  assert.ok(text.includes('核验 1'));
  assert.ok(text.includes('回执 1'));
  assert.ok(text.includes('核验 2'));

  const verdictBadges = findElements(
    tree,
    (v) => typeof v.props.className === 'string' && v.props.className.includes('mbot-affair-verdict-badge'),
  );
  assert.equal(verdictBadges.length, 3);
  assert.deepEqual(
    verdictBadges.map((b) => ({ className: b.props.className, text: collectText(b) })),
    [
      { className: 'mbot-affair-verdict-badge mbot-affair-verdict-badge--pending', text: '待验收' },
      { className: 'mbot-affair-verdict-badge mbot-affair-verdict-badge--failed', text: '未通过' },
      { className: 'mbot-affair-verdict-badge mbot-affair-verdict-badge--passed', text: '已通过' },
    ],
  );

  const receiptCounts = findElements(
    tree,
    (v) => typeof v.props.className === 'string' && v.props.className.includes('mbot-affair-receipt-count'),
  );
  assert.deepEqual(receiptCounts.map(collectText), ['回执 2', '核验 1', '回执 1', '核验 2']);

  const forbiddenElements = findElements(
    tree,
    (v) =>
      v.type === 'form' ||
      v.type === 'input' ||
      v.type === 'textarea' ||
      v.type === 'select' ||
      Boolean(v.props.draggable),
  );
  assert.equal(forbiddenElements.length, 0);

  const src = fs.readFileSync(path.join(WEB_UI_ROOT, 'src/features/chat/GroupAffairsSection.tsx'), 'utf8');
  assert.ok(!/<form|<input|<textarea|<select|draggable\s*=/.test(src));
});

test('GroupAffairsSection renders empty hint when all buckets are empty', () => {
  const tree = renderDeep(affairsMod.GroupAffairsSection({ affairs: null, workflow: null }));
  const text = collectText(tree);
  assert.ok(text.includes('群内事宜 (0)'));
  assert.ok(text.includes('暂无群内事宜记录。'));
});

test('normalizeAffairRecord & normalizeGroupAffairsSnapshot handle revision, verdict, deliverables, evidence, and awaiting_verify', () => {
  const normalized = typesMod.normalizeAffairRecord(
    {
      id: 'aff-35',
      affairKey: 'A-35',
      status: 'awaiting_verify',
      revision: 4,
      verdict: 'passed',
      title: 'T35 核验通过',
      deliverables: [
        {
          actorId: 'coder',
          runId: null,
          summary: '完成交付',
          files: ['a.ts', 123],
          checks: ['npm test'],
          unresolvedRisks: ['minor', null],
          recordedAt: '2026-12-07T18:00:00Z',
        },
        { actorId: '', summary: '' },
        'bad-item',
      ],
      evidence: [
        {
          verifierId: 'qa',
          verdict: 'failed',
          summary: '首轮失败',
          checks: ['verify'],
          failedCriteria: ['coverage'],
          recordedAt: '2026-12-07T18:01:00Z',
        },
        { verifierId: 'qa', verdict: 'invalid', summary: '忽略无效结论' },
        { verifierId: '', verdict: 'passed', summary: '' },
      ],
    },
    'conv-fallback',
  );

  assert.ok(normalized);
  assert.equal(normalized.conversationId, 'conv-fallback');
  assert.equal(normalized.status, 'awaiting_verify');
  assert.equal(normalized.revision, 4);
  assert.equal(normalized.verdict, 'passed');
  assert.equal(normalized.deliverables.length, 1);
  assert.deepEqual(normalized.deliverables[0], {
    actorId: 'coder',
    runId: null,
    summary: '完成交付',
    files: ['a.ts'],
    checks: ['npm test'],
    unresolvedRisks: ['minor'],
    recordedAt: '2026-12-07T18:00:00Z',
  });
  assert.equal(normalized.evidence.length, 1);
  assert.deepEqual(normalized.evidence[0], {
    verifierId: 'qa',
    verdict: 'failed',
    summary: '首轮失败',
    checks: ['verify'],
    failedCriteria: ['coverage'],
    recordedAt: '2026-12-07T18:01:00Z',
  });

  const fallbackDefaults = typesMod.normalizeAffairRecord({
    id: 'aff-bad',
    status: 'unknown_status',
    revision: -2,
    verdict: 'unknown_verdict',
    title: '边界回退',
  });
  assert.ok(fallbackDefaults);
  assert.equal(fallbackDefaults.status, 'todo');
  assert.equal(fallbackDefaults.revision, 1);
  assert.equal(fallbackDefaults.verdict, 'pending');
  assert.deepEqual(fallbackDefaults.deliverables, []);
  assert.deepEqual(fallbackDefaults.evidence, []);

  assert.equal(typesMod.normalizeAffairRecord({}), null);
  assert.equal(typesMod.normalizeAffairRecord(null), null);

  const snapshot = typesMod.normalizeGroupAffairsSnapshot(
    {
      awaiting_verify: [{ id: 'a1', title: '待核验蛇形字段' }],
      in_progress: [{ id: 'a2', title: '进行中蛇形字段' }],
      todo: [],
      done: [],
    },
    'conv-s',
  );
  assert.equal(snapshot.awaitingVerify.length, 1);
  assert.equal(snapshot.awaitingVerify[0].conversationId, 'conv-s');
  assert.equal(snapshot.inProgress.length, 1);
});

test('normalizeBlackboardEntryPayload handles flat, nested, and malformed payloads cleanly', () => {
  const flat = typesMod.normalizeBlackboardEntryPayload({
    topic: 'T35 核验结论',
    userRequest: { raw: '请核验输出', messageId: 'm-1' },
    companionUnderstanding: {
      normalized: '核验 T35 交付',
      inferredIntent: 'verify',
      corrections: ['修正目标路径'],
      anchors: ['GroupAffairsSection.tsx'],
    },
    botReply: {
      summary: '核验通过',
      deliverables: ['receipt-1'],
      messageId: null,
    },
    workflow: {
      runId: 'run-1',
      stage: 'verify',
      status: 'completed',
    },
  });

  assert.deepEqual(flat, {
    topic: 'T35 核验结论',
    userRequest: { raw: '请核验输出', messageId: 'm-1' },
    companionUnderstanding: {
      normalized: '核验 T35 交付',
      inferredIntent: 'verify',
      corrections: ['修正目标路径'],
      anchors: ['GroupAffairsSection.tsx'],
    },
    botReply: {
      summary: '核验通过',
      deliverables: ['receipt-1'],
      messageId: null,
    },
    workflow: {
      runId: 'run-1',
      stage: 'verify',
      status: 'completed',
    },
  });

  const nestedWithFallback = typesMod.normalizeBlackboardEntryPayload({
    topic: '外层主题',
    payload: {
      companionUnderstanding: { normalized: '仅内层理解' },
      workflow: { runId: 'run-2', stage: 'build', status: 'invalid-status' },
    },
  });
  assert.deepEqual(nestedWithFallback, {
    topic: '外层主题',
    companionUnderstanding: { normalized: '仅内层理解' },
    workflow: { runId: 'run-2', stage: 'build', status: 'running' },
  });

  assert.equal(typesMod.normalizeBlackboardEntryPayload({}), null);
  assert.equal(typesMod.normalizeBlackboardEntryPayload({ companionUnderstanding: { corrections: [] } }), null);
  assert.equal(typesMod.normalizeBlackboardEntryPayload('invalid'), null);
});
