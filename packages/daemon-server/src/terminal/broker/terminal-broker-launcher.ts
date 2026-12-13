/**
 * Purpose: Discovery reader, split-brain-safe launcher, and stale-PID lock cleanup for terminal-worker broker.
 * Context: Ensures daemon-server restarts adopt a live broker without clobbering active PTYs and evicts dead-PID descriptors.
 * Exports/Usage: Export readTerminalBrokerDescriptor, ensureTerminalWorkerBroker, and split-brain guard helpers.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true), node:child_process, node:fs, node:path, ./terminal-broker-client.ts.
 */
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { TerminalBrokerClient } from './terminal-broker-client.ts';
import {
  resolveTerminalBrokerPaths,
  type TerminalBrokerDescriptor,
} from './terminal-broker-protocol.ts';

export interface EnsureTerminalBrokerOptions {
  readonly stateDir: string;
  readonly spawnEntry?: string;
  readonly brokerCliPath?: string;
  readonly spawnDetached?: boolean;
  readonly env?: NodeJS.ProcessEnv;
  readonly connectTimeoutMs?: number;
  readonly existingBrokerRetryMs?: readonly number[];
  readonly maxExistingConnectAttempts?: number;
  readonly isPidAliveFn?: (pid: number) => boolean;
}

export type TryConnectExistingTerminalBrokerResult =
  | { readonly status: 'connected'; readonly client: TerminalBrokerClient; readonly descriptor: TerminalBrokerDescriptor }
  | { readonly status: 'absent' }
  | { readonly status: 'stale'; readonly descriptor: TerminalBrokerDescriptor };

interface SpawnLockRecord {
  readonly pid: number;
  readonly createdAt: number;
  readonly token?: string;
}

export const TERMINAL_BROKER_LIVE_UNREACHABLE_CODE = 'TERMINAL_BROKER_LIVE_UNREACHABLE';
const DEFAULT_EXISTING_BROKER_RETRY_MS = [80, 160, 320, 500, 800] as const;
const DEFAULT_MAX_EXISTING_CONNECT_ATTEMPTS = 5;
const DEFAULT_CONNECT_TIMEOUT_MS = 5_000;
const SPAWN_LOCK_STALE_MS = 15_000;
const SPAWN_LOCK_POLL_MS = 40;

export class TerminalBrokerLiveUnreachableError extends Error {
  readonly code = TERMINAL_BROKER_LIVE_UNREACHABLE_CODE;
  readonly pid: number;

  constructor(pid: number, cause?: unknown) {
    const suffix = cause instanceof Error && cause.message ? ` (${cause.message})` : '';
    super(`Live terminal-worker broker (pid=${pid}) is unreachable; refusing to clobber active PTYs${suffix}`);
    this.name = 'TerminalBrokerLiveUnreachableError';
    this.pid = pid;
    if (cause !== undefined) this.cause = cause;
  }
}

export function isTerminalBrokerPidAlive(pid: number): boolean {
  if (!Number.isFinite(pid) || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as { code?: string } | null)?.code === 'EPERM';
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function readTerminalBrokerDescriptor(stateDir: string): TerminalBrokerDescriptor | undefined {
  const { descriptorFilePath } = resolveTerminalBrokerPaths(stateDir);
  try {
    const raw = fs.readFileSync(descriptorFilePath, 'utf8');
    const parsed = JSON.parse(raw) as Partial<TerminalBrokerDescriptor>;
    if (
      typeof parsed.pid !== 'number' ||
      typeof parsed.host !== 'string' ||
      typeof parsed.port !== 'number' ||
      typeof parsed.token !== 'string'
    ) {
      return undefined;
    }
    return parsed as TerminalBrokerDescriptor;
  } catch {
    return undefined;
  }
}

async function connectAndPingOnce(
  descriptor: TerminalBrokerDescriptor,
): Promise<{ ok: true; client: TerminalBrokerClient } | { ok: false; err: unknown }> {
  let client: TerminalBrokerClient | undefined;
  try {
    client = await TerminalBrokerClient.connect(descriptor);
    await client.ping();
    return { ok: true, client };
  } catch (err) {
    await client?.closeClientOnly().catch(() => {});
    return { ok: false, err };
  }
}

export async function tryConnectExistingTerminalBrokerWithRetry(
  stateDir: string,
  options?: Pick<EnsureTerminalBrokerOptions, 'existingBrokerRetryMs' | 'maxExistingConnectAttempts' | 'isPidAliveFn'>,
): Promise<TryConnectExistingTerminalBrokerResult> {
  const aliveCheck = options?.isPidAliveFn ?? isTerminalBrokerPidAlive;
  const maxAttempts = Math.max(1, options?.maxExistingConnectAttempts ?? DEFAULT_MAX_EXISTING_CONNECT_ATTEMPTS);
  const retryDelays = options?.existingBrokerRetryMs ?? DEFAULT_EXISTING_BROKER_RETRY_MS;
  let lastError: unknown;

  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const descriptor = readTerminalBrokerDescriptor(stateDir);
    if (!descriptor) return { status: 'absent' };
    if (!aliveCheck(descriptor.pid)) return { status: 'stale', descriptor };

    const res = await connectAndPingOnce(descriptor);
    if (res.ok) return { status: 'connected', client: res.client, descriptor };
    lastError = res.err;

    if (attempt + 1 < maxAttempts) {
      const delayMs = retryDelays[Math.min(attempt, retryDelays.length - 1)] ?? 0;
      if (delayMs > 0) await sleep(delayMs);
    }
  }

  const finalDescriptor = readTerminalBrokerDescriptor(stateDir);
  if (!finalDescriptor) return { status: 'absent' };
  if (!aliveCheck(finalDescriptor.pid)) return { status: 'stale', descriptor: finalDescriptor };
  throw new TerminalBrokerLiveUnreachableError(finalDescriptor.pid, lastError);
}

