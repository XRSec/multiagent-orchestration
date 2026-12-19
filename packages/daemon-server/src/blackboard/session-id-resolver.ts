/**
 * Purpose: Bidirectional resolver between MBot logical conversationId and physical harness session IDs/harnesses.
 * Context: Queries session_epochs and partner_thread_sessions (with conversation_members/partners fallback) across epochs.
 * Exports/Usage: Export ResolvedParticipantSession and SessionIdResolver from './session-id-resolver.ts'.
 * Prerequisites: Node >= 22.18.0 with built-in node:sqlite (DatabaseSync), ../db/blackboard-schema.ts, and ../db/schema.ts.
 */
import type { DatabaseSync } from 'node:sqlite';
import { initializeBlackboardSchema } from '../db/blackboard-schema.ts';
import { asNumber, asOptString, asString, type SqlRow } from '../db/schema.ts';

export interface ResolvedParticipantSession {
  readonly conversationId: string;
  readonly partnerId: string;
  readonly externalSessionId: string | null;
  readonly daemonSessionId: string | null;
  readonly harness: string | null;
  readonly epochNo: number;
  readonly status: 'active' | 'closed';
  readonly contextTokens: number;
  readonly createdAt: string;
  readonly closedAt: string | null;
}

interface ThreadSessionRow {
  readonly conversationId: string;
  readonly partnerId: string;
  readonly harness: string | null;
  readonly daemonSessionId: string;
  readonly externalSessionId: string | null;
  readonly updatedAt: string;
}

function mapThreadSessionRow(row: SqlRow): ThreadSessionRow {
  return {
    conversationId: asString(row.conversation_id),
    partnerId: asString(row.partner_id),
    harness: asOptString(row.harness) ?? null,
    daemonSessionId: asString(row.daemon_session_id),
    externalSessionId: asOptString(row.external_session_id) ?? null,
    updatedAt: asString(row.updated_at),
  };
}

function makeSessionDedupeKey(
  partnerId: string,
  externalSessionId: string | null,
  epochNo: number,
): string {
  return `${partnerId}::${externalSessionId ?? ''}::${epochNo}`;
}

