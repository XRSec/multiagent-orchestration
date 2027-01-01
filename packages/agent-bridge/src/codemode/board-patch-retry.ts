/**
 * Purpose: 3-way orthogonal OCC merge for InMemoryBlackboardReader and bounded non-conflicting retry for board_affairs_patch.
 * Context: Eliminates spurious [REVISION_CONFLICT] failures on disjoint or append-only affair updates while preserving true same-field conflict rejection.
 * Exports/Usage: Export applyInMemoryAffairPatches, getInMemoryAffairsSnapshot, and patchAffairsWithNonConflictingRetry.
 * Prerequisites: Node >= 22.18.0 (node:crypto, erasableSyntaxOnly & verbatimModuleSyntax TS).
 */
import crypto from 'node:crypto';
import type {
  BoardAffairActorRole,
  BoardAffairDeliverable,
  BoardAffairDeliverableInput,
  BoardAffairEvidence,
  BoardAffairEvidenceInput,
  BoardAffairPatchInput,
  BoardAffairStatus,
  BoardAffairVerdict,
  InMemoryAffairRecord,
} from './board-tools-read.ts';

const SCALAR_FIELDS = ['status', 'title', 'outcome', 'owner', 'assignee', 'workflowRunId', 'stage', 'verdict'] as const;
type ScalarField = (typeof SCALAR_FIELDS)[number];
const LEAD_OWNED_FIELDS = ['status', 'stage', 'assignee', 'workflowRunId', 'verdict'] as const;
const MAX_PATCH_RETRIES = 2;

const fieldRevisionsByConvMap = new WeakMap<Map<string, InMemoryAffairRecord>, Map<string, Map<ScalarField, number>>>();

function getFieldRevisionMap(
  convMap: Map<string, InMemoryAffairRecord>,
  key: string,
): Map<ScalarField, number> | undefined {
  return fieldRevisionsByConvMap.get(convMap)?.get(key);
}

function recordFieldRevisions(
  convMap: Map<string, InMemoryAffairRecord>,
  key: string,
  fields: readonly ScalarField[],
  revision: number,
  seedRevision?: number,
): void {
  let byKey = fieldRevisionsByConvMap.get(convMap);
  if (!byKey) {
    byKey = new Map();
    fieldRevisionsByConvMap.set(convMap, byKey);
  }
  let map = byKey.get(key);
  if (!map) {
    map = new Map();
    if (seedRevision !== undefined) {
      for (const f of SCALAR_FIELDS) map.set(f, seedRevision);
    }
    byKey.set(key, map);
  }
  for (const f of fields) map.set(f, revision);
}

function dedupeStrings(values: readonly string[] | undefined): string[] {
  if (!values?.length) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of values) {
    if (typeof raw !== 'string') continue;
    const trimmed = raw.trim();
    if (trimmed && !seen.has(trimmed)) {
      seen.add(trimmed);
      out.push(trimmed);
    }
  }
  return out;
}

function mergeStringLists(existing: readonly string[] | undefined, incoming: readonly string[] | undefined): string[] {
  if (incoming === undefined) return [...(existing ?? [])];
  return dedupeStrings([...(existing ?? []), ...incoming]);
}

function toDeliverableRecord(
  input: BoardAffairDeliverableInput,
  actorRole: BoardAffairActorRole | undefined,
  now: string,
): BoardAffairDeliverable {
  return {
    actorId: input.actorId?.trim() || actorRole || 'worker',
    ...(input.runId ? { runId: input.runId } : {}),
    summary: input.summary,
    files: dedupeStrings(input.files),
    checks: dedupeStrings(input.checks),
    ...(input.unresolvedRisks ? { unresolvedRisks: dedupeStrings(input.unresolvedRisks) } : {}),
    recordedAt: input.recordedAt ?? now,
  };
}

