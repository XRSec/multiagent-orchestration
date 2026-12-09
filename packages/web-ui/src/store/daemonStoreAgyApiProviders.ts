/**
 * Purpose: Store actions for Track T32 Antigravity Gemini API providers and Smart Route dry-run preview.
 * Context: Composed into daemonStore.ts while keeping every store file <= 500 lines and every function <= 50 lines.
 * Exports/Usage: Export AgyApiProvidersStoreActions and createAgyApiProvidersActions.
 * Prerequisites: ../types/index.ts and ./daemonSse.ts.
 */
import type {
  AgyApiFetchModelsRequest,
  AgyApiFetchModelsResponse,
  AgyApiProviderMutationResult,
  AgyApiProvidersSnapshot,
  AgyApiProviderUpsertRequest,
  ModelsCatalogSnapshot,
  SmartRouteDryRunResult,
} from '../types/index.ts';
import type { StoreRuntime } from './daemonSse.ts';

export interface AgyApiProvidersStoreActions {
  loadAgyApiProviders(): Promise<AgyApiProvidersSnapshot>;
  saveAgyApiProvider(input: AgyApiProviderUpsertRequest): Promise<AgyApiProviderMutationResult>;
  toggleAgyApiProvider(id: string, enabled: boolean): Promise<AgyApiProviderMutationResult>;
  deleteAgyApiProvider(id: string): Promise<AgyApiProviderMutationResult>;
  fetchAgyApiProviderModels(input: AgyApiFetchModelsRequest): Promise<AgyApiFetchModelsResponse>;
  dryRunSmartRoute(routeId: string): Promise<SmartRouteDryRunResult>;
}

type CatalogRefresher = (forceRefresh?: boolean) => Promise<ModelsCatalogSnapshot>;

async function refreshCatalogNonFatal(rt: StoreRuntime, refreshModelsCatalog?: CatalogRefresher): Promise<void> {
  try {
    if (refreshModelsCatalog) {
      await refreshModelsCatalog(true);
      return;
    }
    const client = rt.getClient();
    if (!client.getModelsCatalog) return;
    const modelsCatalog = await client.getModelsCatalog(true);
    rt.setState((prev) => ({ ...prev, modelsCatalog }));
  } catch {
    // Non-fatal: mutation already persisted provider state.
  }
}

async function applyProviderMutation(
  rt: StoreRuntime,
  res: AgyApiProviderMutationResult,
  syncRoutes: boolean,
  refreshModelsCatalog?: CatalogRefresher,
): Promise<AgyApiProviderMutationResult> {
  rt.setState((prev) => ({
    ...prev,
    agyApiProviders: res.providers,
    ...(Array.isArray(res.smartRoutes) ? { smartRoutes: [...res.smartRoutes] } : {}),
    ...(res.catalog ? { modelsCatalog: res.catalog } : {}),
  }));
  const client = rt.getClient();
  if (syncRoutes && !Array.isArray(res.smartRoutes) && client.listSmartRoutes) {
    await client.listSmartRoutes().then((smartRoutes) => rt.setState((prev) => ({ ...prev, smartRoutes }))).catch(() => null);
  }
  if (!res.catalog) await refreshCatalogNonFatal(rt, refreshModelsCatalog);
  return res;
}

async function loadProvidersAction(rt: StoreRuntime): Promise<AgyApiProvidersSnapshot> {
  const client = rt.getClient();
  if (!client.listAgyApiProviders) return { providers: rt.getState().agyApiProviders };
  rt.setState((prev) => ({ ...prev, agyApiProvidersLoading: true }));
  try {
    const snap = await client.listAgyApiProviders();
    rt.setState((prev) => ({ ...prev, agyApiProviders: snap.providers, agyApiProvidersLoading: false }));
    return snap;
  } catch (err) {
    rt.setState((prev) => ({ ...prev, agyApiProvidersLoading: false }));
    throw err;
  }
}

export function createAgyApiProvidersActions(
  rt: StoreRuntime,
  refreshModelsCatalog?: CatalogRefresher,
): AgyApiProvidersStoreActions {
  return {
    loadAgyApiProviders: () => loadProvidersAction(rt),
    async saveAgyApiProvider(input) {
      const client = rt.getClient();
      if (!client.saveAgyApiProvider) throw new Error('Daemon client does not support saveAgyApiProvider.');
      const res = await client.saveAgyApiProvider(input);
      return applyProviderMutation(rt, res, false, refreshModelsCatalog);
    },
    async toggleAgyApiProvider(id, enabled) {
      const client = rt.getClient();
      if (!client.toggleAgyApiProvider) throw new Error('Daemon client does not support toggleAgyApiProvider.');
      const res = await client.toggleAgyApiProvider(id, enabled);
      return applyProviderMutation(rt, res, false, refreshModelsCatalog);
    },
    async deleteAgyApiProvider(id) {
      const client = rt.getClient();
      if (!client.deleteAgyApiProvider) throw new Error('Daemon client does not support deleteAgyApiProvider.');
      const res = await client.deleteAgyApiProvider(id);
      return applyProviderMutation(rt, res, true, refreshModelsCatalog);
    },
    async fetchAgyApiProviderModels(input) {
      const client = rt.getClient();
      if (!client.fetchAgyApiProviderModels) throw new Error('Daemon client does not support fetchAgyApiProviderModels.');
      return client.fetchAgyApiProviderModels(input);
    },
    async dryRunSmartRoute(routeId) {
      const client = rt.getClient();
      if (!client.dryRunSmartRoute) throw new Error('Daemon client does not support dryRunSmartRoute.');
      return client.dryRunSmartRoute(routeId);
    },
  };
}
