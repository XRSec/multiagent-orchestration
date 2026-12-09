/**
 * Purpose: Store actions for Antigravity OAuth token import, local auth auto-import, auth reset, and per-model enable/disable toggles.
 * Context: Extracted from daemonStorePhase6.ts to keep every store slice <= 500 lines and every function <= 50 lines.
 * Exports/Usage: Export AntigravityStoreActions and buildAntigravityStoreActions from './daemonStoreAntigravity.ts'.
 * Prerequisites: ../types/index.ts and ./daemonSse.ts.
 */
import type {
  EngineRuntimeStatus,
  ImportAntigravityTokenResult,
  ImportLocalAntigravityResult,
  UpdateAgyModelsInput,
  UpdateAgyModelsResult,
} from '../types/index.ts';
import type { StoreRuntime } from './daemonSse.ts';
import { buildAgyPoolStoreActions, type AgyPoolStoreActions } from './daemonStoreAgyPool.ts';

export interface AntigravityStoreActions extends Partial<AgyPoolStoreActions> {
  importAntigravityOAuthToken(rawToken: string): Promise<ImportAntigravityTokenResult>;
  importAntigravityLocalAuth(input?: { readonly skipLiveVerify?: boolean }): Promise<ImportLocalAntigravityResult>;
  resetAntigravityOAuth(): Promise<EngineRuntimeStatus>;
  updateAntigravityModels(input: UpdateAgyModelsInput): Promise<UpdateAgyModelsResult>;
}

function mergePreservedQuota(
  prevAgy: EngineRuntimeStatus,
  disabledModelIds: readonly string[],
): EngineRuntimeStatus {
  return {
    ...prevAgy,
    disabledModelIds,
    quotaGroups: prevAgy.quotaGroups,
    ...(prevAgy.quotaStale !== undefined ? { quotaStale: prevAgy.quotaStale } : {}),
    ...(prevAgy.quotaError !== undefined ? { quotaError: prevAgy.quotaError } : {}),
    ...(prevAgy.quotaUpdatedAt !== undefined ? { quotaUpdatedAt: prevAgy.quotaUpdatedAt } : {}),
  };
}

async function updateAntigravityModelsAction(
  rt: StoreRuntime,
  input: UpdateAgyModelsInput,
): Promise<UpdateAgyModelsResult> {
  const client = rt.getClient();
  if (!client.updateAntigravityModels) throw new Error('Daemon client does not support updateAntigravityModels.');
  const snapshot = rt.getState();
  const prevAgy = snapshot.enginesStatus.agy;
  const prevCatalog = snapshot.modelsCatalog;
  const curIds: string[] = prevAgy.disabledModelIds
    ? [...prevAgy.disabledModelIds]
    : prevCatalog.models.filter((m) => m.engine === 'agy' && m.enabled === false).map((m) => m.id);
  const nextDisabled: string[] = input.disabledModelIds !== undefined
    ? [...new Set(input.disabledModelIds)]
    : input.modelId
      ? (input.enabled ? curIds.filter((id) => id !== input.modelId) : [...new Set([...curIds, input.modelId])])
      : curIds;
  const nextSet = new Set(nextDisabled);
  rt.setState((prev) => ({
    ...prev,
    enginesStatus: { ...prev.enginesStatus, agy: mergePreservedQuota(prev.enginesStatus.agy, nextDisabled) },
    modelsCatalog: {
      ...prev.modelsCatalog,
      models: prev.modelsCatalog.models.map((m) => (m.engine === 'agy' ? { ...m, enabled: !nextSet.has(m.id) } : m)),
    },
  }));
  try {
    const res = await client.updateAntigravityModels(input);
    rt.setState((prev) => ({
      ...prev,
      enginesStatus: { ...prev.enginesStatus, agy: mergePreservedQuota(prev.enginesStatus.agy, res.disabledModelIds) },
      modelsCatalog: res.catalog,
    }));
    return res;
  } catch (err) {
    rt.setState((prev) => ({ ...prev, enginesStatus: { ...prev.enginesStatus, agy: prevAgy }, modelsCatalog: prevCatalog }));
    throw err;
  }
}

export function buildAntigravityStoreActions(
  rt: StoreRuntime,
  refreshCatalogSilently: () => void,
): AntigravityStoreActions & AgyPoolStoreActions {
  return {
    ...buildAgyPoolStoreActions(rt, refreshCatalogSilently),
    async importAntigravityOAuthToken(rawToken) {
      const client = rt.getClient();
      if (!client.importAntigravityToken) throw new Error('Daemon client does not support importAntigravityToken.');
      const res = await client.importAntigravityToken(rawToken);
      rt.setState((prev) => ({ ...prev, enginesStatus: { ...prev.enginesStatus, agy: res.status } }));
      refreshCatalogSilently();
      return res;
    },
    async importAntigravityLocalAuth(input) {
      const client = rt.getClient();
      if (!client.importAntigravityLocalAuth) throw new Error('Daemon client does not support importAntigravityLocalAuth.');
      const res = await client.importAntigravityLocalAuth(input);
      rt.setState((prev) => ({ ...prev, enginesStatus: { ...prev.enginesStatus, agy: res.status } }));
      refreshCatalogSilently();
      return res;
    },
    async resetAntigravityOAuth() {
      const client = rt.getClient();
      if (!client.resetAntigravityAuth) throw new Error('Daemon client does not support resetAntigravityAuth.');
      const res = await client.resetAntigravityAuth();
      const nextAgy = res.agy ?? res.status ?? rt.getState().enginesStatus.agy;
      rt.setState((prev) => ({
        ...prev,
        enginesStatus: { agy: nextAgy, claude: res.claude ?? prev.enginesStatus.claude },
      }));
      refreshCatalogSilently();
      return nextAgy;
    },
    updateAntigravityModels: (input) => updateAntigravityModelsAction(rt, input),
  };
}
