/** Purpose: Store sparse topic overrides without changing conversation runtime rows.
 * Context: Bootstrap alongside the main store and join overrides into thread reads.
 * Usage: resolveScopedRuntimeConfig for execution, raw overrides for presentation. */
import type { DatabaseSync } from 'node:sqlite';
import type { ConversationRuntimeConfig, TopicThreadRecord } from '../contracts.ts';
import { mapThreadRow, parseJson, type SqlRow } from './schema.ts';
import { withImmediateTransaction } from './sqlite-maintenance.ts';
import type { DaemonSqliteStore } from './sqlite-store.ts';

export function initializeThreadRuntimeConfigs(db: DatabaseSync): void {
  withImmediateTransaction(db, () => db.exec(`
    CREATE TABLE IF NOT EXISTS thread_runtime_configs (
      thread_id TEXT PRIMARY KEY REFERENCES threads(id) ON DELETE CASCADE,
      conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
      config_json TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_thread_runtime_conversation ON thread_runtime_configs(conversation_id);
  `));
}

export const THREAD_WITH_RUNTIME_SQL = `SELECT t.*, r.config_json AS runtime_json FROM threads t
  LEFT JOIN thread_runtime_configs r ON r.thread_id = t.id AND r.conversation_id = t.conversation_id`;

export function mapThreadWithRuntime(row: SqlRow): TopicThreadRecord {
  const thread = mapThreadRow(row);
  const runtimeConfig = parseJson<ConversationRuntimeConfig | undefined>(row.runtime_json, undefined);
  return runtimeConfig ? { ...thread, runtimeConfig } : thread;
}

export function getThreadRuntimeConfig(db: DatabaseSync, threadId: string, conversationId?: string) {
  const row = db.prepare(`SELECT config_json, conversation_id FROM thread_runtime_configs WHERE thread_id = ?`).get(threadId);
  if (!row || (conversationId !== undefined && row.conversation_id !== conversationId)) return undefined;
  return parseJson<ConversationRuntimeConfig | undefined>(row.config_json, undefined);
}

export function upsertThreadRuntimeConfig(db: DatabaseSync, conversationId: string, threadId: string, config: ConversationRuntimeConfig) {
  return withImmediateTransaction(db, () => {
    const next = { ...config, updatedAt: config.updatedAt ?? new Date().toISOString() };
    const result = db.prepare(`INSERT INTO thread_runtime_configs(thread_id, conversation_id, config_json, updated_at)
      SELECT id, conversation_id, ?, ? FROM threads WHERE id = ? AND conversation_id = ?
      ON CONFLICT(thread_id) DO UPDATE SET config_json = excluded.config_json, updated_at = excluded.updated_at
      WHERE thread_runtime_configs.conversation_id = excluded.conversation_id`)
      .run(JSON.stringify(next), next.updatedAt, threadId, conversationId);
    if (!result.changes) throw new Error('Thread not found in conversation');
    return next;
  });
}

export function deleteThreadRuntimeConfig(db: DatabaseSync, threadId: string): void {
  withImmediateTransaction(db, () => db.prepare('DELETE FROM thread_runtime_configs WHERE thread_id = ?').run(threadId));
}

export function resolveScopedRuntimeConfig(store: DaemonSqliteStore, conversationId: string, threadId?: string | null) {
  const main = store.getConversationRuntimeConfig(conversationId);
  if (!threadId) return main;
  const local = getThreadRuntimeConfig(store.db, threadId, conversationId);
  return local ? { ...main, ...local } : main;
}
