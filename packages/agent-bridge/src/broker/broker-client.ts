/**
 * Purpose: Client connector and detached launcher for SessionRunnerBroker.
 * Context: Enables daemon-server hot restarts to reconnect via broker.json and reattach active turns cleanly.
 * Exports/Usage: Export SessionRunnerBrokerClient, ensureSessionRunnerBroker, and readBrokerDiscoveryRecord.
 * Prerequisites: Node >= 22.18.0 (node:net, node:fs, node:child_process), ./protocol.ts, and ./session-handle.ts.
 */
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { createInterface, type Interface as ReadlineInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import type {
  HarnessSessionHandle,
  NormalizedTurnEvent,
  OpenPartnerSessionRequest,
} from '../contracts.ts';
import {
  asRecord,
  resolveBrokerPaths,
  writeNdjsonFrame,
  type BrokerAttachResult,
  type BrokerDiscoveryRecord,
  type BrokerPingResult,
  type BrokerSessionDescriptor,
  type BrokerSessionState,
} from './protocol.ts';
import { BrokerSessionHandle } from './session-handle.ts';

interface PendingRpc {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
}

export interface AttachSessionResult {
  handle: HarnessSessionHandle;
  descriptor: BrokerSessionDescriptor;
  currentTurnEvents: readonly NormalizedTurnEvent[];
}

export interface EnsureBrokerOptions {
  stateDir: string;
  brokerCliPath?: string;
  spawnDetached?: boolean;
  env?: Record<string, string>;
  connectTimeoutMs?: number;
  existingBrokerRetryMs?: readonly number[];
  maxExistingConnectAttempts?: number;
  isPidAliveFn?: (pid: number) => boolean;
}

export const BROKER_LIVE_UNREACHABLE_CODE = 'BROKER_LIVE_UNREACHABLE';
const DEFAULT_EXISTING_BROKER_RETRY_MS = [80, 160, 320, 500, 800] as const;
const DEFAULT_MAX_EXISTING_CONNECT_ATTEMPTS = 5;
const DEFAULT_CONNECT_TIMEOUT_MS = 5_000;
const SPAWN_LOCK_STALE_MS = 15_000;
const SPAWN_LOCK_POLL_MS = 40;

export class BrokerLiveUnreachableError extends Error {
  readonly code = BROKER_LIVE_UNREACHABLE_CODE;
  readonly pid: number;

  constructor(pid: number, cause?: unknown) {
    const suffix = cause instanceof Error && cause.message ? ` (${cause.message})` : '';
    super(`Live SessionRunnerBroker (pid=${pid}) is temporarily unreachable; refusing to clobber active sessions${suffix}`);
    this.name = 'BrokerLiveUnreachableError';
    this.pid = pid;
    if (cause !== undefined) this.cause = cause;
  }
}

export type TryConnectExistingBrokerResult =
  | { status: 'connected'; client: SessionRunnerBrokerClient; discovery: BrokerDiscoveryRecord }
  | { status: 'absent' }
  | { status: 'stale'; discovery: BrokerDiscoveryRecord };

interface SpawnLockRecord {
  pid: number;
  createdAt: number;
  token?: string;
}

export function isPidAlive(pid: number): boolean {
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

function openSocket(target: { path: string } | { host: string; port: number }): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const socket = 'path' in target ? net.createConnection(target.path) : net.createConnection(target.port, target.host);
    const onError = (err: Error) => { socket.destroy(); reject(err); };
    const onConnect = () => { socket.off('error', onError); resolve(socket); };
    socket.once('error', onError);
    socket.once('connect', onConnect);
  });
}

async function connectWithDiscovery(discovery: BrokerDiscoveryRecord): Promise<net.Socket> {
  if (discovery.socketPath) {
    try {
      return await openSocket({ path: discovery.socketPath });
    } catch {
      // Fall back to loopback TCP when Unix socket path is unavailable or stale.
    }
  }
  return openSocket({ host: discovery.host, port: discovery.port });
}

export function readBrokerDiscoveryRecord(stateDir: string): BrokerDiscoveryRecord | undefined {
  const { discoveryFilePath } = resolveBrokerPaths(stateDir);
  try {
    const raw = fs.readFileSync(discoveryFilePath, 'utf8');
    const parsed = JSON.parse(raw) as Partial<BrokerDiscoveryRecord>;
    if (typeof parsed.pid !== 'number' || typeof parsed.host !== 'string' || typeof parsed.port !== 'number' || typeof parsed.token !== 'string') {
      return undefined;
    }
    return parsed as BrokerDiscoveryRecord;
  } catch {
    return undefined;
  }
}

