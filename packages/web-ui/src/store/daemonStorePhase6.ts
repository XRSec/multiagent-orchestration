/**
 * Purpose: Phase 6A/6B store slice actions for engine status, OAuth/env imports, model catalog, live runtime config, and conversation archive/rename/delete.
 * Context: Gracefully degrades when older mock clients omit Phase 6 endpoints so zero existing unit tests break.
 * Exports/Usage: Import Phase6StoreActions and buildPhase6Actions from './daemonStorePhase6.ts'.
 * Prerequisites: ../types/index.ts, ../store/storage.ts, and ./daemonSse.ts.
 */
import { crossMarkImportedCandidates } from '../api/importNormalizers.ts';
import {
  readConversationRuntime, type ClaudeLocalProviderSummary, type ClaudeProviderProfile, type ClaudeProvidersSnapshot,
  type ConversationRecord, type ConversationRuntimeConfig, type EngineRuntimeStatus, type EnginesStatusSnapshot,
  type FetchClaudeProviderModelsInput, type FetchClaudeProviderModelsResult, type ImportClaudeConfigInput,
  type ImportScanResult, type ModelsCatalogSnapshot, type SmartRouteRecord,
  type UpdateConversationRuntimeConfigInput, type UpdateEnginesStatusInput, type UpsertSmartRouteInput,
} from '../types/index.ts';
import type { DeleteClaudeProviderSnapshot } from '../api/daemonClientPhase6.ts';
import type { StoreRuntime } from './daemonSse.ts';
import { buildAntigravityStoreActions, type AntigravityStoreActions } from './daemonStoreAntigravity.ts';
import { writeStoredPinnedConversationIds } from './storage.ts';

export interface Phase6StoreActions extends AntigravityStoreActions {
  refreshEnginesStatus(forceRefresh?: boolean): Promise<EnginesStatusSnapshot>;
  saveEngineCustomPaths(input: UpdateEnginesStatusInput): Promise<EnginesStatusSnapshot>;
  fetchClaudeLocalProviders(): Promise<ClaudeLocalProviderSummary[]>;
  applyClaudeProviderConfig(input: ImportClaudeConfigInput): Promise<EngineRuntimeStatus>;
  loadClaudeProviders(): Promise<ClaudeProvidersSnapshot>;
  saveClaudeProvider(profile: ClaudeProviderProfile): Promise<ClaudeProvidersSnapshot>;
  activateClaudeProvider(providerId: string): Promise<ClaudeProvidersSnapshot>;
  deleteClaudeProvider(providerId: string): Promise<DeleteClaudeProviderSnapshot>;
  fetchClaudeProviderModels(input: FetchClaudeProviderModelsInput): Promise<FetchClaudeProviderModelsResult>;
  refreshModelsCatalog(forceRefresh?: boolean): Promise<ModelsCatalogSnapshot>;
  refreshSmartRoutes(): Promise<SmartRouteRecord[]>;
  upsertSmartRoute(input: UpsertSmartRouteInput): Promise<SmartRouteRecord>;
  deleteSmartRoute(routeId: string): Promise<boolean>;
  patchConversationRuntime(
    conversationId: string,
    patch: UpdateConversationRuntimeConfigInput,
  ): Promise<ConversationRecord | null>;
  renameConversation(conversationId: string, title: string): Promise<ConversationRecord | null>;
  updateConversationMeta(conversationId: string, metaPatch: Record<string, unknown>): Promise<ConversationRecord | null>;
  moveConversationProject(conversationId: string, cwd: string): Promise<ConversationRecord | null>;
  setConversationArchived(conversationId: string, archived: boolean): Promise<ConversationRecord | null>;
  trashConversation(conversationId: string): Promise<ConversationRecord | null>;
  restoreConversation(conversationId: string): Promise<ConversationRecord | null>;
  deleteConversation(conversationId: string, options?: { permanent?: boolean }): Promise<void>;
  emptyConversationTrash(): Promise<number>;
}

