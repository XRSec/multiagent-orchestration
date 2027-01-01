/**
 * Purpose: Independent per-account Antigravity quota background refresh scheduler with strict serial execution.
 * Context: Staggers background usage probes uniformly across 15-50m per account (including paused accounts) while skipping logged-out/verification-required accounts and honoring denied cooldowns.
 * Exports/Usage: Export AGY_BG_REFRESH_MIN_MS, AGY_BG_REFRESH_MAX_MS, computeRandomAgyRefreshIntervalMs, AgyUsageRefresher.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), ./agy-isolated-auth.ts, and ./agy-usage-throttle.ts.
 */
import { resolveAccountAgyAuthPaths } from './agy-isolated-auth.ts';
import { computeAgyUsageFailureBackoffMs, readAgyUsageThrottleState } from './agy-usage-throttle.ts';
import type { EngineService } from './engine-service.ts';

export const AGY_BG_REFRESH_MIN_MS = 15 * 60_000;
export const AGY_BG_REFRESH_MAX_MS = 50 * 60_000;
export const DEFAULT_AGY_REFRESHER_WAKE_MS = 60_000;

export function computeRandomAgyRefreshIntervalMs(rng: () => number = Math.random): number {
  const raw = rng();
  const unit = Number.isFinite(raw) ? Math.min(1 - Number.EPSILON, Math.max(0, raw)) : 0;
  const span = AGY_BG_REFRESH_MAX_MS - AGY_BG_REFRESH_MIN_MS + 1;
  return AGY_BG_REFRESH_MIN_MS + Math.floor(unit * span);
}

export interface AgyUsageRefresherAccount {
  readonly id: string;
  readonly loggedOut?: boolean;
  readonly paused?: boolean;
  readonly verificationRequired?: boolean;
}

export interface AgyUsageRefresherDeps {
  readonly listAccounts: () => readonly AgyUsageRefresherAccount[];
  readonly getAccountDir: (accountId: string) => string;
  readonly refreshAccount: (accountId: string) => Promise<unknown>;
  readonly disabled?: boolean;
  readonly now?: () => number;
  readonly rng?: () => number;
  readonly maxWakeIntervalMs?: number;
}

export interface AgyRefreshScheduleEntry {
  readonly accountId: string;
  readonly nextRefreshAtMs: number;
}

export interface AgyUsageRefresherSnapshot {
  readonly running: boolean;
  readonly inFlightAccountId: string | null;
  readonly nextRefreshAtByAccountId: Readonly<Record<string, number>>;
  readonly entries: readonly AgyRefreshScheduleEntry[];
}

function isAccountEligible(account: AgyUsageRefresherAccount): boolean {
  return account.loggedOut !== true && account.verificationRequired !== true;
}

function isRefreshOutcomeOk(result: unknown): boolean {
  if (!result || typeof result !== 'object') return true;
  const rec = result as { ok?: unknown; account?: { lastError?: unknown } };
  if (rec.ok === false) return false;
  if (rec.account && typeof rec.account.lastError === 'string' && rec.account.lastError.length > 0) return false;
  return true;
}

function readDeniedUntilMs(accountDir: string, nowMs: number): number | null {
  const throttle = readAgyUsageThrottleState(accountDir);
  if (typeof throttle?.deniedUntilMs === 'number' && throttle.deniedUntilMs > nowMs) {
    return throttle.deniedUntilMs;
  }
  return null;
}

export class AgyUsageRefresher {
  readonly #deps: AgyUsageRefresherDeps;
  readonly #now: () => number;
  readonly #rng: () => number;
  readonly #maxWakeIntervalMs: number;
  readonly #nextRefreshAtByAccountId = new Map<string, number>();
  readonly #consecutiveFailures = new Map<string, number>();
  #started = false;
  #generation = 0;
  #timer: ReturnType<typeof setTimeout> | null = null;
  #inFlight: Promise<void> | null = null;
  #inFlightAccountId: string | null = null;
  #rerunRequested = false;

  constructor(deps: AgyUsageRefresherDeps) {
    this.#deps = deps;
    this.#now = deps.now ?? Date.now;
    this.#rng = deps.rng ?? Math.random;
    this.#maxWakeIntervalMs = Math.max(10, Math.min(DEFAULT_AGY_REFRESHER_WAKE_MS, deps.maxWakeIntervalMs ?? DEFAULT_AGY_REFRESHER_WAKE_MS));
  }

