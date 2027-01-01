#!/usr/bin/env node
/**
 * Purpose: Deterministic zero-dependency CLI scanning upstream Cindy, Orca, and T3Code repos for Claude Code (CC) and Antigravity (AGY) harness updates.
 * Context: Runs read-only remote checks (ls-remote + isolated /tmp blobless shallow clone when HEAD changes) without touching extensions/* git state; designed for 5-day MBot routines.
 * Exports/Usage: Export parseScanArgs, fetchRemoteHead, inspectRemoteRange, runUpstreamScan; CLI via `node scripts/scan-upstream-harness-updates.mjs [options]`.
 * Prerequisites: Node >= 22.18.0 ESM and system git CLI; zero external npm dependencies.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import {
  applyMarkMergedToState,
  applyScanResultToState,
  classifyCommits,
  formatMarkdownReport,
  formatRoutineSummary,
  parseGitLogWithFiles,
  parseLsRemoteHead,
  readScanState,
  writeScanStateAtomic,
} from './upstream-harness-scan-helpers.mjs';

const __filename = fileURLToPath(import.meta.url);
const DEFAULT_STATE_FILE = path.resolve(path.dirname(__filename), 'upstream-harness-scan-state.json');
export const INITIAL_SHALLOW_DEPTH = 200;
export const DEEPEN_STEPS = [200, 400, 800, 1600, 1800];
const MAX_SHALLOW_EXCLUDE_ARGS = 128;
const GIT_TIMEOUT_MS = 240_000;
const GIT_MAX_BUFFER = 64 * 1024 * 1024;

const USAGE_TEXT = [
  'Usage: node scripts/scan-upstream-harness-updates.mjs [options]',
  '  --state-file <path>   Override state JSON path (default: scripts/upstream-harness-scan-state.json)',
  '  --dry-run             Run scan without mutating state JSON',
  '  --mark-merged         Advance lastMergedHead and lastMergedAt to lastScannedHead',
  '  --force               Force shallow clone & inspect even when remote HEAD matches lastScannedHead',
  '  --json                Output structured JSON instead of routine text summary',
  '  --repo <name>         Restrict operation to one or more repos (repeatable or comma-separated)',
  '  --report-file <path>  Write full Markdown report to path',
  '  -h, --help            Show this help message',
].join('\n');

function readNextValue(argv, idx, flag) {
  const next = argv[idx + 1];
  if (next === undefined || next.startsWith('--')) throw new Error(`Missing value for ${flag}`);
  return next;
}

export function parseScanArgs(argv = []) {
  const opts = {
    stateFile: DEFAULT_STATE_FILE,
    dryRun: false,
    markMerged: false,
    force: false,
    json: false,
    repos: [],
    reportFile: null,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--') continue;
    if (arg === '-h' || arg === '--help') { opts.help = true; continue; }
    if (arg === '--dry-run') { opts.dryRun = true; continue; }
    if (arg === '--mark-merged') { opts.markMerged = true; continue; }
    if (arg === '--force') { opts.force = true; continue; }
    if (arg === '--json') { opts.json = true; continue; }
    if (arg === '--state-file') { opts.stateFile = path.resolve(readNextValue(argv, i++, arg)); continue; }
    if (arg === '--report-file') { opts.reportFile = path.resolve(readNextValue(argv, i++, arg)); continue; }
    if (arg === '--repo') {
      const items = readNextValue(argv, i++, arg).split(',').map((s) => s.trim()).filter(Boolean);
      opts.repos.push(...items);
      continue;
    }
    throw new Error(`Unknown option: ${arg}`);
  }
  return opts;
}

function runGit(args, cwd, extraEnv = {}) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    timeout: GIT_TIMEOUT_MS,
    maxBuffer: GIT_MAX_BUFFER,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', ...extraEnv },
  });
}

function formatGitError(err) {
  const stderr = typeof err?.stderr === 'string' ? err.stderr.trim() : '';
  return stderr ? stderr.split(/[\r\n]+/).filter(Boolean).slice(-2).join(' | ') : (err?.message ?? String(err));
}

export function fetchRemoteHead(remote, branch) {
  const ref = `refs/heads/${branch}`;
  const stdout = runGit(['ls-remote', remote, ref]);
  const head = parseLsRemoteHead(stdout, branch);
  if (!head) throw new Error(`Remote ${remote} did not advertise ${ref}`);
  return head;
}

function isBaseReachable(repoDir, baseSha, remoteHead) {
  if (!baseSha || !remoteHead) return false;
  try {
    runGit(
      ['-C', repoDir, 'merge-base', '--is-ancestor', baseSha, remoteHead],
      undefined,
      { GIT_NO_LAZY_FETCH: '1' },
    );
    return true;
  } catch {
    return false;
  }
}

function isShallowRepo(repoDir) {
  return fs.existsSync(path.join(repoDir, '.git', 'shallow'));
}

function readShallowBoundaryShas(repoDir) {
  const shallowPath = path.join(repoDir, '.git', 'shallow');
  if (!fs.existsSync(shallowPath)) return [];
  return fs.readFileSync(shallowPath, 'utf8')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => /^[0-9a-f]{40,64}$/i.test(line));
}

function ensureBaseReachable(repoDir, branch, baseSha, remoteHead, initialDepth, deepenSteps) {
  let scannedDepth = initialDepth;
  if (!baseSha) return { reachable: false, scannedDepth };
  if (isBaseReachable(repoDir, baseSha, remoteHead)) return { reachable: true, scannedDepth };
  for (const step of deepenSteps) {
    if (!isShallowRepo(repoDir)) break;
    runGit([
      '-C', repoDir, 'fetch', '--quiet', '--no-tags',
      `--deepen=${step}`, '--filter=blob:none', 'origin', branch,
    ]);
    scannedDepth += step;
    if (isBaseReachable(repoDir, baseSha, remoteHead)) return { reachable: true, scannedDepth };
  }
  return { reachable: isBaseReachable(repoDir, baseSha, remoteHead), scannedDepth };
}

function buildShallowSafeLogArgs(repoDir, baseSha, remoteHead, reachable) {
  const shallowShas = readShallowBoundaryShas(repoDir);
  const isShallow = shallowShas.length > 0;
  const revArgs = [reachable ? `${baseSha}..${remoteHead}` : remoteHead];
  if (isShallow && shallowShas.length <= MAX_SHALLOW_EXCLUDE_ARGS) {
    revArgs.push(...shallowShas.map((sha) => `^${sha}`));
  }
  return {
    isShallow,
    logArgs: [
      '-C', repoDir, 'log', '--no-renames', '--name-only',
      '--format=__COMMIT__%n%H%x09%cs%x09%P%x09%s',
      ...revArgs,
    ],
  };
}

export function inspectRemoteRange(repoName, repoCfg, remoteHead, options = {}) {
  const initialDepth = options.initialDepth ?? INITIAL_SHALLOW_DEPTH;
  const deepenSteps = options.deepenSteps ?? DEEPEN_STEPS;
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), `mbot-upstream-scan-${repoName}-`));
  const repoDir = path.join(tmpRoot, 'repo');
  try {
    runGit([
      'clone', '--quiet', '--no-local', '--no-checkout', '--no-tags', '--filter=blob:none',
      `--depth=${initialDepth}`, '--single-branch',
      '--branch', repoCfg.branch, repoCfg.remote, repoDir,
    ]);
    const headDate = runGit(['-C', repoDir, 'show', '-s', '--format=%cs', 'HEAD']).trim();
    if (remoteHead === repoCfg.lastScannedHead) {
      return {
        repo: repoName, status: 'scanned', remoteHead, headDate,
        truncated: false, rangeTruncated: false, scannedDepth: 0, ...classifyCommits([]),
      };
    }
    const { reachable, scannedDepth } = ensureBaseReachable(
      repoDir, repoCfg.branch, repoCfg.lastScannedHead, remoteHead, initialDepth, deepenSteps,
    );
    const { isShallow, logArgs } = buildShallowSafeLogArgs(
      repoDir, repoCfg.lastScannedHead, remoteHead, reachable,
    );
    const rawLog = runGit(logArgs);
    const commits = parseGitLogWithFiles(rawLog, {
      includeParents: true,
      skipRootCommits: isShallow,
    });
    const truncated = !reachable;
    return {
      repo: repoName, status: 'scanned', remoteHead, headDate,
      truncated, rangeTruncated: truncated, scannedDepth, ...classifyCommits(commits),
    };
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

function resolveTargetRepos(state, requestedRepos) {
  const allRepos = Object.keys(state.repos);
  if (!requestedRepos.length) return allRepos;
  const unique = [...new Set(requestedRepos)];
  for (const name of unique) {
    if (!state.repos[name]) {
      throw new Error(`Unknown repo "${name}". Configured repos: ${allRepos.join(', ')}`);
    }
  }
  return unique;
}

function scanSingleRepo(repoName, repoCfg, force) {
  try {
    const remoteHead = fetchRemoteHead(repoCfg.remote, repoCfg.branch);
    if (remoteHead === repoCfg.lastScannedHead && !force) {
      return {
        repo: repoName,
        status: 'unchanged',
        remoteHead,
        headDate: repoCfg.lastScannedCommitDate ?? null,
        truncated: false,
        rangeTruncated: false,
        scannedDepth: 0,
        ...classifyCommits([]),
      };
    }
    return inspectRemoteRange(repoName, repoCfg, remoteHead);
  } catch (err) {
    return {
      repo: repoName, status: 'error', error: formatGitError(err),
      remoteHead: null, headDate: null, truncated: false, rangeTruncated: false, scannedDepth: 0, ...classifyCommits([]),
    };
  }
}

function buildScanOutcome(results, dryRun, nowIso) {
  const ccCount = results.reduce((sum, r) => sum + r.ccCount, 0);
  const agyCount = results.reduce((sum, r) => sum + r.agyCount, 0);
  const totalDelta = results.reduce((sum, r) => sum + r.totalDelta, 0);
  const errorCount = results.filter((r) => r.status === 'error').length;
  const successCount = results.length - errorCount;
  let status = 'NO_UPDATES';
  let exitCode = 0;
  if (errorCount > 0 && successCount === 0) {
    status = 'ERROR';
    exitCode = 1;
  } else if (ccCount > 0 || agyCount > 0) {
    status = 'UPDATES_FOUND';
  }
  return { scannedAt: nowIso, dryRun, status, exitCode, ccCount, agyCount, totalDelta, errorCount, successCount, results };
}

function writeOptionalReport(reportFile, content) {
  if (!reportFile) return;
  fs.mkdirSync(path.dirname(reportFile), { recursive: true });
  fs.writeFileSync(reportFile, content, 'utf8');
}

function handleMarkMerged(opts, state, targetRepos, nowIso, io) {
  const { nextState, updatedRepos } = applyMarkMergedToState(state, targetRepos, nowIso);
  if (!opts.dryRun) writeScanStateAtomic(opts.stateFile, nextState);
  const payload = {
    mode: 'mark-merged',
    dryRun: opts.dryRun,
    markedAt: nowIso,
    updatedRepos,
    status: 'NO_UPDATES',
    exitCode: 0,
  };
  const output = opts.json
    ? JSON.stringify(payload, null, 2)
    : `Marked merged (${updatedRepos.length ? updatedRepos.join(', ') : 'already synced'}) at ${nowIso}${opts.dryRun ? ' [dry-run]' : ''}\nSTATUS: NO_UPDATES`;
  io.stdout(`${output}\n`);
  return payload;
}

export function runUpstreamScan(argv = process.argv.slice(2), io = {
  stdout: (s) => process.stdout.write(s),
  stderr: (s) => process.stderr.write(s),
}) {
  const opts = parseScanArgs(argv);
  if (opts.help) {
    io.stdout(`${USAGE_TEXT}\n`);
    return { exitCode: 0, status: 'HELP' };
  }
  const state = readScanState(opts.stateFile);
  const targetRepos = resolveTargetRepos(state, opts.repos);
  const nowIso = new Date().toISOString();
  if (opts.markMerged) return handleMarkMerged(opts, state, targetRepos, nowIso, io);

  const results = targetRepos.map((repoName) => scanSingleRepo(repoName, state.repos[repoName], opts.force));
  const outcome = buildScanOutcome(results, opts.dryRun, nowIso);
  const nextState = outcome.status === 'ERROR' ? state : applyScanResultToState(state, outcome, nowIso);
  if (!opts.dryRun && outcome.status !== 'ERROR') writeScanStateAtomic(opts.stateFile, nextState);
  if (opts.reportFile) writeOptionalReport(opts.reportFile, formatMarkdownReport(outcome, nextState));

  const output = opts.json
    ? JSON.stringify(outcome, null, 2)
    : formatRoutineSummary(outcome, nextState.repos, 1800);
  if (outcome.exitCode !== 0) io.stderr(`${output}\n`);
  else io.stdout(`${output}\n`);
  return outcome;
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  try {
    const outcome = runUpstreamScan(process.argv.slice(2));
    process.exitCode = outcome.exitCode ?? 0;
  } catch (err) {
    process.stderr.write(`Upstream scan failed: ${err?.message ?? String(err)}\nSTATUS: ERROR\n`);
    process.exitCode = 1;
  }
}
