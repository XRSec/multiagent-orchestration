#!/usr/bin/env node
/**
 * Purpose: Cross-worktree file-based verify gate lock preventing concurrent verification races across git worktrees.
 * Context: Keyed by sha256(git rev-parse --git-common-dir || repoRoot) under os.tmpdir() with dead-PID eviction (Cindy #15143).
 * Exports/Usage: Export resolveVerifyGateLockPath, isVerifyGateLockEnabled, acquireVerifyGateLock, isPidAlive.
 * Prerequisites: Node >= 22.18.0 ESM; zero external npm dependencies.
 */
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';

const DEFAULT_POLL_MS = 200;
const DEFAULT_TIMEOUT_MS = 10 * 60_000;
const DEFAULT_STALE_GRACE_MS = 1500;
const WAIT_LOG_INTERVAL_MS = 5000;

function safeRealpathSync(targetPath) {
  try { return fs.realpathSync(targetPath); } catch { return path.resolve(targetPath); }
}

export function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (err) { return err?.code === 'EPERM'; }
}

export function resolveGitCommonDir(repoRoot = process.cwd()) {
  const resolvedRoot = path.resolve(repoRoot);
  try {
    const out = execFileSync('git', ['-C', resolvedRoot, 'rev-parse', '--git-common-dir'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000 }).trim();
    if (out) return safeRealpathSync(path.resolve(resolvedRoot, out));
  } catch { /* Non-git fallback uses canonical repoRoot directly. */ }
  return safeRealpathSync(resolvedRoot);
}

export function resolveVerifyGateLockPath({ repoRoot = process.cwd(), lockDir = os.tmpdir() } = {}) {
  const digest = crypto.createHash('sha256').update(resolveGitCommonDir(repoRoot)).digest('hex').slice(0, 24);
  return path.join(path.resolve(lockDir), `mbot-verify-gate-${digest}.lock`);
}

export function isVerifyGateLockEnabled({ flag, env = process.env } = {}) {
  if (flag === true) return true;
  if (flag === false) return false;
  const raw = String(env?.MBOT_TEST_GATE_LOCK ?? '').trim().toLowerCase();
  return raw === '1' || raw === 'true';
}

function tryCreateLockFile(lockPath, payload) {
  let fd;
  try {
    fd = fs.openSync(lockPath, 'wx', 0o600);
    fs.writeFileSync(fd, `${JSON.stringify(payload)}\n`, 'utf8');
    return true;
  } catch (err) {
    if (err?.code === 'EEXIST') return false;
    throw err;
  } finally {
    if (fd !== undefined) try { fs.closeSync(fd); } catch { /* ignore */ }
  }
}

function readLockHolder(lockPath) {
  try {
    const raw = fs.readFileSync(lockPath, 'utf8').trim();
    if (!raw) return { missing: false, corrupt: true, holder: null };
    const parsed = JSON.parse(raw);
    const pid = Number(parsed?.pid);
    if (!Number.isInteger(pid) || pid <= 0) return { missing: false, corrupt: true, holder: null };
    return { missing: false, corrupt: false, holder: { pid, cwd: String(parsed?.cwd ?? ''), startedAt: String(parsed?.startedAt ?? ''), token: String(parsed?.token ?? '') } };
  } catch (err) {
    return err?.code === 'ENOENT' ? { missing: true, corrupt: false, holder: null } : { missing: false, corrupt: true, holder: null };
  }
}

function evictLockIfMatched(lockPath, expectedToken, expectedPid) {
  const current = readLockHolder(lockPath);
  if (!current.missing && current.holder?.token === expectedToken && current.holder?.pid === expectedPid) {
    try { fs.unlinkSync(lockPath); } catch { /* ignore race */ }
  }
}

function evictCorruptIfAged(lockPath, staleGraceMs) {
  try {
    if (Date.now() - fs.statSync(lockPath).mtimeMs < staleGraceMs) return false;
    fs.unlinkSync(lockPath);
    return true;
  } catch { return true; }
}

