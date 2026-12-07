/**
 * Purpose: SQLite WAL-backed EpochStore managing KV-cache-preserving rolling session epochs.
 * Context: Tracks physical harness session epochs (epoch_no, context_tokens, handoff_packet_json) per conversation and partner.
 * Exports/Usage: Export SessionEpochStatus, SessionEpochRecord, RotateEpochInput, and EpochStore from './epoch-store.ts'.
 * Prerequisites: Node >= 22.18.0 with built-in node:sqlite (DatabaseSync), ../db/blackboard-schema.ts, and ../db/schema.ts.
 */
import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { initializeBlackboardSchema } from '../db/blackboard-schema.ts';
import { asNumber, asOptNumber, asOptString, asString, type SqlRow } from '../db/schema.ts';

export type SessionEpochStatus = 'active' | 'closed';

export interface SessionEpochRecord {
  readonly id: string;
  readonly conversationId: string;
  readonly partnerId: string;
  readonly epochNo: number;
  readonly externalSessionId: string | null;
  readonly harness: string | null;
  readonly contextTokens: number;
  readonly startEntrySeq: number;
  readonly endEntrySeq: number | null;
  readonly handoffPacketJson: string | null;
  readonly status: SessionEpochStatus;
  readonly createdAt: string;
  readonly closedAt: string | null;
}

export interface RotateEpochInput {
  readonly conversationId: string;
  readonly partnerId: string;
  readonly endEntrySeq: number;
  readonly handoffPacketJson?: string | null;
  readonly nextExternalSessionId?: string | null;
  readonly nextHarness?: string | null;
  readonly harness?: string | null;
}

function mapEpochRow(row: SqlRow): SessionEpochRecord {
  return {
    id: asString(row.id),
    conversationId: asString(row.conversation_id),
    partnerId: asString(row.partner_id),
    epochNo: asNumber(row.epoch_no),
    externalSessionId: asOptString(row.external_session_id) ?? null,
    harness: asOptString(row.harness) ?? null,
    contextTokens: asNumber(row.context_tokens),
    startEntrySeq: asNumber(row.start_entry_seq),
    endEntrySeq: asOptNumber(row.end_entry_seq) ?? null,
    handoffPacketJson: asOptString(row.handoff_packet_json) ?? null,
    status: (asString(row.status) === 'closed' ? 'closed' : 'active') as SessionEpochStatus,
    createdAt: asString(row.created_at),
    closedAt: asOptString(row.closed_at) ?? null,
  };
}

export class EpochStore {
  readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
    initializeBlackboardSchema(this.db);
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

  private getById(epochId: string): SessionEpochRecord | undefined {
    const row = this.db
      .prepare('SELECT * FROM session_epochs WHERE id = ?')
      .get(epochId) as SqlRow | undefined;
    return row ? mapEpochRow(row) : undefined;
  }

  private getMaxEpochNo(conversationId: string, partnerId: string): number {
    const row = this.db
      .prepare(
        'SELECT MAX(epoch_no) AS max_epoch FROM session_epochs WHERE conversation_id = ? AND partner_id = ?',
      )
      .get(conversationId, partnerId) as { max_epoch?: number | null } | undefined;
    return typeof row?.max_epoch === 'number' ? row.max_epoch : -1;
  }

  getActiveEpoch(conversationId: string, partnerId: string): SessionEpochRecord | undefined {
    const row = this.db
      .prepare(
        `SELECT * FROM session_epochs
         WHERE conversation_id = ? AND partner_id = ? AND status = 'active'
         ORDER BY epoch_no DESC LIMIT 1`,
      )
      .get(conversationId, partnerId) as SqlRow | undefined;
    return row ? mapEpochRow(row) : undefined;
  }

