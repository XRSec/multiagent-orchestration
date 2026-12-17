/**
 * Purpose: Store actions for the Track T28 Antigravity multi-account pool (load, batch/local import, browser OAuth login/cancel, pause/delete, strategy, and per-account usage refresh).
 * Context: Composed into daemonStoreAntigravity.ts to keep every store module <= 260 lines and every function <= 45 lines.
 * Exports/Usage: Export AgyPoolStoreActions and buildAgyPoolStoreActions.
 * Prerequisites: ../types/index.ts and ./daemonSse.ts.
 */
import { i18n } from '../i18n/index.ts';
import type {
  AgyAccountDeleteResult,
  AgyAccountLogoutResult,
  AgyAccountMutationResult,
  AgyBrowserLoginResult,
  AgyCancelBrowserLoginResult,
  AgyCancelHeadlessLoginResult,
  AgyHeadlessLoginCompleteResult,
  AgyHeadlessLoginStartResult,
  AgyPoolStrategy,
  AntigravityAccountsSnapshot,
  ImportAgyBatchResult,
  UpdateAgyAccountInput,
  UpdateAgyAllocationsInput,
} from '../types/index.ts';
import type { StoreRuntime } from './daemonSse.ts';
import { refreshAllAgyAccountsUsage, refreshSingleAgyAccountUsage, type AgyBatchRefreshSummary } from './daemonStoreAgyPoolRefresh.ts';

export interface AgyPoolStoreActions {
  loadAntigravityAccounts(): Promise<AntigravityAccountsSnapshot>;
  importAntigravityTokens(rawInput: string, label?: string): Promise<ImportAgyBatchResult>;
  importLocalAntigravityAccounts(): Promise<ImportAgyBatchResult>;
  loginAntigravityAccountBrowser(label?: string): Promise<AgyBrowserLoginResult>;
  cancelAntigravityBrowserLogin(): Promise<AgyCancelBrowserLoginResult>;
  startAntigravityHeadlessLogin(input?: { label?: string; timeoutMs?: number }): Promise<AgyHeadlessLoginStartResult>;
  completeAntigravityHeadlessLogin(input: { sessionId?: string; code: string }): Promise<AgyHeadlessLoginCompleteResult>;
  cancelAntigravityHeadlessLogin(): Promise<AgyCancelHeadlessLoginResult>;
  logoutAntigravityAccount(id: string): Promise<AgyAccountLogoutResult>;
  updateAntigravityAccount(id: string, patch: UpdateAgyAccountInput): Promise<AgyAccountMutationResult>;
  deleteAntigravityAccount(id: string): Promise<AgyAccountDeleteResult>;
  updateAntigravityPoolStrategy(strategy: AgyPoolStrategy): Promise<AntigravityAccountsSnapshot>;
  updateAntigravityAllocations(input: UpdateAgyAllocationsInput): Promise<boolean>;
  reorderAntigravityAccounts(orderedIds: readonly string[]): Promise<AntigravityAccountsSnapshot>;
  refreshAntigravityAccountUsage(id: string): Promise<AgyAccountMutationResult>;
  refreshAllAntigravityAccountsUsage(concurrency?: number): Promise<AgyBatchRefreshSummary>;
}

function readFallbackPoolSnapshot(rt: StoreRuntime): AntigravityAccountsSnapshot {
  const s = rt.getState();
  return {
    strategy: s.agyPoolStrategy,
    defaultAccountId: s.agyAccounts.find((a) => a.isDefault)?.id ?? null,
    accounts: s.agyAccounts,
    browserLogin: {
      running: s.agyBrowserLoginRunning,
      startedAt: null,
      stage: null,
      lastError: s.agyBrowserLoginError,
    },
  };
}

function unwrapPoolSnapshot(
  res: AntigravityAccountsSnapshot | { readonly snapshot?: AntigravityAccountsSnapshot },
): AntigravityAccountsSnapshot {
  if (res && 'accounts' in res && Array.isArray(res.accounts)) return res;
  if (res && 'snapshot' in res && res.snapshot && Array.isArray(res.snapshot.accounts)) return res.snapshot;
  throw new Error(i18n.t('workspace:store.invalidPoolSnapshot'));
}
function applyPoolSnapshot(rt: StoreRuntime, snapshot: AntigravityAccountsSnapshot): void {
  rt.setState((prev) => ({
    ...prev,
    agyAccounts: snapshot.accounts,
    agyPoolStrategy: snapshot.strategy,
    agyAccountsLoading: false,
    agyBrowserLoginRunning: snapshot.browserLogin.running,
    agyBrowserLoginError: snapshot.browserLogin.lastError,
    agyHeadlessLogin: snapshot.headlessLogin ?? null,
  }));
}

