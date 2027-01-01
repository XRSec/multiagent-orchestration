/**
 * Purpose: SQLite WAL-backed store for group_blackboard_affairs with OCC revisions, 3-way merge, and workflow linkage.
 * Context: Implements Track T34/T35 Pillar 1 affairs bus (todo / in_progress / awaiting_verify / done / dropped).
 * Exports/Usage: Export GroupAffairsStore, ApplyAffairPatchesResult, AffairRevisionConflictError, AffairRoleForbiddenError.
 * Prerequisites: Node >= 22.18.0 with built-in node:sqlite, ../db/blackboard-schema.ts, ./affair-occ-merge.ts.
 */
import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { initializeBlackboardSchema } from '../db/blackboard-schema.ts';
import { asNumber, asOptString, asString, parseJson, type SqlRow } from '../db/schema.ts';
import {
  findDuplicateOpenAffair,
  isUnrelatedDoneTitleOverwrite,
  normalizeAffairKeyToken,
} from './affair-hygiene-guard.ts';
import {
  AffairRevisionConflictError,
  AffairRoleForbiddenError,
  SCALAR_AFFAIR_FIELDS,
  computeMergedAffairRecord,
  dedupeStrings,
  normalizeAffairStatus,
  normalizeAffairVerdict,
  normalizeDeliverable,
  normalizeDeliverables,
  normalizeEvidenceItem,
  normalizeEvidenceList,
  sanitizePatchForRole,
  type ScalarAffairField,
} from './affair-occ-merge.ts';
import type {
  AffairDeliverableReceipt,
  AffairPatch,
  AffairVerificationEvidence,
  BlackboardAffairRecord,
  BlackboardAffairStatus,
  GroupAffairsSnapshot,
} from './workflow-types.ts';

export { AffairRevisionConflictError, AffairRoleForbiddenError };

export interface ApplyAffairPatchesResult {
  readonly affairs: GroupAffairsSnapshot;
  readonly applied: number;
  readonly touchedKeys: readonly string[];
}

const PROTECTED_ENTRY_REF_RE = /^E-(\d+)(?:\.\d+)?$/i;

const AFFAIR_STATUS_RANK: Readonly<Record<BlackboardAffairStatus, number>> = {
  dropped: 0,
  todo: 1,
  in_progress: 2,
  awaiting_verify: 3,
  done: 4,
};

function mergeDuplicateOutcome(existingOutcome: string | null, incomingOutcome?: string | null): string | undefined {
  const incoming = typeof incomingOutcome === 'string' ? incomingOutcome.trim() : '';
  if (!incoming) return undefined;
  const existing = existingOutcome?.trim() ?? '';
  if (!existing) return incoming;
  return existing.includes(incoming) ? undefined : `${existing}; ${incoming}`;
}

function buildDuplicateOpenMergePatch(existing: BlackboardAffairRecord, patch: AffairPatch): AffairPatch {
  const incomingStatus = patch.status ? normalizeAffairStatus(patch.status, existing.status) : undefined;
  const upgradeStatus =
    incomingStatus && AFFAIR_STATUS_RANK[incomingStatus] > AFFAIR_STATUS_RANK[existing.status]
      ? incomingStatus
      : undefined;
  const mergedOutcome = mergeDuplicateOutcome(existing.outcome, patch.outcome);
  return {
    action: 'UPDATE',
    affairKey: existing.affairKey,
    ...(upgradeStatus ? { status: upgradeStatus } : {}),
    ...(mergedOutcome !== undefined ? { outcome: mergedOutcome } : {}),
    ...(patch.owner ? { owner: patch.owner } : {}),
    ...(patch.assignee ? { assignee: patch.assignee } : {}),
    ...(patch.workflowRunId ? { workflowRunId: patch.workflowRunId } : {}),
    ...(patch.stage ? { stage: patch.stage } : {}),
    ...(patch.verdict ? { verdict: patch.verdict } : {}),
    ...(patch.dependsOn !== undefined ? { dependsOn: patch.dependsOn } : {}),
    ...(patch.fromEntries !== undefined ? { fromEntries: patch.fromEntries } : {}),
    ...(patch.files !== undefined ? { files: patch.files } : {}),
    ...(patch.deliverable !== undefined ? { deliverable: patch.deliverable } : {}),
    ...(patch.evidence !== undefined ? { evidence: patch.evidence } : {}),
    ...(patch.actorRole !== undefined ? { actorRole: patch.actorRole } : {}),
    ...(patch.expectedRevision !== undefined ? { expectedRevision: patch.expectedRevision } : {}),
  };
}