  ensureActiveEpoch(
    conversationId: string,
    partnerId: string,
    startEntrySeq = 0,
    harness?: string | null,
  ): SessionEpochRecord {
    return this.withTx(() => {
      const existing = this.getActiveEpoch(conversationId, partnerId);
      if (existing) {
        if (harness && !existing.harness) {
          this.db.prepare('UPDATE session_epochs SET harness = ? WHERE id = ?').run(harness, existing.id);
          return this.getById(existing.id)!;
        }
        return existing;
      }
      const nextEpochNo = this.getMaxEpochNo(conversationId, partnerId) + 1;
      const id = `epoch_${randomUUID()}`;
      const createdAt = new Date().toISOString();
      this.db
        .prepare(
          `INSERT INTO session_epochs
             (id, conversation_id, partner_id, epoch_no, external_session_id, harness, context_tokens, start_entry_seq, end_entry_seq, handoff_packet_json, status, created_at, closed_at)
           VALUES (?, ?, ?, ?, NULL, ?, 0, ?, NULL, NULL, 'active', ?, NULL)`,
        )
        .run(id, conversationId, partnerId, nextEpochNo, harness ?? null, startEntrySeq, createdAt);
      return this.getById(id)!;
    });
  }

  updateEpochTokens(
    epochId: string,
    contextTokens: number,
    externalSessionId?: string | null,
    options?: { reset?: boolean; harness?: string | null },
    harness?: string | null,
  ): SessionEpochRecord | undefined {
    const safeTokens = Math.max(0, Math.floor(contextTokens));
    const tokenExpr = options?.reset ? '?' : 'MAX(context_tokens, ?)';
    const nextHarness = harness ?? options?.harness ?? null;
    this.db
      .prepare(
        `UPDATE session_epochs
         SET context_tokens = ${tokenExpr},
             external_session_id = COALESCE(?, external_session_id),
             harness = COALESCE(?, harness)
         WHERE id = ?`,
      )
      .run(safeTokens, externalSessionId ?? null, nextHarness, epochId);
    return this.getById(epochId);
  }

  savePrewarmedHandoff(epochId: string, handoffPacketJson: string): SessionEpochRecord | undefined {
    this.db
      .prepare('UPDATE session_epochs SET handoff_packet_json = ? WHERE id = ?')
      .run(handoffPacketJson, epochId);
    return this.getById(epochId);
  }

  rotateEpoch(input: RotateEpochInput): SessionEpochRecord {
    return this.withTx(() => {
      const now = new Date().toISOString();
      const active = this.getActiveEpoch(input.conversationId, input.partnerId);
      if (active) {
        this.db
          .prepare(
            `UPDATE session_epochs
             SET status = 'closed',
                 end_entry_seq = ?,
                 handoff_packet_json = COALESCE(?, handoff_packet_json),
                 closed_at = ?
             WHERE id = ?`,
          )
          .run(input.endEntrySeq, input.handoffPacketJson ?? null, now, active.id);
      }
      this.db
        .prepare(
          `UPDATE session_epochs
           SET status = 'closed', closed_at = COALESCE(closed_at, ?)
           WHERE conversation_id = ? AND partner_id = ? AND status = 'active'`,
        )
        .run(now, input.conversationId, input.partnerId);
      const nextEpochNo = active
        ? active.epochNo + 1
        : this.getMaxEpochNo(input.conversationId, input.partnerId) + 1;
      const id = `epoch_${randomUUID()}`;
      const nextHarness = input.nextHarness ?? input.harness ?? null;
      this.db
        .prepare(
          `INSERT INTO session_epochs
             (id, conversation_id, partner_id, epoch_no, external_session_id, harness, context_tokens, start_entry_seq, end_entry_seq, handoff_packet_json, status, created_at, closed_at)
           VALUES (?, ?, ?, ?, ?, ?, 0, ?, NULL, NULL, 'active', ?, NULL)`,
        )
        .run(
          id,
          input.conversationId,
          input.partnerId,
          nextEpochNo,
          input.nextExternalSessionId ?? null,
          nextHarness,
          input.endEntrySeq,
          now,
        );
      return this.getById(id)!;
    });
  }

  listEpochs(conversationId: string, partnerId?: string): SessionEpochRecord[] {
    const rows = partnerId
      ? (this.db
          .prepare(
            'SELECT * FROM session_epochs WHERE conversation_id = ? AND partner_id = ? ORDER BY epoch_no ASC',
          )
          .all(conversationId, partnerId) as SqlRow[])
      : (this.db
          .prepare(
            'SELECT * FROM session_epochs WHERE conversation_id = ? ORDER BY partner_id ASC, epoch_no ASC',
          )
          .all(conversationId) as SqlRow[]);
    return rows.map(mapEpochRow);
  }
}
