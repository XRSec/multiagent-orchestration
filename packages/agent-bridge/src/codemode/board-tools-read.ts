/**
 * Purpose: Cross-conversation field-filtered blackboard read (`board_read`) and affairs patching (`board_affairs_patch`) tools for codemode.
 * Context: Implements T34 Pillar 2 read/affairs contracts, dot-path projection fallback, and mbot-control cross-conversation guardrails.
 * Exports/Usage: Export T34 board read/affairs types, projectBoardPayload, applyInMemoryAffairPatches, getInMemoryAffairsSnapshot, and createBoardReadAndAffairsTools.
 * Prerequisites: Node >= 22.18.0 (node:crypto, erasableSyntaxOnly & verbatimModuleSyntax TS).
 */
import crypto from 'node:crypto';
import path from 'node:path';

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

export function getInMemoryAffairsSnapshot(
  store: ReadonlyMap<string, ReadonlyMap<string, InMemoryAffairRecord>>,
  conversationId: string,
): Record<string, InMemoryAffairRecord[]> {
  const records = [...(store.get(conversationId)?.values() ?? [])];
  return {
    done: records.filter((r) => r.status === 'done'),
    inProgress: records.filter((r) => r.status === 'in_progress'),
    awaitingVerify: records.filter((r) => r.status === 'awaiting_verify'),
    todo: records.filter((r) => r.status === 'todo'),
    dropped: records.filter((r) => r.status === 'dropped'),
  };
}

function resolveAffairStatus(patch: BoardAffairPatchInput, existing?: InMemoryAffairRecord): BoardAffairStatus {
  if (patch.action === 'DONE') return 'done';
  if (patch.action === 'DROP') return 'dropped';
  return patch.status ?? existing?.status ?? 'todo';
}

function pickPatchVal<T>(next: T | undefined, prev: T | undefined, fallback: T): T {
  return next !== undefined ? next : (prev !== undefined ? prev : fallback);
}

const LEAD_OWNED_FIELDS = ['status', 'stage', 'assignee', 'workflowRunId', 'verdict'] as const;

function assertRevisionMatch(key: string, patch: BoardAffairPatchInput, existing?: InMemoryAffairRecord): void {
  if (!existing || patch.expectedRevision === undefined) return;
  if (patch.expectedRevision !== existing.revision) {
    throw new Error(`[REVISION_CONFLICT] Affair "${key}" expected revision ${patch.expectedRevision}, actual ${existing.revision}`);
  }
}

function assertWorkerPatchAllowed(patch: BoardAffairPatchInput): void {
  if (patch.actorRole !== 'worker') return;
  if (patch.verdict === 'passed' || patch.status === 'done' || patch.action === 'DONE') {
    throw new Error('[AFFAIR_ROLE_FORBIDDEN] Worker cannot set status="done" or verdict="passed"');
  }
}

function touchesLeadOwnedField(patch: BoardAffairPatchInput): boolean {
  if (patch.action === 'DONE' || patch.action === 'DROP') return true;
  return LEAD_OWNED_FIELDS.some((field) => patch[field] !== undefined);
}

function assertCompanionPatchAllowed(patch: BoardAffairPatchInput, existing?: InMemoryAffairRecord): void {
  if (patch.actorRole !== 'companion') return;
  const active = existing?.status === 'in_progress' || existing?.status === 'awaiting_verify';
  if (active && touchesLeadOwnedField(patch)) {
    throw new Error('[AFFAIR_ROLE_FORBIDDEN] Companion cannot overwrite active Lead-owned affair fields');
  }
}

function assertAffairPatchAllowed(key: string, patch: BoardAffairPatchInput, existing?: InMemoryAffairRecord): void {
  assertRevisionMatch(key, patch, existing);
  assertWorkerPatchAllowed(patch);
  assertCompanionPatchAllowed(patch, existing);
}

function toDeliverableRecord(input: BoardAffairDeliverableInput, actorRole: BoardAffairActorRole | undefined, now: string): BoardAffairDeliverable {
  return {
    actorId: input.actorId?.trim() || actorRole || 'worker',
    ...(input.runId ? { runId: input.runId } : {}),
    summary: input.summary,
    files: [...(input.files ?? [])],
    checks: [...(input.checks ?? [])],
    ...(input.unresolvedRisks ? { unresolvedRisks: [...input.unresolvedRisks] } : {}),
    recordedAt: input.recordedAt ?? now,
  };
}

