/**
 * Purpose: Optimistic concurrency control (OCC), 3-way orthogonal merge, and role write-ownership guards for Blackboard affairs.
 * Context: Track T35 Pillar 1 concurrent writer protection across Companion Beat 2, Lead, Worker, and Verifier actors.
 * Exports/Usage: Export AffairRevisionConflictError, AffairRoleForbiddenError, sanitizePatchForRole, computeMergedAffairRecord, and normalizers.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly) and ./workflow-types.ts.
 */
import type {
  AffairActorRole,
  AffairDeliverableReceipt,
  AffairPatch,
  AffairVerdict,
  AffairVerificationEvidence,
  BlackboardAffairRecord,
  BlackboardAffairStatus,
} from './workflow-types.ts';

export const SCALAR_AFFAIR_FIELDS = [
  'status',
  'title',
  'outcome',
  'owner',
  'assignee',
  'workflowRunId',
  'stage',
  'verdict',
] as const;

export type ScalarAffairField = (typeof SCALAR_AFFAIR_FIELDS)[number];

const VALID_STATUSES = new Set<BlackboardAffairStatus>([
  'todo',
  'in_progress',
  'awaiting_verify',
  'done',
  'dropped',
]);
const VALID_VERDICTS = new Set<AffairVerdict>(['pending', 'passed', 'failed']);

export class AffairRevisionConflictError extends Error {
  readonly status = 409 as const;
  readonly code = 'REVISION_CONFLICT' as const;
  readonly latestRecord: BlackboardAffairRecord;
  readonly conflictField?: string;

  constructor(latestRecord: BlackboardAffairRecord, conflictField?: string) {
    const detail = conflictField ? ` on field "${conflictField}"` : '';
    super(`[REVISION_CONFLICT] Affair ${latestRecord.affairKey} conflict${detail} (latest revision ${latestRecord.revision})`);
    this.name = 'AffairRevisionConflictError';
    this.latestRecord = latestRecord;
    this.conflictField = conflictField;
  }
}

export class AffairRoleForbiddenError extends Error {
  readonly status = 403 as const;
  readonly code = 'AFFAIR_ROLE_FORBIDDEN' as const;

  constructor(message: string) {
    super(message.includes('[AFFAIR_ROLE_FORBIDDEN]') ? message : `[AFFAIR_ROLE_FORBIDDEN] ${message}`);
    this.name = 'AffairRoleForbiddenError';
  }
}

export function normalizeAffairStatus(raw: unknown, fallback: BlackboardAffairStatus): BlackboardAffairStatus {
  if (typeof raw !== 'string') return fallback;
  const clean = raw.trim();
  return VALID_STATUSES.has(clean as BlackboardAffairStatus) ? (clean as BlackboardAffairStatus) : fallback;
}

export function normalizeAffairVerdict(raw: unknown, fallback: AffairVerdict): AffairVerdict {
  if (typeof raw !== 'string') return fallback;
  const clean = raw.trim();
  return VALID_VERDICTS.has(clean as AffairVerdict) ? (clean as AffairVerdict) : fallback;
}

