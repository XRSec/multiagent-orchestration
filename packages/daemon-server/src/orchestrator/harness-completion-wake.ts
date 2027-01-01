/**
 * Purpose: Spawn-and-Wake completion notification formatter, CAS claimer, and parent-scope dispatcher.
 * Context: Wakes parent partner via durable queue when notifyOnComplete child harnesses settle or on restart sweep.
 * Exports/Usage: Export HarnessCompletionWake, HarnessCompletionWakeOptions, DEFAULT_WAKE_MAX_OUTPUT_CHARS, buildManagedHarnessWakePrompt, buildManagedHarnessWaveWakePrompt.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), ../db/managed-harness-store.ts, ../db/sqlite-store.ts, ./session-pool.ts.
 */
import { resolveScopedRuntimeConfig } from '../db/thread-runtime-config-store.ts';
import type { HarnessId } from '@multiagent/agent-bridge/contracts';
import type { ManagedHarnessRunRecord } from '../contracts.ts';
import type { ManagedHarnessStore } from '../db/managed-harness-store.ts';
import type { DaemonSqliteStore } from '../db/sqlite-store.ts';
import {
  DEFAULT_WAKE_MAX_OUTPUT_CHARS,
  buildManagedHarnessWakePrompt,
  buildManagedHarnessWaveWakePrompt,
  isTerminalStatus,
} from './harness-wave-wake-helper.ts';
import { extractTouchedFilesFromRun } from './managed-harness-helpers.ts';
import type { PartnerSessionPool } from './session-pool.ts';

export {
  DEFAULT_WAKE_MAX_OUTPUT_CHARS,
  buildManagedHarnessWakePrompt,
  buildManagedHarnessWaveWakePrompt,
} from './harness-wave-wake-helper.ts';

export interface HarnessCompletionWakeOptions {
  readonly store: DaemonSqliteStore;
  readonly managedStore: ManagedHarnessStore;
  readonly sessionPool: PartnerSessionPool;
  readonly maxOutputChars?: number;
  readonly emitQueueUpdated?: (conversationId: string, threadId: string | null) => void;
}

interface WakeTargetContext {
  readonly conversationId: string;
  readonly threadId: string | null;
  readonly partnerId: string;
  readonly harness: HarnessId;
  readonly cwd: string;
  readonly targetIsLead: boolean;
}

function wakeHarness(
  runtime: HarnessId | undefined,
  member: HarnessId | undefined,
  partner: HarnessId | undefined,
  fallback: HarnessId,
): HarnessId {
  return runtime ?? member ?? partner ?? fallback;
}

export class HarnessCompletionWake {
  readonly #opts: HarnessCompletionWakeOptions;
  readonly #inflight = new Set<Promise<boolean>>();
  #closed = false;

  constructor(options: HarnessCompletionWakeOptions) {
    this.#opts = options;
  }

