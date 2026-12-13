/**
 * Purpose: Integration & unit tests for T147 off-thread stallSamplerWorker and fileIndexWorker subsystems.
 * Context: Verifies real worker_threads stall detection, staged atomic git swap, fuzzy search, fallback, and zero leaked handles.
 * Exports/Usage: Executed via `node --test tests/t147-file-index-and-stall-sampler-workers.test.ts`.
 * Prerequisites: Node >= 22.18.0 ESM, ../src/workers/index.ts, and ../src/http/workspace-files-index.ts.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import type { Worker } from 'node:worker_threads';
import {
  clearWorkspaceFileIndexCache,
  commitStagedWorkspaceGitIndex,
  discardStagedWorkspaceGitIndex,
  resolveLazyWorkspaceFile,
  searchWorkspaceFileIndex,
  shutdownWorkspaceFileIndexWorker,
  stageWorkspaceGitIndex,
  walkWorkspaceFiles,
} from '../src/http/workspace-files-index.ts';
import {
  createFileIndexClient,
  createStallSamplerService,
  type FileIndexClient,
  type StallSamplerService,
} from '../src/workers/index.ts';

const tempDirs: string[] = [];
const activeSamplers: StallSamplerService[] = [];
const activeClients: FileIndexClient[] = [];

function createTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function busyBlockMs(ms: number): void {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    // Intentional synchronous CPU spin to simulate main-thread event-loop stall.
  }
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

afterEach(async () => {
  while (activeSamplers.length > 0) {
    await activeSamplers.pop()!.stop();
  }
  while (activeClients.length > 0) {
    await activeClients.pop()!.close();
  }
  await shutdownWorkspaceFileIndexWorker();
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('T147 stallSamplerWorker & StallSamplerService', () => {
  it('detects synchronous main-thread event-loop stalls over MessagePort with counters and bounded snapshots', async () => {
    const observedStalls: number[] = [];
    const sampler = createStallSamplerService({
      pollIntervalMs: 25,
      stallThresholdMs: 90,
      maxSnapshots: 2,
      maxRecentSamples: 10,
      onStall: (snap) => observedStalls.push(snap.durationMs),
    });
    activeSamplers.push(sampler);

    sampler.setActiveCounters({ activeRouteCount: 3, activeTurnCount: 2 });
    sampler.start();
    assert.equal(sampler.isRunning(), true);

    // Let at least a few normal heartbeats complete first so recentSamples is populated.
    await sleepMs(80);
    assert.equal(sampler.getSnapshots().length, 0);

    // Trigger 3 short stalls (> 90ms) to verify detection and maxSnapshots=2 ring-buffer eviction.
    busyBlockMs(150);
    await sleepMs(60);
    sampler.setActiveCounters({ activeRouteCount: 5, activeTurnCount: 1 });
    busyBlockMs(150);
    await sleepMs(60);
    busyBlockMs(150);
    await sleepMs(60);

    const snapshots = sampler.getSnapshots();
    assert.equal(snapshots.length, 2);
    assert.ok(observedStalls.length >= 2);
    for (const snap of snapshots) {
      assert.ok(snap.durationMs >= 90, `Expected stall durationMs >= 90, got ${snap.durationMs}`);
      assert.ok(snap.detectedAt > 0);
      assert.ok(Array.isArray(snap.recentSamples));
    }
    const latest = snapshots[snapshots.length - 1];
    assert.equal(latest.activeRouteCount, 5);
    assert.equal(latest.activeTurnCount, 1);
    assert.ok(latest.recentSamples.length > 0);

    const stats = sampler.getStats();
    assert.equal(stats.running, true);
    assert.ok(stats.totalPings >= 2);
    assert.ok(stats.totalStalls >= 3);
    assert.equal(stats.snapshotCount, 2);

    await sampler.stop();
    await sampler.stop(); // Idempotent teardown.
    assert.equal(sampler.isRunning(), false);
  });
});

describe('T147 fileIndexWorker & FileIndexClient', () => {
  it('supports atomic stage-git-listing -> discard-staged-git -> stage -> commit-staged-git swap and fuzzy search', async () => {
    const workspace = createTempDir('mbot-t147-index-');
    fs.mkdirSync(path.join(workspace, 'src', 'features'), { recursive: true });
    fs.writeFileSync(path.join(workspace, 'src', 'features', 'alphaController.ts'), 'export const a = 1;\n');
    fs.writeFileSync(path.join(workspace, 'src', 'features', 'betaService.ts'), 'export const b = 2;\n');
    fs.writeFileSync(path.join(workspace, 'README.md'), '# Repo\n');

    const client = createFileIndexClient();
    activeClients.push(client);

    const initial = await client.indexRoot(workspace);
    assert.equal(initial.length, 3);
    assert.equal(client.isWorkerActive(), true);
    assert.equal(client.isUsingFallback(), false);

    // Stage a candidate listing without mutating the live index.
    const stagedDiscard = await client.stageGitListing({
      root: workspace,
      paths: ['src/features/gammaOnlyInStaged.ts'],
    });
    assert.equal(stagedDiscard.stagedCount, 1);
    assert.equal((await client.search('alphaController')).length, 1);
    assert.equal((await client.search('gammaOnlyInStaged')).length, 0);

    // Discard staged listing -> live index remains intact.
    const discardRes = await client.discardStagedGit(workspace);
    assert.equal(discardRes.discarded, true);
    assert.equal((await client.search('alphaController')).length, 1);
    assert.equal((await client.stats()).stagedRoots, 0);

    // Stage new listing and atomically commit it.
    await client.stageGitListing({
      root: workspace,
      paths: ['src/features/gammaRouter.ts', 'src/features/alphaController.ts', 'docs/guide.md'],
    });
    const commitRes = await client.commitStagedGit(workspace);
    assert.equal(commitRes.committed, true);
    assert.equal(commitRes.count, 3);
    assert.equal((await client.stats()).stagedRoots, 0);

    // Old entry removed, newly committed entry live.
    assert.equal((await client.search('betaService')).length, 0);
    assert.equal((await client.search('gammaRouter')).length, 1);

    // Fuzzy subsequence & ranking check: "alpctl" matches "alphaController.ts".
    const fuzzyHits = await client.search('alpctl');
    assert.ok(fuzzyHits.length >= 1);
    assert.equal(fuzzyHits[0].name, 'alphaController.ts');

    await client.close();
    assert.equal(client.isWorkerActive(), false);
  });

  it('indexes real git repositories via git ls-files respecting .gitignore', async () => {
    const repoDir = createTempDir('mbot-t147-git-');
    execFileSync('git', ['init'], { cwd: repoDir, stdio: 'ignore' });
    fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
    fs.mkdirSync(path.join(repoDir, 'ignored-dir'), { recursive: true });
    fs.writeFileSync(path.join(repoDir, '.gitignore'), 'ignored-dir/\n*.log\n');
    fs.writeFileSync(path.join(repoDir, 'src', 'tracked.ts'), 'export const ok = true;\n');
    fs.writeFileSync(path.join(repoDir, 'ignored-dir', 'secret.ts'), 'export const nope = true;\n');
    fs.writeFileSync(path.join(repoDir, 'debug.log'), 'noise\n');

    const client = createFileIndexClient();
    activeClients.push(client);

    const staged = await client.stageGitListing({ root: repoDir, allowWalkFallback: false });
    assert.ok(staged.stagedCount >= 2);
    const committed = await client.commitStagedGit(repoDir);
    assert.equal(committed.committed, true);

    const tracked = await client.search('tracked.ts');
    assert.equal(tracked.length, 1);
    assert.equal(tracked[0].relativePath, 'src/tracked.ts');

    const ignored = await client.search('secret.ts');
    assert.equal(ignored.length, 0);
    const logFiles = await client.search('debug.log');
    assert.equal(logFiles.length, 0);
  });

  it('falls back gracefully to in-process FileIndexStore when worker terminates unexpectedly', async () => {
    const workspace = createTempDir('mbot-t147-fallback-');
    fs.writeFileSync(path.join(workspace, 'fallback-target.ts'), 'export const fb = true;\n');

    const fallbackReasons: string[] = [];
    const client = createFileIndexClient({
      onFallback: (reason) => fallbackReasons.push(reason),
    });
    activeClients.push(client);

    const firstWalk = await client.indexRoot(workspace);
    assert.equal(firstWalk.length, 1);
    assert.equal(client.isWorkerActive(), true);

    // Force-terminate underlying worker unexpectedly to simulate a crash.
    const internalWorker = (client as unknown as { worker: Worker | null }).worker;
    assert.ok(internalWorker, 'Expected live worker instance');
    await internalWorker.terminate();
    await sleepMs(25);

    // Client seamlessly switches to in-process fallback without throwing.
    assert.equal(client.isUsingFallback(), true);
    assert.ok(fallbackReasons.length >= 1);

    const fallbackWalk = await client.refreshRoot(workspace);
    assert.equal(fallbackWalk.length, 1);
    const hits = await client.search('fbtrgt');
    assert.equal(hits.length, 1);
    assert.equal(hits[0].name, 'fallback-target.ts');
  });
});

describe('T147 workspace-files-index integration & process exit hygiene', () => {
  it('wires off-thread worker search and staged git protocol into workspace-files-index.ts', async () => {
    const workspace = createTempDir('mbot-t147-http-index-');
    fs.mkdirSync(path.join(workspace, 'packages', 'core'), { recursive: true });
    fs.writeFileSync(path.join(workspace, 'packages', 'core', 'daemonLoop.ts'), 'export const loop = 1;\n');

    const walked = await walkWorkspaceFiles(workspace);
    assert.equal(walked.length, 1);

    const lazy = await resolveLazyWorkspaceFile(workspace, 'daemonLoop.ts');
    assert.equal(lazy.kind, 'unique');
    if (lazy.kind === 'unique') {
      assert.equal(lazy.matchedBy, 'basename');
    }

    const searchHits = await searchWorkspaceFileIndex([workspace], 'dmloop', 10);
    assert.equal(searchHits.length, 1);
    assert.equal(searchHits[0].name, 'daemonLoop.ts');

    // Staged -> discard -> stage -> commit via workspace-files-index exports.
    await stageWorkspaceGitIndex({ root: workspace, paths: ['packages/core/stagedOnly.ts'] });
    assert.equal((await searchWorkspaceFileIndex([workspace], 'stagedOnly', 10)).length, 0);
    await discardStagedWorkspaceGitIndex(workspace);

    await stageWorkspaceGitIndex({ root: workspace, paths: ['packages/core/committedFile.ts'] });
    const committed = await commitStagedWorkspaceGitIndex(workspace);
    assert.equal(committed.committed, true);
    assert.equal((await searchWorkspaceFileIndex([workspace], 'committedFile', 10)).length, 1);

    clearWorkspaceFileIndexCache();
    await shutdownWorkspaceFileIndexWorker();
  });

  it('leaves zero hanging event-loop handles when unref workers are active or stopped in child node process', () => {
    const probeScript = [
      "import { createStallSamplerService, createFileIndexClient } from './packages/daemon-server/src/workers/index.ts';",
      "import { walkWorkspaceFiles } from './packages/daemon-server/src/http/workspace-files-index.ts';",
      'const sampler = createStallSamplerService({ pollIntervalMs: 30, stallThresholdMs: 100 });',
      'sampler.start();',
      'const client = createFileIndexClient();',
      "await client.indexRoot('./packages/daemon-server/src/workers');",
      "await walkWorkspaceFiles('./packages/daemon-server/src/workers');",
      '// Deliberately exit without calling sampler.stop() or client.close() to prove unref() hygiene.',
    ].join('\n');

    const output = execFileSync(
      process.execPath,
      ['--input-type=module', '-e', probeScript],
      {
        cwd: path.resolve(import.meta.dirname, '../../..'),
        timeout: 10_000,
        encoding: 'utf8',
      },
    );
    assert.equal(output, '');
  });
});
