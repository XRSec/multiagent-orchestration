/**
 * Purpose: Distilled-first evidence selection and bounded (120 items / 80 KB) micro-batch slicing for memory curation.
 * Context: Excludes raw partner dumps when entries exist, isolates partner group evidence to direct mentions/replies/entries, and advances via composite (stamp, id) cursors.
 * Exports/Usage: Export MAX_EVIDENCE_ITEMS_PER_RUN, MAX_EVIDENCE_BYTES_PER_RUN, VISIBLE_CONVERSATION_SQL, SelectEvidenceBatchResult, and selectEvidenceBatch.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly TS, node:sqlite), ./message-trimmer.ts, ./memory-curation-pagination.ts, and ../scheduler/memory-curation-scope.ts.
 */
import type { DatabaseSync } from 'node:sqlite';
import type { MemoryScope } from '../scheduler/memory-curation-scope.ts';
import { capEvidenceItem } from './memory-curation-pagination.ts';
import { trimMessageForDistiller } from './message-trimmer.ts';

export const MAX_EVIDENCE_ITEMS_PER_RUN = 120;
export const MAX_EVIDENCE_BYTES_PER_RUN = 80_000;

export const VISIBLE_CONVERSATION_SQL = `c.trashed_at IS NULL
  AND COALESCE(json_extract(c.meta_json,'$.hidden'),0)=0
  AND COALESCE(json_extract(c.meta_json,'$.ephemeral'),0)=0
  AND COALESCE(json_extract(c.meta_json,'$.sourceSession'),0)=0
  AND COALESCE(json_extract(c.meta_json,'$.origin'),'') NOT IN ('routine','system','companion')
  AND COALESCE(json_extract(c.meta_json,'$.callerKind'),'') NOT IN ('routine','system','companion')`;

const VISIBLE_MESSAGE_SQL = `COALESCE(json_extract(m.meta_json,'$.sourceSynced'),0)=0
  AND COALESCE(json_extract(m.meta_json,'$.origin'),'') NOT IN ('routine','system','companion')
  AND COALESCE(json_extract(m.meta_json,'$.callerKind'),'') NOT IN ('routine','system','companion')`;

export interface EvidenceRow extends Record<string, unknown> {
  readonly kind: string;
  readonly conversation_id: string;
  readonly stamp: string;
  readonly id: string;
  readonly actor: string | null;
  readonly content: string;
  readonly detail: unknown;
}

export interface SelectEvidenceBatchResult {
  readonly batch: readonly EvidenceRow[];
  readonly snapshotBound: string;
  readonly lastEvidenceId: string;
  readonly hasBacklog: boolean;
  readonly remainingCount: number;
}

