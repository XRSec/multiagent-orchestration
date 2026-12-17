/**
 * Purpose: Component-render, store-wiring, and static-guard unit tests for Track T34 Pillar 4 Workflow & Affairs UI.
 * Context: Executes real .ts/.tsx components via Node >= 22.18 registerHooks + TypeScript transpilation without browser DOM.
 * Exports/Usage: Executed via `npm --prefix packages/web-ui test` or `node --test packages/web-ui/tests/t34-workflow-and-affairs-ui.test.ts`.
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

const ICON_NAMES = [
  'Archive', 'Ban', 'Check', 'ChevronDown', 'ChevronRight', 'CircleCheck', 'CircleX',
  'GitBranch', 'Info', 'Layers', 'ListTodo', 'Pause', 'Pencil', 'Play', 'Plus',
  'SkipForward', 'Sparkles', 'Square', 'TriangleAlert', 'X',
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

class MockEventSource {
  static instances: MockEventSource[] = [];
  readonly url: string;
  readyState = 1;
  onopen: ((event: unknown) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  private listeners = new Map<string, Array<(event: MessageEvent<string>) => void>>();

  constructor(url: string) {
    this.url = url;
    MockEventSource.instances.push(this);
  }

  addEventListener(type: string, listener: (event: MessageEvent<string>) => void): void {
    const list = this.listeners.get(type) ?? [];
    list.push(listener);
    this.listeners.set(type, list);
  }

  emit(type: string, payload: unknown): void {
    const data = JSON.stringify(payload);
    for (const listener of this.listeners.get(type) ?? []) {
      listener({ data } as MessageEvent<string>);
    }
  }

  close(): void {
    this.readyState = 2;
  }
}

function createMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() { return map.size; },
    clear: () => map.clear(),
    getItem: (k: string) => map.get(k) ?? null,
    key: (i: number) => Array.from(map.keys())[i] ?? null,
    removeItem: (k: string) => { map.delete(k); },
    setItem: (k: string, v: string) => { map.set(k, String(v)); },
  };
}

let mockedSnapshotFn: (url: string, init?: RequestInit) => Promise<{ status: number; body: unknown }> = async () => ({
  status: 404,
  body: { ok: false, error: { code: 'NOT_FOUND', message: 'Not mocked' } },
});

Object.defineProperty(globalThis, 'localStorage', { value: createMemoryStorage(), configurable: true });
Object.defineProperty(globalThis, 'EventSource', { value: MockEventSource, configurable: true });
Object.defineProperty(globalThis, 'fetch', {
  value: async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const res = await mockedSnapshotFn(url, init);
    return new Response(JSON.stringify(res.body), {
      status: res.status,
      headers: { 'Content-Type': 'application/json' },
    });
  },
  configurable: true,
});

const typesMod = await import('../src/types/index.ts');
const workflowStateMod = await import('../src/store/workflowState.ts');
const daemonStoreMod = await import('../src/store/daemonStore.ts');
const stripMod = await import('../src/features/chat/WorkflowProgressStrip.tsx');
const affairsMod = await import('../src/features/chat/GroupAffairsSection.tsx');
const drawerMod = await import('../src/features/chat/GroupBlackboardDrawer.tsx');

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

function makeWorkflowSnapshot(
  conversationId: string,
  status: 'running' | 'paused' | 'completed' | 'aborted' | null,
) {
  const stages = [
    { id: 'design', label: '架构设计', ownerPartnerId: 'arch', description: '接口冻结' },
    { id: 'build', label: '并行开发', ownerPartnerId: 'coder', description: '代码实现' },
    { id: 'qa', label: '回归验证', ownerPartnerId: 'qa', optional: true },
  ];
  return {
    definition: {
      id: 'wf-t34',
      conversationId,
      name: '标准研发流水线',
      description: '架构设计 -> 并行开发 -> 回归验证',
      enabled: true,
      stages,
      updatedAt: '2026-12-07T18:00:00Z',
    },
    activeRun: status === null ? null : {
      runId: 'run-t34',
      conversationId,
      workflowId: 'wf-t34',
      workflowName: '标准研发流水线',
      status,
      currentStageId: status === 'completed' || status === 'aborted' ? null : 'build',
      affairId: 'A-101',
      stages,
      stageStates: {
        design: { status: 'completed' as const, completedAt: '2026-12-07T18:02:00Z' },
        build: { status: status === 'completed' ? ('completed' as const) : ('running' as const), note: '进行中' },
        qa: { status: 'pending' as const },
      },
      activatedBy: 'default',
      startedAt: '2026-12-07T18:00:00Z',
      updatedAt: '2026-12-07T18:05:00Z',
    },
    recentRuns: [],
  };
}

function makeAffairsSnapshot(conversationId: string) {
  return {
    inProgress: [
      {
        id: 'aff-1',
        conversationId,
        affairKey: 'A-101',
        status: 'in_progress' as const,
        title: '完成 T34 Pillar 4 前端单测',
        outcome: null,
        owner: 'default',
        assignee: 'coder',
        workflowRunId: 'run-t34',
        stage: 'build',
        dependsOn: [],
        fromEntries: ['E-1'],
        files: ['WorkflowProgressStrip.tsx', 'GroupAffairsSection.tsx'],
        updatedAt: '2026-12-07T18:05:00Z',
        createdAt: '2026-12-07T18:00:00Z',
      },
    ],
    todo: [
      {
        id: 'aff-2',
        conversationId,
        affairKey: 'A-102',
        status: 'todo' as const,
        title: '执行全量 verify 门禁',
        outcome: null,
        owner: 'qa',
        assignee: null,
        workflowRunId: 'run-t34',
        stage: 'qa',
        dependsOn: ['A-101'],
        fromEntries: [],
        files: [],
        updatedAt: '2026-12-07T18:01:00Z',
        createdAt: '2026-12-07T18:01:00Z',
      },
    ],
    done: [
      {
        id: 'aff-0',
        conversationId,
        affairKey: 'A-100',
        status: 'done' as const,
        title: '冻结协议契约',
        outcome: '已冻结四支柱类型',
        owner: 'arch',
        assignee: 'arch',
        workflowRunId: 'run-t34',
        stage: 'design',
        dependsOn: [],
        fromEntries: [],
        files: ['workflow.ts'],
        updatedAt: '2026-12-07T18:02:00Z',
        createdAt: '2026-12-07T18:00:00Z',
      },
    ],
  };
}

test('workflowState helpers handle initial slice, snapshot load, and workflow_updated state updates cleanly', () => {
  const initial = workflowStateMod.createInitialWorkflowSlice();
  assert.deepEqual(initial, { workflowByConv: {}, workflowBusyByConv: {} });

  // Empty conversationId is a safe no-op
  const unchanged = workflowStateMod.applyWorkflowUpdatedToState(
    initial,
    '',
    makeWorkflowSnapshot('c-1', 'running'),
  );
  assert.equal(unchanged, initial);

  const afterLoad = workflowStateMod.applyWorkflowUpdatedToState(
    initial,
    'conv-w1',
    makeWorkflowSnapshot('conv-w1', 'running'),
  );
  assert.equal(afterLoad.workflowByConv['conv-w1']?.activeRun?.status, 'running');
  assert.equal(workflowStateMod.getActiveWorkflowRun(afterLoad.workflowByConv['conv-w1'])?.runId, 'run-t34');

  const afterPause = workflowStateMod.applyWorkflowUpdatedToState(
    afterLoad,
    'conv-w1',
    makeWorkflowSnapshot('conv-w1', 'paused'),
  );
  assert.equal(afterPause.workflowByConv['conv-w1']?.activeRun?.status, 'paused');

  const afterComplete = workflowStateMod.applyWorkflowUpdatedToState(
    afterPause,
    'conv-w1',
    makeWorkflowSnapshot('conv-w1', 'completed'),
  );
  assert.equal(workflowStateMod.getActiveWorkflowRun(afterComplete.workflowByConv['conv-w1']), null);
  assert.equal(workflowStateMod.buildWorkflowStripViewModel(afterComplete.workflowByConv['conv-w1']), null);
});

test('WorkflowProgressStrip returns null when idle/completed/aborted and renders stages + controls when running/paused', async () => {
  const { daemonStore } = daemonStoreMod;
  const { WorkflowProgressStrip } = stripMod;
  const convId = 'conv-strip-1';

  // Idle (no snapshot in store) -> null
  assert.equal(renderDeep(WorkflowProgressStrip({ conversationId: convId })), null);

  daemonStore.connectSse(0);
  try {
    const es = MockEventSource.instances.at(-1);
    assert.ok(es, 'Expected MockEventSource instance');

    // Emit running workflow via SSE workflow_updated
    es.emit('workflow_updated', {
      seq: 1,
      conversationId: convId,
      timestamp: '2026-12-07T18:10:00Z',
      payload: {
        type: 'workflow_updated',
        conversationId: convId,
        workflow: makeWorkflowSnapshot(convId, 'running'),
      },
    });

    const runningTree = renderDeep(WorkflowProgressStrip({ conversationId: convId }));
    assert.ok(runningTree, 'Running workflow must render strip');
    const runningText = collectText(runningTree);
    assert.equal(runningText.includes('标准研发流水线'), true);
    assert.equal(runningText.includes('进行中'), true);
    assert.equal(runningText.includes('A-101'), true);
    assert.equal(runningText.includes('架构设计'), true);
    assert.equal(runningText.includes('并行开发'), true);
    assert.equal(runningText.includes('回归验证'), true);
    assert.equal(runningText.includes('暂停'), true);
    assert.equal(runningText.includes('跳过'), true);
    assert.equal(runningText.includes('退出流程'), true);
    assert.equal(runningText.includes('继续'), false);

    // Pulsing active stage dot class present
    const pulsingDots = findElements(
      runningTree,
      (v) => typeof v.props.className === 'string' && v.props.className.includes('mbot-wf-stage__dot--running'),
    );
    assert.equal(pulsingDots.length, 1);

    // Clicking "暂停" calls /workflow/runs/run-t34/control with action='pause'
    const controlCalls: Array<{ url: string; body: string }> = [];
    mockedSnapshotFn = async (url, init) => {
      controlCalls.push({ url, body: String(init?.body ?? '') });
      return {
        status: 200,
        body: {
          ok: true,
          data: {
            workflow: makeWorkflowSnapshot(convId, 'paused'),
            run: makeWorkflowSnapshot(convId, 'paused').activeRun,
          },
        },
      };
    };
    const pauseButton = findElements(
      runningTree,
      (v) => v.type === 'button' && collectText(v).includes('暂停'),
    )[0];
    assert.ok(pauseButton && typeof pauseButton.props.onClick === 'function');
    (pauseButton.props.onClick as () => void)();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(controlCalls.length, 1);
    assert.equal(controlCalls[0]?.url, `/api/conversations/${convId}/workflow/runs/run-t34/control`);
    assert.equal(JSON.parse(controlCalls[0]!.body).action, 'pause');

    // Now paused -> renders "已暂停" + "继续", "跳过", "退出流程" (and NOT "暂停" action button)
    const pausedTree = renderDeep(WorkflowProgressStrip({ conversationId: convId }));
    const pausedText = collectText(pausedTree);
    const pausedButtonLabels = findElements(pausedTree, (v) => v.type === 'button').map((b) => collectText(b).trim());
    assert.equal(pausedText.includes('已暂停'), true);
    assert.deepEqual(pausedButtonLabels, ['继续', '跳过', '退出流程']);

    // Emit completed -> returns null
    es.emit('workflow_updated', {
      seq: 2,
      conversationId: convId,
      timestamp: '2026-12-07T18:11:00Z',
      payload: {
        type: 'workflow_updated',
        conversationId: convId,
        workflow: makeWorkflowSnapshot(convId, 'completed'),
      },
    });
    assert.equal(renderDeep(WorkflowProgressStrip({ conversationId: convId })), null);

    // Emit aborted -> returns null
    es.emit('workflow_updated', {
      seq: 3,
      conversationId: convId,
      timestamp: '2026-12-07T18:12:00Z',
      payload: {
        type: 'workflow_updated',
        conversationId: convId,
        workflow: makeWorkflowSnapshot(convId, 'aborted'),
      },
    });
    assert.equal(renderDeep(WorkflowProgressStrip({ conversationId: convId })), null);

    // Emit null activeRun -> returns null
    es.emit('workflow_updated', {
      seq: 4,
      conversationId: convId,
      timestamp: '2026-12-07T18:13:00Z',
      payload: {
        type: 'workflow_updated',
        conversationId: convId,
        workflow: makeWorkflowSnapshot(convId, null),
      },
    });
    assert.equal(renderDeep(WorkflowProgressStrip({ conversationId: convId })), null);
  } finally {
    daemonStore.disconnectSse();
  }
});

test('GroupAffairsSection renders 进行中/待办/已完成 groups, read-only workflow preview, and zero editor controls', () => {
  const { GroupAffairsSection } = affairsMod;
  const convId = 'conv-affairs-1';
  const tree = renderDeep(
    GroupAffairsSection({
      affairs: makeAffairsSnapshot(convId),
      workflow: makeWorkflowSnapshot(convId, 'running'),
    }),
  );

  const text = collectText(tree);
  assert.equal(text.includes('群内事宜 (3)'), true);
  assert.equal(text.includes('进行中 (1)'), true);
  assert.equal(text.includes('待办 (1)'), true);
  assert.equal(text.includes('已完成 (1)'), true);
  assert.equal(text.includes('A-101'), true);
  assert.equal(text.includes('完成 T34 Pillar 4 前端单测'), true);
  assert.equal(text.includes('负责 MBot · 经办 coder'), true);
  assert.equal(text.includes('build'), true);
  assert.equal(text.includes('WorkflowProgressStrip.tsx'), true);
  assert.equal(text.includes('Workflow 拓扑预览'), true);
  assert.equal(text.includes('由 MBot 维护，直接对话修改'), true);
  assert.equal(text.includes('arch'), true);
  assert.equal(text.includes('可选'), true);

  // Zero <form>, <input>, <textarea>, or draggable elements anywhere in rendered tree
  const forbiddenElements = findElements(
    tree,
    (v) => v.type === 'form' || v.type === 'input' || v.type === 'textarea' || 'draggable' in v.props,
  );
  assert.equal(forbiddenElements.length, 0);
});

test('GroupBlackboardDrawer / GroupBlackboardBody renders rich entries (topic, userRequest, companionUnderstanding, botReply)', async () => {
  const { daemonStore } = daemonStoreMod;
  const { GroupBlackboardBody, GroupBlackboardDrawer } = drawerMod;
  const convId = 'conv-bb-1';

  mockedSnapshotFn = async (url) => {
    if (url === `/api/conversations/${convId}/blackboard`) {
      return {
        status: 200,
        body: {
          ok: true,
          data: {
            conversationId: convId,
            digests: [],
            entries: [
              {
                seq: 12,
                partnerId: 'default',
                summary: '已完成四支柱回归验证',
                topic: 'T34 四支柱验收',
                affairId: 'A-101',
                subIndex: 0,
                userRequest: { raw: '检查 Pillar 4 前端并补全单测', messageId: 'm-10' },
                companionUnderstanding: {
                  normalized: '核验 WorkflowProgressStrip、SSE 与 Blackboard 富条目渲染并补齐单测',
                  inferredIntent: 'verify-pillar-4',
                },
                botReply: {
                  summary: '已完成组件核验并补全单元测试',
                  deliverables: ['t34-workflow-and-affairs-ui.test.ts'],
                },
                createdAt: '2026-12-07T18:15:00Z',
              },
            ],
            watermark: { activeEntries: 1, highWatermark: 20, leaseEpoch: 2 },
            affairs: makeAffairsSnapshot(convId),
            workflow: makeWorkflowSnapshot(convId, 'running'),
          },
        },
      };
    }
    return { status: 404, body: { ok: false, error: { code: 'NOT_FOUND', message: 'Not found' } } };
  };

  await daemonStore.loadConversationBlackboard(convId);

  const bodyTree = renderDeep(GroupBlackboardBody({ conversationId: convId, active: true }));
  const bodyText = collectText(bodyTree);
  assert.equal(bodyText.includes('E-12 · MBot'), true);
  assert.equal(bodyText.includes('T34 四支柱验收'), true);
  assert.equal(bodyText.includes('A-101'), true);
  assert.equal(bodyText.includes('用户需求'), true);
  assert.equal(bodyText.includes('检查 Pillar 4 前端并补全单测'), true);
  assert.equal(bodyText.includes('伴生理解'), true);
  assert.equal(bodyText.includes('核验 WorkflowProgressStrip、SSE 与 Blackboard 富条目渲染并补齐单测'), true);
  assert.equal(bodyText.includes('回复摘要'), true);
  assert.equal(bodyText.includes('已完成组件核验并补全单元测试'), true);
  assert.equal(bodyText.includes('由 MBot 维护，直接对话修改'), true);

  const closedDrawerTree = renderDeep(
    GroupBlackboardDrawer({ open: false, conversationId: convId, onClose: () => {} }),
  );
  assert.equal(collectText(closedDrawerTree).trim(), '');

  const openDrawerTree = renderDeep(
    GroupBlackboardDrawer({ open: true, conversationId: convId, onClose: () => {} }),
  );
  const openDrawerText = collectText(openDrawerTree);
  assert.equal(openDrawerText.includes('群组黑板 (Group Blackboard)'), true);
  assert.equal(openDrawerText.includes('检查 Pillar 4 前端并补全单测'), true);

  // Also verify normalizeBlackboardEntriesPage normalizes lifted rich entry fields
  const page = typesMod.normalizeBlackboardEntriesPage({
    entries: [
      {
        seq: 11,
        summary: '补充条目',
        topic: '分页主题',
        userRequest: { raw: '分页需求原文' },
        companionUnderstanding: { normalized: '分页伴生理解' },
        botReply: { summary: '分页回复摘要' },
        createdAt: '2026-12-07T18:10:00Z',
      },
    ],
    hasMore: true,
  });
  assert.equal(page.hasMore, true);
  assert.equal(page.entries[0]?.topic, '分页主题');
  assert.equal(page.entries[0]?.payload?.userRequest?.raw, '分页需求原文');
  assert.equal(page.entries[0]?.payload?.companionUnderstanding?.normalized, '分页伴生理解');
  assert.equal(page.entries[0]?.payload?.botReply?.summary, '分页回复摘要');
});

test('Pillar 4 files obey <= 500 line budget and contain zero workflow configurator / drag-and-drop canvas', () => {
  const pillar4Files = [
    'src/features/chat/WorkflowProgressStrip.tsx',
    'src/features/chat/GroupAffairsSection.tsx',
    'src/features/chat/GroupBlackboardDrawer.tsx',
    'src/features/chat/GroupBlackboardSections.tsx',
    'src/store/workflowState.ts',
    'src/store/daemonSse.ts',
    'src/store/daemonStorePhase7.ts',
    'src/api/daemonClientWorkflow.ts',
    'src/api/daemonClientPhase7.ts',
    'src/types/workflow.ts',
    'src/types/phase7.ts',
  ];

  for (const relPath of pillar4Files) {
    const abs = path.join(WEB_UI_ROOT, relPath);
    const content = fs.readFileSync(abs, 'utf8');
    const lineCount = content.split(/\r?\n/).length;
    assert.equal(lineCount <= 500, true, `${relPath} exceeded 500 lines (${lineCount})`);
    assert.equal(content.includes('draggable'), false, `${relPath} must not use draggable`);
  }
});
