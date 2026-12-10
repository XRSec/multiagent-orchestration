/**
 * Purpose: Non-blocking Group Lead dispatch queue, path-lease arbitration, auto-drain, and Lead<->Worker/Partner comms service.
 * Context: Coordinates subagent (ManagedHarnessManager) and silent partner (PartnerSessionPool) jobs without fake timeline bubbles.
 * Exports/Usage: Export DispatchQueueService and DispatchQueueServiceOptions from './dispatch-queue-service.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), @multiagent/agent-bridge, ../blackboard/dispatch-job-store.ts, ./dispatch-queue-helpers.ts.
 */
import path from 'node:path';
import type {
  AcquireVerifyLockInput,
  AnswerWorkerInput,
  AskLeadInput,
  DispatchHarnessOption,
  DispatchJobInput,
  GroupDispatchToolBridge,
  ManageJobInput,
  ReleaseVerifyLockInput,
  ReplyLeadInput,
} from '@multiagent/agent-bridge';
import {
  findConflictingJobs,
  normalizeLeasePaths,
  type DispatchJobStore,
} from '../blackboard/dispatch-job-store.ts';
import type {
  ConversationRecord,
  ManagedHarnessRunRecord,
} from '../contracts.ts';
import type {
  DispatchJobRecord,
  DispatchJobsSnapshot,
  WorkerQuestionRecord,
} from '../contracts-dispatch.ts';
import type { DaemonSqliteStore } from '../db/sqlite-store.ts';
import { extractTouchedFilesFromRun } from './managed-harness-helpers.ts';
import type { ManagedHarnessManager } from './managed-harness-manager.ts';
import { canonicalizePartnerId } from './partner-registry.ts';
import type { StreamEmitter } from './scope-turn-handler.ts';
import type { PartnerSessionPool } from './session-pool.ts';
import type { VerifyLockManager } from './verify-lock.ts';
import {
  assertLeadAuthorized,
  assertWorkerOrLeadAuthorized,
  buildJobSettledWakePrompt,
  buildLeadAnswerPrompt,
  buildPartnerDispatchPrompt,
  buildPartnerReplyWakePrompt,
  buildSubagentDispatchPrompt,
  buildWorkerQuestionWakePrompt,
  computeEffectiveModeAndPaths,
  evaluateNewJobStatus,
  isPartnerScopeBusy,
  requireConversation,
  resolveDispatchTarget,
  resolveLeadPartnerId,
  resolveTargetPartnerHarness,
  truncateSummary,
  type DispatchCallerContext,
} from './dispatch-queue-helpers.ts';

export interface DispatchQueueServiceOptions {
  readonly store: DaemonSqliteStore;
  readonly jobStore: DispatchJobStore;
  readonly verifyLock: VerifyLockManager;
  readonly sessionPool: PartnerSessionPool;
  readonly managedHarnessManager: ManagedHarnessManager;
  readonly emitStreamEvent: StreamEmitter;
  readonly emitQueueUpdated?: (conversationId: string, threadId: string | null) => void;
}

const TERMINAL_JOB_STATUSES = new Set(['completed', 'failed', 'cancelled']);

export class DispatchQueueService {
  readonly #opts: DispatchQueueServiceOptions;
  readonly #replyNotifiedJobIds = new Set<string>();
  readonly #launchOptionsByJobId = new Map<string, { harness?: DispatchHarnessOption; model?: string }>();

  constructor(options: DispatchQueueServiceOptions) {
    this.#opts = options;
  }

  getSnapshot(conversationId: string): DispatchJobsSnapshot {
    const conv = this.#opts.store.getConversation(conversationId);
    return {
      conversationId,
      jobs: this.#opts.jobStore.listJobs(conversationId),
      pendingQuestions: this.#opts.jobStore.listQuestions(conversationId, 'pending'),
      verifyLock: conv ? this.#opts.verifyLock.getSnapshot(conv.cwd) : null,
    };
  }

