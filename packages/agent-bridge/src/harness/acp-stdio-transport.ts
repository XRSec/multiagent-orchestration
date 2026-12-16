/**
 * Purpose: Stdio NDJSON JSON-RPC 2.0 ACP transport and AGY CLI argument builder.
 * Context: Bridges harness adapters to child ACP processes while preserving default ~/.gemini auth.
 * Exports/Usage: Export AcpTransport, AcpTransportFactory, createStdioAcpTransport, buildAgyAcpSpawnArgs.
 * Prerequisites: Node >= 22.18.0 (node:child_process, node:readline) and erasableSyntaxOnly TS.
 */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createInterface, type Interface as ReadlineInterface } from 'node:readline';
import type { SessionAgentMode, SessionPermissionMode } from '../contracts.ts';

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

export interface AcpTransport {
  readonly pid?: number;
  request<T>(method: string, params?: unknown): Promise<T>;
  notify(method: string, params?: unknown): Promise<void>;
  onNotification(handler: (method: string, params: unknown) => void): () => void;
  onServerRequest(handler: (method: string, params: unknown) => Promise<unknown>): void;
  close(): Promise<void>;
}

export interface AcpSpawnSpec {
  command: string;
  args: string[];
  cwd: string;
  env?: Record<string, string>;
}

export type AcpTransportFactory = (spawnSpec: AcpSpawnSpec) => Promise<AcpTransport>;

export class AcpRpcError extends Error {
  readonly code: number;
  readonly data?: unknown;

  constructor(code: number, message: string, data?: unknown) {
    super(message);
    this.name = 'AcpRpcError';
    this.code = code;
    this.data = data;
  }
}

const FORBIDDEN_FLAG_PATTERN =
  /^--(?:gemini-dir|append-system-prompt|system-prompt-append|prompt-append|system-prompt|add-dir|agent|settings|dangerously-skip-permissions)(?:=|$)/i;
const EXTRA_MODEL_FLAG_PATTERN = /^(?:--model|-m)(?:=|$)/i;
const ANTI_BILLING_SETTINGS = '{"useG1Credits":false}';
const CLOSE_GRACE_MS = 1_500;
const EPIPE_EXIT_GRACE_MS = 120;
const STDERR_TAIL_LIMIT = 2_048;
const PIPE_ERR_CODES = new Set<string>(['EPIPE', 'ERR_STREAM_DESTROYED', 'ERR_STREAM_WRITE_AFTER_END', 'ECONNRESET']);

export interface AgyAcpSpawnOptions {
  model?: string;
  geminiDir?: string;
  appDataDir?: string;
  useDefaultAgent?: boolean;
  sessionMode?: SessionAgentMode;
  permissionMode?: SessionPermissionMode;
  addDirs?: readonly string[];
  extraArgs?: string[];
}

function buildAgyAddDirArgs(addDirs: readonly string[] = []): string[] {
  const args: string[] = [];
  const seen = new Set<string>();
  for (const rawDir of addDirs) {
    const dir = rawDir.trim();
    if (dir.length > 0 && !seen.has(dir)) {
      seen.add(dir);
      args.push('--add-dir', dir);
    }
  }
  return args;
}

function validateAgyExtraArgs(extraArgs: readonly string[]): void {
  for (const arg of extraArgs) {
    const trimmed = arg.trim();
    if (FORBIDDEN_FLAG_PATTERN.test(trimmed)) {
      throw new Error(`Forbidden AGY ACP flag "${arg}": must preserve ~/.gemini and --agent prompt replacement`);
    }
    if (EXTRA_MODEL_FLAG_PATTERN.test(trimmed)) {
      throw new Error(`Invalid AGY ACP extraArg "${arg}": "--model" is a root agy flag and must be passed via options.model before "acp"`);
    }
  }
}

function normalizeOptionalSpawnOption(value: string | undefined, name: string): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  if (!trimmed) throw new Error(`${name} must be a non-empty string.`);
  return trimmed;
}

function normalizeSpawnInputs(
  optionsOrExtraArgs?: string[] | AgyAcpSpawnOptions,
): { options: AgyAcpSpawnOptions; extraArgs: string[] } {
  if (Array.isArray(optionsOrExtraArgs)) return { options: {}, extraArgs: optionsOrExtraArgs };
  const options = optionsOrExtraArgs ?? {};
  return { options, extraArgs: options.extraArgs ?? [] };
}

function pushFlagPair(args: string[], flag: string, value: string | undefined): void {
  if (value) args.push(flag, value);
}

