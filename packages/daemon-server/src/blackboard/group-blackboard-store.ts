/**
 * Purpose: SQLite WAL-backed GroupBlackboardStore with CRUD, pagination, search, digest patches, cursors, peer index, and atomic JSON projection.
 * Context: Manages group_blackboard_entries, group_blackboard_digests, partner_group_cursors, and peer activity/raw tail queries for MBot.
 * Exports/Usage: Export GroupBlackboardStore and Phase 8 query/record types from './group-blackboard-store.ts'.
 * Prerequisites: Node >= 22.18.0 with built-in node:sqlite, ../db/blackboard-schema.ts, and ../db/schema.ts.
 */
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import type { ChatMessageRecord } from '../contracts.ts';
import { initializeBlackboardSchema } from '../db/blackboard-schema.ts';
import { asNumber, asOptString, asString, mapMessageRow, parseJson, type SqlRow } from '../db/schema.ts';
import type {
  AppendBlackboardEntryInput, BlackboardDigestRecord, BlackboardEntryRecord,
  BlackboardJsonProjection, BlackboardPageResult, BlackboardSearchResult,
  DigestPatch, DigestPrefix, DigestScopeType, GroupAffairsSnapshot, GroupWorkflowSnapshot,
  PartnerGroupCursorRecord,
} from './types.ts';
import {
  buildPageEntriesQuery,
  buildPageEntriesResult,
  mapEntryRow,
  mergeProjectionExtras,
  prepareAppendEntryParams,
} from './blackboard-row-helpers.ts';
import { buildProjectedEntry, trimDiskBlackboardAffairs } from './blackboard-projection.ts';
import { GroupAffairsStore } from './group-affairs-store.ts';
import { projectGroupSharedMemoryIfEligible } from './partner-memory-projection.ts';
import {
  buildListDigestsQuery, buildSearchDigestScopeClause, defaultDigestPrefixForScope,
  inferDigestScopeType, mapDigestRowWithWorkspace, resolveDigestWriteTarget, type ListDigestsQueryOptions,
} from './workspace-scope-helper.ts';

export type ConversationDistillMode = 'auto' | 'off';

export type ExtendedBlackboardEntryRecord = BlackboardEntryRecord & {
  readonly cwd: string | null;
  readonly fact: string | null;
  readonly inferredIntent: string | null;
};

export type ExtendedAppendBlackboardEntryInput = AppendBlackboardEntryInput & {
  readonly cwd?: string | null;
  readonly fact?: string | null;
  readonly inferredIntent?: string | null;
};

export interface QueryPeerActivityParams {
  readonly cwd?: string;
  readonly partnerId?: string;
  readonly excludeConversationId?: string;
  readonly limit?: number;
}

export interface PeerActivityIndexItem {
  readonly conversationId: string;
  readonly conversationTitle: string;
  readonly conversationKind: string;
  readonly cwd: string;
  readonly partnerId: string;
  readonly actorId: string;
  readonly entrySeq: number;
  readonly summary: string;
  readonly fact: string | null;
  readonly inferredIntent: string | null;
  readonly touchedFiles: readonly string[];
  readonly createdAt: string;
}

export interface BlackboardProjectionExtras {
  readonly affairs?: GroupAffairsSnapshot;
  readonly workflow?: GroupWorkflowSnapshot | null;
  readonly boardRevision?: number;
}

export type BlackboardProjectionExtrasProvider = (conversationId: string) => BlackboardProjectionExtras | undefined;

const SAFE_CONV_ID_RE = /^[a-zA-Z0-9._-]+$/;
const GROUP_EPOCH_SENTINEL_PARTNER_ID = '__group_epoch__';
const pickNum = (a: number | undefined, b: number | undefined, fallback: number): number => a ?? b ?? fallback;

function mapDigestRow(row: SqlRow): BlackboardDigestRecord {
  return mapDigestRowWithWorkspace(row);
}

