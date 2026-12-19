/**
 * Purpose: Runtime facade wiring GroupBlackboardStore, GroupAffairsStore, GroupWorkflowStore, and projection filters.
 * Context: Implements DaemonWorkflowBlackboardFacade, WorkflowRuntimeBridge, and projection extras for Track T34.
 * Exports/Usage: Export createWorkflowBlackboardFacade, createWorkflowRuntimeBridge, createProjectionExtrasProvider, wireWorkflowBlackboardSubsystem.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), ../blackboard/*, ../contracts-workflow.ts, ../db/sqlite-store.ts.
 */
import path from 'node:path';
import type { WorkflowRuntimeBridge } from '@multiagent/agent-bridge';
export type { WorkflowRuntimeBridge };
import { collectAffairStatusMap } from '../blackboard/affair-hygiene-guard.ts';
import {
  GroupAffairsStore,
  projectBlackboardPayload,
  buildProjectedEntry,
  type BlackboardProjectionExtrasProvider,
  type GroupBlackboardStore,
} from '../blackboard/index.ts';
import { GroupWorkflowStore } from '../blackboard/group-workflow-store.ts';
import { syncSourceSessionDoneAffairsToParent } from './workflow-blackboard-service.ts';
import type {
  DaemonWorkflowBlackboardFacade,
  GroupWorkflowRun,
  ReadBlackboardFilteredInput,
} from '../contracts-workflow.ts';
import type { WorkflowUpdatedStreamPayload } from '../contracts-workflow.ts';
import type { DaemonSqliteStore } from '../db/sqlite-store.ts';

export interface WorkflowBlackboardFacadeWithCwd extends DaemonWorkflowBlackboardFacade {
  resolveConversationCwd(conversationIdOrPrefix: string): string | null;
}

export interface WiredWorkflowBlackboardFacade extends WorkflowBlackboardFacadeWithCwd {
  readonly affairsStore: GroupAffairsStore;
  readonly workflowStore: GroupWorkflowStore;
}