export class SessionRunnerBrokerClient {
  readonly #socket: net.Socket;
  readonly #rl: ReadlineInterface;
  readonly #pending = new Map<string, PendingRpc>();
  readonly #handles = new Map<string, Set<BrokerSessionHandle>>();
  #closed = false;

  private constructor(socket: net.Socket) {
    this.#socket = socket;
    this.#rl = createInterface({ input: socket, crlfDelay: Infinity });
    this.#rl.on('line', (line) => this.#handleLine(line));
    this.#rl.on('error', () => { /* Socket close listener cleans up pending RPCs. */ });
    socket.once('close', () => this.#onSocketClosed());
    socket.on('error', () => { /* Close listener cleans up pending RPCs. */ });
  }

  static async connect(discovery: BrokerDiscoveryRecord): Promise<SessionRunnerBrokerClient> {
    const socket = await connectWithDiscovery(discovery);
    const client = new SessionRunnerBrokerClient(socket);
    try {
      await client.request('auth', { token: discovery.token });
      return client;
    } catch (err) {
      await client.closeClientOnly();
      throw err;
    }
  }

  ping(): Promise<BrokerPingResult> {
    return this.request<BrokerPingResult>('broker.ping');
  }

  async listSessions(): Promise<BrokerSessionDescriptor[]> {
    const res = await this.request<{ sessions: BrokerSessionDescriptor[] }>('session.list');
    return res.sessions;
  }

  async openSession(request: OpenPartnerSessionRequest): Promise<HarnessSessionHandle> {
    const daemonSessionId = request.daemonSessionId ?? request.sessionId ?? randomUUID();
    await this.request<{ descriptor: BrokerSessionDescriptor }>('session.open', {
      request: {
        ...request,
        daemonSessionId,
        ...(request.userQuestionPolicy !== undefined ? { userQuestionPolicy: request.userQuestionPolicy } : {}),
      },
    });
    const { handle } = await this.attachSession(daemonSessionId, { afterSeq: 0 });
    return handle;
  }

  async attachSession(daemonSessionId: string, options?: { afterSeq?: number }): Promise<AttachSessionResult> {
    const placeholderDescriptor: BrokerSessionDescriptor = {
      daemonSessionId,
      partnerId: 'attaching',
      harness: 'agy',
      cwd: '',
      state: 'starting',
      snapshot: {
        partnerId: 'attaching',
        harness: 'agy',
        soulSha256: '',
        allowedNativeTools: [],
        resolvedSkills: [],
        resolvedMcpServers: [],
        runtimeEpochSha256: '',
        createdAt: new Date(0).toISOString(),
      },
      lastSeq: options?.afterSeq ?? 0,
      activeTurnId: null,
      pendingPermissions: [],
    };
    const handle = new BrokerSessionHandle(this, placeholderDescriptor);
    this.#registerHandle(daemonSessionId, handle);
    try {
      const attachRes = await this.request<BrokerAttachResult>('session.attach', {
        daemonSessionId,
        afterSeq: options?.afterSeq ?? 0,
      });
      const hydrated = new BrokerSessionHandle(this, attachRes.descriptor);
      this.#swapHandle(daemonSessionId, handle, hydrated);
      return {
        handle: hydrated,
        descriptor: attachRes.descriptor,
        currentTurnEvents: attachRes.currentTurnEvents,
      };
    } catch (err) {
      this.#unregisterHandle(daemonSessionId, handle);
      throw err;
    }
  }

  async closeClientOnly(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.#rejectPending(new Error('Broker client disconnected'));
    for (const set of this.#handles.values()) {
      for (const handle of set) handle.clearLocalListeners();
    }
    this.#handles.clear();
    this.#rl.close();
    this.#socket.destroy();
  }

  async shutdownBroker(options: { killSessions?: boolean } = {}): Promise<void> {
    if (!this.#closed) {
      await this.request('broker.shutdown', { killSessions: options.killSessions === true }).catch(() => {});
    }
    await this.closeClientOnly();
  }

  request<T>(method: string, params?: unknown): Promise<T> {
    if (this.#closed || this.#socket.destroyed) {
      return Promise.reject(new Error(`Cannot send "${method}": broker client is closed`));
    }
    const id = randomUUID();
    return new Promise<T>((resolve, reject) => {
      this.#pending.set(id, { resolve: (value) => resolve(value as T), reject });
      writeNdjsonFrame(this.#socket, { kind: 'req', id, method, ...(params !== undefined ? { params } : {}) });
    });
  }

  #registerHandle(daemonSessionId: string, handle: BrokerSessionHandle): void {
    let set = this.#handles.get(daemonSessionId);
    if (!set) {
      set = new Set();
      this.#handles.set(daemonSessionId, set);
    }
    set.add(handle);
  }

  #swapHandle(daemonSessionId: string, temp: BrokerSessionHandle, hydrated: BrokerSessionHandle): void {
    const tempEvents: NormalizedTurnEvent[] = [];
    temp.subscribe((ev) => tempEvents.push(ev))();
    for (const ev of tempEvents) hydrated.pushEvent(ev);
    temp.clearLocalListeners();
    this.#unregisterHandle(daemonSessionId, temp);
    this.#registerHandle(daemonSessionId, hydrated);
  }

