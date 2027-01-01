/**
 * Purpose: Transactional SQLite cascade deletion and routine/memory cleanup for permanently deleted conversations.
 * Context: Keeps sqlite-store.ts <= 500 lines while guaranteeing zero orphaned secondary rows across all daemon tables.
 * Exports/Usage: Export executeDeleteConversationCascade from './conversation-cascade-delete.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), node:sqlite, ../blackboard/thread-scope-helpers.ts.
 */
import type { DatabaseSync } from 'node:sqlite';
import { matchesCompanionScopeKey } from '../blackboard/thread-scope-helpers.ts';
import type { DeleteConversationResult } from '../contracts.ts';

const CORE_CONV_TABLES = [
  'permission_tickets', 'task_handoffs', 'partner_thread_sessions', 'messages',
  'thread_runtime_configs', 'threads', 'conversation_runtime_configs',
  'session_imports', 'routines', 'conversation_members',
] as const;

const OPTIONAL_CONV_TABLES = [
  'group_blackboard_entries', 'group_blackboard_affairs', 'partner_group_cursors',
  'session_epochs', 'group_dispatch_jobs', 'group_worker_questions',
  'group_workflows', 'group_workflow_runs', 'group_pending_wakes', 'turn_file_snapshots',
] as const;

function deleteCompanionSessions(db: DatabaseSync, conversationId: string): void {
  const prefix = `${conversationId}::`;
  db.prepare('DELETE FROM companion_sessions WHERE conversation_id = ? OR substr(conversation_id, 1, ?) = ?')
    .run(conversationId, prefix.length, prefix);
  const topicRows = db.prepare("SELECT conversation_id FROM companion_sessions WHERE substr(conversation_id, 1, 6) = 'topic_'")
    .all() as Array<{ conversation_id?: string }>;
  for (const row of topicRows) {
    const key = typeof row.conversation_id === 'string' ? row.conversation_id : '';
    if (key && matchesCompanionScopeKey(key, conversationId)) {
      db.prepare('DELETE FROM companion_sessions WHERE conversation_id = ?').run(key);
    }
  }
}

function deleteFederationRows(db: DatabaseSync, existingTables: ReadonlySet<string>, conversationId: string): void {
  if (!existingTables.has('federated_rooms')) return;
  const roomRows = db.prepare('SELECT room_id FROM federated_rooms WHERE conversation_id = ?').all(conversationId) as Array<{ room_id?: string }>;
  for (const row of roomRows) {
    const roomId = typeof row.room_id === 'string' ? row.room_id : '';
    if (!roomId) continue;
    if (existingTables.has('federated_room_agents')) db.prepare('DELETE FROM federated_room_agents WHERE room_id = ?').run(roomId);
    if (existingTables.has('federated_room_peers')) db.prepare('DELETE FROM federated_room_peers WHERE room_id = ?').run(roomId);
    if (existingTables.has('federated_invites')) db.prepare('DELETE FROM federated_invites WHERE room_id = ?').run(roomId);
  }
  if (existingTables.has('federated_invites')) db.prepare('DELETE FROM federated_invites WHERE conversation_id = ?').run(conversationId);
  db.prepare('DELETE FROM federated_rooms WHERE conversation_id = ?').run(conversationId);
}

export function executeDeleteConversationCascade(db: DatabaseSync, conversationId: string): DeleteConversationResult {
  const exists = db.prepare('SELECT id FROM conversations WHERE id = ?').get(conversationId);
  if (!exists) throw new Error(`Conversation not found: ${conversationId}`);
  for (const table of CORE_CONV_TABLES) {
    db.prepare(`DELETE FROM ${table} WHERE conversation_id = ?`).run(conversationId);
  }
  db.prepare("DELETE FROM stream_events WHERE conversation_id = ? AND COALESCE(json_extract(payload_json, '$.type'), '') NOT IN ('conversation_upserted', 'conversation_deleted')").run(conversationId);
  const existingTables = new Set((db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{ name?: string }>).map((r) => String(r.name ?? '')));
  for (const optTable of OPTIONAL_CONV_TABLES) {
    if (existingTables.has(optTable)) db.prepare(`DELETE FROM ${optTable} WHERE conversation_id = ?`).run(conversationId);
  }
  if (existingTables.has('companion_sessions')) deleteCompanionSessions(db, conversationId);
  if (existingTables.has('managed_harness_runs')) db.prepare('DELETE FROM managed_harness_runs WHERE parent_conversation_id = ?').run(conversationId);
  if (existingTables.has('pending_queue_items')) {
    const p = `${conversationId}::`;
    db.prepare('DELETE FROM pending_queue_items WHERE substr(scope_key, 1, ?) = ?').run(p.length, p);
  }
  if (existingTables.has('group_blackboard_digests')) {
    db.prepare("DELETE FROM group_blackboard_digests WHERE scope_type = 'group' AND conversation_id = ?").run(conversationId);
  }
  if (existingTables.has('task_callbacks')) db.prepare('DELETE FROM task_callbacks WHERE conversation_id = ?').run(conversationId);
  deleteFederationRows(db, existingTables, conversationId);
  if (existingTables.has('routine_runtime_configs')) {
    db.prepare('UPDATE routine_runtime_configs SET auto_conversation_id = NULL, updated_at = ? WHERE auto_conversation_id = ?').run(new Date().toISOString(), conversationId);
  }
  if (existingTables.has('partner_memories')) {
    db.prepare('UPDATE partner_memories SET source_conversation_id = NULL WHERE source_conversation_id = ?').run(conversationId);
  }
  db.prepare('DELETE FROM conversations WHERE id = ?').run(conversationId);
  return { deletedId: conversationId, mode: 'permanent' };
}