export interface CreateWorkflowBlackboardFacadeOptions {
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

function resolveFilteredTargetConversationId(
  store: DaemonSqliteStore,
  input: ReadBlackboardFilteredInput,
): string {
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

function syncAffairForWorkflowRun(
  affairsStore: GroupAffairsStore,
  conversationId: string,
  run: GroupWorkflowRun,
): void {
  const affairKey = run.affairId?.trim();
  if (!affairKey) return;
  if (run.status === 'completed') {
    affairsStore.linkWorkflowToAffair(conversationId, affairKey, run.runId, null, 'done');
    return;
  }
  if (run.status === 'aborted') {
    affairsStore.linkWorkflowToAffair(conversationId, affairKey, run.runId, null, 'todo');
    return;
  }
  affairsStore.linkWorkflowToAffair(conversationId, affairKey, run.runId, run.currentStageId, 'in_progress');
}

export function createProjectionExtrasProvider(
  affairsStore: GroupAffairsStore,
  workflowStore: GroupWorkflowStore,
): BlackboardProjectionExtrasProvider {
  return (conversationId: string) => ({
    affairs: affairsStore.listAffairs(conversationId),
    workflow: workflowStore.getWorkflowSnapshot(conversationId),
  });
}

export function createWorkflowRuntimeBridge(
  facade: DaemonWorkflowBlackboardFacade,
  conversationId: string,
  partnerId: string,
): WorkflowRuntimeBridge {
  return {
    activateWorkflow: (input) => facade.activateConversationWorkflow(conversationId, { ...input, activatedBy: partnerId }),
    advanceWorkflow: (input) => facade.advanceConversationWorkflow(conversationId, input),
    controlWorkflow: (input) => {
      const targetRunId = input.runId?.trim() || facade.getConversationWorkflow(conversationId).activeRun?.runId;
      if (!targetRunId) {
        throw new Error('[WORKFLOW_RUN_NOT_FOUND] No active workflow run found to control.');
      }
      return facade.controlConversationWorkflowRun(conversationId, targetRunId, input.action);
    },
  };
}

function buildFullBlackboardProjection(
  blackboardStore: GroupBlackboardStore,
  affairsStore: GroupAffairsStore,
  workflowStore: GroupWorkflowStore,
  conversationId: string,
  entryLimit?: number, threadId?: string | null,
): Record<string, unknown> {
  const limit =
    typeof entryLimit === 'number' && Number.isFinite(entryLimit)
      ? Math.max(1, Math.min(MAX_FILTERED_ENTRY_LIMIT, Math.floor(entryLimit)))
      : DEFAULT_FILTERED_ENTRY_LIMIT;
  const entries = blackboardStore
    .listEntries(conversationId, { threadId, archived: false, limit, order: 'desc' })
    .reverse()
    .map((entry) => buildProjectedEntry(entry));
  return {
    conversationId,
    leaseEpoch: blackboardStore.getGroupLeaseEpoch(conversationId, threadId),
    updatedAt: new Date().toISOString(),
    digests: {
      global: blackboardStore.listDigests({ scopeType: 'global', status: 'active' }),
      workspace: blackboardStore.listDigests({ scopeType: 'workspace', conversationId, status: 'active' }),
      group: blackboardStore.listDigests({ scopeType: 'group', conversationId, status: 'active' }),
    },
    entries,
    cursors: blackboardStore.listCursors(conversationId, threadId),
    affairs: affairsStore.listAffairs(conversationId),
    workflow: workflowStore.getWorkflowSnapshot(conversationId),
  };
}

function resolveConversationCwdByIdOrPrefix(store: DaemonSqliteStore, idOrPrefix: string): string | null {
  const needle = idOrPrefix.trim();
  if (!needle) return null;
  const exact = store.getConversation(needle);
  if (exact) return exact.cwd ? path.resolve(exact.cwd) : null;
  const matches = store.listConversations().filter((conv) => conv.id.startsWith(needle));
  if (matches.length === 1 && matches[0]!.cwd) return path.resolve(matches[0]!.cwd);
  return null;
}

function buildWorkflowMutationMethods(
  store: DaemonSqliteStore,
  affairsStore: GroupAffairsStore,
  workflowStore: GroupWorkflowStore,
  projectConv: (convId: string) => void,
): Pick<
  DaemonWorkflowBlackboardFacade,
  'getConversationWorkflow' | 'upsertConversationWorkflow' | 'deleteConversationWorkflow'
  | 'activateConversationWorkflow' | 'advanceConversationWorkflow' | 'controlConversationWorkflowRun'
> {
  return {
    getConversationWorkflow: (id) => workflowStore.getWorkflowSnapshot(resolveKnownConversationId(store, id)),
    upsertConversationWorkflow(id, input) {
      const convId = resolveKnownConversationId(store, id);
      const workflow = workflowStore.upsertWorkflow(convId, input);
      projectConv(convId);
      return workflow;
    },
    deleteConversationWorkflow(id) {
      const convId = resolveKnownConversationId(store, id);
      const workflow = workflowStore.deleteWorkflow(convId);
      projectConv(convId);
      return workflow;
    },
    activateConversationWorkflow(id, input) {
      const convId = resolveKnownConversationId(store, id);
      const res = workflowStore.activateWorkflow(convId, input);
      syncAffairForWorkflowRun(affairsStore, convId, res.run);
      projectConv(convId);
      return res;
    },
    advanceConversationWorkflow(id, input) {
      const convId = resolveKnownConversationId(store, id);
      const res = workflowStore.advanceWorkflow(convId, input);
      syncAffairForWorkflowRun(affairsStore, convId, res.run);
      projectConv(convId);
      return res;
    },
    controlConversationWorkflowRun(id, runId, action) {
      const convId = resolveKnownConversationId(store, id);
      const res = workflowStore.controlWorkflowRun(convId, runId, action);
      syncAffairForWorkflowRun(affairsStore, convId, res.run);
      projectConv(convId);
      return res;
    },
  };
}

export function createWorkflowBlackboardFacade(
  options: CreateWorkflowBlackboardFacadeOptions,
): WorkflowBlackboardFacadeWithCwd {
  const { store, blackboardStore } = options;
  const affairsStore = options.affairsStore ?? new GroupAffairsStore(store.db);
  const workflowStore =
    options.workflowStore ?? new GroupWorkflowStore(store.db, { onWorkflowUpdated: options.onWorkflowUpdated });
  if (options.workflowStore && options.onWorkflowUpdated) {
    workflowStore.setOnWorkflowUpdated(options.onWorkflowUpdated);
  }
  const projectConv = (convId: string) =>
    blackboardStore.projectBlackboardJson(convId, {
      affairs: affairsStore.listAffairs(convId),
      workflow: workflowStore.getWorkflowSnapshot(convId),
    });

  return {
    resolveConversationCwd: (idOrPrefix) => resolveConversationCwdByIdOrPrefix(store, idOrPrefix),
    readBlackboardFiltered(input) {
      const targetConvId = resolveFilteredTargetConversationId(store, input);
      const fullPayload = buildFullBlackboardProjection(blackboardStore, affairsStore, workflowStore, targetConvId, input.entryLimit, input.threadId);
      return projectBlackboardPayload(fullPayload, { fields: input.fields, excludeFields: input.excludeFields, preset: input.preset });
    },
    getConversationAffairs: (conversationId) => affairsStore.listAffairs(resolveKnownConversationId(store, conversationId)),
    patchConversationAffairs(conversationId, patches) {
      const convId = resolveKnownConversationId(store, conversationId);
      const beforeStatuses = collectAffairStatusMap(affairsStore.listAffairs(convId));
      const res = affairsStore.applyAffairPatches(convId, patches);
      projectConv(convId);
      syncSourceSessionDoneAffairsToParent({
        store,
        affairsStore,
        convId,
        beforeStatuses,
        afterResult: res,
        projectConv,
      });
      return { affairs: res.affairs, applied: res.applied };
    },
    ...buildWorkflowMutationMethods(store, affairsStore, workflowStore, projectConv),
  };
}

export function wireWorkflowBlackboardSubsystem(input: {
  readonly store: DaemonSqliteStore;
  readonly blackboardStore: GroupBlackboardStore;
  readonly blackboardCoordinator: {
    setAffairsStore(store: GroupAffairsStore): void;
    setWorkflowStore?: (store: GroupWorkflowStore) => void;
  };
  readonly runtimeMcpHost: {
    setWorkflowBlackboard(facade: DaemonWorkflowBlackboardFacade): void;
    setResolveConversationCwd?: (resolver?: (idOrPrefix: string) => string | null) => void;
  };
  readonly emitWorkflowUpdated: (event: WorkflowUpdatedStreamPayload) => void;
}): WiredWorkflowBlackboardFacade {
  const affairsStore = new GroupAffairsStore(input.store.db);
  const workflowStore = new GroupWorkflowStore(input.store.db, { onWorkflowUpdated: input.emitWorkflowUpdated });
  input.blackboardStore.setProjectionExtrasProvider(createProjectionExtrasProvider(affairsStore, workflowStore));
  const facade = createWorkflowBlackboardFacade({
    store: input.store, blackboardStore: input.blackboardStore, affairsStore, workflowStore,
  });
  input.blackboardCoordinator.setAffairsStore(affairsStore);
  input.blackboardCoordinator.setWorkflowStore?.(workflowStore);
  input.runtimeMcpHost.setWorkflowBlackboard(facade);
  input.runtimeMcpHost.setResolveConversationCwd?.(facade.resolveConversationCwd);
  return { ...facade, affairsStore, workflowStore };
}