export function buildAgyAcpSpawnArgs(
  partnerId: string,
  optionsOrExtraArgs?: string[] | AgyAcpSpawnOptions,
): string[] {
  const { options, extraArgs } = normalizeSpawnInputs(optionsOrExtraArgs);
  const useDefaultAgent = options.useDefaultAgent === true || options.sessionMode === 'main-agent';
  const normalizedId = partnerId.trim();
  if (!useDefaultAgent && !normalizedId) {
    throw new Error('partnerId must be a non-empty string for AGY ACP spawn');
  }
  const model = normalizeOptionalSpawnOption(options.model, 'model');
  const geminiDir = normalizeOptionalSpawnOption(options.geminiDir, 'geminiDir');
  const explicitAppDataDir = normalizeOptionalSpawnOption(options.appDataDir, 'appDataDir');
  const effectiveAppDataDir = explicitAppDataDir ?? (geminiDir ? 'antigravity-cli' : undefined);
  validateAgyExtraArgs(extraArgs);
  const args: string[] = ['--settings', ANTI_BILLING_SETTINGS];
  pushFlagPair(args, '--model', model);
  args.push('acp');
  if (options.permissionMode === 'bypass') args.push('--dangerously-skip-permissions');
  args.push('--disable-telemetry');
  pushFlagPair(args, '--gemini-dir', geminiDir);
  pushFlagPair(args, '--app-data-dir', effectiveAppDataDir);
  args.push(...buildAgyAddDirArgs(options.addDirs));
  if (!useDefaultAgent) args.push('--agent', normalizedId);
  args.push(...extraArgs);
  return args;
}

interface PendingRpc {
  resolve: (value: unknown) => void;
  reject: (reason: Error) => void;
}

interface TransportState {
  child: ChildProcessWithoutNullStreams;
  rl: ReadlineInterface;
  pending: Map<number | string, PendingRpc>;
  notificationHandlers: Set<(method: string, params: unknown) => void>;
  serverRequestHandler?: (method: string, params: unknown) => Promise<unknown>;
  nextId: number;
  closed: boolean;
  exited: boolean;
  exitCode?: number | null;
  exitSignal?: NodeJS.Signals | null;
  exitWaiters: Set<() => void>;
  closePromise?: Promise<void>;
  stderrTail: string;
}

function formatChildExitError(state: TransportState, cause?: unknown): Error {
  const code = state.exitCode ?? null;
  const signal = state.exitSignal ?? null;
  const suffix = state.stderrTail ? ` | stderr: ${state.stderrTail.trim()}` : '';
  return Object.assign(
    new Error(`ACP process exited (code=${code}, signal=${signal})${suffix}`, cause !== undefined ? { cause } : undefined),
    { exitCode: code, exitSignal: signal },
  );
}

function isStdinWritePipeError(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  if (typeof code === 'string' && PIPE_ERR_CODES.has(code)) return true;
  const msg = err instanceof Error ? err.message : String(err ?? '');
  return /\bEPIPE\b|stream.*(?:closed|destroyed|ended)/i.test(msg);
}

function waitForChildExitWithinGrace(state: TransportState, graceMs: number): Promise<boolean> {
  if (state.exited) return Promise.resolve(true);
  return new Promise<boolean>((resolve) => {
    const onExit = () => {
      clearTimeout(timer);
      state.exitWaiters.delete(onExit);
      resolve(true);
    };
    const timer = setTimeout(() => {
      state.exitWaiters.delete(onExit);
      resolve(state.exited);
    }, graceMs);
    timer.unref?.();
    state.exitWaiters.add(onExit);
  });
}

async function resolveWriteFailure(state: TransportState, err: unknown): Promise<Error> {
  if (state.exited && !state.closed) return formatChildExitError(state, err);
  if (!state.closed && isStdinWritePipeError(err)) {
    const exited = await waitForChildExitWithinGrace(state, EPIPE_EXIT_GRACE_MS);
    if (exited && !state.closed) return formatChildExitError(state, err);
  }
  return err instanceof Error ? err : new Error(String(err));
}

function rejectAllPending(state: TransportState, reason: Error): void {
  for (const entry of state.pending.values()) entry.reject(reason);
  state.pending.clear();
}

async function writeNdjson(state: TransportState, payload: unknown): Promise<void> {
  if (state.exited && !state.closed) throw formatChildExitError(state);
  if (state.closed) throw new Error('ACP stdio transport is closed');
  if (!state.child.stdin.writable) {
    const exited = await waitForChildExitWithinGrace(state, EPIPE_EXIT_GRACE_MS);
    if (exited && !state.closed) throw formatChildExitError(state);
    throw new Error('ACP stdio transport is closed');
  }
  const line = `${JSON.stringify(payload)}\n`;
  return new Promise<void>((resolve, reject) => {
    state.child.stdin.write(line, 'utf8', (err) => {
      if (!err) { resolve(); return; }
      void resolveWriteFailure(state, err).then(reject);
    });
  });
}

