/**
 * Purpose: Spawn-and-Wake completion notification formatter, CAS claimer, and parent-scope dispatcher.
 * Context: Wakes parent partner via durable queue when a notifyOnComplete child harness settles or on restart sweep.
 * Exports/Usage: Export HarnessCompletionWake, HarnessCompletionWakeOptions, and buildManagedHarnessWakePrompt.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), ../db/managed-harness-store.ts, ../db/sqlite-store.ts, ./session-pool.ts.
 */
import { resolveScopedRuntimeConfig } from '../db/thread-runtime-config-store.ts';
import type { HarnessId } from '@multiagent/agent-bridge/contracts';
import type { ManagedHarnessRunRecord } from '../contracts.ts';
import type { ManagedHarnessStore } from '../db/managed-harness-store.ts';
import type { DaemonSqliteStore } from '../db/sqlite-store.ts';
import { extractTouchedFilesFromRun } from './managed-harness-helpers.ts';
import type { PartnerSessionPool } from './session-pool.ts';

const MAX_OUTPUT_CHARS = 1_500;
const MAX_TOUCHED_FILES = 12;

export interface HarnessCompletionWakeOptions {
  readonly store: DaemonSqliteStore;
  readonly managedStore: ManagedHarnessStore;
  readonly sessionPool: PartnerSessionPool;
  readonly emitQueueUpdated?: (conversationId: string, threadId: string | null) => void;
}

function escapeXmlAttr(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function truncateText(raw: string, maxChars: number): string {
  const trimmed = raw.trim();
  if (trimmed.length <= maxChars) return trimmed;
  return `${trimmed.slice(0, maxChars - 3)}...`;
}

function isTerminalStatus(status: ManagedHarnessRunRecord['status']): boolean {
  return status === 'completed' || status === 'failed' || status === 'aborted';
}

export function buildManagedHarnessWakePrompt(
  run: ManagedHarnessRunRecord,
  touchedFiles: readonly string[],
): string {
  const durationMs = run.durationMs ?? 0;
  const header = `<managed_harness_completed runId="${escapeXmlAttr(run.runId)}" role="${escapeXmlAttr(run.role)}" status="${escapeXmlAttr(run.status)}" durationMs="${durationMs}">`;
  const lines: string[] = [
    header,
    `Title: ${run.title}`,
    `Status: ${run.status} (${run.harness} / ${run.resolvedModel})`,
  ];
  const uniqueFiles = [...new Set(touchedFiles)].slice(0, MAX_TOUCHED_FILES);
  if (uniqueFiles.length > 0) {
    const suffix = touchedFiles.length > uniqueFiles.length ? '+' : '';
    lines.push(`Touched files (${uniqueFiles.length}${suffix}): ${uniqueFiles.join(', ')}`);
  }
  const detailLabel = run.status === 'completed' ? 'Output' : 'Error';
  const rawDetail = run.status === 'completed'
    ? (run.finalOutput ?? run.textBuffer)
    : (run.errorMessage ?? run.finalOutput ?? '');
  if (rawDetail.trim().length > 0) {
    lines.push(`${detailLabel}:\n${truncateText(rawDetail, MAX_OUTPUT_CHARS)}`);
  }
  lines.push(`Drill-down: tools.read_harness({ runId: "${run.runId}" })`);
  lines.push('</managed_harness_completed>');
  return lines.join('\n');
}

function wakeHarness(runtime: HarnessId | undefined, member: HarnessId | undefined, partner: HarnessId | undefined, fallback: HarnessId) {
  return runtime ?? member ?? partner ?? fallback;
}

export class HarnessCompletionWake {
  readonly #opts: HarnessCompletionWakeOptions;
  readonly #inflight = new Set<Promise<boolean>>();

  constructor(options: HarnessCompletionWakeOptions) {
    this.#opts = options;
  }

  handleRunSettled(run: ManagedHarnessRunRecord, touchedFiles: readonly string[]): Promise<boolean> {
    if (!this.#isEligibleForWake(run)) return Promise.resolve(false);
    const conv = this.#opts.store.getConversation(run.parentConversationId);
    if (!conv || conv.trashedAt !== null) return Promise.resolve(false);
    const member = conv.members.find((m) => m.partnerId === run.parentPartnerId);
    const partner = this.#opts.store.getPartner(run.parentPartnerId);
    if (!member && !partner) return Promise.resolve(false);
    if (!this.#opts.managedStore.claimCompletionNotification(run.runId)) {
      return Promise.resolve(false);
    }
    const runtime = run.parentThreadId ? resolveScopedRuntimeConfig(this.#opts.store, conv.id, run.parentThreadId) : conv.runtimeConfig;
    const harness = wakeHarness(runtime?.harness, member?.harness, partner?.defaultHarness, run.harness);
    const promptText = buildManagedHarnessWakePrompt(run, touchedFiles);
    const task = this.#dispatchWake({
      conversationId: conv.id,
      threadId: run.parentThreadId ?? null,
      partnerId: run.parentPartnerId,
      harness,
      cwd: conv.cwd,
      promptText,
      runId: run.runId,
      targetIsLead: member?.role === 'lead',
    });
    this.#inflight.add(task);
    void task.finally(() => this.#inflight.delete(task));
    return task;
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

  #isEligibleForWake(run: ManagedHarnessRunRecord): boolean {
    if (!isTerminalStatus(run.status)) return false;
    if (!run.notifyOnComplete || run.completionNotifiedAt) return false;
    return Boolean(run.parentConversationId && run.parentConversationId !== 'standalone' && run.parentPartnerId);
  }

  async #dispatchWake(input: {
    conversationId: string;
    threadId: string | null;
    partnerId: string;
    harness: HarnessId;
    cwd: string;
    promptText: string;
    runId: string;
    targetIsLead: boolean;
  }): Promise<boolean> {
    try {
      const receipt = await this.#opts.sessionPool.dispatchToScope({
        conversationId: input.conversationId,
        threadId: input.threadId,
        partnerId: input.partnerId,
        harness: input.harness,
        cwd: input.cwd,
        promptText: input.promptText,
        deliveryMode: 'queue',
        provenance: {
          callerId: `harness:${input.runId}`,
          callerKind: 'root_worker',
          attested: true,
        },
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
