/**
 * Purpose: Stdio NDJSON JSON-RPC 2.0 ACP transport and AGY CLI argument builder.
 * Context: Bridges harness adapters to child ACP processes with control timeouts, backpressure write queue, and reply barriers.
 * Exports/Usage: Export AcpTransport, AcpTransportFactory, AcpRpcError, createStdioAcpTransport, buildAgyAcpSpawnArgs.
 * Prerequisites: Node >= 22.18.0 (node:child_process, node:readline), erasableSyntaxOnly TS, and ./acp-write-queue.ts.
 */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createInterface, type Interface as ReadlineInterface } from 'node:readline';
import {
  ACP_RPC_TIMEOUT_CODE,
  AcpWriteQueue,
  DEFAULT_ACP_CONTROL_TIMEOUT_MS,
  DEFAULT_ACP_SESSION_LOAD_TIMEOUT_MS,
  buildAgyAcpSpawnArgs,
  createControlTimeoutError,
  formatChildExitError,
  resolveAcpWriteFailure,
  resolveControlTimeoutSpec,
  type AcpEnqueueOptions,
  type AgyAcpSpawnOptions,
} from './acp-write-queue.ts';

export interface JsonRpcRequest {
  jsonrpc: '2.0';
  id: number | string;
  method: string;
  params?: unknown;
}

export interface JsonRpcNotification {
  jsonrpc: '2.0';
  method: string;
  params?: unknown;
}

export interface AcpTransportRequestOptions {
  readonly timeoutMs?: number;
  readonly afterReply?: boolean;
}

export interface AcpTransport {
  readonly pid?: number;
  request<T>(method: string, params?: unknown, options?: AcpTransportRequestOptions): Promise<T>;
  notify(method: string, params?: unknown): Promise<void>;
  onNotification(handler: (method: string, params: unknown) => void): () => void;
  onServerRequest(handler: (method: string, params: unknown) => Promise<unknown>): void;
  hasPendingServerReplies?(): boolean;
  waitForPendingServerReplies?(): Promise<void>;
  close(): Promise<void>;
}

export interface AcpSpawnSpec {
  command: string;
  args: string[];
  cwd: string;
  env?: Record<string, string>;
  controlTimeoutMs?: number;
  sessionLoadTimeoutMs?: number;
  methodTimeoutsMs?: Readonly<Record<string, number>>;
}

export interface AcpStdioTransportOptions {
  readonly controlTimeoutMs?: number;
  readonly sessionLoadTimeoutMs?: number;
  readonly methodTimeoutsMs?: Readonly<Record<string, number>>;
  readonly onWriteError?: (
    err: Error,
    context: { readonly kind: 'reply' | 'request' | 'notification'; readonly method?: string; readonly id?: number | string },
  ) => void;
}

export type AcpTransportFactory = (spawnSpec: AcpSpawnSpec) => Promise<AcpTransport>;

export class AcpRpcError extends Error {
  readonly code: number;
  readonly rpcCode: number;
  readonly data?: unknown;
  readonly rpcData?: unknown;

  constructor(code: number, message: string, data?: unknown) {
    super(message);
    this.name = 'AcpRpcError';
    this.code = code;
    this.rpcCode = code;
    this.data = data;
    this.rpcData = data;
  }
}

export {
  ACP_RPC_TIMEOUT_CODE,
  DEFAULT_ACP_CONTROL_TIMEOUT_MS,
  DEFAULT_ACP_SESSION_LOAD_TIMEOUT_MS,
  buildAgyAcpSpawnArgs,
  type AgyAcpSpawnOptions,
};

const CLOSE_GRACE_MS = 1_500;
const STDERR_TAIL_LIMIT = 2_048;

interface PendingRpc {
  readonly method: string;
  readonly resolve: (value: unknown) => void;
  readonly reject: (reason: Error) => void;
  readonly timeoutMs?: number;
  readonly sliding: boolean;
  timer?: ReturnType<typeof setTimeout>;
}

