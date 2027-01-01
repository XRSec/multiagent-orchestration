/**
 * Purpose: Pure helper routines for BlackboardCoordinator (active S/U digest collection, touched-file extraction, and Beat 1 async backfill).
 * Context: Keeps blackboard-coordinator.ts strictly <= 500 lines and all functions <= 50 lines.
 * Exports/Usage: Export extractTouchedFiles, collectActiveGroupDigestHints, and runBeat1WithAsyncBackfill.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), ../blackboard/index.ts, ../blackboard/companion-distiller.ts.
 */
import { detectExternalTaintFromTurn, filterTaintedDigestPatches } from './blackboard-taint-guard.ts';
import { threadScopeKey } from '../blackboard/thread-scope-helpers.ts';
import { EPOCH_TAIL_VERBATIM_TURNS, type CompanionBriefResult, type CompanionDistillerService } from '../blackboard/companion-distiller.ts';
import {
  formatGroupRoster,
  resolveGatedRosterBlock,
  type GroupRosterActiveTurn,
  type GroupRosterMemberInfo,
} from '../blackboard/group-roster-formatter.ts';
import type { GroupWorkflowStore } from '../blackboard/group-workflow-store.ts';
import {
  EPOCH_HANDOFF_MAX_L2_MILESTONES,
  EPOCH_HANDOFF_MAX_MANAGED_RUNS,
  buildEpochHandoffPacket,
  type EpochHandoffMeta,
  type EpochHandoffPacket,
} from '../blackboard/handoff-packet.ts';
import { appendScopedPartnerMemoryTail, recordPostTurnEntry, type GroupAffairsStore, type GroupBlackboardStore, type PartnerMemoryStore } from '../blackboard/index.ts';
import { appendGroupRoleCharterPrompt } from './group-autonomy-charter.ts';
import type { DigestPatch, PartnerGroupCursorRecord } from '../blackboard/types.ts';
import type {
  ConversationBlackboardSnapshot,
  ConversationRecord,
  CreateBlackboardDigestInput,
  DispatchJobRecord,
  ManagedHarnessRunRecord,
  PatchBlackboardDigestInput,
} from '../contracts.ts';
import type { DaemonSqliteStore } from '../db/sqlite-store.ts';
import type { ActiveTurnTracker } from './turn-trajectory.ts';

const MAX_PROMPT_ACTIVE_DIGESTS = 10;
const MAX_DIGEST_HINT_CHARS = 180;
const MAX_PROMPT_ACTIVE_AFFAIRS = 12;
const MAX_AFFAIR_HINT_CHARS = 160;
const MAX_TOUCHED_FILES = 32;
const MAX_SUBAGENT_WALK_DEPTH = 4;
const FILE_PATH_ARG_KEYS = ['Path', 'AbsolutePath', 'targetPath', 'path', 'file', 'file_path', 'TargetFile'] as const;
const READ_ONLY_TOOL_RE = /^(?:read_file|view_file|view_file_outline|view_code_item|list_dir|grep_search|find_by_name|glob|grep|ls|cat)$/i;
const MUTATING_TOOL_RE = /(?:^|_|-)(?:write|edit|patch|create|replace|delete|remove|rename|move|insert|append)(?:_|-|$)|^write_to_file$|^apply_patch$|^replace_file_content$|^multi_replace_file_content$|^notebookedit$/i;

interface ToolCallLike {
  readonly toolName?: unknown;
  readonly canonicalName?: unknown;
  readonly name?: unknown;
  readonly arguments?: Record<string, unknown>;
  readonly subagent?: { readonly toolCalls?: readonly unknown[] };
}

function readToolCallName(call: ToolCallLike): string {
  const raw = call.toolName ?? call.canonicalName ?? call.name;
  return typeof raw === 'string' ? raw.trim().toLowerCase() : '';
}

export function isMutatingFileToolCall(call: unknown): boolean {
  if (!call || typeof call !== 'object') return false;
  const name = readToolCallName(call as ToolCallLike);
  if (!name || READ_ONLY_TOOL_RE.test(name)) return false;
  return MUTATING_TOOL_RE.test(name);
}

export function extractToolCallFilePath(call: unknown): string | null {
  if (!call || typeof call !== 'object') return null;
  const args = (call as ToolCallLike).arguments;
  if (!args || typeof args !== 'object') return null;
  for (const key of FILE_PATH_ARG_KEYS) {
    const val = args[key];
    if (typeof val === 'string' && val.trim()) return val.trim();
  }
  return null;
}