function toEvidenceRecord(
  input: BoardAffairEvidenceInput,
  actorRole: BoardAffairActorRole | undefined,
  now: string,
): BoardAffairEvidence {
  return {
    verifierId: input.verifierId?.trim() || actorRole || 'verifier',
    verdict: input.verdict,
    summary: input.summary,
    checks: dedupeStrings(input.checks),
    ...(input.failedCriteria ? { failedCriteria: dedupeStrings(input.failedCriteria) } : {}),
    recordedAt: input.recordedAt ?? now,
  };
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

function resolveIncomingScalars(
  patch: BoardAffairPatchInput,
  existing?: InMemoryAffairRecord,
): Partial<Record<ScalarField, string | null>> {
  const out: Partial<Record<ScalarField, string | null>> = {};
  if (patch.action === 'DONE') out.status = 'done';
  else if (patch.action === 'DROP') out.status = 'dropped';
  else if (patch.status !== undefined) out.status = patch.status;
  else if (!existing) out.status = 'todo';

  const trimmedTitle = patch.title?.trim();
  if (trimmedTitle) out.title = trimmedTitle;
  else if (!existing) out.title = patch.affairKey?.trim() || 'affair';

  for (const key of ['outcome', 'owner', 'assignee', 'workflowRunId', 'stage'] as const) {
    if (patch[key] !== undefined) out[key] = patch[key] ?? null;
  }
  if (patch.verdict !== undefined) out.verdict = patch.verdict;
  else if (patch.evidence?.verdict !== undefined) out.verdict = patch.evidence.verdict;
  else if (!existing) out.verdict = 'pending';
  return out;
}

function isOutcomeContained(field: ScalarField, existing: InMemoryAffairRecord, nextVal: string | null): boolean {
  if (field !== 'outcome' || typeof existing.outcome !== 'string' || typeof nextVal !== 'string') return false;
  const trimmed = nextVal.trim();
  return trimmed.length > 0 && existing.outcome.includes(trimmed);
}

function collectChangedScalars(
  key: string,
  existing: InMemoryAffairRecord | undefined,
  incoming: Partial<Record<ScalarField, string | null>>,
  expectedRevision: number | undefined,
  fieldRevs: ReadonlyMap<ScalarField, number> | undefined,
): ScalarField[] {
  if (!existing) return [...SCALAR_FIELDS];
  const checkOcc = expectedRevision !== undefined && expectedRevision < existing.revision;
  const changed: ScalarField[] = [];
  for (const field of SCALAR_FIELDS) {
    if (!(field in incoming)) continue;
    const nextVal = incoming[field] ?? null;
    if (nextVal === existing[field] || isOutcomeContained(field, existing, nextVal)) continue;
    if (checkOcc && (fieldRevs?.get(field) ?? existing.revision) > expectedRevision!) {
      throw new Error(
        `[REVISION_CONFLICT] Affair "${key}" conflict on field "${field}" (latest revision ${existing.revision})`,
      );
    }
    changed.push(field);
  }
  return changed;
}

function appendDeliverableIfUnique(
  existing: readonly BoardAffairDeliverable[],
  incoming: BoardAffairDeliverable | null,
): readonly BoardAffairDeliverable[] {
  if (!incoming) return [...existing];
  const dup = existing.some(
    (d) => d.actorId === incoming.actorId && d.summary === incoming.summary && d.recordedAt === incoming.recordedAt,
  );
  return dup ? [...existing] : [...existing, incoming];
}

function appendEvidenceIfUnique(
  existing: readonly BoardAffairEvidence[],
  incoming: BoardAffairEvidence | null,
): readonly BoardAffairEvidence[] {
  if (!incoming) return [...existing];
  const dup = existing.some(
    (e) =>
      e.verifierId === incoming.verifierId &&
      e.verdict === incoming.verdict &&
      e.summary === incoming.summary &&
      e.recordedAt === incoming.recordedAt,
  );
  return dup ? [...existing] : [...existing, incoming];
}

function buildNextRecord(
  conversationId: string,
  key: string,
  patch: BoardAffairPatchInput,
  existing: InMemoryAffairRecord | undefined,
  incoming: Partial<Record<ScalarField, string | null>>,
  now: string,
): InMemoryAffairRecord {
  const deliverable = patch.deliverable ? toDeliverableRecord(patch.deliverable, patch.actorRole, now) : null;
  const evidence = patch.evidence ? toEvidenceRecord(patch.evidence, patch.actorRole, now) : null;
  const pickNullable = (field: 'outcome' | 'owner' | 'assignee' | 'workflowRunId' | 'stage'): string | null =>
    field in incoming ? (incoming[field] ?? null) : (existing?.[field] ?? null);
  return {
    id: existing?.id ?? `aff_${crypto.randomUUID()}`,
    conversationId,
    affairKey: key,
    status: (incoming.status as BoardAffairStatus | undefined) ?? existing?.status ?? 'todo',
    title: (incoming.title as string | undefined) ?? existing?.title ?? key,
    outcome: pickNullable('outcome'),
    owner: pickNullable('owner'),
    assignee: pickNullable('assignee'),
    workflowRunId: pickNullable('workflowRunId'),
    stage: pickNullable('stage'),
    dependsOn: mergeStringLists(existing?.dependsOn, patch.dependsOn),
    fromEntries: mergeStringLists(existing?.fromEntries, patch.fromEntries),
    files: mergeStringLists(existing?.files, patch.files),
    verdict: (incoming.verdict as BoardAffairVerdict | undefined) ?? existing?.verdict ?? 'pending',
    revision: (existing?.revision ?? 0) + 1,
    deliverables: appendDeliverableIfUnique(existing?.deliverables ?? [], deliverable),
    evidence: appendEvidenceIfUnique(existing?.evidence ?? [], evidence),
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
  };
}

function applySingleInMemoryPatch(
  convMap: Map<string, InMemoryAffairRecord>,
  conversationId: string,
  patch: BoardAffairPatchInput,
  now: string,
): boolean {
  const key = patch.affairKey?.trim() || `affair-${convMap.size + 1}`;
  const existing = convMap.get(key);
  if (patch.action !== 'ADD' && !existing) return false;
  assertWorkerPatchAllowed(patch);
  assertCompanionPatchAllowed(patch, existing);
  const incoming = resolveIncomingScalars(patch, existing);
  const fieldRevs = getFieldRevisionMap(convMap, key);
  const changedFields = collectChangedScalars(key, existing, incoming, patch.expectedRevision, fieldRevs);
  const next = buildNextRecord(conversationId, key, patch, existing, incoming, now);
  convMap.set(key, next);
  recordFieldRevisions(convMap, key, changedFields, next.revision, existing?.revision);
  return true;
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
    if (applySingleInMemoryPatch(convMap, conversationId, patch, now)) applied += 1;
  }
  return { affairs: getInMemoryAffairsSnapshot(store, conversationId), applied };
}