function mapCursorRow(row: SqlRow): PartnerGroupCursorRecord {
  return {
    conversationId: asString(row.conversation_id), partnerId: asString(row.partner_id),
    lastSeenEntrySeq: asNumber(row.last_seen_entry_seq), leaseEpoch: asNumber(row.lease_epoch),
    lastTurnAtMs: asNumber(row.last_turn_at_ms), estimatedTokens: asNumber(row.estimated_tokens),
  };
}

function mapPeerActivityRow(row: SqlRow): PeerActivityIndexItem {
  const actorId = asString(row.actor_id);
  return {
    conversationId: asString(row.conversation_id), conversationTitle: asString(row.conversation_title),
    conversationKind: asString(row.conversation_kind), cwd: asString(row.effective_cwd),
    partnerId: actorId.startsWith('partner:') ? actorId.slice('partner:'.length) : actorId,
    actorId, entrySeq: asNumber(row.entry_seq), summary: asString(row.summary),
    fact: asOptString(row.fact) ?? null, inferredIntent: asOptString(row.inferred_intent) ?? null,
    touchedFiles: parseJson<string[]>(row.touched_files_json, []), createdAt: asString(row.created_at),
  };
}

function writeJsonAtomic(filePath: string, data: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp-${process.pid}-${randomUUID()}`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  fs.renameSync(tmpPath, filePath);
}

export class GroupBlackboardStore {
  readonly db: DatabaseSync;
  readonly mbotDir?: string;
  private readonly affairsStore: GroupAffairsStore;
  private projectionExtrasProvider?: BlackboardProjectionExtrasProvider | null;

  constructor(db: DatabaseSync, options?: { mbotDir?: string }) {
    this.db = db;
    this.mbotDir = options?.mbotDir ? path.resolve(options.mbotDir) : undefined;
    initializeBlackboardSchema(this.db);
    this.affairsStore = new GroupAffairsStore(this.db);
  }

  setProjectionExtrasProvider(provider: BlackboardProjectionExtrasProvider | null): void {
    this.projectionExtrasProvider = provider;
  }

  private withTx<T>(fn: () => T): T {
    if (this.db.isTransaction) return fn();
    this.db.exec('BEGIN IMMEDIATE;');
    try {
      const res = fn();
      this.db.exec('COMMIT;');
      return res;
    } catch (err) {
      if (this.db.isTransaction) this.db.exec('ROLLBACK;');
      throw err;
    }
  }

  appendEntry(input: ExtendedAppendBlackboardEntryInput): ExtendedBlackboardEntryRecord {
    const entry = this.withTx(() => {
      const maxRow = this.db
        .prepare('SELECT COALESCE(MAX(entry_seq), 0) AS max_seq FROM group_blackboard_entries WHERE conversation_id = ?')
        .get(input.conversationId) as { max_seq?: number } | undefined;
      const entrySeq = (maxRow?.max_seq ?? 0) + 1;
      const { id, values } = prepareAppendEntryParams(input, entrySeq);
      this.db
        .prepare(
          `INSERT INTO group_blackboard_entries
             (id, conversation_id, entry_seq, actor_id, summary, cwd, fact, inferred_intent, raw_message_id, raw_bytes, touched_files_json, payload_json, affair_id, topic, sub_index, archived, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)`,
        )
        .run(...values);
      return this.db.prepare('SELECT * FROM group_blackboard_entries WHERE id = ?').get(id) as SqlRow;
    });
    const mapped = mapEntryRow(entry);
    this.projectBlackboardJson(input.conversationId);
    return mapped;
  }

  listEntries(
    conversationId: string,
    options?: { archived?: boolean; afterSeq?: number; limit?: number; order?: 'asc' | 'desc' },
  ): ExtendedBlackboardEntryRecord[] {
    const clauses = ['conversation_id = ?'];
    const args: SQLInputValue[] = [conversationId];
    if (options?.archived !== undefined) { clauses.push('archived = ?'); args.push(options.archived ? 1 : 0); }
    if (options?.afterSeq !== undefined) { clauses.push('entry_seq > ?'); args.push(options.afterSeq); }
    const dir = options?.order === 'desc' ? 'DESC' : 'ASC';
    const limitSql = options?.limit !== undefined ? `LIMIT ${Math.max(1, Math.floor(options.limit))}` : '';
    const rows = this.db
      .prepare(`SELECT * FROM group_blackboard_entries WHERE ${clauses.join(' AND ')} ORDER BY entry_seq ${dir} ${limitSql}`)
      .all(...args) as SqlRow[];
    return rows.map(mapEntryRow);
  }

  pageEntries(
    conversationId: string,
    options?: { cursor?: number; limit?: number; includeArchived?: boolean; order?: 'asc' | 'desc' },
  ): BlackboardPageResult {
    const spec = buildPageEntriesQuery(conversationId, options);
    const totalRow = this.db.prepare(spec.countSql).get(...spec.countArgs) as { cnt?: number } | undefined;
    const rows = this.db.prepare(spec.pageSql).all(...spec.pageArgs) as SqlRow[];
    return buildPageEntriesResult(rows, spec.limit, totalRow?.cnt ?? 0);
  }

  getRawEntry(conversationId: string, keyOrId: string): ExtendedBlackboardEntryRecord | undefined {
    const seqMatch = keyOrId.match(/^E-(\d+)$/i) ?? keyOrId.match(/^(\d+)$/);
    if (seqMatch) {
      const row = this.db
        .prepare('SELECT * FROM group_blackboard_entries WHERE conversation_id = ? AND entry_seq = ?')
        .get(conversationId, Number(seqMatch[1])) as SqlRow | undefined;
      if (row) return mapEntryRow(row);
    }
    const row = this.db
      .prepare('SELECT * FROM group_blackboard_entries WHERE conversation_id = ? AND (id = ? OR raw_message_id = ?) LIMIT 1')
      .get(conversationId, keyOrId, keyOrId) as SqlRow | undefined;
    return row ? mapEntryRow(row) : undefined;
  }

  searchBlackboard(
    query: string,
    options?: { conversationId?: string; includeArchived?: boolean; limit?: number },
  ): BlackboardSearchResult {
    const needle = `%${query.trim()}%`;
    const limit = Math.max(1, Math.min(100, options?.limit ?? 20));
    const entryClauses = ["(summary LIKE ? COLLATE NOCASE OR touched_files_json LIKE ? COLLATE NOCASE OR COALESCE(topic, '') LIKE ? COLLATE NOCASE OR COALESCE(affair_id, '') LIKE ? COLLATE NOCASE OR COALESCE(payload_json, '') LIKE ? COLLATE NOCASE)"];
    const entryArgs: SQLInputValue[] = [needle, needle, needle, needle, needle];
    if (options?.conversationId) { entryClauses.push('conversation_id = ?'); entryArgs.push(options.conversationId); }
    if (!options?.includeArchived) entryClauses.push('archived = 0');
    const entryRows = this.db
      .prepare(`SELECT * FROM group_blackboard_entries WHERE ${entryClauses.join(' AND ')} ORDER BY entry_seq DESC LIMIT ?`)
      .all(...entryArgs, limit) as SqlRow[];
    const digestClauses = ["status = 'active'", '(content LIKE ? COLLATE NOCASE OR key_id LIKE ? COLLATE NOCASE)'];
    const digestArgs: SQLInputValue[] = [needle, needle];
    if (options?.conversationId) {
      const scoped = buildSearchDigestScopeClause(this.db, options.conversationId);
      digestClauses.push(scoped.clause);
      digestArgs.push(...scoped.args);
    }
    const digestRows = this.db
      .prepare(`SELECT * FROM group_blackboard_digests WHERE ${digestClauses.join(' AND ')} ORDER BY updated_at DESC LIMIT ?`)
      .all(...digestArgs, limit) as SqlRow[];
    return { digests: digestRows.map(mapDigestRow), entries: entryRows.map(mapEntryRow) };
  }

  queryPeerActivityIndex(params: QueryPeerActivityParams = {}): PeerActivityIndexItem[] {
    const limit = Math.max(1, Math.min(100, Math.floor(params.limit ?? 20)));
    const clauses = ['c.trashed_at IS NULL', "COALESCE(c.distill_mode, 'auto') != 'off'"];
    const args: SQLInputValue[] = [];
    if (params.cwd) { clauses.push('COALESCE(e.cwd, c.cwd) = ?'); args.push(params.cwd); }
    if (params.excludeConversationId) { clauses.push('e.conversation_id != ?'); args.push(params.excludeConversationId); }
    if (params.partnerId) { clauses.push('(e.actor_id = ? OR e.actor_id = ?)'); args.push(params.partnerId, `partner:${params.partnerId}`); }
    const sql = `
      SELECT * FROM (
        SELECT e.conversation_id, c.title AS conversation_title, c.kind AS conversation_kind,
               COALESCE(e.cwd, c.cwd) AS effective_cwd, e.actor_id, e.entry_seq, e.summary,
               e.fact, e.inferred_intent, e.touched_files_json, e.created_at,
               ROW_NUMBER() OVER (PARTITION BY e.conversation_id, e.actor_id ORDER BY e.created_at DESC, e.entry_seq DESC) AS rn
        FROM group_blackboard_entries e
        INNER JOIN conversations c ON c.id = e.conversation_id
        WHERE ${clauses.join(' AND ')}
      ) sub WHERE sub.rn = 1 ORDER BY sub.created_at DESC, sub.entry_seq DESC LIMIT ?`;
    return (this.db.prepare(sql).all(...args, limit) as SqlRow[]).map(mapPeerActivityRow);
  }

  listRecentRawMessages(conversationId: string, limit: number): ChatMessageRecord[] {
    if (!Number.isFinite(limit) || Math.floor(limit) <= 0) return [];
    const safeLimit = Math.min(200, Math.floor(limit));
    const sql = `
      SELECT * FROM (
        SELECT * FROM messages
        WHERE conversation_id = ? AND sender_kind IN ('user', 'partner') AND LENGTH(TRIM(content)) > 0
        ORDER BY row_id DESC LIMIT ?
      ) sub ORDER BY sub.row_id ASC`;
    return (this.db.prepare(sql).all(conversationId, safeLimit) as SqlRow[]).map(mapMessageRow);
  }

  getConversationDistillMode(conversationId: string): ConversationDistillMode {
    const row = this.db.prepare('SELECT distill_mode FROM conversations WHERE id = ?').get(conversationId) as { distill_mode?: string } | undefined;
    return row?.distill_mode === 'off' ? 'off' : 'auto';
  }

  setConversationDistillMode(conversationId: string, mode: ConversationDistillMode): ConversationDistillMode {
    const res = this.db
      .prepare('UPDATE conversations SET distill_mode = ?, updated_at = ? WHERE id = ?')
      .run(mode, new Date().toISOString(), conversationId);
    if (Number(res.changes ?? 0) === 0) throw new Error(`Conversation not found: ${conversationId}`);
    return mode;
  }

  listDigests(options?: ListDigestsQueryOptions): BlackboardDigestRecord[] {
    const query = buildListDigestsQuery(this.db, options);
    if (query.earlyEmpty) return [];
    return (this.db.prepare(`SELECT * FROM group_blackboard_digests ${query.whereSql} ORDER BY scope_type ASC, key_id ASC`).all(...query.args) as SqlRow[]).map(mapDigestRow);
  }

  private nextDigestKeyId(scopeType: DigestScopeType, dbConvId: string, prefix: DigestPrefix): string {
    const rows = this.db
      .prepare('SELECT key_id FROM group_blackboard_digests WHERE scope_type = ? AND conversation_id = ? AND key_id LIKE ?')
      .all(scopeType, dbConvId, `${prefix}-%`) as Array<{ key_id?: string }>;
    let maxNum = 0;
    for (const r of rows) {
      const m = r.key_id?.match(/^[GWSU]-(\d+)$/);
      if (m) maxNum = Math.max(maxNum, Number(m[1]));
    }
    return `${prefix}-${maxNum + 1}`;
  }

  private upsertDigestRow(scopeType: DigestScopeType, dbConvId: string, keyId: string, content: string, now: string): BlackboardDigestRecord {
    this.db
      .prepare(
        `INSERT INTO group_blackboard_digests (id, scope_type, conversation_id, key_id, content, status, superseded_by, updated_at)
         VALUES (?, ?, ?, ?, ?, 'active', NULL, ?)
         ON CONFLICT(scope_type, conversation_id, key_id) DO UPDATE SET
           content = excluded.content, status = 'active', superseded_by = NULL, updated_at = excluded.updated_at`,
      )
      .run(`bb_d_${randomUUID()}`, scopeType, dbConvId, keyId, content, now);
    return mapDigestRow(
      this.db.prepare('SELECT * FROM group_blackboard_digests WHERE scope_type = ? AND conversation_id = ? AND key_id = ?')
        .get(scopeType, dbConvId, keyId) as SqlRow,
    );
  }

  private applyAddDigestPatch(
    conversationId: string,
    patch: Extract<DigestPatch, { op: 'ADD' }>,
    now: string,
  ): BlackboardDigestRecord {
    const requestedScope: DigestScopeType = patch.keyId?.startsWith('W-') ? 'workspace' : patch.scopeType;
    const target = resolveDigestWriteTarget(this.db, conversationId, requestedScope, patch.workspaceRoot);
    const prefix = patch.prefix ?? defaultDigestPrefixForScope(target.scopeType);
    const keyId = patch.keyId ?? this.nextDigestKeyId(target.scopeType, target.dbConvId, prefix);
    return this.upsertDigestRow(target.scopeType, target.dbConvId, keyId, patch.content, now);
  }

  private applyRevokeDigestPatch(
    target: { scopeType: DigestScopeType; dbConvId: string },
    targetKeyId: string,
    now: string,
  ): BlackboardDigestRecord | undefined {
    this.db
      .prepare("UPDATE group_blackboard_digests SET status = 'revoked', updated_at = ? WHERE scope_type = ? AND conversation_id = ? AND key_id = ?")
      .run(now, target.scopeType, target.dbConvId, targetKeyId);
    const row = this.db
      .prepare('SELECT * FROM group_blackboard_digests WHERE scope_type = ? AND conversation_id = ? AND key_id = ?')
      .get(target.scopeType, target.dbConvId, targetKeyId) as SqlRow | undefined;
    return row ? mapDigestRow(row) : undefined;
  }

  private applySinglePatch(conversationId: string, patch: DigestPatch, now: string): BlackboardDigestRecord | undefined {
    if (patch.op === 'ADD') return this.applyAddDigestPatch(conversationId, patch, now);
    const inferredScope = inferDigestScopeType(patch.targetKeyId, patch.scopeType);
    const target = resolveDigestWriteTarget(this.db, conversationId, inferredScope, patch.workspaceRoot);
    if (patch.op === 'REVOKE') return this.applyRevokeDigestPatch(target, patch.targetKeyId, now);
    const prefix = (patch.targetKeyId.match(/^([GWSU])-/)?.[1] as DigestPrefix | undefined) ?? defaultDigestPrefixForScope(target.scopeType);
    const newKeyId = patch.newKeyId ?? this.nextDigestKeyId(target.scopeType, target.dbConvId, prefix);
    this.db
      .prepare("UPDATE group_blackboard_digests SET status = 'superseded', superseded_by = ?, updated_at = ? WHERE scope_type = ? AND conversation_id = ? AND key_id = ?")
      .run(newKeyId, now, target.scopeType, target.dbConvId, patch.targetKeyId);
    return this.upsertDigestRow(target.scopeType, target.dbConvId, newKeyId, patch.content, now);
  }

  applyDigestPatches(conversationId: string, patches: readonly DigestPatch[]): BlackboardDigestRecord[] {
    if (patches.length === 0) return [];
    const touched = this.withTx(() => {
      const now = new Date().toISOString();
      const results: BlackboardDigestRecord[] = [];
      for (const patch of patches) {
        const record = this.applySinglePatch(conversationId, patch, now);
        if (record) results.push(record);
      }
      return results;
    });
    this.projectBlackboardJson(conversationId);
    return touched;
  }

  archiveEntries(conversationId: string, entryIds: readonly string[]): number {
    if (entryIds.length === 0) return 0;
    const placeholders = entryIds.map(() => '?').join(', ');
    const info = this.db
      .prepare(`UPDATE group_blackboard_entries SET archived = 1 WHERE conversation_id = ? AND id IN (${placeholders})`)
      .run(conversationId, ...entryIds);
    this.projectBlackboardJson(conversationId);
    return Number(info.changes ?? 0);
  }

  getCursor(conversationId: string, partnerId: string): PartnerGroupCursorRecord | undefined {
    const row = this.db
      .prepare('SELECT * FROM partner_group_cursors WHERE conversation_id = ? AND partner_id = ?')
      .get(conversationId, partnerId) as SqlRow | undefined;
    return row ? mapCursorRow(row) : undefined;
  }

  listCursors(conversationId: string): PartnerGroupCursorRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM partner_group_cursors WHERE conversation_id = ? AND partner_id != ? ORDER BY partner_id ASC')
      .all(conversationId, GROUP_EPOCH_SENTINEL_PARTNER_ID) as SqlRow[];
    return rows.map(mapCursorRow);
  }

  getGroupLeaseEpoch(conversationId: string): number {
    const row = this.db
      .prepare('SELECT COALESCE(MAX(lease_epoch), 0) AS epoch FROM partner_group_cursors WHERE conversation_id = ?')
      .get(conversationId) as { epoch?: number } | undefined;
    return row?.epoch ?? 0;
  }

  upsertCursor(input: {
    conversationId: string; partnerId: string; lastSeenEntrySeq?: number;
    leaseEpoch?: number; lastTurnAtMs?: number; estimatedTokens?: number;
  }): PartnerGroupCursorRecord {
    const existing = this.getCursor(input.conversationId, input.partnerId);
    const next: PartnerGroupCursorRecord = {
      conversationId: input.conversationId,
      partnerId: input.partnerId,
      lastSeenEntrySeq: pickNum(input.lastSeenEntrySeq, existing?.lastSeenEntrySeq, 0),
      leaseEpoch: pickNum(input.leaseEpoch, existing?.leaseEpoch, this.getGroupLeaseEpoch(input.conversationId)),
      lastTurnAtMs: pickNum(input.lastTurnAtMs, existing?.lastTurnAtMs, Date.now()),
      estimatedTokens: pickNum(input.estimatedTokens, existing?.estimatedTokens, 0),
    };
    this.db
      .prepare(
        `INSERT INTO partner_group_cursors (conversation_id, partner_id, last_seen_entry_seq, lease_epoch, last_turn_at_ms, estimated_tokens)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(conversation_id, partner_id) DO UPDATE SET
           last_seen_entry_seq = excluded.last_seen_entry_seq, lease_epoch = excluded.lease_epoch,
           last_turn_at_ms = excluded.last_turn_at_ms, estimated_tokens = excluded.estimated_tokens`,
      )
      .run(next.conversationId, next.partnerId, next.lastSeenEntrySeq, next.leaseEpoch, next.lastTurnAtMs, next.estimatedTokens);
    this.projectBlackboardJson(input.conversationId);
    return next;
  }

  deleteCursor(conversationId: string, partnerId: string): boolean {
    if (!partnerId || partnerId === GROUP_EPOCH_SENTINEL_PARTNER_ID) return false;
    const info = this.db
      .prepare('DELETE FROM partner_group_cursors WHERE conversation_id = ? AND partner_id = ?')
      .run(conversationId, partnerId);
    if (Number(info.changes ?? 0) === 0) return false;
    this.projectBlackboardJson(conversationId);
    return true;
  }

  pruneOrphanCursors(conversationId: string, activeMemberIds?: readonly string[]): string[] {
    let activeSet: Set<string>;
    if (activeMemberIds !== undefined) {
      activeSet = new Set(activeMemberIds);
    } else {
      try {
        const rows = this.db
          .prepare('SELECT partner_id FROM conversation_members WHERE conversation_id = ?')
          .all(conversationId) as Array<{ partner_id?: string }>;
        if (rows.length === 0) return [];
        activeSet = new Set(rows.map((r) => asString(r.partner_id)));
      } catch {
        return [];
      }
    }
    const pruned: string[] = [];
    for (const cursor of this.listCursors(conversationId)) {
      if (!activeSet.has(cursor.partnerId) && this.deleteCursor(conversationId, cursor.partnerId)) {
        pruned.push(cursor.partnerId);
      }
    }
    return pruned;
  }

  incrementGroupLeaseEpoch(conversationId: string): number {
    const nextEpoch = this.getGroupLeaseEpoch(conversationId) + 1;
    this.db
      .prepare(
        `INSERT INTO partner_group_cursors (conversation_id, partner_id, last_seen_entry_seq, lease_epoch, last_turn_at_ms, estimated_tokens)
         VALUES (?, ?, 0, ?, 0, 0)
         ON CONFLICT(conversation_id, partner_id) DO UPDATE SET lease_epoch = excluded.lease_epoch`,
      )
      .run(conversationId, GROUP_EPOCH_SENTINEL_PARTNER_ID, nextEpoch);
    this.projectBlackboardJson(conversationId);
    return nextEpoch;
  }

  projectBlackboardJson(conversationId: string, extras?: BlackboardProjectionExtras): string | undefined {
    if (!this.mbotDir || !SAFE_CONV_ID_RE.test(conversationId) || conversationId.includes('..')) return undefined;
    const outPath = path.join(this.mbotDir, 'groups', conversationId, 'blackboard.json');
    const provided = this.projectionExtrasProvider ? this.projectionExtrasProvider(conversationId) : undefined;
    const resolved = mergeProjectionExtras(extras, provided, () => this.affairsStore.listAffairs(conversationId));
    const entries = this.listEntries(conversationId, { archived: false, limit: 20, order: 'desc' })
      .reverse()
      .map((entry) => buildProjectedEntry(entry));
    const projection: BlackboardJsonProjection = {
      conversationId,
      leaseEpoch: this.getGroupLeaseEpoch(conversationId),
      ...(resolved.boardRevision !== undefined ? { boardRevision: resolved.boardRevision } : {}),
      updatedAt: new Date().toISOString(),
      digests: {
        global: this.listDigests({ scopeType: 'global', status: 'active' }),
        workspace: this.listDigests({ scopeType: 'workspace', conversationId, status: 'active' }),
        group: this.listDigests({ scopeType: 'group', conversationId, status: 'active' }),
      },
      entries,
      cursors: this.listCursors(conversationId),
      affairs: trimDiskBlackboardAffairs(resolved.affairs),
      ...(resolved.workflow !== undefined ? { workflow: resolved.workflow } : {}),
    };
    writeJsonAtomic(outPath, projection);
    projectGroupSharedMemoryIfEligible(this.db, { stateDir: this.mbotDir, conversationId, digests: [...projection.digests.global, ...(projection.digests.workspace ?? []), ...projection.digests.group] });
    return outPath;
  }
}
