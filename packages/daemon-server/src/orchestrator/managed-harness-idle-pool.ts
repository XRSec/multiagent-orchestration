/**
 * Purpose: Bounded LRU + TTL warm idle handle pool for completed Broker-managed child harness sessions.
 * Context: Enables instant in-place reuse and hot model/effort switching without respawning child processes.
 * Exports/Usage: Export ManagedHarnessIdlePool, ManagedHarnessProcessIdentity, isSameProcessIdentity, and pool defaults.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly) and @multiagent/agent-bridge/contracts.
 */
import type { HarnessId, HarnessSessionHandle } from '@multiagent/agent-bridge/contracts';

export const DEFAULT_MANAGED_IDLE_TTL_MS = 180_000;
export const DEFAULT_MANAGED_IDLE_MAX_ENTRIES = 4;

export interface ManagedHarnessProcessIdentity {
  readonly harness: HarnessId;
  readonly providerId: string | null;
  readonly agyAccountId: string | null;
  readonly geminiDir: string | null;
  readonly binaryPathOverride: string | null;
}

export interface IdleManagedHarnessEntry {
  readonly runId: string;
  readonly handle: HarnessSessionHandle;
  readonly identity: ManagedHarnessProcessIdentity;
  readonly scoutUnbind?: () => void;
  readonly parkedAt: number;
  readonly timer: ReturnType<typeof setTimeout>;
}

export interface ParkIdleManagedHarnessInput {
  readonly runId: string;
  readonly handle: HarnessSessionHandle;
  readonly identity: ManagedHarnessProcessIdentity;
  readonly scoutUnbind?: () => void;
}

const IDENTITY_FIELDS = ['providerId', 'agyAccountId', 'geminiDir', 'binaryPathOverride'] as const;

export function isSameProcessIdentity(
  a: ManagedHarnessProcessIdentity,
  b: ManagedHarnessProcessIdentity,
): boolean {
  if (a.harness !== b.harness) return false;
  for (const field of IDENTITY_FIELDS) {
    if ((a[field] ?? null) !== (b[field] ?? null)) return false;
  }
  return true;
}

function safeRunUnbind(unbind?: () => void): void {
  if (!unbind) return;
  try {
    unbind();
  } catch {
    // Isolate scoped unbind errors during idle pool eviction.
  }
}

function safeCloseHandle(handle: HarnessSessionHandle): Promise<void> {
  return handle.close().catch(() => undefined);
}

export function discardIdleManagedEntry(entry: IdleManagedHarnessEntry): void {
  safeRunUnbind(entry.scoutUnbind);
  void safeCloseHandle(entry.handle);
}

export async function prepareIdleHandleForHotSwitch(
  entry: IdleManagedHarnessEntry,
  targetModel: string,
  targetEffort: NonNullable<Parameters<HarnessSessionHandle['updateSessionConfig']>[0]['effortLevel']>,
): Promise<boolean> {
  try {
    await entry.handle.updateSessionConfig({ model: targetModel, effortLevel: targetEffort });
    return true;
  } catch {
    return false;
  }
}

export class ManagedHarnessIdlePool {
  readonly #ttlMs: number;
  readonly #maxEntries: number;
  readonly #entries = new Map<string, IdleManagedHarnessEntry>();

  constructor(options?: { readonly ttlMs?: number; readonly maxEntries?: number }) {
    const rawTtl = options?.ttlMs;
    const rawMax = options?.maxEntries;
    this.#ttlMs = rawTtl !== undefined && Number.isFinite(rawTtl) ? rawTtl : DEFAULT_MANAGED_IDLE_TTL_MS;
    this.#maxEntries = rawMax !== undefined && Number.isFinite(rawMax)
      ? Math.floor(rawMax)
      : DEFAULT_MANAGED_IDLE_MAX_ENTRIES;
  }

  get size(): number {
    return this.#entries.size;
  }

  has(runId: string): boolean {
    return this.#entries.has(runId);
  }

  peek(runId: string): IdleManagedHarnessEntry | undefined {
    return this.#entries.get(runId);
  }

  park(input: ParkIdleManagedHarnessInput): boolean {
    if (this.#maxEntries <= 0 || this.#ttlMs <= 0) {
      safeRunUnbind(input.scoutUnbind);
      safeCloseHandle(input.handle);
      return false;
    }
    this.#clearExistingEntry(input.runId, input.handle, input.scoutUnbind);
    const timer = setTimeout(() => {
      this.evict(input.runId, true);
    }, this.#ttlMs);
    timer.unref?.();
    this.#entries.set(input.runId, {
      runId: input.runId,
      handle: input.handle,
      identity: input.identity,
      ...(input.scoutUnbind ? { scoutUnbind: input.scoutUnbind } : {}),
      parkedAt: Date.now(),
      timer,
    });
    this.#evictOverflow();
    return true;
  }

  take(runId: string): IdleManagedHarnessEntry | undefined {
    const entry = this.#entries.get(runId);
    if (!entry) return undefined;
    this.#entries.delete(runId);
    clearTimeout(entry.timer);
    return entry;
  }

  evict(runId: string, closeSession = true): Promise<void> | false {
    const entry = this.#entries.get(runId);
    if (!entry) return false;
    this.#entries.delete(runId);
    clearTimeout(entry.timer);
    safeRunUnbind(entry.scoutUnbind);
    return closeSession ? safeCloseHandle(entry.handle) : Promise.resolve();
  }

  async closeAll(): Promise<void> {
    const closers: Array<Promise<void>> = [];
    for (const runId of [...this.#entries.keys()]) {
      const closed = this.evict(runId, true);
      if (closed) closers.push(closed);
    }
    await Promise.allSettled(closers);
  }

  #clearExistingEntry(
    runId: string,
    nextHandle: HarnessSessionHandle,
    nextUnbind?: () => void,
  ): void {
    const prev = this.#entries.get(runId);
    if (!prev) return;
    this.#entries.delete(runId);
    clearTimeout(prev.timer);
    if (prev.scoutUnbind && prev.scoutUnbind !== nextUnbind) safeRunUnbind(prev.scoutUnbind);
    if (prev.handle !== nextHandle) safeCloseHandle(prev.handle);
  }

  #evictOverflow(): void {
    while (this.#entries.size > this.#maxEntries) {
      const oldestKey = this.#entries.keys().next().value;
      if (oldestKey === undefined) break;
      this.evict(oldestKey, true);
    }
  }
}
