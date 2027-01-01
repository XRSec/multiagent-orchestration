/**
 * Purpose: Serialized backpressure-aware NDJSON write queue, reply-flush barrier, and ACP control-timeout/exit helpers.
 * Context: Prevents interleaved stdin frames, honors Node stream drain, orders prompts after replies, and formats pipe/timeout errors.
 * Exports/Usage: Export AcpWriteQueue, control-timeout resolvers, and child-exit/pipe error helpers for acp-stdio-transport.ts.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly TS).
 */

import type { SessionAgentMode, SessionPermissionMode } from '../contracts.ts';

export const ACP_RPC_TIMEOUT_CODE = 'ACP_RPC_TIMEOUT';
export const DEFAULT_ACP_CONTROL_TIMEOUT_MS = 30_000;
export const DEFAULT_ACP_SESSION_LOAD_TIMEOUT_MS = 30_000;

const EPIPE_EXIT_GRACE_MS = 120;
const PIPE_ERR_CODES = new Set<string>(['EPIPE', 'ERR_STREAM_DESTROYED', 'ERR_STREAM_WRITE_AFTER_END', 'ECONNRESET']);

export interface AcpExitSnapshot {
  readonly closed: boolean;
  readonly exited: boolean;
  readonly exitCode?: number | null;
  readonly exitSignal?: NodeJS.Signals | null;
  readonly stderrTail: string;
  readonly exitWaiters: Set<() => void>;
}

export interface AcpTimeoutConfig {
  readonly controlTimeoutMs?: number;
  readonly sessionLoadTimeoutMs?: number;
  readonly methodTimeoutsMs?: Readonly<Record<string, number>>;
}

export function parsePositiveMs(raw: unknown): number | undefined {
  if (typeof raw === 'number') return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : undefined;
  if (typeof raw !== 'string' || !raw.trim()) return undefined;
  const parsed = Number(raw.trim());
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : undefined;
}

export function resolveControlTimeoutSpec(
  config: AcpTimeoutConfig,
  method: string,
  explicitTimeoutMs?: number,
): { timeoutMs: number; sliding: boolean } | undefined {
  const sliding = method === 'session/load';
  const explicit = parsePositiveMs(explicitTimeoutMs);
  if (explicit !== undefined) return { timeoutMs: explicit, sliding };
  if (method === 'session/prompt') return undefined;
  const perMethod = parsePositiveMs(config.methodTimeoutsMs?.[method]);
  if (perMethod !== undefined) return { timeoutMs: perMethod, sliding };
  if (sliding) {
    const loadMs =
      parsePositiveMs(config.sessionLoadTimeoutMs) ??
      parsePositiveMs(process.env.MBOT_ACP_SESSION_LOAD_TIMEOUT_MS) ??
      parsePositiveMs(config.controlTimeoutMs) ??
      parsePositiveMs(process.env.MBOT_ACP_CONTROL_TIMEOUT_MS) ??
      DEFAULT_ACP_SESSION_LOAD_TIMEOUT_MS;
    return { timeoutMs: loadMs, sliding: true };
  }
  const controlMs =
    parsePositiveMs(config.controlTimeoutMs) ??
    parsePositiveMs(process.env.MBOT_ACP_CONTROL_TIMEOUT_MS) ??
    DEFAULT_ACP_CONTROL_TIMEOUT_MS;
  return { timeoutMs: controlMs, sliding: false };
}

export function createControlTimeoutError(
  method: string,
  timeoutMs: number,
): Error & { code: string; method: string; timeoutMs: number } {
  return Object.assign(new Error(`ACP control RPC "${method}" timed out after ${timeoutMs}ms`), {
    code: ACP_RPC_TIMEOUT_CODE,
    method,
    timeoutMs,
  });
}

export function formatChildExitError(state: AcpExitSnapshot, cause?: unknown): Error {
  const code = state.exitCode ?? null;
  const signal = state.exitSignal ?? null;
  const suffix = state.stderrTail ? ` | stderr: ${state.stderrTail.trim()}` : '';
  return Object.assign(
    new Error(`ACP process exited (code=${code}, signal=${signal})${suffix}`, cause !== undefined ? { cause } : undefined),
    { exitCode: code, exitSignal: signal },
  );
}

export function isStdinWritePipeError(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  if (typeof code === 'string' && PIPE_ERR_CODES.has(code)) return true;
  const msg = err instanceof Error ? err.message : String(err ?? '');
  return /\bEPIPE\b|stream.*(?:closed|destroyed|ended)/i.test(msg);
}

