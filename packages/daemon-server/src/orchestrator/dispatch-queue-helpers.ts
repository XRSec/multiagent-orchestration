/**
 * Purpose: Authorization, target resolution, conflict checks, and XML prompt builders for DispatchQueueService.
 * Context: Keeps dispatch-queue-service.ts compact and within <=500L/<=50L/CC<=10 guardrails.
 * Exports/Usage: Export pure dispatch helpers and prompt builders for ./dispatch-queue-service.ts.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), @multiagent/agent-bridge, ../blackboard/dispatch-job-store.ts.
 */
import { resolveScopedRuntimeConfig } from '../db/thread-runtime-config-store.ts';
import { isPinnedModel, partnerTurn } from './dispatch-turn.ts';
import { isMbotControlAuthorized, type DispatchJobInput, type ManageJobInput, type ReplyLeadStatus } from '@multiagent/agent-bridge';
import type { HarnessId } from '@multiagent/agent-bridge/contracts';
import {
  findConflictingJobs, normalizeDispatchThreadId, normalizeLeasePaths, type DispatchJobStore,
} from '../blackboard/dispatch-job-store.ts';
import type { ConversationRecord, ManagedHarnessRunRecord, SpawnManagedHarnessInput } from '../contracts.ts';
import type { DispatchJobMode, DispatchJobRecord, DispatchJobTargetKind, WorkerQuestionRecord } from '../contracts-dispatch.ts';
import type { DaemonSqliteStore } from '../db/sqlite-store.ts';
import type { ManagedHarnessManager } from './managed-harness-manager.ts';
import { canonicalizePartnerId } from './partner-registry.ts';
import type { PartnerSessionPool } from './session-pool.ts';

type DispatchDependencies = { store: DaemonSqliteStore; sessionPool: PartnerSessionPool; jobStore: DispatchJobStore };
const MAX_WAKE_SUMMARY_CHARS = 1_500;

export interface DispatchCallerContext {
  readonly conversationId: string;
  readonly threadId: string | null;
  readonly partnerId: string;
  readonly isManagedChild?: boolean;
}

