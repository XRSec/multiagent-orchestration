/**
 * Purpose: Cross-conversation field-filtered blackboard read (`board_read`) and affairs patching (`board_affairs_patch`) tools for codemode.
 * Context: Implements T34 Pillar 2 read/affairs contracts, dot-path projection fallback, and mbot-control cross-conversation guardrails.
 * Exports/Usage: Export T34 board read/affairs types, projectBoardPayload, applyInMemoryAffairPatches, getInMemoryAffairsSnapshot, and createBoardReadAndAffairsTools.
 * Prerequisites: Node >= 22.18.0 (node:crypto, erasableSyntaxOnly & verbatimModuleSyntax TS).
 */
import path from 'node:path';
import {
  applyInMemoryAffairPatches,
  getInMemoryAffairsSnapshot,
  patchAffairsWithNonConflictingRetry,
} from './board-patch-retry.ts';
import { assertPlainObjectInput, guardBoardAffairsPatchInput } from './input-guards.ts';

export { applyInMemoryAffairPatches, getInMemoryAffairsSnapshot };

export const BOARD_CROSS_CWD_FORBIDDEN_CODE = '[BOARD_CROSS_CWD_FORBIDDEN]';

export type BoardProjectionPreset = 'compact' | 'affairs_only' | 'worker_brief' | 'verifier_audit' | 'distiller' | 'full';
export type BoardAffairStatus = 'todo' | 'in_progress' | 'awaiting_verify' | 'done' | 'dropped';
export type BoardAffairAction = 'ADD' | 'UPDATE' | 'DONE' | 'DROP';
export type BoardAffairVerdict = 'pending' | 'passed' | 'failed';
export type BoardAffairActorRole = 'companion' | 'lead' | 'worker' | 'verifier' | 'admin';

export interface BoardAffairDeliverable {
  readonly actorId: string; readonly runId?: string; readonly summary: string;
  readonly files: readonly string[]; readonly checks: readonly string[];
  readonly unresolvedRisks?: readonly string[]; readonly recordedAt: string;
}

export interface BoardAffairDeliverableInput {
  readonly actorId?: string; readonly runId?: string; readonly summary: string;
  readonly files?: readonly string[]; readonly checks?: readonly string[];
  readonly unresolvedRisks?: readonly string[]; readonly recordedAt?: string;
}

export interface BoardAffairEvidence {
  readonly verifierId: string; readonly verdict: 'passed' | 'failed'; readonly summary: string;
  readonly checks: readonly string[]; readonly failedCriteria?: readonly string[]; readonly recordedAt: string;
}

export interface BoardAffairEvidenceInput {
  readonly verifierId?: string; readonly verdict: 'passed' | 'failed'; readonly summary: string;
  readonly checks?: readonly string[]; readonly failedCriteria?: readonly string[]; readonly recordedAt?: string;
}

export interface BoardReadAccessContext {
  readonly currentConversationId?: string; readonly currentCwd?: string;
  readonly isMbotControlAuthorized?: boolean;
  readonly resolveConversationCwd?: (conversationId: string) => Promise<string | null> | string | null;
}

export interface CreateBoardToolsOptions extends BoardReadAccessContext {
  readonly isCrossConvAuthorized?: boolean; readonly accessContext?: BoardReadAccessContext;
}

export interface BoardReadInput {
  conversationId?: string; cwd?: string; fields?: readonly string[];
  excludeFields?: readonly string[]; preset?: BoardProjectionPreset; entryLimit?: number;
}

export interface BoardAffairPatchInput {
  action: BoardAffairAction; affairKey?: string; status?: BoardAffairStatus; title?: string;
  outcome?: string | null; owner?: string | null; assignee?: string | null;
  workflowRunId?: string | null; stage?: string | null; dependsOn?: readonly string[];
  fromEntries?: readonly string[]; files?: readonly string[]; expectedRevision?: number;
  actorRole?: BoardAffairActorRole; verdict?: BoardAffairVerdict;
  deliverable?: BoardAffairDeliverableInput; evidence?: BoardAffairEvidenceInput;
}

export interface BoardAffairsPatchCallInput { conversationId?: string; patches: readonly BoardAffairPatchInput[] }

