/**
 * Purpose: Multi-root cwd resolution, concurrency-cap parsing, and wave-aware settlement wake helpers for DispatchQueueService.
 * Context: Keeps dispatch-queue-service.ts <= 495 lines while supporting isolated group extraDirs and zero-storm wave convergence.
 * Exports/Usage: Export DEFAULT_MAX_CONCURRENT_DISPATCH_JOBS, resolveMaxConcurrentDispatchJobs, expandHomePrefix, isDedicatedGroupWorkspace, collectConversationExtraDirs, resolveEffectiveDispatchCwd, buildWaveSettledWakePrompt, buildEnrichedJobSettledWakePrompt, resolveSettlementWakeAction.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), node:fs, node:os, node:path, ../contracts*.ts, ./dispatch-queue-helpers.ts.
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DispatchDeliveryMode, DispatchJobInput } from '@multiagent/agent-bridge';
import type { HarnessId } from '@multiagent/agent-bridge/contracts';
import { normalizeDispatchThreadId, normalizeLeasePaths, type DispatchJobStore } from '../blackboard/dispatch-job-store.ts';
import type { ConversationRecord, GroupAutonomyPolicy } from '../contracts.ts';
import type { DispatchJobRecord } from '../contracts-dispatch.ts';
import { escapeXmlAttr, truncateSummary } from './dispatch-queue-helpers.ts';
import { buildWaveSettledLeadGuidance } from './group-autonomy-charter.ts';
import type { DispatchScopeInput } from './scope-turn-handler.ts';

export const DEFAULT_MAX_CONCURRENT_DISPATCH_JOBS = 4;

const ACTIVE_WAVE_STATUSES = new Set(['running', 'waiting_lead_answer', 'queued', 'blocked_by_conflict']);
const WAVE_DEDUP_STATUSES = new Set(['running', 'queued', 'blocked_by_conflict', 'completed']);
const DEDICATED_GROUP_WORKSPACE_RE = /(?:^|\/)workspaces\/groups\/conv_/;

export interface ResolveSettlementWakeInput {
  readonly settled: DispatchJobRecord;
  readonly alreadyReplied: boolean;
  readonly scopeJobs: readonly DispatchJobRecord[];
  readonly convJobs: readonly DispatchJobRecord[];
  readonly touchedFilesByJobId: ReadonlyMap<string, readonly string[]>;
  readonly autonomyPolicy?: GroupAutonomyPolicy;
}

export interface SettlementWakeAction {
  readonly shouldWake: boolean;
  readonly promptText?: string;
  readonly clearWaveJobIds?: readonly string[];
}

export function resolveMaxConcurrentDispatchJobs(raw?: string): number {
  const candidate = (raw ?? process.env.MBOT_MAX_CONCURRENT_DISPATCH_JOBS)?.trim();
  if (!candidate || !/^\d+$/.test(candidate)) return DEFAULT_MAX_CONCURRENT_DISPATCH_JOBS;
  const parsed = Number.parseInt(candidate, 10);
  return Number.isFinite(parsed) && parsed >= 1 ? parsed : DEFAULT_MAX_CONCURRENT_DISPATCH_JOBS;
}

export function expandHomePrefix(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed === '~') return os.homedir();
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return path.join(os.homedir(), trimmed.slice(2));
  }
  return trimmed;
}

export function isDedicatedGroupWorkspace(cwd: string): boolean {
  const normalized = cwd.replace(/\\/g, '/').trim();
  return DEDICATED_GROUP_WORKSPACE_RE.test(normalized);
}

function readExtraDirsList(conv?: ConversationRecord | null): string[] {
  const raw = conv?.meta?.extraDirs;
  if (!Array.isArray(raw)) return [];
  return raw.filter((item): item is string => typeof item === 'string' && item.trim().length > 0);
}

function isExistingDirectory(dirPath: string): boolean {
  try {
    return fs.existsSync(dirPath) && fs.statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

export function collectConversationExtraDirs(conv?: ConversationRecord | null): string[] {
  if (!conv) return [];
  const rawCandidates = [...readExtraDirsList(conv), ...(conv.cwd.trim() ? [conv.cwd] : [])];
  const seen = new Set<string>();
  const resolvedList: string[] = [];
  for (const raw of rawCandidates) {
    const resolved = path.resolve(expandHomePrefix(raw));
    if (seen.has(resolved)) continue;
    seen.add(resolved);
    resolvedList.push(resolved);
  }
  return resolvedList;
}

function isSubpathOfRoot(candidate: string, root: string): boolean {
  const rel = path.relative(root, candidate);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

export function resolveEffectiveDispatchCwd(conv: ConversationRecord, requestedRepoRoot?: string): string {
  if (requestedRepoRoot?.trim()) {
    const requested = path.resolve(expandHomePrefix(requestedRepoRoot));
    const allowed = collectConversationExtraDirs(conv);
    if (allowed.includes(requested)) return requested;
    if (allowed.some((root) => isSubpathOfRoot(requested, root)) && isExistingDirectory(requested)) {
      return requested;
    }
    throw new Error(
      `[DISPATCH_INVALID_REPO_ROOT] Requested repoRoot "${requestedRepoRoot}" is not bound to conversation "${conv.id}". Allowed roots: [${allowed.join(', ')}]`,
    );
  }
  if (isDedicatedGroupWorkspace(conv.cwd)) {
    for (const rawDir of readExtraDirsList(conv)) {
      const resolved = path.resolve(expandHomePrefix(rawDir));
      if (isExistingDirectory(resolved)) return resolved;
    }
  }
  return path.resolve(expandHomePrefix(conv.cwd));
}

export function normalizeDispatchTitle(title: string): string {
  return title.trim().replace(/\s+/g, ' ').toLowerCase();
}

export function computeWritePathsHash(writePaths: readonly string[]): string {
  const canonical = [...normalizeLeasePaths(writePaths)].sort();
  return createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}

export function findWaveDuplicateJob(
  jobStore: DispatchJobStore,
  params: {
    readonly conversationId: string;
    readonly threadId?: string | null;
    readonly targetPartnerId: string;
    readonly writePaths: readonly string[];
    readonly delivery: DispatchDeliveryMode;
    readonly input: DispatchJobInput;
  },
): DispatchJobRecord | undefined {
  const waveId = params.input.waveId?.trim();
  if (!waveId || params.input.forceRetry === true) return undefined;
  if (params.delivery === 'steer' || params.delivery === 'preempt') return undefined;
  const targetThreadId = normalizeDispatchThreadId(params.threadId);
  const targetTitle = normalizeDispatchTitle(params.input.title);
  const targetHash = computeWritePathsHash(params.writePaths);
  const waveJobs = jobStore.listJobsByWave(params.conversationId, waveId, targetThreadId);
  for (let i = waveJobs.length - 1; i >= 0; i -= 1) {
    const job = waveJobs[i]!;
    if (normalizeDispatchThreadId(job.threadId) !== targetThreadId) continue;
    if (!WAVE_DEDUP_STATUSES.has(job.status)) continue;
    if (job.targetPartnerId !== params.targetPartnerId) continue;
    if (normalizeDispatchTitle(job.title) !== targetTitle) continue;
    if (computeWritePathsHash(job.writePaths) !== targetHash) continue;
    return job;
  }
  return undefined;
}

export function buildWaveSettledWakePrompt(
  waveId: string,
  waveJobs: readonly DispatchJobRecord[],
  touchedFilesByJobId: ReadonlyMap<string, readonly string[]>,
  autonomyPolicy: GroupAutonomyPolicy = 'autonomous_tactical',
): string {
  const completed = waveJobs.filter((j) => j.status === 'completed').length;
  const failed = waveJobs.filter((j) => j.status === 'failed').length;
  const cancelled = waveJobs.filter((j) => j.status === 'cancelled').length;
  const lines = [
    `<dispatch_wave_settled waveId="${escapeXmlAttr(waveId)}" total="${waveJobs.length}" completed="${completed}" failed="${failed}" cancelled="${cancelled}">`,
  ];
  for (const job of waveJobs) {
    const files = touchedFilesByJobId.get(job.id) ?? [];
    const detail = truncateSummary(job.resultSummary ?? job.errorMessage ?? '', 300);
    lines.push(
      `- jobId=${job.id} affairKey=${job.affairKey ?? 'none'} target=${job.targetPartnerId} status=${job.status} touchedFiles=${files.length > 0 ? files.join(',') : 'none'}${detail ? ` summary=${detail}` : ''}`,
    );
  }
  lines.push(`Guidance: ${buildWaveSettledLeadGuidance(autonomyPolicy)}`);
  lines.push('</dispatch_wave_settled>');
  return lines.join('\n');
}

export function buildEnrichedJobSettledWakePrompt(job: DispatchJobRecord, remainingActiveJobs: number): string {
  const detail = job.status === 'completed' ? job.resultSummary : (job.errorMessage ?? job.resultSummary);
  const lines = [
    `<dispatch_job_settled jobId="${escapeXmlAttr(job.id)}" target="${escapeXmlAttr(job.targetPartnerId)}" kind="${job.targetKind}" status="${job.status}" remainingActiveJobs="${remainingActiveJobs}">`,
    `Title: ${job.title}`,
  ];
  if (detail && detail.trim()) {
    lines.push(`${job.status === 'completed' ? 'Summary' : 'Error'}: ${truncateSummary(detail)}`);
  }
  lines.push('</dispatch_job_settled>');
  return lines.join('\n');
}

export function resolveSettlementWakeAction(input: ResolveSettlementWakeInput): SettlementWakeAction {
  const { settled, alreadyReplied, scopeJobs, convJobs, touchedFilesByJobId } = input;
  if (settled.parentPartnerId === settled.targetPartnerId || settled.status === 'cancelled') {
    return { shouldWake: false };
  }
  const settledThreadId = normalizeDispatchThreadId(settled.threadId);
  const scopedConvJobs = convJobs.filter((j) => normalizeDispatchThreadId(j.threadId) === settledThreadId);
  const scopedWaveJobs = scopeJobs.filter((j) => normalizeDispatchThreadId(j.threadId) === settledThreadId);
  const remainingActiveJobs = scopedConvJobs.filter((j) => ACTIVE_WAVE_STATUSES.has(j.status)).length;
  if (settled.status === 'failed') {
    if (alreadyReplied) return { shouldWake: false };
    return { shouldWake: true, promptText: buildEnrichedJobSettledWakePrompt(settled, remainingActiveJobs) };
  }
  if (settled.wakePolicy === 'never') {
    return { shouldWake: false };
  }
  if (settled.wakePolicy === 'on_error_or_wave_idle') {
    const remainingInWave = scopedWaveJobs.filter((j) => ACTIVE_WAVE_STATUSES.has(j.status)).length;
    if (remainingInWave > 0) return { shouldWake: false };
    if (settled.waveId) {
      return {
        shouldWake: true,
        promptText: buildWaveSettledWakePrompt(
          settled.waveId,
          scopedWaveJobs,
          touchedFilesByJobId,
          input.autonomyPolicy ?? 'autonomous_tactical',
        ),
        clearWaveJobIds: scopedWaveJobs.map((j) => j.id),
      };
    }
  }
  if (alreadyReplied) return { shouldWake: false };
  return { shouldWake: true, promptText: buildEnrichedJobSettledWakePrompt(settled, remainingActiveJobs) };
}

export type PartnerPromptAssembler = (input: {
  conversationId: string;
  threadId: string | null;
  partnerId: string;
  harness: HarnessId;
  basePrompt: string;
}) => { promptText: string; forceFresh?: boolean };

export function buildPartnerScopeDispatchInput(params: {
  assembler: PartnerPromptAssembler | undefined;
  conversationId: string;
  threadId: string | null;
  partnerId: string;
  harness: HarnessId;
  cwd: string;
  basePrompt: string;
  callerId: string;
  callerKind: 'lead' | 'root_worker';
  targetIsLead: boolean;
}): DispatchScopeInput {
  const assembled = params.assembler
    ? params.assembler({
        conversationId: params.conversationId,
        threadId: params.threadId,
        partnerId: params.partnerId,
        harness: params.harness,
        basePrompt: params.basePrompt,
      })
    : { promptText: params.basePrompt };
  return {
    conversationId: params.conversationId,
    threadId: params.threadId,
    partnerId: params.partnerId,
    harness: params.harness,
    cwd: params.cwd,
    promptText: assembled.promptText,
    rawPromptText: params.basePrompt,
    ...(assembled.forceFresh ? { forceFresh: true } : {}),
    deliveryMode: 'queue',
    provenance: { callerId: params.callerId, callerKind: params.callerKind, attested: true },
    targetIsLead: params.targetIsLead,
  };
}