export function escapeXmlAttr(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

export function truncateSummary(raw: string, maxChars = MAX_WAKE_SUMMARY_CHARS): string {
  const trimmed = raw.trim();
  if (trimmed.length <= maxChars) return trimmed;
  return `${trimmed.slice(0, maxChars - 3)}...`;
}

export function requireConversation(store: DaemonSqliteStore, conversationId: string): ConversationRecord {
  const conv = store.getConversation(conversationId);
  if (!conv || conv.trashedAt !== null) {
    throw new Error(`[CONVERSATION_NOT_FOUND] Conversation "${conversationId}" not found.`);
  }
  return conv;
}

function isSoloDmCaller(conv: ConversationRecord, isMember: boolean, callerId: string): boolean {
  return conv.kind === 'dm' && conv.members.length <= 1 && (isMember || callerId === 'default');
}

export function assertLeadAuthorized(
  deps: DispatchDependencies, ctx: DispatchCallerContext,
): ConversationRecord {
  const conv = requireConversation(deps.store, ctx.conversationId);
  if (ctx.isManagedChild === true) {
    throw new Error('[DISPATCH_FORBIDDEN] Managed child workers cannot execute Lead dispatch actions.');
  }
  const callerId = canonicalizePartnerId(ctx.partnerId);
  const member = conv.members.find((m) => m.partnerId === callerId);
  const isLeadMember = member?.role === 'lead';
  const isSoloDm = isSoloDmCaller(conv, member !== undefined, callerId);
  const controlEnabled = deps.sessionPool.registry.isPartnerControlEnabled(callerId)
    ?? deps.store.getPartner(callerId)?.mbotControlEnabled;
  const hasControl = isMbotControlAuthorized({
    partnerId: callerId,
    mbotControlEnabled: controlEnabled,
    isManagedChild: false,
  });
  if (!isLeadMember && !isSoloDm && !hasControl) {
    throw new Error(`[DISPATCH_FORBIDDEN] Partner "${ctx.partnerId}" is not authorized as Lead in conversation "${ctx.conversationId}".`);
  }
  return conv;
}

export function assertWorkerOrLeadAuthorized(
  deps: { store: DaemonSqliteStore; jobStore: DispatchJobStore },
  ctx: DispatchCallerContext,
  jobId?: string,
): ConversationRecord {
  const conv = requireConversation(deps.store, ctx.conversationId);
  const callerId = canonicalizePartnerId(ctx.partnerId);
  if (conv.members.some((m) => m.partnerId === callerId)) return conv;
  if (ctx.isManagedChild === true) return conv;
  const trimmedJobId = jobId?.trim();
  if (trimmedJobId) {
    const job = deps.jobStore.getJob(trimmedJobId);
    if (job && job.conversationId === conv.id && (job.targetPartnerId === callerId || job.parentPartnerId === callerId)) {
      return conv;
    }
  }
  const hasJob = deps.jobStore.listJobs(conv.id).some((j) => j.targetPartnerId === callerId);
  if (hasJob) return conv;
  throw new Error(`[DISPATCH_FORBIDDEN] Caller "${ctx.partnerId}" is not a member or worker in conversation "${ctx.conversationId}".`);
}

export function assertCallerCanTargetJob(
  conv: ConversationRecord,
  ctx: DispatchCallerContext,
  job: DispatchJobRecord,
): void {
  const callerId = canonicalizePartnerId(ctx.partnerId);
  if (job.targetPartnerId === callerId || job.parentPartnerId === callerId) return;
  if (conv.members.some((m) => m.partnerId === callerId && m.role === 'lead')) return;
  if (ctx.isManagedChild === true && job.targetKind === 'subagent') return;
  throw new Error(
    `[DISPATCH_FORBIDDEN] Caller "${ctx.partnerId}" is not authorized to target dispatch job "${job.id}".`,
  );
}

export function resolveDispatchTarget(
  deps: DispatchDependencies,
  conv: ConversationRecord,
  callerPartnerId: string,
  rawTarget: string,
): { targetPartnerId: string; targetKind: DispatchJobTargetKind } {
  const callerId = canonicalizePartnerId(callerPartnerId);
  const targetPartnerId = canonicalizePartnerId(rawTarget.trim());
  const callerManifest = deps.sessionPool.registry.getPartnerManifest(callerId);
  const callerPartner = deps.store.getPartner(callerId);
  const delegatesTo = callerManifest?.delegatesTo ?? callerPartner?.delegatesTo ?? [];
  const member = conv.members.find((m) => m.partnerId === targetPartnerId);
  if (targetPartnerId === 'lead-code' || (delegatesTo.includes(targetPartnerId) && !member)) {
    return { targetPartnerId, targetKind: 'subagent' };
  }
  if (member) {
    return { targetPartnerId, targetKind: 'partner' };
  }
  throw new Error(`[TARGET_NOT_IN_GROUP] Target "${rawTarget}" is not a group member or allowed subagent.`);
}

export function resolveLeadPartnerId(conv: ConversationRecord, job?: DispatchJobRecord): string {
  return conv.members.find((m) => m.role === 'lead')?.partnerId
    ?? job?.parentPartnerId
    ?? conv.members[0]?.partnerId
    ?? 'default';
}

export function resolveTargetPartnerHarness(
  store: DaemonSqliteStore, conv: ConversationRecord, partnerId: string, parentHarness?: HarnessId, threadId?: string | null,
): HarnessId {
  const member = conv.members.find((m) => m.partnerId === partnerId);
  const partner = store.getPartner(partnerId);
  const preferred = threadId ? resolveScopedRuntimeConfig(store, conv.id, threadId)?.harness : isPinnedModel(partner?.defaultModel) ? undefined : parentHarness ?? conv.runtimeConfig?.harness;
  return preferred ?? member?.harness ?? partner?.defaultHarness ?? 'agy';
}

export function computeEffectiveModeAndPaths(
  input: Pick<DispatchJobInput, 'mode' | 'writePaths'>,
): { mode: DispatchJobMode; writePaths: string[] } {
  const normalized = normalizeLeasePaths(input.writePaths ?? []);
  const mode: DispatchJobMode = normalized.length > 0 ? 'write' : (input.mode ?? 'read_only');
  const writePaths = mode === 'write' ? (normalized.length > 0 ? normalized : ['*']) : [];
  return { mode, writePaths };
}

export function isPartnerScopeBusy(
  sessionPool: PartnerSessionPool,
  activeJobsInConv: readonly DispatchJobRecord[],
  conversationId: string,
  partnerId: string,
  threadId: string | null = null,
): boolean {
  const canonicalThreadId = normalizeDispatchThreadId(threadId);
  if (activeJobsInConv.some((j) => j.targetPartnerId === partnerId && (j.threadId?.trim() || null) === canonicalThreadId)) return true;
  return sessionPool
    .listConversationSessions(conversationId)
    .some((s) => s.partnerId === partnerId && (s.threadId?.trim() || null) === canonicalThreadId && (s.activeTurn !== null || s.draining || s.handle.getState().state === 'running'));
}

export function evaluateNewJobStatus(input: {
  mode: DispatchJobMode;
  writePaths: readonly string[];
  targetKind: DispatchJobTargetKind;
  targetPartnerId: string;
  delivery: 'new' | 'queue' | 'steer' | 'preempt';
  activeJobsInCwd: readonly DispatchJobRecord[];
  partnerBusy: boolean;
  excludeJobId?: string;
  maxConcurrentLanes?: number;
}): { status: 'running' | 'queued' | 'blocked_by_conflict'; blockedByJobIds: string[] } {
  const conflicts = input.mode === 'write'
    ? findConflictingJobs(input.writePaths, input.activeJobsInCwd, input.excludeJobId)
    : [];
  if (conflicts.length > 0) {
    return { status: 'blocked_by_conflict', blockedByJobIds: conflicts.map((c) => c.id) };
  }
  if (input.delivery === 'queue' || (input.targetKind === 'partner' && input.partnerBusy)) {
    return { status: 'queued', blockedByJobIds: [] };
  }
  if (input.maxConcurrentLanes !== undefined && input.activeJobsInCwd.length >= input.maxConcurrentLanes) {
    return { status: 'queued', blockedByJobIds: [] };
  }
  return { status: 'running', blockedByJobIds: [] };
}

export type DrainJobDecision =
  | { readonly action: 'block'; readonly conflictIds: string[] }
  | { readonly action: 'unblock_to_queued' }
  | { readonly action: 'launch' }
  | { readonly action: 'keep' };

export function evaluateQueuedDrainCandidate(input: {
  readonly job: DispatchJobRecord;
  readonly activeJobsInCwd: readonly DispatchJobRecord[];
  readonly maxConcurrentLanes: number;
  readonly partnerBusy: boolean;
}): DrainJobDecision {
  const conflicts = input.job.mode === 'write'
    ? findConflictingJobs(input.job.writePaths, input.activeJobsInCwd, input.job.id)
    : [];
  if (conflicts.length > 0) {
    return { action: 'block', conflictIds: conflicts.map((c) => c.id) };
  }
  if (input.partnerBusy || input.activeJobsInCwd.length >= input.maxConcurrentLanes) {
    return input.job.status === 'blocked_by_conflict' ? { action: 'unblock_to_queued' } : { action: 'keep' };
  }
  return { action: 'launch' };
}

const DISPATCH_PATH_DISCIPLINE =
  'File-read discipline: always pass absolute paths anchored at cwd to read_file/edit_file (never relative paths or %20-encoded URLs), and always ensure EndLine >= StartLine.';

export function buildSubagentDispatchPrompt(job: DispatchJobRecord): string {
  const pathsLine = job.mode === 'write' ? `Write lease: ${job.writePaths.join(', ')}` : 'Mode: read_only (do not mutate workspace files)';
  return [
    `<dispatch_job id="${escapeXmlAttr(job.id)}" mode="${job.mode}" title="${escapeXmlAttr(job.title)}">`,
    `Workspace root (cwd): ${job.cwd}`,
    pathsLine,
    job.affairKey ? `Affair: ${job.affairKey}` : '',
    DISPATCH_PATH_DISCIPLINE,
    '',
    job.brief,
    '',
    'If blocked on scope or ambiguity, call tools.ask_lead({ jobId, question }). When complete, optionally call tools.reply_lead({ jobId, summary, status: "completed" }).',
    '</dispatch_job>',
  ].filter((line, idx, arr) => line !== '' || (idx > 0 && arr[idx - 1] !== '')).join('\n');
}

export function buildPartnerDispatchPrompt(job: DispatchJobRecord): string {
  const pathsLine = job.mode === 'write' ? `Write lease: ${job.writePaths.join(', ')}` : 'Mode: read_only';
  return [
    `<dispatch_job id="${escapeXmlAttr(job.id)}" from="${escapeXmlAttr(job.parentPartnerId)}" mode="${job.mode}" title="${escapeXmlAttr(job.title)}">`,
    `Workspace root (cwd): ${job.cwd}`,
    pathsLine,
    job.affairKey ? `Affair: ${job.affairKey}` : '',
    DISPATCH_PATH_DISCIPLINE,
    '',
    job.brief,
    '',
    `Comms: use tools.ask_lead({ jobId: "${job.id}", question }) for Lead clarification/path grants, and tools.reply_lead({ jobId: "${job.id}", summary, status: "completed" }) when done.`,
    '</dispatch_job>',
  ].filter((line, idx, arr) => line !== '' || (idx > 0 && arr[idx - 1] !== '')).join('\n');
}

export function buildJobSettledWakePrompt(job: DispatchJobRecord): string {
  const detail = job.status === 'completed' ? job.resultSummary : (job.errorMessage ?? job.resultSummary);
  const lines = [
    `<dispatch_job_settled jobId="${escapeXmlAttr(job.id)}" target="${escapeXmlAttr(job.targetPartnerId)}" kind="${job.targetKind}" status="${job.status}">`,
    `Title: ${job.title}`,
  ];
  if (detail && detail.trim()) {
    lines.push(`${job.status === 'completed' ? 'Summary' : 'Error'}: ${truncateSummary(detail)}`);
  }
  lines.push('</dispatch_job_settled>');
  return lines.join('\n');
}

export function buildWorkerQuestionWakePrompt(question: WorkerQuestionRecord): string {
  const lines = [
    `<worker_question questionId="${escapeXmlAttr(question.id)}" jobId="${escapeXmlAttr(question.jobId ?? '')}" from="${escapeXmlAttr(question.fromPartnerId)}">`,
    `Question: ${question.question}`,
  ];
  if (question.context) lines.push(`Context: ${question.context}`);
  if (question.options.length > 0) lines.push(`Options: ${question.options.join(' | ')}`);
  lines.push(`Respond via: tools.answer_worker({ questionId: "${question.id}", answer: "..." })`);
  lines.push('</worker_question>');
  return lines.join('\n');
}

export function buildLeadAnswerPrompt(question: WorkerQuestionRecord): string {
  const lines = [
    `<lead_answer questionId="${escapeXmlAttr(question.id)}" jobId="${escapeXmlAttr(question.jobId ?? '')}">`,
    `Answer: ${question.answer ?? ''}`,
  ];
  if (question.grantedPaths.length > 0) {
    lines.push(`Granted writePaths: ${question.grantedPaths.join(', ')}`);
  }
  lines.push('</lead_answer>');
  return lines.join('\n');
}

export function buildPartnerReplyWakePrompt(input: {
  jobId: string | null;
  fromPartnerId: string;
  status: ReplyLeadStatus;
  summary: string;
  touchedFiles?: readonly string[];
}): string {
  const lines = [
    `<partner_reply_to_lead jobId="${escapeXmlAttr(input.jobId ?? '')}" from="${escapeXmlAttr(input.fromPartnerId)}" status="${input.status}">`,
    `Summary: ${truncateSummary(input.summary)}`,
  ];
  if (input.touchedFiles && input.touchedFiles.length > 0) {
    lines.push(`Touched files: ${input.touchedFiles.join(', ')}`);
  }
  lines.push('</partner_reply_to_lead>');
  return lines.join('\n');
}

export function resolveManagedRunSummary(job: DispatchJobRecord, run: ManagedHarnessRunRecord): string | null {
  if (job.resultSummary) return job.resultSummary;
  if (run.finalOutput !== null) return run.finalOutput;
  const trimmed = run.textBuffer.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function buildDispatchJobResponse(job: DispatchJobRecord): Record<string, unknown> {
  return {
    ok: true,
    jobId: job.id,
    status: job.status,
    targetKind: job.targetKind,
    targetPartnerId: job.targetPartnerId,
    ...(job.runId ? { runId: job.runId } : {}),
    ...(job.blockedByJobIds.length > 0 ? { blockedByJobIds: job.blockedByJobIds } : {}),
    job,
  };
}

export function buildSubagentSpawnInput(
  job: DispatchJobRecord,
  opts?: DispatchJobRecord['launch'],
): SpawnManagedHarnessInput {
  return {
    parentConversationId: job.conversationId,
    parentThreadId: job.threadId,
    parentPartnerId: job.parentPartnerId,
    role: job.targetPartnerId,
    agentName: job.targetPartnerId,
    title: job.title,
    prompt: buildSubagentDispatchPrompt(job),
    cwd: job.cwd,
    ...(opts?.harness ? { harness: opts.harness } : {}),
    ...(opts?.permissionMode ? { permissionMode: opts.permissionMode } : {}),
    ...(opts?.model ? { model: opts.model } : {}),
    ...(job.affairKey ? { affairKey: job.affairKey } : {}),
    wait: false,
    notifyOnComplete: false,
  };
}

export function findActivePartnerSession(
  sessionPool: PartnerSessionPool,
  conversationId: string,
  threadId: string | null,
  partnerId: string,
) {
  const canonicalThreadId = normalizeDispatchThreadId(threadId);
  return sessionPool.listConversationSessions(conversationId).find(
    (s) => s.partnerId === partnerId && (s.threadId?.trim() || null) === canonicalThreadId,
  );
}

export async function steerActiveDispatchHandle(
  deps: { managedHarnessManager: ManagedHarnessManager; sessionPool: PartnerSessionPool; jobStore: DispatchJobStore },
  job: DispatchJobRecord,
  text: string,
): Promise<'injected' | 'fallback_queued'> {
  if (job.targetKind === 'subagent' && job.runId) {
    const res = await deps.managedHarnessManager.steerManagedHarness(job.runId, text, { queueOnFallback: false });
    return res.ok && res.outcome === 'injected' ? 'injected' : 'fallback_queued';
  }
  const pooled = findActivePartnerSession(deps.sessionPool, job.conversationId, job.threadId, job.targetPartnerId);
  if (!pooled || pooled.handle.getState().state === 'closed') return 'fallback_queued';
  const res = await pooled.handle.steer({ text });
  return res.outcome === 'injected' ? 'injected' : 'fallback_queued';
}

export async function abortDispatchJobExecution(
  deps: { jobStore: DispatchJobStore; managedHarnessManager: ManagedHarnessManager; sessionPool: PartnerSessionPool },
  job: DispatchJobRecord,
  reason: string,
): Promise<DispatchJobRecord> {
  const cancelled = deps.jobStore.updateJob(job.id, {
    status: 'cancelled', errorMessage: reason, completedAt: new Date().toISOString(), blockedByJobIds: [],
  });
  if (job.status === 'running' || job.status === 'waiting_lead_answer') {
    if (job.targetKind === 'subagent' && job.runId) {
      await deps.managedHarnessManager.abortManagedHarness(job.runId).catch(() => undefined);
    } else if (job.targetKind === 'partner') {
      const pooled = findActivePartnerSession(deps.sessionPool, job.conversationId, job.threadId, job.targetPartnerId);
      if (pooled && (pooled.activeTurn !== null || pooled.handle.getState().state === 'running')) {
        await deps.sessionPool.abortSession(pooled.handle.sessionId).catch(() => undefined);
      }
    }
  }
  return cancelled;
}

export function updateQueuedDispatchJob(
  jobStore: DispatchJobStore,
  job: DispatchJobRecord,
  input: ManageJobInput,
): { updated: DispatchJobRecord; becameQueued: boolean } {
  if (job.status !== 'queued' && job.status !== 'blocked_by_conflict') {
    throw new Error(`[JOB_NOT_QUEUED] Job "${job.id}" has status "${job.status}" and cannot be updated.`);
  }
  const nextPaths = input.writePaths ? normalizeLeasePaths(input.writePaths) : [...job.writePaths];
  const nextMode = input.writePaths && nextPaths.length > 0 ? 'write' : job.mode;
  const conflicts = nextMode === 'write' ? findConflictingJobs(nextPaths, jobStore.listActiveJobsByCwd(job.cwd), job.id) : [];
  const nextStatus = conflicts.length > 0 ? 'blocked_by_conflict' : 'queued';
  const updated = jobStore.updateJob(job.id, {
    ...(input.brief ? { brief: input.brief } : {}),
    ...(input.writePaths ? { mode: nextMode, writePaths: nextPaths } : {}),
    status: nextStatus,
    blockedByJobIds: conflicts.map((c) => c.id),
  });
  return { updated, becameQueued: nextStatus === 'queued' };
}

export function applyGrantAndResumeDispatchJob(
  jobStore: DispatchJobStore,
  job: DispatchJobRecord | undefined,
  grants: readonly string[],
): DispatchJobRecord | undefined {
  if (!job) return undefined;
  const mergedPaths = grants.length > 0 ? normalizeLeasePaths([...job.writePaths, ...grants]) : [...job.writePaths];
  const nextMode = grants.length > 0 ? 'write' : job.mode;
  const nextStatus = job.status === 'waiting_lead_answer' ? 'running' : job.status;
  return jobStore.updateJob(job.id, { mode: nextMode, writePaths: mergedPaths, status: nextStatus });
}

async function deliverAnswerToSubagent(
  managedHarnessManager: ManagedHarnessManager,
  job: DispatchJobRecord,
  answerPrompt: string,
  onFallbackQueued: (job: DispatchJobRecord, answerPrompt: string) => Promise<void>,
): Promise<string> {
  const steerRes = await managedHarnessManager.steerManagedHarness(job.runId!, answerPrompt, { queueOnFallback: false }).catch(() => null);
  if (steerRes?.ok && steerRes.outcome === 'injected') return 'injected';
  if (steerRes?.ok && steerRes.outcome === 'fallback_queued') {
    await onFallbackQueued(job, answerPrompt);
    return 'fallback_queued';
  }
  return 'not_running';
}

function answerHarness(job?: DispatchJobRecord) { return job?.launch?.harness; }
async function trySteerAnswer(
  pooled: ReturnType<typeof findActivePartnerSession>, job: DispatchJobRecord | undefined, answerPrompt: string,
  onFallbackQueued: (job: DispatchJobRecord, answerPrompt: string) => Promise<void>,
) {
  if (pooled && (pooled.activeTurn !== null || pooled.handle.getState().state === 'running')) {
    const res = await pooled.handle.steer({ text: answerPrompt });
    if (res.outcome === 'injected') return 'injected';
    if (job) { await onFallbackQueued(job, answerPrompt); return 'fallback_queued'; }
  }
}

async function deliverAnswerToPartner(
  deps: DispatchDependencies, conv: ConversationRecord, question: WorkerQuestionRecord,
  job: DispatchJobRecord | undefined,
  fallbackCwd: string,
  answerPrompt: string,
  onFallbackQueued: (job: DispatchJobRecord, answerPrompt: string) => Promise<void>,
): Promise<string> {
  const targetPartner = job?.targetPartnerId ?? question.fromPartnerId;
  const target = conv.members.find((m) => m.partnerId === targetPartner);
  if (!target) return 'not_running';
  const pooled = findActivePartnerSession(deps.sessionPool, conv.id, question.threadId, targetPartner);
  const delivery = await trySteerAnswer(pooled, job, answerPrompt, onFallbackQueued);
  if (delivery) return delivery;
  await deps.sessionPool.dispatchToScope({
    conversationId: conv.id, threadId: question.threadId, partnerId: targetPartner,
    ...(job ? partnerTurn(deps.jobStore, job) : {}),
    harness: answerHarness(job) ?? resolveTargetPartnerHarness(deps.store, conv, targetPartner, undefined, question.threadId), cwd: job?.cwd ?? fallbackCwd,
    promptText: answerPrompt, deliveryMode: 'queue',
    provenance: { callerId: question.toLeadId, callerKind: 'lead', attested: true },
    targetIsLead: target.role === 'lead',
  }).catch(() => undefined);
  return 'resumed';
}

export async function deliverLeadAnswerToWorker(
  deps: { store: DaemonSqliteStore; managedHarnessManager: ManagedHarnessManager; sessionPool: PartnerSessionPool; jobStore: DispatchJobStore },
  conv: ConversationRecord,
  question: WorkerQuestionRecord,
  job: DispatchJobRecord | undefined,
  fallbackCwd: string,
  onFallbackQueued: (job: DispatchJobRecord, answerPrompt: string) => Promise<void>,
): Promise<string> {
  const answerPrompt = buildLeadAnswerPrompt(question);
  if (job?.targetKind === 'subagent' && job.runId) {
    return deliverAnswerToSubagent(deps.managedHarnessManager, job, answerPrompt, onFallbackQueued);
  }
  return deliverAnswerToPartner(deps, conv, question, job, fallbackCwd, answerPrompt, onFallbackQueued);
}
