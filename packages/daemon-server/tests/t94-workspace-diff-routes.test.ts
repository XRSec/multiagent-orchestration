/**
 * Purpose: Integration tests for Track T94 GET /api/files/diff route across uncommitted, branch, turn, multi-root, non-git, and truncation scenarios.
 * Context: Exercises packages/daemon-server/src/http/workspace-diff-routes.ts via real local HTTP server and isolated temporary git repos.
 * Exports/Usage: Executed via `node --test packages/daemon-server/tests/t94-workspace-diff-routes.test.ts`.
 * Prerequisites: Node >= 22.18.0, git CLI, ../src/contracts.ts, ../src/http/daemon-http-server.ts.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import type { ConversationRecord, DaemonServiceFacade, WorkbenchSettings } from '../src/contracts.ts';
import { createDaemonHttpServer, type DaemonHttpServer } from '../src/http/daemon-http-server.ts';
import type { WorkspaceDiffResponseData } from '../src/http/workspace-diff-routes.ts';

const tempDirs: string[] = [];
const servers: DaemonHttpServer[] = [];

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' });
}

function initGitRepo(dir: string, initialBranch = 'main'): string {
  fs.mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-b', initialBranch);
  git(dir, 'config', 'user.email', 'test@example.com');
  git(dir, 'config', 'user.name', 'Test Runner');
  return fs.realpathSync(dir);
}

function makeConv(id: string, cwd: string, extraDirs?: string[]): ConversationRecord {
  return {
    id, kind: 'group', title: 'T94 Diff Test', replyMode: 'lead', cwd, keepAlive: true, members: [],
    createdAt: '2026-12-11T00:00:00.000Z', updatedAt: '2026-12-11T00:00:00.000Z',
    archivedAt: null, trashedAt: null, meta: extraDirs ? { extraDirs } : undefined,
  };
}

async function startDiffServer(
  defaultCwd: string,
  conversations: ReadonlyMap<string, ConversationRecord>,
  blackboardEntriesByConv?: ReadonlyMap<string, Array<{ id: string; rawMessageId: string | null; touchedFiles: string[] }>>,
): Promise<string> {
  const fakeFacade = {
    getSettings: () => ({ defaultCwd }) as WorkbenchSettings,
    getConversation: (id: string) => conversations.get(id),
    listMessages: () => [],
    workflowBlackboard: blackboardEntriesByConv
      ? {
          readBlackboardFiltered: ({ conversationId }: { conversationId?: string }) => ({
            entries: (conversationId ? blackboardEntriesByConv.get(conversationId) : undefined) ?? [],
          }),
        }
      : undefined,
  } as unknown as DaemonServiceFacade;
  const server = createDaemonHttpServer(fakeFacade, { host: '127.0.0.1', port: 0, webUiDistDir: false, keepaliveMs: 0 });
  servers.push(server);
  const addr = await server.start();
  return addr.baseUrl;
}

afterEach(async () => {
  while (servers.length > 0) await servers.pop()!.stop();
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe('T94 GET /api/files/diff', () => {
  it('returns uncommitted modified, staged added, deleted, and untracked text files with ignoreWhitespace support', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mbot-t94-diff-'));
    tempDirs.push(root);
    const repo = initGitRepo(path.join(root, 'repo'));
    fs.writeFileSync(path.join(repo, 'app.ts'), 'const x = 1;\nconst y = 2;\n');
    fs.writeFileSync(path.join(repo, 'old.ts'), 'export const old = true;\n');
    git(repo, 'add', '.');
    git(repo, 'commit', '-m', 'init');

    fs.writeFileSync(path.join(repo, 'app.ts'), 'const x =   1;\nconst y = 3;\n');
    fs.writeFileSync(path.join(repo, 'staged.ts'), 'export const staged = 1;\n');
    git(repo, 'add', 'staged.ts');
    fs.unlinkSync(path.join(repo, 'old.ts'));
    fs.writeFileSync(path.join(repo, 'untracked.txt'), 'hello\nworld\n');

    const baseUrl = await startDiffServer(repo, new Map());
    const res = await fetch(`${baseUrl}/api/files/diff?cwd=${encodeURIComponent(repo)}&scope=uncommitted`);
    assert.equal(res.status, 200);
    const body = (await res.json()) as { ok: true; data: WorkspaceDiffResponseData };
    assert.equal(body.data.isGitRepo, true);
    assert.equal(body.data.repoRoot, repo);
    assert.equal(body.data.branch, 'main');
    assert.equal(body.data.scope, 'uncommitted');

    const byPath = new Map(body.data.files.map((f) => [f.path, f]));
    assert.equal(byPath.get('app.ts')?.status, 'modified');
    assert.equal(byPath.get('staged.ts')?.status, 'added');
    assert.equal(byPath.get('old.ts')?.status, 'deleted');
    assert.equal(byPath.get('untracked.txt')?.status, 'untracked');
    assert.equal(byPath.get('untracked.txt')?.additions, 2);
    assert.ok(byPath.get('app.ts')?.hunks[0]?.lines.some((l) => l.kind === 'add' && l.text === 'const x =   1;'));

    const wsRes = await fetch(`${baseUrl}/api/files/diff?cwd=${encodeURIComponent(repo)}&scope=uncommitted&ignoreWhitespace=1`);
    const wsBody = (await wsRes.json()) as { ok: true; data: WorkspaceDiffResponseData };
    const appNoWs = wsBody.data.files.find((f) => f.path === 'app.ts');
    assert.ok(appNoWs);
    assert.equal(appNoWs.hunks[0]?.lines.some((l) => l.kind === 'add' && l.text.includes('const x')), false);
  });

  it('computes branch diff against main merge-base', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mbot-t94-branch-'));
    tempDirs.push(root);
    const repo = initGitRepo(path.join(root, 'repo'));
    fs.writeFileSync(path.join(repo, 'base.txt'), 'v1\n');
    git(repo, 'add', '.');
    git(repo, 'commit', '-m', 'base');

    git(repo, 'checkout', '-b', 'feat/diff-ui');
    fs.writeFileSync(path.join(repo, 'base.txt'), 'v1\nv2\n');
    fs.writeFileSync(path.join(repo, 'feat.ts'), 'export const feat = true;\n');
    git(repo, 'add', '.');
    git(repo, 'commit', '-m', 'feat commit');

    const baseUrl = await startDiffServer(repo, new Map());
    const res = await fetch(`${baseUrl}/api/files/diff?cwd=${encodeURIComponent(repo)}&scope=branch`);
    assert.equal(res.status, 200);
    const body = (await res.json()) as { ok: true; data: WorkspaceDiffResponseData };
    assert.equal(body.data.branch, 'feat/diff-ui');
    assert.equal(body.data.baseRef, 'main');
    assert.equal(body.data.files.length, 2);
    assert.ok(body.data.files.some((f) => f.path === 'feat.ts' && f.status === 'added'));
    assert.ok(body.data.files.some((f) => f.path === 'base.txt' && f.status === 'modified' && f.additions === 1));
  });

  it('supports scope=turn via hidden checkpoint refs and falls back to blackboard touchedFiles when absent', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mbot-t94-turn-'));
    tempDirs.push(root);
    const repo = initGitRepo(path.join(root, 'repo'));
    fs.writeFileSync(path.join(repo, 'one.ts'), 'export const a = 1;\n');
    fs.writeFileSync(path.join(repo, 'two.ts'), 'export const b = 1;\n');
    git(repo, 'add', '.');
    git(repo, 'commit', '-m', 'init');

    const preSha = git(repo, 'rev-parse', 'HEAD').trim();
    git(repo, 'update-ref', 'refs/mbot/checkpoints/conv_94/msg_1-pre', preSha);
    fs.writeFileSync(path.join(repo, 'one.ts'), 'export const a = 2;\n');
    git(repo, 'add', 'one.ts');
    const postTree = git(repo, 'write-tree').trim();
    const postCommit = git(repo, 'commit-tree', postTree, '-p', preSha, '-m', 'post').trim();
    git(repo, 'update-ref', 'refs/mbot/checkpoints/conv_94/msg_1-post', postCommit);
    git(repo, 'reset', '--mixed', 'HEAD');

    // Also modify two.ts in working tree, and register it on blackboard for fallback test
    fs.writeFileSync(path.join(repo, 'two.ts'), 'export const b = 99;\n');

    const convs = new Map([['conv:94', makeConv('conv:94', repo)], ['conv_94', makeConv('conv_94', repo)]]);
    const bb = new Map([
      ['conv:94', [{ id: 'bb-1', rawMessageId: 'msg_missing', touchedFiles: ['two.ts'] }]],
    ]);
    const baseUrl = await startDiffServer(repo, convs, bb);

    const cpRes = await fetch(`${baseUrl}/api/files/diff?conversationId=conv_94&scope=turn&turnMessageId=msg_1`);
    const cpBody = (await cpRes.json()) as { ok: true; data: WorkspaceDiffResponseData };
    assert.equal(cpBody.data.baseRef, 'refs/mbot/checkpoints/conv_94/msg_1-pre');
    assert.deepEqual(cpBody.data.files.map((f) => f.path), ['one.ts']);

    const fbRes = await fetch(`${baseUrl}/api/files/diff?conversationId=${encodeURIComponent('conv:94')}&scope=turn&turnMessageId=msg_missing`);
    const fbBody = (await fbRes.json()) as { ok: true; data: WorkspaceDiffResponseData };
    assert.equal(fbBody.data.baseRef, 'HEAD');
    assert.deepEqual(fbBody.data.files.map((f) => f.path), ['two.ts']);
  });

  it('discovers multiple repos across cwd + extraDirs and returns graceful response for non-git dirs', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mbot-t94-multi-'));
    tempDirs.push(root);
    const nonGit = path.join(root, 'plain-dir');
    fs.mkdirSync(nonGit, { recursive: true });
    const repoA = initGitRepo(path.join(root, 'repo-a'));
    const repoB = initGitRepo(path.join(root, 'repo-b'));
    fs.writeFileSync(path.join(repoA, 'a.txt'), 'a1\n');
    git(repoA, 'add', '.'); git(repoA, 'commit', '-m', 'a');
    fs.writeFileSync(path.join(repoA, 'a.txt'), 'a2\n');

    fs.writeFileSync(path.join(repoB, 'b.txt'), 'b1\n');
    git(repoB, 'add', '.'); git(repoB, 'commit', '-m', 'b');
    fs.writeFileSync(path.join(repoB, 'b.txt'), 'b2\n');

    const convs = new Map([['conv-multi', makeConv('conv-multi', nonGit, [repoA, repoB])]]);
    const baseUrl = await startDiffServer(nonGit, convs);

    const nonGitRes = await fetch(`${baseUrl}/api/files/diff?cwd=${encodeURIComponent(nonGit)}`);
    assert.equal(nonGitRes.status, 200);
    const nonGitBody = (await nonGitRes.json()) as { ok: true; data: WorkspaceDiffResponseData };
    assert.equal(nonGitBody.data.isGitRepo, false);
    assert.deepEqual(nonGitBody.data.files, []);

    const multiRes = await fetch(`${baseUrl}/api/files/diff?conversationId=conv-multi&repoRoot=${encodeURIComponent(repoB)}`);
    assert.equal(multiRes.status, 200);
    const multiBody = (await multiRes.json()) as { ok: true; data: WorkspaceDiffResponseData };
    assert.equal(multiBody.data.repos.length, 2);
    assert.equal(multiBody.data.repoRoot, repoB);
    assert.deepEqual(multiBody.data.files.map((f) => f.path), ['b.txt']);
  });

  it('truncates oversized files and marks binary files safely', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mbot-t94-trunc-'));
    tempDirs.push(root);
    const repo = initGitRepo(path.join(root, 'repo'));
    fs.writeFileSync(path.join(repo, 'seed.txt'), 'seed\n');
    git(repo, 'add', '.'); git(repo, 'commit', '-m', 'seed');

    const huge = `${'x'.repeat(100)}\n`.repeat(9000);
    fs.writeFileSync(path.join(repo, 'huge.txt'), huge);
    fs.writeFileSync(path.join(repo, 'img.bin'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]));

    const baseUrl = await startDiffServer(repo, new Map());
    const res = await fetch(`${baseUrl}/api/files/diff?cwd=${encodeURIComponent(repo)}&scope=uncommitted`);
    assert.equal(res.status, 200);
    const body = (await res.json()) as { ok: true; data: WorkspaceDiffResponseData };
    const hugeFile = body.data.files.find((f) => f.path === 'huge.txt');
    const binFile = body.data.files.find((f) => f.path === 'img.bin');
    assert.ok(hugeFile);
    assert.equal(hugeFile.truncated, true);
    assert.ok(hugeFile.additions <= 8000);
    assert.ok(binFile);
    assert.equal(binFile.binary, true);
    assert.deepEqual(binFile.hunks, []);
  });
});