function buildEngineBinaryStatusActions(
  rt: StoreRuntime,
  refreshCatalogSilently: () => void,
): Pick<Phase6StoreActions, 'refreshEnginesStatus' | 'saveEngineCustomPaths'> {
  return {
    async refreshEnginesStatus(forceRefresh = false) {
      const client = rt.getClient();
      if (!client.getEnginesStatus) return rt.getState().enginesStatus;
      rt.setState((prev) => ({ ...prev, enginesLoading: true }));
      try {
        const snapshot = await client.getEnginesStatus(forceRefresh);
        rt.setState((prev) => ({ ...prev, enginesStatus: snapshot, enginesLoading: false }));
        return snapshot;
      } catch (err) {
        rt.setState((prev) => ({ ...prev, enginesLoading: false }));
        throw err;
      }
    },
    async saveEngineCustomPaths(input) {
      const client = rt.getClient();
      if (!client.updateEnginesStatus) return rt.getState().enginesStatus;
      rt.setState((prev) => ({ ...prev, enginesLoading: true }));
      try {
        const snapshot = await client.updateEnginesStatus(input);
        rt.setState((prev) => ({ ...prev, enginesStatus: snapshot, enginesLoading: false }));
        refreshCatalogSilently();
        return snapshot;
      } catch (err) {
        rt.setState((prev) => ({ ...prev, enginesLoading: false }));
        throw err;
      }
    },
  };
}

async function applyClaudeProviderConfigAction(
  rt: StoreRuntime,
  input: ImportClaudeConfigInput,
  refreshCatalogSilently: () => void,
): Promise<EngineRuntimeStatus> {
  const client = rt.getClient();
  if (!client.importClaudeConfig) throw new Error('Daemon client does not support importClaudeConfig.');
  const res = await client.importClaudeConfig(input);
  rt.setState((prev) => ({ ...prev, enginesStatus: { ...prev.enginesStatus, claude: res.status } }));
  if (client.listClaudeProviders) {
    void client.listClaudeProviders().then((snap) => {
      rt.setState((prev) => ({ ...prev, claudeProviders: snap.providers, activeClaudeProviderId: snap.activeProviderId }));
    }).catch(() => null);
  }
  refreshCatalogSilently();
  return res.status;
}

function buildEngineAuthImportActions(
  rt: StoreRuntime,
  refreshCatalogSilently: () => void,
): Pick<Phase6StoreActions, 'importAntigravityOAuthToken' | 'importAntigravityLocalAuth' | 'resetAntigravityOAuth' | 'updateAntigravityModels' | 'fetchClaudeLocalProviders' | 'applyClaudeProviderConfig'> {
  return {
    ...buildAntigravityStoreActions(rt, refreshCatalogSilently),
    async fetchClaudeLocalProviders() {
      const client = rt.getClient();
      if (!client.listClaudeLocalProviders) return [];
      const list = await client.listClaudeLocalProviders();
      rt.setState((prev) => ({ ...prev, claudeLocalProviders: list }));
      return list;
    },
    applyClaudeProviderConfig: (input) => applyClaudeProviderConfigAction(rt, input, refreshCatalogSilently),
  };
}

function syncProviderSnapshot(rt: StoreRuntime, snap: ClaudeProvidersSnapshot, refreshCatalogSilently: () => void): ClaudeProvidersSnapshot {
  rt.setState((prev) => ({ ...prev, claudeProviders: snap.providers, activeClaudeProviderId: snap.activeProviderId }));
  const client = rt.getClient();
  if (client.getEnginesStatus) void client.getEnginesStatus(false).then((enginesStatus) => rt.setState((prev) => ({ ...prev, enginesStatus }))).catch(() => null);
  refreshCatalogSilently();
  return snap;
}

async function saveClaudeProviderAction(
  rt: StoreRuntime,
  profile: ClaudeProviderProfile,
  refreshCatalogSilently: () => void,
): Promise<ClaudeProvidersSnapshot> {
  const client = rt.getClient();
  if (!client.saveClaudeProvider) throw new Error('Daemon client does not support saveClaudeProvider.');
  const prevProviders = rt.getState().claudeProviders;
  const exists = prevProviders.some((p) => p.id === profile.id);
  if (exists) {
    rt.setState((prev) => ({
      ...prev,
      claudeProviders: prev.claudeProviders.map((p) => (p.id === profile.id ? { ...p, ...profile } : p)),
    }));
  }
  try {
    return syncProviderSnapshot(rt, await client.saveClaudeProvider(profile), refreshCatalogSilently);
  } catch (err) {
    if (exists) rt.setState((prev) => ({ ...prev, claudeProviders: prevProviders }));
    throw err;
  }
}

