/**
 * Purpose: HTTP REST client method builders for the Track T28 Antigravity multi-account pool endpoints.
 * Context: Composed into Phase6DaemonClientMethods so daemonClient.ts stays <= 380 lines.
 * Exports/Usage: Export AgyAccountsClientMethods and buildAgyAccountsClientMethods.
 * Prerequisites: ../types/index.ts.
 */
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

export interface AgyAccountsClientMethods {
  listAntigravityAccounts(): Promise<AntigravityAccountsSnapshot>;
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
  updateAntigravityAllocations(input: UpdateAgyAllocationsInput): Promise<AntigravityAccountsSnapshot | AgyAccountMutationResult>;
  reorderAntigravityAccounts(orderedIds: readonly string[]): Promise<AntigravityAccountsSnapshot>;
  refreshAntigravityAccountUsage(id: string): Promise<AgyAccountMutationResult>;
}

type GetFn = <T>(path: string) => Promise<T>;
type SendFn = <T>(method: 'POST' | 'PUT' | 'PATCH' | 'DELETE', path: string, body?: unknown) => Promise<T>;

function buildHeadlessAndLogoutMethods(
  send: SendFn,
): Pick<
  AgyAccountsClientMethods,
  | 'startAntigravityHeadlessLogin'
  | 'completeAntigravityHeadlessLogin'
  | 'cancelAntigravityHeadlessLogin'
  | 'logoutAntigravityAccount'
> {
  return {
    startAntigravityHeadlessLogin: (input) =>
      send<AgyHeadlessLoginStartResult>('POST', '/api/engines/antigravity/accounts/login/headless/start', input ?? {}),
    completeAntigravityHeadlessLogin: (input) =>
      send<AgyHeadlessLoginCompleteResult>('POST', '/api/engines/antigravity/accounts/login/headless/complete', input),
    cancelAntigravityHeadlessLogin: () =>
      send<AgyCancelHeadlessLoginResult>('POST', '/api/engines/antigravity/accounts/login/headless/cancel', {}),
    logoutAntigravityAccount: (id) =>
      send<AgyAccountLogoutResult>('POST', `/api/engines/antigravity/accounts/${encodeURIComponent(id)}/logout`, {}),
  };
}

export function buildAgyAccountsClientMethods(get: GetFn, send: SendFn): AgyAccountsClientMethods {
  return {
    listAntigravityAccounts: () =>
      get<AntigravityAccountsSnapshot>('/api/engines/antigravity/accounts'),
    importAntigravityTokens: (rawInput, label) =>
      send<ImportAgyBatchResult>(
        'POST',
        '/api/engines/antigravity/accounts/import-token',
        label !== undefined ? { rawInput, label } : { rawInput },
      ),
    importLocalAntigravityAccounts: () =>
      send<ImportAgyBatchResult>('POST', '/api/engines/antigravity/accounts/import-local', {}),
    loginAntigravityAccountBrowser: (label) =>
      send<AgyBrowserLoginResult>(
        'POST',
        '/api/engines/antigravity/accounts/login',
        label !== undefined ? { label } : {},
      ),
    cancelAntigravityBrowserLogin: () =>
      send<AgyCancelBrowserLoginResult>('POST', '/api/engines/antigravity/accounts/login/cancel', {}),
    ...buildHeadlessAndLogoutMethods(send),
    updateAntigravityAccount: (id, patch) =>
      send<AgyAccountMutationResult>('PATCH', `/api/engines/antigravity/accounts/${encodeURIComponent(id)}`, patch),
    deleteAntigravityAccount: (id) =>
      send<AgyAccountDeleteResult>('DELETE', `/api/engines/antigravity/accounts/${encodeURIComponent(id)}`),
    updateAntigravityPoolStrategy: (strategy) =>
      send<AntigravityAccountsSnapshot>('PATCH', '/api/engines/antigravity/pool', { strategy }),
    updateAntigravityAllocations: (input) =>
      send<AntigravityAccountsSnapshot | AgyAccountMutationResult>('PUT', '/api/engines/antigravity/allocations', input),
    reorderAntigravityAccounts: (orderedIds) =>
      send<AntigravityAccountsSnapshot>('PUT', '/api/engines/antigravity/accounts/order', { orderedIds }),
    refreshAntigravityAccountUsage: (id) =>
      send<AgyAccountMutationResult>(
        'POST',
        `/api/engines/antigravity/accounts/${encodeURIComponent(id)}/refresh-usage`,
        {},
      ),
  };
}