export interface BoardReadCapabilities extends BoardReadAccessContext {
  readFiltered?: (input: BoardReadInput & { defaultConversationId: string }) => Promise<Record<string, unknown>> | Record<string, unknown>;
  patchAffairs?: (conversationId: string, patches: readonly BoardAffairPatchInput[]) => Promise<{ affairs: Record<string, unknown>; applied: number }> | { affairs: Record<string, unknown>; applied: number };
}

export interface CodemodeBoardReadTools {
  board_read?(input?: BoardReadInput): Promise<Record<string, unknown>>;
  board_affairs_patch?(input: BoardAffairsPatchCallInput): Promise<{ affairs: Record<string, unknown>; applied: number }>;
}

export interface BoardReadReaderLike extends BoardReadCapabilities {
  page(input: { conversationId: string; beforeSeq?: number; limit?: number; includeArchived?: boolean }): Promise<{ entries: unknown[] }>;
  listDigests?(input: { conversationId: string; workspaceRoot?: string }): Promise<{ digests: unknown[] }>;
}

export interface InMemoryAffairRecord {
  readonly id: string; readonly conversationId: string; readonly affairKey: string; readonly status: BoardAffairStatus;
  readonly title: string; readonly outcome: string | null; readonly owner: string | null; readonly assignee: string | null;
  readonly workflowRunId: string | null; readonly stage: string | null; readonly dependsOn: readonly string[];
  readonly fromEntries: readonly string[]; readonly files: readonly string[]; readonly verdict: BoardAffairVerdict;
  readonly revision: number; readonly deliverables: readonly BoardAffairDeliverable[];
  readonly evidence: readonly BoardAffairEvidence[]; readonly updatedAt: string; readonly createdAt: string;
}

const UNSAFE_SEGMENTS = new Set(['__proto__', 'constructor', 'prototype']);
const VALID_ACTIONS = new Set<BoardAffairAction>(['ADD', 'UPDATE', 'DONE', 'DROP']);
const MAX_PATCH_BATCH = 12;
const PRESET_PATHS: Readonly<Record<Exclude<BoardProjectionPreset, 'full'>, readonly string[]>> = {
  // Lean contract aligned with blackboard-projection.ts: active buckets only (pass fields: ['affairs.done'] or preset: 'full' for done/dropped history).
  affairs_only: ['conversationId', 'leaseEpoch', 'boardRevision', 'updatedAt', 'affairs.inProgress', 'affairs.awaitingVerify', 'affairs.todo', 'workflow.activeRun'],
  worker_brief: ['conversationId', 'digests.workspace', 'affairs.inProgress', 'entries.entrySeq', 'entries.topic', 'entries.affairId', 'entries.companionUnderstanding', 'entries.touchedFiles'],
  verifier_audit: ['conversationId', 'digests.workspace', 'affairs.inProgress', 'affairs.awaitingVerify', 'entries.entrySeq', 'entries.topic', 'entries.affairId', 'entries.userRequest', 'entries.touchedFiles'],
  compact: ['conversationId', 'leaseEpoch', 'boardRevision', 'updatedAt', 'digests', 'affairs.inProgress', 'affairs.awaitingVerify', 'affairs.todo', 'workflow.activeRun', 'entries.entrySeq', 'entries.actorId', 'entries.topic', 'entries.summary', 'entries.affairId', 'entries.createdAt'],
  distiller: ['conversationId', 'leaseEpoch', 'boardRevision', 'digests', 'affairs.inProgress', 'affairs.awaitingVerify', 'affairs.todo', 'entries.entrySeq', 'entries.actorId', 'entries.topic', 'entries.summary', 'entries.fact', 'entries.inferredIntent', 'entries.affairId'],
};

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseDotPath(raw: string): readonly string[] | undefined {
  const parts = raw.split('.').map((p) => p.trim()).filter((p) => p.length > 0);
  return parts.length === 0 || parts.some((p) => UNSAFE_SEGMENTS.has(p)) ? undefined : parts;
}

function fallbackRecord(dst: unknown): Record<string, unknown> | undefined {
  return isPlainRecord(dst) ? dst : undefined;
}

