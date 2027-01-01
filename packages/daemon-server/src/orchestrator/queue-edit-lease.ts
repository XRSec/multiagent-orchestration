/**
 * Purpose: Per-scope bounded TTL edit lease registry that pauses FIFO queue draining while a user edits a queued message.
 * Context: Prevents queued head items from being auto-dispatched with stale text mid-edit and guarantees auto-resume on save, cancel, or TTL expiry.
 * Exports/Usage: Export QueueEditLeaseRegistry, QueueEditLeaseAcquireResult, and TTL constants from './queue-edit-lease.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true).
 */

export const DEFAULT_QUEUE_EDIT_LEASE_TTL_MS = 60_000;
export const MIN_QUEUE_EDIT_LEASE_TTL_MS = 1_000;
export const MAX_QUEUE_EDIT_LEASE_TTL_MS = 120_000;

export interface QueueEditLeaseAcquireResult {
  readonly acquired: boolean;
  readonly messageId: string;
  readonly expiresAt?: string;
  readonly ttlMs?: number;
}

export interface QueueEditLeaseReleaseResult {
  readonly released: boolean;
  readonly messageId: string;
}

interface ActiveQueueEditLease {
  readonly messageId: string;
  readonly expiresAtMs: number;
  readonly token: symbol;
  readonly timer: ReturnType<typeof setTimeout>;
}

export interface QueueEditLeaseRegistryOptions {
  readonly onReleased?: (scopeKey: string) => void;
  readonly now?: () => number;
}

function clampLeaseTtlMs(raw?: number): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return DEFAULT_QUEUE_EDIT_LEASE_TTL_MS;
  return Math.min(MAX_QUEUE_EDIT_LEASE_TTL_MS, Math.max(MIN_QUEUE_EDIT_LEASE_TTL_MS, Math.floor(raw)));
}

export class QueueEditLeaseRegistry {
  readonly #leases = new Map<string, ActiveQueueEditLease>();
  readonly #onReleased?: (scopeKey: string) => void;
  readonly #now: () => number;

  constructor(options: QueueEditLeaseRegistryOptions = {}) {
    this.#onReleased = options.onReleased;
    this.#now = options.now ?? (() => Date.now());
  }

  acquire(scopeKey: string, messageId: string, rawTtlMs?: number): QueueEditLeaseAcquireResult {
    const existing = this.#leases.get(scopeKey);
    if (existing) clearTimeout(existing.timer);
    const ttlMs = clampLeaseTtlMs(rawTtlMs);
    const expiresAtMs = this.#now() + ttlMs;
    const token = Symbol('queue-edit-lease');
    const timer = setTimeout(() => {
      const current = this.#leases.get(scopeKey);
      if (!current || current.token !== token) return;
      this.#leases.delete(scopeKey);
      this.#onReleased?.(scopeKey);
    }, ttlMs);
    timer.unref?.();
    this.#leases.set(scopeKey, { messageId, expiresAtMs, token, timer });
    return {
      acquired: true,
      messageId,
      expiresAt: new Date(expiresAtMs).toISOString(),
      ttlMs,
    };
  }

  release(scopeKey: string, messageId?: string, options?: { readonly resumeDrain?: boolean }): boolean {
    const existing = this.#leases.get(scopeKey);
    if (!existing) return false;
    if (messageId !== undefined && existing.messageId !== messageId) return false;
    clearTimeout(existing.timer);
    this.#leases.delete(scopeKey);
    if (options?.resumeDrain !== false) this.#onReleased?.(scopeKey);
    return true;
  }

  isDrainPaused(scopeKey: string, items: readonly { readonly messageId: string }[]): boolean {
    const existing = this.#leases.get(scopeKey);
    if (!existing) return false;
    const stillPresent = items.some((item) => item.messageId === existing.messageId);
    if (!stillPresent || this.#now() >= existing.expiresAtMs) {
      clearTimeout(existing.timer);
      this.#leases.delete(scopeKey);
      return false;
    }
    return true;
  }

  clearConversation(conversationId: string): void {
    const prefix = `${conversationId}::`;
    for (const [scopeKey, entry] of [...this.#leases.entries()]) {
      if (!scopeKey.startsWith(prefix)) continue;
      clearTimeout(entry.timer);
      this.#leases.delete(scopeKey);
    }
  }

  dispose(): void {
    for (const entry of this.#leases.values()) clearTimeout(entry.timer);
    this.#leases.clear();
  }
}
