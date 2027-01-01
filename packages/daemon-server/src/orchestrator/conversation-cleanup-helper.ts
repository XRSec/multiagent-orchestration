/**
 * Purpose: Unified soft-trash, restore, permanent-delete, and empty-trash lifecycle cleanup orchestration.
 * Context: Keeps ConversationCoordinator <= 500 lines while guaranteeing zero leaked sessions, companions, harnesses, leases, or directories.
 * Exports/Usage: Export ConversationLifecycleCleanupHooks, teardownConversationRuntime, executeTrashConversation, executeRestoreConversation, executePermanentDeleteConversation, executeEmptyConversationTrash, and removeConversationStateDirs.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), node:fs, node:path, ../db/sqlite-store.ts.
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  UpdateConversationInputSchema, syncConversationNotificationMeta,
  type ConversationRecord, type DeleteConversationResult, type EmptyTrashResult, type UpdateConversationInput,
} from '../contracts.ts';
import { sanitizeConversationAvatarMetaPatch } from '../media/avatar-value.ts';
import type { DaemonSqliteStore } from '../db/sqlite-store.ts';
import type { MediaService } from '../media/media-service.ts';
import type { BlackboardCoordinator } from './blackboard-coordinator.ts';
import type { ClientMessageRetryCoordinator } from './dm-retry-delivery.ts';
import type { GroupWakeService } from './group-wake-service.ts';
import { sanitizeGroupDirId } from './group-workspace-dir.ts';
import { cleanupExclusiveDeletedSessionArtifacts, collectConversationExternalSessionIds } from '../maintenance/deleted-session-gc.ts';
import type { ConversationHistoryService } from './conversation-history-service.ts';
import type { PartnerMentionRelay } from './partner-mention-relay.ts';
import type { PartnerSessionPool } from './session-pool.ts';

export interface ConversationLifecycleCleanupHooks {
  readonly closeCompanionSessions?: (conversationId: string) => Promise<void>;
  readonly abortManagedHarnesses?: (conversationId: string) => Promise<number>;
  readonly cancelDispatchJobs?: (conversationId: string, reason: string) => Promise<number>;
  readonly releaseVerifyLock?: (conversationId: string) => void;
  readonly abortBoundRoutines?: (conversationId: string) => void;
  readonly onPermanentDeleteConversation?: (conversationId: string) => void;
}

export interface ConversationCleanupDeps {
  readonly store: DaemonSqliteStore;
  readonly sessionPool: PartnerSessionPool;
  readonly blackboard: BlackboardCoordinator;
  readonly historyService: ConversationHistoryService;
  readonly groupWakeService: GroupWakeService;
  readonly partnerMentionRelay: PartnerMentionRelay;
  readonly retryDelivery: ClientMessageRetryCoordinator;
  readonly mediaService: MediaService;
  readonly clearExplicitHarnesses: (conversationId: string) => void;
  readonly emitConversationUpserted: (conversation: ConversationRecord) => void;
  readonly emitConversationDeleted: (conversationId: string) => void;
  readonly getHooks: () => ConversationLifecycleCleanupHooks | undefined;
}

function isSafeConvIdSegment(value: string): boolean {
  return value.length > 0 && value !== '.' && value !== '..' && !value.includes('/') && !value.includes('\\') && !value.includes('\0');
}

function safeRemoveSubdir(baseDir: string, segment: string): void {
  if (!isSafeConvIdSegment(segment)) return;
  const resolvedBase = path.resolve(baseDir);
  const target = path.resolve(resolvedBase, segment);
  if (path.dirname(target) !== resolvedBase || !target.startsWith(`${resolvedBase}${path.sep}`)) return;
  try {
    const stat = fs.lstatSync(target);
    if (stat.isSymbolicLink()) { fs.unlinkSync(target); return; }
    if (!stat.isDirectory()) return;
    const realBase = fs.realpathSync(resolvedBase);
    const realTarget = fs.realpathSync(target);
    if (realTarget === realBase || !realTarget.startsWith(`${realBase}${path.sep}`)) return;
    fs.rmSync(realTarget, { recursive: true, force: true });
  } catch { /* Directory already absent or inaccessible. */ }
}

