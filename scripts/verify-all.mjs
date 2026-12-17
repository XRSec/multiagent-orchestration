#!/usr/bin/env node
/**
 * Purpose: Two-stage parallel verification runner for agent-bridge, daemon-server, and web-ui.
 * Context: Replaces serial root `npm run verify` while preserving `--serial` and `--fresh` modes.
 * Exports/Usage: Exports pure planning/execution helpers and runs CLI via `node scripts/verify-all.mjs`.
 * Prerequisites: Node >= 22.18.0 ESM; zero external npm dependencies.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { acquireVerifyGateLock, isVerifyGateLockEnabled } from './verify-gate-lock.mjs';

const __filename = fileURLToPath(import.meta.url);
const DEFAULT_REPO_ROOT = path.resolve(path.dirname(__filename), '..');
const PACKAGES = ['agent-bridge', 'daemon-server', 'web-ui'];
const TEST_PACKAGES = ['agent-bridge', 'web-ui', 'daemon-server'];
const FLAG_KEYS = { '--serial': 'serial', '--fresh': 'fresh', '--quiet': 'quiet', '--help': 'help', '-h': 'help' };
const USAGE_TEXT = [
  'Usage: node scripts/verify-all.mjs [--serial] [--fresh] [--quiet] [--lock|--no-lock] [-h|--help]',
  '  --serial   Run all typecheck, build, and test steps sequentially',
  '  --fresh    Delete packages/*/.tsbuildinfo caches before typechecking',
  '  --quiet    Suppress per-step start/finish logs and print only failures + summary',
  '  --lock     Serialize across git worktrees via cross-worktree gate lock (or set MBOT_TEST_GATE_LOCK=1)',
  '  --no-lock  Bypass cross-worktree gate lock even when MBOT_TEST_GATE_LOCK=1 is set',
].join('\n');

function defaultParallelism() {
  return typeof os.availableParallelism === 'function' ? os.availableParallelism() : os.cpus().length || 1;
}

export function parseVerifyArgs(argv = []) {
  const opts = { serial: false, fresh: false, quiet: false, help: false };
  for (const arg of argv) {
    if (arg === '--') continue;
    if (arg === '--lock') { opts.lock = true; continue; }
    if (arg === '--no-lock') { opts.lock = false; continue; }
    const key = FLAG_KEYS[arg];
    if (!key) throw new Error(`Unknown verify flag: ${arg}`);
    opts[key] = true;
  }
  return opts;
}

export function computeTestConcurrency(parallelism, serial = false) {
  const cpus = Number.isFinite(parallelism) && parallelism > 0 ? Math.floor(parallelism) : 1;
  if (serial) {
    const conc = Math.max(1, cpus > 1 ? cpus - 1 : 1);
    return { 'agent-bridge': conc, 'web-ui': conc, 'daemon-server': conc };
  }
  if (cpus <= 2) return { 'agent-bridge': 1, 'web-ui': 1, 'daemon-server': 1 };
  const budget = Math.max(3, cpus - 1);
  const bridge = Math.max(1, Math.min(2, Math.floor(budget * 0.15)));
  const remaining = Math.max(2, budget - bridge);
  const daemon = Math.max(2, Math.round(remaining * 0.7));
  const webUi = Math.max(1, remaining - daemon);
  return { 'agent-bridge': bridge, 'web-ui': webUi, 'daemon-server': daemon };
}