function visitSingleToolCall(call: unknown, files: Set<string>, depth: number): void {
  if (!call || typeof call !== 'object') return;
  if (isMutatingFileToolCall(call)) {
    const filePath = extractToolCallFilePath(call);
    if (filePath) files.add(filePath);
  }
  const nested = (call as ToolCallLike).subagent?.toolCalls;
  if (Array.isArray(nested) && nested.length > 0) collectMutatingPaths(nested, files, depth + 1);
}

function collectMutatingPaths(calls: readonly unknown[], files: Set<string>, depth: number): void {
  if (depth > MAX_SUBAGENT_WALK_DEPTH || files.size >= MAX_TOUCHED_FILES) return;
  for (const call of calls) {
    visitSingleToolCall(call, files, depth);
    if (files.size >= MAX_TOUCHED_FILES) return;
  }
}

export function extractTouchedFiles(settled: ActiveTurnTracker | null): string[] {
  if (!settled) return [];
  const meta = settled.trajectory.buildMeta(new Date().toISOString());
  const toolCalls = Array.isArray(meta.trajectory.toolCalls) ? meta.trajectory.toolCalls : [];
  const files = new Set<string>();
  collectMutatingPaths(toolCalls, files, 0);
  return Array.from(files).slice(0, MAX_TOUCHED_FILES);
}

export function collectActiveAffairHints(
  affairsStore: GroupAffairsStore | undefined,
  conversationId: string,
  limit = MAX_PROMPT_ACTIVE_AFFAIRS,
): string[] {
  if (!affairsStore) return [];
  const snap = affairsStore.listAffairs(conversationId);
  const ordered = [...snap.inProgress, ...snap.awaitingVerify, ...snap.todo];
  return ordered.slice(0, Math.max(1, limit)).map((a) => {
    const meta = [a.owner ? `owner=${a.owner}` : '', a.verdict !== 'pending' ? `verdict=${a.verdict}` : ''].filter(Boolean).join(', ');
    const line = `${a.affairKey} [${a.status}${meta ? `; ${meta}` : ''}] ${a.title.replace(/\s+/g, ' ').trim()}`;
    return line.slice(0, MAX_AFFAIR_HINT_CHARS);
  });
}

export function collectActiveGroupDigestHints(
  blackboard: GroupBlackboardStore,
  conversationId: string,
  limit = MAX_PROMPT_ACTIVE_DIGESTS,
): string[] {
  const groupDigests = blackboard
    .listDigests({ scopeType: 'group', conversationId, status: 'active' })
    .filter((d) => /^[SUW]-/.test(d.keyId));
  const workspaceDigests = blackboard.listDigests({ scopeType: 'workspace', conversationId, status: 'active' });
  const combined = [...workspaceDigests, ...groupDigests];
  if (combined.length === 0) return [];
  const latest = combined
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || b.keyId.localeCompare(a.keyId))
    .slice(0, Math.max(1, limit))
    .sort((a, b) => a.keyId.localeCompare(b.keyId));
  return latest.map((d) => `${d.keyId}: ${d.content.replace(/\s+/g, ' ').trim().slice(0, MAX_DIGEST_HINT_CHARS)}`);
}

export function buildCreateDigestPatch(input: CreateBlackboardDigestInput): DigestPatch {
  return {
    op: 'ADD',
    scopeType: input.scopeType,
    ...(input.prefix ? { prefix: input.prefix } : {}),
    ...(input.keyId ? { keyId: input.keyId } : {}),
    ...(input.workspaceRoot ? { workspaceRoot: input.workspaceRoot } : {}),
    content: input.content,
  };
}

export function buildMutateDigestPatch(input: PatchBlackboardDigestInput): DigestPatch {
  if (input.op === 'REVOKE') {
    return {
      op: 'REVOKE',
      targetKeyId: input.keyId,
      ...(input.scopeType ? { scopeType: input.scopeType } : {}),
      ...(input.workspaceRoot ? { workspaceRoot: input.workspaceRoot } : {}),
    };
  }
  return {
    op: 'SUPERSEDE',
    targetKeyId: input.keyId,
    content: input.content ?? '',
    ...(input.scopeType ? { scopeType: input.scopeType } : {}),
    ...(input.newKeyId ? { newKeyId: input.newKeyId } : {}),
    ...(input.workspaceRoot ? { workspaceRoot: input.workspaceRoot } : {}),
  };
}

