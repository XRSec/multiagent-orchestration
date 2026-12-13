/**
 * Purpose: Unit, SSR, 4-surface autoIcon fallback, and architectural hygiene tests for Track T162 (A-113 Frontend).
 * Context: Verifies ProjectAutoIconBanner states, ProjectEditorDialog wiring, Sidebar/Header/Home/Popover fallbacks, and line/CSS/D7 budgets.
 * Exports/Usage: Executed via `node --test --test-timeout=60000 packages/web-ui/tests/t162-project-auto-icon-ui-and-provenance.test.ts`.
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
import type { ProjectAutoIconMeta, ProjectSummary } from '../src/api/projectsClient.ts';
import type { ConversationRecord } from '../src/types/index.ts';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WEB_UI_ROOT = path.resolve(HERE, '..');
const REPO_ROOT = path.resolve(WEB_UI_ROOT, '../..');
const SAMPLE_MEDIA_HASH = 'a'.repeat(64);
const SAMPLE_LOCAL_MEDIA = `mbot-media://blobs/${SAMPLE_MEDIA_HASH}.png`;
const SAMPLE_GITHUB_MEDIA = `mbot-media://blobs/${'b'.repeat(64)}.png`;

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
  ProjectAutoIconBanner,
  formatAutoIconKindLabel,
  resolveEffectiveProjectIcon,
} = await import('../src/features/projects/index.ts');
const { ProjectEditorDialog } = await import('../src/features/projects/ProjectEditorDialog.tsx');
const { projectStore } = await import('../src/features/projects/projectStore.ts');
const { ProjectGroupHeaderRow } = await import('../src/features/sidebar/ProjectHeaderInlineRename.tsx');
const { ConversationHeaderProjectBadge } = await import('../src/features/chat/ConversationHeaderBadges.tsx');
const { NewCollaborationHome } = await import('../src/features/home/NewCollaborationHome.tsx');
const { WorkspacePopover } = await import('../src/features/home/HeroToolbarPopovers.tsx');

function makeProject(overrides: Partial<ProjectSummary> = {}): ProjectSummary {
  return {
    id: 'proj_t162',
    name: 'Cindy Demo',
    rootPath: '/workspace/cindy-demo',
    extraDirs: [],
    icon: null,
    autoIcon: null,
    autoIconMeta: null,
    instructions: '',
    worktreeEnabled: false,
    defaultBaseBranch: null,
    pinned: false,
    registered: true,
    trees: [{
      path: '/workspace/cindy-demo',
      name: 'main',
      branch: 'main',
      head: '1234567',
      isMain: true,
      isDirty: false,
      isOrphanPreparing: false,
      conversationCount: 1,
      activeTurnCount: 0,
    }],
    conversationCount: 1,
    runningConversationCount: 0,
    createdAt: '2026-12-13T00:00:00Z',
    updatedAt: '2026-12-13T01:00:00Z',
    ...overrides,
  };
}

function makeConv(id: string, cwd: string): ConversationRecord {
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
  };
}

function makeMeta(overrides: Partial<ProjectAutoIconMeta> = {}): ProjectAutoIconMeta {
  return {
    icon: SAMPLE_LOCAL_MEDIA,
    candidateIcon: null,
    source: 'src-tauri/icons/128x128.png',
    kind: 'local',
    candidate: false,
    checkedAt: 1_765_000_000_000,
    ...overrides,
  };
}

describe('T162 ProjectAutoIconBanner & Pure Helpers', () => {
  it('formats provenance labels and resolves effective project icon', () => {
    assert.equal(formatAutoIconKindLabel('local'), '本地文件');
    assert.equal(formatAutoIconKindLabel('website'), '项目官网');
    assert.equal(formatAutoIconKindLabel('github'), 'GitHub');
    assert.equal(formatAutoIconKindLabel('none'), '默认');

    assert.equal(resolveEffectiveProjectIcon(null), null);
    assert.equal(resolveEffectiveProjectIcon({ icon: null, autoIcon: null }), null);
    assert.equal(resolveEffectiveProjectIcon({ icon: null, autoIcon: 'emoji:🧭' }), 'emoji:🧭');
    assert.equal(resolveEffectiveProjectIcon({ icon: 'symbol:Rocket:blue', autoIcon: 'emoji:🧭' }), 'symbol:Rocket:blue');
  });

  it('renders loading, local/website provenance, manual override, GitHub candidate, and empty states', () => {
    const noop = () => undefined;

    const loadingHtml = renderToStaticMarkup(createElement(ProjectAutoIconBanner, {
      manualIcon: null, meta: null, loading: true, refreshing: false, canRefresh: true,
      onRestoreDefault: noop, onAdoptCandidate: noop, onRefresh: noop,
    }));
    assert.match(loadingHtml, /正在扫描项目图标…/);

    const localHtml = renderToStaticMarkup(createElement(ProjectAutoIconBanner, {
      manualIcon: null, meta: makeMeta(), loading: false, refreshing: false, canRefresh: true,
      onRestoreDefault: noop, onAdoptCandidate: noop, onRefresh: noop,
    }));
    assert.match(localHtml, /自动识别 · 本地文件 \(src-tauri\/icons\/128x128\.png\)/);
    assert.match(localHtml, /data-testid="project-icon-rescan-btn"/);
    assert.match(localHtml, /重新扫描/);

    const websiteHtml = renderToStaticMarkup(createElement(ProjectAutoIconBanner, {
      manualIcon: null,
      meta: makeMeta({ kind: 'website', source: 'https://cindy.dev' }),
      loading: false, refreshing: false, canRefresh: true,
      onRestoreDefault: noop, onAdoptCandidate: noop, onRefresh: noop,
    }));
    assert.match(websiteHtml, /自动识别 · 项目官网 \(https:\/\/cindy\.dev\)/);

    const candidateMeta = makeMeta({
      icon: null,
      candidateIcon: SAMPLE_GITHUB_MEDIA,
      source: 'https://github.com/acme',
      kind: 'github',
      candidate: true,
    });
    const candidateHtml = renderToStaticMarkup(createElement(ProjectAutoIconBanner, {
      manualIcon: null, meta: candidateMeta, loading: false, refreshing: false, canRefresh: true,
      onRestoreDefault: noop, onAdoptCandidate: noop, onRefresh: noop,
    }));
    assert.match(candidateHtml, /data-testid="project-auto-icon-candidate"/);
    assert.match(candidateHtml, /发现 GitHub 候选头像 \(https:\/\/github\.com\/acme\)/);
    assert.match(candidateHtml, /data-testid="project-icon-adopt-candidate-btn"/);
    assert.match(candidateHtml, /采用候选/);
    assert.match(candidateHtml, new RegExp(`/api/media/blobs/${'b'.repeat(64)}\\.png`));
    assert.doesNotMatch(candidateHtml, /未扫描到项目内图标/);

    const manualWithCandidateHtml = renderToStaticMarkup(createElement(ProjectAutoIconBanner, {
      manualIcon: 'symbol:Code2:blue',
      meta: makeMeta({ icon: SAMPLE_LOCAL_MEDIA, candidateIcon: SAMPLE_GITHUB_MEDIA, candidate: true, source: 'https://github.com/acme' }),
      loading: false, refreshing: false, canRefresh: true,
      onRestoreDefault: noop, onAdoptCandidate: noop, onRefresh: noop,
    }));
    assert.match(manualWithCandidateHtml, /已使用自定义图标 · 默认来源：https:\/\/github\.com\/acme/);
    assert.match(manualWithCandidateHtml, /data-testid="project-icon-restore-default-btn"/);
    assert.match(manualWithCandidateHtml, /恢复默认/);
    assert.match(manualWithCandidateHtml, /data-testid="project-icon-adopt-candidate-btn"/);

    const adoptedCandidateHtml = renderToStaticMarkup(createElement(ProjectAutoIconBanner, {
      manualIcon: SAMPLE_GITHUB_MEDIA,
      meta: candidateMeta,
      loading: false, refreshing: false, canRefresh: true,
      onRestoreDefault: noop, onAdoptCandidate: noop, onRefresh: noop,
    }));
    assert.match(adoptedCandidateHtml, /已使用自定义图标/);
    assert.match(adoptedCandidateHtml, /data-testid="project-icon-restore-default-btn"/);
    assert.doesNotMatch(adoptedCandidateHtml, /data-testid="project-icon-adopt-candidate-btn"/);

    const emptyHtml = renderToStaticMarkup(createElement(ProjectAutoIconBanner, {
      manualIcon: null,
      meta: makeMeta({ icon: null, candidateIcon: null, source: '', kind: 'none', candidate: false }),
      loading: false, refreshing: false, canRefresh: false,
      onRestoreDefault: noop, onAdoptCandidate: noop, onRefresh: noop,
    }));
    assert.match(emptyHtml, /未扫描到项目内图标，默认显示首字母方块/);
    assert.doesNotMatch(emptyHtml, /data-testid="project-icon-rescan-btn"/);
  });
});

describe('T162 ProjectEditorDialog Provenance & Preview Integration', () => {
  it('renders autoIcon provenance in edit mode, restore-default when overridden, and gates create mode on rootPath', () => {
    const autoProject = makeProject({
      icon: null,
      autoIcon: 'emoji:🧪',
      autoIconMeta: makeMeta({ icon: 'emoji:🧪', source: 'package.json', kind: 'local' }),
    });
    const autoEditHtml = renderToStaticMarkup(createElement(ProjectEditorDialog, {
      open: true, mode: 'edit', project: autoProject, onClose: () => undefined,
    }));
    assert.match(autoEditHtml, /🧪/);
    assert.match(autoEditHtml, /data-testid="project-auto-icon-banner"/);
    assert.match(autoEditHtml, /自动识别 · 本地文件 \(package\.json\)/);

    const overrideProject = makeProject({
      icon: 'emoji:🎯',
      autoIcon: 'emoji:🧪',
      autoIconMeta: makeMeta({ icon: 'emoji:🧪', source: 'package.json', kind: 'local' }),
    });
    const overrideHtml = renderToStaticMarkup(createElement(ProjectEditorDialog, {
      open: true, mode: 'edit', project: overrideProject, onClose: () => undefined,
    }));
    assert.match(overrideHtml, /🎯/);
    assert.match(overrideHtml, /已使用自定义图标 · 默认来源：package\.json/);
    assert.match(overrideHtml, /data-testid="project-icon-restore-default-btn"/);

    projectStore.resetForTests();
    projectStore.openCreateModal();
    const createEmptyHtml = renderToStaticMarkup(createElement(ProjectEditorDialog, {
      open: true, mode: 'create', onClose: () => undefined,
    }));
    assert.doesNotMatch(createEmptyHtml, /data-testid="project-auto-icon-banner"/);

    const createWithPathHtml = renderToStaticMarkup(createElement(ProjectEditorDialog, {
      open: true, mode: 'create', initialRootPath: '/workspace/local-app', onClose: () => undefined,
    }));
    assert.match(createWithPathHtml, /data-testid="project-auto-icon-banner"/);
    assert.match(createWithPathHtml, /未扫描到项目内图标，默认显示首字母方块/);
  });
});

describe('T162 Consistent project.icon ?? project.autoIcon Across All 4 UI Surfaces', () => {
  it('renders autoIcon fallback across Sidebar, Header, Home, and WorkspacePopover and prefers manual icon', () => {
    projectStore.resetForTests();
    const autoProj = makeProject({
      id: 'proj_auto',
      name: 'AutoApp',
      rootPath: '/workspace/cindy-demo',
      icon: null,
      autoIcon: SAMPLE_LOCAL_MEDIA,
    });
    const manualProj = makeProject({
      id: 'proj_auto',
      name: 'AutoApp',
      rootPath: '/workspace/cindy-demo',
      icon: 'emoji:🦄',
      autoIcon: SAMPLE_LOCAL_MEDIA,
    });
    const candidateOnlyProj = makeProject({
      id: 'proj_cand',
      name: 'CandApp',
      rootPath: '/workspace/cand-app',
      trees: [{
        path: '/workspace/cand-app',
        name: 'main',
        branch: 'main',
        head: '1234567',
        isMain: true,
        isDirty: false,
        isOrphanPreparing: false,
        conversationCount: 1,
        activeTurnCount: 0,
      }],
      icon: null,
      autoIcon: null,
      autoIconMeta: makeMeta({ icon: null, candidateIcon: SAMPLE_GITHUB_MEDIA, kind: 'github', candidate: true, source: 'https://github.com/acme' }),
    });

    // 1. Sidebar ProjectGroupHeaderRow
    const sidebarAuto = renderToStaticMarkup(createElement(ProjectGroupHeaderRow, {
      group: {
        groupKey: autoProj.rootPath,
        groupLabel: autoProj.name,
        kind: 'project',
        cwd: autoProj.rootPath,
        project: autoProj,
        latestUpdatedAt: autoProj.updatedAt,
        conversations: [makeConv('c1', autoProj.rootPath)],
      },
      isOpen: true,
      isThinking: false,
      onToggleCollapse: () => undefined,
    }));
    assert.match(sidebarAuto, new RegExp(`/api/media/blobs/${SAMPLE_MEDIA_HASH}\\.png`));

    const sidebarManual = renderToStaticMarkup(createElement(ProjectGroupHeaderRow, {
      group: {
        groupKey: manualProj.rootPath,
        groupLabel: manualProj.name,
        kind: 'project',
        cwd: manualProj.rootPath,
        project: manualProj,
        latestUpdatedAt: manualProj.updatedAt,
        conversations: [makeConv('c1', manualProj.rootPath)],
      },
      isOpen: true,
      isThinking: false,
      onToggleCollapse: () => undefined,
    }));
    assert.match(sidebarManual, /🦄/);

    // 2. ConversationHeaderProjectBadge
    const seedProjects = async (projects: readonly ProjectSummary[]) => {
      await projectStore.refreshProjects({
        baseUrl: 'http://127.0.0.1:1',
        fetchImpl: async () => new Response(JSON.stringify({ ok: true, data: { projects, defaultCreationRoot: '/workspace' } }), { status: 200 }),
      });
    };

    return seedProjects([autoProj, candidateOnlyProj]).then(async () => {
      const headerAuto = renderToStaticMarkup(createElement(ConversationHeaderProjectBadge, {
        conversation: makeConv('c1', autoProj.rootPath),
      }));
      assert.match(headerAuto, new RegExp(`/api/media/blobs/${SAMPLE_MEDIA_HASH}\\.png`));

      // Candidate-only project must still show monogram 'CA', NOT candidateIcon
      const headerCand = renderToStaticMarkup(createElement(ConversationHeaderProjectBadge, {
        conversation: makeConv('c2', candidateOnlyProj.rootPath),
      }));
      assert.match(headerCand, />CA</);
      assert.doesNotMatch(headerCand, new RegExp('b'.repeat(64)));

      // 3. NewCollaborationHome picker button
      const homeAuto = renderToStaticMarkup(createElement(NewCollaborationHome));
      assert.match(homeAuto, new RegExp(`/api/media/blobs/${SAMPLE_MEDIA_HASH}\\.png`));

      // 4. HeroToolbarPopovers WorkspacePopover
      const popoverAuto = renderToStaticMarkup(createElement(WorkspacePopover, {
        options: [{ cwd: autoProj.rootPath, basename: 'cindy-demo', sourceHint: 'project' }],
        projects: [autoProj],
        activeCwd: autoProj.rootPath,
        onSelectCwd: () => undefined,
      }));
      assert.match(popoverAuto, new RegExp(`/api/media/blobs/${SAMPLE_MEDIA_HASH}\\.png`));

      // Manual override wins in Header, Home, Popover
      await seedProjects([manualProj]);
      const headerManual = renderToStaticMarkup(createElement(ConversationHeaderProjectBadge, {
        conversation: makeConv('c1', manualProj.rootPath),
      }));
      assert.match(headerManual, /🦄/);

      const homeManual = renderToStaticMarkup(createElement(NewCollaborationHome));
      assert.match(homeManual, /🦄/);

      const popoverManual = renderToStaticMarkup(createElement(WorkspacePopover, {
        options: [{ cwd: manualProj.rootPath, basename: 'cindy-demo', sourceHint: 'project' }],
        projects: [manualProj],
        activeCwd: manualProj.rootPath,
        onSelectCwd: () => undefined,
      }));
      assert.match(popoverManual, /🦄/);
    });
  });
});

describe('T162 Architectural Budgets, CSS & D7 Hygiene', () => {
  it('enforces file/function line limits, zero backdrop-filter, and zero hardcoded home paths', () => {
    const ownedFiles = [
      'packages/web-ui/src/features/projects/ProjectAutoIconBanner.tsx',
      'packages/web-ui/src/features/projects/ProjectEditorDialog.tsx',
      'packages/web-ui/src/features/projects/ProjectAvatar.tsx',
      'packages/web-ui/src/features/projects/projects.css',
      'packages/web-ui/src/features/projects/index.ts',
      'packages/web-ui/src/features/sidebar/ProjectGroupSection.tsx',
      'packages/web-ui/src/features/chat/ConversationHeaderBadges.tsx',
      'packages/web-ui/src/features/home/NewCollaborationHome.tsx',
      'packages/web-ui/src/features/home/HeroToolbarPopovers.tsx',
    ];
    const macHomeNeedle = ['', 'Users', ''].join('/');
    for (const rel of ownedFiles) {
      const abs = path.join(REPO_ROOT, rel);
      const raw = fs.readFileSync(abs, 'utf8');
      const lines = raw.split(/\r?\n/).length;
      const limit = rel.endsWith('ProjectAutoIconBanner.tsx') ? 180
        : (rel.endsWith('ProjectEditorDialog.tsx') || rel.endsWith('ProjectGroupSection.tsx')) ? 495 : 500;
      assert.ok(lines <= limit, `${rel} exceeded line budget (${lines} > ${limit})`);
      assert.equal(raw.includes(macHomeNeedle), false, `${rel} contains hardcoded home path`);
      if (rel.endsWith('.css')) {
        assert.equal(/backdrop-filter/i.test(raw), false, `${rel} must not use backdrop-filter`);
      }
      if (rel.endsWith('.ts') || rel.endsWith('.tsx')) {
        const sf = ts.createSourceFile(abs, raw, ts.ScriptTarget.ES2022, true);
        const visit = (node: ts.Node) => {
          if (ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node) || ts.isArrowFunction(node)) {
            const start = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line;
            const end = sf.getLineAndCharacterOfPosition(node.getEnd()).line;
            if (ts.isFunctionDeclaration(node) && node.name) {
              assert.ok(end - start + 1 <= 50, `${rel}:${node.name.text} exceeded 50L (${end - start + 1}L)`);
            }
          }
          ts.forEachChild(node, visit);
        };
        visit(sf);
      }
    }
    const selfRaw = fs.readFileSync(fileURLToPath(import.meta.url), 'utf8');
    assert.equal(selfRaw.includes(macHomeNeedle), false, 'test file must stay D7 clean');
  });
});
