/**
 * Purpose: Non-blocking Group Lead dispatch queue, path-lease arbitration, auto-drain, and Lead<->Worker/Partner comms service.
 * Context: Coordinates subagent (ManagedHarnessManager) and silent partner (PartnerSessionPool) jobs without fake timeline bubbles.
 * Exports/Usage: Export DispatchQueueService and DispatchQueueServiceOptions from './dispatch-queue-service.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), @multiagent/agent-bridge, ../blackboard/dispatch-job-store.ts, ./dispatch-queue-helpers.ts.
 */
import { cancelDispatchJobsForConversation } from './dispatch-conversation-cleanup.ts';
import { buildManageJobStatusResponse } from './running-task-wake-hint.ts';
import { followUpFields, launchOptions, matchPartnerTurn, partnerTurn, reconcileStaleDispatchQueue, type DispatchSettlement } from './dispatch-turn.ts';
import path from 'node:path';
import type {
  AcquireVerifyLockInput, AnswerWorkerInput, AskLeadInput, DispatchJobInput,
  GroupDispatchToolBridge, ManageJobInput, ReleaseVerifyLockInput, ReplyLeadInput,
} from '@multiagent/agent-bridge';
import { findConflictingJobs, normalizeDispatchThreadId, normalizeLeasePaths, type DispatchJobStore } from '../blackboard/dispatch-job-store.ts';
import type { ConversationRecord, ManagedHarnessRunRecord } from '../contracts.ts';
import type { DispatchJobRecord, DispatchJobsSnapshot } from '../contracts-dispatch.ts';
import type { DaemonSqliteStore } from '../db/sqlite-store.ts';
import { extractTouchedFilesFromRun } from './managed-harness-helpers.ts';
import type { ManagedHarnessManager } from './managed-harness-manager.ts';
import { canonicalizePartnerId } from './partner-registry.ts';
import type { StreamEmitter } from './scope-turn-handler.ts';
import type { PartnerSessionPool } from './session-pool.ts';
import type { VerifyLockManager } from './verify-lock.ts';
import {
  abortDispatchJobExecution, applyGrantAndResumeDispatchJob, assertCallerCanTargetJob, assertLeadAuthorized,
  assertWorkerOrLeadAuthorized, buildDispatchJobResponse, buildPartnerDispatchPrompt, buildPartnerReplyWakePrompt,
  buildSubagentSpawnInput, buildWorkerQuestionWakePrompt, computeEffectiveModeAndPaths, deliverLeadAnswerToWorker,
  evaluateNewJobStatus, evaluateQueuedDrainCandidate, isPartnerScopeBusy, requireConversation, resolveDispatchTarget,
  resolveLeadPartnerId, resolveManagedRunSummary, resolveTargetPartnerHarness, steerActiveDispatchHandle,
  truncateSummary, updateQueuedDispatchJob, type DispatchCallerContext,
} from './dispatch-queue-helpers.ts';
import { resolveGroupAutonomyPolicy } from './group-autonomy-charter.ts';
import {
  buildPartnerScopeDispatchInput, findWaveDuplicateJob, resolveEffectiveDispatchCwd,
  resolveMaxConcurrentDispatchJobs, resolveSettlementWakeAction, type PartnerPromptAssembler,
} from './dispatch-wave-helper.ts';

export interface DispatchQueueServiceOptions {
  readonly store: DaemonSqliteStore;
  readonly jobStore: DispatchJobStore;
  readonly verifyLock: VerifyLockManager;
  readonly sessionPool: PartnerSessionPool;
  readonly managedHarnessManager: ManagedHarnessManager;
  readonly emitStreamEvent: StreamEmitter;
  readonly emitQueueUpdated?: (conversationId: string, threadId: string | null) => void;
  readonly assemblePartnerPrompt?: PartnerPromptAssembler;
}

const TERMINAL_JOB_STATUSES = new Set(['completed', 'failed', 'cancelled']);

export class DispatchQueueService {
  readonly #opts: DispatchQueueServiceOptions;
  readonly #replyNotifiedJobIds = new Set<string>();
  readonly #touchedFilesByJobId = new Map<string, readonly string[]>();
  readonly #pendingWakes = new Map<string, number>();
  #onWakeSettled?: (conversationId: string) => void;