export function listPackageTests(pkgDir) {
  const testsDir = path.join(pkgDir, 'tests');
  if (!fs.existsSync(testsDir)) return [];
  return fs
    .readdirSync(testsDir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.test.ts'))
    .map((entry) => `tests/${entry.name}`)
    .sort();
}

export function buildVerifyPlan({
  repoRoot = DEFAULT_REPO_ROOT,
  parallelism = defaultParallelism(),
  serial = false,
  listTests = listPackageTests,
} = {}) {
  const conc = computeTestConcurrency(parallelism, serial);
  const pkgDir = (name) => path.join(repoRoot, 'packages', name);
  const tscBin = (name) => path.join(pkgDir(name), 'node_modules', 'typescript', 'bin', 'tsc');
  const viteBin = path.join(pkgDir('web-ui'), 'node_modules', 'vite', 'bin', 'vite.js');
  const stage1 = [
    ...PACKAGES.map((name) => ({
      id: `${name}:typecheck`,
      stage: 1,
      cwd: pkgDir(name),
      command: process.execPath,
      args: [tscBin(name), '--noEmit'],
    })),
    {
      id: 'web-ui:build:vite',
      stage: 1,
      cwd: pkgDir('web-ui'),
      command: process.execPath,
      args: [viteBin, 'build', '--outDir', '.vite-verify-dist'],
    },
    {
      id: 'i18n:audit',
      stage: 1,
      cwd: repoRoot,
      command: process.execPath,
      args: [path.join(repoRoot, 'scripts', 'audit-i18n.mjs'), '--strict'],
    },
  ];
  const stage2 = TEST_PACKAGES.map((name) => {
    const cwd = pkgDir(name);
    const files = listTests(cwd);
    return {
      id: `${name}:test`,
      stage: 2,
      cwd,
      command: process.execPath,
      args: ['--test', `--test-concurrency=${conc[name]}`, '--test-timeout=60000', ...files],
    };
  });
  return { stage1, stage2 };
}

export function clearTsBuildInfo(repoRoot = DEFAULT_REPO_ROOT) {
  const removed = [];
  for (const name of PACKAGES) {
    const abs = path.join(repoRoot, 'packages', name, '.tsbuildinfo');
    if (!fs.existsSync(abs)) continue;
    fs.rmSync(abs, { force: true });
    removed.push(`packages/${name}/.tsbuildinfo`);
  }
  return removed;
}

export function parseTestCounts(output) {
  if (!output) return null;
  const text = String(output);
  const testsMatch = text.match(/^(?:#|ℹ)\s+tests\s+(\d+)/m);
  const passMatch = text.match(/^(?:#|ℹ)\s+pass\s+(\d+)/m);
  if (!testsMatch || !passMatch) return null;
  const failMatch = text.match(/^(?:#|ℹ)\s+fail\s+(\d+)/m);
  return { tests: Number(testsMatch[1]), pass: Number(passMatch[1]), fail: failMatch ? Number(failMatch[1]) : 0 };
}

function formatStatusLabel(result) {
  const counts = parseTestCounts(result.stdout);
  const base = result.ok ? 'PASS' : 'FAIL';
  return counts ? `${base} (${counts.pass}/${counts.tests})` : base;
}

export function formatSummaryTable(results, totalMs) {
  const rows = results.map((r) => ({
    step: r.id,
    status: formatStatusLabel(r),
    duration: `${((r.durationMs ?? 0) / 1000).toFixed(2)}s`,
  }));
  const wStep = Math.max('Step'.length, ...rows.map((r) => r.step.length));
  const wStatus = Math.max('Status'.length, ...rows.map((r) => r.status.length));
  const wDur = Math.max('Duration'.length, ...rows.map((r) => r.duration.length));
  const fmt = (a, b, c) => `${a.padEnd(wStep)}  ${b.padEnd(wStatus)}  ${c.padStart(wDur)}`;
  const sep = `${'-'.repeat(wStep)}  ${'-'.repeat(wStatus)}  ${'-'.repeat(wDur)}`;
  const lines = [fmt('Step', 'Status', 'Duration'), sep, ...rows.map((r) => fmt(r.step, r.status, r.duration))];
  lines.push(sep, `Total wall time: ${(Math.max(0, totalMs) / 1000).toFixed(2)}s`);
  return lines.join('\n');
}

function spawnStep(step) {
  const startedAt = Date.now();
  return new Promise((resolve) => {
    const child = spawn(step.command, step.args, { cwd: step.cwd, env: process.env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk.toString(); });
    child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
    child.on('error', (err) => {
      resolve({ id: step.id, stage: step.stage, ok: false, exitCode: 1, durationMs: Date.now() - startedAt, stdout, stderr: `${stderr}${err.message}` });
    });
    child.on('close', (code) => {
      resolve({ id: step.id, stage: step.stage, ok: code === 0, exitCode: code ?? 1, durationMs: Date.now() - startedAt, stdout, stderr });
    });
  });
}

async function runStageSteps({ steps, serial, quiet, executeStep, log }) {
  const runOne = async (step) => {
    if (!quiet) log(`[start] ${step.id}`);
    const raw = await executeStep(step);
    const ok = Boolean(raw.ok);
    const res = { id: step.id, stage: step.stage, durationMs: 0, stdout: '', stderr: '', ...raw, ok, exitCode: raw.exitCode ?? (ok ? 0 : 1) };
    if (!quiet) log(`[${ok ? 'pass' : 'fail'}] ${res.id} (${(res.durationMs / 1000).toFixed(2)}s)`);
    return res;
  };
  if (!serial) return Promise.all(steps.map(runOne));
  const results = [];
  for (const step of steps) results.push(await runOne(step));
  return results;
}

export async function runVerifyPipeline({
  plan,
  serial = false,
  quiet = false,
  executeStep = spawnStep,
  log = console.log,
}) {
  const stage1Results = await runStageSteps({ steps: plan.stage1, serial, quiet, executeStep, log });
  if (stage1Results.some((r) => !r.ok)) {
    return { ok: false, exitCode: 1, results: stage1Results, failedStage: 1, skippedStage2: true };
  }
  const stage2Results = await runStageSteps({ steps: plan.stage2, serial, quiet, executeStep, log });
  const results = [...stage1Results, ...stage2Results];
  const ok = stage2Results.every((r) => r.ok);
  return { ok, exitCode: ok ? 0 : 1, results, failedStage: ok ? null : 2, skippedStage2: false };
}

function printFailures(results, errLog) {
  for (const r of results) {
    if (r.ok) continue;
    errLog(`\n=== FAILED: ${r.id} (exit ${r.exitCode}) ===`);
    if (r.stdout.trim()) errLog(r.stdout.trimEnd());
    if (r.stderr.trim()) errLog(r.stderr.trimEnd());
  }
}

export async function main(
  argv = process.argv.slice(2),
  io = { log: console.log, error: console.error },
  runtime = {},
) {
  const opts = parseVerifyArgs(argv);
  if (opts.help) {
    io.log(USAGE_TEXT);
    return 0;
  }
  const repoRoot = runtime.repoRoot ?? DEFAULT_REPO_ROOT;
  const lockEnabled = isVerifyGateLockEnabled({ flag: opts.lock, env: runtime.env ?? process.env });
  const lockHandle = lockEnabled
    ? await (runtime.acquireLock ?? acquireVerifyGateLock)({ repoRoot, log: opts.quiet ? () => {} : io.log })
    : null;
  try {
    if (opts.fresh) {
      const removed = clearTsBuildInfo(repoRoot);
      if (!opts.quiet) io.log(`Cleared ${removed.length} .tsbuildinfo cache(s).`);
    }
    const plan = buildVerifyPlan({ repoRoot, serial: opts.serial });
    const startedAt = Date.now();
    const pipeline = await runVerifyPipeline({
      plan,
      serial: opts.serial,
      quiet: opts.quiet,
      executeStep: runtime.executeStep,
      log: io.log,
    });
    const totalMs = Date.now() - startedAt;
    if (!pipeline.ok) printFailures(pipeline.results, io.error);
    io.log('');
    io.log(formatSummaryTable(pipeline.results, totalMs));
    return pipeline.exitCode;
  } finally {
    await lockHandle?.release();
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  main(process.argv.slice(2))
    .then((code) => { process.exitCode = code; })
    .catch((err) => {
      console.error(err instanceof Error ? err.message : String(err));
      process.exitCode = 1;
    });
}