  handleRunSettled(run: ManagedHarnessRunRecord, touchedFiles: readonly string[]): Promise<boolean> {
    if (run.wakePolicy === 'never' || !this.#isEligibleForWake(run)) return Promise.resolve(false);
    const target = this.#resolveWakeTarget(run);
    if (!target) return Promise.resolve(false);
    if (run.waveId && run.wakePolicy === 'on_error_or_wave_idle') {
      return this.#handleWaveSettled(run, touchedFiles, target);
    }
    return this.#handleSingleSettled(run, touchedFiles, target);
  }

  async sweepPendingNotifications(): Promise<number> {
    const pending = this.#opts.managedStore.listPendingCompletionNotifications();
    let count = 0;
    for (const run of pending) {
      const sent = await this.handleRunSettled(run, extractTouchedFilesFromRun(run));
      if (sent) count += 1;
    }
    return count;
  }

  async whenIdle(): Promise<void> {
    while (this.#inflight.size > 0) {
      await Promise.allSettled([...this.#inflight]);
    }
  }

  #maxOutputChars(): number {
    return this.#opts.maxOutputChars ?? DEFAULT_WAKE_MAX_OUTPUT_CHARS;
  }

  async close(): Promise<void> {
    this.#closed = true;
    await this.whenIdle();
  }

  #isEligibleForWake(run: ManagedHarnessRunRecord): boolean {
    if (this.#closed) return false;
    if (!isTerminalStatus(run.status)) return false;
    if (!run.notifyOnComplete || run.completionNotifiedAt) return false;
    return Boolean(run.parentConversationId && run.parentConversationId !== 'standalone' && run.parentPartnerId);
  }

  #resolveWakeTarget(run: ManagedHarnessRunRecord): WakeTargetContext | null {
    const conv = this.#opts.store.getConversation(run.parentConversationId);
    if (!conv || conv.trashedAt !== null) return null;
    const member = conv.members.find((m) => m.partnerId === run.parentPartnerId);
    const partner = this.#opts.store.getPartner(run.parentPartnerId);
    if (!member && !partner) return null;
    const runtime = run.parentThreadId ? resolveScopedRuntimeConfig(this.#opts.store, conv.id, run.parentThreadId) : conv.runtimeConfig;
    return {
      conversationId: conv.id,
      threadId: run.parentThreadId ?? null,
      partnerId: run.parentPartnerId,
      harness: wakeHarness(runtime?.harness, member?.harness, partner?.defaultHarness, run.harness),
      cwd: conv.cwd,
      targetIsLead: member?.role === 'lead',
    };
  }

  #handleSingleSettled(
    run: ManagedHarnessRunRecord,
    touchedFiles: readonly string[],
    target: WakeTargetContext,
  ): Promise<boolean> {
    if (!this.#opts.managedStore.claimCompletionNotification(run.runId)) {
      return Promise.resolve(false);
    }
    const promptText = buildManagedHarnessWakePrompt(run, touchedFiles, this.#maxOutputChars());
    return this.#trackDispatch(target, promptText, run.runId);
  }

  #handleWaveSettled(
    run: ManagedHarnessRunRecord,
    touchedFiles: readonly string[],
    target: WakeTargetContext,
  ): Promise<boolean> {
    const waveId = run.waveId!;
    const waveRuns = this.#opts.managedStore.listWaveRuns(run.parentConversationId, waveId);
    const hasRunning = waveRuns.some((r) => r.status === 'running');
    if (hasRunning && run.status === 'completed') return Promise.resolve(false);
    const candidates = waveRuns.filter(
      (r) => isTerminalStatus(r.status) && r.notifyOnComplete && !r.completionNotifiedAt && r.wakePolicy !== 'never',
    );
    if (candidates.length === 0) return Promise.resolve(false);
    const claimedIds = new Set(this.#opts.managedStore.claimWaveCompletionNotifications(candidates.map((r) => r.runId)));
    const claimedRuns = candidates.filter((r) => claimedIds.has(r.runId));
    if (claimedRuns.length === 0) return Promise.resolve(false);
    const touchedByRunId = new Map<string, readonly string[]>();
    for (const r of claimedRuns) {
      touchedByRunId.set(r.runId, r.runId === run.runId ? touchedFiles : extractTouchedFilesFromRun(r));
    }
    const promptText = buildManagedHarnessWaveWakePrompt(
      waveId,
      claimedRuns,
      touchedByRunId,
      this.#maxOutputChars(),
      waveRuns.length,
    );
    return this.#trackDispatch(target, promptText, run.runId);
  }

  #trackDispatch(target: WakeTargetContext, promptText: string, runId: string): Promise<boolean> {
    const task = this.#dispatchWake({ ...target, promptText, runId });
    this.#inflight.add(task);
    void task.finally(() => this.#inflight.delete(task));
    return task;
  }

  async #dispatchWake(input: WakeTargetContext & { promptText: string; runId: string }): Promise<boolean> {
    try {
      const receipt = await this.#opts.sessionPool.dispatchToScope({
        conversationId: input.conversationId,
        threadId: input.threadId,
        partnerId: input.partnerId,
        harness: input.harness,
        cwd: input.cwd,
        promptText: input.promptText,
        deliveryMode: 'queue',
        provenance: { callerId: `harness:${input.runId}`, callerKind: 'root_worker', attested: true },
        targetIsLead: input.targetIsLead,
      });
      if (receipt.wakeKind === 'queued') {
        this.#opts.emitQueueUpdated?.(input.conversationId, input.threadId);
      }
      return true;
    } catch {
      return false;
    }
  }
}
