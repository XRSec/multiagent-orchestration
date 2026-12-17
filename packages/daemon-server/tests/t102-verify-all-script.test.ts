/**
 * Purpose: Track T102 unit and repository-config tests for scripts/verify-all.mjs and incremental verify setup.
 * Context: Verifies CLI flag parsing, CPU-balanced test concurrency, two-stage pipeline execution, and config contracts.
 * Exports/Usage: Executed via `node --test packages/daemon-server/tests/t102-verify-all-script.test.ts`.
 * Prerequisites: Node >= 22.18.0 ESM (node:test, node:assert/strict).
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

interface VerifyStep {
  id: string;
  stage: 1 | 2;
  cwd: string;
  command: string;
  args: string[];
}

interface StepResult {
  id: string;
  stage: 1 | 2;
  ok: boolean;
  exitCode: number;
  durationMs: number;
  stdout: string;
  stderr: string;
}

interface VerifyAllModule {
  parseVerifyArgs(argv?: string[]): { serial: boolean; fresh: boolean; quiet: boolean; help: boolean };
  computeTestConcurrency(parallelism: number, serial?: boolean): Record<'agent-bridge' | 'web-ui' | 'daemon-server', number>;
  listPackageTests(pkgDir: string): string[];
  buildVerifyPlan(opts?: {
    repoRoot?: string;
    parallelism?: number;
    serial?: boolean;
    listTests?: (pkgDir: string) => string[];
  }): { stage1: VerifyStep[]; stage2: VerifyStep[] };
  clearTsBuildInfo(repoRoot?: string): string[];
  parseTestCounts(output: string): { tests: number; pass: number; fail: number } | null;
  formatSummaryTable(results: StepResult[], totalMs: number): string;
  runVerifyPipeline(opts: {
    plan: { stage1: VerifyStep[]; stage2: VerifyStep[] };
    serial?: boolean;
    quiet?: boolean;
    executeStep?: (step: VerifyStep) => Promise<Partial<StepResult> & { ok: boolean }>;
    log?: (line: string) => void;
  }): Promise<{
    ok: boolean;
    exitCode: number;
    results: StepResult[];
    failedStage: number | null;
    skippedStage2: boolean;
  }>;
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../../..');
const VERIFY_SCRIPT = path.join(REPO_ROOT, 'scripts', 'verify-all.mjs');
const verifyMod = (await import(pathToFileURL(VERIFY_SCRIPT).href)) as VerifyAllModule;

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

function mkTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 't102-verify-'));
  tempDirs.push(dir);
  return dir;
}

describe('T102 verify-all CLI and planning', () => {
  it('parses known flags and throws on unknown flags', () => {
    assert.deepEqual(verifyMod.parseVerifyArgs([]), { serial: false, fresh: false, quiet: false, help: false });
    assert.deepEqual(verifyMod.parseVerifyArgs(['--serial', '--fresh', '--quiet']), {
      serial: true,
      fresh: true,
      quiet: true,
      help: false,
    });
    assert.deepEqual(verifyMod.parseVerifyArgs(['-h']), { serial: false, fresh: false, quiet: false, help: true });
    assert.deepEqual(verifyMod.parseVerifyArgs(['--help']), { serial: false, fresh: false, quiet: false, help: true });
    assert.throws(() => verifyMod.parseVerifyArgs(['--bogus']), /Unknown verify flag: --bogus/);
  });

  it('computes CPU-balanced test concurrency across core counts and serial mode', () => {
    assert.deepEqual(verifyMod.computeTestConcurrency(1, false), { 'agent-bridge': 1, 'web-ui': 1, 'daemon-server': 1 });
    assert.deepEqual(verifyMod.computeTestConcurrency(2, false), { 'agent-bridge': 1, 'web-ui': 1, 'daemon-server': 1 });
    assert.deepEqual(verifyMod.computeTestConcurrency(4, false), { 'agent-bridge': 1, 'web-ui': 1, 'daemon-server': 2 });
    assert.deepEqual(verifyMod.computeTestConcurrency(8, false), { 'agent-bridge': 1, 'web-ui': 2, 'daemon-server': 4 });
    assert.deepEqual(verifyMod.computeTestConcurrency(10, false), { 'agent-bridge': 1, 'web-ui': 2, 'daemon-server': 6 });
    assert.deepEqual(verifyMod.computeTestConcurrency(16, false), { 'agent-bridge': 2, 'web-ui': 4, 'daemon-server': 9 });

    assert.deepEqual(verifyMod.computeTestConcurrency(1, true), { 'agent-bridge': 1, 'web-ui': 1, 'daemon-server': 1 });
    assert.deepEqual(verifyMod.computeTestConcurrency(8, true), { 'agent-bridge': 7, 'web-ui': 7, 'daemon-server': 7 });
  });

  it('builds Stage 1 and Stage 2 plans for parallel and serial modes', () => {
    const fakeList = (dir: string) => [`tests/${path.basename(dir)}-a.test.ts`, `tests/${path.basename(dir)}-b.test.ts`];
    const plan = verifyMod.buildVerifyPlan({ repoRoot: REPO_ROOT, parallelism: 10, serial: false, listTests: fakeList });

    assert.equal(plan.stage1.length, 5);
    assert.deepEqual(
      plan.stage1.map((s) => s.id),
      ['agent-bridge:typecheck', 'daemon-server:typecheck', 'web-ui:typecheck', 'web-ui:build:vite', 'i18n:audit'],
    );
    assert.equal(plan.stage1[0].command, process.execPath);
    assert.equal(plan.stage1[0].args[1], '--noEmit');
    assert.equal(plan.stage1[3].args[1], 'build');
    assert.equal(plan.stage1[4].args[1], '--strict');

    assert.equal(plan.stage2.length, 3);
    assert.deepEqual(
      plan.stage2.map((s) => s.id),
      ['agent-bridge:test', 'web-ui:test', 'daemon-server:test'],
    );
    assert.deepEqual(plan.stage2[0].args.slice(0, 2), ['--test', '--test-concurrency=1']);
    assert.deepEqual(plan.stage2[1].args.slice(0, 2), ['--test', '--test-concurrency=2']);
    assert.deepEqual(plan.stage2[2].args.slice(0, 2), ['--test', '--test-concurrency=6']);

    const serialPlan = verifyMod.buildVerifyPlan({ repoRoot: REPO_ROOT, parallelism: 8, serial: true, listTests: fakeList });
    assert.equal(serialPlan.stage2[0].args[1], '--test-concurrency=7');
  });

  it('lists sorted *.test.ts files in package tests directory', () => {
    const tmp = mkTempDir();
    const testsDir = path.join(tmp, 'tests');
    fs.mkdirSync(path.join(testsDir, 'helpers'), { recursive: true });
    fs.writeFileSync(path.join(testsDir, 'z.test.ts'), '');
    fs.writeFileSync(path.join(testsDir, 'a.test.ts'), '');
    fs.writeFileSync(path.join(testsDir, 'ignore.ts'), '');
    assert.deepEqual(verifyMod.listPackageTests(tmp), ['tests/a.test.ts', 'tests/z.test.ts']);
  });

  it('clears existing .tsbuildinfo caches and ignores missing ones', () => {
    const tmp = mkTempDir();
    for (const pkg of ['agent-bridge', 'daemon-server', 'web-ui']) {
      fs.mkdirSync(path.join(tmp, 'packages', pkg), { recursive: true });
    }
    fs.writeFileSync(path.join(tmp, 'packages', 'agent-bridge', '.tsbuildinfo'), '{}');
    fs.writeFileSync(path.join(tmp, 'packages', 'web-ui', '.tsbuildinfo'), '{}');
    const removed = verifyMod.clearTsBuildInfo(tmp);
    assert.deepEqual(removed, ['packages/agent-bridge/.tsbuildinfo', 'packages/web-ui/.tsbuildinfo']);
    assert.equal(fs.existsSync(path.join(tmp, 'packages', 'agent-bridge', '.tsbuildinfo')), false);
    assert.deepEqual(verifyMod.clearTsBuildInfo(tmp), []);
  });
});

describe('T102 pipeline execution and summary formatting', () => {
  it('aborts before Stage 2 when any Stage 1 step fails', async () => {
    const plan = verifyMod.buildVerifyPlan({ repoRoot: REPO_ROOT, parallelism: 8, listTests: () => ['tests/a.test.ts'] });
    const executed: string[] = [];
    const res = await verifyMod.runVerifyPipeline({
      plan,
      quiet: true,
      executeStep: async (step) => {
        executed.push(step.id);
        return { ok: step.id !== 'web-ui:typecheck', exitCode: step.id === 'web-ui:typecheck' ? 2 : 0, durationMs: 120 };
      },
    });
    assert.equal(res.ok, false);
    assert.equal(res.exitCode, 1);
    assert.equal(res.failedStage, 1);
    assert.equal(res.skippedStage2, true);
    assert.equal(executed.length, 5);
    assert.equal(executed.some((id) => id.endsWith(':test')), false);
  });

  it('returns non-zero exit code when Stage 2 fails and preserves serial ordering', async () => {
    const plan = verifyMod.buildVerifyPlan({ repoRoot: REPO_ROOT, parallelism: 4, serial: true, listTests: () => ['tests/a.test.ts'] });
    const events: string[] = [];
    const res = await verifyMod.runVerifyPipeline({
      plan,
      serial: true,
      quiet: true,
      executeStep: async (step) => {
        events.push(`start:${step.id}`);
        await new Promise((r) => setTimeout(r, 2));
        events.push(`end:${step.id}`);
        return { ok: step.id !== 'daemon-server:test', exitCode: step.id === 'daemon-server:test' ? 1 : 0, durationMs: 50 };
      },
    });
    assert.equal(res.ok, false);
    assert.equal(res.exitCode, 1);
    assert.equal(res.failedStage, 2);
    assert.equal(res.skippedStage2, false);
    assert.equal(res.results.length, 8);
    assert.deepEqual(events.slice(0, 4), [
      'start:agent-bridge:typecheck',
      'end:agent-bridge:typecheck',
      'start:daemon-server:typecheck',
      'end:daemon-server:typecheck',
    ]);
  });

  it('parses Node test counts and formats aligned summary table', () => {
    assert.deepEqual(verifyMod.parseTestCounts('# tests 640\n# pass 640\n# fail 0\n'), { tests: 640, pass: 640, fail: 0 });
    assert.deepEqual(verifyMod.parseTestCounts('ℹ tests 651\nℹ pass 651\nℹ fail 0\n'), { tests: 651, pass: 651, fail: 0 });
    assert.equal(verifyMod.parseTestCounts('no counts here'), null);

    const table = verifyMod.formatSummaryTable(
      [
        { id: 'agent-bridge:typecheck', stage: 1, ok: true, exitCode: 0, durationMs: 1230, stdout: '', stderr: '' },
        { id: 'daemon-server:test', stage: 2, ok: true, exitCode: 0, durationMs: 14560, stdout: '# tests 640\n# pass 640\n# fail 0\n', stderr: '' },
        { id: 'web-ui:test', stage: 2, ok: false, exitCode: 1, durationMs: 2500, stdout: '', stderr: 'boom' },
      ],
      16000,
    );
    assert.match(table, /Step\s+Status\s+Duration/);
    assert.match(table, /agent-bridge:typecheck\s+PASS\s+1\.23s/);
    assert.match(table, /daemon-server:test\s+PASS \(640\/640\)\s+14\.56s/);
    assert.match(table, /web-ui:test\s+FAIL\s+2\.50s/);
    assert.match(table, /Total wall time: 16\.00s/);
  });
});

describe('T102 repository configuration contracts', () => {
  it('removes duplicate tsc from web-ui verify while preserving build', () => {
    const webUiPkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'packages', 'web-ui', 'package.json'), 'utf8'));
    assert.equal(webUiPkg.scripts['build:vite'], 'vite build');
    assert.equal(webUiPkg.scripts.verify, 'npm run typecheck && npm test && npm run build:vite');
    assert.equal(webUiPkg.scripts.build, 'tsc --noEmit && node ../../scripts/build-web-ui-atomic.mjs');
  });

  it('enables incremental tsbuildinfo caches in all three tsconfigs and ignores them in .gitignore', () => {
    for (const pkg of ['agent-bridge', 'daemon-server', 'web-ui']) {
      const tsconfig = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'packages', pkg, 'tsconfig.json'), 'utf8'));
      assert.equal(tsconfig.compilerOptions.incremental, true, `${pkg} should enable incremental`);
      assert.equal(tsconfig.compilerOptions.tsBuildInfoFile, './.tsbuildinfo', `${pkg} should set tsBuildInfoFile`);
      assert.equal(tsconfig.compilerOptions.noEmit, true);
    }
    const gitignore = fs.readFileSync(path.join(REPO_ROOT, '.gitignore'), 'utf8');
    assert.match(gitignore, /^\*\.tsbuildinfo$/m);
    assert.match(gitignore, /^\.tsbuildinfo$/m);
  });

  it('wires root package.json verify scripts and keeps CI workflows compatible', () => {
    const rootPkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
    assert.equal(rootPkg.scripts.verify, 'node scripts/verify-all.mjs');
    assert.equal(rootPkg.scripts['verify:serial'], 'node scripts/verify-all.mjs --serial');
    assert.equal(rootPkg.scripts['build:ui'], 'npm --prefix packages/web-ui run build');

    const ciVerify = fs.readFileSync(path.join(REPO_ROOT, '.github', 'workflows', 'ci-verify.yml'), 'utf8');
    const releaseApps = fs.readFileSync(path.join(REPO_ROOT, '.github', 'workflows', 'release-apps.yml'), 'utf8');
    assert.match(ciVerify, /run:\s*npm run verify/);
    assert.match(releaseApps, /run:\s*npm run verify/);
  });
});