  constructor(options: DispatchQueueServiceOptions) { this.#opts = options; }

  setOnWakeSettled(cb: (conversationId: string) => void): void { this.#onWakeSettled = cb; }
  hasPendingWake(conversationId: string): boolean { return (this.#pendingWakes.get(conversationId) ?? 0) > 0; }
  reconcileStaleJobs(): number {
    return reconcileStaleDispatchQueue({
      store: this.#opts.store, jobStore: this.#opts.jobStore, getManagedRun: (id) => this.#opts.managedHarnessManager.getManagedHarness(id),
      isPartnerRunning: (j) => { const s = this.#opts.sessionPool.listConversationSessions(j.conversationId).find((p) => p.partnerId === j.targetPartnerId && (p.threadId ?? null) === j.threadId); return Boolean(s && (s.activeTurn !== null || s.handle.getState().state === 'running')); },
      clearTouched: (id) => { this.#touchedFilesByJobId.delete(id); }, emitSnapshot: (id) => this.#emitSnapshot(id), drainCwd: (cwd) => this.drainEligibleJobs(cwd),
    });
  }

  getSnapshot(conversationId: string): DispatchJobsSnapshot {
    const conv = this.#opts.store.getConversation(conversationId);
    const lockCwd = conv ? resolveEffectiveDispatchCwd(conv) : null;
    return {
      conversationId,
      jobs: this.#opts.jobStore.listJobs(conversationId),
      pendingQuestions: this.#opts.jobStore.listQuestions(conversationId, 'pending'),
      verifyLock: lockCwd ? this.#opts.verifyLock.getSnapshot(lockCwd) : null,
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
    const cwd = resolveEffectiveDispatchCwd(conv, input.repoRoot);
    const callerId = canonicalizePartnerId(ctx.partnerId);
    const threadId = normalizeDispatchThreadId(ctx.threadId);
    const { targetPartnerId, targetKind } = resolveDispatchTarget(this.#opts, conv, callerId, input.target);
    const { mode, writePaths } = computeEffectiveModeAndPaths(input);
    const delivery = input.delivery ?? 'new';
    const dup = findWaveDuplicateJob(this.#opts.jobStore, {
      conversationId: conv.id, threadId, targetPartnerId, writePaths, delivery, input,
    });
    if (dup) return { ...buildDispatchJobResponse(dup), deduplicated: true };
    if (delivery === 'steer') {
      const steered = await this.#trySteerTarget(conv, cwd, callerId, targetPartnerId, threadId, input);
      if (steered) return steered;
    }
    if (delivery === 'preempt') await this.#preemptTargetJobs(conv.id, targetPartnerId, threadId);

    const job = this.#createDispatchedJobRecord({ conv, ctx, cwd, callerId, targetPartnerId, targetKind, mode, writePaths, delivery, input });
    const finalJob = job.status === 'running' ? await this.#launchJob(job) : job;
    this.#emitSnapshot(conv.id);
    return buildDispatchJobResponse(finalJob);
  }

  #createDispatchedJobRecord(params: {
    conv: ConversationRecord; ctx: DispatchCallerContext; cwd: string; callerId: string;
    targetPartnerId: string; targetKind: 'subagent' | 'partner'; mode: 'read_only' | 'write';
    writePaths: readonly string[]; delivery: 'new' | 'queue' | 'steer' | 'preempt'; input: DispatchJobInput;
  }): DispatchJobRecord {
    const activeInCwd = this.#opts.jobStore.listActiveJobsByCwd(params.cwd);
    const activeInConv = activeInCwd.filter((j) => j.conversationId === params.conv.id);
    const threadId = normalizeDispatchThreadId(params.ctx.threadId);
    const partnerBusy = params.targetKind === 'partner' && isPartnerScopeBusy(this.#opts.sessionPool, activeInConv, params.conv.id, params.targetPartnerId, threadId);
    const { status, blockedByJobIds } = evaluateNewJobStatus({
      mode: params.mode, writePaths: params.writePaths, targetKind: params.targetKind, targetPartnerId: params.targetPartnerId,
      delivery: params.delivery === 'steer' ? 'new' : params.delivery, activeJobsInCwd: activeInCwd, partnerBusy,
      maxConcurrentLanes: resolveMaxConcurrentDispatchJobs(),
    });
    return this.#opts.jobStore.createJob({
      conversationId: params.conv.id, threadId, cwd: params.cwd, parentPartnerId: params.callerId,
      targetPartnerId: params.targetPartnerId, targetKind: params.targetKind, mode: params.mode, writePaths: params.writePaths,
      launch: launchOptions(params.input), delivery: params.delivery, status, title: params.input.title, brief: params.input.brief, affairKey: params.input.affairKey ?? null,
      waveId: params.input.waveId?.trim() || null, wakePolicy: params.input.wakePolicy ?? 'each', blockedByJobIds, priority: 100,
    });
  }

  async manageJob(ctx: DispatchCallerContext, input: ManageJobInput): Promise<Record<string, unknown>> {
    const conv = assertLeadAuthorized(this.#opts, ctx);
    if (input.action === 'list') return { ...this.getSnapshot(conv.id) };
    const job = this.#requireJobInConv(conv.id, input.jobId!);
    if (input.action === 'status') return buildManageJobStatusResponse(job);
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
    const { conv, fromPartnerId, job, toLeadId, threadId } = this.#resolveWorkerContext(ctx, input.jobId);
    const question = this.#opts.jobStore.createQuestion({
      jobId: job?.id ?? null, conversationId: conv.id, threadId,
      fromPartnerId, toLeadId, question: input.question, context: input.context ?? null, options: input.options ?? [],
    });
    if (job && (job.status === 'running' || job.status === 'waiting_lead_answer')) {
      this.#opts.jobStore.updateJob(job.id, { status: 'waiting_lead_answer' });
    }
    this.#emitSnapshot(conv.id);
    await this.#wakeLead(conv, toLeadId, threadId, fromPartnerId, buildWorkerQuestionWakePrompt(question, resolveGroupAutonomyPolicy(conv)));
    return { questionId: question.id, jobId: question.jobId, toLeadId, status: question.status };
  }

  #checkGrantConflicts(grants: string[], lockCwd: string, job?: DispatchJobRecord): void {
    if (grants.length === 0) return;
    const conflicts = findConflictingJobs(grants, this.#opts.jobStore.listActiveJobsByCwd(lockCwd), job?.id);
    if (conflicts.length > 0) throw new Error(`[GRANT_PATHS_CONFLICT] Requested grantPaths conflict with active jobs: ${conflicts.map((c) => c.id).join(', ')}`);
  }

  async answerWorker(ctx: DispatchCallerContext, input: AnswerWorkerInput): Promise<Record<string, unknown>> {
    const conv = assertLeadAuthorized(this.#opts, ctx);
    const existingQ = this.#opts.jobStore.getQuestion(input.questionId);
    if (!existingQ || existingQ.conversationId !== conv.id) {
      throw new Error(`[WORKER_QUESTION_NOT_FOUND] Question "${input.questionId}" not found in conversation "${conv.id}".`);
    }
    const job = existingQ.jobId ? this.#opts.jobStore.getJob(existingQ.jobId) : undefined;
    const grants = normalizeLeasePaths(input.grantPaths ?? []);
    const lockCwd = job?.cwd ?? resolveEffectiveDispatchCwd(conv);
    this.#checkGrantConflicts(grants, lockCwd, job);
    const question = this.#opts.jobStore.answerQuestion(existingQ.id, { answer: input.answer, grantedPaths: grants });
    const updatedJob = applyGrantAndResumeDispatchJob(this.#opts.jobStore, job, grants);
    this.#emitSnapshot(conv.id);
    const deliveryOutcome = await deliverLeadAnswerToWorker(
      this.#opts, conv, question, updatedJob, lockCwd,
      async (targetJob, prompt) => { await this.#steerJobAndFallback(conv, targetJob, prompt); },
    );
    return { question, job: updatedJob ?? null, deliveryOutcome };
  }

  #recordTouchedFiles(id: string, files?: readonly string[]): void {
    if (files?.length) this.#touchedFilesByJobId.set(id, [...files]);
  }

  async replyLead(ctx: DispatchCallerContext, input: ReplyLeadInput): Promise<Record<string, unknown>> {
    const { conv, fromPartnerId, job, toLeadId, threadId } = this.#resolveWorkerContext(ctx, input.jobId);
    const status = input.status ?? 'completed';
    const jobId = job?.id ?? null;
    if (job && !TERMINAL_JOB_STATUSES.has(job.status)) {
      this.#opts.jobStore.updateJob(job.id, { resultSummary: input.summary });
      this.#recordTouchedFiles(job.id, input.touchedFiles);
      if (status === 'completed') {
        this.#replyNotifiedJobIds.add(job.id);
        if (job.targetKind === 'partner' && job.status === 'running') this.#settleJob(job, 'completed', input.summary, null);
      }
    }
    this.#emitSnapshot(conv.id);
    const wakeText = buildPartnerReplyWakePrompt({ jobId, fromPartnerId, status, summary: input.summary, touchedFiles: input.touchedFiles });
    await this.#wakeLead(conv, toLeadId, threadId, fromPartnerId, wakeText);
    return { notified: true, toLeadId, jobId };
  }

  acquireVerifyLock(ctx: DispatchCallerContext, input?: AcquireVerifyLockInput) {
    const conv = requireConversation(this.#opts.store, ctx.conversationId);
    const cwd = resolveEffectiveDispatchCwd(conv, input?.repoRoot);
    const res = this.#opts.verifyLock.acquire(cwd, {
      partnerId: canonicalizePartnerId(ctx.partnerId), conversationId: conv.id, label: input?.label, ttlMs: input?.ttlMs,
    });
    if (res.acquired) this.#emitSnapshot(conv.id);
    return res;
  }

  cancelConversationJobs(conversationId: string, reason = 'Conversation moved to trash'): Promise<number> {
    return cancelDispatchJobsForConversation({
      jobStore: this.#opts.jobStore, managedHarnessManager: this.#opts.managedHarnessManager, sessionPool: this.#opts.sessionPool,
      verifyLock: this.#opts.verifyLock, touchedFilesByJobId: this.#touchedFilesByJobId, replyNotifiedJobIds: this.#replyNotifiedJobIds,
      emitSnapshot: (id) => this.#emitSnapshot(id), drainCwd: (cwd) => this.drainEligibleJobs(cwd),
    }, conversationId, reason);
  }

  releaseVerifyLock(ctx: DispatchCallerContext, input: ReleaseVerifyLockInput) {
    const conv = requireConversation(this.#opts.store, ctx.conversationId); const cwd = resolveEffectiveDispatchCwd(conv, input.repoRoot);
    const res = this.#opts.verifyLock.release(cwd, input.token); if (res.released) this.#emitSnapshot(conv.id);
    return res;
  }

  handleManagedRunSettled(run: ManagedHarnessRunRecord, touchedFiles: readonly string[]): void {
    const job = this.#opts.jobStore.getJobByRunId(run.runId);
    if (!job || TERMINAL_JOB_STATUSES.has(job.status)) return;
    if (job.status === 'waiting_lead_answer' && run.status === 'completed') return;
    if (touchedFiles.length > 0 && !this.#touchedFilesByJobId.has(job.id)) {
      this.#touchedFilesByJobId.set(job.id, [...touchedFiles]);
    }
    const nextStatus = run.status === 'completed' ? 'completed' : run.status === 'aborted' ? 'cancelled' : 'failed';
    this.#settleJob(job, nextStatus, resolveManagedRunSummary(job, run), run.errorMessage);
  }

  handlePartnerTurnSettled(input: DispatchSettlement): void {
    const job = matchPartnerTurn(this.#opts.jobStore, input);
    if (!job) return;
    if (job.status === 'completed') return this.drainEligibleJobs(job.cwd);
    if (job.status !== 'running' && job.status !== 'waiting_lead_answer') return;
    if (job.status === 'waiting_lead_answer' && input.outcome === 'completed') return;
    if (input.outcome === 'completed') {
      this.#settleJob(job, 'completed', job.resultSummary ?? (input.summary || null), null);
    } else {
      this.#settleJob(job, 'failed', job.resultSummary, input.summary);
    }
  }

  drainEligibleJobs(cwd: string): void {
    const resolvedCwd = path.resolve(cwd);
    const queued = this.#opts.jobStore.listQueuedOrBlockedJobsByCwd(resolvedCwd);
    if (queued.length === 0) return;
    const activeJobs = this.#opts.jobStore.listActiveJobsByCwd(resolvedCwd);
    const maxConcurrentLanes = resolveMaxConcurrentDispatchJobs();
    const affectedConvs = new Set<string>();
    const toLaunch: DispatchJobRecord[] = [];
    for (const job of queued) {
      const activeInConv = activeJobs.filter((a) => a.conversationId === job.conversationId);
      const partnerBusy = job.targetKind === 'partner' && isPartnerScopeBusy(this.#opts.sessionPool, activeInConv, job.conversationId, job.targetPartnerId, job.threadId);
      const decision = evaluateQueuedDrainCandidate({ job, activeJobsInCwd: activeJobs, maxConcurrentLanes, partnerBusy });
      if (decision.action === 'block') this.#syncBlockedState(job, decision.conflictIds, affectedConvs);
      else if (decision.action === 'unblock_to_queued') {
        this.#opts.jobStore.updateJob(job.id, { status: 'queued', blockedByJobIds: [] });
        affectedConvs.add(job.conversationId);
      } else if (decision.action === 'launch') {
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
    if (TERMINAL_JOB_STATUSES.has(this.#opts.jobStore.getJob(job.id)?.status ?? '')) return;
    const nowIso = new Date().toISOString();
    const settled = this.#opts.jobStore.updateJob(job.id, {
      status, resultSummary, errorMessage, completedAt: nowIso, blockedByJobIds: [],
    });
    this.#emitSnapshot(settled.conversationId);
    this.drainEligibleJobs(settled.cwd);
    const alreadyReplied = this.#replyNotifiedJobIds.delete(settled.id);
    const settledThreadId = normalizeDispatchThreadId(settled.threadId);
    const convJobs = this.#opts.jobStore.listJobs(settled.conversationId);
    const scopeJobs = settled.waveId
      ? this.#opts.jobStore.listJobsByWave(settled.conversationId, settled.waveId, settledThreadId)
      : convJobs.filter((j) => normalizeDispatchThreadId(j.threadId) === settledThreadId);
    const conv = this.#opts.store.getConversation(settled.conversationId);
    const action = resolveSettlementWakeAction({
      settled, alreadyReplied, scopeJobs, convJobs, touchedFilesByJobId: this.#touchedFilesByJobId, autonomyPolicy: resolveGroupAutonomyPolicy(conv),
    });
    if (action.shouldWake && action.promptText && conv && conv.trashedAt === null) {
      void this.#wakeLead(conv, settled.parentPartnerId, settledThreadId, settled.targetPartnerId, action.promptText);
    }
    this.#cleanupSettledTouchedFiles(settled, action.clearWaveJobIds);
  }

  #cleanupSettledTouchedFiles(settled: DispatchJobRecord, clearWaveJobIds?: readonly string[]): void {
    if (clearWaveJobIds) { for (const id of clearWaveJobIds) this.#touchedFilesByJobId.delete(id); return; }
    if (!settled.waveId || settled.status === 'cancelled' || settled.wakePolicy !== 'on_error_or_wave_idle') this.#touchedFilesByJobId.delete(settled.id);
  }

  async #launchJob(job: DispatchJobRecord): Promise<DispatchJobRecord> { return job.targetKind === 'subagent' ? this.#launchSubagentJob(job) : this.#launchPartnerJob(job); }

  async #launchSubagentJob(job: DispatchJobRecord): Promise<DispatchJobRecord> {
    const conv = this.#opts.store.getConversation(job.conversationId);
    if (!conv || conv.trashedAt !== null) {
      this.#settleJob(job, 'cancelled', null, `Conversation "${job.conversationId}" is trashed or missing.`);
      return this.#opts.jobStore.getJob(job.id) ?? job;
    }
    const opts = job.launch;
    try {
      const run = await this.#opts.managedHarnessManager.spawnManagedHarness(buildSubagentSpawnInput(job, opts));
      const updated = this.#opts.jobStore.updateJob(job.id, { runId: run.runId });
      if (run.status !== 'running') this.handleManagedRunSettled(run, extractTouchedFilesFromRun(run));
      return this.#opts.jobStore.getJob(updated.id) ?? updated;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.#settleJob(job, 'failed', null, msg);
      return this.#opts.jobStore.getJob(job.id) ?? job;
    }
  }

  #partnerJobHarness(conv: ConversationRecord, job: DispatchJobRecord) {
    const parent = this.#opts.sessionPool.listConversationSessions(conv.id).find(
      (s) => s.partnerId === job.parentPartnerId && (s.threadId ?? null) === job.threadId,
    );
    return job.launch?.harness ?? resolveTargetPartnerHarness(this.#opts.store, conv, job.targetPartnerId, parent?.harness, job.threadId);
  }

  async #launchPartnerJob(job: DispatchJobRecord): Promise<DispatchJobRecord> {
    const conv = this.#opts.store.getConversation(job.conversationId);
    if (!conv || conv.trashedAt !== null) {
      this.#settleJob(job, 'failed', null, `Conversation "${job.conversationId}" not found.`);
      return this.#opts.jobStore.getJob(job.id) ?? job;
    }
    try {
      const harness = this.#partnerJobHarness(conv, job);
      const targetIsLead = conv.members.find((m) => m.partnerId === job.targetPartnerId)?.role === 'lead';
      await this.#opts.sessionPool.dispatchToScope({ ...partnerTurn(this.#opts.jobStore, job), ...buildPartnerScopeDispatchInput({
        assembler: this.#opts.assemblePartnerPrompt, conversationId: conv.id, threadId: job.threadId,
        partnerId: job.targetPartnerId, harness, cwd: job.cwd, basePrompt: buildPartnerDispatchPrompt(job),
        callerId: job.parentPartnerId, callerKind: 'lead', targetIsLead,
      }) });
      return this.#opts.jobStore.getJob(job.id) ?? job;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.#settleJob(job, 'failed', null, msg);
      return this.#opts.jobStore.getJob(job.id) ?? job;
    }
  }

  async #trySteerTarget(
    conv: ConversationRecord, cwd: string, callerId: string, targetPartnerId: string, threadId: string | null, input: DispatchJobInput,
  ): Promise<Record<string, unknown> | undefined> {
    const active = this.#opts.jobStore.listActiveJobsByCwd(cwd).filter(
      (j) => j.conversationId === conv.id && j.targetPartnerId === targetPartnerId && (j.threadId?.trim() || null) === threadId && j.status === 'running',
    );
    const job = active[active.length - 1];
    if (!job) return undefined;
    return this.#steerJobAndFallback(conv, job, input.brief, { title: input.title, callerId, input });
  }

