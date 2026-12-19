/**
 * Purpose: Pure row-mapping, append-parameter normalization, and pagination query builders for GroupBlackboardStore.
 * Context: Keeps every function in group-blackboard-store.ts within <= 50 lines and cyclomatic complexity <= 10.
 * Exports/Usage: Export mapEntryRow, prepareAppendEntryParams, buildPageEntriesQuery, and buildPageEntriesResult.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), ../db/schema.ts, and ./types.ts.
 */
import { randomUUID } from 'node:crypto';
import type { SQLInputValue, SQLOutputValue } from 'node:sqlite';
import { asNumber, asOptString, asString, parseJson, type SqlRow } from '../db/schema.ts';
import type { ExtendedAppendBlackboardEntryInput, ExtendedBlackboardEntryRecord } from './group-blackboard-store.ts';
import type { BlackboardEntryPayload, BlackboardPageResult, GroupAffairsSnapshot, GroupWorkflowSnapshot } from './types.ts';

import { addEntryScope, normalizeThreadId } from './thread-scope-helpers.ts';

export interface PageEntriesOptions {
  readonly threadId?: string | null;
  readonly cursor?: number;
  readonly limit?: number;
  readonly includeArchived?: boolean;
  readonly order?: 'asc' | 'desc';
}

export interface PageEntriesQuerySpec {
  readonly limit: number;
  readonly countSql: string;
  readonly countArgs: readonly SQLInputValue[];
  readonly pageSql: string;
  readonly pageArgs: readonly SQLInputValue[];
}

const orNull = <T>(value: T | undefined | null): T | null => value ?? null;
const orDefault = <T>(value: T | undefined | null, fallback: T): T => value ?? fallback;
const optStr = (value: SQLOutputValue | undefined): string | null => asOptString(value) ?? null;

function parseEntryPayload(raw: SQLOutputValue | undefined): BlackboardEntryPayload | null {
  if (typeof raw !== 'string' || raw.length === 0) return null;
  return parseJson<BlackboardEntryPayload | null>(raw, null);
}

function resolveTopic(rawTopic: SQLOutputValue | undefined, payload: BlackboardEntryPayload | null): string | null {
  const direct = asOptString(rawTopic);
  return direct !== undefined ? direct : (payload?.topic ?? null);
}

function normalizeSubIndex(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? Math.max(0, Math.floor(value)) : 0;
}

export function mapEntryRow(row: SqlRow): ExtendedBlackboardEntryRecord {
  const payload = parseEntryPayload(row.payload_json);
  return {
    id: asString(row.id), conversationId: asString(row.conversation_id), threadId: optStr(row.thread_id), entrySeq: asNumber(row.entry_seq),
    actorId: asString(row.actor_id), summary: asString(row.summary), rawMessageId: optStr(row.raw_message_id),
    rawBytes: asNumber(row.raw_bytes), touchedFiles: parseJson<string[]>(row.touched_files_json, []),
    archived: asNumber(row.archived) === 1, createdAt: asString(row.created_at),
    cwd: optStr(row.cwd), fact: optStr(row.fact), inferredIntent: optStr(row.inferred_intent),
    payload, affairId: optStr(row.affair_id), topic: resolveTopic(row.topic, payload),
    subIndex: normalizeSubIndex(row.sub_index),
  };
}

export function prepareAppendEntryParams(
  input: ExtendedAppendBlackboardEntryInput,
  entrySeq: number,
): { readonly id: string; readonly values: readonly SQLInputValue[] } {
  const id = orDefault(input.id, `bb_e_${randomUUID()}`);
  const createdAt = orDefault(input.createdAt, new Date().toISOString());
  const payloadJson = input.payload ? JSON.stringify(input.payload) : null;
  const topic = input.topic ?? input.payload?.topic ?? null;
  const values: SQLInputValue[] = [
    id, input.conversationId, normalizeThreadId(input.threadId), entrySeq, input.actorId, input.summary,
    orNull(input.cwd), orNull(input.fact), orNull(input.inferredIntent),
    orNull(input.rawMessageId), orDefault(input.rawBytes, 0),
    JSON.stringify(orDefault(input.touchedFiles, [])),
    payloadJson, orNull(input.affairId), topic, normalizeSubIndex(input.subIndex), createdAt,
  ];
  return { id, values };
}

export function buildPageEntriesQuery(conversationId: string, options?: PageEntriesOptions): PageEntriesQuerySpec {
  const limit = Math.max(1, Math.min(200, orDefault(options?.limit, 20)));
  const isAsc = options?.order === 'asc';
  const dir = isAsc ? 'ASC' : 'DESC';
  const clauses = options?.includeArchived ? ['conversation_id = ?'] : ['conversation_id = ?', 'archived = 0'];
  const baseArgs: SQLInputValue[] = [conversationId];
  addEntryScope(clauses, baseArgs, options);
  const pageClauses = [...clauses];
  const pageArgs = [...baseArgs];
  if (options?.cursor !== undefined) {
    pageClauses.push(isAsc ? 'entry_seq > ?' : 'entry_seq < ?');
    pageArgs.push(options.cursor);
  }
  return {
    limit,
    countSql: `SELECT COUNT(*) AS cnt FROM group_blackboard_entries WHERE ${clauses.join(' AND ')}`,
    countArgs: baseArgs,
    pageSql: `SELECT * FROM group_blackboard_entries WHERE ${pageClauses.join(' AND ')} ORDER BY entry_seq ${dir} LIMIT ?`,
    pageArgs: [...pageArgs, limit + 1],
  };
}

export function buildPageEntriesResult(rows: readonly SqlRow[], limit: number, total: number): BlackboardPageResult {
  const hasMore = rows.length > limit;
  const entries = (hasMore ? rows.slice(0, limit) : rows).map(mapEntryRow);
  const nextCursor = hasMore && entries.length > 0 ? entries[entries.length - 1].entrySeq : null;
  return { entries, nextCursor, total };
}

export function mergeProjectionExtras(
  extras: { readonly affairs?: GroupAffairsSnapshot; readonly workflow?: GroupWorkflowSnapshot | null; readonly boardRevision?: number } | undefined,
  provided: { readonly affairs?: GroupAffairsSnapshot; readonly workflow?: GroupWorkflowSnapshot | null; readonly boardRevision?: number } | undefined,
  fallbackAffairs: () => GroupAffairsSnapshot,
): { readonly affairs: GroupAffairsSnapshot; readonly workflow?: GroupWorkflowSnapshot | null; readonly boardRevision?: number } {
  const e = extras ?? {};
  const p = provided ?? {};
  return {
    affairs: e.affairs ?? p.affairs ?? fallbackAffairs(),
    workflow: e.workflow !== undefined ? e.workflow : p.workflow,
    boardRevision: e.boardRevision ?? p.boardRevision,
  };
}