interface TransportState {
  child: ChildProcessWithoutNullStreams;
  rl: ReadlineInterface;
  writeQueue: AcpWriteQueue;
  pending: Map<number | string, PendingRpc>;
  notificationHandlers: Set<(method: string, params: unknown) => void>;
  serverRequestHandler?: (method: string, params: unknown) => Promise<unknown>;
  nextId: number;
  closed: boolean;
  exited: boolean;
  exitCode?: number | null;
  exitSignal?: NodeJS.Signals | null;
  exitWaiters: Set<() => void>;
  inFlightServerReplies: number;
  pendingServerRequests: number;
  serverReplyIdleWaiters: Set<() => void>;
  closePromise?: Promise<void>;
  stderrTail: string;
  controlTimeoutMs?: number;
  sessionLoadTimeoutMs?: number;
  methodTimeoutsMs?: Readonly<Record<string, number>>;
  onWriteError?: AcpStdioTransportOptions['onWriteError'];
}

function armPendingTimer(state: TransportState, id: number | string, entry: PendingRpc): void {
  if (entry.timer) clearTimeout(entry.timer);
  if (!entry.timeoutMs || entry.timeoutMs <= 0) return;
  const timeoutMs = entry.timeoutMs;
  entry.timer = setTimeout(() => {
    const current = state.pending.get(id);
    if (!current) return;
    state.pending.delete(id);
    current.timer = undefined;
    current.reject(createControlTimeoutError(current.method, timeoutMs));
  }, timeoutMs);
  entry.timer.unref?.();
}

function refreshSlidingControlTimeouts(state: TransportState): void {
  for (const [id, entry] of state.pending.entries()) {
    if (entry.sliding && entry.timeoutMs) armPendingTimer(state, id, entry);
  }
}

function takePendingEntry(state: TransportState, id: number | string): PendingRpc | undefined {
  const entry = state.pending.get(id);
  if (!entry) return undefined;
  state.pending.delete(id);
  if (entry.timer) {
    clearTimeout(entry.timer);
    entry.timer = undefined;
  }
  return entry;
}

function rejectAllPending(state: TransportState, reason: Error): void {
  for (const entry of state.pending.values()) {
    if (entry.timer) {
      clearTimeout(entry.timer);
      entry.timer = undefined;
    }
    entry.reject(reason);
  }
  state.pending.clear();
  state.writeQueue.rejectAll(reason);
}

async function writeNdjson(state: TransportState, payload: unknown, options?: AcpEnqueueOptions): Promise<void> {
  if (state.exited && !state.closed) throw formatChildExitError(state);
  if (state.closed) throw new Error('ACP stdio transport is closed');
  const line = `${JSON.stringify(payload)}\n`;
  await state.writeQueue.enqueue(line, options);
}

async function writeServerReplyFrame(state: TransportState, frame: unknown, id: number | string): Promise<void> {
  state.inFlightServerReplies += 1;
  try {
    await writeNdjson(state, frame, { kind: 'reply' });
  } catch (err) {
    const resolved = await resolveAcpWriteFailure(state, err);
    if (state.onWriteError) {
      state.onWriteError(resolved, { kind: 'reply', id });
    } else {
      console.error(`[acp-stdio-transport] Failed to write server reply frame (id=${String(id)}): ${resolved.message}`);
    }
    throw resolved;
  } finally {
    state.inFlightServerReplies = Math.max(0, state.inFlightServerReplies - 1);
    state.writeQueue.notifyReplyBarrierChanged();
    if (state.inFlightServerReplies === 0) {
      for (const wake of [...state.serverReplyIdleWaiters]) wake();
      state.serverReplyIdleWaiters.clear();
    }
  }
}

async function handleServerRequest(
  state: TransportState,
  id: number | string,
  method: string,
  params: unknown,
): Promise<void> {
  state.pendingServerRequests += 1;
  try {
    if (!state.serverRequestHandler) {
      await writeServerReplyFrame(state, {
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: `Method not found: ${method}` },
      }, id);
      return;
    }
    let frame: unknown;
    try {
      const result = await state.serverRequestHandler(method, params);
      frame = { jsonrpc: '2.0', id, result: result ?? null };
    } catch (err) {
      const code = err instanceof AcpRpcError ? err.code : -32000;
      const data = err instanceof AcpRpcError ? err.data : undefined;
      const message = err instanceof Error ? err.message : String(err);
      frame = { jsonrpc: '2.0', id, error: { code, message, ...(data !== undefined ? { data } : {}) } };
    }
    await writeServerReplyFrame(state, frame, id);
  } finally {
    state.pendingServerRequests = Math.max(0, state.pendingServerRequests - 1);
    state.writeQueue.notifyReplyBarrierChanged();
  }
}