export function isEpochHydrationNeeded(
  cursor: PartnerGroupCursorRecord | undefined,
  groupEpoch: number,
  forceFresh?: boolean,
): boolean {
  if (forceFresh || !cursor) return true;
  return cursor.leaseEpoch < groupEpoch || cursor.estimatedTokens === 0;
}

function persistUserBeat1Entry(
  blackboard: GroupBlackboardStore,
  conversation: ConversationRecord,
  userText: string,
  brief: CompanionBriefResult,
  rawMessageId?: string, threadId?: string | null,
): void {
  try {
    recordPostTurnEntry(blackboard, {
      conversationId: conversation.id, threadId,
      actorId: 'user',
      cwd: conversation.cwd,
      summary: brief.fact,
      fact: brief.fact,
      inferredIntent: brief.inferredIntent,
      rawMessageId,
      rawBytes: Buffer.byteLength(userText, 'utf8'),
    });
  } catch {
    // Non-fatal if store closed before late Beat 1 completion.
  }
}

export async function runBeat1WithAsyncBackfill(input: {
  readonly threadId?: string | null;
  readonly distiller: CompanionDistillerService;
  readonly blackboard: GroupBlackboardStore;
  readonly pendingTurnUserTexts: Map<string, string>;
  readonly conversation: ConversationRecord;
  readonly userText: string;
  readonly rawMessageId?: string;
  readonly sessionRole: string;
  readonly distillMode: 'auto' | 'off';
  readonly peerIndexHint?: string;
  readonly knownPartnerIds: readonly string[];
  readonly mentions: readonly string[];
}): Promise<CompanionBriefResult | null> {
  const activeDigests = collectActiveGroupDigestHints(input.blackboard, input.conversation.id);
  const key = threadScopeKey(input.conversation.id, input.threadId);
  const brief = await input.distiller.runBeat1PreTurn({
    conversationId: input.conversation.id, threadId: input.threadId,
    userText: input.userText,
    rawMessageId: input.rawMessageId,
    sessionRole: input.sessionRole,
    distillMode: input.distillMode,
    peerIndexHint: input.peerIndexHint,
    activeDigests,
    knownPartnerIds: input.knownPartnerIds,
    mentions: input.mentions,
    onLateResult: (lateBrief) => {
      if (input.pendingTurnUserTexts.get(key) === input.userText) {
        input.pendingTurnUserTexts.delete(key);
      }
      persistUserBeat1Entry(input.blackboard, input.conversation, input.userText, lateBrief, input.rawMessageId, input.threadId);
    },
  });
  if (brief) {
    input.pendingTurnUserTexts.delete(key);
    persistUserBeat1Entry(input.blackboard, input.conversation, input.userText, brief, input.rawMessageId, input.threadId);
  }
  return brief;
}

const HANDOFF_RECENT_RUN_WINDOW_MS = 30 * 60 * 1000;

function formatHandoffManagedRuns(
  runs: readonly ManagedHarnessRunRecord[] | undefined,
  threadId: string | null | undefined,
  nowMs: number,
): string[] {
  if (!runs?.length) return [];
  const normThread = threadId?.trim() || null;
  const relevant = runs.filter((run) => {
    if ((run.parentThreadId ?? null) !== normThread) return false;
    if (run.status === 'running') return true;
    const updatedMs = Date.parse(run.updatedAt || run.completedAt || '');
    return Number.isFinite(updatedMs) && nowMs - updatedMs <= HANDOFF_RECENT_RUN_WINDOW_MS;
  });
  relevant.sort((a, b) => {
    const rankA = a.status === 'running' ? 0 : 1;
    const rankB = b.status === 'running' ? 0 : 1;
    return rankA - rankB || b.updatedAt.localeCompare(a.updatedAt);
  });
  return relevant.slice(0, EPOCH_HANDOFF_MAX_MANAGED_RUNS).map((run) => {
    const title = run.title.replace(/\s+/g, ' ').trim().slice(0, 80);
    return `[${run.status}] ${run.role} (${run.harness}/${run.resolvedModel}) runId=${run.runId}: ${title}`;
  });
}

