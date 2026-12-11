/**
 * Purpose: Store actions for Workspace/Bot Capabilities CRUD, local scan/import, discovered skills, and skill update checks.
 * Context: Split from daemonStorePhase7.ts to keep every store slice well under the 500-line budget.
 * Exports/Usage: Export SkillUpdatesSliceState, CapabilitiesStoreActions, and buildCapabilityActions.
 * Prerequisites: ../types/index.ts, ./daemonSse.ts.
 */
import type {
  CapabilitiesSnapshot,
  CapabilityMcpServerRecord,
  CapabilitySkillRecord,
  DiscoveredSkillSummary,
  ImportDiscoveredSkillInput,
  ImportLocalCapabilitiesInput,
  ImportLocalCapabilitiesResult,
  SkillPoolKind,
  SkillSyncUpdateResult,
  SkillUpdatesSnapshot,
  UpsertCapabilityMcpInput,
  UpsertCapabilitySkillInput,
} from '../types/index.ts';
import type { StoreRuntime } from './daemonSse.ts';

export interface SkillUpdatesSliceState {
  readonly skillUpdates: SkillUpdatesSnapshot | null;
  readonly checkingSkillUpdates: boolean;
  readonly syncingSkillId: string | null;
}

export interface CapabilitiesStoreActions {
  loadCapabilities(): Promise<CapabilitiesSnapshot>;
  saveCapabilitySkill(mode: 'create' | 'edit', input: UpsertCapabilitySkillInput): Promise<CapabilitySkillRecord>;
  removeCapabilitySkill(id: string, pool?: SkillPoolKind): Promise<void>;
  saveCapabilityMcp(mode: 'create' | 'edit', input: UpsertCapabilityMcpInput): Promise<CapabilityMcpServerRecord>;
  removeCapabilityMcp(name: string): Promise<void>;
  importLocalCapabilities(input?: ImportLocalCapabilitiesInput): Promise<ImportLocalCapabilitiesResult>;
  loadDiscoveredSkills(params?: { cwd?: string; partnerId?: string }): Promise<DiscoveredSkillSummary[]>;
  importDiscoveredSkill(input: ImportDiscoveredSkillInput): Promise<CapabilitySkillRecord>;
  getSkillUpdatesState(): SkillUpdatesSliceState;
  subscribeSkillUpdates(listener: () => void): () => void;
  getSkillUpdates(force?: boolean): Promise<SkillUpdatesSnapshot | null>;
  syncSkillUpdate(id: string): Promise<SkillSyncUpdateResult>;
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

async function refreshBoundPartnerNonFatal(rt: StoreRuntime, partnerId?: string): Promise<void> {
  const cleanId = partnerId?.trim();
  if (!cleanId) return;
  const client = rt.getClient();
  const [partners, detail] = await Promise.all([
    client.listPartners ? client.listPartners().catch(() => null) : Promise.resolve(null),
    client.getPartnerDetail ? client.getPartnerDetail(cleanId).catch(() => null) : Promise.resolve(null),
  ]);
  if (!partners && !detail) return;
  rt.setState((prev) => ({
    ...prev,
    ...(partners ? { partners } : {}),
    ...(detail ? { partnerDetailsById: { ...prev.partnerDetailsById, [detail.id]: detail } } : {}),
  }));
}

async function removeCapabilitySkillAction(rt: StoreRuntime, id: string, pool?: SkillPoolKind): Promise<void> {
  const client = rt.getClient();
  if (!client.deleteCapabilitySkill) throw new Error('Daemon client does not support deleting capability skills.');
  await client.deleteCapabilitySkill(id, pool);
  rt.setState((prev) => ({
    ...prev,
    capabilities: {
      ...prev.capabilities,
      skills: pool === 'bot' ? prev.capabilities.skills : prev.capabilities.skills.filter((s) => s.id !== id),
      botSkills: pool === 'global'
        ? (prev.capabilities.botSkills ?? [])
        : (prev.capabilities.botSkills ?? []).filter((s) => s.id !== id),
    },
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
    refreshBoundPartnerNonFatal(rt, input.partnerId),
  ]);
  return skill;
}

async function saveCapabilitySkillAction(
  rt: StoreRuntime,
  mode: 'create' | 'edit',
  input: UpsertCapabilitySkillInput,
): Promise<CapabilitySkillRecord> {
  const client = rt.getClient();
  const saved = mode === 'create'
    ? await client.createCapabilitySkill?.(input)
    : await client.updateCapabilitySkill?.(input.id, input);
  if (!saved) throw new Error('Daemon client does not support capability skills CRUD.');
  await Promise.all([
    loadCapabilitiesAction(rt).catch(() => undefined),
    refreshBoundPartnerNonFatal(rt, input.partnerId),
  ]);
  return saved;
}

async function importLocalCapabilitiesAction(
  rt: StoreRuntime,
  input?: ImportLocalCapabilitiesInput,
): Promise<ImportLocalCapabilitiesResult> {
  const client = rt.getClient();
  if (!client.importLocalCapabilities) throw new Error('Daemon client does not support local capability import.');
  const res = await client.importLocalCapabilities(input);
  if (!input?.dryRun) {
    await Promise.all([
      loadCapabilitiesAction(rt).catch(() => undefined),
      refreshBoundPartnerNonFatal(rt, input?.partnerId),
    ]);
  }
  return res;
}

export function buildCapabilityActions(rt: StoreRuntime): CapabilitiesStoreActions {
  return {
    loadCapabilities: () => loadCapabilitiesAction(rt),
    saveCapabilitySkill: (mode, input) => saveCapabilitySkillAction(rt, mode, input),
    removeCapabilitySkill: (id, pool) => removeCapabilitySkillAction(rt, id, pool),
    async saveCapabilityMcp(mode, input) {
      const client = rt.getClient();
      const saved = mode === 'create' ? await client.createCapabilityMcp?.(input) : await client.updateCapabilityMcp?.(input.name, input);
      if (!saved) throw new Error('Daemon client does not support capability MCP CRUD.');
      await loadCapabilitiesAction(rt).catch(() => undefined);
      return saved;
    },
    removeCapabilityMcp: (name) => removeCapabilityMcpAction(rt, name),
    importLocalCapabilities: (input) => importLocalCapabilitiesAction(rt, input),
    loadDiscoveredSkills: (params) => loadDiscoveredSkillsAction(rt, params),
    importDiscoveredSkill: (input) => importDiscoveredSkillAction(rt, input),
    getSkillUpdatesState: () => getSkillUpdatesChannel(rt).get(),
    subscribeSkillUpdates: (listener) => getSkillUpdatesChannel(rt).subscribe(listener),
    getSkillUpdates: (force = false) => getSkillUpdatesAction(rt, force),
    syncSkillUpdate: (id) => syncSkillUpdateAction(rt, id),
  };
}
