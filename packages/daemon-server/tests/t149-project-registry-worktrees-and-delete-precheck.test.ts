/**
 * Purpose: Track T149 (A-100) unit and HTTP integration tests for project registry, worktree folding, URL safety, and delete precheck.
 * Context: Tests worktree-path-folding, project-repository-url, project-store, project-service, and /api/projects* HTTP endpoints.
 * Exports/Usage: Executed via `node --test --test-timeout=60000 packages/daemon-server/tests/t149-project-registry-worktrees-and-delete-precheck.test.ts`.
 * Prerequisites: Node >= 22.18.0, git CLI, ../src/projects/*, ../src/http/daemon-http-server.ts.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import type {
  ConversationRecord,
  DaemonServiceFacade,
  RoutineRecord,
  WorkbenchSettings,
} from '../src/contracts.ts';
import { createDaemonHttpServer, type DaemonHttpServer } from '../src/http/daemon-http-server.ts';
import {
  ProjectService,
  ProjectStore,
  allocateExclusiveDirectory,
  cloneGitRepository,
  foldWorktreePath,
  inspectProjectCandidatePath,
  parseAndValidateGitRepositoryUrl,
  resolveGitWorktreeMainRoot,
  resolveProjectRootForConversation,
  type DeleteProjectResult,
  type ListProjectsResult,
  type ProjectDeletePreview,
  type ProjectSummary,
  type ProjectTreeEntry,
} from '../src/projects/index.ts';
import { createIsolatedWorktree } from '../src/orchestrator/git-worktree-manager.ts';

const tempDirs: string[] = [];
const stores: ProjectStore[] = [];
const servers: DaemonHttpServer[] = [];

function makeTempDir(prefix = 'mbot-t149-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return fs.realpathSync(dir);
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' });
}

function initGitRepo(dir: string): string {
  fs.mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-b', 'main');
  git(dir, 'config', 'user.email', 't149@example.com');
  git(dir, 'config', 'user.name', 'T149 Runner');
  fs.writeFileSync(path.join(dir, 'README.md'), '# T149 Project\n');
  git(dir, 'add', '.');
  git(dir, 'commit', '-m', 'init');
  return fs.realpathSync(dir);
}

function makeConv(overrides: Partial<ConversationRecord> & { id: string; cwd: string }): ConversationRecord {
  const now = '2026-12-13T00:00:00.000Z';
  return {
    kind: 'dm',
    title: overrides.title ?? overrides.id,
    replyMode: 'lead',
    keepAlive: true,
    members: [],
    archivedAt: null,
    trashedAt: null,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

async function requestJson<T>(url: string, init?: RequestInit): Promise<{ status: number; body: { ok: boolean; data?: T; error?: { code: string; message: string } } }> {
  const res = await fetch(url, {
    ...init,
    headers: { 'Content-Type': 'application/json', ...(init?.headers ?? {}) },
  });
  const body = (await res.json()) as { ok: boolean; data?: T; error?: { code: string; message: string } };
  return { status: res.status, body };
}

afterEach(async () => {
  while (servers.length > 0) await servers.pop()!.stop();
  while (stores.length > 0) stores.pop()!.close();
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe('T149 Worktree Path Folding & Registration Guards', () => {
  it('folds POSIX and Windows MBot sibling and in-repo/Cindy/XDT/Claude worktrees back to baseRepoPath', () => {
    const posixCases: Array<[string, string, string, string]> = [
      ['/var/work/.mbot-worktrees/alpha/feat-login', '/var/work/alpha', 'feat-login', 'mbot-sibling'],
      ['/var/work/alpha/.mbot-worktrees/fix-1', '/var/work/alpha', 'fix-1', 'mbot-in-repo'],
      ['/var/work/alpha/.cindy-worktrees/wt-cindy', '/var/work/alpha', 'wt-cindy', 'cindy'],
      ['/var/work/alpha/.xdt-worktrees/wt-xdt', '/var/work/alpha', 'wt-xdt', 'xdt'],
      ['/var/work/alpha/.worktrees/wt-generic', '/var/work/alpha', 'wt-generic', 'worktrees'],
      ['/var/work/alpha/.claude/worktrees/wt-claude', '/var/work/alpha', 'wt-claude', 'claude'],
    ];
    for (const [input, expectedBase, expectedName, expectedKind] of posixCases) {
      const folded = foldWorktreePath(input);
      assert.ok(folded, `Expected fold for ${input}`);
      assert.equal(folded.baseRepoPath, expectedBase);
      assert.equal(folded.worktreeName, expectedName);
      assert.equal(folded.containerKind, expectedKind);
    }

    const winSibling = foldWorktreePath('D:\\dev\\.mbot-worktrees\\beta\\feat-win');
    assert.deepEqual(winSibling, {
      baseRepoPath: 'D:\\dev\\beta',
      worktreeName: 'feat-win',
      containerKind: 'mbot-sibling',
      worktreePath: 'D:\\dev\\.mbot-worktrees\\beta\\feat-win',
    });

    const winClaude = foldWorktreePath('C:\\work\\beta\\.claude\\worktrees\\wt-2');
    assert.deepEqual(winClaude, {
      baseRepoPath: 'C:\\work\\beta',
      worktreeName: 'wt-2',
      containerKind: 'claude',
      worktreePath: 'C:\\work\\beta\\.claude\\worktrees\\wt-2',
    });

    assert.equal(foldWorktreePath('/var/work/alpha'), null);
    assert.equal(foldWorktreePath('D:\\work\\alpha'), null);
  });

  it('detects real git worktrees via git rev-parse --git-common-dir and flags group workspace dirs', async () => {
    const root = makeTempDir();
    const stateDir = path.join(root, 'state');
    const repo = initGitRepo(path.join(root, 'my-repo'));
    const customWt = path.join(root, 'custom-linked-wt');
    git(repo, 'worktree', 'add', '-b', 'feat/custom', customWt);

    const commonMain = await resolveGitWorktreeMainRoot(customWt);
    assert.equal(commonMain, repo);
    assert.equal(await resolveGitWorktreeMainRoot(repo), null);

    const wtInspection = await inspectProjectCandidatePath(customWt, { stateDir });
    assert.equal(wtInspection.isChildWorktree, true);
    assert.equal(wtInspection.suggestedBaseRepoPath, repo);

    const groupDir = path.join(stateDir, 'workspaces', 'groups', 'grp-1');
    fs.mkdirSync(groupDir, { recursive: true });
    const groupInspection = await inspectProjectCandidatePath(groupDir, { stateDir });
    assert.equal(groupInspection.isGroupWorkspace, true);

    const resolvedGroupConv = resolveProjectRootForConversation(
      makeConv({ id: 'c1', kind: 'group', cwd: groupDir, meta: { projectDir: repo } }),
      stateDir,
    );
    assert.equal(resolvedGroupConv.projectRootPath, repo);

    const resolvedCindyWtConv = resolveProjectRootForConversation(
      makeConv({ id: 'c2', cwd: path.join(repo, '.cindy-worktrees', 'feat-ui') }),
      stateDir,
    );
    assert.equal(resolvedCindyWtConv.projectRootPath, repo);
  });
});

describe('T149 Safe Git Repository URL Parser & Cloner', () => {
  it('accepts https, ssh, and scp git URLs and derives sanitized project names', () => {
    assert.deepEqual(parseAndValidateGitRepositoryUrl('https://github.com/acme/hello-world.git'), {
      normalizedUrl: 'https://github.com/acme/hello-world.git',
      protocol: 'https',
      defaultProjectName: 'hello-world',
    });
    assert.deepEqual(parseAndValidateGitRepositoryUrl('ssh://git@git.example.com:2222/team/Core_App.git'), {
      normalizedUrl: 'ssh://git@git.example.com:2222/team/Core_App.git',
      protocol: 'ssh',
      defaultProjectName: 'Core_App',
    });
    assert.deepEqual(parseAndValidateGitRepositoryUrl('git@github.com:octocat/Spoon-Knife.git'), {
      normalizedUrl: 'git@github.com:octocat/Spoon-Knife.git',
      protocol: 'scp',
      defaultProjectName: 'Spoon-Knife',
    });
  });

  it('rejects local paths, file://, traversal, whitespace, ext::, and option-injection URLs', () => {
    const invalidUrls = [
      '',
      '/tmp/local-repo',
      './local-repo',
      '../escape-repo',
      'C:\\work\\repo',
      'file:///tmp/local-repo',
      'http://github.com/acme/repo.git',
      'https://github.com/acme/../evil.git',
      'git@github.com:acme/../evil.git',
      'ext::sh -c touch',
      'https://github.com/acme/ext::evil.git',
      '-u/tmp/evil',
      '--upload-pack=sh',
      'https://github.com/acme/repo.git\n--help',
      'git@C:\\work\\repo',
    ];
    for (const url of invalidUrls) {
      assert.throws(() => parseAndValidateGitRepositoryUrl(url), /INVALID_REPOSITORY_URL|Repository URL|Only https|Git repository|forbidden/i, `Expected rejection for: ${url}`);
    }
  });

  it('allocates exclusive non-overwriting directories and clones via bounded runner', async () => {
    const parent = makeTempDir();
    const d1 = await allocateExclusiveDirectory(parent, 'my-app');
    const d2 = await allocateExclusiveDirectory(parent, 'my-app');
    const d3 = await allocateExclusiveDirectory(parent, 'my-app');
    assert.equal(path.basename(d1.path), 'my-app');
    assert.equal(path.basename(d2.path), 'my-app-2');
    assert.equal(path.basename(d3.path), 'my-app-3');

    const bareSource = makeTempDir('mbot-bare-');
    const seed = initGitRepo(path.join(bareSource, 'seed'));
    const bareRepo = path.join(bareSource, 'demo.git');
    execFileSync('git', ['clone', '--bare', seed, bareRepo], { encoding: 'utf8' });

    const cloneDest = await allocateExclusiveDirectory(parent, 'cloned-demo');
    const parsed = await cloneGitRepository({
      repositoryUrl: 'https://github.com/acme/cloned-demo.git',
      destinationDir: cloneDest.path,
      cloneRunner: async ({ destinationDir }) => {
        execFileSync('git', ['clone', '--no-recurse-submodules', '--', bareRepo, destinationDir], {
          env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
          encoding: 'utf8',
        });
      },
    });
    assert.equal(parsed.defaultProjectName, 'cloned-demo');
    assert.equal(fs.existsSync(path.join(cloneDest.path, 'README.md')), true);
  });
});

describe('T149 ProjectStore SQLite CRUD & Default Creation Root', () => {
  it('bootstraps workspace_projects lazily with WAL, validates icons/extraDirs, and infers defaultCreationRoot', () => {
    const stateDir = makeTempDir();
    const store = new ProjectStore({ stateDir });
    stores.push(store);

    const root1 = makeTempDir('mbot-p1-');
    const root2Parent = makeTempDir('mbot-parent-');
    const root2 = path.join(root2Parent, 'alpha');
    const root3 = path.join(root2Parent, 'beta');
    fs.mkdirSync(root2, { recursive: true });
    fs.mkdirSync(root3, { recursive: true });

    const extra1 = makeTempDir('mbot-extra1-');
    const created = store.createProject({
      name: 'Alpha',
      rootPath: root2,
      extraDirs: [extra1, extra1],
      icon: 'symbol:FolderGit2:#3b82f6',
      instructions: 'Keep tests fast.',
      worktreeEnabled: true,
      defaultBaseBranch: 'main',
      pinned: true,
    });
    assert.equal(created.extraDirs.length, 1);
    assert.equal(created.icon, 'symbol:FolderGit2:#3b82f6');
    assert.equal(created.worktreeEnabled, true);
    assert.equal(created.pinned, true);
    assert.equal(fs.existsSync(path.join(stateDir, 'projects.sqlite')), true);

    assert.throws(() => store.createProject({ name: 'Dup', rootPath: root2 }), /already registered/i);

    const updatedText = store.updateProject(created.id, { icon: 'text:AL:indigo' });
    assert.equal(updatedText.icon, 'text:AL:indigo');
    const updatedEmoji = store.updateProject(created.id, { icon: 'emoji:🚀' });
    assert.equal(updatedEmoji.icon, 'emoji:🚀');
    const updatedMedia = store.updateProject(created.id, { icon: 'mbot-media://blob-123' });
    assert.equal(updatedMedia.icon, 'mbot-media://blob-123');
    assert.throws(() => store.updateProject(created.id, { icon: 'invalid:icon' }), /Invalid project icon/i);

    const insideChild = path.join(root2, 'nested');
    fs.mkdirSync(insideChild, { recursive: true });
    assert.throws(() => store.updateProject(created.id, { extraDirs: [insideChild] }), /overlaps/i);

    const elevenDirs = Array.from({ length: 11 }, (_, idx) => path.join(root1, `extra-${idx}`));
    assert.throws(() => store.updateProject(created.id, { extraDirs: elevenDirs }), /cannot exceed 10/i);

    store.createProject({ name: 'Beta', rootPath: root3 });
    assert.equal(store.inferDefaultCreationRoot(), fs.realpathSync(root2Parent));

    const emptyStore = new ProjectStore();
    stores.push(emptyStore);
    const fallbackRoot = emptyStore.inferDefaultCreationRoot([], path.join(root1, 'fake-home'));
    assert.equal(fallbackRoot, path.join(path.resolve(root1, 'fake-home'), 'Projects'));
  });
});

describe('T149 Dual-Source ProjectService, Multi-Worktree Aggregation & Delete Precheck HTTP API', () => {
  it('supports dual-source create, worktree aggregation, patch, delete-preview, and safe delete preserving rootPath', async () => {
    const root = makeTempDir();
    const stateDir = path.join(root, 'state');
    const creationRoot = path.join(root, 'projects');
    fs.mkdirSync(creationRoot, { recursive: true });
    const repoA = initGitRepo(path.join(creationRoot, 'repo-a'));
    const repoB = initGitRepo(path.join(root, 'external', 'repo-b'));
    const extraDir = path.join(root, 'shared-lib');
    fs.mkdirSync(extraDir, { recursive: true });

    const cleanWt = await createIsolatedWorktree({ repoRoot: repoA, branchName: 'feat/clean', taskLabel: 'clean' });
    const dirtyWt = await createIsolatedWorktree({ repoRoot: repoA, branchName: 'feat/dirty', taskLabel: 'dirty' });
    fs.writeFileSync(path.join(dirtyWt.path, 'UNCOMMITTED.txt'), 'dirty change\n');

    const discoveredCindyWt = path.join(repoB, '.cindy-worktrees', 'feat-cindy');
    fs.mkdirSync(discoveredCindyWt, { recursive: true });

    const conversations: ConversationRecord[] = [
      makeConv({ id: 'conv-main', cwd: repoA }),
      makeConv({ id: 'conv-clean-wt', cwd: cleanWt.path }),
      makeConv({ id: 'conv-dirty-wt', cwd: dirtyWt.path }),
      makeConv({ id: 'conv-cindy', cwd: discoveredCindyWt }),
    ];
    const archivedIds: string[] = [];
    const routines: RoutineRecord[] = [
      {
        id: 'rt-1', name: 'Watch', partnerId: 'lead', harness: 'claude-code', conversationId: 'conv-main',
        threadId: null, prompt: 'check', scheduleKind: 'interval', intervalMs: 60_000, enabled: true,
        persistentSession: false, silentWhenIdle: true, createdAt: '2026-12-13T00:00:00.000Z', updatedAt: '2026-12-13T00:00:00.000Z',
      },
    ];

    const fakeFacade = {
      getHealth: () => ({ ok: true, keepDaemonAlive: true, daemonPid: process.pid, activeSessions: 0, latestSeq: 0, partnerCount: 0, stateDir, broker: { enabled: false, healthy: true, status: 'in-process', pid: null, url: null, activeSessions: 0 } }),
      getSettings: () => ({ defaultCwd: creationRoot }) as WorkbenchSettings,
      listConversations: () => conversations,
      listRoutines: () => routines,
      listActiveTurns: () => [{ daemonSessionId: 'ds-1', turnId: 't-1', partnerId: 'lead', conversationId: 'conv-dirty-wt', threadId: null, status: 'running', textBuffer: '', thinkingBuffer: '', toolCalls: {}, toolCallOrder: [], startedAt: '', updatedAt: '' }],
      setConversationArchived: async (id: string, archived: boolean) => {
        const target = conversations.find((c) => c.id === id);
        if (target && archived) {
          target.archivedAt = '2026-12-13T01:00:00.000Z';
          archivedIds.push(id);
        }
      },
    } as unknown as DaemonServiceFacade;

    const server = createDaemonHttpServer(fakeFacade, { host: '127.0.0.1', port: 0, stateDir, webUiDistDir: false, keepaliveMs: 0 });
    servers.push(server);
    const { baseUrl } = await server.start();

    // 1. Reject registering child worktree and group workspace directly
    const rejectWt = await requestJson<ProjectSummary>(`${baseUrl}/api/projects`, {
      method: 'POST',
      body: JSON.stringify({ source: 'local', rootPath: cleanWt.path }),
    });
    assert.equal(rejectWt.status, 400);
    assert.equal(rejectWt.body.error?.code, 'CHILD_WORKTREE_FORBIDDEN');
    assert.ok(rejectWt.body.error?.message.includes(repoA));

    const groupDir = path.join(stateDir, 'workspaces', 'groups', 'grp-x');
    fs.mkdirSync(groupDir, { recursive: true });
    const rejectGrp = await requestJson<ProjectSummary>(`${baseUrl}/api/projects`, {
      method: 'POST',
      body: JSON.stringify({ source: 'local', rootPath: groupDir }),
    });
    assert.equal(rejectGrp.status, 400);
    assert.equal(rejectGrp.body.error?.code, 'GROUP_WORKSPACE_FORBIDDEN');

    // 2. Register existing local folder + reuse on duplicate POST
    const createdA = await requestJson<ProjectSummary>(`${baseUrl}/api/projects`, {
      method: 'POST',
      body: JSON.stringify({ source: 'local', rootPath: repoA }),
    });
    assert.equal(createdA.status, 201);
    const projA = createdA.body.data!;
    assert.equal(projA.name, 'repo-a');
    assert.equal(projA.rootPath, repoA);

    const reusedA = await requestJson<ProjectSummary>(`${baseUrl}/api/projects`, {
      method: 'POST',
      body: JSON.stringify({ source: 'local', rootPath: repoA }),
    });
    assert.equal(reusedA.status, 200);
    assert.equal(reusedA.body.data?.id, projA.id);
    assert.equal(reusedA.body.data?.reused, true);

    // 3. Create new empty local folder with exclusive -2 allocation + takenNames dedup
    const new1 = await requestJson<ProjectSummary>(`${baseUrl}/api/projects`, {
      method: 'POST',
      body: JSON.stringify({ source: 'local', name: 'fresh-app', creationRoot }),
    });
    assert.equal(new1.status, 201);
    assert.equal(new1.body.data?.name, 'fresh-app');
    assert.equal(fs.existsSync(new1.body.data!.rootPath), true);

    const new2 = await requestJson<ProjectSummary>(`${baseUrl}/api/projects`, {
      method: 'POST',
      body: JSON.stringify({ source: 'local', name: 'fresh-app', creationRoot }),
    });
    assert.equal(new2.status, 201);
    assert.equal(new2.body.data?.name, 'fresh-app-2');
    assert.equal(path.basename(new2.body.data!.rootPath), 'fresh-app-2');

    // 4. GET /api/projects merges registered (including 0-chat fresh-app) & discovered (repoB via .cindy-worktrees)
    const listed = await requestJson<ListProjectsResult>(`${baseUrl}/api/projects`);
    assert.equal(listed.status, 200);
    assert.equal(listed.body.data?.defaultCreationRoot, fs.realpathSync(creationRoot));
    const listedA = listed.body.data?.projects.find((p) => p.id === projA.id)!;
    assert.equal(listedA.registered, true);
    assert.equal(listedA.conversationCount, 3);
    assert.equal(listedA.runningConversationCount, 1);
    assert.equal(listedA.trees.length, 3);
    const listedB = listed.body.data?.projects.find((p) => p.rootPath === repoB)!;
    assert.equal(listedB.registered, false);
    assert.equal(listedB.conversationCount, 1);

    // 5. GET /api/projects/:id/trees + POST /api/projects/:id/worktrees
    const treesRes = await requestJson<{ trees: ProjectTreeEntry[] }>(`${baseUrl}/api/projects/${projA.id}/trees`);
    assert.equal(treesRes.status, 200);
    assert.equal(treesRes.body.data?.trees.length, 3);

    const newWtRes = await requestJson<ProjectTreeEntry>(`${baseUrl}/api/projects/${projA.id}/worktrees`, {
      method: 'POST',
      body: JSON.stringify({ branchName: 'feat/sidebar-tree', taskLabel: 'sidebar-tree' }),
    });
    assert.equal(newWtRes.status, 201);
    assert.equal(newWtRes.body.data?.branch, 'feat/sidebar-tree');

    // 6. PATCH /api/projects/:id
    const patched = await requestJson<ProjectSummary>(`${baseUrl}/api/projects/${projA.id}`, {
      method: 'PATCH',
      body: JSON.stringify({
        name: 'Repo A Renamed',
        icon: 'emoji:⚡',
        extraDirs: [extraDir],
        instructions: 'Always run tests.',
        worktreeEnabled: true,
        defaultBaseBranch: 'main',
        pinned: true,
      }),
    });
    assert.equal(patched.status, 200);
    assert.equal(patched.body.data?.name, 'Repo A Renamed');
    assert.deepEqual(patched.body.data?.extraDirs, [fs.realpathSync(extraDir)]);

    // 7. GET /api/projects/:id/delete-preview
    const previewRes = await requestJson<ProjectDeletePreview>(`${baseUrl}/api/projects/${projA.id}/delete-preview`);
    assert.equal(previewRes.status, 200);
    const preview = previewRes.body.data!;
    assert.equal(preview.runningConversationCount, 1);
    assert.equal(preview.conversationCount, 3);
    assert.equal(preview.attachedRoutineCount, 1);
    assert.equal(preview.dirtyWorktreeCount, 1);
    assert.equal(preview.cleanManagedWorktreeCount, 2);

    // 8. DELETE /api/projects/:id preserves primary rootPath, removes only clean worktrees, archives conversations
    const delRes = await requestJson<DeleteProjectResult>(`${baseUrl}/api/projects/${projA.id}`, {
      method: 'DELETE',
      body: JSON.stringify({
        alsoRemoveCleanWorktrees: true,
        forceRemoveDirtyWorktrees: false,
        archiveConversations: true,
      }),
    });
    assert.equal(delRes.status, 200);
    assert.equal(delRes.body.data?.rootPathPreserved, true);
    assert.equal(fs.existsSync(repoA), true);
    assert.equal(fs.existsSync(path.join(repoA, 'README.md')), true);
    assert.equal(fs.existsSync(cleanWt.path), false);
    assert.equal(fs.existsSync(dirtyWt.path), true);
    assert.deepEqual(archivedIds.sort(), ['conv-clean-wt', 'conv-dirty-wt', 'conv-main']);

    // Verify deleted + archived project no longer appears in GET /api/projects
    const afterDeleteList = await requestJson<ListProjectsResult>(`${baseUrl}/api/projects`);
    assert.equal(afterDeleteList.body.data?.projects.some((p) => p.rootPath === repoA), false);

    // 9. Source B clone via ProjectService with mocked local-bare cloneRunner
    const storeB = new ProjectStore({ stateDir });
    stores.push(storeB);
    const bareSeed = initGitRepo(path.join(root, 'bare-seed'));
    const bareRemote = path.join(root, 'remote.git');
    execFileSync('git', ['clone', '--bare', bareSeed, bareRemote], { encoding: 'utf8' });
    const serviceWithClone = new ProjectService({
      facade: fakeFacade,
      store: storeB,
      stateDir,
      cloneRunner: async ({ destinationDir }) => {
        execFileSync('git', ['clone', '--no-recurse-submodules', '--', bareRemote, destinationDir], { encoding: 'utf8' });
      },
    });
    const clonedProj = await serviceWithClone.createProject({
      source: 'clone',
      repositoryUrl: 'https://github.com/acme/widget-kit.git',
      creationRoot,
    });
    assert.equal(clonedProj.name, 'widget-kit');
    assert.equal(fs.existsSync(path.join(clonedProj.rootPath, 'README.md')), true);
  });

  it('supports autoResolveWorktree, forceRemoveDirtyWorktrees, rootPath lookup, and failed-clone cleanup', async () => {
    const root = makeTempDir();
    const stateDir = path.join(root, 'state');
    const creationRoot = path.join(root, 'projects');
    fs.mkdirSync(creationRoot, { recursive: true });
    const repo = initGitRepo(path.join(creationRoot, 'gamma'));
    const dirtyWt = await createIsolatedWorktree({ repoRoot: repo, branchName: 'feat/dirty-force', taskLabel: 'dirty-force' });
    fs.writeFileSync(path.join(dirtyWt.path, 'DIRTY.txt'), 'uncommitted\n');

    const fakeFacade = {
      getHealth: () => ({ ok: true, keepDaemonAlive: true, daemonPid: process.pid, activeSessions: 0, latestSeq: 0, partnerCount: 0, stateDir, broker: { enabled: false, healthy: true, status: 'in-process', pid: null, url: null, activeSessions: 0 } }),
      getSettings: () => ({ defaultCwd: creationRoot }) as WorkbenchSettings,
      listConversations: () => [],
    } as unknown as DaemonServiceFacade;

    const server = createDaemonHttpServer(fakeFacade, { host: '127.0.0.1', port: 0, stateDir, webUiDistDir: false, keepaliveMs: 0 });
    servers.push(server);
    const { baseUrl } = await server.start();

    const created = await requestJson<ProjectSummary>(`${baseUrl}/api/projects`, {
      method: 'POST',
      body: JSON.stringify({ source: 'local', rootPath: dirtyWt.path, autoResolveWorktree: true }),
    });
    assert.equal(created.status, 201);
    assert.equal(created.body.data?.rootPath, repo);

    const treesByPath = await requestJson<{ trees: ProjectTreeEntry[] }>(
      `${baseUrl}/api/projects/${encodeURIComponent(repo)}/trees`,
    );
    assert.equal(treesByPath.status, 200);
    assert.equal(treesByPath.body.data?.trees.length, 2);

    const delForced = await requestJson<DeleteProjectResult>(`${baseUrl}/api/projects/${created.body.data!.id}`, {
      method: 'DELETE',
      body: JSON.stringify({ forceRemoveDirtyWorktrees: true }),
    });
    assert.equal(delForced.status, 200);
    assert.equal(fs.existsSync(dirtyWt.path), false);
    assert.equal(fs.existsSync(repo), true);

    const failingStore = new ProjectStore({ stateDir });
    stores.push(failingStore);
    const failingCloneSvc = new ProjectService({
      facade: fakeFacade,
      store: failingStore,
      stateDir,
      cloneRunner: async () => {
        throw Object.assign(new Error('network down'), { status: 502, code: 'GIT_CLONE_FAILED' });
      },
    });
    await assert.rejects(
      () => failingCloneSvc.createProject({ source: 'clone', repositoryUrl: 'https://github.com/acme/fail-kit.git', creationRoot }),
      /network down/,
    );
    assert.equal(fs.existsSync(path.join(creationRoot, 'fail-kit')), false);
  });
});
