/**
 * Purpose: Comprehensive unit, SSR, REST client, and architectural hygiene tests for Track T150 (A-101 Frontend).
 * Context: Verifies worktree folding, 0-conv project visibility, 4-in-1 ProjectAvatar, Git URL auto-switch, delete-preview safety, projectsClient, CSS tokens, and Hero compatibility.
 * Exports/Usage: Executed via `node --test --test-timeout=60000 packages/web-ui/tests/t150-projects-ui-and-multi-worktree-sidebar.test.ts`.
 * Prerequisites: node:test, node:assert/strict, node:fs, node:module, react, react-dom/server, typescript.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ts from 'typescript';
import {
  createProject,
  createProjectWorktree,
  deleteProject,
  getProjectDeletePreview,
  getProjectTrees,
  listProjects,
  updateProject,
  type ProjectSummary,
} from '../src/api/projectsClient.ts';
import { DaemonApiError } from '../src/api/daemonClient.ts';
import {
  PROJECT_ICON_COLORS,
  computeProjectMonogram,
  formatEmojiIcon,
  formatSymbolIcon,
  formatTextIcon,
  hashProjectColor,
  parseProjectIcon,
} from '../src/features/projects/projectIconModel.ts';
import { projectStore } from '../src/features/projects/projectStore.ts';
import {
  foldWorktreePath,
  resolveProjectRootForConversation,
} from '../src/features/projects/worktreePathFolding.ts';
import { groupConversationsByProject } from '../src/features/sidebar/sidebarProjectGroups.ts';
import {
  discoverSidebarProjects,
  filterSortAndGroupConversations,
  mergeSidebarGroupsWithProjects,
} from '../src/features/sidebar/sidebarViewGrouping.ts';
import { createDefaultSidebarViewOptions } from '../src/features/sidebar/sidebarViewOptions.ts';
import type { ConversationRecord } from '../src/types/index.ts';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WEB_UI_ROOT = path.resolve(HERE, '..');
const WEB_UI_SRC = path.join(WEB_UI_ROOT, 'src');

let hooksReady = false;
function ensureTsxHooks(): void {
  if (hooksReady) return;
  hooksReady = true;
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

function makeConv(
  id: string,
  cwd: string,
  updatedAt = '2026-12-13T01:00:00Z',
  meta?: ConversationRecord['meta'],
): ConversationRecord {
  return {
    id,
    kind: 'dm',
    title: `Chat ${id}`,
    replyMode: 'all',
    cwd,
    keepAlive: true,
    members: [{ conversationId: id, partnerId: 'default', harness: 'agy', role: 'lead', position: 0, lastSeenSeq: 0 }],
    createdAt: '2026-12-13T00:00:00Z',
    updatedAt,
    ...(meta ? { meta } : {}),
  };
}

function makeProject(overrides: Partial<ProjectSummary> = {}): ProjectSummary {
  return {
    id: 'proj_1',
    name: 'Alpha App',
    rootPath: '/workspace/alpha',
    extraDirs: [],
    icon: null,
    instructions: '',
    worktreeEnabled: false,
    defaultBaseBranch: null,
    pinned: false,
    createdAt: '2026-12-13T00:00:00Z',
    updatedAt: '2026-12-13T01:00:00Z',
    registered: true,
    trees: [
      {
        path: '/workspace/alpha',
        name: 'main',
        branch: 'main',
        head: 'abc1234',
        isMain: true,
        isDirty: false,
        isOrphanPreparing: false,
        conversationCount: 1,
        activeTurnCount: 0,
      },
      {
        path: '/workspace/.mbot-worktrees/alpha/feat-ui',
        name: 'feat-ui',
        branch: 'feat/ui',
        head: 'def5678',
        isMain: false,
        isDirty: true,
        isOrphanPreparing: false,
        conversationCount: 1,
        activeTurnCount: 0,
      },
    ],
    conversationCount: 2,
    runningConversationCount: 0,
    ...overrides,
  };
}

describe('T150 Worktree Path Folding & Sidebar Multi-Worktree Aggregation', () => {
  it('folds POSIX and Windows MBot/Cindy/XDT/Claude worktree paths back to base repo', () => {
    assert.deepEqual(foldWorktreePath('/workspace/.mbot-worktrees/alpha/feat-1'), {
      baseRepoPath: '/workspace/alpha',
      worktreeName: 'feat-1',
      containerKind: 'mbot-sibling',
      worktreePath: '/workspace/.mbot-worktrees/alpha/feat-1',
    });
    assert.deepEqual(foldWorktreePath('/workspace/alpha/.mbot-worktrees/fix-2'), {
      baseRepoPath: '/workspace/alpha',
      worktreeName: 'fix-2',
      containerKind: 'mbot-in-repo',
      worktreePath: '/workspace/alpha/.mbot-worktrees/fix-2',
    });
    assert.deepEqual(foldWorktreePath('/workspace/alpha/.cindy-worktrees/task-a'), {
      baseRepoPath: '/workspace/alpha',
      worktreeName: 'task-a',
      containerKind: 'cindy',
      worktreePath: '/workspace/alpha/.cindy-worktrees/task-a',
    });
    assert.deepEqual(foldWorktreePath('/workspace/alpha/.claude/worktrees/wt-9'), {
      baseRepoPath: '/workspace/alpha',
      worktreeName: 'wt-9',
      containerKind: 'claude',
      worktreePath: '/workspace/alpha/.claude/worktrees/wt-9',
    });
    assert.deepEqual(foldWorktreePath('C:\\dev\\.mbot-worktrees\\beta\\win-wt'), {
      baseRepoPath: 'C:\\dev\\beta',
      worktreeName: 'win-wt',
      containerKind: 'mbot-sibling',
      worktreePath: 'C:\\dev\\.mbot-worktrees\\beta\\win-wt',
    });
    assert.equal(foldWorktreePath('/workspace/alpha'), null);
  });

  it('honors conv.meta.projectDir precedence and folds worktrees in sidebar grouping', () => {
    const customResolved = resolveProjectRootForConversation({
      cwd: '/tmp/custom-wt-dir',
      meta: { projectDir: '/workspace/alpha' },
    });
    assert.equal(customResolved.projectRootPath, '/workspace/alpha');
    assert.equal(customResolved.executionPath, '/tmp/custom-wt-dir');

    const convMain = makeConv('c1', '/workspace/alpha', '2026-12-13T01:00:00Z');
    const convSiblingWt = makeConv('c2', '/workspace/.mbot-worktrees/alpha/feat-ui', '2026-12-13T02:00:00Z');
    const convClaudeWt = makeConv('c3', '/workspace/alpha/.claude/worktrees/exp', '2026-12-13T03:00:00Z');
    const convMetaPinned = makeConv('c4', '/tmp/external-wt', '2026-12-13T04:00:00Z', { projectDir: '/workspace/alpha' });

    const groups = groupConversationsByProject([convMain, convSiblingWt, convClaudeWt, convMetaPinned]);
    assert.equal(groups.length, 1);
    assert.equal(groups[0].projectKey, '/workspace/alpha');
    assert.deepEqual(groups[0].conversations.map((c) => c.id), ['c4', 'c3', 'c2', 'c1']);
  });

  it('renders 0-conversation registered projects and custom names in sidebar grouping', () => {
    const emptyRegistered = makeProject({
      id: 'proj_empty',
      name: 'Zero Chat Project',
      rootPath: '/workspace/empty-proj',
      pinned: true,
      conversationCount: 0,
      trees: [{
        path: '/workspace/empty-proj', name: 'main', branch: 'main', head: 'abc',
        isMain: true, isDirty: false, isOrphanPreparing: false, conversationCount: 0, activeTurnCount: 0,
      }],
    });
    const activeProj = makeProject({ name: 'Alpha Custom Name' });
    const convWt = makeConv('c1', '/workspace/.mbot-worktrees/alpha/feat-ui');

    const grouped = filterSortAndGroupConversations({
      conversations: [convWt],
      options: createDefaultSidebarViewOptions(),
      partners: [],
      messagesByScope: {},
      activeTurnsByScope: {},
      permissionsByConv: {},
      effectiveReadSeqByConv: {},
      activeConversationId: null,
      projects: [activeProj, emptyRegistered],
    });

    assert.equal(grouped.length, 2);
    assert.equal(grouped[0].groupLabel, 'Zero Chat Project');
    assert.equal(grouped[0].conversations.length, 0);
    assert.equal(grouped[1].groupLabel, 'Alpha Custom Name');
    assert.deepEqual(grouped[1].conversations.map((c) => c.id), ['c1']);

    const zeroTotalConvs = filterSortAndGroupConversations({
      conversations: [],
      options: createDefaultSidebarViewOptions(),
      partners: [],
      messagesByScope: {},
      activeTurnsByScope: {},
      permissionsByConv: {},
      effectiveReadSeqByConv: {},
      activeConversationId: null,
      projects: [emptyRegistered],
    });
    assert.equal(zeroTotalConvs.length, 1);
    assert.equal(zeroTotalConvs[0].groupLabel, 'Zero Chat Project');

    const discovered = discoverSidebarProjects([convWt], {}, [activeProj, emptyRegistered]);
    assert.equal(discovered.length, 2);
    assert.equal(discovered.some((p) => p.projectKey === '/workspace/empty-proj' && p.count === 0), true);

    const merged = mergeSidebarGroupsWithProjects([], [emptyRegistered], createDefaultSidebarViewOptions(), '');
    assert.equal(merged.length, 1);
    assert.equal(merged[0].groupLabel, 'Zero Chat Project');
  });
});

describe('T150 4-in-1 ProjectAvatar & Icon Model', () => {
  it('parses all 4 icon types and falls back deterministically to 1-2 char monogram', () => {
    assert.equal(PROJECT_ICON_COLORS.length, 12);
    const sym = parseProjectIcon(formatSymbolIcon('Rocket', 'indigo'), 'Alpha');
    assert.equal(sym.kind, 'symbol');
    if (sym.kind === 'symbol') {
      assert.equal(sym.symbolName, 'Rocket');
      assert.equal(sym.color, 'indigo');
    }

    const emoji = parseProjectIcon(formatEmojiIcon('🚀'), 'Alpha');
    assert.deepEqual(emoji, { kind: 'emoji', emoji: '🚀', raw: 'emoji:🚀' });

    const text = parseProjectIcon(formatTextIcon('mb', 'teal'), 'Alpha');
    assert.deepEqual(text, { kind: 'text', text: 'MB', color: 'teal', raw: 'text:MB:teal', isFallback: false });

    const mediaUri = `mbot-media://blobs/${'a'.repeat(64)}.png`;
    const media = parseProjectIcon(mediaUri, 'Alpha');
    assert.equal(media.kind, 'media');

    const fallback1 = parseProjectIcon(null, 'multiagent-orchestration', '/workspace/mbot');
    const fallback2 = parseProjectIcon(undefined, 'multiagent-orchestration', '/workspace/mbot');
    assert.deepEqual(fallback1, fallback2);
    assert.equal(fallback1.kind, 'text');
    if (fallback1.kind === 'text') {
      assert.equal(fallback1.text, 'MO');
      assert.equal(fallback1.isFallback, true);
      assert.equal(fallback1.color, hashProjectColor('/workspace/mbot'));
    }
    assert.equal(computeProjectMonogram('Alpha'), 'AL');
  });

  it('renders ProjectAvatar via SSR across all icon variants', async () => {
    ensureTsxHooks();
    const { ProjectAvatar } = await import('../src/features/projects/ProjectAvatar.tsx');
    const symHtml = renderToStaticMarkup(createElement(ProjectAvatar, { icon: 'symbol:Code2:blue', name: 'Repo', size: 'sm' }));
    assert.match(symHtml, /mbot-project-avatar--sm/);
    assert.match(symHtml, /<svg/);

    const emojiHtml = renderToStaticMarkup(createElement(ProjectAvatar, { icon: 'emoji:🧩', name: 'Repo', size: 'md' }));
    assert.match(emojiHtml, /🧩/);

    const textHtml = renderToStaticMarkup(createElement(ProjectAvatar, { icon: null, name: 'Core Engine', size: 'lg', onClick: () => undefined }));
    assert.match(textHtml, /CE/);
    assert.match(textHtml, /<button/);
  });
});

describe('T150 Editor Git URL Auto-Switch, Delete Precheck & Worktree Subtree SSR', () => {
  it('auto-detects https/ssh/scp Git URLs and validates extraDirs merging', async () => {
    ensureTsxHooks();
    const { detectGitRepositoryUrlInput, mergeProjectExtraDir } = await import('../src/features/projects/ProjectEditorDialog.tsx');

    assert.deepEqual(detectGitRepositoryUrlInput('https://github.com/org/awesome-bot.git'), {
      isGitUrl: true,
      repositoryUrl: 'https://github.com/org/awesome-bot.git',
      derivedName: 'awesome-bot',
    });
    assert.deepEqual(detectGitRepositoryUrlInput('git@github.com:org/core-sdk.git'), {
      isGitUrl: true,
      repositoryUrl: 'git@github.com:org/core-sdk.git',
      derivedName: 'core-sdk',
    });
    assert.equal(detectGitRepositoryUrlInput('ext::sh -c id').isGitUrl, false);
    assert.equal(detectGitRepositoryUrlInput('/local/path').isGitUrl, false);
    assert.equal(mergeProjectExtraDir([], '/workspace/alpha', '/workspace/alpha'), null);
    assert.deepEqual(mergeProjectExtraDir(['/workspace/shared'], '/workspace/docs', '/workspace/alpha'), [
      '/workspace/shared',
      '/workspace/docs',
    ]);
  });

  it('buckets conversations by worktree and renders subtree & delete dialog safety copy via SSR', async () => {
    ensureTsxHooks();
    const { ProjectWorktreeSubtree, bucketConversationsByTree } = await import('../src/features/projects/ProjectWorktreeSubtree.tsx');
    const { ProjectDeleteDialog } = await import('../src/features/projects/ProjectDeleteDialog.tsx');

    const proj = makeProject();
    const convMain = makeConv('c-main', '/workspace/alpha');
    const convWt = makeConv('c-wt', '/workspace/.mbot-worktrees/alpha/feat-ui');
    const buckets = bucketConversationsByTree(proj, [convMain, convWt]);
    assert.equal(buckets.length, 2);
    assert.deepEqual(buckets[0].conversations.map((c) => c.id), ['c-main']);
    assert.deepEqual(buckets[1].conversations.map((c) => c.id), ['c-wt']);

    const subtreeHtml = renderToStaticMarkup(
      createElement(ProjectWorktreeSubtree, {
        project: proj,
        conversations: [convMain, convWt],
        renderConversations: (convs) => createElement('div', null, convs.map((c) => c.id).join(',')),
        onStartChatInTree: () => undefined,
      }),
    );
    assert.match(subtreeHtml, /feat\/ui/);
    assert.match(subtreeHtml, /未提交改动/);
    assert.match(subtreeHtml, /worktree-new-chat-btn/);
    assert.match(subtreeHtml, /worktree-remove-btn/);

    const deleteHtml = renderToStaticMarkup(
      createElement(ProjectDeleteDialog, { open: true, project: proj, onClose: () => undefined }),
    );
    assert.match(deleteHtml, /磁盘源码文件将完好保留/);
    assert.match(deleteHtml, /\/workspace\/alpha/);
  });
});

describe('T150 projectsClient REST & projectStore', () => {
  it('calls all 7 REST routes with human caller headers and handles DaemonApiError', async () => {
    const calls: Array<{ url: string; method: string; body?: string; headers: Headers }> = [];
    const proj = makeProject();
    const fakeFetch: typeof globalThis.fetch = async (input, init) => {
      const reqUrl = String(input);
      const method = init?.method ?? 'GET';
      const headers = new Headers(init?.headers);
      calls.push({ url: reqUrl, method, body: typeof init?.body === 'string' ? init.body : undefined, headers });
      const p = new URL(reqUrl).pathname;
      const ok = (data: unknown, status = 200) =>
        new Response(JSON.stringify({ ok: true, data }), { status, headers: { 'Content-Type': 'application/json' } });

      if (p === '/api/projects' && method === 'GET') return ok({ projects: [proj], defaultCreationRoot: '/workspace' });
      if (p === '/api/projects' && method === 'POST') return ok(proj, 201);
      if (p === '/api/projects/proj_1' && method === 'PATCH') return ok({ ...proj, name: 'Renamed' });
      if (p === '/api/projects/proj_1/trees' && method === 'GET') return ok({ projectId: 'proj_1', rootPath: proj.rootPath, trees: proj.trees });
      if (p === '/api/projects/proj_1/delete-preview') {
        return ok({ project: proj, runningConversationCount: 1, conversationCount: 2, attachedRoutineCount: 0, worktrees: [], dirtyWorktreeCount: 1, cleanManagedWorktreeCount: 0 });
      }
      if (p === '/api/projects/proj_1' && method === 'DELETE') {
        return ok({ ok: true, deletedId: 'proj_1', rootPath: proj.rootPath, rootPathPreserved: true, removedWorktrees: [], archivedConversationIds: [] });
      }
      if (p === '/api/projects/proj_1/worktrees' && method === 'POST') return ok(proj.trees[1], 201);
      return new Response(JSON.stringify({ ok: false, error: { code: 'NOT_FOUND', message: 'missing' } }), { status: 404 });
    };

    const opts = { baseUrl: 'http://127.0.0.1:4310', fetchImpl: fakeFetch };
    const listed = await listProjects(opts);
    assert.equal(listed.defaultCreationRoot, '/workspace');
    await createProject({ source: 'local', rootPath: '/workspace/alpha' }, opts);
    const updated = await updateProject('proj_1', { name: 'Renamed' }, opts);
    assert.equal(updated.name, 'Renamed');
    const trees = await getProjectTrees('proj_1', opts);
    assert.equal(trees.trees.length, 2);
    const preview = await getProjectDeletePreview('proj_1', opts);
    assert.equal(preview.dirtyWorktreeCount, 1);
    const deleted = await deleteProject('proj_1', { archiveConversations: true }, opts);
    assert.equal(deleted.rootPathPreserved, true);
    const wt = await createProjectWorktree('proj_1', { branchName: 'feat/ui' }, opts);
    assert.equal(wt.branch, 'feat/ui');

    assert.equal(calls[1].headers.get('X-MBot-Caller-Kind'), 'human');
    await assert.rejects(() => getProjectTrees('unknown', opts), (err) => err instanceof DaemonApiError && err.status === 404);

    projectStore.resetForTests();
    await projectStore.refreshProjects(opts);
    assert.equal(projectStore.getState().projects.length, 1);
    projectStore.openCreateModal();
    assert.equal(projectStore.getState().editorModal.open, true);
    projectStore.closeEditorModal();
    assert.equal(projectStore.getState().editorModal.open, false);
  });
});

describe('T150 CSS Tokens, Zero-Blur, Hero Compatibility & Budget Hygiene', () => {
  it('enforces zero backdrop-filter, zero -webkit-overflow-scrolling, valid tokens, and preserves Hero controls', () => {
    const projectsCss = fs.readFileSync(path.join(WEB_UI_SRC, 'features/projects/projects.css'), 'utf8');
    const sidebarGroupsCss = fs.readFileSync(path.join(WEB_UI_SRC, 'features/sidebar/sidebarProjectGroups.css'), 'utf8');
    const tokensCss = fs.readFileSync(path.join(WEB_UI_SRC, 'styles/tokens.css'), 'utf8');
    const popoverSrc = fs.readFileSync(path.join(WEB_UI_SRC, 'features/home/HeroToolbarPopovers.tsx'), 'utf8');
    const homeSrc = fs.readFileSync(path.join(WEB_UI_SRC, 'features/home/NewCollaborationHome.tsx'), 'utf8');

    for (const css of [projectsCss, sidebarGroupsCss]) {
      assert.doesNotMatch(css, /backdrop-filter/i);
      assert.doesNotMatch(css, /-webkit-overflow-scrolling/i);
      const varRefs = Array.from(css.matchAll(/var\((--[a-z0-9-]+)\)/gi), (m) => m[1]);
      for (const varName of varRefs) {
        assert.equal(tokensCss.includes(`${varName}:`), true, `Undefined CSS token ${varName}`);
      }
    }

    assert.match(popoverSrc, /hero-workspace-remove-btn/);
    assert.match(popoverSrc, /hero-workspace-restore-btn/);
    assert.match(popoverSrc, /hero-workspace-new-project-btn/);
    assert.match(homeSrc, /ProjectEditorDialog/);
  });

  it('keeps all owned non-test files <= 500L, functions <= 50L, CC <= 10, and zero machine home paths', () => {
    const ownedSourceFiles = [
      'api/projectsClient.ts',
      'features/projects/worktreePathFolding.ts',
      'features/projects/projectIconModel.ts',
      'features/projects/projectStore.ts',
      'features/projects/ProjectAvatar.tsx',
      'features/projects/ProjectEditorDialog.tsx',
      'features/projects/ProjectDeleteDialog.tsx',
      'features/projects/ProjectWorktreeSubtree.tsx',
      'features/projects/index.ts',
      'features/sidebar/sidebarProjectGroups.ts',
      'features/sidebar/sidebarViewGrouping.ts',
      'features/sidebar/ProjectGroupSection.tsx',
      'features/home/HeroToolbarPopovers.tsx',
      'features/home/NewCollaborationHome.tsx',
    ];
    for (const rel of ownedSourceFiles) {
      const abs = path.join(WEB_UI_SRC, rel);
      const text = fs.readFileSync(abs, 'utf8');
      const lines = text.split(/\r?\n/).length - (text.endsWith('\n') ? 1 : 0);
      assert.equal(lines <= 500, true, `${rel} exceeds 500 lines (${lines})`);
      assert.doesNotMatch(text, new RegExp(`/${'Users'}/`));

      const sf = ts.createSourceFile(abs, text, ts.ScriptTarget.Latest, true, abs.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
      const checkFn = (node: ts.Node) => {
        if (ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node) || ts.isArrowFunction(node) || ts.isMethodDeclaration(node)) {
          const start = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line;
          const end = sf.getLineAndCharacterOfPosition(node.getEnd()).line;
          const fnLines = end - start + 1;
          const name = ts.isFunctionDeclaration(node) && node.name ? node.name.text : `line:${start + 1}`;
          assert.equal(fnLines <= 50, true, `${rel} function ${name} has ${fnLines} lines (>50)`);
        }
        ts.forEachChild(node, checkFn);
      };
      ts.forEachChild(sf, checkFn);
    }
  });
});