function hasExtraGuardableFields(patch: AffairPatch): boolean {
  return Boolean(
    patch.owner !== undefined ||
      patch.assignee !== undefined ||
      patch.workflowRunId !== undefined ||
      patch.stage !== undefined ||
      patch.verdict !== undefined ||
      patch.dependsOn?.length ||
      patch.fromEntries?.length ||
      patch.files?.length ||
      patch.deliverable !== undefined ||
      patch.evidence !== undefined,
  );
}

function guardDoneAffairPatch(
  existing: BlackboardAffairRecord,
  patch: AffairPatch,
): { readonly skipNoop: boolean; readonly patch: AffairPatch } {
  const nextTitle = patch.title?.trim();
  if (existing.status !== 'done' || !nextTitle || !isUnrelatedDoneTitleOverwrite(existing.title, nextTitle)) {
    return { skipNoop: false, patch };
  }
  const rest = { ...patch };
  delete (rest as Record<string, unknown>).title;
  delete (rest as Record<string, unknown>).outcome;
  const guarded: AffairPatch = { ...rest, action: 'UPDATE', status: 'done' };
  return { skipNoop: !hasExtraGuardableFields(guarded), patch: guarded };
}

function parseAffairRevision(raw: SqlRow['revision']): number {
  if (raw === undefined || raw === null) return 1;
  const num = asNumber(raw);
  return Number.isFinite(num) && num >= 1 ? Math.trunc(num) : 1;
}

function mapAffairRow(row: SqlRow): BlackboardAffairRecord {
  return {
    id: asString(row.id),
    conversationId: asString(row.conversation_id),
    affairKey: asString(row.affair_key),
    status: normalizeAffairStatus(row.status, 'todo'),
    title: asString(row.title),
    outcome: asOptString(row.outcome) ?? null,
    owner: asOptString(row.owner) ?? null,
    assignee: asOptString(row.assignee) ?? null,
    workflowRunId: asOptString(row.workflow_run_id) ?? null,
    stage: asOptString(row.stage) ?? null,
    dependsOn: dedupeStrings(parseJson<string[]>(row.depends_on_json, [])),
    fromEntries: dedupeStrings(parseJson<string[]>(row.from_entries_json, [])),
    files: dedupeStrings(parseJson<string[]>(row.files_json, [])),
    revision: parseAffairRevision(row.revision),
    verdict: normalizeAffairVerdict(row.verdict, 'pending'),
    deliverables: normalizeDeliverables(parseJson<unknown[]>(row.deliverables_json ?? '[]', [])),
    evidence: normalizeEvidenceList(parseJson<unknown[]>(row.evidence_json ?? '[]', [])),
    updatedAt: asString(row.updated_at),
    createdAt: asString(row.created_at),
  };
}

export class GroupAffairsStore {
  readonly db: DatabaseSync;
  readonly #fieldRevisions = new Map<string, Map<string, number>>();
  #onAffairsPatched?: (conversationId: string) => void;

