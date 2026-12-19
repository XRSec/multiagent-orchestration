/**
 * Purpose: Unified WorkflowBlackboardService implementing DaemonWorkflowBlackboardFacade, Pillar 4 cross-cwd guard, and runtime wiring.
 * Context: Owns GroupAffairsStore + GroupWorkflowStore, registers projection extras with boardRevision, and bridges RuntimeMcpHost/HTTP.
 * Exports/Usage: Export WorkflowBlackboardService, BoardCrossCwdForbiddenError, assertBoardReadScopeAllowed, createWorkflowRuntimeBridge, wireWorkflowBlackboardService.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), ../blackboard/*, ../contracts-workflow.ts, ../db/sqlite-store.ts.
 */
import path from 'node:path';
import type { WorkflowRuntimeBridge } from '@multiagent/agent-bridge';
import {
  buildSourceSessionSyncOutcome,
  collectAffairStatusMap,
  findMatchingParentOpenAffair,
} from '../blackboard/affair-hygiene-guard.ts';
import {
  GroupAffairsStore,
  buildProjectedEntry,
  projectBlackboardPayload,
  type BlackboardProjectionExtras,
  type GroupBlackboardStore,
} from '../blackboard/index.ts';
import { GroupWorkflowStore } from '../blackboard/group-workflow-store.ts';
import type {
  ActivateWorkflowInput,
  AdvanceWorkflowInput,
  AffairPatch,
  BlackboardAffairStatus,
  DaemonWorkflowBlackboardFacade,
  GroupAffairsSnapshot,
  GroupWorkflowRun,
  GroupWorkflowSnapshot,
  ReadBlackboardFilteredInput,
  UpsertGroupWorkflowInput,
  WorkflowControlAction,
  WorkflowUpdatedStreamPayload,
} from '../contracts-workflow.ts';
import type { DaemonSqliteStore } from '../db/sqlite-store.ts';

export class BoardCrossCwdForbiddenError extends Error {
  readonly status = 403 as const;
  readonly code = 'BOARD_CROSS_CWD_FORBIDDEN' as const;

  constructor(message = 'Cross-cwd board_read requires @default or mbot-control authorization') {
    super(message.startsWith('[BOARD_CROSS_CWD_FORBIDDEN]') ? message : `[BOARD_CROSS_CWD_FORBIDDEN] ${message}`);
    this.name = 'BoardCrossCwdForbiddenError';
  }
}

export interface AssertBoardReadScopeInput {
  readonly targetConversationId: string;
  readonly callerConversationId?: string;
  readonly targetCwd?: string | null;
  readonly callerCwd?: string | null;
  readonly isMbotControlAuthorized?: boolean;
}

function normalizeOptionalPath(raw?: string | null): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return trimmed ? path.resolve(trimmed) : null;
}

export function assertBoardReadScopeAllowed(input: AssertBoardReadScopeInput): void {
  const callerId = input.callerConversationId?.trim();
  if (!callerId || input.targetConversationId === callerId) return;
  if (input.isMbotControlAuthorized === true) return;
  const targetNorm = normalizeOptionalPath(input.targetCwd);
  const callerNorm = normalizeOptionalPath(input.callerCwd);
  if (targetNorm && callerNorm && targetNorm === callerNorm) return;
  throw new BoardCrossCwdForbiddenError(
    `Cross-cwd board_read from "${callerId}" to "${input.targetConversationId}" requires @default or mbot-control authorization`,
  );
}

export interface WorkflowBlackboardServiceOptions {
  readonly store: DaemonSqliteStore;
  readonly blackboardStore: GroupBlackboardStore;
  readonly affairsStore?: GroupAffairsStore;
  readonly workflowStore?: GroupWorkflowStore;
  readonly onWorkflowUpdated?: (event: WorkflowUpdatedStreamPayload) => void;
}

const DEFAULT_FILTERED_ENTRY_LIMIT = 50;
const MAX_FILTERED_ENTRY_LIMIT = 200;

function resolveKnownConversationId(store: DaemonSqliteStore, idOrPrefix: string): string {
  const needle = idOrPrefix.trim();
  if (!needle) throw new Error('[WORKFLOW_INVALID_INPUT] conversationId must be non-empty.');
  const exact = store.getConversation(needle);
  if (exact) return exact.id;
  const matches = store.listConversations().filter((conv) => conv.id.startsWith(needle));
  if (matches.length === 1) return matches[0]!.id;
  if (matches.length > 1) {
    throw new Error(`Ambiguous conversationId prefix "${needle}" (${matches.length} matches).`);
  }
  return needle;
}

