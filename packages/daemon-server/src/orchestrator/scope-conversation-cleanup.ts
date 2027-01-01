/**
 * Purpose: Clears in-memory queues, pending SQLite queue rows, edit/route state, and pending permissions when a conversation is trashed or deleted.
 * Context: Invoked by PartnerSessionPool.clearConversationRuntime and closeConversationSessions(..., 'conversation_trashed').
 * Exports/Usage: Export clearConversationRuntimeState from './scope-conversation-cleanup.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), @multiagent/agent-bridge, ../db/sqlite-store.ts.
 */
import type { PartnerOrchestrationHub } from '@multiagent/agent-bridge';
import { buildScopeKey, type DaemonSqliteStore } from '../db/sqlite-store.ts';
import type { PooledScopeSession, StreamEmitter } from './scope-turn-handler.ts';

export function clearConversationRuntimeState(deps: {
  conversationId: string;
  store: DaemonSqliteStore;
  orchestration: PartnerOrchestrationHub;
  sessions: ReadonlyMap<string, PooledScopeSession>;
  drainingScopes: Set<string>;
  activeRouteTargets: Map<string, unknown>;
  clearMetaScopes: (conversationId: string) => string[];
  clearRefreshScopes: (conversationId: string) => string[];
  emitStreamEvent?: StreamEmitter;
}): void {
  const { conversationId, store, orchestration, sessions, drainingScopes, activeRouteTargets } = deps;
  const prefix = `${conversationId}::`;
  const scopeKeys = new Set<string>([
    ...deps.clearMetaScopes(conversationId),
    ...deps.clearRefreshScopes(conversationId),
  ]);
  for (const s of sessions.values()) if (s.conversationId === conversationId) scopeKeys.add(s.scopeKey);
  for (const k of [...drainingScopes]) if (k.startsWith(prefix)) { drainingScopes.delete(k); scopeKeys.add(k); }
  for (const k of [...activeRouteTargets.keys()]) if (k.startsWith(prefix)) { activeRouteTargets.delete(k); scopeKeys.add(k); }
  const conv = store.getConversation(conversationId);
  const threadIds: Array<string | null> = [null, ...store.listThreads(conversationId).map((t) => t.id)];
  const partnerIds = new Set<string>([
    ...(conv?.members.map((m) => m.partnerId) ?? []),
    ...store.listPartnerScopeSessions(conversationId).map((s) => s.partnerId),
  ]);
  for (const tid of threadIds) {
    for (const pid of partnerIds) scopeKeys.add(buildScopeKey(conversationId, tid, pid));
  }
  const hasPendingTable = Boolean(
    (store.db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'pending_queue_items'").get() as { ok?: unknown } | undefined)?.ok,
  );
  if (hasPendingTable) {
    const rows = store.db.prepare('SELECT DISTINCT scope_key FROM pending_queue_items WHERE substr(scope_key, 1, ?) = ?').all(prefix.length, prefix) as Array<{ scope_key?: string }>;
    for (const r of rows) if (typeof r.scope_key === 'string' && r.scope_key) scopeKeys.add(r.scope_key);
    store.db.prepare('DELETE FROM pending_queue_items WHERE substr(scope_key, 1, ?) = ?').run(prefix.length, prefix);
  }
  const affectedThreads = new Set<string | null>();
  for (const scopeKey of scopeKeys) {
    if (orchestration.clearQueue(scopeKey) > 0) {
      const mid = scopeKey.slice(prefix.length, scopeKey.lastIndexOf('::'));
      affectedThreads.add(mid.startsWith('thread:') ? mid.slice('thread:'.length) : null);
    }
  }
  for (const threadId of affectedThreads) {
    deps.emitStreamEvent?.({ conversationId, threadId, payload: { type: 'queue_updated', conversationId, threadId, items: [] } });
  }
  const nowIso = new Date().toISOString();
  for (const ticket of store.listPendingPermissionTickets(conversationId)) {
    const resolved = store.resolvePermissionTicket(ticket.requestId, { status: 'cancelled', resolvedAt: nowIso });
    deps.emitStreamEvent?.({ conversationId: resolved.conversationId, threadId: resolved.threadId, timestamp: nowIso, payload: { type: 'permission_ticket', ticket: resolved } });
  }
}
