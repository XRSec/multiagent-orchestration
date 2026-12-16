/**
 * Purpose: Persistent per-account Antigravity usage probe throttling and exponential failure backoff.
 * Context: Gates probeAgyUsage calls per account directory using active/idle TTLs, reset boundaries, and backoff state.
 * Exports/Usage: Export AgyUsageThrottleState, shouldRefreshAgyUsage, computeAgyUsageFailureBackoffMs, and JSON state helpers.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly) and ../contracts.ts.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { QuotaGroupStatus } from '../contracts.ts';

export const ACTIVE_USAGE_TTL_MS = 60 * 60_000;
export const IDLE_USAGE_TTL_MS = 12 * 60 * 60_000;
export const RESET_BOUNDARY_MIN_INTERVAL_MS = 5 * 60_000;
export const FAILURE_BACKOFF_INITIAL_MS = 5 * 60_000;
export const FAILURE_BACKOFF_MAX_MS = 60 * 60_000;
export const ACCESS_DENIED_COOLDOWN_MS = 30 * 60_000;
export const AGY_USAGE_THROTTLE_FILENAME = 'usage-throttle.json';

const MAX_RESET_TIMESTAMPS = 16;
const ACCESS_DENIED_ERR_RE =
  /\b(?:http\s*)?403\b|access[_\s-]*denied|permission[_\s-]*denied|user_model_access_denied/i;

export function isAgyAccessDeniedError(error: unknown): boolean {
  const text = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  return text.length > 0 && ACCESS_DENIED_ERR_RE.test(text);
}

const EMPTY_THROTTLE_STATE: AgyUsageThrottleState = {
  checkedAtMs: 0,
  lastActivityAtMs: 0,
  ok: true,
  consecutiveFailures: 0,
  resetTimesMs: [],
};

export interface AgyUsageThrottleState {
  readonly checkedAtMs: number;
  readonly lastActivityAtMs: number;
  readonly ok: boolean;
  readonly consecutiveFailures: number;
  readonly resetTimesMs: readonly number[];
  readonly deniedUntilMs?: number;
  readonly denyReason?: string;
}

export interface AgyUsageRefreshDecision {
  readonly shouldRefresh: boolean;
  readonly reason: string;
  readonly retryAfterMs?: number;
  readonly circuitBreaker?: 'access_denied';
}

export function computeAgyUsageFailureBackoffMs(consecutiveFailures: number): number {
  const exponent = Math.max(0, Math.floor(consecutiveFailures) - 1);
  return Math.min(FAILURE_BACKOFF_MAX_MS, FAILURE_BACKOFF_INITIAL_MS * (2 ** exponent));
}

function hasCrossedResetBoundary(state: AgyUsageThrottleState, nowMs: number, age: number): boolean {
  if (age < RESET_BOUNDARY_MIN_INTERVAL_MS) return false;
  return state.resetTimesMs.some((resetMs) => resetMs > state.checkedAtMs && resetMs <= nowMs);
}

function evaluateFailureBackoff(state: AgyUsageThrottleState, age: number): AgyUsageRefreshDecision {
  const backoffMs = computeAgyUsageFailureBackoffMs(state.consecutiveFailures);
  return age < backoffMs
    ? { shouldRefresh: false, reason: 'failure-backoff', retryAfterMs: backoffMs - age }
    : { shouldRefresh: true, reason: 'backoff-elapsed' };
}

function evaluateSuccessRefreshWindow(state: AgyUsageThrottleState, nowMs: number, age: number): AgyUsageRefreshDecision {
  if (hasCrossedResetBoundary(state, nowMs, age)) {
    return { shouldRefresh: true, reason: 'reset-boundary' };
  }
  const active = state.lastActivityAtMs > state.checkedAtMs;
  const ttl = active ? ACTIVE_USAGE_TTL_MS : IDLE_USAGE_TTL_MS;
  const mode = active ? 'active-ttl' : 'idle-ttl';
  return age >= ttl
    ? { shouldRefresh: true, reason: `${mode}-elapsed` }
    : { shouldRefresh: false, reason: mode, retryAfterMs: ttl - age };
}

export function shouldRefreshAgyUsage(input: {
  readonly state: AgyUsageThrottleState | null;
  readonly nowMs?: number;
  readonly force?: boolean;
}): AgyUsageRefreshDecision {
  if (input.force === true) return { shouldRefresh: true, reason: 'forced' };
  const nowMs = input.nowMs ?? Date.now();
  const state = input.state;
  if (!state || state.checkedAtMs <= 0) return { shouldRefresh: true, reason: 'no-state' };
  if (typeof state.deniedUntilMs === 'number' && state.deniedUntilMs > nowMs && state.checkedAtMs <= nowMs) {
    return {
      shouldRefresh: false,
      reason: 'failure-backoff',
      retryAfterMs: state.deniedUntilMs - nowMs,
      circuitBreaker: 'access_denied',
    };
  }
  if (state.checkedAtMs > nowMs) return { shouldRefresh: true, reason: 'clock-skew' };
  const age = nowMs - state.checkedAtMs;
  if (!state.ok) return evaluateFailureBackoff(state, age);
  return evaluateSuccessRefreshWindow(state, nowMs, age);
}

function resolveThrottleFilePath(accountDir: string): string {
  return path.join(path.resolve(accountDir), AGY_USAGE_THROTTLE_FILENAME);
}

function normalizeResetTimesMs(values: readonly unknown[]): number[] {
  const unique = new Set<number>();
  for (const val of values) {
    if (typeof val === 'number' && Number.isFinite(val) && val > 0) {
      unique.add(val);
    }
  }
  return Array.from(unique).sort((a, b) => a - b).slice(0, MAX_RESET_TIMESTAMPS);
}

function parseResetTimeMs(raw: unknown): number | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || /^[+-]?\d+(?:\.\d+)?$/.test(trimmed)) return null;
  const ms = Date.parse(trimmed);
  return Number.isFinite(ms) && ms > 0 && new Date(ms).getUTCFullYear() > 1970 ? ms : null;
}

function extractResetTimesMs(quotaGroups?: readonly QuotaGroupStatus[]): number[] {
  if (!quotaGroups) return [];
  const parsed: number[] = [];
  for (const group of quotaGroups) {
    for (const bucket of group.buckets) {
      const ms = parseResetTimeMs(bucket.resetTime);
      if (ms !== null) parsed.push(ms);
    }
  }
  return normalizeResetTimesMs(parsed);
}

function parseNonNegativeMs(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0;
}

function writeThrottleStateAtomic(accountDir: string, state: AgyUsageThrottleState): void {
  const targetPath = resolveThrottleFilePath(accountDir);
  fs.mkdirSync(path.dirname(targetPath), { recursive: true, mode: 0o700 });
  const tmpPath = `${targetPath}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(tmpPath, `${JSON.stringify(state, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    fs.chmodSync(tmpPath, 0o600);
    fs.renameSync(tmpPath, targetPath);
    fs.chmodSync(targetPath, 0o600);
  } catch (err) {
    fs.rmSync(tmpPath, { force: true });
    throw err;
  }
}

export function readAgyUsageThrottleState(accountDir: string): AgyUsageThrottleState | null {
  try {
    const filePath = resolveThrottleFilePath(accountDir);
    if (!fs.existsSync(filePath)) return null;
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf8')) as unknown;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const rec = raw as Record<string, unknown>;
    const deniedUntilMs = parseNonNegativeMs(rec.deniedUntilMs);
    const denyReason = typeof rec.denyReason === 'string' && rec.denyReason.trim() ? rec.denyReason.trim() : undefined;
    return {
      checkedAtMs: parseNonNegativeMs(rec.checkedAtMs),
      lastActivityAtMs: parseNonNegativeMs(rec.lastActivityAtMs),
      ok: typeof rec.ok === 'boolean' ? rec.ok : true,
      consecutiveFailures: Math.floor(parseNonNegativeMs(rec.consecutiveFailures)),
      resetTimesMs: Array.isArray(rec.resetTimesMs) ? normalizeResetTimesMs(rec.resetTimesMs) : [],
      ...(deniedUntilMs > 0 ? { deniedUntilMs } : {}),
      ...(denyReason ? { denyReason } : {}),
    };
  } catch {
    return null;
  }
}

export function recordAgyUsageActivity(accountDir: string, nowMs = Date.now()): void {
  const prev = readAgyUsageThrottleState(accountDir) ?? EMPTY_THROTTLE_STATE;
  writeThrottleStateAtomic(accountDir, {
    ...prev,
    lastActivityAtMs: Math.max(prev.lastActivityAtMs, nowMs),
  });
}

export function recordAgyUsageProbeResult(
  accountDir: string,
  input: {
    readonly ok: boolean;
    readonly quotaGroups?: readonly QuotaGroupStatus[];
    readonly nowMs?: number;
    readonly error?: string;
    readonly accessDenied?: boolean;
    readonly cooldownMs?: number;
  },
): AgyUsageThrottleState {
  const nowMs = input.nowMs ?? Date.now();
  const prev = readAgyUsageThrottleState(accountDir) ?? EMPTY_THROTTLE_STATE;
  const isAccessDenied = !input.ok && (input.accessDenied === true || isAgyAccessDeniedError(input.error));
  const deniedCooldownMs = Math.max(60_000, input.cooldownMs ?? ACCESS_DENIED_COOLDOWN_MS);
  const next: AgyUsageThrottleState = input.ok
    ? {
        checkedAtMs: nowMs,
        lastActivityAtMs: prev.lastActivityAtMs,
        ok: true,
        consecutiveFailures: 0,
        resetTimesMs: extractResetTimesMs(input.quotaGroups),
      }
    : {
        checkedAtMs: nowMs,
        lastActivityAtMs: prev.lastActivityAtMs,
        ok: false,
        consecutiveFailures: prev.consecutiveFailures + 1,
        resetTimesMs: prev.resetTimesMs,
        ...(isAccessDenied ? { deniedUntilMs: nowMs + deniedCooldownMs, denyReason: 'access_denied' } : {}),
      };
  writeThrottleStateAtomic(accountDir, next);
  return next;
}

export function recordAgyUsageAccessDenied(
  accountDir: string,
  error = 'HTTP 403 Access Denied',
  nowMs = Date.now(),
  cooldownMs = ACCESS_DENIED_COOLDOWN_MS,
): AgyUsageThrottleState {
  return recordAgyUsageProbeResult(accountDir, { ok: false, error, accessDenied: true, nowMs, cooldownMs });
}

export function recordAgyUsageFailure(accountDir: string, nowMs = Date.now(), error?: string): AgyUsageThrottleState {
  return recordAgyUsageProbeResult(accountDir, { ok: false, nowMs, ...(error !== undefined ? { error } : {}) });
}

export function clearAgyUsageFailureBackoff(accountDir: string): void {
  const prev = readAgyUsageThrottleState(accountDir);
  if (!prev || (prev.ok && prev.consecutiveFailures <= 0 && !prev.deniedUntilMs)) return;
  writeThrottleStateAtomic(accountDir, {
    checkedAtMs: 0,
    lastActivityAtMs: prev.lastActivityAtMs,
    ok: true,
    consecutiveFailures: 0,
    resetTimesMs: prev.resetTimesMs,
  });
}