  async #steerJobAndFallback(
    conv: ConversationRecord, job: DispatchJobRecord, text: string,
    followUp?: { title: string; callerId: string; input: DispatchJobInput },
  ): Promise<Record<string, unknown>> {
    const outcome = await steerActiveDispatchHandle(this.#opts, job, text);
    if (outcome === 'injected') {
      return { ok: true, outcome: 'injected', jobId: job.id, targetKind: job.targetKind, targetPartnerId: job.targetPartnerId, job };
    }
    const options = followUp?.input;
    const modeInfo = options ? computeEffectiveModeAndPaths(options) : { mode: job.mode, writePaths: job.writePaths };
    const conflicts = modeInfo.mode === 'write' ? findConflictingJobs(modeInfo.writePaths, this.#opts.jobStore.listActiveJobsByCwd(job.cwd), job.id) : [];
    const status = conflicts.length > 0 ? 'blocked_by_conflict' : 'queued';
    const queuedJob = this.#opts.jobStore.createJob({
      conversationId: conv.id, threadId: job.threadId, cwd: job.cwd,
      ...followUpFields(job, followUp), targetPartnerId: job.targetPartnerId, targetKind: job.targetKind,
      mode: modeInfo.mode, writePaths: modeInfo.writePaths, delivery: 'queue', status,
      brief: text,
      launch: launchOptions(options, job.launch),
      blockedByJobIds: conflicts.map((c) => c.id), priority: 0,
    });
    this.#emitSnapshot(conv.id);
    return {
      ok: true, outcome: 'fallback_queued', jobId: job.id, queuedJobId: queuedJob.id,
      targetKind: queuedJob.targetKind, targetPartnerId: queuedJob.targetPartnerId, job: queuedJob,
    };
  }

  async #preemptTargetJobs(conversationId: string, targetPartnerId: string, threadId: string | null = null): Promise<void> {
    const jobs = this.#opts.jobStore.listJobs(conversationId).filter(
      (j) => j.targetPartnerId === targetPartnerId && (j.threadId?.trim() || null) === threadId && !TERMINAL_JOB_STATUSES.has(j.status),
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
    this.#touchedFilesByJobId.delete(job.id);
    return abortDispatchJobExecution(this.#opts, job, reason);
  }

  #updateQueuedJob(job: DispatchJobRecord, input: ManageJobInput): Record<string, unknown> {
    const { updated, becameQueued } = updateQueuedDispatchJob(this.#opts.jobStore, job, input);
    this.#emitSnapshot(updated.conversationId);
    if (becameQueued) this.drainEligibleJobs(updated.cwd);
    return { job: this.#opts.jobStore.getJob(updated.id) ?? updated };
  }

  async #wakeLead(conv: ConversationRecord, toLeadId: string, threadId: string | null, fromId: string, promptText: string): Promise<void> {
    this.#pendingWakes.set(conv.id, (this.#pendingWakes.get(conv.id) ?? 0) + 1);
    try {
      const harness = resolveTargetPartnerHarness(this.#opts.store, conv, toLeadId, undefined, threadId);
      const targetIsLead = conv.members.find((m) => m.partnerId === toLeadId)?.role === 'lead';
      const receipt = await this.#opts.sessionPool.dispatchToScope(buildPartnerScopeDispatchInput({
        assembler: this.#opts.assemblePartnerPrompt, conversationId: conv.id, threadId,
        partnerId: toLeadId, harness, cwd: conv.cwd, basePrompt: truncateSummary(promptText, 4_000),
        callerId: fromId, callerKind: 'root_worker', targetIsLead,
      }));
      if (receipt.wakeKind === 'queued') this.#opts.emitQueueUpdated?.(conv.id, threadId);
    } catch {
      // Isolate wake dispatch failures so persisted job/question state stays consistent.
    } finally {
      const n = (this.#pendingWakes.get(conv.id) ?? 1) - 1;
      if (n <= 0) this.#pendingWakes.delete(conv.id); else this.#pendingWakes.set(conv.id, n);
      this.#onWakeSettled?.(conv.id);
    }
  }

  #resolveWorkerContext(ctx: DispatchCallerContext, jobId?: string) {
    const conv = assertWorkerOrLeadAuthorized(this.#opts, ctx, jobId);
    const fromPartnerId = canonicalizePartnerId(ctx.partnerId);
    const callerThreadId = normalizeDispatchThreadId(ctx.threadId);
    const job = this.#resolveWorkerJob(conv, ctx, fromPartnerId, jobId, callerThreadId);
    const toLeadId = resolveLeadPartnerId(conv, job);
    const threadId = job ? normalizeDispatchThreadId(job.threadId) : callerThreadId;
    return { conv, fromPartnerId, job, toLeadId, threadId };
  }

  #resolveWorkerJob(conv: ConversationRecord, ctx: DispatchCallerContext, partnerId: string, jobId?: string, threadId: string | null = null): DispatchJobRecord | undefined {
    if (jobId !== undefined) {
      const job = this.#requireJobInConv(conv.id, jobId.trim());
      assertCallerCanTargetJob(conv, ctx, job);
      return job;
    }
    const active = this.#opts.jobStore.listJobs(conv.id).filter(
      (j) => j.targetPartnerId === partnerId && normalizeDispatchThreadId(j.threadId) === threadId && (j.status === 'running' || j.status === 'waiting_lead_answer'),
    );
    return active[active.length - 1];
  }

  #requireJobInConv(conversationId: string, jobId: string): DispatchJobRecord {
    return this.#opts.jobStore.resolveJobInConversation(conversationId, jobId);
  }

  #emitSnapshot(conversationId: string): void {
    this.#opts.emitStreamEvent({ conversationId, threadId: null, payload: { type: 'dispatch_jobs_updated', conversationId, snapshot: this.getSnapshot(conversationId) } });
  }
}
