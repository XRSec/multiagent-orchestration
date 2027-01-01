/**
 * Purpose: Single-repo verification mutex manager preventing concurrent build/test/lint races across workers.
 * Context: Scoped by normalized workspace cwd with token-based release and automatic TTL expiration.
 * Exports/Usage: Export VerifyLockManager and VerifyLockManagerOptions from './verify-lock.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), @multiagent/agent-bridge, ../contracts-dispatch.ts.
 */
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import type { ReleaseVerifyLockResult, VerifyLockResult } from '@multiagent/agent-bridge';
import type { VerifyLockSnapshot } from '../contracts-dispatch.ts';

const DEFAULT_VERIFY_LOCK_TTL_MS = 15 * 60_000;

export interface VerifyLockManagerOptions {
  readonly now?: () => number;
  readonly defaultTtlMs?: number;
}

interface InternalVerifyLock {
  readonly token: string;
  readonly partnerId: string;
  readonly conversationId?: string;
  readonly label: string;
  readonly acquiredAt: string;
  readonly expiresAt: string;
  readonly expiresAtMs: number;
}

export class VerifyLockManager {
  readonly #locks = new Map<string, InternalVerifyLock>();
  readonly #now: () => number;
  readonly #defaultTtlMs: number;

  constructor(options?: VerifyLockManagerOptions) {
    this.#now = options?.now ?? (() => Date.now());
    this.#defaultTtlMs = options?.defaultTtlMs && options.defaultTtlMs > 0
      ? Math.floor(options.defaultTtlMs)
      : DEFAULT_VERIFY_LOCK_TTL_MS;
  }

  acquire(
    cwd: string,
    input: { readonly partnerId: string; readonly conversationId?: string; readonly label?: string; readonly ttlMs?: number },
  ): VerifyLockResult {
    const resolvedCwd = path.resolve(cwd);
    const existing = this.#pruneIfExpired(resolvedCwd);
    if (existing) {
      return {
        acquired: false,
        holder: {
          partnerId: existing.partnerId,
          label: existing.label,
          acquiredAt: existing.acquiredAt,
        },
      };
    }

    const nowMs = this.#now();
    const ttlMs = input.ttlMs && input.ttlMs > 0 ? Math.floor(input.ttlMs) : this.#defaultTtlMs;
    const expiresAtMs = nowMs + ttlMs;
    const token = randomUUID();
    const entry: InternalVerifyLock = {
      token,
      partnerId: input.partnerId,
      ...(input.conversationId ? { conversationId: input.conversationId } : {}),
      label: input.label?.trim() || 'verify',
      acquiredAt: new Date(nowMs).toISOString(),
      expiresAt: new Date(expiresAtMs).toISOString(),
      expiresAtMs,
    };
    this.#locks.set(resolvedCwd, entry);
    return {
      acquired: true,
      token,
      holder: {
        partnerId: entry.partnerId,
        label: entry.label,
        acquiredAt: entry.acquiredAt,
      },
    };
  }

  release(cwd: string, token: string): ReleaseVerifyLockResult {
    const resolvedCwd = path.resolve(cwd);
    const existing = this.#pruneIfExpired(resolvedCwd);
    if (!existing || existing.token !== token) {
      return { released: false };
    }
    this.#locks.delete(resolvedCwd);
    return { released: true };
  }

  releaseByConversation(conversationId: string): string[] {
    const releasedCwds: string[] = [];
    for (const [resolvedCwd] of [...this.#locks.entries()]) {
      const existing = this.#pruneIfExpired(resolvedCwd);
      if (existing?.conversationId === conversationId) {
        this.#locks.delete(resolvedCwd);
        releasedCwds.push(resolvedCwd);
      }
    }
    return releasedCwds;
  }

  getSnapshot(cwd: string): VerifyLockSnapshot {
    const resolvedCwd = path.resolve(cwd);
    const existing = this.#pruneIfExpired(resolvedCwd);
    if (!existing) {
      return { cwd: resolvedCwd, locked: false };
    }
    return {
      cwd: resolvedCwd,
      locked: true,
      holder: {
        partnerId: existing.partnerId,
        label: existing.label,
        acquiredAt: existing.acquiredAt,
        expiresAt: existing.expiresAt,
      },
    };
  }

  #pruneIfExpired(resolvedCwd: string): InternalVerifyLock | undefined {
    const existing = this.#locks.get(resolvedCwd);
    if (!existing) return undefined;
    if (this.#now() >= existing.expiresAtMs) {
      this.#locks.delete(resolvedCwd);
      return undefined;
    }
    return existing;
  }
}