export interface BoardPatchRetryBackend {
  readFiltered?: (input: { conversationId?: string; preset?: 'full'; defaultConversationId: string }) => Promise<Record<string, unknown>> | Record<string, unknown>;
  patchAffairs: (conversationId: string, patches: readonly BoardAffairPatchInput[]) => Promise<{ affairs: Record<string, unknown>; applied: number }> | { affairs: Record<string, unknown>; applied: number };
}

function isRevisionConflictError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  const code = err && typeof err === 'object' ? (err as { code?: unknown }).code : undefined;
  return code === 'REVISION_CONFLICT' || msg.includes('[REVISION_CONFLICT]');
}

function isTransientLockError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /SQLITE_BUSY|database is locked/i.test(msg);
}

function hasExplicitConflictField(err: unknown): boolean {
  if (err && typeof err === 'object' && typeof (err as { conflictField?: unknown }).conflictField === 'string') {
    return true;
  }
  const msg = err instanceof Error ? err.message : String(err);
  return /conflict on field "[a-zA-Z0-9_]+"/i.test(msg);
}

function indexAffairsFromPayload(payload: Record<string, unknown>): Map<string, Record<string, unknown>> {
  const byKey = new Map<string, Record<string, unknown>>();
  const affairs = payload.affairs as Record<string, unknown> | undefined;
  if (!affairs || typeof affairs !== 'object') return byKey;
  for (const bucket of Object.values(affairs)) {
    if (!Array.isArray(bucket)) continue;
    for (const item of bucket) {
      if (item && typeof item === 'object' && typeof (item as { affairKey?: unknown }).affairKey === 'string') {
        byKey.set((item as { affairKey: string }).affairKey, item as Record<string, unknown>);
      }
    }
  }
  return byKey;
}