  #unregisterHandle(daemonSessionId: string, handle: BrokerSessionHandle): void {
    const set = this.#handles.get(daemonSessionId);
    if (!set) return;
    set.delete(handle);
    if (set.size === 0) this.#handles.delete(daemonSessionId);
  }

  #handleLine(line: string): void {
    const trimmed = line.trim();
    if (!trimmed) return;
    let parsed: Record<string, unknown> | undefined;
    try { parsed = asRecord(JSON.parse(trimmed)); } catch { return; }
    if (!parsed) return;
    if (parsed.kind === 'res' && typeof parsed.id === 'string') {
      const pending = this.#pending.get(parsed.id);
      if (!pending) return;
      this.#pending.delete(parsed.id);
      if (parsed.ok === true) pending.resolve(parsed.result);
      else pending.reject(new Error(typeof parsed.error === 'string' ? parsed.error : 'Broker RPC failed'));
      return;
    }
    if (parsed.kind === 'event' && typeof parsed.daemonSessionId === 'string' && parsed.event) {
      const set = this.#handles.get(parsed.daemonSessionId);
      if (!set) return;
      for (const handle of [...set]) handle.pushEvent(parsed.event as NormalizedTurnEvent);
      return;
    }
    if (parsed.kind === 'state' && typeof parsed.daemonSessionId === 'string' && typeof parsed.state === 'string') {
      const set = this.#handles.get(parsed.daemonSessionId);
      if (!set) return;
      const extId = typeof parsed.externalSessionId === 'string' ? parsed.externalSessionId : undefined;
      for (const handle of [...set]) handle.applyStateUpdate(parsed.state as BrokerSessionState, extId);
    }
  }

  #onSocketClosed(): void {
    this.#closed = true;
    this.#rejectPending(new Error('Broker client socket closed'));
    this.#rl.close();
  }

  #rejectPending(err: Error): void {
    for (const pending of this.#pending.values()) pending.reject(err);
    this.#pending.clear();
  }
}

async function connectAndPingOnce(
  discovery: BrokerDiscoveryRecord,
): Promise<{ ok: true; client: SessionRunnerBrokerClient } | { ok: false; err: unknown }> {
  let client: SessionRunnerBrokerClient | undefined;
  try {
    client = await SessionRunnerBrokerClient.connect(discovery);
    await client.ping();
    return { ok: true, client };
  } catch (err) {
    await client?.closeClientOnly().catch(() => {});
    return { ok: false, err };
  }
}

