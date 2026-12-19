/**
 * Purpose: Debounce thread settlement and defer checks until recovery and reply persistence finish.
 * Context: A silent turn may never persist a partner message or produce another stream event.
 * Exports/Usage: CallbackSettlement schedules a bounded idle recheck for CallbackService.
 * Prerequisites: Node timers and the shared callback store.
 */
import type { CallbackStore } from './callback-store.ts';

const REPLY_GRACE_MS = 2_000;
type Scope = { conversationId: string; threadId: string | null };
type Check = (conversationId: string, threadId: string | null) => void;

function keyFor(conversationId: string, threadId: string | null): string {
  return JSON.stringify([conversationId, threadId]);
}

export class CallbackSettlement {
  readonly #timers = new Map<string, ReturnType<typeof setTimeout>>();
  readonly #waiting = new Map<string, { trigger: string; until: number }>();
  readonly #deferred = new Map<string, Scope>();
  readonly #check: Check;
  readonly #debounceMs: number;
  #recoveries = 0;
  #recoveryFailed = false;
  #closed = false;

  constructor(debounceMs: number, check: Check) {
    this.#check = check;
    this.#debounceMs = debounceMs;
  }

  async duringRecovery(store: CallbackStore, recover: () => Promise<number>): Promise<number> {
    this.#recoveries += 1;
    this.#waiting.clear();
    try {
      const count = await recover();
      if (!this.#closed) {
        for (const scope of store.listPendingConversationScopes()) {
          this.#deferred.set(keyFor(scope.conversationId, scope.threadId), scope);
        }
      }
      this.#recoveryFailed = false;
      return count;
    } catch (error) {
      // The watchdog will resume deferred checks after a successful reconciliation.
      this.#recoveryFailed = true;
      throw error;
    } finally {
      this.#recoveries -= 1;
      if (!this.#recoveries && !this.#recoveryFailed) {
        for (const scope of this.#deferred.values()) this.schedule(scope.conversationId, scope.threadId);
        this.#deferred.clear();
      }
    }
  }

  schedule(conversationId: string, threadId: string | null, delay = this.#debounceMs): void {
    if (this.#closed) return;
    const key = keyFor(conversationId, threadId);
    clearTimeout(this.#timers.get(key));
    const timer = setTimeout(() => {
      this.#timers.delete(key);
      if (this.#recoveries || this.#recoveryFailed) this.#deferred.set(key, { conversationId, threadId });
      else this.#check(conversationId, threadId);
    }, delay);
    this.#timers.set(key, timer.unref());
  }

  resetWait(conversationId: string, threadId: string | null): void {
    this.#waiting.delete(keyFor(conversationId, threadId));
  }

  waitForReply(conversationId: string, threadId: string | null, trigger?: string): boolean {
    const key = keyFor(conversationId, threadId);
    const prev = this.#waiting.get(key);
    const now = Date.now();
    const until = prev && prev.trigger === trigger ? prev.until : now + REPLY_GRACE_MS;
    if (!trigger || now >= until) {
      this.#waiting.delete(key);
      return false;
    }
    this.#waiting.set(key, { trigger, until });
    this.schedule(conversationId, threadId, until - now);
    return true;
  }

  close(): void {
    this.#closed = true;
    for (const timer of this.#timers.values()) clearTimeout(timer);
    this.#timers.clear();
    this.#waiting.clear();
    this.#deferred.clear();
  }
}