function resolveTargetConversationId(store: DaemonSqliteStore, input: ReadBlackboardFilteredInput): string {
  const rawConvId = input.conversationId?.trim();
  if (rawConvId) {
    const exact = store.getConversation(rawConvId);
    if (exact) return exact.id;
    const matches = store.listConversations().filter((conv) => conv.id.startsWith(rawConvId));
    if (matches.length === 1) return matches[0]!.id;
    if (matches.length > 1) {
      throw new Error(`Ambiguous conversationId prefix "${rawConvId}" (${matches.length} matches).`);
    }
    throw new Error(`Conversation not found: ${rawConvId}`);
  }
  const rawCwd = input.cwd?.trim();
  if (rawCwd) {
    const targetCwd = path.resolve(rawCwd);
    const matched = store.listConversations().find((conv) => !conv.trashedAt && path.resolve(conv.cwd) === targetCwd);
    if (matched) return matched.id;
    throw new Error(`Conversation not found for cwd: ${rawCwd}`);
  }
  throw new Error('[BLACKBOARD_INVALID_INPUT] Either conversationId or cwd is required.');
}

function syncAffairForWorkflowRun(affairsStore: GroupAffairsStore, convId: string, run: GroupWorkflowRun): void {
  const affairKey = run.affairId?.trim();
  if (!affairKey) return;
  if (run.status === 'completed') affairsStore.linkWorkflowToAffair(convId, affairKey, run.runId, null, 'done');
  else if (run.status === 'aborted') affairsStore.linkWorkflowToAffair(convId, affairKey, run.runId, null, 'todo');
  else affairsStore.linkWorkflowToAffair(convId, affairKey, run.runId, run.currentStageId, 'in_progress');
}

export function createWorkflowRuntimeBridge(
  facade: DaemonWorkflowBlackboardFacade,
  conversationId: string,
  partnerId?: string,
): WorkflowRuntimeBridge {
  const actor = partnerId?.trim() || 'lead';
  return {
    activateWorkflow: (input) => facade.activateConversationWorkflow(conversationId, { ...input, activatedBy: actor }),
    advanceWorkflow: (input) => facade.advanceConversationWorkflow(conversationId, { ...input, verifierId: actor }),
    controlWorkflow: (input) => {
      const targetRunId = input.runId?.trim() || facade.getConversationWorkflow(conversationId).activeRun?.runId;
      if (!targetRunId) {
        throw new Error('[WORKFLOW_RUN_NOT_FOUND] No active workflow run found to control.');
      }
      return facade.controlConversationWorkflowRun(conversationId, targetRunId, input.action);
    },
  };
}

function resolveSourceGroup(store: DaemonSqliteStore, conversationId: string) {
  const raw = store.getConversation(conversationId)?.meta?.sourceGroupId;
  return typeof raw === 'string' ? raw.trim() : '';
}

function projectionLimit(limit?: number) {
  return typeof limit === 'number' && Number.isFinite(limit)
    ? Math.max(1, Math.min(MAX_FILTERED_ENTRY_LIMIT, Math.floor(limit))) : DEFAULT_FILTERED_ENTRY_LIMIT;
}

export function syncSourceSessionDoneAffairsToParent(input: {
  readonly store: DaemonSqliteStore;
  readonly affairsStore: GroupAffairsStore;
  readonly convId: string;
  readonly beforeStatuses: ReadonlyMap<string, BlackboardAffairStatus>;
  readonly afterResult: { readonly affairs: GroupAffairsSnapshot; readonly touchedKeys: readonly string[] };
  readonly projectConv: (conversationId: string) => void;
}): void {
  try {
    const sourceGroupId = resolveSourceGroup(input.store, input.convId);
    if (!sourceGroupId || sourceGroupId === input.convId) return;
    const parentConv = input.store.getConversation(sourceGroupId);
    if (!parentConv || parentConv.trashedAt) return;
    const touchedSet = new Set(input.afterResult.touchedKeys);
    const newlyDone = input.afterResult.affairs.done.filter(
      (affair) => touchedSet.has(affair.affairKey) && input.beforeStatuses.get(affair.affairKey) !== 'done',
    );
    if (newlyDone.length === 0) return;
    const parentSnap = input.affairsStore.listAffairs(sourceGroupId);
    let parentOpen = [...parentSnap.inProgress, ...parentSnap.awaitingVerify, ...parentSnap.todo];
    let syncedCount = 0;
    for (const sourceAffair of newlyDone) {
      const matched = findMatchingParentOpenAffair(parentOpen, sourceAffair);
      if (!matched) continue;
      input.affairsStore.applyAffairPatches(sourceGroupId, [
        {
          action: 'DONE',
          affairKey: matched.affairKey,
          outcome: buildSourceSessionSyncOutcome(input.convId, sourceAffair),
        },
      ]);
      parentOpen = parentOpen.filter((affair) => affair.affairKey !== matched.affairKey);
      syncedCount += 1;
    }
    if (syncedCount > 0) input.projectConv(sourceGroupId);
  } catch {
    // Non-fatal: parent group sync must never break source-session affair updates.
  }
}