function toEvidenceRecord(input: BoardAffairEvidenceInput, actorRole: BoardAffairActorRole | undefined, now: string): BoardAffairEvidence {
  return {
    verifierId: input.verifierId?.trim() || actorRole || 'verifier',
    verdict: input.verdict,
    summary: input.summary,
    checks: [...(input.checks ?? [])],
    ...(input.failedCriteria ? { failedCriteria: [...input.failedCriteria] } : {}),
    recordedAt: input.recordedAt ?? now,
  };
}

function cloneArrayField<T>(next: readonly T[] | undefined, prev: readonly T[] | undefined): readonly T[] {
  return [...(next ?? prev ?? [])];
}

function resolveAffairTitle(patch: BoardAffairPatchInput, existing: InMemoryAffairRecord | undefined, key: string): string {
  const trimmed = patch.title?.trim();
  return trimmed || existing?.title || key;
}

function resolveAffairVerdict(patch: BoardAffairPatchInput, existing?: InMemoryAffairRecord): BoardAffairVerdict {
  return patch.verdict ?? patch.evidence?.verdict ?? existing?.verdict ?? 'pending';
}

function buildNextAffairRecord(
  conversationId: string, key: string, patch: BoardAffairPatchInput, existing: InMemoryAffairRecord | undefined, now: string,
): InMemoryAffairRecord {
  const deliverables = [...(existing?.deliverables ?? [])];
  if (patch.deliverable) deliverables.push(toDeliverableRecord(patch.deliverable, patch.actorRole, now));
  const evidence = [...(existing?.evidence ?? [])];
  if (patch.evidence) evidence.push(toEvidenceRecord(patch.evidence, patch.actorRole, now));
  return {
    id: existing?.id ?? `aff_${crypto.randomUUID()}`, conversationId, affairKey: key,
    status: resolveAffairStatus(patch, existing), title: resolveAffairTitle(patch, existing, key),
    outcome: pickPatchVal(patch.outcome, existing?.outcome, null), owner: pickPatchVal(patch.owner, existing?.owner, null),
    assignee: pickPatchVal(patch.assignee, existing?.assignee, null),
    workflowRunId: pickPatchVal(patch.workflowRunId, existing?.workflowRunId, null),
    stage: pickPatchVal(patch.stage, existing?.stage, null),
    dependsOn: cloneArrayField(patch.dependsOn, existing?.dependsOn),
    fromEntries: cloneArrayField(patch.fromEntries, existing?.fromEntries),
    files: cloneArrayField(patch.files, existing?.files),
    verdict: resolveAffairVerdict(patch, existing),
    revision: (existing?.revision ?? 0) + 1, deliverables, evidence, createdAt: existing?.createdAt ?? now, updatedAt: now,
  };
}

function applySingleAffairPatch(convMap: Map<string, InMemoryAffairRecord>, conversationId: string, patch: BoardAffairPatchInput, now: string): boolean {
  const key = patch.affairKey?.trim() || `affair-${convMap.size + 1}`;
  const existing = convMap.get(key);
  if (patch.action !== 'ADD' && !existing) return false;
  assertAffairPatchAllowed(key, patch, existing);
  convMap.set(key, buildNextAffairRecord(conversationId, key, patch, existing, now));
  return true;
}

export function applyInMemoryAffairPatches(
  store: Map<string, Map<string, InMemoryAffairRecord>>,
  conversationId: string,
  patches: readonly BoardAffairPatchInput[],
): { affairs: Record<string, unknown>; applied: number } {
  const convMap = store.get(conversationId) ?? new Map<string, InMemoryAffairRecord>();
  store.set(conversationId, convMap);
  const now = new Date().toISOString();
  let applied = 0;
  for (const patch of patches) {
    if (applySingleAffairPatch(convMap, conversationId, patch, now)) applied += 1;
  }
  return { affairs: getInMemoryAffairsSnapshot(store, conversationId), applied };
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
  return blackboard.patchAffairs(targetConvId, patches);
}

export function createBoardReadAndAffairsTools(
  conversationId: string, blackboard?: BoardReadReaderLike, options?: CreateBoardToolsOptions,
): Required<CodemodeBoardReadTools> {
  return {
    board_read(input = {}) { return executeBoardRead(conversationId, blackboard, options, input); },
    board_affairs_patch(input) { return executeBoardAffairsPatch(conversationId, blackboard, options, input); },
  };
}