export function removeConversationStateDirs(stateDir: string, conversationId: string): void {
  if (!isSafeConvIdSegment(conversationId)) return;
  const workspacesGroupsDir = path.resolve(stateDir, 'workspaces', 'groups');
  safeRemoveSubdir(workspacesGroupsDir, conversationId);
  const sanitized = sanitizeGroupDirId(conversationId);
  if (sanitized !== conversationId && !conversationId.startsWith('.')) {
    safeRemoveSubdir(workspacesGroupsDir, sanitized);
  }
  safeRemoveSubdir(path.resolve(stateDir, 'groups'), conversationId);
}

export function disableRoutinesForTrashedConversation(store: DaemonSqliteStore, conversationId: string): void {
  const nowIso = new Date().toISOString();
  store.db.prepare('UPDATE routines SET enabled = 0, next_run_at = NULL, updated_at = ? WHERE conversation_id = ? AND (enabled = 1 OR next_run_at IS NOT NULL)').run(nowIso, conversationId);
  const hasRuntimeCfg = Boolean((store.db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'routine_runtime_configs'").get() as { ok?: unknown } | undefined)?.ok);
  if (hasRuntimeCfg) {
    store.db.prepare('UPDATE routine_runtime_configs SET auto_conversation_id = NULL, updated_at = ? WHERE auto_conversation_id = ?').run(nowIso, conversationId);
  }
}

function listSourceGroupChildren(store: DaemonSqliteStore, parentId: string): ConversationRecord[] {
  return store.listConversations().filter((c) => c.id !== parentId && c.meta?.sourceGroupId === parentId);
}

export async function teardownConversationRuntime(deps: ConversationCleanupDeps, conversationId: string, reason: string): Promise<void> {
  const hooks = deps.getHooks();
  hooks?.abortBoundRoutines?.(conversationId);
  deps.clearExplicitHarnesses(conversationId);
  deps.groupWakeService.clearConversation(conversationId);
  deps.partnerMentionRelay.clearConversation(conversationId);
  deps.retryDelivery.clearConversation(conversationId);
  deps.historyService.clearConversation(conversationId);
  await deps.sessionPool.closeConversationSessions(conversationId, 'conversation_trashed');
  await deps.blackboard.clearConversation(conversationId);
  await hooks?.closeCompanionSessions?.(conversationId);
  await hooks?.abortManagedHarnesses?.(conversationId);
  await hooks?.cancelDispatchJobs?.(conversationId, reason);
  hooks?.releaseVerifyLock?.(conversationId);
}

export async function cascadeTrashChildren(deps: ConversationCleanupDeps, parentId: string, visited: Set<string>): Promise<void> {
  for (const child of listSourceGroupChildren(deps.store, parentId)) {
    if (visited.has(child.id) || child.trashedAt !== null) continue;
    visited.add(child.id);
    const trashedChild = deps.store.updateConversation(child.id, { trashed: true });
    disableRoutinesForTrashedConversation(deps.store, child.id);
    await teardownConversationRuntime(deps, child.id, 'Parent conversation moved to trash');
    deps.emitConversationUpserted(trashedChild);
    await cascadeTrashChildren(deps, child.id, visited);
  }
}

export function cascadeRestoreChildren(deps: ConversationCleanupDeps, parentId: string, visited = new Set<string>([parentId])): void {
  for (const child of listSourceGroupChildren(deps.store, parentId)) {
    if (visited.has(child.id) || child.trashedAt === null) continue;
    visited.add(child.id);
    const restored = deps.store.updateConversation(child.id, { trashed: false });
    deps.emitConversationUpserted(restored);
    cascadeRestoreChildren(deps, child.id, visited);
  }
}

async function permanentDeleteSingle(
  deps: ConversationCleanupDeps,
  conversationId: string,
  visited: Set<string>,
  purgedIds: string[],
): Promise<DeleteConversationResult> {
  visited.add(conversationId);
  for (const child of listSourceGroupChildren(deps.store, conversationId)) {
    if (!visited.has(child.id)) await permanentDeleteSingle(deps, child.id, visited, purgedIds);
  }
  await teardownConversationRuntime(deps, conversationId, 'Conversation permanently deleted');
  deps.mediaService.clearGroupAvatarRef(conversationId);
  let candidateSessionIds = new Set<string>();
  try {
    candidateSessionIds = collectConversationExternalSessionIds(deps.store.db, conversationId);
  } catch { /* Best-effort session collection; never block DB delete. */ }
  const result = deps.store.deleteConversationCascade(conversationId);
  deps.getHooks()?.onPermanentDeleteConversation?.(conversationId);
  removeConversationStateDirs(deps.sessionPool.stateDir, conversationId);
  cleanupExclusiveDeletedSessionArtifacts(deps.store.db, deps.sessionPool.stateDir, candidateSessionIds);
  deps.emitConversationDeleted(conversationId);
  purgedIds.push(conversationId);
  return result;
}

export async function executePermanentDeleteConversation(deps: ConversationCleanupDeps, conversationId: string): Promise<DeleteConversationResult> {
  return permanentDeleteSingle(deps, conversationId, new Set<string>(), []);
}

export async function executeEmptyConversationTrash(deps: ConversationCleanupDeps): Promise<EmptyTrashResult> {
  const trashedIds = deps.store.listTrashedConversationIds();
  const visited = new Set<string>();
  const purgedIds: string[] = [];
  for (const id of trashedIds) {
    if (visited.has(id) || !deps.store.getConversation(id)) continue;
    await permanentDeleteSingle(deps, id, visited, purgedIds);
  }
  return { purgedIds, purgedCount: purgedIds.length };
}

function syncAvatarIfChanged(mediaService: MediaService, existing: ConversationRecord, updated: ConversationRecord): void {
  if (updated.kind === 'group' && existing.meta?.avatar !== updated.meta?.avatar) {
    mediaService.syncGroupAvatarRef(updated.id, typeof updated.meta?.avatar === 'string' ? updated.meta.avatar : null);
  }
}

export async function executeUpdateConversation(
  deps: ConversationCleanupDeps,
  conversationId: string,
  input: UpdateConversationInput,
): Promise<ConversationRecord> {
  const patch = UpdateConversationInputSchema.parse(input);
  sanitizeConversationAvatarMetaPatch(patch.meta);
  const existing = deps.store.getConversation(conversationId);
  if (!existing) throw new Error(`Conversation not found: ${conversationId}`);
  const syncedPatch = patch.meta ? { ...patch, meta: syncConversationNotificationMeta(existing.meta, patch.meta) } : patch;
  if (patch.trashed === true) {
    const updated = deps.store.updateConversation(conversationId, syncedPatch);
    disableRoutinesForTrashedConversation(deps.store, conversationId);
    await teardownConversationRuntime(deps, conversationId, 'Conversation moved to trash');
    syncAvatarIfChanged(deps.mediaService, existing, updated);
    deps.emitConversationUpserted(updated);
    await cascadeTrashChildren(deps, conversationId, new Set([conversationId]));
    return updated;
  }
  if (patch.archived === true || (patch.cwd !== undefined && patch.cwd !== existing.cwd)) {
    await deps.sessionPool.closeConversationSessions(conversationId, patch.archived === true ? 'session_closed' : 'cwd_changed');
  }
  const updated = deps.store.updateConversation(conversationId, syncedPatch);
  syncAvatarIfChanged(deps.mediaService, existing, updated);
  deps.emitConversationUpserted(updated);
  if (patch.trashed === false && existing.trashedAt !== null) cascadeRestoreChildren(deps, conversationId);
  return updated;
}

export async function executeDeleteConversation(
  deps: ConversationCleanupDeps,
  conversationId: string,
  options?: { permanent?: boolean },
): Promise<DeleteConversationResult> {
  const existing = deps.store.getConversation(conversationId);
  if (!existing) throw new Error(`Conversation not found: ${conversationId}`);
  if (!options?.permanent && existing.trashedAt === null) {
    const conversation = await executeUpdateConversation(deps, conversationId, { trashed: true });
    return { deletedId: conversationId, mode: 'trashed', conversation };
  }
  return executePermanentDeleteConversation(deps, conversationId);
}