async function handleServerRequest(
  state: TransportState,
  id: number | string,
  method: string,
  params: unknown,
): Promise<void> {
  if (!state.serverRequestHandler) {
    await writeNdjson(state, {
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Method not found: ${method}` },
    }).catch(() => {});
    return;
  }
  try {
    const result = await state.serverRequestHandler(method, params);
    await writeNdjson(state, { jsonrpc: '2.0', id, result: result ?? null }).catch(() => {});
  } catch (err) {
    const code = err instanceof AcpRpcError ? err.code : -32000;
    const message = err instanceof Error ? err.message : String(err);
    await writeNdjson(state, { jsonrpc: '2.0', id, error: { code, message } }).catch(() => {});
  }
}

function resolvePendingResponse(state: TransportState, id: number | string, parsed: Record<string, unknown>): void {
  const pending = state.pending.get(id);
  if (!pending) return;
  state.pending.delete(id);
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
    void handleServerRequest(state, id, method, parsed.params);
    return;
  }
  if (id !== undefined) {
    resolvePendingResponse(state, id, parsed);
    return;
  }
  if (!method) return;
  for (const handler of [...state.notificationHandlers]) {
    try {
      handler(method, parsed.params);
    } catch {
      // Isolate notification subscriber errors from transport loop.
    }
  }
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
      if (!state.exited) state.child.kill('SIGKILL');
    }, CLOSE_GRACE_MS);
    state.child.once('exit', () => {
      clearTimeout(forceTimer);
      resolve();
    });
    state.child.kill('SIGTERM');
  });
  return state.closePromise;
}

function buildTransportHandle(state: TransportState): AcpTransport {
  return {
    ...(typeof state.child.pid === 'number' ? { pid: state.child.pid } : {}),
    async request<T>(method: string, params?: unknown): Promise<T> {
      if (state.exited && !state.closed) throw formatChildExitError(state);
      if (state.closed || state.exited) throw new Error(`Cannot send ACP request "${method}": transport is closed`);
      const id = state.nextId++;
      const req: JsonRpcRequest = { jsonrpc: '2.0', id, method, ...(params !== undefined ? { params } : {}) };
      return new Promise<T>((resolve, reject) => {
        state.pending.set(id, { resolve: (value) => resolve(value as T), reject });
        writeNdjson(state, req).catch((err) => {
          state.pending.delete(id);
          reject(err instanceof Error ? err : new Error(String(err)));
        });
      });
    },
    async notify(method: string, params?: unknown): Promise<void> {
      const note: JsonRpcNotification = { jsonrpc: '2.0', method, ...(params !== undefined ? { params } : {}) };
      await writeNdjson(state, note);
    },
    onNotification(handler: (method: string, params: unknown) => void): () => void {
      state.notificationHandlers.add(handler);
      return () => {
        state.notificationHandlers.delete(handler);
      };
    },
    onServerRequest(handler: (method: string, params: unknown) => Promise<unknown>): void {
      state.serverRequestHandler = handler;
    },
    close(): Promise<void> {
      return closeTransportProcess(state);
    },
  };
}

export const createStdioAcpTransport: AcpTransportFactory = async (
  spawnSpec: AcpSpawnSpec,
): Promise<AcpTransport> => {
  const env = spawnSpec.env ? { ...process.env, ...spawnSpec.env } : process.env;
  const child = spawn(spawnSpec.command, spawnSpec.args, {
    cwd: spawnSpec.cwd,
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
  const state: TransportState = {
    child,
    rl,
    pending: new Map(),
    notificationHandlers: new Set(),
    nextId: 1,
    closed: false,
    exited: false,
    exitWaiters: new Set(),
    stderrTail: '',
  };

  child.stderr.on('data', (chunk: Buffer | string) => {
    const next = state.stderrTail + chunk.toString();
    state.stderrTail = next.length > STDERR_TAIL_LIMIT ? next.slice(-STDERR_TAIL_LIMIT) : next;
  });
  rl.on('line', (line) => handleIncomingLine(state, line));
  rl.on('error', () => { /* Child exit handler rejects pending RPCs. */ });
  child.stdin.on('error', () => { /* Ignore EPIPE if child closes stdin mid-write. */ });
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
    child.once('spawn', () => {
      settled = true;
      resolve();
    });
    child.on('error', (err) => {
      if (!settled) {
        settled = true;
        reject(err);
        return;
      }
      rejectAllPending(state, err);
    });
  });

  return buildTransportHandle(state);
};