function buildClaudeProviderActions(
  rt: StoreRuntime,
  refreshCatalogSilently: () => void,
): Pick<Phase6StoreActions, 'loadClaudeProviders' | 'saveClaudeProvider' | 'activateClaudeProvider' | 'deleteClaudeProvider' | 'fetchClaudeProviderModels'> {
  return {
    async loadClaudeProviders() {
      const client = rt.getClient();
      if (!client.listClaudeProviders) {
        return { providers: rt.getState().claudeProviders, activeProviderId: rt.getState().activeClaudeProviderId };
      }
      rt.setState((prev) => ({ ...prev, claudeProvidersLoading: true }));
      try {
        const snap = await client.listClaudeProviders();
        rt.setState((prev) => ({ ...prev, claudeProviders: snap.providers, activeClaudeProviderId: snap.activeProviderId, claudeProvidersLoading: false }));
        return snap;
      } catch (err) {
        rt.setState((prev) => ({ ...prev, claudeProvidersLoading: false }));
        throw err;
      }
    },
    saveClaudeProvider: (profile) => saveClaudeProviderAction(rt, profile, refreshCatalogSilently),
    async activateClaudeProvider(providerId) {
      const client = rt.getClient();
      if (!client.activateClaudeProvider) throw new Error('Daemon client does not support activateClaudeProvider.');
      return syncProviderSnapshot(rt, await client.activateClaudeProvider(providerId), refreshCatalogSilently);
    },
    async deleteClaudeProvider(providerId) {
      const client = rt.getClient();
      if (!client.deleteClaudeProvider) throw new Error('Daemon client does not support deleteClaudeProvider.');
      const res = await client.deleteClaudeProvider(providerId);
      syncProviderSnapshot(rt, res, refreshCatalogSilently);
      if (Array.isArray(res.smartRoutes)) {
        const smartRoutes = res.smartRoutes;
        rt.setState((prev) => ({ ...prev, smartRoutes }));
      } else if (client.listSmartRoutes) {
        await client.listSmartRoutes().then((smartRoutes) => rt.setState((prev) => ({ ...prev, smartRoutes }))).catch(() => null);
      }
      return res;
    },
    async fetchClaudeProviderModels(input) {
      const client = rt.getClient();
      if (!client.fetchClaudeProviderModels) throw new Error('Daemon client does not support fetchClaudeProviderModels.');
      return await client.fetchClaudeProviderModels(input);
    },
  };
}

function syncConversationRuntimeFields(conv: ConversationRecord): ConversationRecord {
  const rtCfg = readConversationRuntime(conv);
  const mergedConfig: ConversationRuntimeConfig = {
    ...(conv.runtimeConfig ?? {}),
    modelOverride: rtCfg.modelOverride,
    effortLevel: rtCfg.effortLevel,
    ultracode: rtCfg.ultracode,
    permissionMode: rtCfg.permissionMode,
    ...(rtCfg.agentMode !== undefined ? { agentMode: rtCfg.agentMode } : {}),
    ...(rtCfg.harness !== undefined ? { harness: rtCfg.harness } : {}),
  };
  return {
    ...conv,
    runtimeConfig: mergedConfig,
    modelOverride: rtCfg.modelOverride,
    effortLevel: rtCfg.effortLevel,
    ultracode: rtCfg.ultracode,
    permissionMode: rtCfg.permissionMode,
    ...(rtCfg.agentMode !== undefined ? { agentMode: rtCfg.agentMode } : {}),
  };
}

function applyOptimisticRuntimePatch(
  conv: ConversationRecord,
  patch: UpdateConversationRuntimeConfigInput,
): ConversationRecord {
  const nextMembers =
    patch.harness && conv.members.length > 0
      ? conv.members.map((m, idx) => (idx === 0 ? { ...m, harness: patch.harness! } : m))
      : conv.members;
  const nextRuntimeConfig: ConversationRuntimeConfig = {
    ...readConversationRuntime(conv),
    ...(conv.runtimeConfig ?? {}),
    ...(patch.modelOverride !== undefined ? { modelOverride: patch.modelOverride } : {}),
    ...(patch.effortLevel !== undefined ? { effortLevel: patch.effortLevel } : {}),
    ...(patch.ultracode !== undefined ? { ultracode: patch.ultracode } : {}),
    ...(patch.permissionMode !== undefined ? { permissionMode: patch.permissionMode } : {}),
    ...(patch.agentMode !== undefined ? { agentMode: patch.agentMode } : {}),
    ...(patch.harness !== undefined ? { harness: patch.harness } : {}),
  };
  return syncConversationRuntimeFields({ ...conv, members: nextMembers, runtimeConfig: nextRuntimeConfig });
}