export function waitForChildExitWithinGrace(state: AcpExitSnapshot, graceMs: number): Promise<boolean> {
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

export async function resolveAcpWriteFailure(state: AcpExitSnapshot, err: unknown): Promise<Error> {
  if (state.exited && !state.closed) return formatChildExitError(state, err);
  if (!state.closed && isStdinWritePipeError(err)) {
    const exited = await waitForChildExitWithinGrace(state, EPIPE_EXIT_GRACE_MS);
    if (exited && !state.closed) return formatChildExitError(state, err);
  }
  return err instanceof Error ? err : new Error(String(err));
}

const FORBIDDEN_FLAG_PATTERN =
  /^--(?:gemini-dir|append-system-prompt|system-prompt-append|prompt-append|system-prompt|add-dir|agent|settings|dangerously-skip-permissions)(?:=|$)/i;
const EXTRA_MODEL_FLAG_PATTERN = /^(?:--model|-m)(?:=|$)/i;
const ANTI_BILLING_SETTINGS = '{"useG1Credits":false}';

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
    if (dir.length > 0 && !seen.has(dir)) { seen.add(dir); args.push('--add-dir', dir); }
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

export function buildAgyAcpSpawnArgs(
  partnerId: string,
  optionsOrExtraArgs?: string[] | AgyAcpSpawnOptions,
): string[] {
  const options = Array.isArray(optionsOrExtraArgs) ? {} : (optionsOrExtraArgs ?? {});
  const extraArgs = Array.isArray(optionsOrExtraArgs) ? optionsOrExtraArgs : (options.extraArgs ?? []);
  const useDefaultAgent = options.useDefaultAgent === true || options.sessionMode === 'main-agent';
  const normalizedId = partnerId.trim();
  if (!useDefaultAgent && !normalizedId) throw new Error('partnerId must be a non-empty string for AGY ACP spawn');
  const model = normalizeOptionalSpawnOption(options.model, 'model');
  const geminiDir = normalizeOptionalSpawnOption(options.geminiDir, 'geminiDir');
  const explicitAppDataDir = normalizeOptionalSpawnOption(options.appDataDir, 'appDataDir');
  const effectiveAppDataDir = explicitAppDataDir ?? (geminiDir ? 'antigravity-cli' : undefined);
  validateAgyExtraArgs(extraArgs);
  const args: string[] = ['--settings', ANTI_BILLING_SETTINGS];
  if (model) args.push('--model', model);
  args.push('acp', '--disable-telemetry');
  if (geminiDir) args.push('--gemini-dir', geminiDir);
  if (effectiveAppDataDir) args.push('--app-data-dir', effectiveAppDataDir);
  args.push(...buildAgyAddDirArgs(options.addDirs));
  if (!useDefaultAgent) args.push('--agent', normalizedId);
  args.push(...extraArgs);
  return args;
}

export type AcpWriteKind = 'reply' | 'normal';

export interface AcpEnqueueOptions {
  readonly kind?: AcpWriteKind;
  readonly afterReply?: boolean;
}

export interface AcpWritableTarget {
  readonly writable: boolean;
  readonly writableDestroyed?: boolean;
  readonly writableEnded?: boolean;
  write(chunk: string, encoding: BufferEncoding, cb: (err?: Error | null) => void): boolean;
  once(event: 'drain' | 'close' | 'error', listener: (...args: unknown[]) => void): unknown;
  off?(event: 'drain' | 'close' | 'error', listener: (...args: unknown[]) => void): unknown;
  removeListener?(event: 'drain' | 'close' | 'error', listener: (...args: unknown[]) => void): unknown;
}

export interface AcpWriteQueueOptions {
  readonly getTarget: () => AcpWritableTarget | undefined;
  readonly isClosed: () => boolean;
  readonly mapWriteError: (err: unknown) => Promise<Error>;
  readonly hasExternalPendingReply?: () => boolean;
}

interface QueuedWriteItem {
  readonly line: string;
  readonly kind: AcpWriteKind;
  readonly afterReply: boolean;
  readonly resolve: () => void;
  readonly reject: (err: Error) => void;
}

function detachListener(
  target: AcpWritableTarget,
  event: 'drain' | 'close' | 'error',
  listener: (...args: unknown[]) => void,
): void {
  if (typeof target.off === 'function') {
    target.off(event, listener);
    return;
  }
  target.removeListener?.(event, listener);
}

function writeFrameWithDrain(
  target: AcpWritableTarget,
  line: string,
): Promise<void> {
  if (!target.writable || target.writableDestroyed || target.writableEnded) {
    return Promise.reject(new Error('ACP stdin stream is not writable'));
  }
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    let cbDone = false;
    let needDrain = true;

    const cleanup = () => {
      detachListener(target, 'drain', onDrain);
      detachListener(target, 'close', onClose);
      detachListener(target, 'error', onError);
    };
    const finish = (err?: unknown) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (err !== undefined && err !== null) {
        reject(err instanceof Error ? err : new Error(String(err)));
        return;
      }
      resolve();
    };
    const onDrain = () => {
      needDrain = false;
      if (cbDone) finish();
    };
    const onClose = () => finish(new Error('ACP stdin stream closed before drain'));
    const onError = (err: unknown) => finish(err);

    target.once('drain', onDrain);
    target.once('close', onClose);
    target.once('error', onError);

    try {
      const ok = target.write(line, 'utf8', (err) => {
        cbDone = true;
        if (err) {
          finish(err);
          return;
        }
        if (!needDrain) finish();
      });
      if (ok) {
        needDrain = false;
        if (cbDone) finish();
      }
    } catch (err) {
      finish(err);
    }
  });
}