function resolvePendingResponse(state: TransportState, id: number | string, parsed: Record<string, unknown>): void {
  const pending = takePendingEntry(state, id);
  if (!pending) return;
  const errObj = parsed.error as { code?: number; message?: string; data?: unknown } | undefined;
  if (errObj) {
    const code = typeof errObj.code === 'number' ? errObj.code : -32000;
    const msg = typeof errObj.message === 'string' ? errObj.message : 'Unknown ACP JSON-RPC error';
    pending.reject(new AcpRpcError(code, msg, errObj.data));
    return;
  }
  pending.resolve(parsed.result);
}

function handleIncomingLine(state: TransportState, line: string): void {
  const trimmed = line.trim();
  if (!trimmed) return;
  let parsed: Record<string, unknown>;
  try {
    const raw: unknown = JSON.parse(trimmed);
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return;
    parsed = raw as Record<string, unknown>;
  } catch {
    return;
  }
  const id = parsed.id as number | string | undefined;
  const method = typeof parsed.method === 'string' ? parsed.method : undefined;
  if (id !== undefined && method) {
    refreshSlidingControlTimeouts(state);
    void handleServerRequest(state, id, method, parsed.params).catch(() => {
      // Failure already logged and surfaced by writeServerReplyFrame; prevent unhandled rejection crash.
    });
    return;
  }
  if (id !== undefined) {
    resolvePendingResponse(state, id, parsed);
    return;
  }
  if (!method) return;
  refreshSlidingControlTimeouts(state);
  for (const handler of [...state.notificationHandlers]) {
    try {
      handler(method, parsed.params);
    } catch {
      // Isolate notification subscriber errors from transport loop.
    }
  }
}

function killTransportGroup(child: ChildProcessWithoutNullStreams, signal: NodeJS.Signals): void {
  if (process.platform !== 'win32' && typeof child.pid === 'number' && child.pid > 0) {
    try { process.kill(-child.pid, signal); return; } catch { /* Fall back to direct child signal. */ }
  }
  try { child.kill(signal); } catch { /* Child already exited. */ }
}

function closeTransportProcess(state: TransportState): Promise<void> {
  if (state.closePromise) return state.closePromise;
  state.closed = true;
  rejectAllPending(state, new Error('ACP stdio transport closed'));
  state.rl.close();
  try {
    state.child.stdin.end();
  } catch {
    // Ignore stdin end errors during shutdown.
  }
  if (state.exited) {
    state.closePromise = Promise.resolve();
    return state.closePromise;
  }
  state.closePromise = new Promise<void>((resolve) => {
    const forceTimer = setTimeout(() => {
      if (!state.exited) killTransportGroup(state.child, 'SIGKILL');
    }, CLOSE_GRACE_MS);
    forceTimer.unref?.();
    state.child.once('exit', () => {
      clearTimeout(forceTimer);
      resolve();
    });
    killTransportGroup(state.child, 'SIGTERM');
  });
  return state.closePromise;
}