function registerCleanupHandlers(lockPath, token, registerSignals) {
  let released = false;
  const releaseSync = () => {
    if (released) return;
    released = true;
    const current = readLockHolder(lockPath);
    if (!current.missing && current.holder?.token === token) {
      try { fs.unlinkSync(lockPath); } catch { /* ignore */ }
    }
  };
  if (!registerSignals) return { releaseSync, detach: () => {} };
  let detach = () => {};
  const onExit = () => releaseSync();
  const makeSignalHandler = (sig) => () => {
    releaseSync();
    detach();
    process.kill(process.pid, sig);
  };
  const onSigInt = makeSignalHandler('SIGINT');
  const onSigTerm = makeSignalHandler('SIGTERM');
  detach = () => {
    process.off('exit', onExit);
    process.off('SIGINT', onSigInt);
    process.off('SIGTERM', onSigTerm);
  };
  process.on('exit', onExit);
  process.on('SIGINT', onSigInt);
  process.on('SIGTERM', onSigTerm);
  return { releaseSync, detach };
}

function handleContendedLock({ lockPath, staleGraceMs, checkPidAlive, log, lastWaitLogAt }) {
  const state = readLockHolder(lockPath);
  if (state.missing) return { retryNow: true, lastWaitLogAt, holder: null };
  if (state.corrupt) {
    if (!evictCorruptIfAged(lockPath, staleGraceMs)) return { retryNow: false, lastWaitLogAt, holder: null };
    log(`[verify-gate-lock] Evicting stale corrupt lockfile (${lockPath}).`);
    return { retryNow: true, lastWaitLogAt, holder: null };
  }
  if (!checkPidAlive(state.holder.pid)) {
    log(`[verify-gate-lock] Evicting stale lock held by dead PID ${state.holder.pid} (${lockPath}).`);
    evictLockIfMatched(lockPath, state.holder.token, state.holder.pid);
    return { retryNow: true, lastWaitLogAt, holder: null };
  }
  const now = Date.now();
  let nextLogAt = lastWaitLogAt;
  if (now - lastWaitLogAt >= WAIT_LOG_INTERVAL_MS) {
    log(`[verify-gate-lock] Waiting for verify gate lock held by PID ${state.holder.pid} (cwd: ${state.holder.cwd || 'unknown'})...`);
    nextLogAt = now;
  }
  return { retryNow: false, lastWaitLogAt: nextLogAt, holder: state.holder };
}

export async function acquireVerifyGateLock(options = {}) {
  const repoRoot = options.repoRoot ?? process.cwd();
  const lockPath = options.lockPath ?? resolveVerifyGateLockPath({ repoRoot, lockDir: options.lockDir });
  const pollMs = options.pollMs ?? DEFAULT_POLL_MS;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const staleGraceMs = options.staleGraceMs ?? DEFAULT_STALE_GRACE_MS;
  const log = options.log ?? console.log;
  const pid = options.pid ?? process.pid;
  const checkPidAlive = options.checkPidAlive ?? isPidAlive;
  const registerSignals = options.registerSignalHandlers ?? true;
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });

  const token = crypto.randomUUID();
  const deadline = Date.now() + timeoutMs;
  let lastWaitLogAt = 0;
  let lastHolder = null;

  while (true) {
    if (tryCreateLockFile(lockPath, { pid, cwd: path.resolve(repoRoot), startedAt: new Date().toISOString(), token })) {
      const cleanup = registerCleanupHandlers(lockPath, token, registerSignals);
      return { lockPath, token, release: async () => { cleanup.releaseSync(); cleanup.detach(); } };
    }
    const check = handleContendedLock({ lockPath, staleGraceMs, checkPidAlive, log, lastWaitLogAt });
    lastWaitLogAt = check.lastWaitLogAt;
    if (check.holder) lastHolder = check.holder;
    if (check.retryNow) continue;
    if (Date.now() >= deadline) {
      throw new Error(`Timed out waiting for verify gate lock (${lockPath}) held by PID ${lastHolder?.pid ?? 'unknown'}.`);
    }
    await new Promise((resolve) => setTimeout(resolve, Math.max(10, Math.min(pollMs, deadline - Date.now()))));
  }
}
