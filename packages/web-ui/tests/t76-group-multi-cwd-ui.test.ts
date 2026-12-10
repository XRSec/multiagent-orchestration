/**
 * Purpose: Unit, HTTP/store integration, SSR render, and AST/CSS budget tests for Track T76 Part B group multi-cwd UI.
 * Context: Verifies GroupWorkspaceDirsSection, GroupSettingsDrawer mounting, ConversationMeta types, store fallback, and CSS tokens.
 * Exports/Usage: Executed via `node --test packages/web-ui/tests/t76-group-multi-cwd-ui.test.ts`.
 * Prerequisites: node:test, node:assert/strict, node:fs, node:http, node:module, node:net, node:path, typescript, react, react-dom/server.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import { registerHooks } from 'node:module';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { createDaemonClient, type DaemonApiClient } from '../src/api/daemonClient.ts';
import { createDaemonStore, type EventSourceLike } from '../src/store/daemonStore.ts';
import type { ConversationRecord, RegisteredPartnerRecord } from '../src/types/index.ts';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const WEB_UI_ROOT = path.resolve(TEST_DIR, '..');

class IdleEventSource implements EventSourceLike {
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

function withMockTauriWindow<T>(present: boolean, fn: () => T): T {
  const prevDesc = Object.getOwnPropertyDescriptor(globalThis, 'window');
  if (present) {
    Object.defineProperty(globalThis, 'window', {
      value: { __TAURI__: { core: { invoke: async () => null } } },
      configurable: true,
    });
  } else {
    Reflect.deleteProperty(globalThis, 'window');
  }
  try {
    return fn();
  } finally {
    if (prevDesc) Object.defineProperty(globalThis, 'window', prevDesc);
    else Reflect.deleteProperty(globalThis, 'window');
  }
}

function makePartners(): RegisteredPartnerRecord[] {
  const base = {
    description: 'Partner',
    modelTier: 'flash' as const,
    allowedTools: [],
    skills: [],
    mcpServers: [],
    runtimeEpochSha256: 'sha',
    updatedAt: '2026-12-09T04:00:00Z',
  };
  return [
    { ...base, partnerId: 'arch', name: '架构师', defaultHarness: 'agy' },
    { ...base, partnerId: 'coder', name: '全栈研发', defaultHarness: 'claude-code' },
  ];
}

function makeGroupConversation(overrides: Partial<ConversationRecord> = {}): ConversationRecord {
  const id = overrides.id ?? 'conv-t76-1';
  return {
    id,
    kind: 'group',
    title: '多目录协作群',
    replyMode: 'lead',
    cwd: '/repo/group-app',
    keepAlive: true,
    members: [
      { conversationId: id, partnerId: 'arch', harness: 'agy', role: 'lead', position: 0, lastSeenSeq: 0 },
      { conversationId: id, partnerId: 'coder', harness: 'claude-code', role: 'specialist', position: 1, lastSeenSeq: 0 },
    ],
    createdAt: '2026-12-09T04:00:00Z',
    updatedAt: '2026-12-09T04:00:00Z',
    ...overrides,
  };
}

function startMultiCwdMockServer(initialConv: ConversationRecord) {
  let conv = structuredClone(initialConv);
  const patchPayloads: Array<Record<string, unknown>> = [];

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const bodyText = Buffer.concat(chunks).toString('utf8');
      const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
      res.setHeader('Content-Type', 'application/json');

      if (req.method === 'GET' && pathname === '/api/health') {
        res.end(JSON.stringify({ ok: true, data: { ok: true, keepDaemonAlive: true, activeSessions: 0, latestSeq: 1, partnerCount: 2 } }));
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
        const patch = JSON.parse(bodyText) as { title?: string; replyMode?: 'lead' | 'mentioned' | 'all'; cwd?: string; extraDirs?: string[] };
        patchPayloads.push(patch);
        const nextCwd = typeof patch.cwd === 'string' && patch.cwd.trim() ? patch.cwd.trim() : conv.cwd;
        const nextMeta: Record<string, unknown> = { ...(conv.meta ?? {}) };
        if (patch.extraDirs !== undefined) {
          const cleanExtra = patch.extraDirs.map((d) => d.trim()).filter((d) => d && d !== nextCwd);
          if (cleanExtra.length > 0) nextMeta.extraDirs = Array.from(new Set(cleanExtra));
          else delete nextMeta.extraDirs;
        }
        conv = {
          ...conv,
          ...(patch.title !== undefined ? { title: patch.title } : {}),
          ...(patch.replyMode !== undefined ? { replyMode: patch.replyMode } : {}),
          cwd: nextCwd,
          meta: nextMeta,
        };
        res.end(JSON.stringify({ ok: true, data: conv }));
        return;
      }
      res.statusCode = 404;
      res.end(JSON.stringify({ ok: false, error: { code: 'NOT_FOUND', message: 'Not found' } }));
    });
  });

  return { server, patchPayloads };
}

test('extractGroupExtraDirs normalizes, deduplicates, and caps extraDirs at 16', async () => {
  ensureTsxHooks();
  const { extractGroupExtraDirs } = await import('../src/features/chat/GroupWorkspaceDirsSection.tsx');

  assert.deepEqual(extractGroupExtraDirs(undefined), []);
  assert.deepEqual(extractGroupExtraDirs({ extraDirs: 'not-an-array' }), []);
  assert.deepEqual(
    extractGroupExtraDirs({ extraDirs: [' /repo/a ', '', 123, '/repo/a', '/repo/b'] }),
    ['/repo/a', '/repo/b'],
  );

  const overLimit = Array.from({ length: 20 }, (_, i) => `/repo/dir-${i}`);
  assert.equal(extractGroupExtraDirs({ extraDirs: overLimit }).length, 16);
});

test('GroupSettingsDrawer SSR hides dedicated cwd while rendering extraDirs rows, add bar, unified picker button, and --add-dir hint', async () => {
  ensureTsxHooks();
  const [{ createElement }, { renderToStaticMarkup }, { GroupSettingsDrawer }] = await Promise.all([
    import('react'),
    import('react-dom/server'),
    import('../src/features/chat/GroupSettingsDrawer.tsx'),
  ]);

  const partners = makePartners();
  const conv = makeGroupConversation({
    cwd: '/repo/group-app',
    meta: { extraDirs: ['/repo/extra-one', '/repo/extra-two'] },
  });

  const webHtml = withMockTauriWindow(false, () =>
    renderToStaticMarkup(
      createElement(GroupSettingsDrawer, { open: true, docked: true, conversation: conv, partners, onClose: () => undefined }),
    ),
  );

  assert.equal(webHtml.includes('data-testid="group-settings-dedicated-cwd"'), false);
  assert.equal(webHtml.includes('/repo/group-app'), false);
  assert.equal(webHtml.includes('data-testid="group-settings-copy-cwd"'), false);
  assert.equal(webHtml.includes('data-testid="group-settings-cwd-input"'), false);
  assert.equal(webHtml.includes('data-testid="group-settings-save-cwd"'), false);
  assert.equal(webHtml.includes('data-testid="group-settings-pick-cwd"'), false);
  assert.equal(webHtml.includes('data-testid="group-settings-extra-dirs"'), true);
  assert.equal(webHtml.includes('title="/repo/extra-one"'), true);
  assert.equal(webHtml.includes('aria-label="移除关联目录 /repo/extra-one"'), true);
  assert.equal(webHtml.includes('title="/repo/extra-two"'), true);
  assert.equal(webHtml.includes('aria-label="移除关联目录 /repo/extra-two"'), true);
  assert.equal(webHtml.includes('data-testid="group-settings-add-dir-input"'), true);
  assert.equal(webHtml.includes('data-testid="group-settings-pick-extra-dir"'), true);
  assert.equal(webHtml.includes('>选择目录<'), true);
  assert.equal(webHtml.includes('data-testid="group-settings-add-dir-btn"'), true);
  assert.equal(webHtml.includes('修改关联项目目录会重置当前群聊活跃会话，并在下次唤醒时通过 --add-dir 挂载全部项目目录。'), true);

  const desktopHtml = withMockTauriWindow(true, () =>
    renderToStaticMarkup(
      createElement(GroupSettingsDrawer, { open: true, docked: true, conversation: conv, partners, onClose: () => undefined }),
    ),
  );
  assert.equal(desktopHtml.includes('data-testid="group-settings-dedicated-cwd"'), false);
  assert.equal(desktopHtml.includes('data-testid="group-settings-copy-cwd"'), false);
  assert.equal(desktopHtml.includes('data-testid="group-settings-cwd-input"'), false);
  assert.equal(desktopHtml.includes('data-testid="group-settings-pick-cwd"'), false);
  assert.equal(desktopHtml.includes('data-testid="group-settings-pick-extra-dir"'), true);
  assert.equal(desktopHtml.includes('>选择目录<'), true);

  for (const rel of ['src/features/chat/GroupWorkspaceDirsSection.tsx', 'src/features/chat/GroupSettingsDrawer.tsx']) {
    const src = fs.readFileSync(path.join(WEB_UI_ROOT, rel), 'utf8');
    for (const forbidden of ['<form', '<select', '<textarea', 'draggable', 'workflowStages', 'workflowEditor']) {
      assert.equal(src.includes(forbidden), false, `${rel} must not contain ${forbidden}`);
      assert.equal(desktopHtml.includes(forbidden), false, `rendered HTML must not contain ${forbidden}`);
    }
  }
});

test('HTTP client and daemonStore.updateGroupSettings send cwd/extraDirs via PATCH and reconcile state', async () => {
  const initial = makeGroupConversation({ meta: { distillModeManualOff: true } });
  const { server, patchPayloads } = startMultiCwdMockServer(initial);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  try {
    const client = createDaemonClient(baseUrl);
    const direct = await client.updateGroupSettings(initial.id, {
      cwd: '/repo/updated-primary',
      extraDirs: ['/repo/extra-alpha', '/repo/extra-beta'],
    });
    assert.equal(direct.cwd, '/repo/updated-primary');
    assert.deepEqual(direct.meta?.extraDirs, ['/repo/extra-alpha', '/repo/extra-beta']);

    await withIsolatedStorage(async () => {
      const store = createDaemonStore({
        initialBaseUrl: baseUrl,
        createClient: (url) => createDaemonClient(url),
        createEventSource: (url) => new IdleEventSource(url),
      });
      try {
        await store.bootstrap();
        await store.updateGroupSettings(initial.id, {
          cwd: '/repo/store-primary',
          extraDirs: ['/repo/extra-gamma'],
        });
        let conv = store.getState().conversations.find((c) => c.id === initial.id);
        assert.equal(conv?.cwd, '/repo/store-primary');
        assert.deepEqual(conv?.meta?.extraDirs, ['/repo/extra-gamma']);
        assert.equal(conv?.meta?.distillModeManualOff, true);

        await store.updateGroupSettings(initial.id, { extraDirs: [] });
        conv = store.getState().conversations.find((c) => c.id === initial.id);
        assert.equal(conv?.meta?.extraDirs, undefined);
        assert.equal(conv?.meta?.distillModeManualOff, true);
      } finally {
        store.disconnectSse();
      }
    });
  } finally {
    server.closeAllConnections?.();
    await new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())));
  }

  assert.equal(patchPayloads.length, 3);
  assert.deepEqual(patchPayloads[0], { cwd: '/repo/updated-primary', extraDirs: ['/repo/extra-alpha', '/repo/extra-beta'] });
  assert.deepEqual(patchPayloads[1], { cwd: '/repo/store-primary', extraDirs: ['/repo/extra-gamma'] });
  assert.deepEqual(patchPayloads[2], { extraDirs: [] });
});

test('daemonStore.updateGroupSettings local fallback trims cwd, deduplicates extraDirs, and deletes empty extraDirs key', async () => {
  const initial = makeGroupConversation({
    meta: { distillModeManualOff: true, customFlag: 'keep-me' },
  });
  const fallbackClient = {
    listConversations: async () => [initial],
    listPartners: async () => makePartners(),
    listThreads: async () => [],
    listMessages: async () => [],
    listTaskHandoffs: async () => [],
  } as unknown as DaemonApiClient;

  await withIsolatedStorage(async () => {
    const store = createDaemonStore({
      createClient: () => fallbackClient,
      createEventSource: (url) => new IdleEventSource(url),
    });
    await store.refreshConversations();

    await store.updateGroupSettings(initial.id, {
      cwd: '  /repo/fallback-main  ',
      extraDirs: [' /repo/extra-a ', '/repo/fallback-main', '/repo/extra-a', '', '/repo/extra-b'],
    });
    let conv = store.getState().conversations.find((c) => c.id === initial.id);
    assert.equal(conv?.cwd, '/repo/fallback-main');
    assert.deepEqual(conv?.meta?.extraDirs, ['/repo/extra-a', '/repo/extra-b']);
    assert.equal(conv?.meta?.distillModeManualOff, true);
    assert.equal(conv?.meta?.customFlag, 'keep-me');

    await store.updateGroupSettings(initial.id, { cwd: '/repo/extra-a' });
    conv = store.getState().conversations.find((c) => c.id === initial.id);
    assert.equal(conv?.cwd, '/repo/extra-a');
    assert.deepEqual(conv?.meta?.extraDirs, ['/repo/extra-b']);

    await store.updateGroupSettings(initial.id, { extraDirs: [] });
    conv = store.getState().conversations.find((c) => c.id === initial.id);
    assert.equal('extraDirs' in (conv?.meta ?? {}), false);
    assert.equal(conv?.meta?.distillModeManualOff, true);
    assert.equal(conv?.meta?.customFlag, 'keep-me');
  });
});

function countLines(text: string): number {
  const lines = text.split('\n');
  return text.endsWith('\n') ? lines.length - 1 : lines.length;
}

function calcCyclomaticComplexity(node: ts.Node): number {
  let cc = 1;
  const visit = (n: ts.Node): void => {
    if (
      ts.isIfStatement(n) || ts.isConditionalExpression(n) || ts.isWhileStatement(n) ||
      ts.isDoStatement(n) || ts.isForStatement(n) || ts.isForInStatement(n) || ts.isForOfStatement(n) ||
      ts.isCatchClause(n) || ts.isCaseClause(n)
    ) {
      cc += 1;
    } else if (
      ts.isBinaryExpression(n) &&
      (n.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken ||
        n.operatorToken.kind === ts.SyntaxKind.BarBarToken ||
        n.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken)
    ) {
      cc += 1;
    }
    ts.forEachChild(n, visit);
  };
  ts.forEachChild(node, visit);
  return cc;
}

test('T76 owned non-test files satisfy <= 500L, <= 50L/fn, CC <= 10, valid CSS tokens, and zero machine-specific paths', () => {
  const ownedTsFiles = [
    'src/types/phase7.ts',
    'src/types/index.ts',
    'src/store/daemonStoreGroupSettings.ts',
    'src/features/chat/GroupWorkspaceDirsSection.tsx',
    'src/features/chat/GroupSettingsDrawer.tsx',
  ];
  const forbiddenHomePrefix = `${path.sep}Users${path.sep}`;

  for (const rel of ownedTsFiles) {
    const abs = path.join(WEB_UI_ROOT, rel);
    const src = fs.readFileSync(abs, 'utf8');
    const lines = countLines(src);
    assert.ok(lines <= 500, `${rel} must be <= 500 lines (got ${lines})`);
    assert.equal(src.includes(forbiddenHomePrefix), false, `${rel} must not contain machine-specific path`);

    const sf = ts.createSourceFile(abs, src, ts.ScriptTarget.Latest, true, rel.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
    const checkNode = (n: ts.Node): void => {
      assert.equal(ts.isEnumDeclaration(n), false, `${rel} must not contain TypeScript enum (erasableSyntaxOnly)`);
      if (ts.isFunctionDeclaration(n) && n.body) {
        const start = sf.getLineAndCharacterOfPosition(n.getStart(sf)).line;
        const end = sf.getLineAndCharacterOfPosition(n.getEnd()).line;
        const fnLines = end - start + 1;
        const fnName = n.name?.text ?? '<anonymous>';
        assert.ok(fnLines <= 50, `${rel}:${fnName} must be <= 50 lines (got ${fnLines})`);
        const cc = calcCyclomaticComplexity(n);
        assert.ok(cc <= 10, `${rel}:${fnName} must have CC <= 10 (got ${cc})`);
      }
      ts.forEachChild(n, checkNode);
    };
    ts.forEachChild(sf, checkNode);
  }

  const cssRel = 'src/features/chat/groupSettings.css';
  const cssSrc = fs.readFileSync(path.join(WEB_UI_ROOT, cssRel), 'utf8');
  assert.ok(countLines(cssSrc) <= 500, `${cssRel} must be <= 500 lines`);
  assert.equal(cssSrc.includes(forbiddenHomePrefix), false, `${cssRel} must not contain machine-specific path`);

  const tokensSrc = fs.readFileSync(path.join(WEB_UI_ROOT, 'src/styles/tokens.css'), 'utf8');
  const definedTokens = new Set(Array.from(tokensSrc.matchAll(/(--[a-zA-Z0-9-]+)\s*:/g), (m) => m[1]));
  for (const match of cssSrc.matchAll(/var\((--[a-zA-Z0-9-]+)\)/g)) {
    const token = match[1];
    assert.ok(definedTokens.has(token), `${cssRel} references undefined CSS token ${token}`);
  }
});