export class SessionIdResolver {
  readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
    initializeBlackboardSchema(this.db);
  }

  private hasTable(tableName: string): boolean {
    const row = this.db
      .prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get(tableName) as { present?: number } | undefined;
    return row?.present === 1;
  }

  private lookupFallbackHarness(conversationId: string, partnerId: string): string | null {
    if (this.hasTable('conversation_members')) {
      const member = this.db
        .prepare('SELECT harness FROM conversation_members WHERE conversation_id = ? AND partner_id = ? LIMIT 1')
        .get(conversationId, partnerId) as { harness?: string | null } | undefined;
      if (member?.harness) return member.harness;
    }
    if (this.hasTable('partners')) {
      const partner = this.db
        .prepare('SELECT default_harness FROM partners WHERE partner_id = ? LIMIT 1')
        .get(partnerId) as { default_harness?: string | null } | undefined;
      if (partner?.default_harness) return partner.default_harness;
    }
    return null;
  }

  private listThreadSessions(conversationId: string, threadId: string | null): ThreadSessionRow[] {
    if (!this.hasTable('partner_thread_sessions')) return [];
    const rows = this.db
      .prepare(
        `SELECT conversation_id, partner_id, harness, daemon_session_id, external_session_id, updated_at
         FROM partner_thread_sessions
         WHERE conversation_id = ? AND thread_id IS ?
         ORDER BY updated_at ASC`,
      )
      .all(conversationId, threadId) as SqlRow[];
    return rows.map(mapThreadSessionRow);
  }

  private matchThreadSessionForEpoch(
    epochRow: SqlRow,
    threadRows: readonly ThreadSessionRow[],
  ): ThreadSessionRow | undefined {
    const partnerId = asString(epochRow.partner_id);
    const extId = asOptString(epochRow.external_session_id) ?? null;
    if (extId) {
      const exact = threadRows.find((t) => t.partnerId === partnerId && t.externalSessionId === extId);
      if (exact) return exact;
    }
    if (asString(epochRow.status) === 'active' && !extId) {
      return threadRows.find((t) => t.partnerId === partnerId);
    }
    return undefined;
  }

  private buildSessionFromEpoch(
    row: SqlRow,
    matchedPts: ThreadSessionRow | undefined,
  ): ResolvedParticipantSession {
    const conversationId = asString(row.conversation_id);
    const partnerId = asString(row.partner_id);
    const externalSessionId = resolveEpochSessionId(row, matchedPts);
    const harness =
      asOptString(row.harness) ??
      matchedPts?.harness ??
      this.lookupFallbackHarness(conversationId, partnerId);
    return {
      conversationId,
      partnerId,
      externalSessionId,
      daemonSessionId: matchedPts?.daemonSessionId ?? null,
      harness,
      epochNo: asNumber(row.epoch_no),
      status: asString(row.status) === 'closed' ? 'closed' : 'active',
      contextTokens: asNumber(row.context_tokens),
      createdAt: asString(row.created_at),
      closedAt: asOptString(row.closed_at) ?? null,
    };
  }

  private appendUnrecordedThreadSessions(
    threadRows: readonly ThreadSessionRow[],
    results: ResolvedParticipantSession[],
    seenKeys: Set<string>,
    seenExtByPartner: Set<string>,
    activePartnersWithEpoch: Set<string>,
    maxEpochByPartner: Map<string, number>,
  ): void {
    for (const pts of threadRows) {
      if (pts.externalSessionId && seenExtByPartner.has(`${pts.partnerId}::${pts.externalSessionId}`)) continue;
      if (!pts.externalSessionId && activePartnersWithEpoch.has(pts.partnerId)) continue;
      const nextEpoch = maxEpochByPartner.has(pts.partnerId) ? maxEpochByPartner.get(pts.partnerId)! + 1 : 0;
      const dedupeKey = makeSessionDedupeKey(pts.partnerId, pts.externalSessionId, nextEpoch);
      if (seenKeys.has(dedupeKey)) continue;
      seenKeys.add(dedupeKey);
      maxEpochByPartner.set(pts.partnerId, nextEpoch);
      results.push({
        conversationId: pts.conversationId,
        partnerId: pts.partnerId,
        externalSessionId: pts.externalSessionId,
        daemonSessionId: pts.daemonSessionId,
        harness: pts.harness ?? this.lookupFallbackHarness(pts.conversationId, pts.partnerId),
        epochNo: nextEpoch,
        status: 'active',
        contextTokens: 0,
        createdAt: pts.updatedAt,
        closedAt: null,
      });
    }
  }

  resolveConversationSessions(conversationId: string, threadId: string | null = null): readonly ResolvedParticipantSession[] {
    const epochRows = this.db
      .prepare(
        `SELECT * FROM session_epochs
         WHERE conversation_id = ? AND thread_id IS ?
         ORDER BY created_at ASC, epoch_no ASC, partner_id ASC`,
      )
      .all(conversationId, threadId) as SqlRow[];
    const threadRows = this.listThreadSessions(conversationId, threadId);
    const results: ResolvedParticipantSession[] = [];
    const seenKeys = new Set<string>();
    const seenExtByPartner = new Set<string>();
    const activePartnersWithEpoch = new Set<string>();
    const maxEpochByPartner = new Map<string, number>();

    for (const row of epochRows) {
      const resolved = this.buildSessionFromEpoch(row, this.matchThreadSessionForEpoch(row, threadRows));
      const dedupeKey = makeSessionDedupeKey(resolved.partnerId, resolved.externalSessionId, resolved.epochNo);
      if (seenKeys.has(dedupeKey)) continue;
      seenKeys.add(dedupeKey);
      if (resolved.externalSessionId) seenExtByPartner.add(`${resolved.partnerId}::${resolved.externalSessionId}`);
      if (resolved.status === 'active') activePartnersWithEpoch.add(resolved.partnerId);
      const prevMax = maxEpochByPartner.get(resolved.partnerId) ?? -1;
      if (resolved.epochNo > prevMax) maxEpochByPartner.set(resolved.partnerId, resolved.epochNo);
      results.push(resolved);
    }

    this.appendUnrecordedThreadSessions(
      threadRows,
      results,
      seenKeys,
      seenExtByPartner,
      activePartnersWithEpoch,
      maxEpochByPartner,
    );

    return results.sort(
      (a, b) =>
        a.createdAt.localeCompare(b.createdAt) ||
        a.epochNo - b.epochNo ||
        a.partnerId.localeCompare(b.partnerId),
    );
  }

  private findMatchedThreadSession(
    conversationId: string,
    partnerId: string,
    externalSessionId: string, threadId: string | null,
  ): ThreadSessionRow | undefined {
    if (!this.hasTable('partner_thread_sessions')) return undefined;
    const ptsRow = this.db
      .prepare(
        `SELECT conversation_id, partner_id, harness, daemon_session_id, external_session_id, updated_at
         FROM partner_thread_sessions
         WHERE conversation_id = ? AND partner_id = ? AND external_session_id = ? AND thread_id IS ?
         ORDER BY updated_at DESC LIMIT 1`,
      )
      .get(conversationId, partnerId, externalSessionId, threadId) as SqlRow | undefined;
    return ptsRow ? mapThreadSessionRow(ptsRow) : undefined;
  }

  private resolveFromThreadSessions(externalSessionId: string): ResolvedParticipantSession | null {
    if (!this.hasTable('partner_thread_sessions')) return null;
    const ptsRow = this.db
      .prepare(
        `SELECT conversation_id, partner_id, harness, daemon_session_id, external_session_id, updated_at
         FROM partner_thread_sessions
         WHERE external_session_id = ?
         ORDER BY updated_at DESC LIMIT 1`,
      )
      .get(externalSessionId) as SqlRow | undefined;
    if (!ptsRow) return null;
    const pts = mapThreadSessionRow(ptsRow);
    return {
      conversationId: pts.conversationId,
      partnerId: pts.partnerId,
      externalSessionId: pts.externalSessionId,
      daemonSessionId: pts.daemonSessionId,
      harness: pts.harness ?? this.lookupFallbackHarness(pts.conversationId, pts.partnerId),
      epochNo: 0,
      status: 'active',
      contextTokens: 0,
      createdAt: pts.updatedAt,
      closedAt: null,
    };
  }

  resolveByExternalSessionId(externalSessionId: string): ResolvedParticipantSession | null {
    const trimmed = externalSessionId.trim();
    if (!trimmed) return null;

    const epochRow = this.db
      .prepare(
        `SELECT * FROM session_epochs
         WHERE external_session_id = ?
         ORDER BY CASE WHEN status = 'active' THEN 0 ELSE 1 END ASC, epoch_no DESC, created_at DESC
         LIMIT 1`,
      )
      .get(trimmed) as SqlRow | undefined;

    if (epochRow) {
      const matchedPts = this.findMatchedThreadSession(
        asString(epochRow.conversation_id),
        asString(epochRow.partner_id),
        trimmed, asOptString(epochRow.thread_id) ?? null,
      );
      return this.buildSessionFromEpoch(epochRow, matchedPts);
    }

    return this.resolveFromThreadSessions(trimmed);
  }
}

function resolveEpochSessionId(row: SqlRow, matched?: ThreadSessionRow) {
  return asOptString(row.external_session_id) ?? matched?.externalSessionId ?? null;
}
