/**
 * Purpose: Suspend-safe sliced turn-stall watchdog for AGY and Claude Code harness sessions.
 * Context: Prevents false timeouts across macOS lid-close sleep while aborting genuinely wedged turns after prolonged silence.
 * Exports/Usage: Export TurnStallWatchdog, resolveTurnStallMs, createTurnStallTimeoutError, and watchdog timing constants.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly TS), zero external dependencies.
 */

export const DEFAULT_TURN_STALL_MS = 30 * 60_000;
export const TURN_STALL_SLICE_MS = 30_000;
export const TURN_STALL_SUSPEND_GAP_MS = 15_000;
export const TURN_STALL_TIMEOUT_CODE = 'TURN_STALL_TIMEOUT';

export interface WatchdogTimerHandle {
  unref?: () => void;
}

export interface TurnStallClock {
  now: () => number;
  setTimeout: (fn: () => void, delayMs: number) => WatchdogTimerHandle;
  clearTimeout: (handle: WatchdogTimerHandle) => void;
}

export interface TurnStallDiagnostics {
  readonly timeoutMs: number;
  readonly activeSilenceMs: number;
  readonly elapsedSilenceMs: number;
  readonly totalTurnElapsedMs: number;
  readonly suspendAdjustedMs: number;
}

export interface TurnStallWatchdogOptions {
  readonly timeoutMs?: number;
  readonly sliceMs?: number;
  readonly suspendGapMs?: number;
  readonly clock?: TurnStallClock;
  readonly hasPendingPermissions?: () => boolean;
  readonly onStallTimeout: (diagnostics: TurnStallDiagnostics) => void;
}

const DEFAULT_CLOCK: TurnStallClock = {
  now: () => Date.now(),
  setTimeout: (fn, delayMs) => globalThis.setTimeout(fn, delayMs),
  clearTimeout: (handle) => globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>),
};

export function resolveTurnStallMs(overrideMs?: number, env: Record<string, string | undefined> = process.env): number {
  if (overrideMs !== undefined) {
    return Number.isFinite(overrideMs) && overrideMs >= 0 ? Math.floor(overrideMs) : DEFAULT_TURN_STALL_MS;
  }
  const raw = env.MBOT_TURN_STALL_MS?.trim();
  if (!raw) return DEFAULT_TURN_STALL_MS;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? Math.floor(parsed) : DEFAULT_TURN_STALL_MS;
}

export function formatStallDuration(durationMs: number): string {
  const safeMs = Math.max(0, Math.round(durationMs));
  if (safeMs < 1_000) return `${safeMs}ms`;
  const totalSec = Math.round(safeMs / 1_000);
  if (totalSec < 60) return `${totalSec}s`;
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return secs > 0 ? `${mins}m${secs}s` : `${mins}m`;
}

export function createTurnStallTimeoutError(
  diagnostics: TurnStallDiagnostics,
  activePendingLabels: readonly string[] = [],
): Error & { code: string } {
  const uniqueLabels = [...new Set(activePendingLabels.map((s) => s.trim()).filter(Boolean))];
  const pendingText = uniqueLabels.length > 0 ? uniqueLabels.join(', ') : 'none';
  const sleepSuffix = diagnostics.suspendAdjustedMs > 0
    ? ` (active silence: ${formatStallDuration(diagnostics.activeSilenceMs)}, sleep-adjusted: ${formatStallDuration(diagnostics.suspendAdjustedMs)})`
    : '';
  const message =
    `Turn stalled with no provider activity for ${formatStallDuration(diagnostics.elapsedSilenceMs)} ` +
    `(${diagnostics.elapsedSilenceMs}ms)${sleepSuffix}; active pending tools/subagents: ${pendingText}.`;
  return Object.assign(new Error(message), { code: TURN_STALL_TIMEOUT_CODE });
}

function resolvePositiveInt(value: number | undefined, fallback: number, min: number): number {
  return value !== undefined && Number.isFinite(value) && value >= min ? Math.floor(value) : fallback;
}