function isPatchNonConflictingWithLatest(patch: BoardAffairPatchInput, latest: Record<string, unknown>): boolean {
  const incoming = resolveIncomingScalars(patch, latest as unknown as InMemoryAffairRecord);
  for (const field of SCALAR_FIELDS) {
    if (!(field in incoming)) continue;
    const nextVal = incoming[field] ?? null;
    const curVal = latest[field] ?? null;
    if (nextVal === curVal) continue;
    if (field === 'outcome' && typeof curVal === 'string' && typeof nextVal === 'string' && nextVal.trim() && curVal.includes(nextVal.trim())) {
      continue;
    }
    return false;
  }
  return true;
}

async function tryRebasePatchesOnLatest(
  backend: BoardPatchRetryBackend,
  conversationId: string,
  patches: readonly BoardAffairPatchInput[],
  err: unknown,
): Promise<readonly BoardAffairPatchInput[] | null> {
  if (hasExplicitConflictField(err)) return null;
  const latestMap = new Map<string, Record<string, unknown>>();
  const errLatest = err && typeof err === 'object' ? (err as { latestRecord?: unknown }).latestRecord : undefined;
  if (errLatest && typeof errLatest === 'object' && typeof (errLatest as { affairKey?: unknown }).affairKey === 'string') {
    latestMap.set((errLatest as { affairKey: string }).affairKey, errLatest as Record<string, unknown>);
  } else if (typeof backend.readFiltered === 'function') {
    const snap = await backend.readFiltered({ defaultConversationId: conversationId, conversationId, preset: 'full' });
    for (const [k, v] of indexAffairsFromPayload(snap)) latestMap.set(k, v);
  }
  if (latestMap.size === 0) return null;

  let changed = false;
  const nextPatches = patches.map((patch) => {
    if (patch.expectedRevision === undefined || !patch.affairKey) return patch;
    const latest = latestMap.get(patch.affairKey.trim());
    const latestRev = typeof latest?.revision === 'number' ? latest.revision : undefined;
    if (!latest || latestRev === undefined || latestRev === patch.expectedRevision) return patch;
    if (!isPatchNonConflictingWithLatest(patch, latest)) return null;
    changed = true;
    return { ...patch, expectedRevision: latestRev };
  });
  return changed && nextPatches.every((p): p is BoardAffairPatchInput => p !== null) ? nextPatches : null;
}

export async function patchAffairsWithNonConflictingRetry(
  backend: BoardPatchRetryBackend,
  conversationId: string,
  patches: readonly BoardAffairPatchInput[],
): Promise<{ affairs: Record<string, unknown>; applied: number }> {
  let currentPatches = patches;
  for (let attempt = 0; attempt <= MAX_PATCH_RETRIES; attempt += 1) {
    try {
      return await backend.patchAffairs(conversationId, currentPatches);
    } catch (err) {
      if (attempt >= MAX_PATCH_RETRIES) throw err;
      if (isTransientLockError(err)) {
        await new Promise((r) => setTimeout(r, 15));
        continue;
      }
      if (!isRevisionConflictError(err)) throw err;
      const rebased = await tryRebasePatchesOnLatest(backend, conversationId, currentPatches, err);
      if (!rebased) throw err;
      currentPatches = rebased;
    }
  }
  return backend.patchAffairs(conversationId, currentPatches);
}