export function buildCoordinatorHandoffPacket(input: {
  readonly threadId?: string | null;
  readonly blackboard: GroupBlackboardStore;
  readonly affairsStore?: GroupAffairsStore;
  readonly workflowStore?: GroupWorkflowStore;
  readonly conversationId: string;
  readonly epochNo: number;
  readonly nowMs?: number;
  readonly handoffMeta?: EpochHandoffMeta;
  readonly managedRuns?: readonly ManagedHarnessRunRecord[];
}): EpochHandoffPacket {
  const nowMs = input.nowMs ?? Date.now();
  const digests = [
    ...input.blackboard.listDigests({ scopeType: 'global', status: 'active' }),
    ...input.blackboard.listDigests({ scopeType: 'workspace', conversationId: input.conversationId, status: 'active' }),
    ...input.blackboard.listDigests({ scopeType: 'group', conversationId: input.conversationId, status: 'active' }),
  ];
  const entries = input.blackboard.listEntries(input.conversationId, { threadId: input.threadId,
    archived: false,
    limit: EPOCH_HANDOFF_MAX_L2_MILESTONES,
    order: 'desc',
  }).reverse();
  const recentTurns = input.blackboard.listRecentRawMessages(input.conversationId, EPOCH_TAIL_VERBATIM_TURNS, input.threadId).map((m) => ({
    role: m.senderKind, actor: m.senderId, content: m.content, rawMessageId: m.id,
  }));
  const activeManagedRuns = formatHandoffManagedRuns(input.managedRuns, input.threadId, nowMs);
  return buildEpochHandoffPacket({
    epochNo: input.epochNo,
    nowMs,
    ...(input.handoffMeta ? { handoffMeta: input.handoffMeta } : {}),
    digests,
    entries, threadId: input.threadId,
    fileEntries: input.threadId ? input.blackboard.listEntries(input.conversationId, {
      threadId: input.threadId, ownOnly: true, archived: false, order: 'desc', limit: EPOCH_HANDOFF_MAX_L2_MILESTONES,
    }) : entries,
    recentTurns,
    tailTurnsLimit: EPOCH_TAIL_VERBATIM_TURNS,
    affairs: input.affairsStore?.listAffairs(input.conversationId),
    workflow: input.workflowStore?.getWorkflowSnapshot(input.conversationId),
    ...(activeManagedRuns.length > 0 ? { activeManagedRuns } : {}),
  });
}

export function buildConversationBlackboardSnapshot(
  blackboard: GroupBlackboardStore,
  conversationId: string,
): ConversationBlackboardSnapshot {
  const unarchived = blackboard.listEntries(conversationId, { archived: false, order: 'asc' });
  return {
    conversationId,
    leaseEpoch: blackboard.getGroupLeaseEpoch(conversationId),
    unarchivedCount: unarchived.length,
    digests: {
      global: blackboard.listDigests({ scopeType: 'global', status: 'active' }),
      workspace: blackboard.listDigests({ scopeType: 'workspace', conversationId, status: 'active' }),
      group: blackboard.listDigests({ scopeType: 'group', conversationId, status: 'active' }),
    },
    entries: unarchived,
    cursors: blackboard.listCursors(conversationId),
  };
}

export function resolveCoordinatorRosterBlock(input: {
  readonly threadId?: string | null;
  readonly store: DaemonSqliteStore;
  readonly conversationId: string;
  readonly partnerId: string;
  readonly mode: 'delta' | 'snapshot';
  readonly fingerprints: Map<string, string>;
  readonly getPartnerDelegates?: (partnerId: string) => readonly string[] | undefined;
  readonly getDispatchJobs?: (conversationId: string) => readonly DispatchJobRecord[];
  readonly getActiveTurns?: (conversationId: string) => readonly GroupRosterActiveTurn[];
}): string | undefined {
  const conv = input.store.getConversation(input.conversationId);
  if (!conv) return undefined;
  const members: GroupRosterMemberInfo[] = conv.members.map((m) => {
    const reg = input.store.getPartner(m.partnerId);
    const delegatesTo = resolveRosterDelegates(reg?.delegatesTo, input.getPartnerDelegates, m.partnerId);
    return {
      partnerId: m.partnerId,
      role: m.role,
      name: reg?.name ?? m.partnerId,
      description: reg?.description,
      skills: reg?.skills ?? [],
      mcpServers: reg?.mcpServers ?? [],
      ...(delegatesTo ? { delegatesTo } : {}),
    };
  });
  const formatted = formatGroupRoster({
    conversationKind: conv.kind,
    members,
    jobs: input.getDispatchJobs?.(input.conversationId),
    activeTurns: input.getActiveTurns?.(input.conversationId),
  });
  return resolveGatedRosterBlock({
    fingerprints: input.fingerprints,
    conversationId: threadScopeKey(input.conversationId, input.threadId),
    partnerId: input.partnerId,
    mode: input.mode,
    formatted,
  });
}

