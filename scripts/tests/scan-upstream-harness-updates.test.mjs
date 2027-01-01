/**
 * Purpose: Automated unit & ephemeral-bare-repo integration tests for scripts/scan-upstream-harness-updates.mjs and helpers.
 * Context: Verifies CC/AGY commit classification, unchanged-HEAD fast skip, temp clone cleanup, state persistence, --dry-run, --mark-merged, and error exit codes.
 * Exports/Usage: Run via `node --test scripts/tests/scan-upstream-harness-updates.test.mjs`.
 * Prerequisites: Node >= 22.18.0 ESM with node:test and system git CLI.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  applyScanResultToState,
  classifyCommit,
  formatRoutineSummary,
  parseGitLogWithFiles,
  parseLsRemoteHead,
} from '../upstream-harness-scan-helpers.mjs';
import { formatMarkdownReport } from '../upstream-harness-scan-helpers.mjs';
import { inspectRemoteRange, runUpstreamScan } from '../scan-upstream-harness-updates.mjs';

const __filename = fileURLToPath(import.meta.url);
const SCRIPT_PATH = path.resolve(path.dirname(__filename), '../scan-upstream-harness-updates.mjs');

function git(args, cwd) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  }).trim();
}

function createTempBareRepo(rootDir, name) {
  const bareDir = path.join(rootDir, `${name}.git`);
  const workDir = path.join(rootDir, `${name}-work`);
  git(['init', '--bare', '--initial-branch=main', bareDir]);
  git(['clone', bareDir, workDir]);
  git(['config', 'user.email', 'test@example.com'], workDir);
  git(['config', 'user.name', 'Test User'], workDir);
  fs.writeFileSync(path.join(workDir, 'README.md'), `# ${name}\n`, 'utf8');
  git(['add', 'README.md'], workDir);
  git(['commit', '-m', 'chore: initial baseline'], workDir);
  git(['push', 'origin', 'HEAD:main'], workDir);
  const head = git(['rev-parse', 'HEAD'], workDir);
  return { bareDir, workDir, head };
}

function pushCommit(workDir, relPath, content, message) {
  const fullPath = path.join(workDir, relPath);
  fs.mkdirSync(path.dirname(fullPath), { recursive: true });
  fs.writeFileSync(fullPath, content, 'utf8');
  git(['add', relPath], workDir);
  git(['commit', '-m', message], workDir);
  git(['push', 'origin', 'HEAD:main'], workDir);
  return git(['rev-parse', 'HEAD'], workDir);
}

function createSeedState(reposMap) {
  const repos = {};
  for (const [name, info] of Object.entries(reposMap)) {
    repos[name] = {
      remote: info.bareDir,
      branch: 'main',
      localPath: `extensions/${name}`,
      lastScannedHead: info.head,
      lastScannedCommitDate: '2026-12-25',
      lastMergedHead: info.head,
      lastMergedAt: '2026-12-25T16:45:00.000Z',
    };
  }
  return {
    schemaVersion: 1,
    intervalDays: 5,
    lastScannedAt: '2026-12-25T16:45:00.000Z',
    lastMergedAt: '2026-12-25T16:45:00.000Z',
    repos,
    history: [],
  };
}

function captureIo() {
  let stdout = '';
  let stderr = '';
  return {
    io: { stdout: (s) => { stdout += s; }, stderr: (s) => { stderr += s; } },
    getStdout: () => stdout,
    getStderr: () => stderr,
  };
}

function listScannerTempDirs() {
  return fs.readdirSync(os.tmpdir()).filter((name) => name.startsWith('mbot-upstream-scan-'));
}

test('classifyCommit matches CC and AGY keywords in subjects and file paths without false positives', () => {
  const cc = classifyCommit({
    sha: 'a'.repeat(40),
    date: '2026-12-26',
    subject: 'feat: tune effort and rate_limit handling',
    files: ['packages/claude-agent-sdk/src/stream-json.ts'],
  });
  assert.equal(cc.isCC, true);
  assert.equal(cc.isAGY, false);
  assert.ok(cc.ccMatches.includes('effort'));
  assert.ok(cc.ccMatches.includes('rate_limit'));
  assert.ok(cc.ccMatches.includes('claude-agent-sdk'));

  const agy = classifyCommit({
    sha: 'b'.repeat(40),
    date: '2026-12-26',
    subject: 'fix(acp): gemini hydrogen quota failover',
    files: ['src/antigravity/neon.ts'],
  });
  assert.equal(agy.isAGY, true);
  assert.equal(agy.isCC, false);
  assert.ok(agy.agyMatches.includes('antigravity'));
  assert.ok(agy.agyMatches.includes('hydrogen'));
  assert.ok(agy.agyMatches.includes('failover'));

  const unrelated = classifyCommit({
    sha: 'c'.repeat(40),
    date: '2026-12-26',
    subject: 'refactor: update retry strategy for UI layout',
    files: ['apps/web/src/Button.tsx'],
  });
  assert.equal(unrelated.isCC, false);
  assert.equal(unrelated.isAGY, false);
});

test('parseLsRemoteHead, parseGitLogWithFiles, history cap, and routine summary cap behave deterministically', () => {
  const sha = '0123456789abcdef0123456789abcdef01234567';
  assert.equal(parseLsRemoteHead(`${sha}\trefs/heads/main\n`, 'main'), sha);
  assert.equal(parseLsRemoteHead(`${sha}\trefs/heads/other\n`, 'main'), null);

  const parsed = parseGitLogWithFiles(
    `__COMMIT__\n${sha}\t2026-12-26\tfeat: mcp hooks\nsrc/mcp.ts\nsrc/hooks.ts\n`,
  );
  assert.equal(parsed.length, 1);
  assert.deepEqual(parsed[0].files, ['src/mcp.ts', 'src/hooks.ts']);

  const parentSha = 'f'.repeat(40);
  const withParents = [
    `__COMMIT__\n${sha}\t2026-12-26\t${parentSha}\tfeat: valid child\ndocs/a.md`,
    `__COMMIT__\n${parentSha}\t2026-12-25\t\tchore: grafted root\nsrc/claude-code/x.ts\nsrc/antigravity/y.ts`,
  ].join('\n');
  assert.equal(parseGitLogWithFiles(withParents, { includeParents: true, skipRootCommits: true }).length, 1);
  assert.equal(parseGitLogWithFiles(withParents, { includeParents: true, skipRootCommits: false }).length, 2);

  const manyCommits = Array.from({ length: 40 }, (_, i) => ({
    sha: `${i.toString(16).padStart(7, '0')}${'0'.repeat(33)}`,
    date: '2026-12-26',
    subject: `feat: claude-code antigravity long update entry ${i} ${'x'.repeat(80)}`,
    files: ['src/mcp.ts'],
    isCC: true,
    isAGY: true,
    buckets: ['CC', 'AGY'],
  }));
  const summary = formatRoutineSummary({
    status: 'UPDATES_FOUND',
    ccCount: 40,
    agyCount: 40,
    totalDelta: 40,
    dryRun: false,
    results: [{
      repo: 'cindy',
      status: 'scanned',
      remoteHead: sha,
      totalDelta: 40,
      ccCount: 40,
      agyCount: 40,
      relevantCommits: manyCommits,
    }],
  });
  assert.ok(summary.length <= 1800);
  assert.ok(summary.endsWith('\nSTATUS: UPDATES_FOUND'));

  let state = createSeedState({ cindy: { bareDir: '/tmp/x', head: sha } });
  for (let i = 0; i < 25; i += 1) {
    state = applyScanResultToState(state, {
      status: 'NO_UPDATES', ccCount: 0, agyCount: 0, totalDelta: 0,
      results: [{ repo: 'cindy', status: 'unchanged', remoteHead: sha, headDate: '2026-12-25', totalDelta: 0, ccCount: 0, agyCount: 0 }],
    }, `2026-12-26T00:00:${String(i).padStart(2, '0')}.000Z`);
  }
  assert.equal(state.history.length, 20);
});

test('scanner skips cloning on unchanged HEAD and detects new CC/AGY commits while preserving lastMergedHead', (t) => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'upstream-scan-test-'));
  t.after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));

  const cindy = createTempBareRepo(tmpRoot, 'cindy');
  const orca = createTempBareRepo(tmpRoot, 'orca');
  const statePath = path.join(tmpRoot, 'state.json');
  const reportPath = path.join(tmpRoot, 'report.md');
  fs.writeFileSync(statePath, JSON.stringify(createSeedState({ cindy, orca }), null, 2));

  const tempBefore = new Set(listScannerTempDirs());

  const io1 = captureIo();
  const res1 = runUpstreamScan(['--state-file', statePath], io1.io);
  assert.equal(res1.exitCode, 0);
  assert.equal(res1.status, 'NO_UPDATES');
  assert.ok(io1.getStdout().trimEnd().endsWith('STATUS: NO_UPDATES'));
  assert.equal(res1.results.every((r) => r.status === 'unchanged'), true);

  const newCindyHead = pushCommit(
    cindy.workDir,
    'src/claude/fast_mode.ts',
    'export const fastMode = true;\n',
    'feat(cc): add claude-opus fast_mode and stream-json',
  );
  const newOrcaHead = pushCommit(
    orca.workDir,
    'src/providers/agy.ts',
    'export const model = "helium";\n',
    'feat(agy): support antigravity helium quota failover',
  );

  // Dry run must NOT mutate state on disk
  const stateBeforeDryRun = fs.readFileSync(statePath, 'utf8');
  const ioDry = captureIo();
  const resDry = runUpstreamScan(['--state-file', statePath, '--dry-run'], ioDry.io);
  assert.equal(resDry.exitCode, 0);
  assert.equal(resDry.status, 'UPDATES_FOUND');
  assert.equal(fs.readFileSync(statePath, 'utf8'), stateBeforeDryRun);

  // Real run updates lastScannedAt & lastScannedHead, preserves lastMergedHead
  const io2 = captureIo();
  const res2 = runUpstreamScan(['--state-file', statePath, '--report-file', reportPath], io2.io);
  assert.equal(res2.exitCode, 0);
  assert.equal(res2.status, 'UPDATES_FOUND');
  assert.equal(res2.ccCount, 1);
  assert.equal(res2.agyCount, 1);
  assert.ok(io2.getStdout().length <= 1800);
  assert.ok(io2.getStdout().trimEnd().endsWith('STATUS: UPDATES_FOUND'));

  const updatedState = JSON.parse(fs.readFileSync(statePath, 'utf8'));
  assert.notEqual(updatedState.lastScannedAt, '2026-12-25T16:45:00.000Z');
  assert.equal(updatedState.repos.cindy.lastScannedHead, newCindyHead);
  assert.equal(updatedState.repos.cindy.lastMergedHead, cindy.head);
  assert.equal(updatedState.repos.orca.lastScannedHead, newOrcaHead);
  assert.equal(updatedState.repos.orca.lastMergedHead, orca.head);
  assert.equal(updatedState.lastScanSummary.ccCount, 1);
  assert.equal(updatedState.lastScanSummary.agyCount, 1);
  assert.ok(fs.readFileSync(reportPath, 'utf8').includes('fast_mode'));

  // --mark-merged advances lastMergedHead to lastScannedHead
  const ioMark = captureIo();
  const resMark = runUpstreamScan(['--state-file', statePath, '--mark-merged'], ioMark.io);
  assert.equal(resMark.exitCode, 0);
  const mergedState = JSON.parse(fs.readFileSync(statePath, 'utf8'));
  assert.equal(mergedState.repos.cindy.lastMergedHead, newCindyHead);
  assert.equal(mergedState.repos.orca.lastMergedHead, newOrcaHead);
  assert.notEqual(mergedState.lastMergedAt, '2026-12-25T16:45:00.000Z');

  // Verify no temp clone directories were leaked
  const tempAfter = listScannerTempDirs().filter((d) => !tempBefore.has(d));
  assert.deepEqual(tempAfter, []);
});

test('non-CC/AGY commits yield NO_UPDATES and all-repo remote failures exit non-zero via CLI', (t) => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'upstream-scan-neg-'));
  t.after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));

  const t3code = createTempBareRepo(tmpRoot, 't3code');
  const statePath = path.join(tmpRoot, 'state.json');
  fs.writeFileSync(statePath, JSON.stringify(createSeedState({ t3code }), null, 2));

  const newHead = pushCommit(t3code.workDir, 'docs/changelog.md', '- typo fix\n', 'docs: fix typo in changelog');
  const stdout = execFileSync(process.execPath, [SCRIPT_PATH, '--state-file', statePath], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  assert.ok(stdout.trimEnd().endsWith('STATUS: NO_UPDATES'));
  const stateAfter = JSON.parse(fs.readFileSync(statePath, 'utf8'));
  assert.equal(stateAfter.repos.t3code.lastScannedHead, newHead);
  assert.equal(stateAfter.repos.t3code.lastMergedHead, t3code.head);

  // Broken remote across all repos must exit non-zero
  const brokenStatePath = path.join(tmpRoot, 'broken.json');
  fs.writeFileSync(brokenStatePath, JSON.stringify(createSeedState({
    t3code: { bareDir: path.join(tmpRoot, 'does-not-exist.git'), head: t3code.head },
  }), null, 2));
  const ioErr = captureIo();
  const errRes = runUpstreamScan(['--state-file', brokenStatePath], ioErr.io);
  assert.equal(errRes.exitCode, 1);
  assert.equal(errRes.status, 'ERROR');
  assert.ok(ioErr.getStderr().includes('STATUS: ERROR'));
});

function buildFastImportRepo(bareDir, totalCommits, extraUpdates = new Map()) {
  git(['init', '--bare', '--initial-branch=main', bareDir]);
  const lines = [];
  for (let i = 1; i <= totalCommits; i += 1) {
    lines.push('commit refs/heads/main', `mark :${i}`, `committer Test <t@e.com> ${1700000000 + i} +0000`);
    const extra = extraUpdates.get(i);
    const msg = extra?.subject ?? `chore: tick ${i}`;
    lines.push(`data ${Buffer.byteLength(`${msg}\n`)}`, msg);
    if (i > 1) lines.push(`from :${i - 1}`);
    const filePath = extra?.file ?? (i === 1 ? 'src/claude-code/antigravity.ts' : 'docs/log.txt');
    const content = `step=${i}\n`;
    lines.push(`M 100644 inline ${filePath}`, `data ${Buffer.byteLength(content)}`, content.trimEnd());
  }
  execFileSync('git', ['-C', bareDir, 'fast-import', '--quiet'], {
    input: `${lines.join('\n')}\n`,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const revs = git(['-C', bareDir, 'rev-list', '--reverse', 'main']).split(/\r?\n/);
  return { baseline: revs[1], head: revs[revs.length - 1] };
}

test('progressive deepening reaches >1,200 commits and 5,000-commit cap suppresses grafted root false positives', (t) => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'upstream-scan-deep-'));
  t.after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));

  // 2,300 commits (exceeds old 1,200 cap) -> deepens to 3,200 and finds exact 1 CC commit
  const bare2300 = path.join(tmpRoot, 'cindy-2300.git');
  const repo2300 = buildFastImportRepo(bare2300, 2300, new Map([
    [2000, { subject: 'feat(cc): tune claude-code fast_mode', file: 'src/claude/fast_mode.ts' }],
  ]));
  const state2300Path = path.join(tmpRoot, 'state-2300.json');
  fs.writeFileSync(state2300Path, JSON.stringify(createSeedState({
    cindy: { bareDir: bare2300, head: repo2300.baseline },
  }), null, 2));

  const io2300 = captureIo();
  const res2300 = runUpstreamScan(['--state-file', state2300Path, '--json'], io2300.io);
  assert.equal(res2300.status, 'UPDATES_FOUND');
  assert.equal(res2300.results[0].truncated, false);
  assert.equal(res2300.results[0].rangeTruncated, false);
  assert.equal(res2300.results[0].scannedDepth, 3200);
  assert.equal(res2300.results[0].totalDelta, 2298);
  assert.equal(res2300.ccCount, 1);
  assert.equal(res2300.agyCount, 0);

  // 5,200 commits -> hits 5,000 cap with truncated=true and ZERO grafted-root CC/AGY false positives
  const bare5200 = path.join(tmpRoot, 'cindy-5200.git');
  const repo5200 = buildFastImportRepo(bare5200, 5200);
  const state5200Path = path.join(tmpRoot, 'state-5200.json');
  const report5200Path = path.join(tmpRoot, 'report-5200.md');
  fs.writeFileSync(state5200Path, JSON.stringify(createSeedState({
    cindy: { bareDir: bare5200, head: repo5200.baseline },
  }), null, 2));

  const io5200 = captureIo();
  const res5200 = runUpstreamScan(['--state-file', state5200Path, '--report-file', report5200Path, '--json'], io5200.io);
  assert.equal(res5200.exitCode, 0);
  assert.equal(res5200.status, 'NO_UPDATES');
  assert.equal(res5200.ccCount, 0);
  assert.equal(res5200.agyCount, 0);
  assert.equal(res5200.results[0].truncated, true);
  assert.equal(res5200.results[0].scannedDepth, 5000);

  const reportMd = fs.readFileSync(report5200Path, 'utf8');
  assert.ok(reportMd.includes('truncated=`true`, scannedDepth=5000'));
  const saved5200 = JSON.parse(fs.readFileSync(state5200Path, 'utf8'));
  assert.equal(saved5200.history[0].repos.cindy.truncated, true);
  assert.equal(saved5200.history[0].repos.cindy.scannedDepth, 5000);
  assert.ok(formatMarkdownReport(res5200, saved5200).includes('scannedDepth=5000'));
});

test('clone/fetch --no-tags ignores disconnected tag islands and excludes merge shallow boundaries', (t) => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'upstream-scan-tags-'));
  t.after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));

  const repo = createTempBareRepo(tmpRoot, 'cindy');
  // Create a disconnected orphan tag island like v0.1.217-beta with CC+AGY files
  git(['checkout', '--orphan', 'tag-island'], repo.workDir);
  git(['rm', '-rf', '.'], repo.workDir);
  fs.mkdirSync(path.join(repo.workDir, 'src/claude-code'), { recursive: true });
  fs.writeFileSync(path.join(repo.workDir, 'src/claude-code/antigravity.ts'), 'export const island = true;\n');
  git(['add', 'src/claude-code/antigravity.ts'], repo.workDir);
  git(['commit', '-m', 'chore: tag island claude-code antigravity'], repo.workDir);
  const orphanHead = git(['rev-parse', 'HEAD'], repo.workDir);
  git(['tag', 'v0.1.217-beta', orphanHead], repo.workDir);
  git(['push', 'origin', 'refs/tags/v0.1.217-beta'], repo.workDir);

  // Switch back to main and create a merge topology with shallow side branch
  git(['checkout', 'main'], repo.workDir);
  pushCommit(repo.workDir, 'src/claude-code/base.ts', 'x=1\n', 'feat: base cc');
  git(['checkout', '-b', 'side'], repo.workDir);
  fs.writeFileSync(path.join(repo.workDir, 's1.txt'), '1\n');
  git(['add', 's1.txt'], repo.workDir);
  git(['commit', '-m', 'docs: side 1'], repo.workDir);
  fs.writeFileSync(path.join(repo.workDir, 's2.txt'), '2\n');
  git(['add', 's2.txt'], repo.workDir);
  git(['commit', '-m', 'docs: side 2'], repo.workDir);
  git(['checkout', 'main'], repo.workDir);
  pushCommit(repo.workDir, 'm1.txt', '1\n', 'docs: main 1');
  git(['merge', '--no-ff', 'side', '-m', 'merge side'], repo.workDir);
  const mainHead = pushCommit(repo.workDir, 'm2.txt', '2\n', 'docs: main 2');

  // Disconnected orphan tag SHA must NOT be fetched via --no-tags
  const tagRes = inspectRemoteRange('cindy', {
    remote: repo.bareDir,
    branch: 'main',
    lastScannedHead: orphanHead,
  }, mainHead, { initialDepth: 2, deepenSteps: [1] });
  assert.equal(tagRes.truncated, true);
  assert.equal(tagRes.scannedDepth, 3);
  assert.equal(tagRes.ccCount, 0);
  assert.equal(tagRes.agyCount, 0);
});