function pickArrayInto(src: readonly unknown[], dst: unknown, segs: readonly string[], idx: number): unknown[] {
  const prev = Array.isArray(dst) ? dst : [];
  return src.map((item, i) => {
    if (!isPlainRecord(item)) return prev[i] ?? item;
    return pickInto(item, prev[i], segs, idx) ?? prev[i] ?? {};
  });
}

function pickInto(src: unknown, dst: unknown, segs: readonly string[], idx: number): unknown {
  if (idx >= segs.length) return src;
  if (Array.isArray(src)) return pickArrayInto(src, dst, segs, idx);
  if (!isPlainRecord(src)) return dst;
  const seg = segs[idx]!;
  if (!Object.hasOwn(src, seg) || src[seg] === undefined) return fallbackRecord(dst);
  const out: Record<string, unknown> = isPlainRecord(dst) ? { ...dst } : {};
  if (idx === segs.length - 1) { out[seg] = src[seg]; return out; }
  const child = pickInto(src[seg], out[seg], segs, idx + 1);
  if (child === undefined) return fallbackRecord(dst);
  out[seg] = child;
  return out;
}

function omitPath(value: unknown, segs: readonly string[], idx: number): unknown {
  if (idx >= segs.length) return value;
  if (Array.isArray(value)) return value.map((item) => omitPath(item, segs, idx));
  if (!isPlainRecord(value)) return value;
  const seg = segs[idx]!;
  if (!Object.hasOwn(value, seg)) return value;
  if (idx === segs.length - 1) { const copy = { ...value }; delete copy[seg]; return copy; }
  const next = omitPath(value[seg], segs, idx + 1);
  return next === value[seg] ? value : { ...value, [seg]: next };
}

export function mapInMemoryEntry(entry: Record<string, unknown>): Record<string, unknown> {
  const payload = isPlainRecord(entry.payload) ? entry.payload : undefined;
  const out: Record<string, unknown> = { ...entry, entrySeq: entry.seq, actorId: entry.authorId };
  for (const key of ['userRequest', 'companionUnderstanding', 'botReply', 'workflow', 'touchedFiles'] as const) {
    if (out[key] === undefined && payload?.[key] !== undefined) out[key] = payload[key];
  }
  if (out.topic === undefined && payload?.topic !== undefined) out.topic = payload.topic;
  return out;
}

function resolveIncludePaths(options?: Pick<BoardReadInput, 'fields' | 'preset'>): readonly string[] | undefined {
  if (options?.fields?.length) return options.fields;
  if (options?.preset && options.preset !== 'full') return PRESET_PATHS[options.preset];
  return undefined;
}

function applyProjectionPaths(
  initial: Record<string, unknown>,
  paths: readonly string[] | undefined,
  step: (acc: Record<string, unknown>, segs: readonly string[]) => unknown,
): Record<string, unknown> {
  let result = initial;
  for (const raw of paths ?? []) {
    const segs = parseDotPath(raw);
    const updated = segs ? step(result, segs) : undefined;
    if (isPlainRecord(updated)) result = updated;
  }
  return result;
}

export function projectBoardPayload(
  payload: Record<string, unknown>,
  options?: Pick<BoardReadInput, 'fields' | 'excludeFields' | 'preset'>,
): Record<string, unknown> {
  const include = resolveIncludePaths(options);
  const included = applyProjectionPaths(include ? {} : { ...payload }, include, (acc, segs) => pickInto(payload, acc, segs, 0));
  return applyProjectionPaths(included, options?.excludeFields, (acc, segs) => omitPath(acc, segs, 0));
}

function validateAffairPatches(patches: unknown): readonly BoardAffairPatchInput[] {
  if (!Array.isArray(patches) || patches.length === 0 || patches.length > MAX_PATCH_BATCH) {
    throw new Error(`board_affairs_patch requires a non-empty "patches" array (<= ${MAX_PATCH_BATCH}).`);
  }
  for (const patch of patches) {
    if (!isPlainRecord(patch) || !VALID_ACTIONS.has(patch.action as BoardAffairAction)) {
      throw new Error('Each affair patch must specify action: ADD, UPDATE, DONE, or DROP.');
    }
  }
  return patches as readonly BoardAffairPatchInput[];
}

