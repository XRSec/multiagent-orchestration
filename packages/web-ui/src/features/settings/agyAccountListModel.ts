/**
 * Purpose: Pure DOM-free filtering and multi-criteria sorting model for the Antigravity account pool list.
 * Context: Shared between AgyAccountListControls.tsx, AgyAccountsSection.tsx, and node:test unit suites.
 * Exports/Usage: Export filter/sort state types, constants, matchers, comparators, and filterAndSortAgyAccounts.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true), ../../types/index.ts, ./agyAllocationModel.ts.
 */
import {
  AGY_ACCOUNT_PLANS,
  type AgyAccountPlan,
  type AgyAccountStatus,
  type AntigravityAccountSummary,
} from '../../types/index.ts';
import { resolveAccountPlan, resolveAccountPoolRemaining } from './agyAllocationModel.ts';

export const AGY_ACCOUNT_STATUS_FILTERS = [
  'all',
  'ready',
  'paused',
  'cooldown',
  'verification-required',
  'logged-out',
] as const;
export type AgyAccountStatusFilter = (typeof AGY_ACCOUNT_STATUS_FILTERS)[number];

export const AGY_ACCOUNT_PLAN_FILTERS = ['all', ...AGY_ACCOUNT_PLANS] as const;
export type AgyAccountPlanFilter = (typeof AGY_ACCOUNT_PLAN_FILTERS)[number];

export const AGY_ACCOUNT_SORT_KEYS = [
  'manual',
  'gemini-quota',
  'third-party-quota',
  'min-quota',
  'plan',
  'weight',
  'name',
  'active-leases',
  'updated',
] as const;
export type AgyAccountSortKey = (typeof AGY_ACCOUNT_SORT_KEYS)[number];

export type AgyAccountSortDirection = 'asc' | 'desc';

export interface AgyAccountListFilterState {
  readonly query: string;
  readonly status: AgyAccountStatusFilter;
  readonly plan: AgyAccountPlanFilter;
  readonly sortBy: AgyAccountSortKey;
  readonly sortDir: AgyAccountSortDirection;
}

export const DEFAULT_AGY_ACCOUNT_LIST_FILTER_STATE: AgyAccountListFilterState = {
  query: '',
  status: 'all',
  plan: 'all',
  sortBy: 'manual',
  sortDir: 'asc',
};

const PLAN_SORT_RANK: Readonly<Record<AgyAccountPlan, number>> = {
  ultra: 7,
  pro: 6,
  'pixel-pro': 5,
  'student-pro': 4,
  'pro-trial': 3,
  free: 2,
  custom: 1,
};

export function createDefaultAgyAccountListFilterState(): AgyAccountListFilterState {
  return { ...DEFAULT_AGY_ACCOUNT_LIST_FILTER_STATE };
}

export function getDefaultSortDirection(sortBy: AgyAccountSortKey): AgyAccountSortDirection {
  return sortBy === 'manual' || sortBy === 'name' ? 'asc' : 'desc';
}

export function isAccountListFilterOrSortActive(
  state: Pick<AgyAccountListFilterState, 'query' | 'status' | 'plan' | 'sortBy'> & {
    readonly sortDir?: AgyAccountSortDirection;
  },
): boolean {
  return (
    state.query.trim() !== '' ||
    state.status !== 'all' ||
    state.plan !== 'all' ||
    state.sortBy !== 'manual'
  );
}

export function resolveEffectiveAccountStatus(account: AntigravityAccountSummary): AgyAccountStatus {
  if (account.loggedOut === true) return 'logged-out';
  return account.status;
}

export function matchesAccountQuery(account: AntigravityAccountSummary, rawQuery: string): boolean {
  const needle = rawQuery.trim().toLowerCase();
  if (!needle) return true;
  const fields = [account.email, account.label, account.subscriptionTier, account.id];
  return fields.some((field) => typeof field === 'string' && field.toLowerCase().includes(needle));
}

export function matchesAccountFilters(
  account: AntigravityAccountSummary,
  state: Pick<AgyAccountListFilterState, 'query' | 'status' | 'plan'>,
): boolean {
  if (!matchesAccountQuery(account, state.query)) return false;
  if (state.status !== 'all' && resolveEffectiveAccountStatus(account) !== state.status) return false;
  if (state.plan !== 'all' && resolveAccountPlan(account) !== state.plan) return false;
  return true;
}

function resolveAccountUpdatedMs(account: AntigravityAccountSummary): number {
  const raw = account.quotaUpdatedAt || account.updatedAt;
  if (!raw) return 0;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? ms : 0;
}

function resolveAccountSortName(account: AntigravityAccountSummary): string {
  return (account.email || account.label || account.id).trim().toLowerCase();
}

function resolveNumericSortValue(
  account: AntigravityAccountSummary,
  sortBy: Exclude<AgyAccountSortKey, 'manual' | 'name'>,
): number {
  switch (sortBy) {
    case 'gemini-quota':
      return resolveAccountPoolRemaining(account.quotaGroups, 'gemini');
    case 'third-party-quota':
      return resolveAccountPoolRemaining(account.quotaGroups, '3p');
    case 'min-quota':
      return Math.min(
        resolveAccountPoolRemaining(account.quotaGroups, 'gemini'),
        resolveAccountPoolRemaining(account.quotaGroups, '3p'),
      );
    case 'plan':
      return PLAN_SORT_RANK[resolveAccountPlan(account)] ?? 0;
    case 'weight':
      return Number.isFinite(account.weight) ? account.weight : 0;
    case 'active-leases':
      return Number.isFinite(account.activeLeases) ? account.activeLeases : 0;
    case 'updated':
      return resolveAccountUpdatedMs(account);
  }
}

export function compareAgyAccountsByKey(
  a: AntigravityAccountSummary,
  b: AntigravityAccountSummary,
  sortBy: AgyAccountSortKey,
): number {
  if (sortBy === 'manual') return 0;
  if (sortBy === 'name') {
    return resolveAccountSortName(a).localeCompare(resolveAccountSortName(b));
  }
  return resolveNumericSortValue(a, sortBy) - resolveNumericSortValue(b, sortBy);
}

export function filterAndSortAgyAccounts(
  accounts: readonly AntigravityAccountSummary[],
  state: AgyAccountListFilterState,
): AntigravityAccountSummary[] {
  const indexed = accounts
    .map((account, index) => ({ account, index }))
    .filter(({ account }) => matchesAccountFilters(account, state));
  if (state.sortBy === 'manual') return indexed.map((entry) => entry.account);
  const dirFactor = state.sortDir === 'desc' ? -1 : 1;
  indexed.sort((a, b) => {
    const cmp = compareAgyAccountsByKey(a.account, b.account, state.sortBy);
    return cmp !== 0 ? cmp * dirFactor : a.index - b.index;
  });
  return indexed.map((entry) => entry.account);
}

export function updateAccountListSortBy(
  prev: AgyAccountListFilterState,
  sortBy: AgyAccountSortKey,
): AgyAccountListFilterState {
  return { ...prev, sortBy, sortDir: getDefaultSortDirection(sortBy) };
}

export function toggleAccountListSortDirection(
  prev: AgyAccountListFilterState,
): AgyAccountListFilterState {
  if (prev.sortBy === 'manual') return prev;
  return { ...prev, sortDir: prev.sortDir === 'asc' ? 'desc' : 'asc' };
}