  createToolBridge(ctx: DispatchCallerContext): GroupDispatchToolBridge {
    return {
      dispatchJob: (input) => this.dispatchJob(ctx, input),
      manageJob: (input) => this.manageJob(ctx, input),
      askLead: (input) => this.askLead(ctx, input),
      replyLead: (input) => this.replyLead(ctx, input),
      answerWorker: (input) => this.answerWorker(ctx, input),
      acquireVerifyLock: (input) => this.acquireVerifyLock(ctx, input),
      releaseVerifyLock: (input) => this.releaseVerifyLock(ctx, input),
    };
  }

  async dispatchJob(ctx: DispatchCallerContext, input: DispatchJobInput): Promise<Record<string, unknown>> {
    const conv = assertLeadAuthorized(this.#opts, ctx);
    const cwd = path.resolve(conv.cwd);
    const callerId = canonicalizePartnerId(ctx.partnerId);
    const { targetPartnerId, targetKind } = resolveDispatchTarget(this.#opts, conv, callerId, input.target);
    const { mode, writePaths } = computeEffectiveModeAndPaths(input);
    const delivery = input.delivery ?? 'new';

    if (delivery === 'steer') {
      const steered = await this.#trySteerTarget(conv, cwd, callerId, targetPartnerId, input);
      if (steered) return steered;
    }
    if (delivery === 'preempt') {
      await this.#preemptTargetJobs(conv.id, targetPartnerId);
    }

    const activeInCwd = this.#opts.jobStore.listActiveJobsByCwd(cwd);
    const activeInConv = activeInCwd.filter((j) => j.conversationId === conv.id);
    const partnerBusy = targetKind === 'partner' && isPartnerScopeBusy(this.#opts.sessionPool, activeInConv, conv.id, targetPartnerId);
    const { status, blockedByJobIds } = evaluateNewJobStatus({
      mode, writePaths, targetKind, targetPartnerId, delivery: delivery === 'steer' ? 'new' : delivery, activeJobsInCwd: activeInCwd, partnerBusy,
    });

    const job = this.#opts.jobStore.createJob({
      conversationId: conv.id, threadId: ctx.threadId ?? null, cwd, parentPartnerId: callerId,
      targetPartnerId, targetKind, mode, writePaths, delivery, status,
      title: input.title, brief: input.brief, affairKey: input.affairKey ?? null, blockedByJobIds, priority: 100,
    });
    if (input.harness || input.model) {
      this.#launchOptionsByJobId.set(job.id, { ...(input.harness ? { harness: input.harness } : {}), ...(input.model ? { model: input.model } : {}) });
    }
    const finalJob = status === 'running' ? await this.#launchJob(job) : job;
    this.#emitSnapshot(conv.id);
    return {
      ok: true, jobId: finalJob.id, status: finalJob.status, targetKind: finalJob.targetKind, targetPartnerId: finalJob.targetPartnerId,
      ...(finalJob.runId ? { runId: finalJob.runId } : {}),
      ...(finalJob.blockedByJobIds.length > 0 ? { blockedByJobIds: finalJob.blockedByJobIds } : {}),
      job: finalJob,
    };
  }

  async manageJob(ctx: DispatchCallerContext, input: ManageJobInput): Promise<Record<string, unknown>> {
    const conv = assertLeadAuthorized(this.#opts, ctx);
    if (input.action === 'list') return { ...this.getSnapshot(conv.id) };
    const job = this.#requireJobInConv(conv.id, input.jobId!);
    if (input.action === 'status') return { job };
    if (input.action === 'update_queued') return this.#updateQueuedJob(job, input);
    if (input.action === 'steer') {
      if (job.status !== 'running' && job.status !== 'waiting_lead_answer') {
        throw new Error(`[JOB_NOT_RUNNING] Job "${job.id}" has status "${job.status}" and cannot be steered.`);
      }
      return this.#steerJobAndFallback(conv, job, input.text!);
    }
    return this.#cancelOrPreemptJob(job, input.action === 'preempt' ? 'Preempted by Lead' : 'Cancelled by Lead');
  }

  async askLead(ctx: DispatchCallerContext, input: AskLeadInput): Promise<Record<string, unknown>> {
    const conv = assertWorkerOrLeadAuthorized(this.#opts, ctx, input.jobId);
    const fromPartnerId = canonicalizePartnerId(ctx.partnerId);
    const job = this.#resolveWorkerJob(conv.id, fromPartnerId, input.jobId);
    const toLeadId = resolveLeadPartnerId(conv, job);
    const question = this.#opts.jobStore.createQuestion({
      jobId: job?.id ?? null, conversationId: conv.id, threadId: job?.threadId ?? ctx.threadId ?? null,
      fromPartnerId, toLeadId, question: input.question, context: input.context ?? null, options: input.options ?? [],
    });
    if (job && (job.status === 'running' || job.status === 'waiting_lead_answer')) {
      this.#opts.jobStore.updateJob(job.id, { status: 'waiting_lead_answer' });
    }
    this.#emitSnapshot(conv.id);
    await this.#wakeLead(conv, toLeadId, job?.threadId ?? ctx.threadId ?? null, fromPartnerId, buildWorkerQuestionWakePrompt(question));
    return { questionId: question.id, jobId: question.jobId, toLeadId, status: question.status };
  }

  async answerWorker(ctx: DispatchCallerContext, input: AnswerWorkerInput): Promise<Record<string, unknown>> {
    const conv = assertLeadAuthorized(this.#opts, ctx);
    const existingQ = this.#opts.jobStore.getQuestion(input.questionId);
    if (!existingQ || existingQ.conversationId !== conv.id) {
      throw new Error(`[WORKER_QUESTION_NOT_FOUND] Question "${input.questionId}" not found in conversation "${conv.id}".`);
    }
    const job = existingQ.jobId ? this.#opts.jobStore.getJob(existingQ.jobId) : undefined;
    const grants = normalizeLeasePaths(input.grantPaths ?? []);
    if (grants.length > 0) {
      const conflicts = findConflictingJobs(grants, this.#opts.jobStore.listActiveJobsByCwd(conv.cwd), job?.id);
      if (conflicts.length > 0) {
        throw new Error(`[GRANT_PATHS_CONFLICT] Requested grantPaths conflict with active jobs: ${conflicts.map((c) => c.id).join(', ')}`);
      }
    }
    const question = this.#opts.jobStore.answerQuestion(existingQ.id, { answer: input.answer, grantedPaths: grants });
    const updatedJob = this.#applyGrantAndResumeJob(job, grants);
    this.#emitSnapshot(conv.id);
    const deliveryOutcome = await this.#deliverLeadAnswer(conv, question, updatedJob);
    return { question, job: updatedJob ?? null, deliveryOutcome };
  }

  async replyLead(ctx: DispatchCallerContext, input: ReplyLeadInput): Promise<Record<string, unknown>> {
    const conv = assertWorkerOrLeadAuthorized(this.#opts, ctx, input.jobId);
    const fromPartnerId = canonicalizePartnerId(ctx.partnerId);
    const job = this.#resolveWorkerJob(conv.id, fromPartnerId, input.jobId);
    const toLeadId = resolveLeadPartnerId(conv, job);
    const status = input.status ?? 'completed';
    if (job) {
      this.#opts.jobStore.updateJob(job.id, { resultSummary: input.summary });
      if (status === 'completed') this.#replyNotifiedJobIds.add(job.id);
    }
    this.#emitSnapshot(conv.id);
    const wakeText = buildPartnerReplyWakePrompt({
      jobId: job?.id ?? null, fromPartnerId, status, summary: input.summary, touchedFiles: input.touchedFiles,
    });
    await this.#wakeLead(conv, toLeadId, job?.threadId ?? ctx.threadId ?? null, fromPartnerId, wakeText);
    return { notified: true, toLeadId, jobId: job?.id ?? null };
  }

  acquireVerifyLock(ctx: DispatchCallerContext, input?: AcquireVerifyLockInput) {
    const conv = requireConversation(this.#opts.store, ctx.conversationId);
    const res = this.#opts.verifyLock.acquire(conv.cwd, {
      partnerId: canonicalizePartnerId(ctx.partnerId), label: input?.label, ttlMs: input?.ttlMs,
    });
    if (res.acquired) this.#emitSnapshot(conv.id);
    return res;
  }

  releaseVerifyLock(ctx: DispatchCallerContext, input: ReleaseVerifyLockInput) {
    const conv = requireConversation(this.#opts.store, ctx.conversationId);
    const res = this.#opts.verifyLock.release(conv.cwd, input.token);
    if (res.released) this.#emitSnapshot(conv.id);
    return res;
  }

  handleManagedRunSettled(run: ManagedHarnessRunRecord, _touchedFiles: readonly string[]): void {
    const job = this.#opts.jobStore.getJobByRunId(run.runId);
    if (!job || TERMINAL_JOB_STATUSES.has(job.status)) return;
    if (job.status === 'waiting_lead_answer' && run.status === 'completed') return;
    const nextStatus = run.status === 'completed' ? 'completed' : run.status === 'aborted' ? 'cancelled' : 'failed';
    const summary = job.resultSummary ?? (run.finalOutput ?? (run.textBuffer.trim() || null));
    this.#settleJob(job, nextStatus, summary, run.errorMessage);
  }

  handlePartnerTurnSettled(input: {
    conversationId: string; threadId: string | null; partnerId: string; outcome: 'completed' | 'error'; summary: string;
  }): void {
    const partnerId = canonicalizePartnerId(input.partnerId);
    const jobs = this.#opts.jobStore.listJobs(input.conversationId).filter(
      (j) => j.targetKind === 'partner' && j.targetPartnerId === partnerId && (j.status === 'running' || j.status === 'waiting_lead_answer'),
    );
    const job = jobs[jobs.length - 1];
    if (!job) return;
    if (job.status === 'waiting_lead_answer' && input.outcome === 'completed') return;
    const nextStatus = input.outcome === 'completed' ? 'completed' : 'failed';
    const resultSummary = nextStatus === 'completed' ? (job.resultSummary ?? (input.summary || null)) : job.resultSummary;
    const errorMessage = nextStatus === 'failed' ? input.summary : null;
    this.#settleJob(job, nextStatus, resultSummary, errorMessage);
  }

  drainEligibleJobs(cwd: string): void {
    const resolvedCwd = path.resolve(cwd);
    const queued = this.#opts.jobStore.listQueuedOrBlockedJobsByCwd(resolvedCwd);
    if (queued.length === 0) return;
    const activeJobs = this.#opts.jobStore.listActiveJobsByCwd(resolvedCwd);
    const affectedConvs = new Set<string>();
    const toLaunch: DispatchJobRecord[] = [];
    for (const job of queued) {
      const conflicts = job.mode === 'write' ? findConflictingJobs(job.writePaths, activeJobs, job.id) : [];
      const activeInConv = activeJobs.filter((a) => a.conversationId === job.conversationId);
      const partnerBusy = job.targetKind === 'partner' && isPartnerScopeBusy(this.#opts.sessionPool, activeInConv, job.conversationId, job.targetPartnerId);
      if (conflicts.length > 0) {
        this.#syncBlockedState(job, conflicts.map((c) => c.id), affectedConvs);
      } else if (partnerBusy) {
        if (job.status === 'blocked_by_conflict') {
          this.#opts.jobStore.updateJob(job.id, { status: 'queued', blockedByJobIds: [] });
          affectedConvs.add(job.conversationId);
        }
      } else {
        const started = this.#opts.jobStore.updateJob(job.id, { status: 'running', blockedByJobIds: [] });
        activeJobs.push(started);
        affectedConvs.add(started.conversationId);
        toLaunch.push(started);
      }
    }
    for (const convId of affectedConvs) this.#emitSnapshot(convId);
    for (const job of toLaunch) void this.#launchJob(job).catch(() => undefined);
  }

  #syncBlockedState(job: DispatchJobRecord, conflictIds: string[], affectedConvs: Set<string>): void {
    const same = job.status === 'blocked_by_conflict' && JSON.stringify(job.blockedByJobIds) === JSON.stringify(conflictIds);
    if (same) return;
    this.#opts.jobStore.updateJob(job.id, { status: 'blocked_by_conflict', blockedByJobIds: conflictIds });
    affectedConvs.add(job.conversationId);
  }

  #settleJob(job: DispatchJobRecord, status: 'completed' | 'failed' | 'cancelled', resultSummary: string | null, errorMessage: string | null): void {
    const nowIso = new Date().toISOString();
    const settled = this.#opts.jobStore.updateJob(job.id, {
      status, resultSummary, errorMessage, completedAt: nowIso, blockedByJobIds: [],
    });
    this.#launchOptionsByJobId.delete(job.id);
    this.#emitSnapshot(settled.conversationId);
    const alreadyReplied = this.#replyNotifiedJobIds.delete(settled.id);
    if (!alreadyReplied && settled.parentPartnerId !== settled.targetPartnerId && status !== 'cancelled') {
      const conv = this.#opts.store.getConversation(settled.conversationId);
      if (conv && conv.trashedAt === null) {
        void this.#wakeLead(conv, settled.parentPartnerId, settled.threadId, settled.targetPartnerId, buildJobSettledWakePrompt(settled));
      }
    }
    this.drainEligibleJobs(settled.cwd);
  }