function mergeConversationMeta(
  existing: Record<string, unknown> | undefined,
  patch: Record<string, unknown>,
): Record<string, unknown> {
  const next: Record<string, unknown> = { ...(existing ?? {}) };
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue;
    if (value === null) delete next[key];
    else next[key] = value;
  }
  return next;
}

async function patchConversationField(
  rt: StoreRuntime,
  conversationId: string,
  optimistic: (c: ConversationRecord) => ConversationRecord,
  payload: { title?: string; cwd?: string; meta?: Record<string, unknown> },
): Promise<ConversationRecord | null> {
  rt.setState((prev) => ({ ...prev, conversations: prev.conversations.map((c) => (c.id === conversationId ? optimistic(c) : c)) }));
  const client = rt.getClient();
  if (!client.updateConversation) return rt.getState().conversations.find((c) => c.id === conversationId) ?? null;
  const updated = await client.updateConversation(conversationId, payload);
  rt.setState((prev) => ({ ...prev, conversations: prev.conversations.map((c) => (c.id === conversationId ? updated : c)) }));
  return updated;
}

function buildConversationPatchActions(
  rt: StoreRuntime,
): Pick<Phase6StoreActions, 'patchConversationRuntime' | 'renameConversation' | 'updateConversationMeta' | 'moveConversationProject'> {
  return {
    async patchConversationRuntime(conversationId, patch) {
      rt.setState((prev) => ({ ...prev, conversations: prev.conversations.map((c) => (c.id === conversationId ? applyOptimisticRuntimePatch(c, patch) : c)) }));
      const client = rt.getClient();
      if (!client.updateConversationRuntimeConfig) return rt.getState().conversations.find((c) => c.id === conversationId) ?? null;
      const updated = syncConversationRuntimeFields(await client.updateConversationRuntimeConfig(conversationId, patch));
      rt.setState((prev) => ({ ...prev, conversations: prev.conversations.map((c) => (c.id === conversationId ? updated : c)) }));
      return updated;
    },
    async renameConversation(conversationId, title) {
      const clean = title.trim();
      if (!clean) return rt.getState().conversations.find((c) => c.id === conversationId) ?? null;
      return patchConversationField(rt, conversationId, (c) => ({ ...c, title: clean }), { title: clean });
    },
    async updateConversationMeta(conversationId, metaPatch) {
      return patchConversationField(rt, conversationId, (c) => ({ ...c, meta: mergeConversationMeta(c.meta, metaPatch) }), { meta: metaPatch });
    },
    async moveConversationProject(conversationId, cwd) {
      const clean = cwd.trim();
      if (!clean) return rt.getState().conversations.find((c) => c.id === conversationId) ?? null;
      return patchConversationField(rt, conversationId, (c) => ({ ...c, cwd: clean }), { cwd: clean });
    },
  };
}

function extractExternalIdsForConversations(
  conversations: readonly ConversationRecord[],
  targetIds: ReadonlySet<string>,
): Set<string> {
  const extIds = new Set<string>();
  for (const conv of conversations) {
    if (!targetIds.has(conv.id)) continue;
    const meta = conv.meta && typeof conv.meta === 'object' ? (conv.meta as Record<string, unknown>) : null;
    const importedFrom =
      meta?.importedFrom && typeof meta.importedFrom === 'object'
        ? (meta.importedFrom as Record<string, unknown>)
        : null;
    const ext =
      (typeof importedFrom?.externalId === 'string' ? importedFrom.externalId.trim() : '') ||
      (typeof meta?.externalId === 'string' ? meta.externalId.trim() : '');
    if (ext) extIds.add(ext.toLowerCase());
  }
  return extIds;
}

function clearImportedCandidatesForConversations(
  importScan: ImportScanResult | null,
  conversations: readonly ConversationRecord[],
  targetIds: ReadonlySet<string>,
): ImportScanResult | null {
  if (!importScan || targetIds.size === 0) return importScan;
  const extIds = extractExternalIdsForConversations(conversations, targetIds);
  let changed = false;
  const candidates = importScan.candidates.map((cand) => {
    const matchesConvId = Boolean(cand.importedConversationId && targetIds.has(cand.importedConversationId));
    const matchesExtId = extIds.has(cand.externalId.trim().toLowerCase());
    if (!matchesConvId && !matchesExtId) return cand;
    if (!cand.alreadyImported && cand.importedConversationId === null) return cand;
    changed = true;
    return { ...cand, alreadyImported: false, importedConversationId: null };
  });
  return changed ? { ...importScan, candidates } : importScan;
}

