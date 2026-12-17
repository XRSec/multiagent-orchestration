/**
 * Purpose: Unit and integration tests for T34 Pillar 4 workflow state, affairs/rich-entry normalizers, SSE/HTTP store wiring, and zero-editor guards.
 * Context: Executes directly under Node >= 22.18 type stripping without browser DOM globals.
 * Exports/Usage: Executed via `node --test tests/workflow-and-affairs-ui.test.ts`.
 * Prerequisites: node:test, node:assert/strict, node:http, node:fs, node:path, src/types/index.ts, src/api/daemonClient.ts, src/store/daemonStore.ts, src/store/workflowState.ts.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import { registerHooks } from 'node:module';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { i18n } from '../src/i18n/index.ts';
import { createDaemonClient } from '../src/api/daemonClient.ts';
import { createDaemonStore, type EventSourceLike } from '../src/store/daemonStore.ts';
import { buildWorkflowStripViewModel, getActiveWorkflowRun } from '../src/store/workflowState.ts';
import {
  normalizeAffairRecord,
  normalizeBlackboardEntryPayload,
  normalizeBlackboardSnapshot,
  normalizeGroupAffairsSnapshot,
  normalizeGroupWorkflowSnapshot,
  type ConversationRecord,
  type DaemonStreamEnvelope,
  type GroupAffairsSnapshot,
  type GroupWorkflowRun,
  type GroupWorkflowSnapshot,
} from '../src/types/index.ts';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const WEB_UI_SRC = path.resolve(TEST_DIR, '../src');

class MockEventSource implements EventSourceLike {
  readonly url: string;
  readyState = 1;
  onopen: ((event: unknown) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  private listeners = new Map<string, Array<(event: MessageEvent<string>) => void>>();

  constructor(url: string) {
    this.url = url;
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
    get length() {
      return map.size;
    },
    clear: () => map.clear(),
    getItem: (k: string) => map.get(k) ?? null,
    key: (i: number) => Array.from(map.keys())[i] ?? null,
    removeItem: (k: string) => {
      map.delete(k);
    },
    setItem: (k: string, v: string) => {
      map.set(k, String(v));
    },
  };
}

function withIsolatedStorage<T>(fn: () => Promise<T> | T): Promise<T> {
  const prevDesc = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', { value: createMemoryStorage(), configurable: true });
  return Promise.resolve(fn()).finally(() => {
    if (prevDesc) Object.defineProperty(globalThis, 'localStorage', prevDesc);
    else Reflect.deleteProperty(globalThis, 'localStorage');
  });
}

function makeConversation(id: string): ConversationRecord {
  return {
    id,
    kind: 'group',
    title: 'Core Dev Group',
    replyMode: 'mentioned',
    cwd: '/repo',
    keepAlive: true,
    members: [{ conversationId: id, partnerId: 'default', harness: 'agy', role: 'lead', position: 0, lastSeenSeq: 0 }],
    createdAt: '2026-12-07T10:00:00Z',
    updatedAt: '2026-12-07T10:00:00Z',
  };
}

function makeWorkflowSnapshot(status: GroupWorkflowRun['status'] = 'running'): GroupWorkflowSnapshot {
  const stages = [
    { id: 'plan', label: '方案设计', ownerPartnerId: 'arch', description: '架构拆解' },
    { id: 'impl', label: '并行实现', ownerPartnerId: 'coder', description: '编码落盘' },
    { id: 'verify', label: '回归验证', ownerPartnerId: 'qa', optional: true },
  ];
  return {
    definition: {
      id: 'wf-t34',
      conversationId: 'c-1',
      name: '标准研发流水线',
      description: '需求拆解 -> 并行实现 -> 回归验证',
      enabled: true,
      stages,
      updatedAt: '2026-12-07T12:00:00Z',
    },
    activeRun: {
      runId: 'run-1',
      conversationId: 'c-1',
      workflowId: 'wf-t34',
      workflowName: '标准研发流水线',
      status,
      currentStageId: status === 'completed' || status === 'aborted' ? null : 'impl',
      affairId: 'A-1',
      stages,
      stageStates: {
        plan: { status: 'completed', completedAt: '2026-12-07T12:05:00Z' },
        impl: { status: status === 'completed' ? 'completed' : 'running', startedAt: '2026-12-07T12:06:00Z' },
        verify: { status: 'pending' },
      },
      activatedBy: 'default',
      startedAt: '2026-12-07T12:00:00Z',
      updatedAt: '2026-12-07T12:06:00Z',
    },
    recentRuns: [],
  };
}

test('normalizers parse rich BlackboardEntryPayload (nested and lifted), GroupAffairsSnapshot, and GroupWorkflowSnapshot', () => {
  const liftedPayload = normalizeBlackboardEntryPayload({
    topic: 'Workflow 设计',
    userRequest: { raw: '先写功能再说', messageId: 'm-1' },
    companionUnderstanding: { normalized: '实现无配置画布的只读流程条', inferredIntent: 't34-p4' },
    botReply: { summary: '已冻结四支柱协议', deliverables: ['workflow.ts'] },
  });
  assert.ok(liftedPayload);
  assert.equal(liftedPayload.topic, 'Workflow 设计');
  assert.equal(liftedPayload.userRequest?.raw, '先写功能再说');
  assert.equal(liftedPayload.companionUnderstanding?.normalized, '实现无配置画布的只读流程条');
  assert.equal(liftedPayload.botReply?.summary, '已冻结四支柱协议');

  const affairs = normalizeGroupAffairsSnapshot(
    {
      inProgress: [
        {
          id: 'aff-1',
          affairKey: 'A-1',
          status: 'in_progress',
          title: '实现前端 WorkflowProgressStrip',
          owner: 'default',
          assignee: 'coder',
          stage: 'impl',
          files: ['WorkflowProgressStrip.tsx'],
          updatedAt: '2026-12-07T12:10:00Z',
          createdAt: '2026-12-07T12:00:00Z',
        },
      ],
      todo: [{ id: 'aff-2', affairKey: 'A-2', status: 'todo', title: '补充单测' }],
      done: [{ id: 'aff-3', affairKey: 'A-0', status: 'done', title: '冻结协议', outcome: '完成' }],
    },
    'c-1',
  );
  assert.equal(affairs.inProgress[0]?.affairKey, 'A-1');
  assert.equal(affairs.inProgress[0]?.conversationId, 'c-1');
  assert.deepEqual(affairs.inProgress[0]?.files, ['WorkflowProgressStrip.tsx']);
  assert.equal(affairs.todo[0]?.title, '补充单测');
  assert.equal(affairs.done[0]?.outcome, '完成');

  const wf = normalizeGroupWorkflowSnapshot(makeWorkflowSnapshot('running'), 'c-1');
  assert.equal(wf.definition?.name, '标准研发流水线');
  assert.equal(wf.activeRun?.affairId, 'A-1');
  assert.equal(wf.activeRun?.stageStates.plan?.status, 'completed');

  const bb = normalizeBlackboardSnapshot('c-1', {
    conversationId: 'c-1',
    digests: [],
    entries: [
      {
        seq: 5,
        summary: '完成协议冻结',
        topic: 'T34',
        affairId: 'A-1',
        subIndex: 0,
        userRequest: { raw: '需求原文' },
        payload: { botReply: { summary: '回复摘要' } },
        createdAt: '2026-12-07T12:00:00Z',
      },
    ],
    watermark: { activeEntries: 1, highWatermark: 20, leaseEpoch: 1 },
    affairs,
    workflow: wf,
  });
  assert.equal(bb.entries[0]?.topic, 'T34');
  assert.equal(bb.entries[0]?.affairId, 'A-1');
  assert.equal(bb.entries[0]?.payload?.userRequest?.raw, '需求原文');
  assert.equal(bb.entries[0]?.payload?.botReply?.summary, '回复摘要');
  assert.equal(bb.affairs?.inProgress.length, 1);
  assert.equal(bb.workflow?.activeRun?.runId, 'run-1');
});

test('buildWorkflowStripViewModel returns null when inactive/completed/aborted and builds controls when running/paused', () => {
  assert.equal(buildWorkflowStripViewModel(undefined), null);
  assert.equal(buildWorkflowStripViewModel({ definition: null, activeRun: null, recentRuns: [] }), null);
  assert.equal(buildWorkflowStripViewModel(makeWorkflowSnapshot('completed')), null);
  assert.equal(buildWorkflowStripViewModel(makeWorkflowSnapshot('aborted')), null);
  assert.equal(getActiveWorkflowRun(makeWorkflowSnapshot('completed')), null);

  const runningVm = buildWorkflowStripViewModel(makeWorkflowSnapshot('running'));
  assert.ok(runningVm);
  assert.equal(runningVm.status, 'running');
  assert.equal(runningVm.canPause, true);
  assert.equal(runningVm.canResume, false);
  assert.equal(runningVm.canSkip, true);
  assert.equal(runningVm.canAbort, true);
  assert.equal(runningVm.stages[0]?.status, 'completed');
  assert.equal(runningVm.stages[1]?.status, 'running');
  assert.equal(runningVm.stages[1]?.isCurrent, true);
  assert.equal(runningVm.stages[2]?.optional, true);

  const pausedVm = buildWorkflowStripViewModel(makeWorkflowSnapshot('paused'));
  assert.ok(pausedVm);
  assert.equal(pausedVm.status, 'paused');
  assert.equal(pausedVm.canPause, false);
  assert.equal(pausedVm.canResume, true);
});

test('daemonClient + daemonStore handle /workflow HTTP control, non-fatal 404 hydration, and SSE workflow_updated', async () => {
  let currentWorkflow = makeWorkflowSnapshot('running');
  const seenRequests: string[] = [];

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const bodyText = Buffer.concat(chunks).toString('utf8');
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      seenRequests.push(`${req.method} ${url.pathname}`);
      res.setHeader('Content-Type', 'application/json');

      if (req.method === 'GET' && url.pathname === '/api/health') {
        res.end(JSON.stringify({ ok: true, data: { ok: true, keepDaemonAlive: true, activeSessions: 0, latestSeq: 1, partnerCount: 1 } }));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/partners') {
        res.end(JSON.stringify({ ok: true, data: [] }));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/conversations') {
        res.end(JSON.stringify({ ok: true, data: [makeConversation('c-1')] }));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/permissions/pending') {
        res.end(JSON.stringify({ ok: true, data: [] }));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/routines') {
        res.end(JSON.stringify({ ok: true, data: [] }));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/conversations/c-1/threads') {
        res.end(JSON.stringify({ ok: true, data: [] }));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/conversations/c-1/messages') {
        res.end(JSON.stringify({ ok: true, data: { messages: [], hasMore: false, oldestRowId: null, newestRowId: null } }));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/conversations/c-1/handoffs') {
        res.end(JSON.stringify({ ok: true, data: [] }));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/conversations/c-1/workflow') {
        res.end(JSON.stringify({ ok: true, data: currentWorkflow }));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/conversations/c-1/workflow/runs/run-1/control') {
        const parsed = JSON.parse(bodyText) as { action: string };
        const nextStatus = parsed.action === 'pause' ? 'paused' : parsed.action === 'abort' ? 'aborted' : 'running';
        currentWorkflow = makeWorkflowSnapshot(nextStatus);
        res.end(JSON.stringify({ ok: true, data: { workflow: currentWorkflow, run: currentWorkflow.activeRun } }));
        return;
      }
      res.statusCode = 404;
      res.end(JSON.stringify({ ok: false, error: { code: 'NOT_FOUND', message: 'Missing route' } }));
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  try {
    await withIsolatedStorage(async () => {
      const sources: MockEventSource[] = [];
      const store = createDaemonStore({
        initialBaseUrl: baseUrl,
        createClient: (url) => createDaemonClient(url),
        createEventSource: (url) => {
          const es = new MockEventSource(url);
          sources.push(es);
          return es;
        },
      });
      try {
        await store.bootstrap();
        assert.equal(store.getState().lastError, null);
        // Hydrate runs loadConversationWorkflow non-fatally in background; wait for request
        await new Promise((r) => setTimeout(r, 80));
        assert.equal(seenRequests.includes('GET /api/conversations/c-1/workflow'), true);
        assert.equal(store.getState().workflowByConv['c-1']?.activeRun?.status, 'running');

        const paused = await store.controlConversationWorkflowRun('c-1', 'run-1', 'pause');
        assert.equal(paused.run.status, 'paused');
        assert.equal(store.getState().workflowByConv['c-1']?.activeRun?.status, 'paused');
        assert.equal(store.getState().workflowBusyByConv['c-1'], false);

        const sseEnvelope: DaemonStreamEnvelope = {
          seq: 9,
          conversationId: 'c-1',
          timestamp: '2026-12-07T12:20:00Z',
          payload: {
            type: 'workflow_updated',
            conversationId: 'c-1',
            workflow: makeWorkflowSnapshot('completed'),
          },
        };
        sources[0]?.emit('workflow_updated', sseEnvelope);
        assert.equal(store.getState().workflowByConv['c-1']?.activeRun?.status, 'completed');
        assert.equal(buildWorkflowStripViewModel(store.getState().workflowByConv['c-1']), null);

        // Non-fatal on missing conversation workflow (404)
        const missingRes = await store.loadConversationWorkflow('c-missing');
        assert.equal(missingRes, null);
      } finally {
        store.disconnectSse();
      }
    });
  } finally {
    server.closeAllConnections?.();
    await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  }

  assert.equal(seenRequests.includes('GET /api/conversations/c-1/workflow'), true);
  assert.equal(seenRequests.includes('POST /api/conversations/c-1/workflow/runs/run-1/control'), true);
});

test('static source guard: WorkflowProgressStrip returns null when inactive and neither workflow UI contains any config editor', () => {
  const stripSrc = fs.readFileSync(path.join(WEB_UI_SRC, 'features/chat/WorkflowProgressStrip.tsx'), 'utf8');
  const affairsSrc = fs.readFileSync(path.join(WEB_UI_SRC, 'features/chat/GroupAffairsSection.tsx'), 'utf8');

  assert.equal(stripSrc.includes('buildWorkflowStripViewModel'), true);
  assert.equal(stripSrc.includes('if (!vm) return null;'), true);
  assert.equal(affairsSrc.includes("t('chat:affairs.workflowHint')"), true);
  assert.ok(i18n.t('chat:affairs.workflowHint').includes('由 MBot 维护，直接对话修改'));

  for (const src of [stripSrc, affairsSrc]) {
    assert.equal(src.includes('<form'), false);
    assert.equal(src.includes('<input'), false);
    assert.equal(src.includes('<select'), false);
    assert.equal(src.includes('<textarea'), false);
    assert.equal(src.includes('draggable'), false);
  }
});

let tsxHooksRegistered = false;
function ensureTsxHooks(): void {
  if (tsxHooksRegistered) return;
  tsxHooksRegistered = true;
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier.endsWith('.css')) return { url: 'stub:css', shortCircuit: true };
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (url === 'stub:css') return { format: 'module', source: 'export default {};', shortCircuit: true };
      if (url.startsWith('file://') && url.endsWith('.tsx')) {
        const source = fs.readFileSync(fileURLToPath(url), 'utf8');
        const out = ts.transpileModule(source, {
          compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
          fileName: fileURLToPath(url),
        });
        return { format: 'module', source: out.outputText, shortCircuit: true };
      }
      return nextLoad(url, context);
    },
  });
}

test('T35 normalizers parse revision, verdict, deliverables, evidence, and awaiting_verify snapshot fields', () => {
  const defaulted = normalizeAffairRecord({ id: 'a-def', title: '默认字段校验', revision: 0, verdict: 'unknown' }, 'c-1');
  assert.ok(defaulted);
  assert.equal(defaulted.revision, 1);
  assert.equal(defaulted.verdict, 'pending');
  assert.deepEqual(defaulted.deliverables, []);
  assert.deepEqual(defaulted.evidence, []);

  const snap = normalizeGroupAffairsSnapshot(
    {
      awaiting_verify: [
        {
          id: 'a-v1',
          affairKey: 'A-35',
          status: 'awaiting_verify',
          revision: 3,
          verdict: 'pending',
          title: '待验收任务',
          deliverables: [
            {
              actorId: 'coder',
              runId: 'run-35',
              summary: '提交修复补丁',
              files: ['GroupAffairsSection.tsx'],
              checks: ['tsc --noEmit'],
              unresolvedRisks: ['需核对样式'],
              recordedAt: '2026-12-07T18:20:00Z',
            },
          ],
          evidence: [
            {
              verifierId: 'qa',
              verdict: 'passed',
              summary: '单测全部通过',
              checks: ['npm test'],
              recordedAt: '2026-12-07T18:22:00Z',
            },
          ],
        },
      ],
    },
    'c-35',
  );
  assert.equal(snap.awaitingVerify.length, 1);
  assert.equal(snap.awaitingVerify[0]?.status, 'awaiting_verify');
  assert.equal(snap.awaitingVerify[0]?.revision, 3);
  assert.equal(snap.awaitingVerify[0]?.deliverables[0]?.actorId, 'coder');
  assert.deepEqual(snap.awaitingVerify[0]?.deliverables[0]?.unresolvedRisks, ['需核对样式']);
  assert.equal(snap.awaitingVerify[0]?.evidence[0]?.verifierId, 'qa');
  assert.equal(snap.awaitingVerify[0]?.evidence[0]?.verdict, 'passed');
});

test('T35 GroupAffairsSection renders readonly verdict badges and receipt counts without any form controls', async () => {
  ensureTsxHooks();
  const [{ createElement }, { renderToStaticMarkup }, { GroupAffairsSection }] = await Promise.all([
    import('react'),
    import('react-dom/server'),
    import('../src/features/chat/GroupAffairsSection.tsx'),
  ]);
  const baseReceipt = { actorId: 'coder', summary: '交付物', files: ['a.ts'], checks: ['test'], recordedAt: '2026-12-07T18:00:00Z' };
  const baseEvidence = { verifierId: 'qa', verdict: 'passed' as const, summary: '已核验', checks: ['verify'], recordedAt: '2026-12-07T18:01:00Z' };
  const affairs: GroupAffairsSnapshot = {
    awaitingVerify: [
      normalizeAffairRecord({ id: 'a1', affairKey: 'A-1', status: 'awaiting_verify', verdict: 'pending', title: '待验事项', deliverables: [baseReceipt, baseReceipt] }, 'c1')!,
      normalizeAffairRecord({ id: 'a3', affairKey: 'A-3', status: 'awaiting_verify', verdict: 'passed', title: '通过事项', deliverables: [baseReceipt], evidence: [baseEvidence] }, 'c1')!,
    ],
    inProgress: [
      normalizeAffairRecord({ id: 'a2', affairKey: 'A-2', status: 'in_progress', verdict: 'failed', title: '返工事项', deliverables: [baseReceipt], evidence: [{ ...baseEvidence, verdict: 'failed' }] }, 'c1')!,
    ],
    todo: [],
    done: [
      normalizeAffairRecord({ id: 'a4', affairKey: 'A-4', status: 'done', verdict: 'passed', title: '归档事项' }, 'c1')!,
    ],
  };

  const html = renderToStaticMarkup(createElement(GroupAffairsSection, { affairs, workflow: null }));
  assert.equal(html.includes('待验收 (2)'), true);
  assert.equal(html.includes('已完成 (1)'), true);
  assert.equal(html.includes('mbot-affair-verdict-badge--pending'), true);
  assert.equal(html.includes('mbot-affair-verdict-badge--failed'), true);
  assert.equal(html.includes('mbot-affair-verdict-badge--passed'), true);
  assert.equal(html.includes('待验收'), true);
  assert.equal(html.includes('未通过'), true);
  assert.equal(html.includes('已通过'), true);
  assert.equal(html.includes('mbot-affair-receipt-count'), true);
  assert.equal(html.includes('回执 2'), true);
  assert.equal(html.includes('回执 1'), true);
  assert.equal(html.includes('核验 1'), true);
  for (const forbidden of ['<form', '<input', '<textarea', '<select']) {
    assert.equal(html.includes(forbidden), false);
  }
});