export async function tryConnectExistingBrokerWithRetry(
  stateDir: string,
  options?: Pick<EnsureBrokerOptions, 'existingBrokerRetryMs' | 'maxExistingConnectAttempts' | 'isPidAliveFn'>,
): Promise<TryConnectExistingBrokerResult> {
  const aliveCheck = options?.isPidAliveFn ?? isPidAlive;
  const maxAttempts = Math.max(1, options?.maxExistingConnectAttempts ?? DEFAULT_MAX_EXISTING_CONNECT_ATTEMPTS);
  const retryDelays = options?.existingBrokerRetryMs ?? DEFAULT_EXISTING_BROKER_RETRY_MS;
  let lastError: unknown;

  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const discovery = readBrokerDiscoveryRecord(stateDir);
    if (!discovery) return { status: 'absent' };
    if (!aliveCheck(discovery.pid)) return { status: 'stale', discovery };

    const res = await connectAndPingOnce(discovery);
    if (res.ok) return { status: 'connected', client: res.client, discovery };
    lastError = res.err;

    if (attempt + 1 < maxAttempts) {
      const delayMs = retryDelays[Math.min(attempt, retryDelays.length - 1)] ?? 0;
      if (delayMs > 0) await sleep(delayMs);
    }
  }

  const finalDiscovery = readBrokerDiscoveryRecord(stateDir);
  if (!finalDiscovery) return { status: 'absent' };
  if (!aliveCheck(finalDiscovery.pid)) return { status: 'stale', discovery: finalDiscovery };
  throw new BrokerLiveUnreachableError(finalDiscovery.pid, lastError);
}

function cleanupStaleBrokerFiles(discoveryFilePath: string, socketPath?: string): void {
  fs.rmSync(discoveryFilePath, { force: true });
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
  options: EnsureBrokerOptions,
  aliveCheck: (pid: number) => boolean,
  timeoutMs: number,
): Promise<{ kind: 'connected'; client: SessionRunnerBrokerClient } | { kind: 'locked'; lockPath: string; token: string }> {
  const { stateDir } = resolveBrokerPaths(options.stateDir);
  const lockPath = path.join(stateDir, 'broker.spawn.lock');
  const token = randomUUID();
  const deadline = Date.now() + timeoutMs;

  while (true) {
    if (tryWriteSpawnLock(lockPath, token)) return { kind: 'locked', lockPath, token };
    if (isSpawnLockStale(lockPath, aliveCheck)) {
      fs.rmSync(lockPath, { force: true });
      if (Date.now() < deadline) continue;
    }
    await sleep(SPAWN_LOCK_POLL_MS);
    const probe = await tryConnectExistingBrokerWithRetry(stateDir, options);
    if (probe.status === 'connected') return { kind: 'connected', client: probe.client };
    if (Date.now() >= deadline) {
      throw new Error(`Timed out waiting for SessionRunnerBroker startup lock at ${lockPath}`);
    }
  }
}

async function waitForSpawnedBroker(
  stateDir: string,
  discoveryFilePath: string,
  timeoutMs: number,
): Promise<SessionRunnerBrokerClient> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const discovery = readBrokerDiscoveryRecord(stateDir);
    if (discovery) {
      const res = await connectAndPingOnce(discovery);
      if (res.ok) return res.client;
    }
    await sleep(SPAWN_LOCK_POLL_MS);
  }
  throw new Error(`Timed out waiting for SessionRunnerBroker startup at ${discoveryFilePath}`);
}

export async function ensureSessionRunnerBroker(options: EnsureBrokerOptions): Promise<SessionRunnerBrokerClient> {
  const initialProbe = await tryConnectExistingBrokerWithRetry(options.stateDir, options);
  if (initialProbe.status === 'connected') return initialProbe.client;

  const { stateDir, discoveryFilePath, socketPath } = resolveBrokerPaths(options.stateDir);
  if (options.spawnDetached === false) {
    if (initialProbe.status === 'stale') cleanupStaleBrokerFiles(discoveryFilePath, socketPath);
    throw new Error(`No live SessionRunnerBroker found at ${discoveryFilePath}`);
  }

  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const timeoutMs = options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
  const lockOutcome = await acquireBrokerSpawnLock(options, options.isPidAliveFn ?? isPidAlive, timeoutMs);
  if (lockOutcome.kind === 'connected') return lockOutcome.client;

  try {
    const lockedProbe = await tryConnectExistingBrokerWithRetry(stateDir, options);
    if (lockedProbe.status === 'connected') return lockedProbe.client;
    cleanupStaleBrokerFiles(discoveryFilePath, socketPath);

    const cliPath = options.brokerCliPath ?? path.join(path.dirname(fileURLToPath(import.meta.url)), 'cli.ts');
    const child = spawn(process.execPath, [cliPath, '--state-dir', stateDir], {
      detached: true,
      stdio: 'ignore',
      env: options.env ? { ...process.env, ...options.env } : process.env,
    });
    child.unref();
    return await waitForSpawnedBroker(stateDir, discoveryFilePath, timeoutMs);
  } finally {
    releaseBrokerSpawnLock(lockOutcome.lockPath, lockOutcome.token);
  }
}