export function dedupeStrings(values: readonly string[] | undefined): string[] {
  if (!values || values.length === 0) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const val of values) {
    if (typeof val !== 'string') continue;
    const trimmed = val.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

export function mergeStringLists(existing: readonly string[], incoming?: readonly string[]): string[] {
  if (incoming === undefined) return [...existing];
  return dedupeStrings([...existing, ...incoming]);
}

function asPlainObj(raw: unknown): Record<string, unknown> | null {
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : null;
}

function trimNonEmpty(val: unknown): string {
  return typeof val === 'string' ? val.trim() : '';
}

function normalizeStrListField(val: unknown): string[] {
  return Array.isArray(val) ? dedupeStrings(val as string[]) : [];
}

function normalizeRecordedAt(val: unknown): string {
  return trimNonEmpty(val) || new Date().toISOString();
}

function parseOptionalRunId(val: unknown): string | null | undefined {
  if (val === null) return null;
  if (typeof val !== 'string') return undefined;
  return val.trim() || null;
}

export function normalizeDeliverable(raw: unknown): AffairDeliverableReceipt | null {
  const obj = asPlainObj(raw);
  if (!obj) return null;
  const actorId = trimNonEmpty(obj.actorId);
  const summary = trimNonEmpty(obj.summary);
  if (!actorId || !summary) return null;
  const runId = parseOptionalRunId(obj.runId);
  const unresolved = normalizeStrListField(obj.unresolvedRisks);
  return {
    actorId,
    ...(runId !== undefined ? { runId } : {}),
    summary,
    files: normalizeStrListField(obj.files),
    checks: normalizeStrListField(obj.checks),
    ...(unresolved.length > 0 ? { unresolvedRisks: unresolved } : {}),
    recordedAt: normalizeRecordedAt(obj.recordedAt),
  };
}

export function normalizeDeliverables(raw: unknown): AffairDeliverableReceipt[] {
  if (!Array.isArray(raw)) return [];
  return raw.map(normalizeDeliverable).filter((item): item is AffairDeliverableReceipt => item !== null);
}

export function normalizeEvidenceItem(raw: unknown): AffairVerificationEvidence | null {
  const obj = asPlainObj(raw);
  if (!obj) return null;
  const verifierId = trimNonEmpty(obj.verifierId);
  const verdict = obj.verdict === 'passed' || obj.verdict === 'failed' ? obj.verdict : null;
  const summary = trimNonEmpty(obj.summary);
  if (!verifierId || !verdict || !summary) return null;
  const failedCriteria = normalizeStrListField(obj.failedCriteria);
  return {
    verifierId,
    verdict,
    summary,
    checks: normalizeStrListField(obj.checks),
    ...(failedCriteria.length > 0 ? { failedCriteria } : {}),
    recordedAt: normalizeRecordedAt(obj.recordedAt),
  };
}

export function normalizeEvidenceList(raw: unknown): AffairVerificationEvidence[] {
  if (!Array.isArray(raw)) return [];
  return raw.map(normalizeEvidenceItem).filter((item): item is AffairVerificationEvidence => item !== null);
}

function sanitizeCompanionPatch(patch: AffairPatch, existing: BlackboardAffairRecord | null): AffairPatch {
  if (!existing) {
    const rest = { ...patch };
    delete (rest as Record<string, unknown>).stage;
    delete (rest as Record<string, unknown>).assignee;
    delete (rest as Record<string, unknown>).workflowRunId;
    delete (rest as Record<string, unknown>).verdict;
    delete (rest as Record<string, unknown>).evidence;
    return { ...rest, status: 'todo' };
  }
  if (existing.status !== 'in_progress' && existing.status !== 'awaiting_verify') return patch;
  const safe = { ...patch };
  for (const key of ['status', 'stage', 'assignee', 'workflowRunId', 'verdict', 'evidence'] as const) {
    delete (safe as Record<string, unknown>)[key];
  }
  if (safe.action === 'DONE' || safe.action === 'DROP') {
    return { ...safe, action: 'UPDATE' };
  }
  return safe;
}

function assertWorkerPatchAllowed(patch: AffairPatch): AffairPatch {
  const forbidden =
    patch.action === 'DONE' ||
    patch.status === 'done' ||
    patch.verdict === 'passed' ||
    patch.verdict === 'failed' ||
    patch.evidence !== undefined;
  if (forbidden) {
    throw new AffairRoleForbiddenError('Worker role cannot mark affair done/passed/failed or write verification evidence');
  }
  return patch;
}

function assertVerifierPatchAllowed(patch: AffairPatch): AffairPatch {
  if (patch.title !== undefined || patch.assignee !== undefined || patch.workflowRunId !== undefined) {
    throw new AffairRoleForbiddenError('Verifier role cannot overwrite title, assignee, or workflowRunId');
  }
  return patch;
}

export function sanitizePatchForRole(patch: AffairPatch, existing: BlackboardAffairRecord | null): AffairPatch {
  const role: AffairActorRole = patch.actorRole ?? 'lead';
  if (role === 'lead' || role === 'admin') return patch;
  if (role === 'companion') return sanitizeCompanionPatch(patch, existing);
  if (role === 'worker') return assertWorkerPatchAllowed(patch);
  return assertVerifierPatchAllowed(patch);
}

const NULLABLE_SCALAR_COPY_KEYS = ['outcome', 'owner', 'assignee', 'workflowRunId', 'stage'] as const;

function resolveIncomingStatus(existing: BlackboardAffairRecord, patch: AffairPatch): BlackboardAffairStatus | undefined {
  if (patch.action === 'DONE') return 'done';
  if (patch.action === 'DROP') return 'dropped';
  if (patch.status !== undefined) return normalizeAffairStatus(patch.status, existing.status);
  return undefined;
}

function resolveIncomingScalars(
  existing: BlackboardAffairRecord,
  patch: AffairPatch,
): Partial<Record<ScalarAffairField, string | null>> {
  const out: Partial<Record<ScalarAffairField, string | null>> = {};
  const nextStatus = resolveIncomingStatus(existing, patch);
  if (nextStatus !== undefined) out.status = nextStatus;
  if (patch.title !== undefined && patch.title.trim()) out.title = patch.title.trim();
  for (const key of NULLABLE_SCALAR_COPY_KEYS) {
    if (patch[key] !== undefined) out[key] = patch[key];
  }
  if (patch.verdict !== undefined) out.verdict = normalizeAffairVerdict(patch.verdict, existing.verdict);
  return out;
}

function isOutcomeAlreadyContained(
  field: ScalarAffairField,
  existing: BlackboardAffairRecord,
  nextVal: string | null,
): boolean {
  if (field !== 'outcome' || typeof existing.outcome !== 'string' || typeof nextVal !== 'string') return false;
  const trimmed = nextVal.trim();
  return trimmed.length > 0 && existing.outcome.includes(trimmed);
}

function collectChangedScalarFields(
  existing: BlackboardAffairRecord,
  incoming: Partial<Record<ScalarAffairField, string | null>>,
  expectedRevision: number | undefined,
  fieldRevisions: ReadonlyMap<string, number> | undefined,
): ScalarAffairField[] {
  const checkOcc = expectedRevision !== undefined && expectedRevision < existing.revision;
  const changed: ScalarAffairField[] = [];
  for (const field of SCALAR_AFFAIR_FIELDS) {
    if (!(field in incoming)) continue;
    const nextVal = incoming[field] ?? null;
    if (nextVal === existing[field] || isOutcomeAlreadyContained(field, existing, nextVal)) continue;
    if (checkOcc && (fieldRevisions?.get(field) ?? existing.revision) > expectedRevision!) {
      throw new AffairRevisionConflictError(existing, field);
    }
    changed.push(field);
  }
  return changed;
}

function applyIncomingScalars(
  existing: BlackboardAffairRecord,
  incoming: Partial<Record<ScalarAffairField, string | null>>,
): Pick<BlackboardAffairRecord, ScalarAffairField> {
  const pickNullable = (field: 'outcome' | 'owner' | 'assignee' | 'workflowRunId' | 'stage'): string | null =>
    field in incoming ? (incoming[field] ?? null) : existing[field];
  return {
    status: (incoming.status as BlackboardAffairStatus | undefined) ?? existing.status,
    title: (incoming.title as string | undefined) ?? existing.title,
    outcome: pickNullable('outcome'),
    owner: pickNullable('owner'),
    assignee: pickNullable('assignee'),
    workflowRunId: pickNullable('workflowRunId'),
    stage: pickNullable('stage'),
    verdict: (incoming.verdict as AffairVerdict | undefined) ?? existing.verdict,
  };
}

function hasDuplicateDeliverable(
  list: readonly AffairDeliverableReceipt[],
  item: AffairDeliverableReceipt,
): boolean {
  return list.some((d) => d.actorId === item.actorId && d.summary === item.summary && d.recordedAt === item.recordedAt);
}

function hasDuplicateEvidence(
  list: readonly AffairVerificationEvidence[],
  item: AffairVerificationEvidence,
): boolean {
  return list.some(
    (e) => e.verifierId === item.verifierId && e.verdict === item.verdict && e.summary === item.summary && e.recordedAt === item.recordedAt,
  );
}

export function computeMergedAffairRecord(
  existing: BlackboardAffairRecord,
  patch: AffairPatch,
  fieldRevisions: ReadonlyMap<string, number> | undefined,
  nowIso: string,
): { next: BlackboardAffairRecord; changedScalarFields: ScalarAffairField[] } {
  const incoming = resolveIncomingScalars(existing, patch);
  const changedScalarFields = collectChangedScalarFields(existing, incoming, patch.expectedRevision, fieldRevisions);
  const normalizedDeliverable = patch.deliverable ? normalizeDeliverable(patch.deliverable) : null;
  const normalizedEvidence = patch.evidence ? normalizeEvidenceItem(patch.evidence) : null;
  const deliverables = normalizedDeliverable && !hasDuplicateDeliverable(existing.deliverables, normalizedDeliverable)
    ? [...existing.deliverables, normalizedDeliverable]
    : [...existing.deliverables];
  const evidence = normalizedEvidence && !hasDuplicateEvidence(existing.evidence, normalizedEvidence)
    ? [...existing.evidence, normalizedEvidence]
    : [...existing.evidence];
  const next: BlackboardAffairRecord = {
    ...existing,
    ...applyIncomingScalars(existing, incoming),
    dependsOn: mergeStringLists(existing.dependsOn, patch.dependsOn),
    fromEntries: mergeStringLists(existing.fromEntries, patch.fromEntries),
    files: mergeStringLists(existing.files, patch.files),
    deliverables,
    evidence,
    revision: existing.revision + 1,
    updatedAt: nowIso,
  };
  return { next, changedScalarFields };
}