  async #launchJob(job: DispatchJobRecord): Promise<DispatchJobRecord> {
    if (job.targetKind === 'subagent') return this.#launchSubagentJob(job);
    return this.#launchPartnerJob(job);
  }

  async #launchSubagentJob(job: DispatchJobRecord): Promise<DispatchJobRecord> {
    const opts = this.#launchOptionsByJobId.get(job.id);
    try {
      const run = await this.#opts.managedHarnessManager.spawnManagedHarness({
        parentConversationId: job.conversationId, parentThreadId: job.threadId, parentPartnerId: job.parentPartnerId,
        role: job.targetPartnerId, agentName: job.targetPartnerId, title: job.title, prompt: buildSubagentDispatchPrompt(job),
        cwd: job.cwd, ...(opts?.harness ? { harness: opts.harness } : {}), ...(opts?.model ? { model: opts.model } : {}),
        ...(job.affairKey ? { affairKey: job.affairKey } : {}), wait: false, notifyOnComplete: false,
      });
      const updated = this.#opts.jobStore.updateJob(job.id, { runId: run.runId });
      if (run.status !== 'running') this.handleManagedRunSettled(run, extractTouchedFilesFromRun(run));
      return this.#opts.jobStore.getJob(updated.id) ?? updated;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.#settleJob(job, 'failed', null, msg);
      return this.#opts.jobStore.getJob(job.id) ?? job;
    }
  }

  async #launchPartnerJob(job: DispatchJobRecord): Promise<DispatchJobRecord> {
    const conv = this.#opts.store.getConversation(job.conversationId);
    if (!conv || conv.trashedAt !== null) {
      this.#settleJob(job, 'failed', null, `Conversation "${job.conversationId}" not found.`);
      return this.#opts.jobStore.getJob(job.id) ?? job;
    }
    try {
      const harness = resolveTargetPartnerHarness(this.#opts.store, conv, job.targetPartnerId);
      const targetIsLead = conv.members.find((m) => m.partnerId === job.targetPartnerId)?.role === 'lead';
      await this.#opts.sessionPool.dispatchToScope({
        conversationId: conv.id, threadId: job.threadId, partnerId: job.targetPartnerId, harness, cwd: job.cwd,
        promptText: buildPartnerDispatchPrompt(job), deliveryMode: 'queue',
        provenance: { callerId: job.parentPartnerId, callerKind: 'lead', attested: true }, targetIsLead,
      });
      return this.#opts.jobStore.getJob(job.id) ?? job;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.#settleJob(job, 'failed', null, msg);
      return this.#opts.jobStore.getJob(job.id) ?? job;
    }
  }

  async #trySteerTarget(
    conv: ConversationRecord, cwd: string, callerId: string, targetPartnerId: string, input: DispatchJobInput,
  ): Promise<Record<string, unknown> | undefined> {
    const active = this.#opts.jobStore.listActiveJobsByCwd(cwd).filter(
      (j) => j.conversationId === conv.id && j.targetPartnerId === targetPartnerId && j.status === 'running',
    );
    const job = active[active.length - 1];
    if (!job) return undefined;
    return this.#steerJobAndFallback(conv, job, input.brief, { title: input.title, callerId, input });
  }

  async #steerJobAndFallback(
    conv: ConversationRecord, job: DispatchJobRecord, text: string,
    followUp?: { title: string; callerId: string; input: DispatchJobInput },
  ): Promise<Record<string, unknown>> {
    const outcome = await this.#steerActiveHandle(job, text);
    if (outcome === 'injected') {
      return { ok: true, outcome: 'injected', jobId: job.id, targetKind: job.targetKind, targetPartnerId: job.targetPartnerId, job };
    }
    const modeInfo = followUp ? computeEffectiveModeAndPaths(followUp.input) : { mode: job.mode, writePaths: job.writePaths };
    const conflicts = modeInfo.mode === 'write' ? findConflictingJobs(modeInfo.writePaths, this.#opts.jobStore.listActiveJobsByCwd(job.cwd), job.id) : [];
    const status = conflicts.length > 0 ? 'blocked_by_conflict' : 'queued';
    const queuedJob = this.#opts.jobStore.createJob({
      conversationId: conv.id, threadId: job.threadId, cwd: job.cwd,
      parentPartnerId: followUp?.callerId ?? job.parentPartnerId, targetPartnerId: job.targetPartnerId, targetKind: job.targetKind,
      mode: modeInfo.mode, writePaths: modeInfo.writePaths, delivery: 'queue', status,
      title: followUp?.title ?? `Steer follow-up: ${job.title}`, brief: text, affairKey: followUp?.input.affairKey ?? job.affairKey,
      blockedByJobIds: conflicts.map((c) => c.id), priority: 0,
    });
    this.#emitSnapshot(conv.id);
    return {
      ok: true, outcome: 'fallback_queued', jobId: job.id, queuedJobId: queuedJob.id,
      targetKind: queuedJob.targetKind, targetPartnerId: queuedJob.targetPartnerId, job: queuedJob,
    };
  }

  async #steerActiveHandle(job: DispatchJobRecord, text: string): Promise<'injected' | 'fallback_queued'> {
    if (job.targetKind === 'subagent' && job.runId) {
      const res = await this.#opts.managedHarnessManager.steerManagedHarness(job.runId, text, { queueOnFallback: false });
      return res.ok && res.outcome === 'injected' ? 'injected' : 'fallback_queued';
    }
    const pooled = this.#findActivePartnerSession(job.conversationId, job.threadId, job.targetPartnerId);
    if (!pooled || pooled.handle.getState().state === 'closed') return 'fallback_queued';
    const res = await pooled.handle.steer({ text });
    return res.outcome === 'injected' ? 'injected' : 'fallback_queued';
  }

  async #preemptTargetJobs(conversationId: string, targetPartnerId: string): Promise<void> {
    const jobs = this.#opts.jobStore.listJobs(conversationId).filter(
      (j) => j.targetPartnerId === targetPartnerId && !TERMINAL_JOB_STATUSES.has(j.status),
    );
    for (const job of jobs) await this.#abortJobExecution(job, 'Preempted by newer dispatch');
  }

  async #cancelOrPreemptJob(job: DispatchJobRecord, reason: string): Promise<Record<string, unknown>> {
    if (TERMINAL_JOB_STATUSES.has(job.status)) return { job };
    const cancelled = await this.#abortJobExecution(job, reason);
    this.#emitSnapshot(cancelled.conversationId);
    this.drainEligibleJobs(cancelled.cwd);
    return { job: this.#opts.jobStore.getJob(cancelled.id) ?? cancelled };
  }

  async #abortJobExecution(job: DispatchJobRecord, reason: string): Promise<DispatchJobRecord> {
    const nowIso = new Date().toISOString();
    const cancelled = this.#opts.jobStore.updateJob(job.id, {
      status: 'cancelled', errorMessage: reason, completedAt: nowIso, blockedByJobIds: [],
    });
    this.#launchOptionsByJobId.delete(job.id);
    if (job.status === 'running' || job.status === 'waiting_lead_answer') {
      if (job.targetKind === 'subagent' && job.runId) {
        await this.#opts.managedHarnessManager.abortManagedHarness(job.runId).catch(() => undefined);
      } else if (job.targetKind === 'partner') {
        const pooled = this.#findActivePartnerSession(job.conversationId, job.threadId, job.targetPartnerId);
        if (pooled && (pooled.activeTurn !== null || pooled.handle.getState().state === 'running')) {
          await this.#opts.sessionPool.abortSession(pooled.handle.sessionId).catch(() => undefined);
        }
      }
    }
    return cancelled;
  }

  #updateQueuedJob(job: DispatchJobRecord, input: ManageJobInput): Record<string, unknown> {
    if (job.status !== 'queued' && job.status !== 'blocked_by_conflict') {
      throw new Error(`[JOB_NOT_QUEUED] Job "${job.id}" has status "${job.status}" and cannot be updated.`);
    }
    const nextPaths = input.writePaths ? normalizeLeasePaths(input.writePaths) : [...job.writePaths];
    const nextMode = input.writePaths && nextPaths.length > 0 ? 'write' : job.mode;
    const conflicts = nextMode === 'write' ? findConflictingJobs(nextPaths, this.#opts.jobStore.listActiveJobsByCwd(job.cwd), job.id) : [];
    const nextStatus = conflicts.length > 0 ? 'blocked_by_conflict' : 'queued';
    const updated = this.#opts.jobStore.updateJob(job.id, {
      ...(input.brief ? { brief: input.brief } : {}),
      ...(input.writePaths ? { mode: nextMode, writePaths: nextPaths } : {}),
      status: nextStatus,
      blockedByJobIds: conflicts.map((c) => c.id),
    });
    this.#emitSnapshot(updated.conversationId);
    if (nextStatus === 'queued') this.drainEligibleJobs(updated.cwd);
    return { job: this.#opts.jobStore.getJob(updated.id) ?? updated };
  }

  #applyGrantAndResumeJob(job: DispatchJobRecord | undefined, grants: readonly string[]): DispatchJobRecord | undefined {
    if (!job) return undefined;
    const mergedPaths = grants.length > 0 ? normalizeLeasePaths([...job.writePaths, ...grants]) : [...job.writePaths];
    const nextMode = grants.length > 0 ? 'write' : job.mode;
    const nextStatus = job.status === 'waiting_lead_answer' ? 'running' : job.status;
    return this.#opts.jobStore.updateJob(job.id, { mode: nextMode, writePaths: mergedPaths, status: nextStatus });
  }

  async #deliverLeadAnswer(
    conv: ConversationRecord, question: WorkerQuestionRecord, job: DispatchJobRecord | undefined,
  ): Promise<string> {
    const answerPrompt = buildLeadAnswerPrompt(question);
    if (job?.targetKind === 'subagent' && job.runId) {
      const steerRes = await this.#opts.managedHarnessManager.steerManagedHarness(job.runId, answerPrompt, { queueOnFallback: false }).catch(() => null);
      if (steerRes?.ok && steerRes.outcome === 'injected') return 'injected';
      if (steerRes?.ok && steerRes.outcome === 'fallback_queued') {
        await this.#steerJobAndFallback(conv, job, answerPrompt);
        return 'fallback_queued';
      }
      return 'not_running';
    }
    const targetPartner = job?.targetPartnerId ?? question.fromPartnerId;
    if (!conv.members.some((m) => m.partnerId === targetPartner)) return 'not_running';
    const pooled = this.#findActivePartnerSession(conv.id, question.threadId, targetPartner);
    if (pooled && (pooled.activeTurn !== null || pooled.handle.getState().state === 'running')) {
      const res = await pooled.handle.steer({ text: answerPrompt });
      if (res.outcome === 'injected') return 'injected';
      if (job) { await this.#steerJobAndFallback(conv, job, answerPrompt); return 'fallback_queued'; }
    }
    await this.#opts.sessionPool.dispatchToScope({
      conversationId: conv.id, threadId: question.threadId, partnerId: targetPartner,
      harness: resolveTargetPartnerHarness(this.#opts.store, conv, targetPartner), cwd: conv.cwd,
      promptText: answerPrompt, deliveryMode: 'queue',
      provenance: { callerId: question.toLeadId, callerKind: 'lead', attested: true },
      targetIsLead: conv.members.find((m) => m.partnerId === targetPartner)?.role === 'lead',
    }).catch(() => undefined);
    return 'resumed';
  }

  async #wakeLead(conv: ConversationRecord, toLeadId: string, threadId: string | null, fromId: string, promptText: string): Promise<void> {
    try {
      const harness = resolveTargetPartnerHarness(this.#opts.store, conv, toLeadId);
      const targetIsLead = conv.members.find((m) => m.partnerId === toLeadId)?.role === 'lead';
      const receipt = await this.#opts.sessionPool.dispatchToScope({
        conversationId: conv.id, threadId, partnerId: toLeadId, harness, cwd: conv.cwd,
        promptText: truncateSummary(promptText, 4_000), deliveryMode: 'queue',
        provenance: { callerId: fromId, callerKind: 'root_worker', attested: true }, targetIsLead,
      });
      if (receipt.wakeKind === 'queued') this.#opts.emitQueueUpdated?.(conv.id, threadId);
    } catch {
      // Isolate wake dispatch failures so persisted job/question state stays consistent.
    }
  }

  #findActivePartnerSession(conversationId: string, threadId: string | null, partnerId: string) {
    return this.#opts.sessionPool.listConversationSessions(conversationId).find(
      (s) => s.partnerId === partnerId && (threadId === null || s.threadId === threadId),
    );
  }

  #resolveWorkerJob(conversationId: string, partnerId: string, jobId?: string): DispatchJobRecord | undefined {
    if (jobId) return this.#requireJobInConv(conversationId, jobId);
    const active = this.#opts.jobStore.listJobs(conversationId).filter(
      (j) => j.targetPartnerId === partnerId && (j.status === 'running' || j.status === 'waiting_lead_answer'),
    );
    return active[active.length - 1];
  }

  #requireJobInConv(conversationId: string, jobId: string): DispatchJobRecord {
    const job = this.#opts.jobStore.getJob(jobId);
    if (!job || job.conversationId !== conversationId) {
      throw new Error(`[DISPATCH_JOB_NOT_FOUND] Dispatch job "${jobId}" not found in conversation "${conversationId}".`);
    }
    return job;
  }

  #emitSnapshot(conversationId: string): void {
    const snapshot = this.getSnapshot(conversationId);
    this.#opts.emitStreamEvent({
      conversationId,
      threadId: null,
      payload: { type: 'dispatch_jobs_updated', conversationId, snapshot },
    });
  }
}
