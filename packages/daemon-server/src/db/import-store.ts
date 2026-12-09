/**
 * Purpose: SQLite persistence store for session_imports, batch imported message insertion, and broker replay cursor lookup.
 * Context: Keeps import metadata and trajectory batching cleanly separated from DaemonSqliteStore size budgets.
 * Exports/Usage: Export DaemonImportStore from './import-store.ts' or './index.ts'.
 * Prerequisites: Node >= 22.18.0 built-in node:sqlite, ./sqlite-store.ts, ./schema.ts, and ../imports/types.ts.
 */
import { randomUUID } from 'node:crypto';
import type { ChatMessageRecord, SessionImportRecord } from '../contracts.ts';
import {
  normalizeImportSourceId,
  type ImportSourceId,
  type LegacyImportSourceId,
  type ParsedImportedMessage,
} from '../imports/types.ts';
import { asNumber, mapSessionImportRow, type SqlRow } from './schema.ts';
import type { DaemonSqliteStore } from './sqlite-store.ts';

export class DaemonImportStore {
  readonly #store: DaemonSqliteStore;

  constructor(store: DaemonSqliteStore) {
    this.#store = store;
  }

  upsertSessionImport(record: SessionImportRecord): SessionImportRecord {
    this.#store.db.prepare(
      `INSERT INTO session_imports (
         import_id, source, external_id, conversation_id, partner_id, harness, cwd,
         use_default_agent, detected_agent, model, app_data_dir, has_global_agent_file,
         pending_import_handoff, imported_message_count, imported_tool_call_count, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(source, external_id) DO UPDATE SET
         import_id = excluded.import_id,
         conversation_id = excluded.conversation_id,
         partner_id = excluded.partner_id,
         harness = excluded.harness,
         cwd = excluded.cwd,
         use_default_agent = excluded.use_default_agent,
         detected_agent = excluded.detected_agent,
         model = excluded.model,
         app_data_dir = excluded.app_data_dir,
         has_global_agent_file = excluded.has_global_agent_file,
         pending_import_handoff = excluded.pending_import_handoff,
         imported_message_count = excluded.imported_message_count,
         imported_tool_call_count = excluded.imported_tool_call_count,
         updated_at = excluded.updated_at`,
    ).run(
      record.importId, record.source, record.externalId, record.conversationId, record.partnerId,
      record.harness, record.cwd, record.useDefaultAgent ? 1 : 0, record.detectedAgent, record.model,
      record.appDataDir ?? null, record.hasGlobalAgentFile ? 1 : 0, record.pendingImportHandoff ? 1 : 0,
      record.importedMessageCount, record.importedToolCallCount, record.createdAt, record.updatedAt,
    );
    return record;
  }

  getSessionImportBySource(source: LegacyImportSourceId, externalId: string): SessionImportRecord | undefined {
    const normalized: ImportSourceId = normalizeImportSourceId(source);
    const aliases = normalized === 'antigravity' ? ['antigravity', 'antigravity-cli'] : ['claude', 'claude-code'];
    const row = this.#store.db
      .prepare(
        `SELECT si.*
         FROM session_imports si
         INNER JOIN conversations c ON c.id = si.conversation_id
         WHERE si.source IN (?, ?)
           AND LOWER(si.external_id) = LOWER(?)
           AND c.trashed_at IS NULL`,
      )
      .get(aliases[0], aliases[1], externalId) as SqlRow | undefined;
    return row ? mapSessionImportRow(row) : undefined;
  }

  getSessionImportByConversationId(conversationId: string): SessionImportRecord | undefined {
    const row = this.#store.db
      .prepare('SELECT * FROM session_imports WHERE conversation_id = ?')
      .get(conversationId) as SqlRow | undefined;
    return row ? mapSessionImportRow(row) : undefined;
  }

  listSessionImports(): SessionImportRecord[] {
    const rows = this.#store.db
      .prepare(
        `SELECT si.*
         FROM session_imports si
         INNER JOIN conversations c ON c.id = si.conversation_id
         WHERE c.trashed_at IS NULL
         ORDER BY si.updated_at DESC`,
      )
      .all() as SqlRow[];
    return rows.map(mapSessionImportRow);
  }

  getImportedExternalIdMap(): Map<string, string> {
    const map = new Map<string, string>();
    for (const item of this.listSessionImports()) {
      map.set(item.externalId.toLowerCase(), item.conversationId);
    }
    return map;
  }

  markImportHandoffCompleted(conversationId: string): void {
    this.#store.db
      .prepare('UPDATE session_imports SET pending_import_handoff = 0, updated_at = ? WHERE conversation_id = ?')
      .run(new Date().toISOString(), conversationId);
  }

  deleteConversationForReimport(conversationId: string): void {
    this.#store.db.prepare('DELETE FROM conversations WHERE id = ?').run(conversationId);
  }

  batchAppendImportedMessages(
    conversationId: string,
    messages: readonly ParsedImportedMessage[],
  ): ChatMessageRecord[] {
    return this.#store.withTransaction(() => {
      const streamSeq = this.#store.getLatestStreamSeq();
      const inserted: ChatMessageRecord[] = [];
      const stmt = this.#store.db.prepare(
        `INSERT INTO messages (id, stream_seq, conversation_id, thread_id, sender_kind, sender_id,
           content, mentions_json, client_msg_id, turn_id, meta_json, created_at)
         VALUES (?, ?, ?, NULL, ?, ?, ?, '[]', NULL, ?, ?, ?)`,
      );
      for (const msg of messages) {
        const id = `msg_${randomUUID()}`;
        const res = stmt.run(
          id, streamSeq, conversationId, msg.senderKind, msg.senderId,
          msg.content, msg.turnId ?? null, msg.meta ? JSON.stringify(msg.meta) : null, msg.createdAt,
        );
        inserted.push({
          rowId: Number(res.lastInsertRowid),
          id,
          streamSeq,
          conversationId,
          threadId: null,
          senderKind: msg.senderKind,
          senderId: msg.senderId,
          content: msg.content,
          mentions: [],
          turnId: msg.turnId,
          meta: msg.meta as Record<string, unknown> | undefined,
          createdAt: msg.createdAt,
        });
      }
      if (messages.length > 0) {
        this.#store.touchConversation(conversationId, messages[messages.length - 1].createdAt);
      }
      return inserted;
    });
  }

  getLastPersistedSessionEventSeq(daemonSessionId: string): number {
    const row = this.#store.db
      .prepare(
        `SELECT COALESCE(MAX(CAST(json_extract(payload_json, '$.event.seq') AS INTEGER)), 0) AS max_seq
         FROM stream_events
         WHERE json_extract(payload_json, '$.type') = 'turn_event'
           AND json_extract(payload_json, '$.daemonSessionId') = ?`,
      )
      .get(daemonSessionId) as SqlRow | undefined;
    return row ? asNumber(row.max_seq) : 0;
  }

  hasPartnerMessageForTurn(conversationId: string, turnId: string, threadId: string | null = null): boolean {
    const row = this.#store.db
      .prepare(
        `SELECT 1 FROM messages
         WHERE conversation_id = ? AND turn_id = ? AND sender_kind = 'partner' AND thread_id IS ?
         LIMIT 1`,
      )
      .get(conversationId, turnId, threadId) as SqlRow | undefined;
    return Boolean(row);
  }
}
