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
  type CapabilitiesSnapshot,
  type CapabilityMcpServerRecord,
  type CapabilitySkillRecord,
  type CompactBlackboardResult,
  type ConversationRecord,
  type DiscoveredSkillSummary,
  type GroupWorkflowSnapshot,
  type ImportDiscoveredSkillInput,
  type ImportLocalCapabilitiesInput,
  type ImportLocalCapabilitiesResult,
  type PatchBlackboardDigestInput,
  type SettingsTabId,
  type SkillSyncUpdateResult,
  type SkillUpdatesSnapshot,
  type UpsertCapabilityMcpInput,
  type UpsertCapabilitySkillInput,
  type WorkflowControlAction,
  type WorkflowControlResult,
} from '../types/index.ts';
import type { DaemonApiClient } from '../api/daemonClient.ts';
import type { DaemonState } from './daemonState.ts';
import type { StoreRuntime } from './daemonSse.ts';
import { applyWorkflowUpdatedToState } from './workflowState.ts';
import {
  buildGroupSettingsActions,
  replaceConversationInState,
  type GroupSettingsStoreActions,
} from './daemonStoreGroupSettings.ts';
import {
  buildSourceSessionActions,
  type SourceSessionStoreActions,
} from './daemonStoreSourceSession.ts';

export interface SkillUpdatesSliceState {
  readonly skillUpdates: SkillUpdatesSnapshot | null;
  readonly checkingSkillUpdates: boolean;
  readonly syncingSkillId: string | null;
}

