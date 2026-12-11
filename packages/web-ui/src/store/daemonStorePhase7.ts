/**
 * Purpose: Phase 7 store actions for Workspace Capabilities CRUD, Local Scan/Import, Group Blackboard, and Group Member addition.
 * Context: Keeps daemonStore.ts compact while providing reactive state updates for Hub and GroupBlackboardDrawer.
 * Exports/Usage: Export Phase7StoreActions and buildPhase7Actions for daemonStore.ts.
 * Prerequisites: ../types/index.ts, ./daemonSse.ts, ./daemonState.ts.
 */
import {
  createEmptyBlackboardSnapshot,
  type AddBlackboardDigestInput,
  type BlackboardDigestRecord,
  type BlackboardEntriesPage,
  type BlackboardEntryRecord,
  type BlackboardSnapshot,
  type CompactBlackboardResult,
  type ConversationRecord,
  type GroupWorkflowSnapshot,
  type PatchBlackboardDigestInput,
  type SettingsTabId,
  type WorkflowControlAction,
  type WorkflowControlResult,
} from '../types/index.ts';
import type { DaemonApiClient } from '../api/daemonClient.ts';
import type { DaemonState } from './daemonState.ts';
import type { StoreRuntime } from './daemonSse.ts';
import { applyWorkflowUpdatedToState } from './workflowState.ts';
import {
  buildCapabilityActions,
  type CapabilitiesStoreActions,
  type SkillUpdatesSliceState,
} from './daemonStoreCapabilities.ts';
import {
  buildGroupSettingsActions,
  replaceConversationInState,
  type GroupSettingsStoreActions,
} from './daemonStoreGroupSettings.ts';
import {
  buildSourceSessionActions,
  type SourceSessionStoreActions,
} from './daemonStoreSourceSession.ts';

export type { SkillUpdatesSliceState };

export interface Phase7StoreActions
  extends CapabilitiesStoreActions, GroupSettingsStoreActions, SourceSessionStoreActions {
  loadConversationBlackboard(conversationId: string): Promise<BlackboardSnapshot>;
  loadMoreBlackboardEntries(
    conversationId: string,
    params?: { beforeSeq?: number; limit?: number; includeArchived?: boolean },
  ): Promise<BlackboardEntriesPage>;
  addBlackboardDigest(conversationId: string, input: AddBlackboardDigestInput): Promise<BlackboardDigestRecord>;
  patchBlackboardDigest(
    conversationId: string,
    keyId: string,
    input: PatchBlackboardDigestInput,
  ): Promise<BlackboardDigestRecord>;
  compactBlackboard(conversationId: string): Promise<CompactBlackboardResult>;
  addConversationMember(conversationId: string, partnerId: string): Promise<ConversationRecord | null>;
  openPartnersAndCapabilitiesHub(tab?: SettingsTabId): void;
  loadConversationWorkflow(conversationId: string): Promise<GroupWorkflowSnapshot | null>;
  controlConversationWorkflowRun(
    conversationId: string,
    runId: string,
    action: WorkflowControlAction,
  ): Promise<WorkflowControlResult>;
}

function mergeBlackboardEntries(
  existing: readonly BlackboardEntryRecord[],
  incoming: readonly BlackboardEntryRecord[],
): BlackboardEntryRecord[] {
  const bySeq = new Map<number, BlackboardEntryRecord>();
  for (const item of existing) bySeq.set(item.seq, item);
  for (const item of incoming) bySeq.set(item.seq, item);
  return Array.from(bySeq.values()).sort((a, b) => b.seq - a.seq);
}

function upsertDigestInList(
  digests: readonly BlackboardDigestRecord[],
  next: BlackboardDigestRecord,
): BlackboardDigestRecord[] {
  const idx = digests.findIndex((d) => d.keyId === next.keyId && d.scopeType === next.scopeType);
  if (idx === -1) return [next, ...digests];
  const copy = [...digests];
  copy[idx] = next;
  return copy;
}

function updateConversationBlackboard(
  rt: StoreRuntime,
  conversationId: string,
  updater: (current: BlackboardSnapshot) => BlackboardSnapshot,
): void {
  rt.setState((prev) => {
    const current = prev.blackboardByConv[conversationId] ?? createEmptyBlackboardSnapshot(conversationId);
    return {
      ...prev,
      blackboardByConv: { ...prev.blackboardByConv, [conversationId]: updater(current) },
    };
  });
}

async function loadConversationBlackboardAction(rt: StoreRuntime, conversationId: string): Promise<BlackboardSnapshot> {
  const client = rt.getClient();
  if (!client.getConversationBlackboard) {
    return rt.getState().blackboardByConv[conversationId] ?? createEmptyBlackboardSnapshot(conversationId);
  }
  rt.setState((prev) => ({
    ...prev,
    blackboardLoadingByConv: { ...prev.blackboardLoadingByConv, [conversationId]: true },
  }));
  try {
    const snapshot = await client.getConversationBlackboard(conversationId);
    rt.setState((prev) => {
      const nextBase = {
        ...prev,
        blackboardByConv: { ...prev.blackboardByConv, [conversationId]: snapshot },
        blackboardLoadingByConv: { ...prev.blackboardLoadingByConv, [conversationId]: false },
      };
      return snapshot.workflow ? applyWorkflowUpdatedToState(nextBase, conversationId, snapshot.workflow) : nextBase;
    });
    return snapshot;
  } catch (err) {
    rt.setState((prev) => ({
      ...prev,
      blackboardLoadingByConv: { ...prev.blackboardLoadingByConv, [conversationId]: false },
    }));
    throw err;
  }
}