  constructor(db: DatabaseSync) {
    this.db = db;
    initializeBlackboardSchema(this.db);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS group_blackboard_affair_field_revs (
        conversation_id TEXT NOT NULL,
        affair_key TEXT NOT NULL,
        field_revs_json TEXT NOT NULL DEFAULT '{}',
        PRIMARY KEY (conversation_id, affair_key)
      );
    `);
  }

  setOnAffairsPatched(cb?: (conversationId: string) => void): void {
    this.#onAffairsPatched = cb;
  }

  private withTx<T>(fn: () => T): T {
    if (this.db.isTransaction) return fn();
    this.db.exec('BEGIN IMMEDIATE;');
    try {
      const result = fn();
      this.db.exec('COMMIT;');
      return result;
    } catch (error) {
      if (this.db.isTransaction) this.db.exec('ROLLBACK;');
      throw error;
    }
  }

  private loadFieldRevisions(conversationId: string, affairKey: string): Map<string, number> | undefined {
    const compositeKey = `${conversationId}:${affairKey}`;
    const cached = this.#fieldRevisions.get(compositeKey);
    if (cached) return cached;
    const row = this.db
      .prepare('SELECT field_revs_json FROM group_blackboard_affair_field_revs WHERE conversation_id = ? AND affair_key = ?')
      .get(conversationId, affairKey) as { field_revs_json?: unknown } | undefined;
    if (!row || typeof row.field_revs_json !== 'string') return undefined;
    const parsed = parseJson<Record<string, unknown>>(row.field_revs_json, {});
    const map = new Map<string, number>();
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof v === 'number' && Number.isFinite(v)) map.set(k, Math.trunc(v));
    }
    this.#fieldRevisions.set(compositeKey, map);
    return map;
  }

  private recordFieldRevisions(
    conversationId: string,
    affairKey: string,
    fields: readonly ScalarAffairField[],
    revision: number,
    seedRevision?: number,
  ): void {
    const compositeKey = `${conversationId}:${affairKey}`;
    let map = this.loadFieldRevisions(conversationId, affairKey);
    if (!map) {
      map = new Map<string, number>();
      if (seedRevision !== undefined) {
        for (const field of SCALAR_AFFAIR_FIELDS) map.set(field, seedRevision);
      }
      this.#fieldRevisions.set(compositeKey, map);
    }
    for (const field of fields) map.set(field, revision);
    this.db
      .prepare(
        `INSERT INTO group_blackboard_affair_field_revs (conversation_id, affair_key, field_revs_json)
         VALUES (?, ?, ?)
         ON CONFLICT(conversation_id, affair_key) DO UPDATE SET field_revs_json = excluded.field_revs_json`,
      )
      .run(conversationId, affairKey, JSON.stringify(Object.fromEntries(map)));
  }

  listAffairs(conversationId: string): GroupAffairsSnapshot {
    const rows = this.db
      .prepare('SELECT * FROM group_blackboard_affairs WHERE conversation_id = ? ORDER BY updated_at DESC, rowid DESC')
      .all(conversationId) as SqlRow[];
    const done: BlackboardAffairRecord[] = [];
    const awaitingVerify: BlackboardAffairRecord[] = [];
    const inProgress: BlackboardAffairRecord[] = [];
    const todo: BlackboardAffairRecord[] = [];
    const dropped: BlackboardAffairRecord[] = [];
    for (const row of rows) {
      const record = mapAffairRow(row);
      if (record.status === 'done') done.push(record);
      else if (record.status === 'awaiting_verify') awaitingVerify.push(record);
      else if (record.status === 'in_progress') inProgress.push(record);
      else if (record.status === 'dropped') dropped.push(record);
      else todo.push(record);
    }
    return { done, awaitingVerify, inProgress, todo, dropped };
  }

  getAffairByKey(conversationId: string, affairKey: string): BlackboardAffairRecord | null {
    const key = normalizeAffairKeyToken(affairKey);
    if (!key) return null;
    const row = this.db
      .prepare('SELECT * FROM group_blackboard_affairs WHERE conversation_id = ? AND affair_key = ?')
      .get(conversationId, key) as SqlRow | undefined;
    return row ? mapAffairRow(row) : null;
  }

  private listOpenAffairs(conversationId: string): BlackboardAffairRecord[] {
    const snap = this.listAffairs(conversationId);
    return [...snap.inProgress, ...snap.awaitingVerify, ...snap.todo];
  }

  getBoardRevision(conversationId: string): number {
    const row = this.db
      .prepare('SELECT COALESCE(SUM(revision), 0) AS total_rev FROM group_blackboard_affairs WHERE conversation_id = ?')
      .get(conversationId) as { total_rev?: number } | undefined;
    return Number(row?.total_rev ?? 0);
  }

  getActiveProtectedEntrySeqs(conversationId: string): Set<number> {
    const rows = this.db
      .prepare(
        "SELECT from_entries_json FROM group_blackboard_affairs WHERE conversation_id = ? AND status IN ('todo', 'in_progress', 'awaiting_verify')",
      )
      .all(conversationId) as Array<{ from_entries_json?: string }>;
    const protectedSeqs = new Set<number>();
    for (const row of rows) {
      const refs = parseJson<string[]>(row.from_entries_json ?? '[]', []);
      for (const ref of refs) {
        if (typeof ref !== 'string') continue;
        const match = ref.trim().match(PROTECTED_ENTRY_REF_RE);
        if (match) protectedSeqs.add(Number(match[1]));
      }
    }
    return protectedSeqs;
  }

  private nextAffairKey(conversationId: string): string {
    const rows = this.db
      .prepare("SELECT affair_key FROM group_blackboard_affairs WHERE conversation_id = ? AND affair_key LIKE 'A-%'")
      .all(conversationId) as Array<{ affair_key?: string }>;
    let maxNum = 0;
    for (const row of rows) {
      const match = row.affair_key?.match(/^A-(\d+)$/);
      if (match) maxNum = Math.max(maxNum, Number(match[1]));
    }
    return `A-${maxNum + 1}`;
  }

  private insertNewAffair(conversationId: string, affairKey: string, patch: AffairPatch, now: string): string {
    const title = patch.title?.trim();
    if (!title) throw new Error(`Affair ADD requires a non-empty title (key: ${affairKey})`);
    const status = normalizeAffairStatus(patch.status, 'todo');
    const verdict = normalizeAffairVerdict(patch.verdict, 'pending');
    const deliverables = patch.deliverable ? [normalizeDeliverable(patch.deliverable)].filter(Boolean) : [];
    const evidence = patch.evidence ? [normalizeEvidenceItem(patch.evidence)].filter(Boolean) : [];
    this.db
      .prepare(
        `INSERT INTO group_blackboard_affairs
           (id, conversation_id, affair_key, status, title, outcome, owner, assignee, workflow_run_id, stage,
            depends_on_json, from_entries_json, files_json, revision, verdict, deliverables_json, evidence_json, updated_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?)`,
      )
      .run(
        `bb_a_${randomUUID()}`,
        conversationId,
        affairKey,
        status,
        title,
        patch.outcome ?? null,
        patch.owner ?? null,
        patch.assignee ?? null,
        patch.workflowRunId ?? null,
        patch.stage ?? null,
        JSON.stringify(dedupeStrings(patch.dependsOn)),
        JSON.stringify(dedupeStrings(patch.fromEntries)),
        JSON.stringify(dedupeStrings(patch.files)),
        verdict,
        JSON.stringify(deliverables),
        JSON.stringify(evidence),
        now,
        now,
      );
    this.recordFieldRevisions(conversationId, affairKey, SCALAR_AFFAIR_FIELDS, 1);
    return affairKey;
  }

  private updateExistingAffair(
    conversationId: string,
    existing: BlackboardAffairRecord,
    patch: AffairPatch,
    now: string,
  ): string {
    const fieldRevs = this.loadFieldRevisions(conversationId, existing.affairKey);
    const { next, changedScalarFields } = computeMergedAffairRecord(existing, patch, fieldRevs, now);
    this.db
      .prepare(
        `UPDATE group_blackboard_affairs
         SET status = ?, title = ?, outcome = ?, owner = ?, assignee = ?, workflow_run_id = ?, stage = ?,
             depends_on_json = ?, from_entries_json = ?, files_json = ?,
             revision = ?, verdict = ?, deliverables_json = ?, evidence_json = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(
        next.status,
        next.title,
        next.outcome,
        next.owner,
        next.assignee,
        next.workflowRunId,
        next.stage,
        JSON.stringify(next.dependsOn),
        JSON.stringify(next.fromEntries),
        JSON.stringify(next.files),
        next.revision,
        next.verdict,
        JSON.stringify(next.deliverables),
        JSON.stringify(next.evidence),
        next.updatedAt,
        existing.id,
      );
    this.recordFieldRevisions(conversationId, existing.affairKey, changedScalarFields, next.revision, existing.revision);
    return existing.affairKey;
  }

