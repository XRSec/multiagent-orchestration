/**
 * Purpose: Unit, HTTP/store integration, and SSR render tests for T36 Lane 2 Group Settings UI and zero-workflow-form guards.
 * Context: Executes directly under Node >= 22.18 type stripping using mock HTTP server, isolated storage, and React SSR hooks.
 * Exports/Usage: Executed via `node --test tests/t36-group-settings-ui.test.ts`.
 * Prerequisites: node:test, node:assert/strict, node:http, node:fs, node:module, typescript, react, react-dom/server.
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
import { createDaemonClient, DaemonApiError } from '../src/api/daemonClient.ts';
import { createDaemonStore, type EventSourceLike } from '../src/store/daemonStore.ts';
import type { ConversationRecord, RegisteredPartnerRecord } from '../src/types/index.ts';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const WEB_UI_SRC = path.resolve(TEST_DIR, '../src');

class MockEventSource implements EventSourceLike {
  readonly url: string;
  readyState = 1;
  onopen: ((event: unknown) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  constructor(url: string) {
    this.url = url;
  }
  addEventListener(): void {}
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

function makeGroupConversation(overrides: Partial<ConversationRecord> = {}): ConversationRecord {
  const id = overrides.id ?? 'conv-group-1';
  return {
    id,
    kind: 'group',
    title: '架构讨论群',
    replyMode: 'mentioned',
    cwd: '/repo/group-app',
    keepAlive: true,
    members: [
      { conversationId: id, partnerId: 'arch', harness: 'agy', role: 'lead', position: 0, lastSeenSeq: 0 },
      { conversationId: id, partnerId: 'coder', harness: 'claude-code', role: 'specialist', position: 1, lastSeenSeq: 0 },
    ],
    createdAt: '2026-12-08T01:00:00Z',
    updatedAt: '2026-12-08T01:00:00Z',
    ...overrides,
  };
}

function makePartners(): RegisteredPartnerRecord[] {
  const base = {
    description: 'Partner',
    modelTier: 'flash' as const,
    allowedTools: [],
    skills: [],
    mcpServers: [],
    runtimeEpochSha256: 'sha',
    updatedAt: '2026-12-08T01:00:00Z',
  };
  return [
    { ...base, partnerId: 'arch', name: '架构师', defaultHarness: 'agy' },
    { ...base, partnerId: 'coder', name: '全栈研发', defaultHarness: 'claude-code' },
    { ...base, partnerId: 'qa', name: '测试专家', defaultHarness: 'agy' },
  ];
}

function startGroupSettingsMockServer(initialConv: ConversationRecord) {
  let conv = structuredClone(initialConv);
  const requests: Array<{ method: string; path: string; body: string }> = [];

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const bodyText = Buffer.concat(chunks).toString('utf8');
      const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
      requests.push({ method: req.method ?? 'GET', path: pathname, body: bodyText });
      res.setHeader('Content-Type', 'application/json');

      if (req.method === 'GET' && pathname === '/api/health') {
        res.end(JSON.stringify({ ok: true, data: { ok: true, keepDaemonAlive: true, activeSessions: 0, latestSeq: 1, partnerCount: 3 } }));
        return;
      }
      if (req.method === 'GET' && pathname === '/api/partners') {
        res.end(JSON.stringify({ ok: true, data: makePartners() }));
        return;
      }
      if (req.method === 'GET' && pathname === '/api/conversations') {
        res.end(JSON.stringify({ ok: true, data: [conv] }));
        return;
      }
      if (req.method === 'GET' && (pathname === '/api/permissions/pending' || pathname === '/api/routines' || pathname.endsWith('/threads') || pathname.endsWith('/handoffs'))) {
        res.end(JSON.stringify({ ok: true, data: [] }));
        return;
      }
      if (req.method === 'GET' && pathname.endsWith('/messages')) {
        res.end(JSON.stringify({ ok: true, data: { messages: [], hasMore: false, oldestRowId: null, newestRowId: null } }));
        return;
      }
      if (req.method === 'PATCH' && pathname === `/api/conversations/${conv.id}/group-settings`) {
        const patch = JSON.parse(bodyText) as { title?: string; replyMode?: 'lead' | 'mentioned' | 'all' };
        conv = { ...conv, ...(patch.title !== undefined ? { title: patch.title } : {}), ...(patch.replyMode !== undefined ? { replyMode: patch.replyMode } : {}) };
        res.end(JSON.stringify({ ok: true, data: conv }));
        return;
      }
      if (req.method === 'PATCH' && pathname.startsWith(`/api/conversations/${conv.id}/members/`)) {
        const partnerId = decodeURIComponent(pathname.split('/').pop() ?? '');
        const patch = JSON.parse(bodyText) as { role?: 'lead' | 'specialist'; harness?: 'agy' | 'claude-code' };
        conv = {
          ...conv,
          members: conv.members.map((m) => {
            if (m.partnerId === partnerId) return { ...m, ...(patch.role ? { role: patch.role } : {}), ...(patch.harness ? { harness: patch.harness } : {}) };
            return patch.role === 'lead' && m.role === 'lead' ? { ...m, role: 'specialist' } : m;
          }),
        };
        res.end(JSON.stringify({ ok: true, data: conv }));
        return;
      }
      if (req.method === 'DELETE' && pathname.startsWith(`/api/conversations/${conv.id}/members/`)) {
        const partnerId = decodeURIComponent(pathname.split('/').pop() ?? '');
        if (conv.members.length <= 1) {
          res.statusCode = 400;
          res.end(JSON.stringify({ ok: false, error: { code: 'LAST_MEMBER_FORBIDDEN', message: 'Cannot remove the last member' } }));
          return;
        }
        conv = { ...conv, members: conv.members.filter((m) => m.partnerId !== partnerId) };
        res.end(JSON.stringify({ ok: true, data: conv }));
        return;
      }
      if (req.method === 'PATCH' && pathname === `/api/conversations/${conv.id}/distill-mode`) {
        const body = JSON.parse(bodyText) as { distillMode: 'auto' | 'off'; manual?: boolean };
        const distillModeManualOff = body.distillMode === 'off';
        conv = { ...conv, meta: { ...(conv.meta ?? {}), distillMode: body.distillMode, distillModeManualOff } };
        res.end(JSON.stringify({ ok: true, data: { conversationId: conv.id, distillMode: body.distillMode, distillModeManualOff } }));
        return;
      }
      res.statusCode = 404;
      res.end(JSON.stringify({ ok: false, error: { code: 'NOT_FOUND', message: 'Not found' } }));
    });
  });

  return { server, requests };
}

test('HTTP client executes group-settings, member role/delete (400 LAST_MEMBER_FORBIDDEN), and distill-mode endpoints', async () => {
  const { server, requests } = startGroupSettingsMockServer(makeGroupConversation());
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  try {
    const client = createDaemonClient(baseUrl);
    const renamed = await client.updateGroupSettings('conv-group-1', { title: '新群名', replyMode: 'lead' });
    assert.equal(renamed.title, '新群名');
    assert.equal(renamed.replyMode, 'lead');

    const promoted = await client.updateConversationMember('conv-group-1', 'coder', { role: 'lead' });
    assert.equal(promoted.members.find((m) => m.partnerId === 'coder')?.role, 'lead');
    assert.equal(promoted.members.find((m) => m.partnerId === 'arch')?.role, 'specialist');

    const removed = await client.removeConversationMember('conv-group-1', 'arch');
    assert.equal(removed.members.length, 1);

    await assert.rejects(
      () => client.removeConversationMember('conv-group-1', 'coder'),
      (err: unknown) => err instanceof DaemonApiError && err.status === 400 && err.code === 'LAST_MEMBER_FORBIDDEN',
    );

    const distill = await client.setConversationDistillMode('conv-group-1', 'off', true);
    assert.deepEqual(distill, { conversationId: 'conv-group-1', distillMode: 'off', distillModeManualOff: true });
  } finally {
    server.closeAllConnections?.();
    await new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())));
  }

  assert.equal(requests.some((r) => r.method === 'PATCH' && r.path === '/api/conversations/conv-group-1/group-settings'), true);
  assert.equal(requests.some((r) => r.method === 'PATCH' && r.path === '/api/conversations/conv-group-1/members/coder'), true);
  assert.equal(requests.some((r) => r.method === 'DELETE' && r.path === '/api/conversations/conv-group-1/members/arch'), true);
  assert.equal(requests.some((r) => r.method === 'PATCH' && r.path === '/api/conversations/conv-group-1/distill-mode'), true);
});

test('daemonStore group settings actions reconcile ConversationRecord and meta into store state', async () => {
  const { server } = startGroupSettingsMockServer(makeGroupConversation());
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  try {
    await withIsolatedStorage(async () => {
      const store = createDaemonStore({
        initialBaseUrl: baseUrl,
        createClient: (url) => createDaemonClient(url),
        createEventSource: (url) => new MockEventSource(url),
      });
      try {
        await store.bootstrap();
        await store.updateGroupSettings('conv-group-1', { title: '核心研发组', replyMode: 'lead' });
        let conv = store.getState().conversations.find((c) => c.id === 'conv-group-1');
        assert.equal(conv?.title, '核心研发组');
        assert.equal(conv?.replyMode, 'lead');

        await store.setConversationMemberRole('conv-group-1', 'coder', 'lead');
        conv = store.getState().conversations.find((c) => c.id === 'conv-group-1');
        assert.equal(conv?.members.find((m) => m.partnerId === 'coder')?.role, 'lead');

        await store.removeConversationMember('conv-group-1', 'arch');
        conv = store.getState().conversations.find((c) => c.id === 'conv-group-1');
        assert.equal(conv?.members.length, 1);

        const distillOff = await store.setConversationDistillMode('conv-group-1', 'off');
        assert.equal(distillOff?.distillModeManualOff, true);
        conv = store.getState().conversations.find((c) => c.id === 'conv-group-1');
        assert.equal(conv?.meta?.distillModeManualOff, true);
        assert.equal(conv?.meta?.distillMode, 'off');
      } finally {
        store.disconnectSse();
      }
    });
  } finally {
    server.closeAllConnections?.();
    await new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())));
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

test('ConversationHeaderBar shows group settings trigger strictly for kind === group and hides it for dm', async () => {
  ensureTsxHooks();
  const [{ createElement }, { renderToStaticMarkup }, { ConversationHeaderBar }] = await Promise.all([
    import('react'),
    import('react-dom/server'),
    import('../src/features/chat/ConversationHeaderBar.tsx'),
  ]);

  const groupConv = makeGroupConversation();
  const dmConv: ConversationRecord = { ...groupConv, id: 'conv-dm-1', kind: 'dm', members: [groupConv.members[0]!] };

  const groupHtml = renderToStaticMarkup(createElement(ConversationHeaderBar, { conversation: groupConv }));
  assert.equal(groupHtml.includes('data-testid="group-settings-trigger"'), true);
  assert.equal(groupHtml.includes('群聊设置'), true);

  const dmHtml = renderToStaticMarkup(createElement(ConversationHeaderBar, { conversation: dmConv }));
  assert.equal(dmHtml.includes('data-testid="group-settings-trigger"'), false);
  assert.equal(dmHtml.includes('群聊设置'), false);
});

test('GroupSettingsDrawer renders all 4 sections, disables last-member remove, and contains zero workflow config forms', async () => {
  ensureTsxHooks();
  const [{ createElement }, { renderToStaticMarkup }, { GroupSettingsDrawer }] = await Promise.all([
    import('react'),
    import('react-dom/server'),
    import('../src/features/chat/GroupSettingsDrawer.tsx'),
  ]);

  const partners = makePartners();
  const twoMemberGroup = makeGroupConversation({
    meta: { distillModeManualOff: true, extraDirs: ['/repo/linked-project'] },
  });
  const html = renderToStaticMarkup(
    createElement(GroupSettingsDrawer, {
      open: true,
      conversation: twoMemberGroup,
      partners,
      onClose: () => undefined,
    }),
  );

  assert.equal(html.includes('架构讨论群'), true);
  assert.equal(html.includes('/repo/linked-project'), true);
  assert.equal(html.includes('data-testid="group-settings-dedicated-cwd"'), false);
  assert.equal(html.includes('未指定时负责人接话'), true);
  assert.equal(html.includes('仅 @ 点名回复'), true);
  assert.equal(html.includes('全员回复'), false);
  assert.equal(html.includes('负责人 Lead'), true);
  assert.equal(html.includes('专家 Specialist'), true);
  assert.equal(html.includes('设为负责人'), true);
  assert.equal(html.includes('data-testid="group-add-partner-trigger"'), true);
  assert.equal(html.includes('+ 添加伙伴'), true);
  assert.equal(html.includes('data-testid="group-add-partner-popover"'), false);
  assert.equal(html.includes('@qa'), false);
  assert.equal(html.includes('自动蒸馏'), true);
  assert.equal(html.includes('关闭'), true);
  assert.equal(html.includes('打开群内黑板与事宜'), true);

  const singleMemberGroup = makeGroupConversation({ members: [twoMemberGroup.members[0]!] });
  const singleHtml = renderToStaticMarkup(
    createElement(GroupSettingsDrawer, {
      open: true,
      conversation: singleMemberGroup,
      partners,
      onClose: () => undefined,
    }),
  );
  assert.equal(singleHtml.includes('至少保留 1 名成员'), true);
  assert.match(singleHtml, /disabled=""[^>]*data-testid="remove-member-arch"|data-testid="remove-member-arch"[^>]*disabled=""/);

  const drawerSrc = fs.readFileSync(path.join(WEB_UI_SRC, 'features/chat/GroupSettingsDrawer.tsx'), 'utf8');
  for (const forbidden of ['<form', '<select', '<textarea', 'draggable', 'workflowStages', 'workflowEditor']) {
    assert.equal(drawerSrc.includes(forbidden), false);
    assert.equal(html.includes(forbidden), false);
  }
});

test('GroupSettingsDrawer renders read-only workflow overview when workflowByConv has a definition and hides when absent', async () => {
  ensureTsxHooks();
  const [{ createElement }, { renderToStaticMarkup }, { GroupSettingsDrawer }, { daemonStore }] = await Promise.all([
    import('react'),
    import('react-dom/server'),
    import('../src/features/chat/GroupSettingsDrawer.tsx'),
    import('../src/store/daemonStore.ts'),
  ]);

  const partners = makePartners();
  const absentConv = makeGroupConversation({ id: 'conv-group-wf-absent' });
  const absentHtml = renderToStaticMarkup(
    createElement(GroupSettingsDrawer, { open: true, conversation: absentConv, partners, onClose: () => undefined }),
  );
  assert.equal(absentHtml.includes('data-testid="group-settings-workflow-overview"'), false);
  assert.equal(absentHtml.includes('由 MBot 维护，在对话中直接交代修改'), false);

  const instances: Array<{ emit: (type: string, payload: unknown) => void }> = [];
  class SseTestEventSource implements EventSourceLike {
    readonly url: string;
    readyState = 1;
    onopen: ((event: unknown) => void) | null = null;
    onerror: ((event: unknown) => void) | null = null;
    private readonly listeners = new Map<string, Array<(event: MessageEvent<string>) => void>>();
    constructor(url: string) {
      this.url = url;
      instances.push(this);
    }
    addEventListener(type: string, listener: (event: MessageEvent<string>) => void): void {
      const list = this.listeners.get(type) ?? [];
      list.push(listener);
      this.listeners.set(type, list);
    }
    emit(type: string, payload: unknown): void {
      const data = JSON.stringify(payload);
      for (const listener of this.listeners.get(type) ?? []) listener({ data } as MessageEvent<string>);
    }
    close(): void {
      this.readyState = 2;
    }
  }

  const prevEventSource = Object.getOwnPropertyDescriptor(globalThis, 'EventSource');
  Object.defineProperty(globalThis, 'EventSource', { value: SseTestEventSource, configurable: true });
  const wfConv = makeGroupConversation({ id: 'conv-group-wf-active' });

  try {
    await withIsolatedStorage(() => {
      daemonStore.connectSse(0);
      const es = instances.at(-1);
      assert.ok(es, 'Expected SseTestEventSource instance');
      es.emit('workflow_updated', {
        seq: 10,
        conversationId: wfConv.id,
        timestamp: '2026-12-08T03:45:00Z',
        payload: {
          type: 'workflow_updated',
          conversationId: wfConv.id,
          workflow: {
            definition: {
              id: 'wf-group-1',
              conversationId: wfConv.id,
              name: '架构评审流',
              description: '架构方案与验证闭环',
              enabled: true,
              stages: [
                { id: 's1', label: '方案设计', ownerPartnerId: 'arch' },
                { id: 's2', label: '编码实现', ownerPartnerId: 'coder' },
                { id: 's3', label: '验收回归', ownerPartnerId: 'qa' },
              ],
              updatedAt: '2026-12-08T03:45:00Z',
            },
            activeRun: null,
            recentRuns: [],
          },
        },
      });

      const wfHtml = renderToStaticMarkup(
        createElement(GroupSettingsDrawer, { open: true, conversation: wfConv, partners, onClose: () => undefined }),
      );
      assert.equal(wfHtml.includes('data-testid="group-settings-workflow-overview"'), true);
      assert.equal(wfHtml.includes('架构评审流'), true);
      assert.equal(wfHtml.includes('已启用'), true);
      assert.equal(wfHtml.includes('由 MBot 维护，在对话中直接交代修改'), true);
      assert.equal(wfHtml.includes('方案设计'), true);
      assert.equal(wfHtml.includes('编码实现'), true);
      assert.equal(wfHtml.includes('验收回归'), true);
      assert.match(wfHtml, /方案设计[\s\S]*→[\s\S]*编码实现[\s\S]*→[\s\S]*验收回归/);

      const wfSectionMatch = wfHtml.match(/<section[^>]*data-testid="group-settings-workflow-overview"[\s\S]*?<\/section>/);
      assert.ok(wfSectionMatch, 'Expected workflow overview section markup');
      const wfSectionHtml = wfSectionMatch[0];
      for (const forbidden of ['<form', '<input', '<select', '<textarea', '<button', 'draggable', 'contenteditable']) {
        assert.equal(wfSectionHtml.includes(forbidden), false);
      }

      es.emit('workflow_updated', {
        seq: 11,
        conversationId: wfConv.id,
        timestamp: '2026-12-08T03:46:00Z',
        payload: {
          type: 'workflow_updated',
          conversationId: wfConv.id,
          workflow: { definition: null, activeRun: null, recentRuns: [] },
        },
      });
      const clearedHtml = renderToStaticMarkup(
        createElement(GroupSettingsDrawer, { open: true, conversation: wfConv, partners, onClose: () => undefined }),
      );
      assert.equal(clearedHtml.includes('data-testid="group-settings-workflow-overview"'), false);
    });
  } finally {
    daemonStore.disconnectSse();
    if (prevEventSource) Object.defineProperty(globalThis, 'EventSource', prevEventSource);
    else Reflect.deleteProperty(globalThis, 'EventSource');
  }
});
