/**
 * Purpose: Compact responsive filter, search, and multi-criteria sort toolbar for the Antigravity account pool list.
 * Context: Mounted inside AgyAccountsSection.tsx above AgyPoolAccountsBody; delegates pure logic to agyAccountListModel.ts.
 * Exports/Usage: Export AgyAccountListControls and AgyAccountFilteredEmpty from './AgyAccountListControls.tsx'.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ./agyAccountListModel.ts, ./agyAllocationModel.ts.
 */
import { useMemo, useState } from 'react';
import { ArrowDown, ArrowUp, RotateCcw, Search, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Badge, Button, Input } from '../../components/ui/index.ts';
import { AGY_ACCOUNT_PLANS, type AgyAccountStatus, type AntigravityAccountSummary } from '../../types/index.ts';
import { AGY_PLAN_META } from './agyAllocationModel.ts';
import {
  AGY_ACCOUNT_SORT_KEYS,
  AGY_ACCOUNT_STATUS_FILTERS,
  createDefaultAgyAccountListFilterState,
  filterAndSortAgyAccounts,
  isAccountListFilterOrSortActive,
  toggleAccountListSortDirection,
  updateAccountListSortBy,
  type AgyAccountListFilterState,
  type AgyAccountPlanFilter,
  type AgyAccountSortKey,
  type AgyAccountStatusFilter,
} from './agyAccountListModel.ts';

export function useAgyAccountListFilter(accounts: readonly AntigravityAccountSummary[]) {
  const [filterState, setFilterState] = useState<AgyAccountListFilterState>(createDefaultAgyAccountListFilterState);
  const visibleAccounts = useMemo(() => filterAndSortAgyAccounts(accounts, filterState), [accounts, filterState]);
  const reorderDisabled = isAccountListFilterOrSortActive(filterState);
  const resetFilters = () => setFilterState(createDefaultAgyAccountListFilterState());
  return { filterState, setFilterState, visibleAccounts, reorderDisabled, resetFilters };
}

export interface AgyAccountListControlsProps {
  readonly state: AgyAccountListFilterState;
  readonly totalCount: number;
  readonly visibleCount: number;
  readonly onChangeState: (next: AgyAccountListFilterState) => void;
  readonly onReset: () => void;
}

const STATUS_KEY_MAP = {
  ready: 'common.status.ready',
  paused: 'common.status.paused',
  cooldown: 'common.status.cooldown',
  'verification-required': 'common.status.verificationRequired',
  'logged-out': 'common.status.loggedOut',
} as const satisfies Readonly<Record<AgyAccountStatus, string>>;

const SORT_KEY_MAP = {
  manual: 'agy.pool.filters.sortOptions.manual',
  'gemini-quota': 'agy.pool.filters.sortOptions.geminiQuota',
  'third-party-quota': 'agy.pool.filters.sortOptions.thirdPartyQuota',
  'min-quota': 'agy.pool.filters.sortOptions.minQuota',
  plan: 'agy.pool.filters.sortOptions.plan',
  weight: 'agy.pool.filters.sortOptions.weight',
  name: 'agy.pool.filters.sortOptions.name',
  'active-leases': 'agy.pool.filters.sortOptions.activeLeases',
  updated: 'agy.pool.filters.sortOptions.updated',
} as const satisfies Readonly<Record<AgyAccountSortKey, string>>;

function AccountSearchBox({
  query,
  onChange,
}: {
  readonly query: string;
  readonly onChange: (next: string) => void;
}) {
  const { t } = useTranslation('providers');
  return (
    <div className="mbot-agy-controls__search">
      <Input
        size="sm"
        value={query}
        leading={<Search size={13} />}
        trailing={
          query !== '' ? (
            <button
              type="button"
              className="mbot-agy-controls__clear"
              aria-label={t('agy.pool.filters.clearSearchAria')}
              onClick={() => onChange('')}
            >
              <X size={12} />
            </button>
          ) : null
        }
        placeholder={t('agy.pool.filters.searchPlaceholder')}
        aria-label={t('agy.pool.filters.searchAria')}
        onChange={(e) => onChange(e.target.value)}
      />
    </div>
  );
}