function cleanupStaleBrokerFiles(descriptorFilePath: string, socketPath?: string): void {
  fs.rmSync(descriptorFilePath, { force: true });
  if (socketPath) fs.rmSync(socketPath, { force: true });
}

function isSpawnLockStale(lockPath: string, aliveCheck: (pid: number) => boolean): boolean {
  let raw: string;
  try {
    raw = fs.readFileSync(lockPath, 'utf8');
  } catch (err) {
    return (err as { code?: string } | null)?.code !== 'ENOENT';
  }
  try {
    const parsed = JSON.parse(raw) as Partial<SpawnLockRecord>;
    if (typeof parsed.pid === 'number' && typeof parsed.createdAt === 'number') {
      const ageMs = Date.now() - parsed.createdAt;
      return !aliveCheck(parsed.pid) || !Number.isFinite(ageMs) || ageMs > SPAWN_LOCK_STALE_MS;
    }
  } catch {
    // Fall through to stat mtime check for malformed lockfiles.
  }
  try {
    return Date.now() - fs.statSync(lockPath).mtimeMs > SPAWN_LOCK_STALE_MS;
  } catch {
    return false;
  }
}

function tryWriteSpawnLock(lockPath: string, token: string): boolean {
  let fd: number | undefined;
  try {
    fd = fs.openSync(lockPath, 'wx', 0o600);
    const payload: SpawnLockRecord = { pid: process.pid, createdAt: Date.now(), token };
    fs.writeFileSync(fd, JSON.stringify(payload), 'utf8');
    return true;
  } catch (err) {
    if ((err as { code?: string } | null)?.code === 'EEXIST') return false;
    throw err;
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* Ignore close errors. */ }
    }
  }
}

function releaseBrokerSpawnLock(lockPath: string, token: string): void {
  try {
    const parsed = JSON.parse(fs.readFileSync(lockPath, 'utf8')) as Partial<SpawnLockRecord>;
    if (parsed.token === token) fs.rmSync(lockPath, { force: true });
  } catch {
    // Ignore if already removed or replaced.
  }
}

async function acquireBrokerSpawnLock(
  options: EnsureTerminalBrokerOptions,
  aliveCheck: (pid: number) => boolean,
  timeoutMs: number,
): Promise<{ kind: 'connected'; client: TerminalBrokerClient } | { kind: 'locked'; lockPath: string; token: string }> {
  const { stateDir, spawnLockPath } = resolveTerminalBrokerPaths(options.stateDir);
  const token = randomUUID();
  const deadline = Date.now() + timeoutMs;

  while (true) {
    if (tryWriteSpawnLock(spawnLockPath, token)) return { kind: 'locked', lockPath: spawnLockPath, token };
    if (isSpawnLockStale(spawnLockPath, aliveCheck)) {
      fs.rmSync(spawnLockPath, { force: true });
      if (Date.now() < deadline) continue;
    }
    await sleep(SPAWN_LOCK_POLL_MS);
    const probe = await tryConnectExistingTerminalBrokerWithRetry(stateDir, options);
    if (probe.status === 'connected') return { kind: 'connected', client: probe.client };
    if (Date.now() >= deadline) {
      throw new Error(`Timed out waiting for terminal-worker broker startup lock at ${spawnLockPath}`);
    }
  }
}

async function waitForSpawnedBroker(
  stateDir: string,
  descriptorFilePath: string,
  timeoutMs: number,
): Promise<TerminalBrokerClient> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const descriptor = readTerminalBrokerDescriptor(stateDir);
    if (descriptor) {
      const res = await connectAndPingOnce(descriptor);
      if (res.ok) return res.client;
    }
    await sleep(SPAWN_LOCK_POLL_MS);
  }
  throw new Error(`Timed out waiting for terminal-worker broker startup at ${descriptorFilePath}`);
}

export async function ensureTerminalWorkerBroker(
  options: EnsureTerminalBrokerOptions,
): Promise<TerminalBrokerClient> {
  const initialProbe = await tryConnectExistingTerminalBrokerWithRetry(options.stateDir, options);
  if (initialProbe.status === 'connected') return initialProbe.client;

  const { stateDir, descriptorFilePath, socketPath } = resolveTerminalBrokerPaths(options.stateDir);
  if (initialProbe.status === 'stale') cleanupStaleBrokerFiles(descriptorFilePath, socketPath);
  if (options.spawnDetached === false) {
    throw new Error(`No live terminal-worker broker found at ${descriptorFilePath}`);
  }

  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const timeoutMs = options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
  const lockOutcome = await acquireBrokerSpawnLock(options, options.isPidAliveFn ?? isTerminalBrokerPidAlive, timeoutMs);
  if (lockOutcome.kind === 'connected') return lockOutcome.client;

  try {
    const lockedProbe = await tryConnectExistingTerminalBrokerWithRetry(stateDir, options);
    if (lockedProbe.status === 'connected') return lockedProbe.client;
    cleanupStaleBrokerFiles(descriptorFilePath, socketPath);

    const defaultEntry = path.join(path.dirname(fileURLToPath(import.meta.url)), 'terminal-broker-cli.ts');
    const entryPath = options.spawnEntry ?? options.brokerCliPath ?? defaultEntry;
    const child = spawn(process.execPath, [entryPath, '--state-dir', stateDir], {
      detached: true,
      stdio: 'ignore',
      env: options.env ? { ...process.env, ...options.env } : process.env,
    });
    child.unref();
    return await waitForSpawnedBroker(stateDir, descriptorFilePath, timeoutMs);
  } finally {
    releaseBrokerSpawnLock(lockOutcome.lockPath, lockOutcome.token);
  }
}