export class AcpWriteQueue {
  readonly #options: AcpWriteQueueOptions;
  readonly #replyQueue: QueuedWriteItem[] = [];
  readonly #normalQueue: QueuedWriteItem[] = [];
  readonly #replyIdleWaiters = new Set<() => void>();
  #inFlightReplyCount = 0;
  #pumping = false;
  #pumpScheduled = false;

  constructor(options: AcpWriteQueueOptions) {
    this.#options = options;
  }

  hasPendingReplies(): boolean {
    return (
      this.#replyQueue.length > 0 ||
      this.#inFlightReplyCount > 0 ||
      Boolean(this.#options.hasExternalPendingReply?.())
    );
  }

  waitForReplyFlush(): Promise<void> {
    if (!this.hasPendingReplies()) return Promise.resolve();
    return new Promise<void>((resolve) => {
      this.#replyIdleWaiters.add(resolve);
    });
  }

  notifyReplyBarrierChanged(): void {
    this.#wakeReplyWaitersIfIdle();
    this.#schedulePump();
  }

  enqueue(line: string, options?: AcpEnqueueOptions): Promise<void> {
    if (this.#options.isClosed()) {
      return Promise.reject(new Error('ACP stdio transport is closed'));
    }
    const kind: AcpWriteKind = options?.kind ?? 'normal';
    const afterReply = kind === 'normal' && options?.afterReply === true;
    return new Promise<void>((resolve, reject) => {
      const item: QueuedWriteItem = { line, kind, afterReply, resolve, reject };
      if (kind === 'reply') {
        this.#replyQueue.push(item);
      } else {
        this.#normalQueue.push(item);
      }
      this.#schedulePump();
    });
  }

  rejectAll(reason: Error): void {
    while (this.#replyQueue.length > 0) this.#replyQueue.shift()!.reject(reason);
    while (this.#normalQueue.length > 0) this.#normalQueue.shift()!.reject(reason);
    this.#wakeReplyWaiters();
  }

  #wakeReplyWaiters(): void {
    for (const wake of [...this.#replyIdleWaiters]) wake();
    this.#replyIdleWaiters.clear();
  }

  #wakeReplyWaitersIfIdle(): void {
    if (!this.hasPendingReplies()) this.#wakeReplyWaiters();
  }

  #nextEligibleItem(): QueuedWriteItem | undefined {
    if (this.#replyQueue.length > 0) return this.#replyQueue.shift();
    const replyBusy = this.hasPendingReplies();
    const idx = replyBusy ? this.#normalQueue.findIndex((item) => !item.afterReply) : 0;
    if (idx < 0 || idx >= this.#normalQueue.length) return undefined;
    return this.#normalQueue.splice(idx, 1)[0];
  }

  #schedulePump(): void {
    if (this.#pumping || this.#pumpScheduled) return;
    this.#pumpScheduled = true;
    queueMicrotask(() => {
      this.#pumpScheduled = false;
      void this.#pump();
    });
  }

  async #pump(): Promise<void> {
    if (this.#pumping) return;
    this.#pumping = true;
    try {
      while (true) {
        const item = this.#nextEligibleItem();
        if (!item) break;
        await this.#dispatchItem(item);
      }
    } finally {
      this.#pumping = false;
      this.#wakeReplyWaitersIfIdle();
      if (this.#nextEligibleItem() !== undefined) this.#schedulePump();
    }
  }

  async #dispatchItem(item: QueuedWriteItem): Promise<void> {
    if (item.kind === 'reply') this.#inFlightReplyCount += 1;
    try {
      if (this.#options.isClosed()) {
        throw await this.#options.mapWriteError(new Error('ACP stdio transport is closed'));
      }
      const target = this.#options.getTarget();
      if (!target) {
        throw await this.#options.mapWriteError(new Error('ACP stdin stream is unavailable'));
      }
      await writeFrameWithDrain(target, item.line);
      item.resolve();
    } catch (err) {
      const mapped = await this.#options.mapWriteError(err);
      item.reject(mapped);
    } finally {
      if (item.kind === 'reply') {
        this.#inFlightReplyCount = Math.max(0, this.#inFlightReplyCount - 1);
      }
      this.#wakeReplyWaitersIfIdle();
    }
  }
}