function buildTransportHandle(state: TransportState): AcpTransport {
  return {
    ...(typeof state.child.pid === 'number' ? { pid: state.child.pid } : {}),
    async request<T>(method: string, params?: unknown, options?: AcpTransportRequestOptions): Promise<T> {
      if (state.exited && !state.closed) throw formatChildExitError(state);
      if (state.closed || state.exited) throw new Error(`Cannot send ACP request "${method}": transport is closed`);
      const id = state.nextId++;
      const req: JsonRpcRequest = { jsonrpc: '2.0', id, method, ...(params !== undefined ? { params } : {}) };
      const timeoutSpec = resolveControlTimeoutSpec(state, method, options?.timeoutMs);
      const afterReply = options?.afterReply ?? (method === 'session/prompt');
      return new Promise<T>((resolve, reject) => {
        const entry: PendingRpc = {
          method,
          resolve: (value) => resolve(value as T),
          reject,
          timeoutMs: timeoutSpec?.timeoutMs,
          sliding: timeoutSpec?.sliding ?? false,
        };
        state.pending.set(id, entry);
        if (entry.timeoutMs) armPendingTimer(state, id, entry);
        writeNdjson(state, req, { kind: 'normal', afterReply }).catch((err) => {
          const taken = takePendingEntry(state, id);
          if (taken) taken.reject(err instanceof Error ? err : new Error(String(err)));
        });
      });
    },
    async notify(method: string, params?: unknown): Promise<void> {
      const note: JsonRpcNotification = { jsonrpc: '2.0', method, ...(params !== undefined ? { params } : {}) };
      try {
        await writeNdjson(state, note, { kind: 'normal', afterReply: false });
      } catch (err) {
        const resolved = await resolveAcpWriteFailure(state, err);
        state.onWriteError?.(resolved, { kind: 'notification', method });
        throw resolved;
      }
    },
    onNotification(handler: (method: string, params: unknown) => void): () => void {
      state.notificationHandlers.add(handler);
      return () => state.notificationHandlers.delete(handler);
    },
    onServerRequest(handler: (method: string, params: unknown) => Promise<unknown>): void {
      state.serverRequestHandler = handler;
    },
    hasPendingServerReplies(): boolean {
      return state.inFlightServerReplies > 0 || state.writeQueue.hasPendingReplies();
    },
    async waitForPendingServerReplies(): Promise<void> {
      await state.writeQueue.waitForReplyFlush();
      if (state.inFlightServerReplies === 0) return;
      await new Promise<void>((resolve) => {
        state.serverReplyIdleWaiters.add(resolve);
      });
    },
    close(): Promise<void> {
      return closeTransportProcess(state);
    },
  };
}

export const createStdioAcpTransport = async (
  spawnSpec: AcpSpawnSpec,
  options?: AcpStdioTransportOptions,
): Promise<AcpTransport> => {
  const env = spawnSpec.env ? { ...process.env, ...spawnSpec.env } : process.env;
  const child = spawn(spawnSpec.command, spawnSpec.args, {
    cwd: spawnSpec.cwd,
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
    detached: process.platform !== 'win32',
  });
  const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
  const state: TransportState = {
    child,
    rl,
    writeQueue: null as unknown as AcpWriteQueue,
    pending: new Map(),
    notificationHandlers: new Set(),
    nextId: 1,
    closed: false,
    exited: false,
    exitWaiters: new Set(),
    inFlightServerReplies: 0,
    pendingServerRequests: 0,
    serverReplyIdleWaiters: new Set(),
    stderrTail: '',
    controlTimeoutMs: options?.controlTimeoutMs ?? spawnSpec.controlTimeoutMs,
    sessionLoadTimeoutMs: options?.sessionLoadTimeoutMs ?? spawnSpec.sessionLoadTimeoutMs,
    methodTimeoutsMs: options?.methodTimeoutsMs ?? spawnSpec.methodTimeoutsMs,
    onWriteError: options?.onWriteError,
  };
  state.writeQueue = new AcpWriteQueue({
    getTarget: () => state.child.stdin,
    isClosed: () => state.closed || state.exited,
    mapWriteError: (err) => resolveAcpWriteFailure(state, err),
    hasExternalPendingReply: () => state.inFlightServerReplies > 0 || state.pendingServerRequests > 0,
  });

  child.stderr.on('data', (chunk: Buffer | string) => {
    const next = state.stderrTail + chunk.toString();
    state.stderrTail = next.length > STDERR_TAIL_LIMIT ? next.slice(-STDERR_TAIL_LIMIT) : next;
  });
  rl.on('line', (line) => handleIncomingLine(state, line));
  rl.on('error', () => { /* Child exit handler rejects pending RPCs. */ });
  child.stdin.on('error', () => { /* Handled per-write via AcpWriteQueue & resolveWriteFailure. */ });
  child.on('exit', (code, signal) => {
    state.exited = true;
    state.exitCode = code;
    state.exitSignal = signal;
    for (const wake of [...state.exitWaiters]) wake();
    state.exitWaiters.clear();
    rejectAllPending(state, formatChildExitError(state));
  });

  await new Promise<void>((resolve, reject) => {
    let settled = false;
    child.once('spawn', () => { settled = true; resolve(); });
    child.on('error', (err) => {
      if (!settled) { settled = true; reject(err); return; }
      rejectAllPending(state, err);
    });
  });

  return buildTransportHandle(state);
};