function refreshStatusAndCatalog(rt: StoreRuntime, refreshCatalogSilently: () => void): void {
  const client = rt.getClient();
  if (client.getEnginesStatus) {
    void client.getEnginesStatus(false)
      .then((enginesStatus) => rt.setState((prev) => ({ ...prev, enginesStatus })))
      .catch(() => null);
  }
  refreshCatalogSilently();
}

async function runPoolMutation<T extends { readonly snapshot: AntigravityAccountsSnapshot }>(
  rt: StoreRuntime,
  refreshCatalogSilently: () => void,
  work: () => Promise<T>,
): Promise<T> {
  const res = await work();
  applyPoolSnapshot(rt, res.snapshot);
  refreshStatusAndCatalog(rt, refreshCatalogSilently);
  return res;
}

function buildLoginAndImportActions(
  rt: StoreRuntime,
  refreshCatalogSilently: () => void,
): Pick<
  AgyPoolStoreActions,
  'importAntigravityTokens' | 'importLocalAntigravityAccounts' | 'loginAntigravityAccountBrowser' | 'cancelAntigravityBrowserLogin'
> {
  return {
    importAntigravityTokens(rawInput, label) {
      const client = rt.getClient();
      if (!client.importAntigravityTokens) throw new Error('Daemon client does not support importAntigravityTokens.');
      return runPoolMutation(rt, refreshCatalogSilently, () => client.importAntigravityTokens!(rawInput, label));
    },
    importLocalAntigravityAccounts() {
      const client = rt.getClient();
      if (!client.importLocalAntigravityAccounts) throw new Error('Daemon client does not support importLocalAntigravityAccounts.');
      return runPoolMutation(rt, refreshCatalogSilently, () => client.importLocalAntigravityAccounts!());
    },
    async loginAntigravityAccountBrowser(label) {
      const client = rt.getClient();
      if (!client.loginAntigravityAccountBrowser) throw new Error('Daemon client does not support loginAntigravityAccountBrowser.');
      rt.setState((prev) => ({ ...prev, agyBrowserLoginRunning: true, agyBrowserLoginError: null }));
      try {
        return await runPoolMutation(rt, refreshCatalogSilently, () => client.loginAntigravityAccountBrowser!(label));
      } catch (err) {
        const message = err instanceof Error ? err.message : i18n.t('workspace:store.agyBrowserLoginFailed');
        rt.setState((prev) => ({ ...prev, agyBrowserLoginRunning: false, agyBrowserLoginError: message }));
        throw err;
      }
    },
    cancelAntigravityBrowserLogin() {
      const client = rt.getClient();
      if (!client.cancelAntigravityBrowserLogin) throw new Error('Daemon client does not support cancelAntigravityBrowserLogin.');
      return runPoolMutation(rt, refreshCatalogSilently, () => client.cancelAntigravityBrowserLogin!());
    },
  };
}

type AccountCrudActionKeys =
  | 'updateAntigravityAccount'
  | 'deleteAntigravityAccount'
  | 'updateAntigravityPoolStrategy'
  | 'updateAntigravityAllocations'
  | 'reorderAntigravityAccounts'
  | 'refreshAntigravityAccountUsage'
  | 'refreshAllAntigravityAccountsUsage';

