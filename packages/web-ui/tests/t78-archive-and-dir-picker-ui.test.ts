/**
 * Purpose: Unit, HTTP/auth, SSR render, and AST/CSS-token/line-budget tests for Track T78 Frontend.
 * Context: Verifies ArchivedConversationBar + ComposerBar archive gate, read-only dedicated group cwd + bound projects, desktopBridge.pickDirectory, workspaceDirClient, and DirectoryPickerModal.
 * Exports/Usage: Executed via `node --test packages/web-ui/tests/t78-archive-and-dir-picker-ui.test.ts`.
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
import { DaemonApiError } from '../src/api/daemonClient.ts';
import { listWorkspaceDirectories, type WorkspaceDirectoriesResult } from '../src/api/workspaceDirClient.ts';
import { serverProfilesStore } from '../src/store/serverProfilesStore.ts';
import type { ConversationRecord } from '../src/types/index.ts';
import { pickDirectory, type DesktopWindowLike } from '../src/utils/desktopBridge.ts';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const WEB_UI_ROOT = path.resolve(TEST_DIR, '..');

class IdleEventSource {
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

function makeConversation(id: string, archivedAt: string | null): ConversationRecord {
  return {
    id,
    kind: 'group',
    title: archivedAt ? '已归档群聊' : '活跃群聊',
    replyMode: 'lead',
    cwd: `/repo/${id}`,
    keepAlive: true,
    archivedAt,
    members: [
      { conversationId: id, partnerId: 'arch', harness: 'agy', role: 'lead', position: 0, lastSeenSeq: 0 },
    ],
    createdAt: '2026-12-09T04:00:00Z',
    updatedAt: '2026-12-09T04:00:00Z',
  };
}

function startComposerMockServer(convs: ConversationRecord[]) {
  const server = http.createServer((req, res) => {
    const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
    res.setHeader('Content-Type', 'application/json');
    if (req.method === 'GET' && pathname === '/api/health') {
      res.end(JSON.stringify({ ok: true, data: { ok: true, keepDaemonAlive: true, activeSessions: 0, latestSeq: 1, partnerCount: 0 } }));
      return;
    }
    if (req.method === 'GET' && pathname === '/api/conversations') {
      res.end(JSON.stringify({ ok: true, data: convs }));
      return;
    }
    if (req.method === 'GET' && (pathname === '/api/partners' || pathname === '/api/permissions/pending' || pathname === '/api/routines' || pathname.endsWith('/threads') || pathname.endsWith('/handoffs'))) {
      res.end(JSON.stringify({ ok: true, data: [] }));
      return;
    }
    if (req.method === 'GET' && pathname.endsWith('/messages')) {
      res.end(JSON.stringify({ ok: true, data: { messages: [], hasMore: false, oldestRowId: null, newestRowId: null } }));
      return;
    }
    res.statusCode = 404;
    res.end(JSON.stringify({ ok: false, error: { code: 'NOT_FOUND', message: 'Not found' } }));
  });
  return server;
}

test('Part A: ComposerBar renders ArchivedConversationBar on archived conversation and normal composer on active conversation', async () => {
  ensureTsxHooks();
  const archivedConv = makeConversation('conv-arch-1', '2026-12-09T04:30:00Z');
  const activeConv = makeConversation('conv-act-1', null);
  const server = startComposerMockServer([archivedConv, activeConv]);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const prevEsDesc = Object.getOwnPropertyDescriptor(globalThis, 'EventSource');
  Object.defineProperty(globalThis, 'EventSource', { value: IdleEventSource, configurable: true });

  try {
    const [{ createElement }, { renderToStaticMarkup }, { daemonStore }, { ComposerBar }] = await Promise.all([
      import('react'),
      import('react-dom/server'),
      import('../src/store/daemonStore.ts'),
      import('../src/features/composer/ComposerBar.tsx'),
    ]);

    await daemonStore.setDaemonBaseUrl(baseUrl);
    try {
      const archivedHtml = renderToStaticMarkup(createElement(ComposerBar, { conversationId: archivedConv.id, threadId: null }));
      assert.equal(archivedHtml.includes('data-testid="archived-conversation-banner"'), true);
      assert.equal(archivedHtml.includes('该会话已归档（只读）'), true);
      assert.equal(archivedHtml.includes('data-testid="unarchive-conversation-btn"'), true);
      assert.equal(archivedHtml.includes('取消归档并继续'), true);
      assert.equal(archivedHtml.includes('mbot-composer-box'), false);

      const activeHtml = renderToStaticMarkup(createElement(ComposerBar, { conversationId: activeConv.id, threadId: null }));
      assert.equal(activeHtml.includes('data-testid="archived-conversation-banner"'), false);
      assert.equal(activeHtml.includes('mbot-composer-box'), true);
    } finally {
      daemonStore.disconnectSse();
    }
  } finally {
    if (prevEsDesc) Object.defineProperty(globalThis, 'EventSource', prevEsDesc);
    else Reflect.deleteProperty(globalThis, 'EventSource');
    server.closeAllConnections?.();
    await new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())));
  }
});

test('Part B: GroupWorkspaceDirsSection renders read-only dedicated cwd + copy and bound project picker in both Desktop and Web modes', async () => {
  ensureTsxHooks();
  const [{ createElement }, { renderToStaticMarkup }, { GroupWorkspaceDirsSection }] = await Promise.all([
    import('react'),
    import('react-dom/server'),
    import('../src/features/chat/GroupWorkspaceDirsSection.tsx'),
  ]);

  const commonProps = {
    conversationId: 'conv-grp-1',
    cwd: '/data/mbot/groups/conv-grp-1',
    extraDirs: ['/workspace/project-a'],
    copiedCwd: false,
    onCopyCwd: () => undefined,
    onSaveExtraDirs: () => undefined,
  };

  for (const isDesktop of [false, true]) {
    const html = renderToStaticMarkup(createElement(GroupWorkspaceDirsSection, { ...commonProps, isDesktop }));
    assert.equal(html.includes('群专属目录（主目录）'), true);
    assert.equal(html.includes('data-testid="group-settings-dedicated-cwd"'), true);
    assert.equal(html.includes('/data/mbot/groups/conv-grp-1'), true);
    assert.equal(html.includes('data-testid="group-settings-copy-cwd"'), true);
    assert.equal(html.includes('存放群记忆、临时文件与附件，不污染项目仓库'), true);
    assert.equal(html.includes('data-testid="group-settings-cwd-input"'), false);
    assert.equal(html.includes('data-testid="group-settings-save-cwd"'), false);
    assert.equal(html.includes('data-testid="group-settings-pick-cwd"'), false);
    assert.equal(html.includes('关联项目目录（--add-dir）'), true);
    assert.equal(html.includes('aria-label="移除关联目录 /workspace/project-a"'), true);
    assert.equal(html.includes('data-testid="group-settings-pick-extra-dir"'), true);
    assert.equal(html.includes('data-testid="group-settings-add-dir-input"'), true);
    assert.equal(html.includes('data-testid="group-settings-add-dir-btn"'), true);
  }
});

test('Part C: pickDirectory invokes pick_directory with optional defaultPath and returns null when absent', async () => {
  const calls: Array<{ command: string; args?: Record<string, unknown> }> = [];
  const win: DesktopWindowLike = {
    __TAURI__: {
      core: {
        invoke: async <T>(command: string, args?: Record<string, unknown>) => {
          calls.push({ command, args });
          return '/picked/project' as T;
        },
      },
    },
  };

  assert.equal(await pickDirectory(undefined, {}), null);
  assert.equal(await pickDirectory(undefined, win), '/picked/project');
  assert.equal(await pickDirectory('  /workspace/seed  ', win), '/picked/project');
  assert.deepEqual(calls, [
    { command: 'pick_directory', args: {} },
    { command: 'pick_directory', args: { defaultPath: '/workspace/seed' } },
  ]);
});

test('Part C: listWorkspaceDirectories encodes query params, sends Bearer auth for active remote server, and surfaces DaemonApiError', async () => {
  const seenRequests: Array<{ url: string; auth: string | null }> = [];
  const samplePayload: WorkspaceDirectoriesResult = {
    path: '/srv/projects',
    parentPath: '/srv',
    homePath: '/srv',
    directories: [{ name: 'alpha', path: '/srv/projects/alpha' }],
    truncated: false,
    recentDirs: ['/srv/projects/alpha'],
  };

  const server = http.createServer((req, res) => {
    seenRequests.push({
      url: req.url ?? '',
      auth: typeof req.headers.authorization === 'string' ? req.headers.authorization : null,
    });
    const parsed = new URL(req.url ?? '/', 'http://127.0.0.1');
    res.setHeader('Content-Type', 'application/json');
    if (parsed.pathname !== '/api/workspace/directories') {
      res.statusCode = 404;
      res.end(JSON.stringify({ ok: false, error: { code: 'NOT_FOUND', message: 'Route not found' } }));
      return;
    }
    if (parsed.searchParams.get('path') === '/missing/dir') {
      res.statusCode = 404;
      res.end(JSON.stringify({ ok: false, error: { code: 'DIR_NOT_FOUND', message: 'Directory not found' } }));
      return;
    }
    if (parsed.searchParams.get('path') === '/bad/file') {
      res.statusCode = 400;
      res.end(JSON.stringify({ ok: false, error: { code: 'NOT_A_DIRECTORY', message: 'Path is not a directory' } }));
      return;
    }
    res.end(JSON.stringify({ ok: true, data: samplePayload }));
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  serverProfilesStore.reset();
  const profile = serverProfilesStore.addProfile({
    name: 'Remote Test',
    url: baseUrl,
    password: 'secret-pass-t78',
  });
  serverProfilesStore.setActiveServerId(profile.id);

  try {
    const result = await listWorkspaceDirectories(baseUrl, { path: '/srv/projects', includeHidden: true });
    assert.deepEqual(result, samplePayload);
    assert.equal(seenRequests[0]?.url, '/api/workspace/directories?path=%2Fsrv%2Fprojects&includeHidden=1');
    assert.equal(seenRequests[0]?.auth, 'Bearer secret-pass-t78');

    await assert.rejects(
      () => listWorkspaceDirectories(baseUrl, { path: '/missing/dir' }),
      (err: unknown) => err instanceof DaemonApiError && err.status === 404 && err.code === 'DIR_NOT_FOUND',
    );
    await assert.rejects(
      () => listWorkspaceDirectories(baseUrl, { path: '/bad/file' }),
      (err: unknown) => err instanceof DaemonApiError && err.status === 400 && err.code === 'NOT_A_DIRECTORY',
    );
  } finally {
    serverProfilesStore.reset();
    server.closeAllConnections?.();
    await new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())));
  }
});

test('Part C: DirectoryPickerModal SSR renders current path, recentDirs chips, subdirectory entries, parent button, and confirm CTA', async () => {
  ensureTsxHooks();
  const [{ createElement }, { renderToStaticMarkup }, { DirectoryPickerModal }] = await Promise.all([
    import('react'),
    import('react-dom/server'),
    import('../src/features/chat/DirectoryPickerModal.tsx'),
  ]);

  const snapshot: WorkspaceDirectoriesResult = {
    path: '/workspace/monorepo',
    parentPath: '/workspace',
    homePath: '/home/dev',
    directories: [
      { name: 'packages', path: '/workspace/monorepo/packages' },
      { name: 'apps', path: '/workspace/monorepo/apps' },
    ],
    truncated: false,
    recentDirs: ['/workspace/monorepo', '/workspace/other-repo'],
  };

  const html = renderToStaticMarkup(
    createElement(DirectoryPickerModal, {
      open: true,
      initialData: snapshot,
      onClose: () => undefined,
      onSelect: () => undefined,
    }),
  );

  assert.equal(html.includes('data-testid="dir-picker-path-input"'), true);
  assert.equal(html.includes('data-testid="dir-picker-parent-btn"'), true);
  assert.equal(html.includes('返回上级'), true);
  assert.equal(html.includes('data-testid="dir-picker-home-btn"'), true);
  assert.equal(html.includes('data-testid="dir-picker-current-path"'), true);
  assert.equal(html.includes('/workspace/monorepo'), true);
  assert.equal(html.includes('data-testid="dir-picker-recent-dirs"'), true);
  assert.equal(html.includes('常用目录'), true);
  assert.equal(html.includes('/workspace/other-repo'), true);
  assert.equal(html.includes('data-testid="dir-picker-list"'), true);
  assert.equal(html.includes('data-testid="dir-picker-entry"'), true);
  assert.equal(html.includes('packages'), true);
  assert.equal(html.includes('apps'), true);
  assert.equal(html.includes('data-testid="dir-picker-confirm-btn"'), true);
  assert.equal(html.includes('选择当前目录'), true);

  const emptyRootHtml = renderToStaticMarkup(
    createElement(DirectoryPickerModal, {
      open: true,
      initialData: { ...snapshot, path: '/', parentPath: null, directories: [], recentDirs: [] },
      onClose: () => undefined,
      onSelect: () => undefined,
    }),
  );
  assert.equal(emptyRootHtml.includes('当前目录下没有子目录'), true);
  assert.match(emptyRootHtml, /disabled=""[^>]*data-testid="dir-picker-parent-btn"|data-testid="dir-picker-parent-btn"[^>]*disabled=""/);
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

test('T78 owned non-test files satisfy <= 500L, <= 50L/fn, CC <= 10, erasableSyntaxOnly, valid CSS tokens, and zero /Users/ paths', () => {
  const ownedCodeFiles = [
    'src/utils/desktopBridge.ts',
    'src/api/workspaceDirClient.ts',
    'src/features/composer/ArchivedConversationBar.tsx',
    'src/features/composer/ComposerBar.tsx',
    'src/features/chat/DirectoryPickerModal.tsx',
    'src/features/chat/GroupWorkspaceDirsSection.tsx',
    'src/features/chat/GroupSettingsDrawer.tsx',
  ];
  const ownedCssFiles = [
    'src/features/composer/archivedConversationBar.css',
    'src/features/chat/directoryPicker.css',
    'src/features/chat/groupSettings.css',
  ];
  const forbiddenHomePrefix = `${path.sep}Users${path.sep}`;

  for (const rel of ownedCodeFiles) {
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

  const tokensSrc = fs.readFileSync(path.join(WEB_UI_ROOT, 'src/styles/tokens.css'), 'utf8');
  const definedTokens = new Set(Array.from(tokensSrc.matchAll(/(--[a-zA-Z0-9-]+)\s*:/g), (m) => m[1]));
  for (const cssRel of ownedCssFiles) {
    const cssSrc = fs.readFileSync(path.join(WEB_UI_ROOT, cssRel), 'utf8');
    assert.ok(countLines(cssSrc) <= 500, `${cssRel} must be <= 500 lines`);
    assert.equal(cssSrc.includes(forbiddenHomePrefix), false, `${cssRel} must not contain machine-specific path`);
    for (const match of cssSrc.matchAll(/var\((--[a-zA-Z0-9-]+)\)/g)) {
      const token = match[1];
      assert.ok(definedTokens.has(token), `${cssRel} references undefined CSS token ${token}`);
    }
  }
});