async function loadMoreBlackboardEntriesAction(
  rt: StoreRuntime,
  conversationId: string,
  params?: { beforeSeq?: number; limit?: number; includeArchived?: boolean },
): Promise<BlackboardEntriesPage> {
  const client = rt.getClient();
  if (!client.listBlackboardEntries) return { entries: [], hasMore: false };
  const page = await client.listBlackboardEntries(conversationId, params);
  updateConversationBlackboard(rt, conversationId, (cur) => ({
    ...cur,
    entries: mergeBlackboardEntries(cur.entries, page.entries),
  }));
  return page;
}

async function compactBlackboardAction(rt: StoreRuntime, conversationId: string): Promise<CompactBlackboardResult> {
  const client = rt.getClient();
  if (!client.compactBlackboard) throw new Error('Daemon client does not support compacting blackboard.');
  const res = await client.compactBlackboard(conversationId);
  if (res.snapshot) {
    updateConversationBlackboard(rt, conversationId, () => res.snapshot!);
  } else {
    await loadConversationBlackboardAction(rt, conversationId).catch(() => undefined);
  }
  return res;
}

function buildBlackboardActions(rt: StoreRuntime): Pick<
  Phase7StoreActions,
  | 'loadConversationBlackboard'
  | 'loadMoreBlackboardEntries'
  | 'addBlackboardDigest'
  | 'patchBlackboardDigest'
  | 'compactBlackboard'
> {
  return {
    loadConversationBlackboard: (conversationId) => loadConversationBlackboardAction(rt, conversationId),
    loadMoreBlackboardEntries: (conversationId, params) => loadMoreBlackboardEntriesAction(rt, conversationId, params),
    async addBlackboardDigest(conversationId, input) {
      const client = rt.getClient();
      if (!client.addBlackboardDigest) throw new Error('Daemon client does not support blackboard digests.');
      const saved = await client.addBlackboardDigest(conversationId, input);
      updateConversationBlackboard(rt, conversationId, (cur) => ({ ...cur, digests: upsertDigestInList(cur.digests, saved) }));
      return saved;
    },
    async patchBlackboardDigest(conversationId, keyId, input) {
      const client = rt.getClient();
      if (!client.patchBlackboardDigest) throw new Error('Daemon client does not support patching blackboard digests.');
      const updated = await client.patchBlackboardDigest(conversationId, keyId, input);
      updateConversationBlackboard(rt, conversationId, (cur) => ({ ...cur, digests: upsertDigestInList(cur.digests, updated) }));
      return updated;
    },
    compactBlackboard: (conversationId) => compactBlackboardAction(rt, conversationId),
  };
}

export async function loadConversationWorkflowNonFatal(
  client: DaemonApiClient,
  setState: (updater: (prev: DaemonState) => DaemonState) => void,
  conversationId: string,
): Promise<GroupWorkflowSnapshot | null> {
  if (!client.getConversationWorkflow) return null;
  try {
    const workflow = await client.getConversationWorkflow(conversationId);
    setState((prev) => applyWorkflowUpdatedToState(prev, conversationId, workflow));
    return workflow;
  } catch {
    return null;
  }
}

async function controlWorkflowRunAction(
  rt: StoreRuntime,
  conversationId: string,
  runId: string,
  action: WorkflowControlAction,
): Promise<WorkflowControlResult> {
  const client = rt.getClient();
  if (!client.controlConversationWorkflowRun) throw new Error('Daemon client does not support workflow control.');
  rt.setState((prev) => ({ ...prev, workflowBusyByConv: { ...prev.workflowBusyByConv, [conversationId]: true } }));
  try {
    const res = await client.controlConversationWorkflowRun(conversationId, runId, action);
    rt.setState((prev) => ({
      ...applyWorkflowUpdatedToState(prev, conversationId, res.workflow),
      workflowBusyByConv: { ...prev.workflowBusyByConv, [conversationId]: false },
    }));
    return res;
  } catch (err) {
    rt.setState((prev) => ({ ...prev, workflowBusyByConv: { ...prev.workflowBusyByConv, [conversationId]: false } }));
    throw err;
  }
}

async function addConversationMemberAction(
  rt: StoreRuntime,
  conversationId: string,
  partnerId: string,
): Promise<ConversationRecord | null> {
  const state = rt.getState();
  const conv = state.conversations.find((c) => c.id === conversationId);
  if (!conv) return null;
  if (conv.members.some((m) => m.partnerId === partnerId)) return conv;
  const partner = state.partners.find((p) => p.partnerId === partnerId);
  const harness = partner?.defaultHarness ?? state.settings.defaultHarness;
  const client = rt.getClient();
  if (!client.addConversationMember) {
    throw new Error('Daemon client does not support adding conversation members.');
  }
  const updated = await client.addConversationMember(conversationId, { partnerId, harness, role: 'specialist' });
  replaceConversationInState(rt, conversationId, updated);
  return updated;
}

export function buildPhase7Actions(rt: StoreRuntime): Phase7StoreActions {
  return {
    ...buildCapabilityActions(rt),
    ...buildBlackboardActions(rt),
    ...buildGroupSettingsActions(rt),
    ...buildSourceSessionActions(rt),
    addConversationMember: (conversationId, partnerId) => addConversationMemberAction(rt, conversationId, partnerId),
    openPartnersAndCapabilitiesHub(tab = 'partners') {
      rt.setState((prev) => ({
        ...prev,
        activeNav: 'settings',
        activeSettingsTab: tab,
      }));
    },
    loadConversationWorkflow: (conversationId) =>
      loadConversationWorkflowNonFatal(rt.getClient(), rt.setState, conversationId),
    controlConversationWorkflowRun: (conversationId, runId, action) =>
      controlWorkflowRunAction(rt, conversationId, runId, action),
  };
}