  private applySinglePatch(conversationId: string, patch: AffairPatch, now: string): string {
    const normalizedKey = normalizeAffairKeyToken(patch.affairKey);
    if (patch.action === 'ADD') {
      const existingByKey = normalizedKey ? this.getAffairByKey(conversationId, normalizedKey) : null;
      if (existingByKey) {
        const guarded = guardDoneAffairPatch(existingByKey, sanitizePatchForRole(patch, existingByKey));
        return guarded.skipNoop ? existingByKey.affairKey : this.updateExistingAffair(conversationId, existingByKey, guarded.patch, now);
      }
      const dup = patch.title?.trim() ? findDuplicateOpenAffair(this.listOpenAffairs(conversationId), patch.title) : undefined;
      if (dup) {
        const merged = sanitizePatchForRole(buildDuplicateOpenMergePatch(dup, patch), dup);
        return this.updateExistingAffair(conversationId, dup, merged, now);
      }
      const targetKey = normalizedKey ?? this.nextAffairKey(conversationId);
      return this.insertNewAffair(conversationId, targetKey, sanitizePatchForRole(patch, null), now);
    }
    if (!normalizedKey) throw new Error(`Affair ${patch.action} requires affairKey`);
    const existing = this.getAffairByKey(conversationId, normalizedKey);
    if (!existing) throw new Error(`Affair not found: ${normalizedKey}`);
    const guarded = guardDoneAffairPatch(existing, sanitizePatchForRole(patch, existing));
    return guarded.skipNoop ? existing.affairKey : this.updateExistingAffair(conversationId, existing, guarded.patch, now);
  }