function refreshImportScanIfLoaded(rt: StoreRuntime): void {
  if (rt.getState().importScan !== null) void rt.refreshImportScan();
}

function withRestoredScan(prev: ReturnType<StoreRuntime['getState']>, nextConvs: ConversationRecord[]) {
  const activeConvs = nextConvs.filter((c) => !c.trashedAt);
  return { ...prev, conversations: nextConvs, importScan: prev.importScan ? crossMarkImportedCandidates(prev.importScan, activeConvs) : null };
}

function buildConversationArchiveActions(
  rt: StoreRuntime,
): Pick<Phase6StoreActions, 'setConversationArchived' | 'trashConversation' | 'restoreConversation'> {
  return {
    async setConversationArchived(conversationId, archived) {
      const optimisticTs = archived ? new Date().toISOString() : null;
      rt.setState((prev) => ({ ...prev, conversations: prev.conversations.map((c) => (c.id === conversationId ? { ...c, archivedAt: optimisticTs } : c)) }));
      const client = rt.getClient();
      if (!client.updateConversation) return rt.getState().conversations.find((c) => c.id === conversationId) ?? null;
      const updated = await client.updateConversation(conversationId, { archived });
      rt.setState((prev) => ({ ...prev, conversations: prev.conversations.map((c) => (c.id === conversationId ? updated : c)) }));
      return updated;
    },
    async trashConversation(conversationId) {
      const optimisticTs = new Date().toISOString();
      const targetIds = new Set([conversationId]);
      rt.setState((prev) => ({
        ...prev,
        conversations: prev.conversations.map((c) => (c.id === conversationId ? { ...c, trashedAt: optimisticTs } : c)),
        importScan: clearImportedCandidatesForConversations(prev.importScan, prev.conversations, targetIds),
        ...(prev.activeConversationId === conversationId ? { activeConversationId: null, activeThreadId: null, activeNav: 'chat' } : {}),
      }));
      const client = rt.getClient();
      if (!client.updateConversation) return rt.getState().conversations.find((c) => c.id === conversationId) ?? null;
      const updated = await client.updateConversation(conversationId, { trashed: true });
      rt.setState((prev) => ({ ...prev, conversations: prev.conversations.map((c) => (c.id === conversationId ? updated : c)) }));
      refreshImportScanIfLoaded(rt);
      return updated;
    },
    async restoreConversation(conversationId) {
      rt.setState((prev) => withRestoredScan(prev, prev.conversations.map((c) => (c.id === conversationId ? { ...c, trashedAt: null } : c))));
      const client = rt.getClient();
      if (!client.updateConversation) return rt.getState().conversations.find((c) => c.id === conversationId) ?? null;
      const updated = await client.updateConversation(conversationId, { trashed: false });
      rt.setState((prev) => withRestoredScan(prev, prev.conversations.map((c) => (c.id === conversationId ? updated : c))));
      refreshImportScanIfLoaded(rt);
      return updated;
    },
  };
}

async function deleteConversationAction(rt: StoreRuntime, conversationId: string, options?: { permanent?: boolean }): Promise<void> {
  const permanent = options?.permanent ?? true;
  const client = rt.getClient();
  const targetIds = new Set([conversationId]);
  const res = client.deleteConversation ? await client.deleteConversation(conversationId, { permanent }) : undefined;
  if (!permanent && res?.mode === 'trashed' && res.conversation) {
    const trashedConv = res.conversation;
    rt.setState((prev) => ({
      ...prev,
      conversations: prev.conversations.map((c) => (c.id === conversationId ? trashedConv : c)),
      importScan: clearImportedCandidatesForConversations(prev.importScan, prev.conversations, targetIds),
      ...(prev.activeConversationId === conversationId ? { activeConversationId: null, activeThreadId: null, activeNav: 'chat' } : {}),
    }));
    refreshImportScanIfLoaded(rt);
    return;
  }
  const nextPins = rt.getState().pinnedConversationIds.filter((id) => id !== conversationId);
  writeStoredPinnedConversationIds(nextPins);
  rt.setState((prev) => ({
    ...prev,
    conversations: prev.conversations.filter((c) => c.id !== conversationId),
    pinnedConversationIds: nextPins,
    importScan: clearImportedCandidatesForConversations(prev.importScan, prev.conversations, targetIds),
    ...(prev.activeConversationId === conversationId ? { activeConversationId: null, activeThreadId: null, activeNav: 'chat' } : {}),
  }));
  refreshImportScanIfLoaded(rt);
}

