/**
 * Purpose: Concurrent per-account Antigravity quota refresh tracking, partial state merging, and bounded batch refresh.
 * Context: Prevents multi-click spinner loss and out-of-order snapshot clobbering across AgyAccountsSection and EnginesSettingsSection.
 * Exports/Usage: Export AgyBatchRefreshSummary, refreshSingleAgyAccountUsage, and refreshAllAgyAccountsUsage.
 * Prerequisites: Node >= 22.18.0 ESM (erasableSyntaxOnly: true), ../types/index.ts, ./daemonSse.ts.
 */
import type { AgyAccountMutationResult, AntigravityAccountSummary } from '../types/index.ts';
import type { StoreRuntime } from './daemonSse.ts';

export interface AgyBatchRefreshSummary {
  readonly total: number;
  readonly succeeded: number;
  readonly failed: number;
  readonly verificationRequired: number;
}

function setAccountRefreshing(rt: StoreRuntime, id: string, active: boolean): void {
  rt.setState((prev) => {
    const exists = prev.agyRefreshingAccountIds.includes(id);
    if (active === exists) return prev;
    const nextIds = active
      ? [...prev.agyRefreshingAccountIds, id]
      : prev.agyRefreshingAccountIds.filter((item) => item !== id);
    return { ...prev, agyRefreshingAccountIds: nextIds };
  });
}

export function mergeRefreshedAgyAccount(
  current: readonly AntigravityAccountSummary[],
  updated: AntigravityAccountSummary,
  fallbackAccounts: readonly AntigravityAccountSummary[],
): AntigravityAccountSummary[] {
  if (current.length === 0) return [...fallbackAccounts];
  let matched = false;
  const merged = current.map((acc) => {
    if (acc.id !== updated.id) return acc;
    matched = true;
    return updated;
  });
  return matched ? merged : [...merged, updated];
}

function applySingleAccountRefresh(rt: StoreRuntime, id: string, res: AgyAccountMutationResult): void {
  const updated = res.account ?? res.snapshot.accounts.find((a) => a.id === id);
  rt.setState((prev) => ({
    ...prev,
    agyAccounts: updated ? mergeRefreshedAgyAccount(prev.agyAccounts, updated, res.snapshot.accounts) : res.snapshot.accounts,
    agyPoolStrategy: res.snapshot.strategy,
    agyAccountsLoading: false,
    agyBrowserLoginRunning: res.snapshot.browserLogin.running,
    agyBrowserLoginError: res.snapshot.browserLogin.lastError,
    agyHeadlessLogin: res.snapshot.headlessLogin ?? null,
  }));
}

export async function refreshSingleAgyAccountUsage(
  rt: StoreRuntime,
  id: string,
  refreshCatalogSilently: () => void,
): Promise<AgyAccountMutationResult> {
  const client = rt.getClient();
  if (!client.refreshAntigravityAccountUsage) {
    throw new Error('Daemon client does not support refreshAntigravityAccountUsage.');
  }
  setAccountRefreshing(rt, id, true);
  try {
    const res = await client.refreshAntigravityAccountUsage(id);
    applySingleAccountRefresh(rt, id, res);
    if (client.getEnginesStatus) {
      void client.getEnginesStatus(false)
        .then((enginesStatus) => rt.setState((prev) => ({ ...prev, enginesStatus })))
        .catch(() => null);
    }
    refreshCatalogSilently();
    return res;
  } finally {
    setAccountRefreshing(rt, id, false);
  }
}

export async function refreshAllAgyAccountsUsage(
  rt: StoreRuntime,
  refreshCatalogSilently: () => void,
  concurrency = 3,
): Promise<AgyBatchRefreshSummary> {
  const targets = rt.getState().agyAccounts.filter((acc) => acc.loggedOut !== true && acc.status !== 'logged-out');
  if (targets.length === 0) return { total: 0, succeeded: 0, failed: 0, verificationRequired: 0 };
  const workerCount = Math.max(1, Math.min(concurrency, targets.length));
  let cursor = 0;
  let succeeded = 0;
  let failed = 0;
  let verificationRequired = 0;
  const runWorker = async (): Promise<void> => {
    while (cursor < targets.length) {
      const account = targets[cursor++];
      if (!account) break;
      try {
        const res = await refreshSingleAgyAccountUsage(rt, account.id, refreshCatalogSilently);
        const acc = res.account ?? res.snapshot.accounts.find((a) => a.id === account.id);
        if (acc?.verificationRequired) verificationRequired += 1;
        else if (acc?.lastError) failed += 1;
        else succeeded += 1;
      } catch {
        failed += 1;
      }
    }
  };
  await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
  return { total: targets.length, succeeded, failed, verificationRequired };
}