interface ResolvedReadAccess {
  readonly guardActive: boolean;
  readonly selfConvId: string;
  readonly currentCwd: string | null;
  readonly isAuthorized: boolean;
  readonly resolveCwd?: (id: string) => Promise<string | null> | string | null;
}

function firstDefined<T>(a: T | undefined, b: T | undefined, c: T | undefined): T | undefined {
  return a !== undefined ? a : (b !== undefined ? b : c);
}

function normalizeCwdString(raw: unknown): string | null {
  return typeof raw === 'string' && raw.trim() ? path.resolve(raw.trim()) : null;
}

function resolveReadAccess(conversationId: string, blackboard: BoardReadReaderLike, options?: CreateBoardToolsOptions): ResolvedReadAccess {
  const ac = options?.accessContext;
  const currentConvId = firstDefined(ac?.currentConversationId, options?.currentConversationId, blackboard.currentConversationId);
  const resolveCwd = firstDefined(ac?.resolveConversationCwd, options?.resolveConversationCwd, blackboard.resolveConversationCwd);
  const rawCwd = firstDefined(ac?.currentCwd, options?.currentCwd, blackboard.currentCwd);
  const explicitAuth = firstDefined(ac?.isMbotControlAuthorized, options?.isMbotControlAuthorized, blackboard.isMbotControlAuthorized);
  const isAuthorized = firstDefined(options?.isCrossConvAuthorized, explicitAuth, false) ?? false;
  return {
    guardActive: Boolean(currentConvId?.trim() || resolveCwd),
    selfConvId: currentConvId?.trim() || conversationId,
    currentCwd: normalizeCwdString(rawCwd),
    isAuthorized,
    resolveCwd,
  };
}

async function lookupTargetCwd(access: ResolvedReadAccess, blackboard: BoardReadReaderLike, targetId: string, fallback?: unknown): Promise<unknown> {
  const fromResolver = await access.resolveCwd?.(targetId);
  if (typeof fromResolver === 'string' && fromResolver.trim()) return fromResolver;
  const inMem = (blackboard as { getConversationCwd?: (id: string) => string | null }).getConversationCwd?.(targetId);
  return typeof inMem === 'string' && inMem.trim() ? inMem : fallback;
}

function assertCrossCwdReadAllowed(access: ResolvedReadAccess, targetConvId: string, targetCwdRaw: unknown): void {
  if (!access.guardActive || access.isAuthorized || targetConvId === access.selfConvId) return;
  const resolved = normalizeCwdString(targetCwdRaw);
  if (!resolved && !access.resolveCwd) return;
  if (access.currentCwd && resolved === access.currentCwd) return;
  throw new Error(`${BOARD_CROSS_CWD_FORBIDDEN_CODE} Cross-cwd board_read requires @default or mbot-control authorization`);
}

async function enforcePreReadCwdGuard(access: ResolvedReadAccess, blackboard: BoardReadReaderLike, input: BoardReadInput): Promise<void> {
  if (!access.guardActive || access.isAuthorized) return;
  const requestedConvId = input.conversationId?.trim();
  if (requestedConvId && requestedConvId !== access.selfConvId) {
    const preCwd = await lookupTargetCwd(access, blackboard, requestedConvId, input.cwd);
    if (typeof preCwd === 'string' && preCwd.trim()) assertCrossCwdReadAllowed(access, requestedConvId, preCwd);
    return;
  }
  if (!requestedConvId && input.cwd?.trim()) {
    assertCrossCwdReadAllowed(access, '__cwd_query__', input.cwd);
  }
}

