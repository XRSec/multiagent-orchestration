/**
 * Purpose: Unit, SSR, REST client, and architectural budget tests for Track T153 (A-105).
 * Context: Verifies header project badge, sidebar inline rename, move-to-project ownership guard, 1-time intro sheet, worktree restore banner, and CSS/AST hygiene.
 * Exports/Usage: Executed via `node --test packages/web-ui/tests/t153-header-project-badge-intro-and-worktree-restore.test.ts`.
 * Prerequisites: node:test, node:assert/strict, node:fs, node:module, node:path, react, react-dom/server, typescript.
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
  getConversationWorktreeStatus,
  restoreConversationWorktree,
  type ConversationWorktreeStatusResult,
  type ProjectSummary,
} from '../src/api/projectsClient.ts';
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

ensureTsxHooks();

const {
  PROJECT_FEATURE_INTRO_STORAGE_KEY,
  isPotentialWorktreeConversation,
  isProjectCurrentlyOwningConversation,
  markProjectFeatureIntroSeen,
  resolveConversationOwningProject,
  shouldShowProjectFeatureIntro,
} = await import('../src/features/projects/projectOwnershipHelpers.ts');
const { projectStore } = await import('../src/features/projects/projectStore.ts');
const { ProjectFeatureIntroSheet } = await import('../src/features/projects/ProjectFeatureIntroSheet.tsx');
const { ProjectEditorDialog } = await import('../src/features/projects/ProjectEditorDialog.tsx');
const {
  MissingWorktreeRestoreBanner,
  buildMissingWorktreeBannerViewModel,
} = await import('../src/features/projects/MissingWorktreeRestoreBanner.tsx');
const { ConversationHeaderProjectBadge } = await import('../src/features/chat/ConversationHeaderBadges.tsx');
const {
  ProjectGroupHeaderRow,
  ProjectHeaderInlineRename,
  resolveProjectInlineRenameCommit,
} = await import('../src/features/sidebar/ProjectHeaderInlineRename.tsx');
const { MoveToProjectSubmenu } = await import('../src/features/sidebar/ConversationRowMenu.tsx');

function makeConv(
  id: string,
  cwd: string,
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
    updatedAt: '2026-12-13T01:00:00Z',
    ...(meta ? { meta } : {}),
  };
}

function makeProject(overrides: Partial<ProjectSummary> = {}): ProjectSummary {
  return {
    id: 'proj_alpha',
    name: 'Alpha App',
    rootPath: '/workspace/alpha',
    extraDirs: [],
    icon: null,
    autoIcon: null,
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
        path: '/workspace/.mbot-worktrees/alpha/feat-auth',
        name: 'feat-auth',
        branch: 'feat/auth',
        head: 'def5678',
        isMain: false,
        isDirty: false,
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

function makeMemoryStorage(initial: Record<string, string> = {}) {
  const map = new Map<string, string>(Object.entries(initial));
  return {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => {
      map.set(key, value);
    },
  };
}

describe('T153 projectOwnershipHelpers & MoveToProject guard', () => {
  it('resolves ownership from explicit projectDir, folded worktrees, and respects dialogue opt-out', () => {
    const alpha = makeProject();
    const dialogueConv = makeConv('c_dlg', '/workspace/alpha', { workspaceKind: 'dialogue' });
    assert.equal(resolveConversationOwningProject(dialogueConv, [alpha]), null);

    const defaultConv = makeConv('c_def', '.');
    assert.equal(resolveConversationOwningProject(defaultConv, [alpha]), null);

    const wtByMeta = makeConv('c_wt1', '/workspace/.mbot-worktrees/alpha/feat-auth', {
      projectDir: '/workspace/alpha',
      worktreeBranch: 'feat/auth',
      worktreeName: 'feat-auth',
    });
    const res1 = resolveConversationOwningProject(wtByMeta, [alpha]);
    assert.ok(res1);
    assert.equal(res1.project.id, 'proj_alpha');
    assert.equal(res1.isChildWorktree, true);
    assert.equal(res1.worktreeBranch, 'feat/auth');
    assert.equal(res1.worktreeName, 'feat-auth');
    assert.equal(res1.canonicalProjectRoot, '/workspace/alpha');

    const wtFoldedOnly = makeConv('c_wt2', '/workspace/alpha/.claude/worktrees/bugfix-ui');
    const res2 = resolveConversationOwningProject(wtFoldedOnly, [alpha]);
    assert.ok(res2);
    assert.equal(res2.project.id, 'proj_alpha');
    assert.equal(res2.isChildWorktree, true);
    assert.equal(res2.worktreeBranch, 'bugfix-ui');

    const groupInProject = makeConv('c_grp', '/home/user/.mbot/workspaces/groups/conv_123', {
      projectDir: '/workspace/alpha',
    });
    const res3 = resolveConversationOwningProject(groupInProject, [alpha]);
    assert.ok(res3);
    assert.equal(res3.isChildWorktree, false);
    assert.equal(res3.canonicalProjectRoot, '/workspace/alpha');

    const unregistered = makeConv('c_unreg', '/workspace/ad-hoc-repo');
    const res4 = resolveConversationOwningProject(unregistered, [alpha]);
    assert.ok(res4);
    assert.equal(res4.project.registered, false);
    assert.equal(res4.project.name, 'ad-hoc-repo');
    assert.equal(res4.isChildWorktree, false);
  });

  it('disables currently owning parent project in MoveToProjectSubmenu even for child worktrees', () => {
    const alpha = makeProject();
    const beta = makeProject({ id: 'proj_beta', name: 'Beta Lib', rootPath: '/workspace/beta', trees: [] });
    const wtConv = makeConv('c_wt', '/workspace/.mbot-worktrees/alpha/feat-auth', {
      projectDir: '/workspace/alpha',
      worktreeBranch: 'feat/auth',
    });

    assert.equal(isProjectCurrentlyOwningConversation('/workspace/alpha', wtConv, [alpha, beta]), true);
    assert.equal(isProjectCurrentlyOwningConversation('/workspace/alpha/', wtConv, [alpha, beta]), true);
    assert.equal(isProjectCurrentlyOwningConversation('/workspace/beta', wtConv, [alpha, beta]), false);

    projectStore.resetForTests();
    const html = renderToStaticMarkup(
      createElement(MoveToProjectSubmenu, {
        triggerEl: null,
        conversation: wtConv,
        knownProjects: [
          { projectKey: '/workspace/alpha', projectLabel: 'Alpha App', cwd: '/workspace/alpha', count: 2 },
          { projectKey: '/workspace/beta', projectLabel: 'Beta Lib', cwd: '/workspace/beta', count: 1 },
        ],
        onSelectProject: () => undefined,
      }),
    );
    assert.match(html, /disabled=""[^>]*data-testid="move-project-option-current"/);
    assert.match(html, /当前项目/);
    assert.match(html, /data-testid="move-project-option"/);
  });
});

describe('T153 Header Project Badge & Sidebar Inline Rename', () => {
  it('renders clickable header project badge with autoIcon and worktree pill, returning null for dialogue', async () => {
    const alpha = makeProject({ autoIcon: 'symbol:Rocket:blue' });
    projectStore.resetForTests();
    const fakeFetch: typeof globalThis.fetch = async () =>
      new Response(JSON.stringify({ ok: true, data: { projects: [alpha], defaultCreationRoot: '/workspace' } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    await projectStore.refreshProjects({ baseUrl: 'http://127.0.0.1:4310', fetchImpl: fakeFetch });

    const wtConv = makeConv('c_wt', '/workspace/.mbot-worktrees/alpha/feat-auth', {
      projectDir: '/workspace/alpha',
      worktreeBranch: 'feat/auth',
    });
    const badgeHtml = renderToStaticMarkup(createElement(ConversationHeaderProjectBadge, { conversation: wtConv }));
    assert.match(badgeHtml, /data-testid="header-project-badge"/);
    assert.match(badgeHtml, /data-tauri-drag-region="false"/);
    assert.match(badgeHtml, /Alpha App/);
    assert.match(badgeHtml, /data-testid="header-worktree-branch-pill"/);
    assert.match(badgeHtml, /feat\/auth/);

    const dlgConv = makeConv('c_dlg', '/workspace/alpha', { workspaceKind: 'dialogue' });
    assert.equal(renderToStaticMarkup(createElement(ConversationHeaderProjectBadge, { conversation: dlgConv })), '');

    const dedicatedConv: ConversationRecord = { ...makeConv('c_ded', '/workspace/alpha'), dedicatedPartnerId: 'rea' };
    assert.equal(renderToStaticMarkup(createElement(ConversationHeaderProjectBadge, { conversation: dedicatedConv })), '');

    const groupConv: ConversationRecord = {
      ...makeConv('c_grp', '/data/mbot/workspaces/groups/c_grp', { extraDirs: ['/workspace/alpha'] }),
      kind: 'group',
      members: [
        { conversationId: 'c_grp', partnerId: 'lead-orchestrator', harness: 'agy', role: 'lead', position: 0, lastSeenSeq: 0 },
        { conversationId: 'c_grp', partnerId: 'lead-code', harness: 'agy', role: 'specialist', position: 1, lastSeenSeq: 0 },
      ],
    };
    assert.equal(renderToStaticMarkup(createElement(ConversationHeaderProjectBadge, { conversation: groupConv })), '');

    const { ConversationRouteBreadcrumbs } = await import('../src/features/chat/ConversationRouteBreadcrumbs.tsx');
    const wtCrumbsHtml = renderToStaticMarkup(createElement(ConversationRouteBreadcrumbs, { conversation: wtConv }));
    assert.equal((wtCrumbsHtml.match(/>Alpha App</g) ?? []).length, 1, 'project name text node must render once in breadcrumbs');
    assert.equal((wtCrumbsHtml.match(/mbot-crumb--project/g) ?? []).length, 1, 'only one project crumb element');
    assert.match(wtCrumbsHtml, /data-testid="header-project-badge"/);
    const grpCrumbsHtml = renderToStaticMarkup(createElement(ConversationRouteBreadcrumbs, { conversation: groupConv }));
    assert.doesNotMatch(grpCrumbsHtml, /header-project-badge/);
    assert.doesNotMatch(grpCrumbsHtml, /Alpha App/);
    projectStore.resetForTests();
  });

  it('validates inline rename commits and renders desktop input vs mobile label', () => {
    assert.deepEqual(resolveProjectInlineRenameCommit('   ', 'Alpha'), { shouldCommit: false, nextName: 'Alpha' });
    assert.deepEqual(resolveProjectInlineRenameCommit('  Alpha  ', 'Alpha'), { shouldCommit: false, nextName: 'Alpha' });
    assert.deepEqual(resolveProjectInlineRenameCommit('  Alpha v2 ', 'Alpha'), { shouldCommit: true, nextName: 'Alpha v2' });

    const proj = makeProject({ autoIcon: 'emoji:🚀' });
    const labelHtml = renderToStaticMarkup(
      createElement(ProjectHeaderInlineRename, {
        project: proj,
        label: proj.name,
        isProjectGroup: true,
        editing: false,
        onStartEdit: () => undefined,
        onStopEdit: () => undefined,
        isMobileOverride: false,
      }),
    );
    assert.match(labelHtml, /data-testid="project-header-label"/);

    const inputHtml = renderToStaticMarkup(
      createElement(ProjectHeaderInlineRename, {
        project: proj,
        label: proj.name,
        isProjectGroup: true,
        editing: true,
        onStartEdit: () => undefined,
        onStopEdit: () => undefined,
        isMobileOverride: false,
      }),
    );
    assert.match(inputHtml, /data-testid="project-inline-rename-input"/);

    const mobileHtml = renderToStaticMarkup(
      createElement(ProjectHeaderInlineRename, {
        project: proj,
        label: proj.name,
        isProjectGroup: true,
        editing: true,
        onStartEdit: () => undefined,
        onStopEdit: () => undefined,
        isMobileOverride: true,
      }),
    );
    assert.doesNotMatch(mobileHtml, /project-inline-rename-input/);

    const rowHtml = renderToStaticMarkup(
      createElement(ProjectGroupHeaderRow, {
        group: {
          groupKey: '/workspace/alpha',
          groupLabel: 'Alpha App',
          kind: 'project',
          cwd: '/workspace/alpha',
          project: proj,
          latestUpdatedAt: '2026-12-13T01:00:00Z',
          conversations: [],
        },
        isOpen: true,
        isThinking: false,
        onToggleCollapse: () => undefined,
      }),
    );
    assert.match(rowHtml, /🚀/);
  });
});

describe('T153 1-Time Project Feature Intro & autoIcon Editor Fallback', () => {
  it('enforces desktop-only 0-project 1-time localStorage gate and renders 3 benefit cards', () => {
    const storage = makeMemoryStorage();
    assert.equal(shouldShowProjectFeatureIntro({ isMobile: false, loaded: true, error: null, projectCount: 0, storage }), true);
    assert.equal(shouldShowProjectFeatureIntro({ isMobile: true, loaded: true, error: null, projectCount: 0, storage }), false);
    assert.equal(shouldShowProjectFeatureIntro({ isMobile: false, loaded: false, error: null, projectCount: 0, storage }), false);
    assert.equal(shouldShowProjectFeatureIntro({ isMobile: false, loaded: true, error: 'boom', projectCount: 0, storage }), false);
    assert.equal(shouldShowProjectFeatureIntro({ isMobile: false, loaded: true, error: null, projectCount: 1, storage }), false);

    markProjectFeatureIntroSeen(storage);
    assert.equal(storage.getItem(PROJECT_FEATURE_INTRO_STORAGE_KEY), '1');
    assert.equal(shouldShowProjectFeatureIntro({ isMobile: false, loaded: true, error: null, projectCount: 0, storage }), false);

    const introHtml = renderToStaticMarkup(
      createElement(ProjectFeatureIntroSheet, { onContinue: () => undefined, onDismiss: () => undefined }),
    );
    assert.match(introHtml, /成果都是你的本地文件/);
    assert.match(introHtml, /新对话不用反复交代背景/);
    assert.match(introHtml, /多条分支并行互不污染/);
    assert.match(introHtml, /继续新建项目/);
    assert.match(introHtml, /data-testid="project-intro-close-btn"/);

    const editWithAutoIcon = makeProject({ icon: null, autoIcon: 'emoji:🧪' });
    const editHtml = renderToStaticMarkup(
      createElement(ProjectEditorDialog, {
        open: true,
        mode: 'edit',
        project: editWithAutoIcon,
        onClose: () => undefined,
      }),
    );
    assert.match(editHtml, /🧪/);
  });
});

describe('T153 Missing Worktree Restore Banner & REST Endpoints', () => {
  it('gates worktree probe, builds banner view models, renders banner, and calls restore API', async () => {
    assert.equal(isPotentialWorktreeConversation(makeConv('c1', '/workspace/alpha')), false);
    assert.equal(isPotentialWorktreeConversation(makeConv('c2', '/workspace/.mbot-worktrees/alpha/feat-1')), true);
    assert.equal(isPotentialWorktreeConversation(makeConv('c3', '/workspace/alpha', { worktreeBranch: 'feat/x' })), true);

    const presentStatus: ConversationWorktreeStatusResult = {
      conversationId: 'c2',
      isWorktreeConversation: true,
      exists: true,
      canRestore: false,
      worktreePath: '/workspace/.mbot-worktrees/alpha/feat-1',
      projectRootPath: '/workspace/alpha',
      branch: 'feat/1',
      branchExists: true,
      reason: 'exists',
    };
    assert.equal(buildMissingWorktreeBannerViewModel(presentStatus), null);

    const missingBranchPresent: ConversationWorktreeStatusResult = {
      ...presentStatus,
      exists: false,
      canRestore: true,
      reason: 'missing_dir_branch_present',
    };
    const vm1 = buildMissingWorktreeBannerViewModel(missingBranchPresent);
    assert.ok(vm1);
    assert.match(vm1.message, /该会话的独立 Worktree 目录已被清理，分支 feat\/1 仍完好保留/);
    assert.equal(vm1.canRestore, true);

    const missingRepo: ConversationWorktreeStatusResult = {
      ...missingBranchPresent,
      projectRootPath: null,
      canRestore: false,
      branchExists: false,
      reason: 'missing_repo',
    };
    const vm2 = buildMissingWorktreeBannerViewModel(missingRepo);
    assert.ok(vm2);
    assert.equal(vm2.canRestore, false);

    const bannerHtml = renderToStaticMarkup(
      createElement(MissingWorktreeRestoreBanner, {
        conversation: makeConv('c2', '/workspace/.mbot-worktrees/alpha/feat-1', { worktreeBranch: 'feat/1' }),
        statusOverride: missingBranchPresent,
      }),
    );
    assert.match(bannerHtml, /data-testid="missing-worktree-restore-banner"/);
    assert.match(bannerHtml, /恢复 Worktree 目录/);
    assert.doesNotMatch(bannerHtml, /disabled=""/);

    const disabledBannerHtml = renderToStaticMarkup(
      createElement(MissingWorktreeRestoreBanner, {
        conversation: makeConv('c2', '/workspace/.mbot-worktrees/alpha/feat-1', { worktreeBranch: 'feat/1' }),
        statusOverride: missingRepo,
      }),
    );
    assert.match(disabledBannerHtml, /disabled=""[^>]*data-testid="missing-worktree-restore-btn"/);

    const calls: Array<{ method: string; path: string; callerKind: string | null }> = [];
    const fakeFetch: typeof globalThis.fetch = async (input, init) => {
      const url = new URL(String(input));
      const headers = new Headers(init?.headers);
      calls.push({ method: init?.method ?? 'GET', path: url.pathname, callerKind: headers.get('X-MBot-Caller-Kind') });
      if (url.pathname.endsWith('/worktree-status')) {
        return new Response(JSON.stringify({ ok: true, data: missingBranchPresent }), { status: 200 });
      }
      return new Response(
        JSON.stringify({
          ok: true,
          data: {
            ok: true,
            conversationId: 'c2',
            worktreePath: missingBranchPresent.worktreePath,
            projectRootPath: '/workspace/alpha',
            branch: 'feat/1',
            restoredFromExistingBranch: true,
            copiedIncludeFiles: ['.env.local'],
          },
        }),
        { status: 200 },
      );
    };

    const opts = { baseUrl: 'http://127.0.0.1:4310', fetchImpl: fakeFetch };
    const status = await getConversationWorktreeStatus('c2', opts);
    assert.equal(status.reason, 'missing_dir_branch_present');
    const restored = await restoreConversationWorktree('c2', opts);
    assert.equal(restored.restoredFromExistingBranch, true);
    assert.deepEqual(calls, [
      { method: 'GET', path: '/api/conversations/c2/worktree-status', callerKind: null },
      { method: 'POST', path: '/api/conversations/c2/worktree-restore', callerKind: 'human' },
    ]);
  });
});

describe('T153 Budgets, CSS Tokens & Zero-Blur Hygiene', () => {
  it('enforces line budgets, function size <= 50L, zero backdrop-filter, valid CSS tokens, and zero home paths', () => {
    const tokensCss = fs.readFileSync(path.join(WEB_UI_SRC, 'styles/tokens.css'), 'utf8');
    for (const cssRel of ['features/projects/projects.css', 'features/chat/conversationHeader.css']) {
      const css = fs.readFileSync(path.join(WEB_UI_SRC, cssRel), 'utf8');
      assert.doesNotMatch(css, /backdrop-filter/i);
      assert.doesNotMatch(css, /-webkit-overflow-scrolling/i);
      const varRefs = Array.from(css.matchAll(/var\((--[a-z0-9-]+)\)/gi), (m) => m[1]);
      for (const varName of varRefs) {
        assert.equal(tokensCss.includes(`${varName}:`), true, `Undefined CSS token ${varName} in ${cssRel}`);
      }
    }

    const budgets: ReadonlyArray<readonly [string, number]> = [
      ['features/projects/ProjectFeatureIntroSheet.tsx', 180],
      ['features/projects/MissingWorktreeRestoreBanner.tsx', 180],
      ['features/projects/projectOwnershipHelpers.ts', 200],
      ['features/projects/ProjectEditorDialog.tsx', 485],
      ['features/projects/projects.css', 500],
      ['features/projects/index.ts', 100],
      ['features/chat/ConversationHeaderBadges.tsx', 500],
      ['features/chat/ConversationHeaderBar.tsx', 493],
      ['features/chat/conversationHeader.css', 500],
      ['features/chat/ChatTimelinePane.tsx', 500],
      ['features/sidebar/ProjectHeaderInlineRename.tsx', 220],
      ['features/sidebar/ProjectGroupSection.tsx', 485],
      ['features/sidebar/ConversationRowMenu.tsx', 500],
    ];

    for (const [rel, maxLines] of budgets) {
      const abs = path.join(WEB_UI_SRC, rel);
      const text = fs.readFileSync(abs, 'utf8');
      const lines = text.split(/\r?\n/).length - (text.endsWith('\n') ? 1 : 0);
      assert.ok(lines <= maxLines, `${rel} exceeded ${maxLines} lines (${lines})`);
      assert.doesNotMatch(text, new RegExp(`/${'Users'}/`));
      if (!rel.endsWith('.ts') && !rel.endsWith('.tsx')) continue;

      const sf = ts.createSourceFile(abs, text, ts.ScriptTarget.Latest, true, abs.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
      const checkFn = (node: ts.Node) => {
        if (ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node) || ts.isArrowFunction(node) || ts.isMethodDeclaration(node)) {
          const start = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line;
          const end = sf.getLineAndCharacterOfPosition(node.getEnd()).line;
          const fnLines = end - start + 1;
          assert.ok(fnLines <= 50, `${rel}:${start + 1} function exceeded 50 lines (${fnLines})`);
        }
        ts.forEachChild(node, checkFn);
      };
      ts.forEachChild(sf, checkFn);
    }
  });
});