async function emptyConversationTrashAction(rt: StoreRuntime): Promise<number> {
  const client = rt.getClient();
  const res = client.emptyConversationTrash ? await client.emptyConversationTrash() : null;
  const purgedSet = new Set(res?.purgedIds ?? []);
  const shouldDrop = (c: ConversationRecord) => Boolean(c.trashedAt) || purgedSet.has(c.id);
  const droppedIds = new Set(rt.getState().conversations.filter(shouldDrop).map((c) => c.id));
  const targetIds = new Set([...droppedIds, ...purgedSet]);
  const nextPins = rt.getState().pinnedConversationIds.filter((id) => !droppedIds.has(id));
  writeStoredPinnedConversationIds(nextPins);
  rt.setState((prev) => ({
    ...prev,
    conversations: prev.conversations.filter((c) => !shouldDrop(c)),
    pinnedConversationIds: nextPins,
    importScan: clearImportedCandidatesForConversations(prev.importScan, prev.conversations, targetIds),
    ...(prev.activeConversationId && droppedIds.has(prev.activeConversationId) ? { activeConversationId: null, activeThreadId: null, activeNav: 'chat' } : {}),
  }));
  refreshImportScanIfLoaded(rt);
  return res?.purgedCount ?? droppedIds.size;
}

function buildConversationPurgeActions(rt: StoreRuntime): Pick<Phase6StoreActions, 'deleteConversation' | 'emptyConversationTrash'> {
  return {
    deleteConversation: (conversationId, options) => deleteConversationAction(rt, conversationId, options),
    emptyConversationTrash: () => emptyConversationTrashAction(rt),
  };
}

function buildSmartRouteActions(rt: StoreRuntime): Pick<Phase6StoreActions, 'refreshSmartRoutes' | 'upsertSmartRoute' | 'deleteSmartRoute'> {
  return {
    async refreshSmartRoutes() {
      const client = rt.getClient();
      if (!client.listSmartRoutes) return rt.getState().smartRoutes;
      const routes = await client.listSmartRoutes();
      rt.setState((prev) => ({ ...prev, smartRoutes: routes }));
      return routes;
    },
    async upsertSmartRoute(input) {
      const client = rt.getClient();
      if (!client.upsertSmartRoute) throw new Error('Daemon client does not support upsertSmartRoute.');
      const res = await client.upsertSmartRoute(input);
      rt.setState((prev) => ({ ...prev, smartRoutes: Array.isArray(res.routes) ? res.routes : prev.smartRoutes }));
      return res.route;
    },
    async deleteSmartRoute(routeId) {
      const client = rt.getClient();
      if (!client.deleteSmartRoute) throw new Error('Daemon client does not support deleteSmartRoute.');
      const res = await client.deleteSmartRoute(routeId);
      rt.setState((prev) => ({ ...prev, smartRoutes: Array.isArray(res.routes) ? res.routes : prev.smartRoutes.filter((r) => r.id !== routeId) }));
      return res.deleted;
    },
  };
}

export function buildPhase6Actions(rt: StoreRuntime): Phase6StoreActions {
  const refreshModelsCatalog = async (forceRefresh = false): Promise<ModelsCatalogSnapshot> => {
    const client = rt.getClient();
    if (!client.getModelsCatalog) return rt.getState().modelsCatalog;
    rt.setState((prev) => ({ ...prev, modelsLoading: true }));
    try {
      const catalog = await client.getModelsCatalog(forceRefresh);
      rt.setState((prev) => ({ ...prev, modelsCatalog: catalog, modelsLoading: false }));
      return catalog;
    } catch (err) {
      rt.setState((prev) => ({ ...prev, modelsLoading: false }));
      throw err;
    }
  };
  const silentCatalog = () => { void refreshModelsCatalog(true).catch(() => null); };

  return {
    ...buildEngineBinaryStatusActions(rt, silentCatalog),
    ...buildEngineAuthImportActions(rt, silentCatalog),
    ...buildClaudeProviderActions(rt, silentCatalog),
    refreshModelsCatalog,
    ...buildSmartRouteActions(rt),
    ...buildConversationPatchActions(rt),
    ...buildConversationArchiveActions(rt),
    ...buildConversationPurgeActions(rt),
  };
}