interface RawCandidateMessageRow {
  readonly conversation_id: string;
  readonly stamp: string;
  readonly id: string;
  readonly actor: string | null;
  readonly content: string;
  readonly detail: string;
  readonly meta_json: string | null;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function parseMetaObject(raw: string | null): Record<string, unknown> | undefined {
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

function hasDirectMentionToken(content: string, targetId: string): boolean {
  const escaped = escapeRegExp(targetId);
  const re = new RegExp(`(?:^|[^a-zA-Z0-9_.-])@${escaped}(?=$|[^a-zA-Z0-9_.-]|\\.(?![a-zA-Z0-9_-]))`);
  return re.test(content);
}

function extractReplyToId(meta: Record<string, unknown> | undefined): string | undefined {
  if (!meta) return undefined;
  if (typeof meta.replyTo === 'string' && meta.replyTo.trim()) return meta.replyTo.trim();
  if (typeof meta.reply_to_message_id === 'string' && meta.reply_to_message_id.trim()) {
    return meta.reply_to_message_id.trim();
  }
  if (meta.replyTo && typeof meta.replyTo === 'object' && !Array.isArray(meta.replyTo)) {
    const nested = (meta.replyTo as Record<string, unknown>).id;
    if (typeof nested === 'string' && nested.trim()) return nested.trim();
  }
  return undefined;
}

function isHumanMessageTargetingPartner(
  db: DatabaseSync,
  row: RawCandidateMessageRow,
  targetId: string,
): boolean {
  if (hasDirectMentionToken(row.content, targetId)) return true;
  const meta = parseMetaObject(row.meta_json);
  if (Array.isArray(meta?.targetPartnerIds) && meta.targetPartnerIds.includes(targetId)) {
    return true;
  }
  const replyToId = extractReplyToId(meta);
  if (!replyToId) return false;
  const parent = db
    .prepare(
      `SELECT 1 FROM messages
       WHERE conversation_id = ? AND id = ? AND sender_kind = 'partner' AND sender_id = ? LIMIT 1`,
    )
    .get(row.conversation_id, replyToId, targetId);
  return Boolean(parent);
}

function trimMessageEvidenceRow(row: EvidenceRow): EvidenceRow {
  if (row.kind !== 'message') return row;
  const trimmed = trimMessageForDistiller(String(row.content ?? ''), row.id);
  return { ...row, content: trimmed.text };
}

function compareEvidenceRows(a: EvidenceRow, b: EvidenceRow): number {
  if (a.stamp !== b.stamp) return a.stamp < b.stamp ? -1 : 1;
  if (a.id !== b.id) return a.id < b.id ? -1 : 1;
  return 0;
}

function selectGroupEvidence(
  db: DatabaseSync,
  targetId: string,
  since: string,
  sinceId: string,
  bound: string,
): EvidenceRow[] {
  const args = { $id: targetId, $since: since, $sinceId: sinceId, $bound: bound };
  const rows = db.prepare(
    `WITH targets AS (
       SELECT c.id, COALESCE(c.distill_mode, 'auto') AS distill_mode
       FROM conversations c
       WHERE ${VISIBLE_CONVERSATION_SQL}
         AND (c.id = $id OR json_extract(c.meta_json, '$.sourceGroupId') = $id)
     )
     SELECT 'message' AS kind, m.conversation_id, m.created_at AS stamp, m.id,
            m.sender_id AS actor, m.content, m.sender_kind AS detail
     FROM messages m
     JOIN targets t ON t.id = m.conversation_id
     WHERE ((m.created_at > $since) OR (m.created_at = $since AND m.id > $sinceId))
       AND m.created_at <= $bound
       AND ${VISIBLE_MESSAGE_SQL}
       AND (
         m.sender_kind IN ('human', 'user')
         OR (
           m.sender_kind = 'partner'
           AND (
             t.distill_mode = 'off'
             OR NOT EXISTS (
               SELECT 1 FROM group_blackboard_entries e
               WHERE e.conversation_id = m.conversation_id
                 AND ((e.created_at > $since) OR (e.created_at = $since AND e.id > $sinceId))
                 AND e.created_at <= $bound
             )
           )
         )
       )
     UNION ALL
     SELECT 'entry' AS kind, e.conversation_id, e.created_at AS stamp, e.id,
            e.actor_id AS actor, e.summary AS content, e.entry_seq AS detail
     FROM group_blackboard_entries e
     WHERE e.conversation_id IN (SELECT id FROM targets)
       AND ((e.created_at > $since) OR (e.created_at = $since AND e.id > $sinceId))
       AND e.created_at <= $bound
     UNION ALL
     SELECT 'done' AS kind, a.conversation_id, a.updated_at AS stamp, a.affair_key AS id,
            a.owner AS actor, a.title AS content, a.outcome AS detail
     FROM group_blackboard_affairs a
     WHERE a.conversation_id IN (SELECT id FROM targets)
       AND a.status = 'done'
       AND ((a.updated_at > $since) OR (a.updated_at = $since AND a.affair_key > $sinceId))
       AND a.updated_at <= $bound
     ORDER BY stamp ASC, id ASC`,
  ).all(args) as unknown as EvidenceRow[];
  return rows.map(trimMessageEvidenceRow);
}

function selectPartnerDmEvidence(
  db: DatabaseSync,
  targetId: string,
  since: string,
  sinceId: string,
  bound: string,
): EvidenceRow[] {
  const args = { $id: targetId, $since: since, $sinceId: sinceId, $bound: bound };
  return db.prepare(
    `WITH dm_targets AS (
       SELECT c.id
       FROM conversations c
       WHERE ${VISIBLE_CONVERSATION_SQL}
         AND c.kind = 'dm'
         AND EXISTS (
           SELECT 1 FROM conversation_members cm
           WHERE cm.conversation_id = c.id AND cm.partner_id = $id
         )
     )
     SELECT 'message' AS kind, m.conversation_id, m.created_at AS stamp, m.id,
            m.sender_id AS actor, m.content, m.sender_kind AS detail
     FROM messages m
     WHERE m.conversation_id IN (SELECT id FROM dm_targets)
       AND ((m.created_at > $since) OR (m.created_at = $since AND m.id > $sinceId))
       AND m.created_at <= $bound
       AND ${VISIBLE_MESSAGE_SQL}
       AND (
         m.sender_kind IN ('human', 'user')
         OR (
           m.sender_kind = 'partner' AND m.sender_id = $id
           AND NOT EXISTS (
             SELECT 1 FROM group_blackboard_entries e
             WHERE e.conversation_id = m.conversation_id
               AND ((e.created_at > $since) OR (e.created_at = $since AND e.id > $sinceId))
               AND e.created_at <= $bound
           )
         )
       )
     UNION ALL
     SELECT 'entry' AS kind, e.conversation_id, e.created_at AS stamp, e.id,
            e.actor_id AS actor, e.summary AS content, e.entry_seq AS detail
     FROM group_blackboard_entries e
     WHERE e.conversation_id IN (SELECT id FROM dm_targets)
       AND ((e.created_at > $since) OR (e.created_at = $since AND e.id > $sinceId))
       AND e.created_at <= $bound`,
  ).all(args) as unknown as EvidenceRow[];
}

function selectPartnerGroupFallbackReplies(
  db: DatabaseSync,
  targetId: string,
  since: string,
  sinceId: string,
  bound: string,
): EvidenceRow[] {
  return db.prepare(
    `WITH group_targets AS (
       SELECT c.id, COALESCE(c.distill_mode, 'auto') AS distill_mode
       FROM conversations c
       WHERE ${VISIBLE_CONVERSATION_SQL}
         AND c.kind = 'group'
         AND EXISTS (
           SELECT 1 FROM conversation_members cm
           WHERE cm.conversation_id = c.id AND cm.partner_id = $id
         )
     )
     SELECT 'message' AS kind, m.conversation_id, m.created_at AS stamp, m.id,
            m.sender_id AS actor, m.content, m.sender_kind AS detail
     FROM messages m
     JOIN group_targets t ON t.id = m.conversation_id
     WHERE m.sender_kind = 'partner' AND m.sender_id = $id
       AND ((m.created_at > $since) OR (m.created_at = $since AND m.id > $sinceId))
       AND m.created_at <= $bound
       AND ${VISIBLE_MESSAGE_SQL}
       AND (
         t.distill_mode = 'off'
         OR NOT EXISTS (
           SELECT 1 FROM group_blackboard_entries e
           WHERE e.conversation_id = m.conversation_id
             AND e.actor_id IN ($id, $actorId)
             AND ((e.created_at > $since) OR (e.created_at = $since AND e.id > $sinceId))
             AND e.created_at <= $bound
         )
       )`,
  ).all({ $id: targetId, $actorId: `partner:${targetId}`, $since: since, $sinceId: sinceId, $bound: bound }) as unknown as EvidenceRow[];
}

function selectPartnerGroupEvidence(
  db: DatabaseSync,
  targetId: string,
  since: string,
  sinceId: string,
  bound: string,
): EvidenceRow[] {
  const args = { $id: targetId, $actorId: `partner:${targetId}`, $since: since, $sinceId: sinceId, $bound: bound };
  const entryRows = db.prepare(
    `WITH group_targets AS (
       SELECT c.id
       FROM conversations c
       WHERE ${VISIBLE_CONVERSATION_SQL}
         AND c.kind = 'group'
         AND EXISTS (
           SELECT 1 FROM conversation_members cm
           WHERE cm.conversation_id = c.id AND cm.partner_id = $id
         )
     )
     SELECT 'entry' AS kind, e.conversation_id, e.created_at AS stamp, e.id,
            e.actor_id AS actor, e.summary AS content, e.entry_seq AS detail
     FROM group_blackboard_entries e
     WHERE e.conversation_id IN (SELECT id FROM group_targets)
       AND e.actor_id IN ($id, $actorId)
       AND ((e.created_at > $since) OR (e.created_at = $since AND e.id > $sinceId))
       AND e.created_at <= $bound`,
  ).all(args) as unknown as EvidenceRow[];

  const candidateMessages = db.prepare(
    `WITH group_targets AS (
       SELECT c.id
       FROM conversations c
       WHERE ${VISIBLE_CONVERSATION_SQL}
         AND c.kind = 'group'
         AND EXISTS (
           SELECT 1 FROM conversation_members cm
           WHERE cm.conversation_id = c.id AND cm.partner_id = $id
         )
     )
     SELECT m.conversation_id, m.created_at AS stamp, m.id,
            m.sender_id AS actor, m.content, m.sender_kind AS detail, m.meta_json
     FROM messages m
     WHERE m.conversation_id IN (SELECT id FROM group_targets)
       AND m.sender_kind IN ('human', 'user')
       AND ((m.created_at > $since) OR (m.created_at = $since AND m.id > $sinceId))
       AND m.created_at <= $bound
       AND ${VISIBLE_MESSAGE_SQL}`,
  ).all({ $id: args.$id, $since: since, $sinceId: sinceId, $bound: bound }) as unknown as RawCandidateMessageRow[];

  const targetedMessages: EvidenceRow[] = [];
  for (const row of candidateMessages) {
    if (!isHumanMessageTargetingPartner(db, row, targetId)) continue;
    targetedMessages.push({
      kind: 'message',
      conversation_id: row.conversation_id,
      stamp: row.stamp,
      id: row.id,
      actor: row.actor,
      content: row.content,
      detail: row.detail,
    });
  }
  const fallbackReplies = selectPartnerGroupFallbackReplies(db, targetId, since, sinceId, bound);
  return [...entryRows, ...targetedMessages, ...fallbackReplies];
}

function selectPartnerEvidence(
  db: DatabaseSync,
  targetId: string,
  since: string,
  sinceId: string,
  bound: string,
): EvidenceRow[] {
  const combined = [
    ...selectPartnerDmEvidence(db, targetId, since, sinceId, bound),
    ...selectPartnerGroupEvidence(db, targetId, since, sinceId, bound),
  ];
  combined.sort(compareEvidenceRows);
  return combined.map(trimMessageEvidenceRow);
}

export function selectEvidenceBatch(
  db: DatabaseSync,
  scope: MemoryScope,
  since: string,
  sinceId: string,
  now: string,
): SelectEvidenceBatchResult {
  const pending = scope.mode === 'group'
    ? selectGroupEvidence(db, scope.targetId, since, sinceId, now)
    : selectPartnerEvidence(db, scope.targetId, since, sinceId, now);

  const batch: EvidenceRow[] = [];
  let usedBytes = 0;
  for (const row of pending) {
    if (batch.length >= MAX_EVIDENCE_ITEMS_PER_RUN) break;
    const rowBytes = Buffer.byteLength(JSON.stringify(capEvidenceItem(row).item), 'utf8');
    if (batch.length > 0 && usedBytes + rowBytes > MAX_EVIDENCE_BYTES_PER_RUN) break;
    batch.push(row);
    usedBytes += rowBytes;
  }

  const truncated = batch.length < pending.length;
  const lastRow = batch.length > 0 ? batch[batch.length - 1] : undefined;
  return {
    batch,
    snapshotBound: truncated && lastRow ? lastRow.stamp : now,
    lastEvidenceId: lastRow ? lastRow.id : sinceId,
    hasBacklog: truncated,
    remainingCount: truncated ? pending.length - batch.length : 0,
  };
}
