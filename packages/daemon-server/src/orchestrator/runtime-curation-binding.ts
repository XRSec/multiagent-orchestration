/** Purpose: Bind restricted MCP capabilities from persistent scheduler metadata.
 * Context: Fail closed before building any general capability bridges.
 * Exports: bindCuration. */
import { createCurationTools } from '@multiagent/agent-bridge';
import type { GroupBlackboardStore } from '../blackboard/group-blackboard-store.ts';
import { createMemoryCurationTools } from '../blackboard/memory-curation-tools.ts';
import { CURATOR, parseMemoryCurationScope } from '../scheduler/memory-curation-scope.ts';

interface Session {
  conversationId: string;
  partnerId: string;
  threadId?: string | null;
  isManagedChild?: boolean;
}

function forbidden(): never { throw new Error('[CURATION_SCOPE_FORBIDDEN] Invalid scheduler binding.'); }

function assertDedicated(row: Record<string, unknown> | undefined, ephemeral: unknown) {
  if (row?.kind !== 'dm' || row.trashed_at || ephemeral !== true) forbidden();
}

function assertOwnership(db: GroupBlackboardStore['db'], conversationId: string, initiatorId: string) {
  const members = db.prepare('SELECT partner_id FROM conversation_members WHERE conversation_id = ?').all(conversationId);
  if (members.length !== 1 || members[0].partner_id !== CURATOR) forbidden();
  const routine = db.prepare('SELECT partner_id FROM routines WHERE id = ?').get(initiatorId);
  if (routine?.partner_id !== CURATOR) forbidden();
}

function resolveBinding(db: GroupBlackboardStore['db'], session: Session) {
  const row = db.prepare('SELECT kind, meta_json, trashed_at FROM conversations WHERE id = ?').get(session.conversationId);
  const meta = JSON.parse(String(row?.meta_json ?? '{}')) ?? {};
  const scope = meta.origin === 'routine' && parseMemoryCurationScope(String(meta.initiatorId));
  if (!scope) return;
  if (session.partnerId !== CURATOR) forbidden();
  assertDedicated(row, meta.ephemeral);
  const bound = meta.curationScope;
  if (bound && (bound.mode !== scope.mode || bound.targetId !== scope.targetId)) forbidden();
  assertOwnership(db, session.conversationId, meta.initiatorId);
  return scope;
}

export function bindCuration(store: GroupBlackboardStore, session: Session) {
  const { db, mbotDir: stateDir } = store;
  const scope = resolveBinding(db, session);
  if (session.partnerId !== CURATOR) return;
  if (!scope || !stateDir || session.threadId || session.isManagedChild) forbidden();
  return createCurationTools(createMemoryCurationTools({ db, stateDir, scope }));
}