export class TurnStallWatchdog {
  readonly #timeoutMs: number;
  readonly #sliceMs: number;
  readonly #suspendGapMs: number;
  readonly #clock: TurnStallClock;
  readonly #hasPendingPermissions?: () => boolean;
  readonly #onStallTimeout: (diagnostics: TurnStallDiagnostics) => void;
  #active = false;
  #timer?: WatchdogTimerHandle;
  #turnStartedAtMs = 0;
  #lastActivityAtMs = 0;
  #sliceStartedAtMs = 0;
  #plannedSliceMs = 0;
  #remainingMs = 0;
  #suspendAdjustedMs = 0;

  constructor(options: TurnStallWatchdogOptions) {
    this.#timeoutMs = resolveTurnStallMs(options.timeoutMs);
    this.#sliceMs = resolvePositiveInt(options.sliceMs, TURN_STALL_SLICE_MS, 1);
    this.#suspendGapMs = resolvePositiveInt(options.suspendGapMs, TURN_STALL_SUSPEND_GAP_MS, 0);
    this.#clock = options.clock ?? DEFAULT_CLOCK;
    this.#hasPendingPermissions = options.hasPendingPermissions;
    this.#onStallTimeout = options.onStallTimeout;
  }

  get isEnabled(): boolean { return this.#timeoutMs > 0; }
  get isActive(): boolean { return this.#active; }
  get remainingMs(): number { return this.#remainingMs; }

  start(): void {
    this.#stopTimer();
    if (this.#timeoutMs <= 0) { this.#active = false; this.#remainingMs = 0; return; }
    const now = this.#clock.now();
    this.#active = true;
    this.#turnStartedAtMs = now;
    this.#lastActivityAtMs = now;
    this.#remainingMs = this.#timeoutMs;
    this.#suspendAdjustedMs = 0;
    this.#armSlice();
  }

  recordActivity(): void {
    if (!this.#active || this.#timeoutMs <= 0) return;
    this.#lastActivityAtMs = this.#clock.now();
    this.#remainingMs = this.#timeoutMs;
    this.#stopTimer();
    this.#armSlice();
  }

  stop(): void {
    this.#active = false;
    this.#stopTimer();
  }

  #stopTimer(): void {
    if (!this.#timer) return;
    const timer = this.#timer;
    this.#timer = undefined;
    this.#clock.clearTimeout(timer);
  }

  #armSlice(): void {
    if (!this.#active || this.#timeoutMs <= 0) return;
    const delayMs = Math.max(1, Math.min(this.#sliceMs, this.#remainingMs));
    this.#sliceStartedAtMs = this.#clock.now();
    this.#plannedSliceMs = delayMs;
    const handle = this.#clock.setTimeout(() => this.#onSliceElapsed(handle), delayMs);
    handle.unref?.();
    this.#timer = handle;
  }

  #onSliceElapsed(handle: WatchdogTimerHandle): void {
    if (!this.#active || this.#timer !== handle) return;
    this.#timer = undefined;
    if (this.#hasPendingPermissions?.()) { this.#armSlice(); return; }
    const now = this.#clock.now();
    const actualElapsed = Math.max(0, now - this.#sliceStartedAtMs);
    if (actualElapsed > this.#plannedSliceMs + this.#suspendGapMs) {
      this.#suspendAdjustedMs += actualElapsed;
      this.#armSlice();
      return;
    }
    this.#remainingMs = Math.max(0, this.#remainingMs - actualElapsed);
    if (this.#remainingMs > 0) { this.#armSlice(); return; }
    this.#active = false;
    this.#onStallTimeout({
      timeoutMs: this.#timeoutMs,
      activeSilenceMs: this.#timeoutMs,
      elapsedSilenceMs: Math.max(0, now - this.#lastActivityAtMs),
      totalTurnElapsedMs: Math.max(0, now - this.#turnStartedAtMs),
      suspendAdjustedMs: this.#suspendAdjustedMs,
    });
  }
}