export const HARNESS_SWITCH_DRAIN_TIMEOUT_MS = 3_000;

export async function awaitWithFailOpenTimeout(work: Promise<void>, timeoutMs: number): Promise<boolean> {
  work.catch(() => {});
  if (timeoutMs <= 0) return false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), timeoutMs);
  });
  try {
    return await Promise.race([work.then(() => true, () => false), timeout]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export function recordDeterministicTurnEntry(input: {
  readonly threadId?: string | null;
  readonly blackboard: GroupBlackboardStore;
  readonly conversationId: string;
  readonly partnerId: string;
  readonly settled: ActiveTurnTracker | null;
  readonly managedFiles: readonly string[];
  readonly replyText: string;
  readonly suppressedNoReply: boolean;
  readonly cwd?: string;
  readonly contextTokens: number;
  readonly deltaEstimate: number;
}): void {
  const rawBytes = Buffer.byteLength(input.replyText, 'utf8');
  const touchedFiles = Array.from(new Set([...extractTouchedFiles(input.settled), ...input.managedFiles])).slice(0, MAX_TOUCHED_FILES);
  const summary = input.suppressedNoReply ? 'NO_REPLY (silent turn)' : input.replyText.replace(/\s+/g, ' ').trim().slice(0, 200);
  recordPostTurnEntry(input.blackboard, {
    conversationId: input.conversationId, threadId: input.threadId, actorId: input.partnerId, summary, cwd: input.cwd ?? null,
    rawMessageId: input.settled?.turnId, rawBytes, touchedFiles,
    updateCursorPartnerId: input.partnerId, contextTokens: input.contextTokens, deltaTokensEstimate: input.deltaEstimate,
  });
}

export function mirrorSourceSessionTurnToParentGroup(input: {
  readonly threadId?: string | null;
  readonly store: DaemonSqliteStore;
  readonly blackboard: GroupBlackboardStore;
  readonly conv: ConversationRecord | undefined;
  readonly conversationId: string;
  readonly partnerId: string;
  readonly settled: ActiveTurnTracker | null;
  readonly replyText: string;
  readonly suppressedNoReply: boolean;
  readonly contextTokens: number;
  readonly deltaEstimate: number;
}): void {
  const rawSourceGroupId = input.conv?.meta?.sourceGroupId;
  const sourceGroupId = typeof rawSourceGroupId === 'string' ? rawSourceGroupId.trim() : '';
  if (!sourceGroupId || sourceGroupId === input.conversationId) return;
  const sourceGroup = input.store.getConversation(sourceGroupId);
  if (!sourceGroup) return;
  recordDeterministicTurnEntry({
    blackboard: input.blackboard,
    conversationId: sourceGroupId, threadId: input.threadId,
    partnerId: input.partnerId,
    settled: input.settled,
    managedFiles: [],
    replyText: input.replyText,
    suppressedNoReply: input.suppressedNoReply,
    cwd: sourceGroup.cwd,
    contextTokens: input.contextTokens,
    deltaEstimate: input.deltaEstimate,
  });
}

function resolveRosterDelegates(configured: readonly string[] | undefined,
  fallback: ((id: string) => readonly string[] | undefined) | undefined, partnerId: string) {
  return configured ?? fallback?.(partnerId);
}

export function applyMainDigestPatches(store: GroupBlackboardStore,
  input: { conversationId: string; threadId?: string | null; settled: ActiveTurnTracker | null },
  payload: import('../blackboard/companion-distiller.ts').Beat2DistilledPayload) {
  if (input.threadId?.trim() || !payload.digestPatches?.length) return;
  const { allowed } = filterTaintedDigestPatches(payload.digestPatches, detectExternalTaintFromTurn(input.settled));
  if (allowed.length) try { store.applyDigestPatches(input.conversationId, allowed); } catch { /* Non-fatal. */ }
}

export function finalizeCoordinatorOutboundPrompt(input: {
  readonly prompt: string;
  readonly store: DaemonSqliteStore;
  readonly memoryStore: PartnerMemoryStore;
  readonly conversationId: string;
  readonly partnerId: string;
}): string {
  const chartered = appendGroupRoleCharterPrompt({
    store: input.store, conversationId: input.conversationId, partnerId: input.partnerId, prompt: input.prompt,
  });
  return appendScopedPartnerMemoryTail({
    prompt: chartered, store: input.store, memoryStore: input.memoryStore, conversationId: input.conversationId, partnerId: input.partnerId,
  });
}
