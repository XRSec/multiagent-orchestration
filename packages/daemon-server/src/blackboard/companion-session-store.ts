/**
 * Purpose: SQLite persistence store for 1:1 Companion Distiller session state (`companion_sessions`).
 * Context: Survives daemon restarts so BrokerCompanionSessionRunner and CompanionDistillerService can reattach or resume.
 * Exports/Usage: Export CompanionSessionRecord and CompanionSessionStore from './companion-session-store.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), node:sqlite DatabaseSync, ../db/blackboard-schema.ts.
 */
import type { DatabaseSync } from 'node:sqlite';
import type { HarnessId, HarnessLaunchCommand } from '@multiagent/agent-bridge/contracts';
import { initializeBlackboardSchema } from '../db/blackboard-schema.ts';
import { parseLaunchCommandJson, serializeLaunchCommand } from '../db/launch-command-column.ts';
import { asNumber, asOptString, asString, type SqlRow } from '../db/schema.ts';

export interface CompanionSessionRecord {
  readonly conversationId: string;
  readonly daemonSessionId: string;
  readonly externalSessionId: string | null;
  readonly harness: HarnessId;
  readonly model: string | null;
  readonly cumulativeTokens: number;
  readonly launchCommand?: HarnessLaunchCommand | null;
  readonly updatedAt: string;
}

function mapCompanionSessionRow(row: SqlRow): CompanionSessionRecord {
  const launchCommand = parseLaunchCommandJson(row.launch_command_json);
  return {
    conversationId: asString(row.conversation_id),
    daemonSessionId: asString(row.daemon_session_id),
    externalSessionId: asOptString(row.external_session_id) ?? null,
    harness: asString(row.harness) as HarnessId,
    model: asOptString(row.model) ?? null,
    cumulativeTokens: asNumber(row.cumulative_tokens),
    ...(launchCommand ? { launchCommand } : {}),
    updatedAt: asString(row.updated_at),
  };
}

export class CompanionSessionStore {
  readonly #db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.#db = db;
    initializeBlackboardSchema(db);
  }

  get(conversationId: string): CompanionSessionRecord | undefined {
    const row = this.#db
      .prepare('SELECT * FROM companion_sessions WHERE conversation_id = ?')
      .get(conversationId) as SqlRow | undefined;
    return row ? mapCompanionSessionRow(row) : undefined;
  }

  upsert(record: CompanionSessionRecord): CompanionSessionRecord {
    this.#db
      .prepare(
        `INSERT INTO companion_sessions (
           conversation_id, daemon_session_id, external_session_id, harness, model, cumulative_tokens, launch_command_json, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(conversation_id) DO UPDATE SET
           daemon_session_id = excluded.daemon_session_id,
           external_session_id = COALESCE(excluded.external_session_id, companion_sessions.external_session_id),
           harness = excluded.harness,
           model = excluded.model,
           cumulative_tokens = excluded.cumulative_tokens,
           launch_command_json = COALESCE(excluded.launch_command_json, companion_sessions.launch_command_json),
           updated_at = excluded.updated_at`,
      )
      .run(
        record.conversationId,
        record.daemonSessionId,
        record.externalSessionId,
        record.harness,
        record.model,
        record.cumulativeTokens,
        serializeLaunchCommand(record.launchCommand),
        record.updatedAt,
      );
    return record;
  }

  delete(conversationId: string): boolean {
    const res = this.#db
      .prepare('DELETE FROM companion_sessions WHERE conversation_id = ?')
      .run(conversationId);
    return Number(res.changes ?? 0) > 0;
  }

  listAll(): CompanionSessionRecord[] {
    const rows = this.#db
      .prepare('SELECT * FROM companion_sessions ORDER BY updated_at DESC, conversation_id ASC')
      .all() as SqlRow[];
    return rows.map(mapCompanionSessionRow);
  }
}
