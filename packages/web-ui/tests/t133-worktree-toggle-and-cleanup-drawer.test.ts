/**
 * Purpose: Verification suite for Track T133 (worktreeClient, worktreePanelModel, WorktreeCleanupDrawer, WorkspaceHubPane integration, and budgets).
 * Context: Runs under Node >= 22.18 native type stripping with TSX registerHooks, mock fetch, mock storage, and react-dom/server.
 * Exports/Usage: Executed via `node --test packages/web-ui/tests/t133-worktree-toggle-and-cleanup-drawer.test.ts`.
 * Prerequisites: node:test, node:assert/strict, node:fs, node:module, node:path, node:url, typescript, react, react-dom/server.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { DaemonApiError } from '../src/api/daemonClient.ts';
import {
  createWorkspaceWorktree,
  listWorkspaceWorktrees,
  pruneWorkspaceWorktrees,
  removeWorkspaceWorktree,
  type ManagedWorktreeInfo,
  type WorktreeListSnapshot,
} from '../src/api/worktreeClient.ts';
import {
  WORKTREE_ISOLATION_STORAGE_KEY,
  formatShortWorktreePath,
  formatWorktreeBranchBadge,
  partitionManagedWorktrees,
  readWorktreeIsolationPreference,
  summarizeWorktreeCleanupStatus,
  writeWorktreeIsolationPreference,
  type StorageLike,
} from '../src/features/workspace-hub/worktreePanelModel.ts';
import {
  openWorkspaceHub,
  resetWorkspaceHubState,
} from '../src/features/workspace-hub/workspaceHubStore.ts';
import { daemonStore } from '../src/store/daemonStore.ts';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const WEB_UI_ROOT = path.resolve(TEST_DIR, '..');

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

function makeSnapshot(): WorktreeListSnapshot {
  return {
    repoRoot: '/srv/repos/demo',
    worktrees: [
      {
        path: '/srv/repos/demo',
        head: 'abc1234567890',
        branch: 'main',
        isMain: true,
        isBare: false,
        isDetached: false,
        isDirty: false,
        isOrphanPreparing: false,
      },
      {
        path: '/srv/repos/.mbot-worktrees/demo/fix-auth-a1b2c3',
        head: 'def9876543210',
        branch: 'fix-auth-a1b2c3',
        isMain: false,
        isBare: false,
        isDetached: false,
        isDirty: true,
        isOrphanPreparing: false,
      },
      {
        path: '/srv/repos/.mbot-worktrees/demo/clean-task-001122',
        head: '1122334455667',
        branch: null,
        isMain: false,
        isBare: false,
        isDetached: true,
        isDirty: false,
        isOrphanPreparing: true,
        ownerPid: 999999,
        ownerAlive: false,
      },
    ],
    orphanPreparing: [
      {
        markerPath: '/srv/repos/.mbot-worktrees/demo/stale-one.mbot-preparing',
        worktreePath: '/srv/repos/.mbot-worktrees/demo/stale-one',
        ownerPid: 88888,
        createdAt: '2026-12-12T10:00:00.000Z',
        ownerAlive: false,
        isOrphan: true,
      },
      {
        markerPath: '/srv/repos/.mbot-worktrees/demo/clean-task-001122.mbot-preparing',
        worktreePath: '/srv/repos/.mbot-worktrees/demo/clean-task-001122',
        ownerPid: 999999,
        createdAt: '2026-12-12T11:00:00.000Z',
        ownerAlive: false,
        isOrphan: true,
      },
    ],
    preparingMarkers: [],
  };
}

function createMemoryStorage(): StorageLike & { store: Map<string, string> } {
  const store = new Map<string, string>();
  return {
    store,
    getItem: (key) => store.get(key) ?? null,
    setItem: (key, value) => { store.set(key, value); },
  };
}

test('Suite 1: worktreeClient calls T127 REST routes with credentials and maps 409 DIRTY_WORKTREE cleanly', async () => {
  const calls: Array<{ url: string; method: string; credentials?: RequestCredentials; body?: unknown }> = [];
  const snap = makeSnapshot();

  const mockFetch: typeof globalThis.fetch = async (input, init) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
    calls.push({ url, method, credentials: init?.credentials, body });

    if (method === 'GET' && url.includes('/api/workspaces/worktrees')) {
      return new Response(JSON.stringify({ ok: true, data: snap }), { status: 200 });
    }
    if (method === 'POST' && url.endsWith('/api/workspaces/worktrees')) {
      const created: ManagedWorktreeInfo = {
        path: '/srv/repos/.mbot-worktrees/demo/feat-ui',
        head: '7778889990001',
        branch: body.branchName ?? 'feat-ui-123456',
        isMain: false,
        isBare: false,
        isDetached: false,
        isDirty: false,
        isOrphanPreparing: false,
      };
      return new Response(JSON.stringify({ ok: true, data: created }), { status: 201 });
    }
    if (method === 'POST' && url.endsWith('/api/workspaces/worktrees/prune')) {
      return new Response(JSON.stringify({
        ok: true,
        data: {
          ok: true,
          repoRoot: '/srv/repos/demo',
          reclaimed: ['/srv/repos/.mbot-worktrees/demo/stale-one'],
          preserved: [],
          pruned: true,
        },
      }), { status: 200 });
    }
    if (method === 'DELETE' && url.endsWith('/api/workspaces/worktrees')) {
      if (!body.force) {
        return new Response(JSON.stringify({
          ok: false,
          error: { code: 'DIRTY_WORKTREE', message: 'Refusing to remove dirty worktree without force' },
          data: { ok: false, reason: 'dirty_worktree', error: 'Refusing to remove dirty worktree without force' },
        }), { status: 409 });
      }
      return new Response(JSON.stringify({ ok: true, data: { ok: true, path: body.worktreePath } }), { status: 200 });
    }
    return new Response('not json', { status: 500 });
  };

  const listed = await listWorkspaceWorktrees('http://127.0.0.1:4310/', '/srv/repos/demo', mockFetch);
  assert.equal(listed.repoRoot, '/srv/repos/demo');
  assert.equal(listed.worktrees.length, 3);
  assert.equal(calls[0]?.url, 'http://127.0.0.1:4310/api/workspaces/worktrees?cwd=%2Fsrv%2Frepos%2Fdemo');
  assert.equal(calls[0]?.credentials, 'include');

  const created = await createWorkspaceWorktree('http://127.0.0.1:4310', { cwd: '/srv/repos/demo', taskLabel: 'feat-ui', branchName: 'feat/ui' }, mockFetch);
  assert.equal(created.branch, 'feat/ui');
  assert.equal(calls[1]?.method, 'POST');
  assert.equal(calls[1]?.credentials, 'include');

  const pruned = await pruneWorkspaceWorktrees('http://127.0.0.1:4310', '/srv/repos/demo', mockFetch);
  assert.deepEqual(pruned.reclaimed, ['/srv/repos/.mbot-worktrees/demo/stale-one']);
  assert.equal(calls[2]?.url, 'http://127.0.0.1:4310/api/workspaces/worktrees/prune');

  await assert.rejects(
    () => removeWorkspaceWorktree('http://127.0.0.1:4310', { cwd: '/srv/repos/demo', worktreePath: '/srv/repos/.mbot-worktrees/demo/fix-auth-a1b2c3' }, mockFetch),
    (err: unknown) => err instanceof DaemonApiError && err.status === 409 && err.code === 'DIRTY_WORKTREE',
  );

  const forced = await removeWorkspaceWorktree(
    'http://127.0.0.1:4310',
    { cwd: '/srv/repos/demo', worktreePath: '/srv/repos/.mbot-worktrees/demo/fix-auth-a1b2c3', force: true },
    mockFetch,
  );
  assert.equal(forced.ok, true);
  assert.equal(calls[4]?.method, 'DELETE');
});

test('Suite 2: worktreePanelModel handles preference persistence, partitioning, badges, and status summaries', () => {
  assert.equal(WORKTREE_ISOLATION_STORAGE_KEY, 'mbot.workspace.autoIsolateWorktree');
  const storage = createMemoryStorage();
  assert.equal(readWorktreeIsolationPreference(storage), false);
  assert.equal(writeWorktreeIsolationPreference(true, storage), true);
  assert.equal(storage.store.get(WORKTREE_ISOLATION_STORAGE_KEY), 'true');
  assert.equal(readWorktreeIsolationPreference(storage), true);
  assert.equal(writeWorktreeIsolationPreference(false, storage), false);
  assert.equal(readWorktreeIsolationPreference(storage), false);

  const brokenStorage: StorageLike = {
    getItem: () => { throw new Error('denied'); },
    setItem: () => { throw new Error('quota'); },
  };
  assert.equal(readWorktreeIsolationPreference(brokenStorage), false);
  assert.equal(writeWorktreeIsolationPreference(true, brokenStorage), true);

  const snap = makeSnapshot();
  const partitioned = partitionManagedWorktrees(snap.worktrees);
  assert.equal(partitioned.main?.path, '/srv/repos/demo');
  assert.equal(partitioned.isolated.length, 2);
  assert.equal(partitioned.dirtyCount, 1);

  assert.equal(formatWorktreeBranchBadge(snap.worktrees[0]), 'main');
  assert.equal(formatWorktreeBranchBadge(snap.worktrees[2]), 'detached@1122334');
  assert.equal(formatWorktreeBranchBadge({ ...snap.worktrees[0], isBare: true }), 'bare');
  assert.equal(formatShortWorktreePath('/srv/repos/demo', '/srv/repos/demo'), 'demo');
  assert.equal(formatShortWorktreePath('/srv/repos/.mbot-worktrees/demo/fix-auth-a1b2c3', '/srv/repos/demo'), '…/demo/fix-auth-a1b2c3');

  const emptySummary = summarizeWorktreeCleanupStatus(null);
  assert.equal(emptySummary.hasOrphans, false);
  assert.equal(emptySummary.orphanCount, 0);

  const populatedSummary = summarizeWorktreeCleanupStatus(snap);
  assert.equal(populatedSummary.totalCount, 3);
  assert.equal(populatedSummary.isolatedCount, 2);
  assert.equal(populatedSummary.dirtyCount, 1);
  assert.equal(populatedSummary.orphanCount, 2);
  assert.equal(populatedSummary.hasOrphans, true);
  assert.match(populatedSummary.summaryText, /2 个隔离 Worktree/);
  assert.match(populatedSummary.summaryText, /2 个待清理孤儿/);
});

test('Suite 3: WorktreeCleanupDrawer renders toggle, create bar, orphan prune bar, protected main & isolated rows, and WorkspaceHubPane button', async () => {
  ensureTsxHooks();
  const [{ createElement }, { renderToStaticMarkup }, { WorktreeCleanupDrawer }, { WorkspaceHubPane }] = await Promise.all([
    import('react'),
    import('react-dom/server'),
    import('../src/features/workspace-hub/WorktreeCleanupDrawer.tsx'),
    import('../src/features/workspace-hub/WorkspaceHubPane.tsx'),
  ]);

  const snap = makeSnapshot();
  const drawerHtml = renderToStaticMarkup(createElement(WorktreeCleanupDrawer, {
    open: true,
    cwd: '/srv/repos/demo',
    baseUrl: 'http://127.0.0.1:4310',
    initialSnapshot: snap,
    onClose: () => undefined,
  }));

  assert.ok(drawerHtml.includes('data-testid="worktree-cleanup-drawer"'));
  assert.ok(drawerHtml.includes('data-testid="worktree-isolation-toggle"'));
  assert.ok(drawerHtml.includes('新任务默认启用 Git Worktree 隔离'));
  assert.ok(drawerHtml.includes('data-testid="worktree-task-label-input"'));
  assert.ok(drawerHtml.includes('data-testid="worktree-branch-input"'));
  assert.ok(drawerHtml.includes('data-testid="worktree-create-btn"'));
  assert.ok(drawerHtml.includes('创建隔离 Worktree'));
  assert.ok(drawerHtml.includes('data-testid="worktree-orphan-count"'));
  assert.ok(drawerHtml.includes('2 个孤儿'));
  assert.ok(drawerHtml.includes('data-testid="worktree-prune-orphans-btn"'));
  assert.ok(drawerHtml.includes('清理孤儿 Worktree'));
  assert.ok(drawerHtml.includes('data-testid="worktree-main-row"'));
  assert.ok(drawerHtml.includes('主工作区（受保护）'));

  // Main row must NOT contain a delete button; only the 2 isolated rows should have delete buttons.
  const mainRowSection = drawerHtml.split('data-testid="worktree-main-row"')[1]?.split('隔离 Worktree 列表')[0] ?? '';
  assert.equal(mainRowSection.includes('data-testid="worktree-delete-btn"'), false);
  const deleteMatches = drawerHtml.match(/data-testid="worktree-delete-btn"/g) ?? [];
  assert.equal(deleteMatches.length, 2);
  assert.ok(drawerHtml.includes('fix-auth-a1b2c3'));
  assert.ok(drawerHtml.includes('有未提交改动'));
  assert.ok(drawerHtml.includes('detached@1122334'));
  assert.ok(drawerHtml.includes('孤儿残留'));

  // Closed drawer renders empty
  const closedHtml = renderToStaticMarkup(createElement(WorktreeCleanupDrawer, {
    open: false,
    cwd: '/srv/repos/demo',
    onClose: () => undefined,
  }));
  assert.equal(closedHtml, '');

  // WorkspaceHubPane renders GitBranch button with exact testid and label
  resetWorkspaceHubState();
  openWorkspaceHub('files');
  const hubHtml = renderToStaticMarkup(createElement(WorkspaceHubPane, {
    conversationId: daemonStore.getState().activeConversationId ?? null,
  }));
  assert.ok(hubHtml.includes('data-testid="workspace-hub-pane"'));
  assert.ok(hubHtml.includes('data-testid="workspace-hub-worktree-btn"'));
  assert.ok(hubHtml.includes('Worktree 隔离与清理'));
  resetWorkspaceHubState();
});

test('Suite 4: WorktreeCleanupDrawer triggers 409 DIRTY_WORKTREE confirmation strip when state enters forceConfirmPath', async () => {
  ensureTsxHooks();
  const [reactMod, { renderToStaticMarkup }, { WorktreeCleanupDrawer }] = await Promise.all([
    import('react'),
    import('react-dom/server'),
    import('../src/features/workspace-hub/WorktreeCleanupDrawer.tsx'),
  ]);
  const internals = (reactMod as unknown as Record<string, { H?: unknown } | undefined>)[
    '__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE'
  ];
  assert.ok(internals, 'Expected React 19 internals dispatcher');
  const snap = makeSnapshot();
  const dirtyPath = snap.worktrees[1].path;
  const prevH = internals.H;
  let stateCall = 0;
  // Dispatcher intercepts WorktreeCleanupDrawer's useState hooks in order:
  // 0:snapshot, 1:loading, 2:busy, 3:feedback, 4:forceConfirmPath, 5:autoIsolate, 6:taskLabel, 7:branchName
  const stateValues: unknown[] = [snap, false, false, { tone: 'warn', text: 'Worktree 存在未提交改动' }, dirtyPath, true, '', ''];
  internals.H = {
    useId: () => 't133-drawer-id',
    useState: (init: unknown) => {
      const idx = stateCall++;
      const val = idx < stateValues.length ? stateValues[idx] : (typeof init === 'function' ? (init as () => unknown)() : init);
      return [val, () => undefined];
    },
    useCallback: (fn: unknown) => fn,
    useEffect: () => undefined,
  };
  let html = '';
  try {
    const renderedTree = WorktreeCleanupDrawer({
      open: true,
      cwd: '/srv/repos/demo',
      initialSnapshot: snap,
      onClose: () => undefined,
    });
    html = renderToStaticMarkup(renderedTree);
  } finally {
    internals.H = prevH;
  }
  assert.ok(html.includes('data-testid="worktree-force-confirm"'));
  assert.ok(html.includes('data-testid="worktree-force-confirm-btn"'));
  assert.ok(html.includes('data-testid="worktree-force-cancel-btn"'));
  assert.ok(html.includes('aria-checked="true"'));
});

function computeFunctionCc(fnNode: ts.FunctionLikeDeclarationBase): number {
  let cc = 1;
  const walk = (n: ts.Node): void => {
    if (
      ts.isIfStatement(n) || ts.isForStatement(n) || ts.isForOfStatement(n) || ts.isForInStatement(n)
      || ts.isWhileStatement(n) || ts.isDoStatement(n) || ts.isCaseClause(n) || ts.isCatchClause(n)
      || ts.isConditionalExpression(n)
    ) cc++;
    else if (ts.isBinaryExpression(n)) {
      const k = n.operatorToken.kind;
      if (k === ts.SyntaxKind.AmpersandAmpersandToken || k === ts.SyntaxKind.BarBarToken || k === ts.SyntaxKind.QuestionQuestionToken) cc++;
    }
    ts.forEachChild(n, (child) => { if (!ts.isFunctionLike(child) || child === fnNode) walk(child); });
  };
  if (fnNode.body) walk(fnNode.body);
  return cc;
}

test('Suite 5: T133 owned files obey line budgets, function <= 50L, CC <= 10, erasableSyntaxOnly, and D7', () => {
  const budgets: Array<[string, number]> = [
    ['src/api/worktreeClient.ts', 160],
    ['src/features/workspace-hub/worktreePanelModel.ts', 150],
    ['src/features/workspace-hub/WorktreeCleanupDrawer.tsx', 280],
    ['src/features/workspace-hub/WorkspaceHubPane.tsx', 420],
  ];
  for (const [rel, maxLines] of budgets) {
    const content = fs.readFileSync(path.join(WEB_UI_ROOT, rel), 'utf8');
    const lines = content.split('\n').length;
    assert.ok(lines <= maxLines, `${rel} has ${lines} lines (> ${maxLines})`);
    assert.equal(/\/Users\//.test(content), false, `${rel} contains forbidden /Users/ path`);
    const sf = ts.createSourceFile(rel, content, ts.ScriptTarget.Latest, true);
    const visit = (node: ts.Node): void => {
      if (ts.isEnumDeclaration(node)) assert.fail(`${rel} uses forbidden TypeScript enum`);
      if (ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node) || ts.isArrowFunction(node)) {
        const startLine = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line;
        const endLine = sf.getLineAndCharacterOfPosition(node.getEnd()).line;
        const fnLines = endLine - startLine + 1;
        assert.ok(fnLines <= 50, `${rel} has function spanning ${fnLines} lines (> 50) at line ${startLine + 1}`);
        const cc = computeFunctionCc(node);
        assert.ok(cc <= 10, `${rel} has function with CC=${cc} (> 10) at line ${startLine + 1}`);
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
});
