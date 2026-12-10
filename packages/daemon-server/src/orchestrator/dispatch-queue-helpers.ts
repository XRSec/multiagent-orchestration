/**
 * Purpose: Authorization, target resolution, conflict checks, and XML prompt builders for DispatchQueueService.
 * Context: Keeps dispatch-queue-service.ts compact and within <=500L/<=50L/CC<=10 guardrails.
 * Exports/Usage: Export pure dispatch helpers and prompt builders for ./dispatch-queue-service.ts.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), @multiagent/agent-bridge, ../blackboard/dispatch-job-store.ts.
 */
import { isMbotControlAuthorized, type DispatchJobInput, type ReplyLeadStatus } from '@multiagent/agent-bridge';
import type { HarnessId } from '@multiagent/agent-bridge/contracts';
import {
  findConflictingJobs,
  normalizeLeasePaths,
  type DispatchJobStore,
} from '../blackboard/dispatch-job-store.ts';
import type { ConversationRecord } from '../contracts.ts';
import type {
  DispatchJobMode,
  DispatchJobRecord,
  DispatchJobTargetKind,
  WorkerQuestionRecord,
} from '../contracts-dispatch.ts';
import type { DaemonSqliteStore } from '../db/sqlite-store.ts';
import { canonicalizePartnerId } from './partner-registry.ts';
import type { PartnerSessionPool } from './session-pool.ts';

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

export function assertLeadAuthorized(
  deps: { store: DaemonSqliteStore; sessionPool: PartnerSessionPool },
  ctx: DispatchCallerContext,
): ConversationRecord {
  const conv = requireConversation(deps.store, ctx.conversationId);
  if (ctx.isManagedChild === true) {
    throw new Error('[DISPATCH_FORBIDDEN] Managed child workers cannot execute Lead dispatch actions.');
  }
  const callerId = canonicalizePartnerId(ctx.partnerId);
  const member = conv.members.find((m) => m.partnerId === callerId);
  const isLeadMember = member?.role === 'lead';
  const isSoloDm = conv.kind === 'dm' && conv.members.length <= 1 && (member !== undefined || callerId === 'default');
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
  if (jobId) {
    const job = deps.jobStore.getJob(jobId);
    if (job && job.conversationId === conv.id) return conv;
  }
  const hasJob = deps.jobStore.listJobs(conv.id).some((j) => j.targetPartnerId === callerId);
  if (hasJob) return conv;
  throw new Error(`[DISPATCH_FORBIDDEN] Caller "${ctx.partnerId}" is not a member or worker in conversation "${ctx.conversationId}".`);
}

export function resolveDispatchTarget(
  deps: { store: DaemonSqliteStore; sessionPool: PartnerSessionPool },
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
  store: DaemonSqliteStore,
  conv: ConversationRecord,
  partnerId: string,
): HarnessId {
  const member = conv.members.find((m) => m.partnerId === partnerId);
  const partner = store.getPartner(partnerId);
  return member?.harness ?? conv.runtimeConfig?.harness ?? partner?.defaultHarness ?? 'agy';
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
): boolean {
  if (activeJobsInConv.some((j) => j.targetPartnerId === partnerId)) return true;
  return sessionPool
    .listConversationSessions(conversationId)
    .some((s) => s.partnerId === partnerId && (s.activeTurn !== null || s.draining || s.handle.getState().state === 'running'));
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
  return { status: 'running', blockedByJobIds: [] };
}

export function buildSubagentDispatchPrompt(job: DispatchJobRecord): string {
  const pathsLine = job.mode === 'write' ? `Write lease: ${job.writePaths.join(', ')}` : 'Mode: read_only (do not mutate workspace files)';
  return [
    `<dispatch_job id="${escapeXmlAttr(job.id)}" mode="${job.mode}" title="${escapeXmlAttr(job.title)}">`,
    pathsLine,
    job.affairKey ? `Affair: ${job.affairKey}` : '',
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
    pathsLine,
    job.affairKey ? `Affair: ${job.affairKey}` : '',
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