export interface Phase7StoreActions extends GroupSettingsStoreActions, SourceSessionStoreActions {
  loadCapabilities(): Promise<CapabilitiesSnapshot>;
  saveCapabilitySkill(mode: 'create' | 'edit', input: UpsertCapabilitySkillInput): Promise<CapabilitySkillRecord>;
  removeCapabilitySkill(id: string): Promise<void>;
  saveCapabilityMcp(mode: 'create' | 'edit', input: UpsertCapabilityMcpInput): Promise<CapabilityMcpServerRecord>;
  removeCapabilityMcp(name: string): Promise<void>;
  importLocalCapabilities(input?: ImportLocalCapabilitiesInput): Promise<ImportLocalCapabilitiesResult>;
  loadDiscoveredSkills(params?: { cwd?: string; partnerId?: string }): Promise<DiscoveredSkillSummary[]>;
  importDiscoveredSkill(input: ImportDiscoveredSkillInput): Promise<CapabilitySkillRecord>;
  getSkillUpdatesState(): SkillUpdatesSliceState;
  subscribeSkillUpdates(listener: () => void): () => void;
  getSkillUpdates(force?: boolean): Promise<SkillUpdatesSnapshot | null>;
  syncSkillUpdate(id: string): Promise<SkillSyncUpdateResult>;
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

async function loadCapabilitiesAction(rt: StoreRuntime): Promise<CapabilitiesSnapshot> {
  const client = rt.getClient();
  if (!client.getCapabilities) return rt.getState().capabilities;
  rt.setState((prev) => ({ ...prev, capabilitiesLoading: true }));
  try {
    const capabilities = await client.getCapabilities();
    rt.setState((prev) => ({ ...prev, capabilities, capabilitiesLoading: false }));
    return capabilities;
  } catch (err) {
    rt.setState((prev) => ({ ...prev, capabilitiesLoading: false }));
    throw err;
  }
}

interface SkillUpdatesSliceChannel {
  get(): SkillUpdatesSliceState;
  set(patch: Partial<SkillUpdatesSliceState>): void;
  subscribe(listener: () => void): () => void;
}

const skillUpdatesSliceMap = new WeakMap<StoreRuntime, SkillUpdatesSliceChannel>();

function getSkillUpdatesChannel(rt: StoreRuntime): SkillUpdatesSliceChannel {
  const existing = skillUpdatesSliceMap.get(rt);
  if (existing) return existing;
  let state: SkillUpdatesSliceState = { skillUpdates: null, checkingSkillUpdates: false, syncingSkillId: null };
  const listeners = new Set<() => void>();
  const channel: SkillUpdatesSliceChannel = {
    get: () => state,
    set(patch) {
      state = { ...state, ...patch };
      for (const listener of listeners) listener();
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
  skillUpdatesSliceMap.set(rt, channel);
  return channel;
}

async function getSkillUpdatesAction(rt: StoreRuntime, force = false): Promise<SkillUpdatesSnapshot | null> {
  const client = rt.getClient();
  const channel = getSkillUpdatesChannel(rt);
  if (!client.getSkillUpdates) return channel.get().skillUpdates;
  channel.set({ checkingSkillUpdates: true });
  try {
    const skillUpdates = await client.getSkillUpdates(force);
    channel.set({ skillUpdates, checkingSkillUpdates: false });
    return skillUpdates;
  } catch (err) {
    channel.set({ checkingSkillUpdates: false });
    throw err;
  }
}

async function syncSkillUpdateAction(rt: StoreRuntime, id: string): Promise<SkillSyncUpdateResult> {
  const client = rt.getClient();
  if (!client.syncSkillUpdate) throw new Error('Daemon client does not support syncing skill updates.');
  const channel = getSkillUpdatesChannel(rt);
  channel.set({ syncingSkillId: id });
  try {
    const res = await client.syncSkillUpdate(id);
    channel.set({ skillUpdates: res.snapshot, syncingSkillId: null });
    await loadCapabilitiesAction(rt).catch(() => undefined);
    return res;
  } catch (err) {
    channel.set({ syncingSkillId: null });
    throw err;
  }
}

async function removeCapabilitySkillAction(rt: StoreRuntime, id: string): Promise<void> {
  const client = rt.getClient();
  if (!client.deleteCapabilitySkill) throw new Error('Daemon client does not support deleting capability skills.');
  await client.deleteCapabilitySkill(id);
  rt.setState((prev) => ({
    ...prev,
    capabilities: { ...prev.capabilities, skills: prev.capabilities.skills.filter((s) => s.id !== id) },
  }));
  const channel = getSkillUpdatesChannel(rt);
  const currentUpdates = channel.get().skillUpdates;
  if (currentUpdates && id in currentUpdates.items) {
    const nextItems = { ...currentUpdates.items };
    delete nextItems[id];
    channel.set({ skillUpdates: { ...currentUpdates, items: nextItems } });
  }
}

async function removeCapabilityMcpAction(rt: StoreRuntime, name: string): Promise<void> {
  const client = rt.getClient();
  if (!client.deleteCapabilityMcp) throw new Error('Daemon client does not support deleting capability MCP.');
  await client.deleteCapabilityMcp(name);
  rt.setState((prev) => ({
    ...prev,
    capabilities: { ...prev.capabilities, mcpServers: prev.capabilities.mcpServers.filter((m) => m.name !== name) },
  }));
}

async function loadDiscoveredSkillsAction(
  rt: StoreRuntime,
  params?: { cwd?: string; partnerId?: string },
): Promise<DiscoveredSkillSummary[]> {
  const client = rt.getClient();
  if (!client.getDiscoveredSkills) return rt.getState().discoveredSkills;
  const discoveredSkills = await client.getDiscoveredSkills(params);
  rt.setState((prev) => ({ ...prev, discoveredSkills }));
  return discoveredSkills;
}

async function importDiscoveredSkillAction(
  rt: StoreRuntime,
  input: ImportDiscoveredSkillInput,
): Promise<CapabilitySkillRecord> {
  const client = rt.getClient();
  if (!client.importDiscoveredSkill) throw new Error('Daemon client does not support importing discovered skills.');
  const skill = await client.importDiscoveredSkill(input);
  await Promise.all([
    loadCapabilitiesAction(rt).catch(() => undefined),
    loadDiscoveredSkillsAction(rt, { cwd: input.cwd, partnerId: input.partnerId }).catch(() => undefined),
  ]);
  return skill;
}

function buildCapabilityActions(rt: StoreRuntime): Pick<
  Phase7StoreActions,
  | 'loadCapabilities'
  | 'saveCapabilitySkill'
  | 'removeCapabilitySkill'
  | 'saveCapabilityMcp'
  | 'removeCapabilityMcp'
  | 'importLocalCapabilities'
  | 'loadDiscoveredSkills'
  | 'importDiscoveredSkill'
  | 'getSkillUpdatesState'
  | 'subscribeSkillUpdates'
  | 'getSkillUpdates'
  | 'syncSkillUpdate'
> {
  return {
    loadCapabilities: () => loadCapabilitiesAction(rt),
    async saveCapabilitySkill(mode, input) {
      const client = rt.getClient();
      const saved = mode === 'create' ? await client.createCapabilitySkill?.(input) : await client.updateCapabilitySkill?.(input.id, input);
      if (!saved) throw new Error('Daemon client does not support capability skills CRUD.');
      await loadCapabilitiesAction(rt).catch(() => undefined);
      return saved;
    },
    removeCapabilitySkill: (id) => removeCapabilitySkillAction(rt, id),
    async saveCapabilityMcp(mode, input) {
      const client = rt.getClient();
      const saved = mode === 'create' ? await client.createCapabilityMcp?.(input) : await client.updateCapabilityMcp?.(input.name, input);
      if (!saved) throw new Error('Daemon client does not support capability MCP CRUD.');
      await loadCapabilitiesAction(rt).catch(() => undefined);
      return saved;
    },
    removeCapabilityMcp: (name) => removeCapabilityMcpAction(rt, name),
    async importLocalCapabilities(input) {
      const client = rt.getClient();
      if (!client.importLocalCapabilities) throw new Error('Daemon client does not support local capability import.');
      const res = await client.importLocalCapabilities(input);
      if (!input?.dryRun) await loadCapabilitiesAction(rt).catch(() => undefined);
      return res;
    },
    loadDiscoveredSkills: (params) => loadDiscoveredSkillsAction(rt, params),
    importDiscoveredSkill: (input) => importDiscoveredSkillAction(rt, input),
    getSkillUpdatesState: () => getSkillUpdatesChannel(rt).get(),
    subscribeSkillUpdates: (listener) => getSkillUpdatesChannel(rt).subscribe(listener),
    getSkillUpdates: (force = false) => getSkillUpdatesAction(rt, force),
    syncSkillUpdate: (id) => syncSkillUpdateAction(rt, id),
  };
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