function buildAccountCrudActions(
  rt: StoreRuntime,
  refreshCatalogSilently: () => void,
): Pick<AgyPoolStoreActions, AccountCrudActionKeys> {
  return {
    updateAntigravityAccount(id, patch) {
      const client = rt.getClient();
      if (!client.updateAntigravityAccount) throw new Error('Daemon client does not support updateAntigravityAccount.');
      return runPoolMutation(rt, refreshCatalogSilently, () => client.updateAntigravityAccount!(id, patch));
    },
    deleteAntigravityAccount(id) {
      const client = rt.getClient();
      if (!client.deleteAntigravityAccount) throw new Error('Daemon client does not support deleteAntigravityAccount.');
      return runPoolMutation(rt, refreshCatalogSilently, () => client.deleteAntigravityAccount!(id));
    },
    async updateAntigravityPoolStrategy(strategy) {
      const client = rt.getClient();
      if (!client.updateAntigravityPoolStrategy) throw new Error('Daemon client does not support updateAntigravityPoolStrategy.');
      const snapshot = await client.updateAntigravityPoolStrategy(strategy);
      applyPoolSnapshot(rt, snapshot);
      refreshStatusAndCatalog(rt, refreshCatalogSilently);
      return snapshot;
    },
    async updateAntigravityAllocations(input) {
      const client = rt.getClient();
      if (!client.updateAntigravityAllocations) throw new Error('Daemon client does not support updateAntigravityAllocations.');
      const res = await client.updateAntigravityAllocations(input);
      applyPoolSnapshot(rt, unwrapPoolSnapshot(res));
      refreshStatusAndCatalog(rt, refreshCatalogSilently);
      return 'ok' in res && typeof res.ok === 'boolean' ? res.ok : true;
    },
    async reorderAntigravityAccounts(orderedIds) {
      const client = rt.getClient();
      if (!client.reorderAntigravityAccounts) throw new Error('Daemon client does not support reorderAntigravityAccounts.');
      const res = await client.reorderAntigravityAccounts(orderedIds);
      const snapshot = unwrapPoolSnapshot(res);
      applyPoolSnapshot(rt, snapshot);
      refreshStatusAndCatalog(rt, refreshCatalogSilently);
      return snapshot;
    },
    refreshAntigravityAccountUsage(id) {
      return refreshSingleAgyAccountUsage(rt, id, refreshCatalogSilently);
    },
    refreshAllAntigravityAccountsUsage(concurrency = 3) {
      return refreshAllAgyAccountsUsage(rt, refreshCatalogSilently, concurrency);
    },
  };
}

type HeadlessAndLogoutActionKeys =
  | 'startAntigravityHeadlessLogin'
  | 'completeAntigravityHeadlessLogin'
  | 'cancelAntigravityHeadlessLogin'
  | 'logoutAntigravityAccount';

function buildHeadlessAndLogoutActions(
  rt: StoreRuntime,
  refreshCatalogSilently: () => void,
): Pick<AgyPoolStoreActions, HeadlessAndLogoutActionKeys> {
  return {
    async startAntigravityHeadlessLogin(input) {
      const client = rt.getClient();
      if (!client.startAntigravityHeadlessLogin) throw new Error('Daemon client does not support startAntigravityHeadlessLogin.');
      const res = await runPoolMutation(rt, refreshCatalogSilently, () => client.startAntigravityHeadlessLogin!(input));
      if (!res.snapshot.headlessLogin) rt.setState((prev) => ({ ...prev, agyHeadlessLogin: res.status }));
      return res;
    },
    completeAntigravityHeadlessLogin(input) {
      const client = rt.getClient();
      if (!client.completeAntigravityHeadlessLogin) throw new Error('Daemon client does not support completeAntigravityHeadlessLogin.');
      return runPoolMutation(rt, refreshCatalogSilently, () => client.completeAntigravityHeadlessLogin!(input));
    },
    cancelAntigravityHeadlessLogin() {
      const client = rt.getClient();
      if (!client.cancelAntigravityHeadlessLogin) throw new Error('Daemon client does not support cancelAntigravityHeadlessLogin.');
      return runPoolMutation(rt, refreshCatalogSilently, () => client.cancelAntigravityHeadlessLogin!());
    },
    logoutAntigravityAccount(id) {
      const client = rt.getClient();
      if (!client.logoutAntigravityAccount) throw new Error('Daemon client does not support logoutAntigravityAccount.');
      return runPoolMutation(rt, refreshCatalogSilently, () => client.logoutAntigravityAccount!(id));
    },
  };
}

export function buildAgyPoolStoreActions(
  rt: StoreRuntime,
  refreshCatalogSilently: () => void,
): AgyPoolStoreActions {
  return {
    async loadAntigravityAccounts() {
      const client = rt.getClient();
      if (!client.listAntigravityAccounts) return readFallbackPoolSnapshot(rt);
      rt.setState((prev) => ({ ...prev, agyAccountsLoading: true }));
      try {
        const snapshot = await client.listAntigravityAccounts();
        applyPoolSnapshot(rt, snapshot);
        return snapshot;
      } catch (err) {
        rt.setState((prev) => ({ ...prev, agyAccountsLoading: false }));
        throw err;
      }
    },
    ...buildLoginAndImportActions(rt, refreshCatalogSilently),
    ...buildHeadlessAndLogoutActions(rt, refreshCatalogSilently),
    ...buildAccountCrudActions(rt, refreshCatalogSilently),
  };
}