function AccountSortDirectionButton({
  state,
  onToggle,
}: {
  readonly state: AgyAccountListFilterState;
  readonly onToggle: () => void;
}) {
  const { t } = useTranslation('providers');
  const isManual = state.sortBy === 'manual';
  const isAsc = state.sortDir === 'asc';
  const ariaLabel = isAsc ? t('agy.pool.filters.sortDirAscAria') : t('agy.pool.filters.sortDirDescAria');
  const label = isAsc ? t('agy.pool.filters.sortDirAscLabel') : t('agy.pool.filters.sortDirDescLabel');
  return (
    <Button
      type="button"
      variant="secondary"
      size="xs"
      disabled={isManual}
      title={ariaLabel}
      aria-label={ariaLabel}
      data-testid="agy-sort-dir-toggle"
      onClick={onToggle}
    >
      {isAsc ? <ArrowUp size={12} /> : <ArrowDown size={12} />}
      <span>{label}</span>
    </Button>
  );
}

export function AgyAccountListControls({
  state,
  totalCount,
  visibleCount,
  onChangeState,
  onReset,
}: AgyAccountListControlsProps) {
  const { t } = useTranslation('providers');
  const isActive = isAccountListFilterOrSortActive(state);
  const isFiltered = state.query.trim() !== '' || state.status !== 'all' || state.plan !== 'all';

  return (
    <div
      className="mbot-agy-controls"
      role="region"
      aria-label={t('agy.pool.filters.toolbarAria')}
      data-testid="agy-account-controls"
    >
      <div className="mbot-agy-controls__row">
        <AccountSearchBox query={state.query} onChange={(query) => onChangeState({ ...state, query })} />
        <div className="mbot-agy-controls__selects">
          <select
            className="mbot-agy-controls__select"
            value={state.status}
            aria-label={t('agy.pool.filters.statusAria')}
            onChange={(e) => onChangeState({ ...state, status: e.target.value as AgyAccountStatusFilter })}
          >
            {AGY_ACCOUNT_STATUS_FILTERS.map((statusId) => (
              <option key={statusId} value={statusId}>
                {statusId === 'all' ? t('agy.pool.filters.allStatuses') : t(STATUS_KEY_MAP[statusId])}
              </option>
            ))}
          </select>
          <select
            className="mbot-agy-controls__select"
            value={state.plan}
            aria-label={t('agy.pool.filters.planAria')}
            onChange={(e) => onChangeState({ ...state, plan: e.target.value as AgyAccountPlanFilter })}
          >
            <option value="all">{t('agy.pool.filters.allPlans')}</option>
            {AGY_ACCOUNT_PLANS.map((planId) => (
              <option key={planId} value={planId}>{AGY_PLAN_META[planId].label}</option>
            ))}
          </select>
          <select
            className="mbot-agy-controls__select"
            value={state.sortBy}
            aria-label={t('agy.pool.filters.sortByAria')}
            onChange={(e) => onChangeState(updateAccountListSortBy(state, e.target.value as AgyAccountSortKey))}
          >
            {AGY_ACCOUNT_SORT_KEYS.map((key) => (
              <option key={key} value={key}>{t(SORT_KEY_MAP[key])}</option>
            ))}
          </select>
          <AccountSortDirectionButton
            state={state}
            onToggle={() => onChangeState(toggleAccountListSortDirection(state))}
          />
          {isFiltered ? (
            <Badge tone="neutral" size="xs" data-testid="agy-filter-match-count">
              {t('agy.pool.filters.matchCount', { visible: visibleCount, total: totalCount })}
            </Badge>
          ) : null}
          {isActive ? (
            <Button
              type="button"
              variant="ghost"
              size="xs"
              title={t('agy.pool.filters.resetTitle')}
              data-testid="agy-filter-reset"
              onClick={onReset}
            >
              <RotateCcw size={12} />
              <span>{t('agy.pool.filters.reset')}</span>
            </Button>
          ) : null}
        </div>
      </div>
    </div>
  );
}

export function AgyAccountFilteredEmpty({ onReset }: { readonly onReset: () => void }) {
  const { t } = useTranslation('providers');
  return (
    <div className="mbot-agy-pool__empty mbot-agy-pool__filtered-empty" data-testid="agy-filtered-empty">
      <span>{t('agy.pool.filters.filteredEmpty')}</span>
      <Button type="button" variant="secondary" size="xs" onClick={onReset}>
        <RotateCcw size={12} />
        <span>{t('agy.pool.filters.reset')}</span>
      </Button>
    </div>
  );
}
