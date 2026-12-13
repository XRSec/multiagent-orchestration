/**
 * Purpose: Unit, SSR, and architecture budget tests for Track T152 (Home ProjectAvatar selector, Cindy Branch|Worktree capsule, and first-send provisioning).
 * Context: Verifies heroWorktreeModel pure logic, localStorage persistence, SSR rendering of HeroBranchWorktreeCapsule/WorkspacePopover/HeroComposer, and zero backdrop-filter / line / CC limits.
 * Exports/Usage: Executed via `node --test packages/web-ui/tests/t152-hero-project-and-branch-worktree-capsule.test.ts`.
 * Prerequisites: node:test, node:assert/strict, node:fs, node:module, node:path, node:url, react, react-dom/server, typescript.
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
import type { ProjectGitStatusResult, ProjectSummary } from '../src/api/projectsClient.ts';
import {
  HERO_WORKTREE_PREF_STORAGE_KEY,
  deriveWorktreeTaskLabel,
  listSelectableExistingWorktrees,
  matchProjectForWorkspaceCwd,
  readHeroWorktreeEnabledPref,
  resolveDefaultSourceBranch,
  resolveHeroWorktreeLaunchTarget,
  writeHeroWorktreeEnabledPref,
} from '../src/features/home/heroWorktreeModel.ts';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WEB_UI_ROOT = path.resolve(HERE, '..');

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

function makeProject(overrides: Partial<ProjectSummary> = {}): ProjectSummary {
  return {
    id: 'proj-alpha',
    name: 'Alpha App',
    rootPath: '/workspace/alpha-app',
    extraDirs: [],
    icon: 'symbol:Rocket:#2f6feb',
    autoIcon: null,
    instructions: '',
    worktreeEnabled: true,
    defaultBaseBranch: 'main',
    pinned: false,
    registered: true,
    trees: [],
    conversationCount: 2,
    runningConversationCount: 0,
    createdAt: '2026-12-13T00:00:00.000Z',
    updatedAt: '2026-12-13T00:00:00.000Z',
    ...overrides,
  };
}

function makeGitStatus(overrides: Partial<ProjectGitStatusResult> = {}): ProjectGitStatusResult {
  return {
    isGitRepo: true,
    isInsideWorktree: false,
    repoRoot: '/workspace/alpha-app',
    currentBranch: 'feat/hero',
    branches: ['main', 'feat/hero', 'release/v2'],
    dirtyFileCount: 2,
    linkedWorktrees: [
      {
        path: '/workspace/alpha-app',
        name: 'alpha-app',
        branch: 'feat/hero',
        isMain: true,
        isDirty: true,
        activeSessionCount: 0,
        sessionCount: 1,
      },
      {
        path: '/workspace/.mbot-worktrees/alpha-app/fix-auth-12ab',
        name: 'fix-auth-12ab',
        branch: 'fix-auth-12ab',
        isMain: false,
        isDirty: true,
        activeSessionCount: 1,
        sessionCount: 3,
      },
    ],
    ...overrides,
  };
}

function makeMemoryStorage(): Pick<Storage, 'getItem' | 'setItem'> & { dump: Map<string, string> } {
  const dump = new Map<string, string>();
  return {
    dump,
    getItem: (k: string) => dump.get(k) ?? null,
    setItem: (k: string, v: string) => { dump.set(k, v); },
  };
}

function calcCyclomaticComplexity(node: ts.Node): number {
  let cc = 1;
  const visit = (n: ts.Node): void => {
    if (
      ts.isIfStatement(n) ||
      ts.isForStatement(n) ||
      ts.isForInStatement(n) ||
      ts.isForOfStatement(n) ||
      ts.isWhileStatement(n) ||
      ts.isDoStatement(n) ||
      ts.isCaseClause(n) ||
      ts.isCatchClause(n) ||
      ts.isConditionalExpression(n)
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

describe('T152: heroWorktreeModel matching, persistence, task slug, and provisioning', () => {
  it('matches registered projects directly, by folded worktree path, and via trees list', () => {
    const alpha = makeProject();
    const beta = makeProject({
      id: 'proj-beta',
      name: 'Beta Service',
      rootPath: '/workspace/beta',
      trees: [{
        path: '/workspace/custom-beta-wt',
        name: 'custom-beta-wt',
        branch: 'wt/beta',
        head: 'abc123',
        isMain: false,
        isDirty: false,
        isOrphanPreparing: false,
        conversationCount: 0,
        activeTurnCount: 0,
      }],
    });

    assert.equal(matchProjectForWorkspaceCwd('/workspace/alpha-app/', [alpha, beta])?.id, 'proj-alpha');
    assert.equal(
      matchProjectForWorkspaceCwd('/workspace/.mbot-worktrees/alpha-app/fix-auth', [alpha, beta])?.id,
      'proj-alpha',
    );
    assert.equal(
      matchProjectForWorkspaceCwd('/workspace/alpha-app/.cindy-worktrees/wt-1', [alpha, beta])?.id,
      'proj-alpha',
    );
    assert.equal(matchProjectForWorkspaceCwd('/workspace/custom-beta-wt', [alpha, beta])?.id, 'proj-beta');
    assert.equal(matchProjectForWorkspaceCwd('.', [alpha, beta]), null);
    assert.equal(matchProjectForWorkspaceCwd('/workspace/unregistered', [alpha, beta]), null);
  });

  it('inherits project.worktreeEnabled default and persists per-project overrides in localStorage', () => {
    const storage = makeMemoryStorage();
    assert.equal(readHeroWorktreeEnabledPref('/workspace/alpha-app', true, storage), true);
    assert.equal(readHeroWorktreeEnabledPref('/workspace/beta', false, storage), false);

    writeHeroWorktreeEnabledPref('/workspace/alpha-app/', false, storage);
    assert.equal(readHeroWorktreeEnabledPref('/workspace/alpha-app', true, storage), false);

    writeHeroWorktreeEnabledPref('/workspace/beta', true, storage);
    assert.equal(readHeroWorktreeEnabledPref('/workspace/beta', false, storage), true);

    storage.setItem(HERO_WORKTREE_PREF_STORAGE_KEY, '{invalid-json');
    assert.equal(readHeroWorktreeEnabledPref('/workspace/alpha-app', true, storage), true);
  });

  it('derives concise ASCII worktree task labels and falls back to task for non-ASCII prompts', () => {
    assert.equal(deriveWorktreeTaskLabel('Fix hero capsule branch alignment now'), 'task-fix-hero-capsule-branch');
    assert.equal(deriveWorktreeTaskLabel('task auth cleanup'), 'task-auth-cleanup');
    assert.equal(deriveWorktreeTaskLabel('修复首页项目选择器样式'), 'task');
    assert.equal(deriveWorktreeTaskLabel('   '), 'task');
  });

  it('resolves default source branch and filters non-main linked worktrees', () => {
    const project = makeProject({ defaultBaseBranch: 'main' });
    const gitStatus = makeGitStatus();
    assert.equal(resolveDefaultSourceBranch(gitStatus, project), 'main');
    assert.equal(resolveDefaultSourceBranch(gitStatus, makeProject({ defaultBaseBranch: null })), 'feat/hero');
    assert.deepEqual(
      listSelectableExistingWorktrees(gitStatus).map((w) => w.name),
      ['fix-auth-12ab'],
    );
  });

  it('provisions registered and unregistered worktrees and resolves existing-worktree / normal targets', async () => {
    const project = makeProject();
    const gitStatus = makeGitStatus();

    const normalTarget = await resolveHeroWorktreeLaunchTarget({
      baseCwd: '/workspace/alpha-app',
      content: 'hello',
      project,
      gitStatus,
      isolateWithWorktree: false,
      sourceBranch: 'main',
      selectedWorktreePath: null,
      baseUrl: 'http://127.0.0.1:4310',
    });
    assert.deepEqual(normalTarget, {
      cwd: '/workspace/alpha-app',
      meta: { projectDir: '/workspace/alpha-app' },
    });

    const existingTarget = await resolveHeroWorktreeLaunchTarget({
      baseCwd: '/workspace/alpha-app',
      content: 'continue work',
      project,
      gitStatus,
      isolateWithWorktree: true,
      sourceBranch: 'main',
      selectedWorktreePath: '/workspace/.mbot-worktrees/alpha-app/fix-auth-12ab',
      baseUrl: 'http://127.0.0.1:4310',
    });
    assert.deepEqual(existingTarget, {
      cwd: '/workspace/.mbot-worktrees/alpha-app/fix-auth-12ab',
      meta: {
        projectDir: '/workspace/alpha-app',
        worktreeBranch: 'fix-auth-12ab',
        worktreeName: 'fix-auth-12ab',
      },
    });

    let refreshed = false;
    let projectCallInput: unknown = null;
    const createdProjectTarget = await resolveHeroWorktreeLaunchTarget({
      baseCwd: '/workspace/alpha-app',
      content: 'Implement login validation',
      project,
      gitStatus,
      isolateWithWorktree: true,
      sourceBranch: 'main',
      selectedWorktreePath: null,
      baseUrl: 'http://127.0.0.1:4310',
      deps: {
        createProjectWorktree: async (_id, input) => {
          projectCallInput = input;
          return {
            path: '/workspace/.mbot-worktrees/alpha-app/task-implement-login-99aa',
            name: 'task-implement-login-99aa',
            branch: 'task-implement-login-99aa',
            head: 'deadbeef',
            isMain: false,
            isDirty: false,
            isOrphanPreparing: false,
            conversationCount: 0,
            activeTurnCount: 0,
          };
        },
        refreshProjects: async () => { refreshed = true; },
      },
    });
    assert.equal(refreshed, true);
    assert.deepEqual(projectCallInput, { taskLabel: 'task-implement-login-validation', baseRef: 'main' });
    assert.deepEqual(createdProjectTarget, {
      cwd: '/workspace/.mbot-worktrees/alpha-app/task-implement-login-99aa',
      meta: {
        projectDir: '/workspace/alpha-app',
        worktreeBranch: 'task-implement-login-99aa',
        worktreeName: 'task-implement-login-99aa',
      },
    });

    let wsCallArgs: unknown = null;
    const unregisteredTarget = await resolveHeroWorktreeLaunchTarget({
      baseCwd: '/workspace/ad-hoc-repo',
      content: '重构路由',
      project: null,
      gitStatus: makeGitStatus({ repoRoot: '/workspace/ad-hoc-repo', currentBranch: 'develop', branches: ['develop'] }),
      isolateWithWorktree: true,
      sourceBranch: null,
      selectedWorktreePath: null,
      baseUrl: 'http://127.0.0.1:4310',
      deps: {
        createWorkspaceWorktree: async (baseUrl, input) => {
          wsCallArgs = { baseUrl, input };
          return {
            path: '/workspace/.mbot-worktrees/ad-hoc-repo/task-cc1122',
            head: '123456',
            branch: 'task-cc1122',
            isMain: false,
            isBare: false,
            isDetached: false,
            isDirty: false,
            isOrphanPreparing: false,
          };
        },
      },
    });
    assert.deepEqual(wsCallArgs, {
      baseUrl: 'http://127.0.0.1:4310',
      input: {
        repoRoot: '/workspace/ad-hoc-repo',
        cwd: '/workspace/ad-hoc-repo',
        taskLabel: 'task',
        baseRef: 'develop',
      },
    });
    assert.deepEqual(unregisteredTarget, {
      cwd: '/workspace/.mbot-worktrees/ad-hoc-repo/task-cc1122',
      meta: {
        projectDir: '/workspace/ad-hoc-repo',
        worktreeBranch: 'task-cc1122',
        worktreeName: 'task-cc1122',
      },
    });
  });
});

describe('T152: SSR UI rendering, CSS zero-backdrop-filter, and complexity budgets', () => {
  it('renders HeroBranchWorktreeCapsule, WorkspacePopover project rows, and HeroComposer provisioning state', async () => {
    ensureTsxHooks();
    const [
      { HeroBranchWorktreeCapsule },
      { WorkspacePopover },
      { HeroComposer },
      { useHeroComposerState },
    ] = await Promise.all([
      import('../src/features/home/HeroBranchWorktreeCapsule.tsx'),
      import('../src/features/home/HeroToolbarPopovers.tsx'),
      import('../src/features/home/HeroComposer.tsx'),
      import('../src/features/home/useHeroComposerState.ts'),
    ]);

    const hiddenHtml = renderToStaticMarkup(
      createElement(HeroBranchWorktreeCapsule, {
        worktree: {
          matchedProject: null,
          gitStatus: null,
          isolateWithWorktree: false,
          sourceBranch: null,
          selectedWorktree: null,
          toggleIsolateWithWorktree: () => undefined,
          setSourceBranch: () => undefined,
          selectExistingWorktree: () => undefined,
        },
        isOpen: false,
        onToggle: () => undefined,
        onClose: () => undefined,
      }),
    );
    assert.equal(hiddenHtml, '');

    const project = makeProject();
    const gitStatus = makeGitStatus();
    const openCapsuleHtml = renderToStaticMarkup(
      createElement(HeroBranchWorktreeCapsule, {
        worktree: {
          matchedProject: project,
          gitStatus,
          isolateWithWorktree: true,
          sourceBranch: 'main',
          selectedWorktree: null,
          toggleIsolateWithWorktree: () => undefined,
          setSourceBranch: () => undefined,
          selectExistingWorktree: () => undefined,
        },
        isOpen: true,
        onToggle: () => undefined,
        onClose: () => undefined,
      }),
    );
    assert.match(openCapsuleHtml, /hero-worktree-capsule-btn/);
    assert.match(openCapsuleHtml, /worktree/);
    assert.match(openCapsuleHtml, /在独立 Worktree 副本中运行/);
    assert.match(openCapsuleHtml, /基于分支创建/);
    assert.match(openCapsuleHtml, /直接进入已有 Worktree 工作/);
    assert.match(openCapsuleHtml, /fix-auth-12ab/);
    assert.match(openCapsuleHtml, /1 运行中/);

    const popoverHtml = renderToStaticMarkup(
      createElement(WorkspacePopover, {
        options: [{ cwd: '/workspace/alpha-app', basename: 'alpha-app', sourceHint: 'project' }],
        projects: [project],
        activeCwd: '/workspace/alpha-app',
        onSelectCwd: () => undefined,
        onEditProject: () => undefined,
      }),
    );
    assert.match(popoverHtml, /Alpha App/);
    assert.match(popoverHtml, /mbot-project-avatar/);
    assert.match(popoverHtml, /hero-workspace-edit-project-btn/);

    function ProvisioningProbe() {
      const base = useHeroComposerState();
      return createElement(HeroComposer, {
        controller: { ...base, provisioningWorktree: true },
      });
    }
    const provisioningHtml = renderToStaticMarkup(createElement(ProvisioningProbe));
    assert.match(provisioningHtml, /hero-worktree-provisioning/);
    assert.match(provisioningHtml, /正在创建独立 Worktree…/);
  });

  it('satisfies <= 500L/file, <= 50L/function, CC <= 10, zero backdrop-filter, and zero /Users/ paths', () => {
    const cssPath = path.join(WEB_UI_ROOT, 'src/features/home/homeWorktreeCapsule.css');
    const cssSrc = fs.readFileSync(cssPath, 'utf8');
    assert.doesNotMatch(cssSrc, /backdrop-filter/);
    assert.ok(cssSrc.split(/\r?\n/).length <= 500);

    const ownedTsFiles = [
      'src/features/home/heroWorktreeModel.ts',
      'src/features/home/HeroBranchWorktreeCapsule.tsx',
      'src/features/home/NewCollaborationHome.tsx',
      'src/features/home/HeroToolbarPopovers.tsx',
      'src/features/home/useHeroComposerState.ts',
      'src/features/home/HeroComposer.tsx',
    ];
    const forbiddenPrefix = `${path.sep}Users${path.sep}`;

    for (const rel of ownedTsFiles) {
      const abs = path.join(WEB_UI_ROOT, rel);
      const src = fs.readFileSync(abs, 'utf8');
      const lines = src.split(/\r?\n/).length;
      assert.ok(lines <= 500, `${rel} must be <= 500 lines (got ${lines})`);
      assert.equal(src.includes(forbiddenPrefix), false, `${rel} must not contain machine-specific paths`);

      const sf = ts.createSourceFile(abs, src, ts.ScriptTarget.Latest, true, rel.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
      const checkNode = (n: ts.Node): void => {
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
  });
});
