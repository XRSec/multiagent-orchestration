/**
 * Purpose: Track T127 unit and integration tests for git-worktree-manager, worktree HTTP routes, and verify-gate-lock.
 * Context: Tests worktree isolation, custom branch names, dirty/main removal protection, dead-PID orphan GC, and cross-worktree verify locking.
 * Exports/Usage: Executed via `node --import tsx --test packages/daemon-server/tests/t127-worktree-manager-and-verify-lock.test.ts`.
 * Prerequisites: Node >= 22.18.0, git CLI, ../src/orchestrator/git-worktree-manager.ts, ../../../scripts/verify-gate-lock.mjs.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { DaemonServiceFacade, WorkbenchSettings } from '../src/contracts.ts';
import { createDaemonHttpServer, type DaemonHttpServer } from '../src/http/daemon-http-server.ts';
import {
  PREPARING_MARKER_SUFFIX,
  createIsolatedWorktree,
  listManagedWorktrees,
  listPreparingMarkers,
  reclaimOrphanPreparingWorktrees,
  removeManagedWorktree,
  type ManagedWorktreeInfo,
  type ReclaimOrphansResult,
} from '../src/orchestrator/git-worktree-manager.ts';

interface VerifyGateLockHandle {
  lockPath: string;
  token: string;
  release(): Promise<void>;
}

interface VerifyGateLockModule {
  resolveVerifyGateLockPath(opts?: { repoRoot?: string; lockDir?: string }): string;
  isVerifyGateLockEnabled(opts?: { flag?: boolean; env?: Record<string, string | undefined> }): boolean;
  acquireVerifyGateLock(opts?: {
    repoRoot?: string;
    lockDir?: string;
    lockPath?: string;
    pollMs?: number;
    timeoutMs?: number;
    log?: (msg: string) => void;
    pid?: number;
    checkPidAlive?: (pid: number) => boolean;
    registerSignalHandlers?: boolean;
  }): Promise<VerifyGateLockHandle>;
}

interface VerifyAllModule {
  parseVerifyArgs(argv?: string[]): { serial: boolean; fresh: boolean; quiet: boolean; help: boolean; lock?: boolean };
  main(
    argv?: string[],
    io?: { log: (m: string) => void; error: (m: string) => void },
    runtime?: {
      repoRoot?: string;
      env?: Record<string, string | undefined>;
      acquireLock?: (opts: unknown) => Promise<VerifyGateLockHandle>;
      executeStep?: (step: { id: string; stage: 1 | 2 }) => Promise<{ ok: boolean; exitCode: number; durationMs: number; stdout: string; stderr: string }>;
    },
  ): Promise<number>;
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../../..');
const gateLockMod = (await import(pathToFileURL(path.join(REPO_ROOT, 'scripts', 'verify-gate-lock.mjs')).href)) as VerifyGateLockModule;
const verifyAllMod = (await import(pathToFileURL(path.join(REPO_ROOT, 'scripts', 'verify-all.mjs')).href)) as VerifyAllModule;

const tempDirs: string[] = [];
const servers: DaemonHttpServer[] = [];

function makeTempDir(prefix = 'mbot-t127-'): string {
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
  git(dir, 'config', 'user.email', 'test@example.com');
  git(dir, 'config', 'user.name', 'Test Runner');
  fs.writeFileSync(path.join(dir, 'README.md'), '# T127 Repo\n');
  git(dir, 'add', '.');
  git(dir, 'commit', '-m', 'init');
  return fs.realpathSync(dir);
}

async function startWorktreeServer(defaultCwd: string): Promise<string> {
  const fakeFacade = {
    getSettings: () => ({ defaultCwd }) as WorkbenchSettings,
    getHealth: () => ({ stateDir: defaultCwd }),
    listConversations: () => [],
  } as unknown as DaemonServiceFacade;
  const server = createDaemonHttpServer(fakeFacade, { host: '127.0.0.1', port: 0, webUiDistDir: false, keepaliveMs: 0 });
  servers.push(server);
  return (await server.start()).baseUrl;
}

afterEach(async () => {
  while (servers.length > 0) await servers.pop()!.stop();
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe('T127 Git Worktree Manager & Dead-PID Orphan GC', () => {
  it('creates isolated worktrees, preserves custom branch names, guards dirty/main removals, and forces removal when requested', async () => {
    const root = makeTempDir();
    const repo = initGitRepo(path.join(root, 'repo'));
    const worktreeRootDir = path.join(root, 'worktrees');

    const created = await createIsolatedWorktree({
      repoRoot: repo,
      branchName: 'feat/custom-auth',
      taskLabel: 'auth-fix',
      worktreeRootDir,
    });
    assert.equal(created.branch, 'feat/custom-auth');
    assert.equal(created.isMain, false);
    assert.equal(created.isDirty, false);
    assert.equal(created.isOrphanPreparing, false);
    assert.equal(fs.existsSync(`${created.path}${PREPARING_MARKER_SUFFIX}`), false);

    const autoNamed = await createIsolatedWorktree({
      repoRoot: repo,
      taskLabel: 'Fix Login Bug!',
      worktreeRootDir,
    });
    assert.match(autoNamed.branch ?? '', /^Fix-Login-Bug-[a-f0-9]{6}$/);

    const listed = await listManagedWorktrees(repo, { worktreeRootDir });
    assert.equal(listed.length, 3);
    assert.equal(listed[0].isMain, true);
    assert.equal(listed[0].branch, 'main');
    assert.ok(listed.some((w) => w.path === created.path && w.branch === 'feat/custom-auth'));

    const refuseMain = await removeManagedWorktree({ repoRoot: repo, worktreePath: repo, force: true });
    assert.equal(refuseMain.ok, false);
    assert.equal(refuseMain.reason, 'main_worktree');

    const missing = await removeManagedWorktree({ repoRoot: repo, worktreePath: path.join(worktreeRootDir, 'nope') });
    assert.equal(missing.ok, false);
    assert.equal(missing.reason, 'not_found');

    fs.writeFileSync(path.join(created.path, 'dirty.txt'), 'untracked change\n');
    const refuseDirty = await removeManagedWorktree({ repoRoot: repo, worktreePath: created.path });
    assert.equal(refuseDirty.ok, false);
    assert.equal(refuseDirty.reason, 'dirty_worktree');

    const forced = await removeManagedWorktree({ repoRoot: repo, worktreePath: created.path, force: true });
    assert.equal(forced.ok, true);
    assert.equal(fs.existsSync(created.path), false);
    const afterRemove = await listManagedWorktrees(repo, { worktreeRootDir });
    assert.equal(afterRemove.length, 2);
  });

  it('reclaims dead-PID .mbot-preparing orphans while preserving live-PID preparing markers', async () => {
    const root = makeTempDir();
    const repo = initGitRepo(path.join(root, 'repo'));
    const worktreeRootDir = path.join(root, 'worktrees');
    fs.mkdirSync(worktreeRootDir, { recursive: true });

    const deadWtPath = path.join(worktreeRootDir, 'dead-task');
    git(repo, 'worktree', 'add', '-b', 'dead-branch', deadWtPath, 'HEAD');
    fs.writeFileSync(`${deadWtPath}${PREPARING_MARKER_SUFFIX}`, JSON.stringify({ pid: 999991, createdAt: '2026-12-12T00:00:00.000Z' }));

    const liveWtPath = path.join(worktreeRootDir, 'live-task');
    fs.mkdirSync(liveWtPath, { recursive: true });
    fs.writeFileSync(`${liveWtPath}${PREPARING_MARKER_SUFFIX}`, JSON.stringify({ pid: process.pid, createdAt: '2026-12-12T00:00:00.000Z' }));

    const isPidAlive = (pid: number) => pid === process.pid;
    const listedBefore = await listManagedWorktrees(repo, { worktreeRootDir, isPidAlive });
    const deadEntry = listedBefore.find((w) => w.path === deadWtPath);
    assert.equal(deadEntry?.isOrphanPreparing, true);
    assert.equal(deadEntry?.ownerPid, 999991);
    assert.equal(deadEntry?.ownerAlive, false);

    const markersBefore = await listPreparingMarkers(repo, { worktreeRootDir, isPidAlive });
    assert.equal(markersBefore.length, 2);

    const reclaim = await reclaimOrphanPreparingWorktrees(repo, { worktreeRootDir, isPidAlive });
    assert.equal(reclaim.ok, true);
    assert.deepEqual(reclaim.reclaimed, [deadWtPath]);
    assert.deepEqual(reclaim.preserved, [liveWtPath]);
    assert.equal(fs.existsSync(deadWtPath), false);
    assert.equal(fs.existsSync(`${deadWtPath}${PREPARING_MARKER_SUFFIX}`), false);
    assert.equal(fs.existsSync(liveWtPath), true);
    assert.equal(fs.existsSync(`${liveWtPath}${PREPARING_MARKER_SUFFIX}`), true);
    assert.equal((await listManagedWorktrees(repo, { worktreeRootDir, isPidAlive })).length, 1);
  });
});

describe('T127 Worktree HTTP Routes via workspace-dir-routes', () => {
  it('exposes GET/POST/DELETE/prune endpoints for worktree lifecycle', async () => {
    const root = makeTempDir();
    const repo = initGitRepo(path.join(root, 'repo'));
    const worktreeRootDir = path.join(root, 'wt-http');
    const baseUrl = await startWorktreeServer(repo);

    const createRes = await fetch(`${baseUrl}/api/workspaces/worktrees`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ cwd: repo, branchName: 'feat/http-wt', taskLabel: 'http-wt', worktreeRootDir }),
    });
    assert.equal(createRes.status, 201);
    const createdBody = (await createRes.json()) as { ok: true; data: ManagedWorktreeInfo };
    assert.equal(createdBody.data.branch, 'feat/http-wt');

    const orphanDir = path.join(worktreeRootDir, 'crashed-http-wt');
    fs.mkdirSync(orphanDir, { recursive: true });
    fs.writeFileSync(`${orphanDir}${PREPARING_MARKER_SUFFIX}`, JSON.stringify({ pid: 999998, createdAt: '2026-12-12T00:00:00.000Z' }));

    const listRes = await fetch(`${baseUrl}/api/workspaces/worktrees?cwd=${encodeURIComponent(repo)}&worktreeRootDir=${encodeURIComponent(worktreeRootDir)}`);
    assert.equal(listRes.status, 200);
    const listBody = (await listRes.json()) as { ok: true; data: { worktrees: ManagedWorktreeInfo[]; orphanPreparing: Array<{ worktreePath: string }> } };
    assert.equal(listBody.data.worktrees.length, 2);
    assert.equal(listBody.data.orphanPreparing.length, 1);

    const pruneRes = await fetch(`${baseUrl}/api/workspaces/worktrees/prune`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ cwd: repo, worktreeRootDir }),
    });
    assert.equal(pruneRes.status, 200);
    const pruneBody = (await pruneRes.json()) as { ok: true; data: ReclaimOrphansResult };
    assert.deepEqual(pruneBody.data.reclaimed, [orphanDir]);

    fs.writeFileSync(path.join(createdBody.data.path, 'dirty.md'), 'dirty\n');
    const dirtyDelRes = await fetch(`${baseUrl}/api/workspaces/worktrees`, {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ cwd: repo, worktreePath: createdBody.data.path }),
    });
    assert.equal(dirtyDelRes.status, 409);

    const forceDelRes = await fetch(`${baseUrl}/api/workspaces/worktrees`, {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ cwd: repo, worktreePath: createdBody.data.path, force: true }),
    });
    assert.equal(forceDelRes.status, 200);
  });
});

describe('T127 Cross-Worktree Verify Gate Lock & verify-all integration', () => {
  it('derives the same lockfile path across main repo and linked worktrees', async () => {
    const root = makeTempDir();
    const repo = initGitRepo(path.join(root, 'repo'));
    const lockDir = path.join(root, 'locks');
    const wt = await createIsolatedWorktree({ repoRoot: repo, taskLabel: 'lock-key-wt', worktreeRootDir: path.join(root, 'wt') });

    const mainLock = gateLockMod.resolveVerifyGateLockPath({ repoRoot: repo, lockDir });
    const wtLock = gateLockMod.resolveVerifyGateLockPath({ repoRoot: wt.path, lockDir });
    assert.equal(mainLock, wtLock);
  });

  it('serializes two concurrent acquirers and evicts stale dead-PID locks immediately', async () => {
    const root = makeTempDir();
    const lockPath = path.join(root, 'shared-verify.lock');
    const events: string[] = [];

    const first = await gateLockMod.acquireVerifyGateLock({
      repoRoot: root,
      lockPath,
      pollMs: 15,
      timeoutMs: 2000,
      log: () => {},
      registerSignalHandlers: false,
    });
    events.push('first:acquired');

    const secondPromise = gateLockMod
      .acquireVerifyGateLock({
        repoRoot: root,
        lockPath,
        pollMs: 15,
        timeoutMs: 2000,
        log: () => {},
        registerSignalHandlers: false,
      })
      .then(async (handle) => {
        events.push('second:acquired');
        await handle.release();
        events.push('second:released');
      });

    await new Promise((r) => setTimeout(r, 60));
    assert.deepEqual(events, ['first:acquired']);
    await first.release();
    events.push('first:released');
    await secondPromise;
    assert.deepEqual(events, ['first:acquired', 'first:released', 'second:acquired', 'second:released']);

    fs.writeFileSync(lockPath, JSON.stringify({ pid: 999992, cwd: root, startedAt: '2026-12-12T00:00:00.000Z', token: 'stale-token' }));
    const evictLogs: string[] = [];
    const recovered = await gateLockMod.acquireVerifyGateLock({
      repoRoot: root,
      lockPath,
      pollMs: 15,
      timeoutMs: 500,
      checkPidAlive: () => false,
      log: (msg) => evictLogs.push(msg),
      registerSignalHandlers: false,
    });
    assert.ok(evictLogs.some((line) => line.includes('Evicting stale lock held by dead PID 999992')));
    await recovered.release();
    assert.equal(fs.existsSync(lockPath), false);
  });

  it('honors MBOT_TEST_GATE_LOCK and --lock / --no-lock overrides in verify-all', async () => {
    assert.equal(gateLockMod.isVerifyGateLockEnabled({ env: {} }), false);
    assert.equal(gateLockMod.isVerifyGateLockEnabled({ env: { MBOT_TEST_GATE_LOCK: '1' } }), true);
    assert.equal(gateLockMod.isVerifyGateLockEnabled({ env: { MBOT_TEST_GATE_LOCK: '0' } }), false);
    assert.equal(gateLockMod.isVerifyGateLockEnabled({ flag: false, env: { MBOT_TEST_GATE_LOCK: '1' } }), false);
    assert.equal(gateLockMod.isVerifyGateLockEnabled({ flag: true, env: { MBOT_TEST_GATE_LOCK: '0' } }), true);
    assert.deepEqual(verifyAllMod.parseVerifyArgs(['--lock']), { serial: false, fresh: false, quiet: false, help: false, lock: true });
    assert.deepEqual(verifyAllMod.parseVerifyArgs(['--no-lock']), { serial: false, fresh: false, quiet: false, help: false, lock: false });

    const root = makeTempDir();
    let lockCalls = 0;
    let releasedCalls = 0;
    const fakeAcquire = async () => {
      lockCalls += 1;
      return { lockPath: path.join(root, 'l.lock'), token: 't', release: async () => { releasedCalls += 1; } };
    };
    const fakeStep = async (step: { id: string; stage: 1 | 2 }) => ({ ok: true, exitCode: 0, durationMs: 1, stdout: '', stderr: '' });
    const silentIo = { log: () => {}, error: () => {} };

    await verifyAllMod.main(['--quiet'], silentIo, { repoRoot: root, env: { MBOT_TEST_GATE_LOCK: '0' }, acquireLock: fakeAcquire, executeStep: fakeStep });
    assert.equal(lockCalls, 0);

    await verifyAllMod.main(['--quiet', '--no-lock'], silentIo, { repoRoot: root, env: { MBOT_TEST_GATE_LOCK: '1' }, acquireLock: fakeAcquire, executeStep: fakeStep });
    assert.equal(lockCalls, 0);

    await verifyAllMod.main(['--quiet'], silentIo, { repoRoot: root, env: { MBOT_TEST_GATE_LOCK: '1' }, acquireLock: fakeAcquire, executeStep: fakeStep });
    assert.equal(lockCalls, 1);
    assert.equal(releasedCalls, 1);
  });
});