  start(): void {
    if (this.#deps.disabled || this.#started) return;
    this.#started = true;
    this.#syncSchedule(this.#now());
    this.#armTimer();
  }

  stop(): void {
    this.#started = false;
    this.#rerunRequested = false;
    this.#generation += 1;
    if (this.#timer !== null) {
      clearTimeout(this.#timer);
      this.#timer = null;
    }
  }

  tickNow(): Promise<void> {
    if (this.#deps.disabled) return Promise.resolve();
    if (this.#inFlight) {
      this.#rerunRequested = true;
      return this.#inFlight;
    }
    const gen = this.#generation;
    const run = this.#drainDueLoop(gen).finally(() => {
      if (this.#inFlight === run) this.#inFlight = null;
      if (this.#started && this.#generation === gen) this.#armTimer();
    });
    this.#inFlight = run;
    return run;
  }

  getScheduleSnapshot(): AgyUsageRefresherSnapshot {
    const record: Record<string, number> = {};
    const entries: AgyRefreshScheduleEntry[] = [];
    for (const [accountId, nextRefreshAtMs] of this.#nextRefreshAtByAccountId.entries()) {
      record[accountId] = nextRefreshAtMs;
      entries.push({ accountId, nextRefreshAtMs });
    }
    entries.sort((a, b) => a.nextRefreshAtMs - b.nextRefreshAtMs);
    return { running: this.#started, inFlightAccountId: this.#inFlightAccountId, nextRefreshAtByAccountId: record, entries };
  }

  #syncSchedule(nowMs: number): void {
    const eligibleIds = new Set<string>();
    for (const account of this.#deps.listAccounts()) {
      if (!isAccountEligible(account)) continue;
      eligibleIds.add(account.id);
      const currentNext = this.#nextRefreshAtByAccountId.get(account.id);
      const deniedUntil = readDeniedUntilMs(this.#deps.getAccountDir(account.id), nowMs);
      if (deniedUntil !== null) {
        if (currentNext === undefined || currentNext < deniedUntil) {
          this.#nextRefreshAtByAccountId.set(account.id, deniedUntil + computeRandomAgyRefreshIntervalMs(this.#rng));
        }
      } else if (currentNext === undefined) {
        this.#nextRefreshAtByAccountId.set(account.id, nowMs + computeRandomAgyRefreshIntervalMs(this.#rng));
      }
    }
    for (const id of [...this.#nextRefreshAtByAccountId.keys()]) {
      if (!eligibleIds.has(id)) {
        this.#nextRefreshAtByAccountId.delete(id);
        this.#consecutiveFailures.delete(id);
      }
    }
  }

  #pickNextDueAccount(nowMs: number): string | null {
    let bestId: string | null = null;
    let bestAt = Infinity;
    for (const [id, nextAt] of this.#nextRefreshAtByAccountId.entries()) {
      if (nextAt <= nowMs && nextAt < bestAt) {
        bestAt = nextAt;
        bestId = id;
      }
    }
    return bestId;
  }

  #recordCompletedSchedule(accountId: string, ok: boolean, doneAtMs: number): void {
    if (!this.#nextRefreshAtByAccountId.has(accountId)) return;
    const randMs = computeRandomAgyRefreshIntervalMs(this.#rng);
    let delayMs = randMs;
    if (ok) {
      this.#consecutiveFailures.delete(accountId);
    } else {
      const throttle = readAgyUsageThrottleState(this.#deps.getAccountDir(accountId));
      const prevFails = this.#consecutiveFailures.get(accountId) ?? 0;
      const fails = throttle && !throttle.ok && throttle.consecutiveFailures > 0 ? throttle.consecutiveFailures : prevFails + 1;
      this.#consecutiveFailures.set(accountId, fails);
      delayMs = Math.max(randMs, computeAgyUsageFailureBackoffMs(fails));
    }
    const deniedUntil = readDeniedUntilMs(this.#deps.getAccountDir(accountId), doneAtMs);
    const nextAt = deniedUntil !== null ? deniedUntil + randMs : doneAtMs + delayMs;
    this.#nextRefreshAtByAccountId.set(accountId, nextAt);
  }

  async #runSingleAccount(accountId: string): Promise<boolean> {
    this.#inFlightAccountId = accountId;
    try {
      return isRefreshOutcomeOk(await this.#deps.refreshAccount(accountId));
    } catch {
      return false;
    } finally {
      this.#inFlightAccountId = null;
    }
  }

  async #drainDueLoop(gen: number): Promise<void> {
    do {
      this.#rerunRequested = false;
      while (this.#generation === gen) {
        const nowMs = this.#now();
        this.#syncSchedule(nowMs);
        const dueId = this.#pickNextDueAccount(nowMs);
        if (!dueId) break;
        const ok = await this.#runSingleAccount(dueId);
        if (this.#generation !== gen) break;
        const doneAtMs = this.#now();
        this.#syncSchedule(doneAtMs);
        this.#recordCompletedSchedule(dueId, ok, doneAtMs);
      }
    } while (this.#started && this.#rerunRequested && this.#generation === gen);
  }

  #armTimer(): void {
    if (this.#timer !== null) {
      clearTimeout(this.#timer);
      this.#timer = null;
    }
    if (!this.#started || this.#deps.disabled) return;
    const nowMs = this.#now();
    let minNextMs = Infinity;
    for (const nextAt of this.#nextRefreshAtByAccountId.values()) {
      if (nextAt < minNextMs) minNextMs = nextAt;
    }
    const delayUntilDue = Number.isFinite(minNextMs) ? Math.max(0, minNextMs - nowMs) : this.#maxWakeIntervalMs;
    const delayMs = Math.min(this.#maxWakeIntervalMs, delayUntilDue);
    this.#timer = setTimeout(() => {
      this.#timer = null;
      if (this.#started) void this.tickNow();
    }, delayMs);
    this.#timer.unref?.();
  }
}

export function createAgyUsageRefresherForEngine(
  engineService: EngineService,
  options?: { readonly disabled?: boolean; readonly now?: () => number; readonly rng?: () => number; readonly maxWakeIntervalMs?: number },
): AgyUsageRefresher {
  return new AgyUsageRefresher({
    disabled: options?.disabled,
    listAccounts: () => engineService.agyAccountPool.listAccounts(),
    getAccountDir: (accountId) => resolveAccountAgyAuthPaths(engineService.agyAccountPool.stateDir, accountId).accountDir,
    refreshAccount: (accountId) => engineService.refreshAgyAccountUsage(accountId, { force: true, skipTierProbeIfKnown: true }),
    now: options?.now,
    rng: options?.rng,
    maxWakeIntervalMs: options?.maxWakeIntervalMs,
  });
}