  applyAffairPatches(conversationId: string, patches: readonly AffairPatch[]): ApplyAffairPatchesResult {
    if (patches.length === 0) {
      return { affairs: this.listAffairs(conversationId), applied: 0, touchedKeys: [] };
    }
    const touchedKeys = this.withTx(() => {
      const now = new Date().toISOString();
      const keys: string[] = [];
      for (const patch of patches) {
        keys.push(this.applySinglePatch(conversationId, patch, now));
      }
      return keys;
    });
    if (touchedKeys.length > 0) {
      try { this.#onAffairsPatched?.(conversationId); } catch { /* non-fatal */ }
    }
    return { affairs: this.listAffairs(conversationId), applied: touchedKeys.length, touchedKeys };
  }

  appendDeliverableReceipt(
    conversationId: string,
    affairKey: string,
    receipt: AffairDeliverableReceipt,
    options?: { advanceToAwaitingVerify?: boolean },
  ): BlackboardAffairRecord | null {
    const existing = this.getAffairByKey(conversationId, affairKey);
    if (!existing) return null;
    this.applyAffairPatches(conversationId, [
      {
        action: 'UPDATE',
        affairKey: existing.affairKey,
        actorRole: 'worker',
        files: receipt.files,
        deliverable: receipt,
        ...(options?.advanceToAwaitingVerify ? { status: 'awaiting_verify' } : {}),
      },
    ]);
    return this.getAffairByKey(conversationId, existing.affairKey);
  }

  appendVerificationEvidence(
    conversationId: string,
    affairKey: string,
    evidence: AffairVerificationEvidence,
  ): BlackboardAffairRecord | null {
    const existing = this.getAffairByKey(conversationId, affairKey);
    if (!existing) return null;
    this.applyAffairPatches(conversationId, [
      {
        action: 'UPDATE',
        affairKey: existing.affairKey,
        actorRole: 'verifier',
        verdict: evidence.verdict,
        evidence,
      },
    ]);
    return this.getAffairByKey(conversationId, existing.affairKey);
  }

  linkWorkflowToAffair(
    conversationId: string,
    affairKey: string,
    workflowRunId: string,
    stage: string | null,
    status: BlackboardAffairStatus = 'in_progress',
  ): BlackboardAffairRecord | null {
    const existing = this.getAffairByKey(conversationId, affairKey);
    if (!existing) return null;
    this.withTx(() => {
      this.updateExistingAffair(
        conversationId,
        existing,
        { action: 'UPDATE', actorRole: 'lead', workflowRunId, stage, status },
        new Date().toISOString(),
      );
    });
    return this.getAffairByKey(conversationId, existing.affairKey);
  }
}