export class WorkflowBlackboardService implements DaemonWorkflowBlackboardFacade {
  readonly affairsStore: GroupAffairsStore;
  readonly workflowStore: GroupWorkflowStore;
  readonly #store: DaemonSqliteStore;
  readonly #blackboardStore: GroupBlackboardStore;
  readonly #onWorkflowUpdated?: (event: WorkflowUpdatedStreamPayload) => void;

  constructor(options: WorkflowBlackboardServiceOptions) {
    this.#store = options.store;
    this.#blackboardStore = options.blackboardStore;
    this.#onWorkflowUpdated = options.onWorkflowUpdated;
    this.affairsStore = options.affairsStore ?? new GroupAffairsStore(options.store.db);
    this.workflowStore = options.workflowStore ?? new GroupWorkflowStore(options.store.db, {
      onWorkflowUpdated: options.onWorkflowUpdated,
      affairsStore: this.affairsStore,
    });
    if (options.workflowStore && options.onWorkflowUpdated) this.workflowStore.setOnWorkflowUpdated(options.onWorkflowUpdated);
    if (this.#onWorkflowUpdated) {
      this.affairsStore.setOnAffairsPatched((convId) => {
        this.#onWorkflowUpdated?.({
          type: 'workflow_updated',
          conversationId: convId,
          workflow: this.workflowStore.getWorkflowSnapshot(convId),
        });
      });
    }
    this.#blackboardStore.setProjectionExtrasProvider((convId) => this.#buildProjectionExtras(convId));
  }

  #buildProjectionExtras(conversationId: string): BlackboardProjectionExtras & { readonly boardRevision: number } {
    return {
      affairs: this.affairsStore.listAffairs(conversationId),
      workflow: this.workflowStore.getWorkflowSnapshot(conversationId),
      boardRevision: this.affairsStore.getBoardRevision(conversationId),
    };
  }

  #projectConv(conversationId: string): void {
    this.#blackboardStore.projectBlackboardJson(conversationId, this.#buildProjectionExtras(conversationId));
  }

  createWorkflowRuntimeBridge(conversationId: string, actorPartnerId?: string): WorkflowRuntimeBridge {
    return createWorkflowRuntimeBridge(this, conversationId, actorPartnerId);
  }

  readBlackboardFiltered(input: ReadBlackboardFilteredInput): Record<string, unknown> {
    const targetConvId = resolveTargetConversationId(this.#store, input);
    const targetConv = this.#store.getConversation(targetConvId);
    const callerConvId = input.callerConversationId?.trim();
    const callerCwd = input.callerCwd ?? resolveCallerCwd(this.#store, callerConvId);
    assertBoardReadScopeAllowed({
      targetConversationId: targetConvId,
      callerConversationId: callerConvId,
      targetCwd: targetConv?.cwd ?? null,
      callerCwd: callerCwd ?? null,
      isMbotControlAuthorized: input.isMbotControlAuthorized,
    });
    const limit = projectionLimit(input.entryLimit);
    const entries = this.#blackboardStore
      .listEntries(targetConvId, { threadId: input.threadId, archived: false, limit, order: 'desc' })
      .reverse()
      .map((entry) => buildProjectedEntry(entry));
    const wsRoot = targetConv?.cwd ?? input.cwd;
    const fullPayload: Record<string, unknown> = {
      conversationId: targetConvId,
      ...(targetConv?.cwd ? { cwd: targetConv.cwd } : {}),
      leaseEpoch: this.#blackboardStore.getGroupLeaseEpoch(targetConvId, input.threadId),
      boardRevision: this.affairsStore.getBoardRevision(targetConvId),
      updatedAt: new Date().toISOString(),
      digests: {
        global: this.#blackboardStore.listDigests({ scopeType: 'global', status: 'active' }),
        workspace: this.#blackboardStore.listDigests({ scopeType: 'workspace', conversationId: targetConvId, workspaceRoot: wsRoot, status: 'active' }),
        group: this.#blackboardStore.listDigests({ scopeType: 'group', conversationId: targetConvId, status: 'active' }),
      },
      entries,
      cursors: this.#blackboardStore.listCursors(targetConvId, input.threadId),
      affairs: this.affairsStore.listAffairs(targetConvId),
      workflow: this.workflowStore.getWorkflowSnapshot(targetConvId),
    };
    return projectBlackboardPayload(fullPayload, { fields: input.fields, excludeFields: input.excludeFields, preset: input.preset });
  }

  getConversationAffairs(conversationId: string): GroupAffairsSnapshot {
    return this.affairsStore.listAffairs(resolveKnownConversationId(this.#store, conversationId));
  }

  patchConversationAffairs(conversationId: string, patches: readonly AffairPatch[]): { affairs: GroupAffairsSnapshot; applied: number } {
    const convId = resolveKnownConversationId(this.#store, conversationId);
    const beforeStatuses = collectAffairStatusMap(this.affairsStore.listAffairs(convId));
    const res = this.affairsStore.applyAffairPatches(convId, patches);
    this.#projectConv(convId);
    syncSourceSessionDoneAffairsToParent({
      store: this.#store,
      affairsStore: this.affairsStore,
      convId,
      beforeStatuses,
      afterResult: res,
      projectConv: (id) => this.#projectConv(id),
    });
    return { affairs: this.affairsStore.listAffairs(convId), applied: res.applied };
  }

  getConversationWorkflow(conversationId: string): GroupWorkflowSnapshot {
    return this.workflowStore.getWorkflowSnapshot(resolveKnownConversationId(this.#store, conversationId));
  }

  upsertConversationWorkflow(conversationId: string, input: UpsertGroupWorkflowInput): GroupWorkflowSnapshot {
    const convId = resolveKnownConversationId(this.#store, conversationId);
    const workflow = this.workflowStore.upsertWorkflow(convId, input);
    this.#projectConv(convId);
    return workflow;
  }

  deleteConversationWorkflow(conversationId: string): GroupWorkflowSnapshot {
    const convId = resolveKnownConversationId(this.#store, conversationId);
    const workflow = this.workflowStore.deleteWorkflow(convId);
    this.#projectConv(convId);
    return workflow;
  }

  activateConversationWorkflow(conversationId: string, input: ActivateWorkflowInput): { workflow: GroupWorkflowSnapshot; run: GroupWorkflowRun } {
    const convId = resolveKnownConversationId(this.#store, conversationId);
    const res = this.workflowStore.activateWorkflow(convId, input);
    syncAffairForWorkflowRun(this.affairsStore, convId, res.run);
    this.#projectConv(convId);
    return res;
  }

  advanceConversationWorkflow(conversationId: string, input: AdvanceWorkflowInput): { workflow: GroupWorkflowSnapshot; run: GroupWorkflowRun } {
    const convId = resolveKnownConversationId(this.#store, conversationId);
    const res = this.workflowStore.advanceWorkflow(convId, input);
    syncAffairForWorkflowRun(this.affairsStore, convId, res.run);
    this.#projectConv(convId);
    return res;
  }

  controlConversationWorkflowRun(conversationId: string, runId: string, action: WorkflowControlAction): { workflow: GroupWorkflowSnapshot; run: GroupWorkflowRun } {
    const convId = resolveKnownConversationId(this.#store, conversationId);
    const res = this.workflowStore.controlWorkflowRun(convId, runId, action);
    syncAffairForWorkflowRun(this.affairsStore, convId, res.run);
    this.#projectConv(convId);
    return res;
  }
}

export function wireWorkflowBlackboardService(input: {
  readonly store: DaemonSqliteStore;
  readonly blackboardStore: GroupBlackboardStore;
  readonly blackboardCoordinator: { setAffairsStore(store: GroupAffairsStore): void; setWorkflowStore?: (store: GroupWorkflowStore) => void };
  readonly runtimeMcpHost: { setWorkflowBlackboard(facade: DaemonWorkflowBlackboardFacade): void };
  readonly emitWorkflowUpdated: (event: WorkflowUpdatedStreamPayload) => void;
}): WorkflowBlackboardService {
  const service = new WorkflowBlackboardService({ store: input.store, blackboardStore: input.blackboardStore, onWorkflowUpdated: input.emitWorkflowUpdated });
  input.blackboardCoordinator.setAffairsStore(service.affairsStore);
  input.blackboardCoordinator.setWorkflowStore?.(service.workflowStore);
  input.runtimeMcpHost.setWorkflowBlackboard(service);
  return service;
}

function resolveCallerCwd(store: DaemonSqliteStore, callerId?: string) {
  return callerId ? store.getConversation(callerId)?.cwd : undefined;
}