async function enforcePostReadCwdGuard(
  access: ResolvedReadAccess,
  blackboard: BoardReadReaderLike,
  input: BoardReadInput,
  targetConvId: string,
  result: Record<string, unknown>,
): Promise<void> {
  if (!access.guardActive || access.isAuthorized) return;
  const resConv = typeof result.conversationId === 'string' ? result.conversationId.trim() : '';
  const resolvedConvId = resConv || targetConvId;
  if (resolvedConvId === access.selfConvId) return;
  const requestedConvId = input.conversationId?.trim();
  const baseFallback = result.cwd ?? input.cwd;
  const fallback = requestedConvId ? await lookupTargetCwd(access, blackboard, requestedConvId, baseFallback) : baseFallback;
  assertCrossCwdReadAllowed(access, resolvedConvId, await lookupTargetCwd(access, blackboard, resolvedConvId, fallback));
}

async function executeBoardReadQuery(
  conversationId: string,
  targetConvId: string,
  blackboard: BoardReadReaderLike,
  input: BoardReadInput,
): Promise<Record<string, unknown>> {
  if (typeof blackboard.readFiltered === 'function') {
    return blackboard.readFiltered({ ...input, defaultConversationId: conversationId });
  }
  const limit = input.entryLimit && input.entryLimit > 0 ? Math.min(input.entryLimit, 100) : 20;
  const pageRes = await blackboard.page({ conversationId: targetConvId, limit });
  const digestsRes = typeof blackboard.listDigests === 'function'
    ? await blackboard.listDigests({ conversationId: targetConvId, ...(input.cwd ? { workspaceRoot: input.cwd } : {}) })
    : { digests: [] };
  return projectBoardPayload({
    conversationId: targetConvId, boardRevision: 0, digests: { group: digestsRes.digests },
    entries: pageRes.entries, affairs: { done: [], inProgress: [], awaitingVerify: [], todo: [] },
  }, input);
}

async function executeBoardRead(
  conversationId: string,
  blackboard: BoardReadReaderLike | undefined,
  options: CreateBoardToolsOptions | undefined,
  input: BoardReadInput,
): Promise<Record<string, unknown>> {
  assertPlainObjectInput('board_read', input, { allowUndefined: true });
  if (!blackboard) throw new Error('Group Blackboard reader is not configured for this session.');
  const access = resolveReadAccess(conversationId, blackboard, options);
  await enforcePreReadCwdGuard(access, blackboard, input);
  const targetConvId = input.conversationId?.trim() || conversationId;
  const result = await executeBoardReadQuery(conversationId, targetConvId, blackboard, input);
  await enforcePostReadCwdGuard(access, blackboard, input, targetConvId, result);
  return result;
}

async function executeBoardAffairsPatch(
  conversationId: string,
  blackboard: BoardReadReaderLike | undefined,
  options: CreateBoardToolsOptions | undefined,
  input: BoardAffairsPatchCallInput,
): Promise<{ affairs: Record<string, unknown>; applied: number }> {
  if (!blackboard) throw new Error('Group Blackboard reader is not configured for this session.');
  guardBoardAffairsPatchInput(input);
  const patches = validateAffairPatches(input?.patches);
  const targetConvId = input.conversationId?.trim() || conversationId;
  const fallbackAuth = firstDefined(options?.isMbotControlAuthorized, options?.accessContext?.isMbotControlAuthorized, blackboard.isMbotControlAuthorized);
  const crossConvAuthorized = options?.isCrossConvAuthorized ?? fallbackAuth;
  if (targetConvId !== conversationId && !crossConvAuthorized) {
    throw new Error('[MBOT_CONTROL_FORBIDDEN] Cross-conversation board_affairs_patch requires mbot-control authorization');
  }
  if (typeof blackboard.patchAffairs !== 'function') {
    throw new Error('Group Blackboard reader does not support "patchAffairs" in this session.');
  }
  return patchAffairsWithNonConflictingRetry(
    { readFiltered: blackboard.readFiltered?.bind(blackboard), patchAffairs: blackboard.patchAffairs.bind(blackboard) },
    targetConvId,
    patches,
  );
}

export function createBoardReadAndAffairsTools(
  conversationId: string, blackboard?: BoardReadReaderLike, options?: CreateBoardToolsOptions,
): Required<CodemodeBoardReadTools> {
  return {
    board_read(input = {}) { return executeBoardRead(conversationId, blackboard, options, input); },
    board_affairs_patch(input) { return executeBoardAffairsPatch(conversationId, blackboard, options, input); },
  };
}
