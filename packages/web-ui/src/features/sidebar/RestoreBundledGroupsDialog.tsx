/**
 * Purpose: Modal Dialog for inspecting bundled built-in group templates and restoring or resetting them.
 * Context: Opened from GroupChatsSection restore button or empty state; calls GET /api/groups/bundled and POST /api/groups/restore-bundled via daemonStore.
 * Exports/Usage: Export RestoreBundledGroupsDialog, RestoreBundledGroupsDialogProps, and re-exported pure selection helpers.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ../../store/daemonStore.ts, ./bundledGroupsModel.ts, ./sidebarGroupChats.css.
 */
import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { RotateCcw } from 'lucide-react';
import { i18n } from '../../i18n/index.ts';
import { Badge, Button, Dialog, showToast } from '../../components/ui/index.ts';
import { daemonStore } from '../../store/daemonStore.ts';
import { formatPartnerNamesList } from '../../utils/partnerDisplayName.ts';
import type { BundledGroupTemplateSummary, RestoreBundledGroupsResult } from '../../types/index.ts';
import {
  canSubmitBundledGroupRestore,
  getBundledGroupRestoreHint,
  getInitialSelectedBundledGroupIds,
  resolveBundledGroupSelectionOnOverwriteToggle,
  resolveEligibleRestoreGroupIds,
} from './bundledGroupsModel.ts';
import './sidebarGroupChats.css';

export {
  canSubmitBundledGroupRestore,
  getBundledGroupRestoreHint,
  getInitialSelectedBundledGroupIds,
  resolveBundledGroupSelectionOnOverwriteToggle,
  resolveEligibleRestoreGroupIds,
};

export interface RestoreBundledGroupsDialogProps {
  readonly open: boolean;
  readonly onClose: () => void;
  readonly onRestored?: (result: RestoreBundledGroupsResult) => void;
}

function BundledGroupRow({
  item,
  checked,
  disabled,
  onToggle,
}: {
  readonly item: BundledGroupTemplateSummary;
  readonly checked: boolean;
  readonly disabled: boolean;
  readonly onToggle: (id: string, next: boolean) => void;
}) {
  const { t } = useTranslation('sidebar');
  return (
    <label className="mbot-bundled-groups-row">
      <input
        type="checkbox"
        className="mbot-bundled-groups-row__checkbox"
        checked={checked}
        disabled={disabled}
        aria-label={t('restoreGroups.selectGroupAria', { title: item.title })}
        onChange={(e) => onToggle(item.id, e.target.checked)}
      />
      <div className="mbot-bundled-groups-row__info">
        <div className="mbot-bundled-groups-row__title">
          <span>{item.title}</span>
          <Badge size="xs">{t('restoreGroups.memberCount', { count: item.memberPartnerIds.length })}</Badge>
          <Badge tone={item.installed ? 'neutral' : 'ok'} size="xs">
            {t(item.installed ? 'restoreGroups.installed' : 'restoreGroups.deleted')}
          </Badge>
        </div>
        <div className="mbot-bundled-groups-row__desc">{item.description || t('restoreGroups.defaultDesc')}</div>
      </div>
    </label>
  );
}

interface RestoreBundledGroupsFormProps {
  readonly items: readonly BundledGroupTemplateSummary[];
  readonly selectedIds: readonly string[];
  readonly overwriteExisting: boolean;
  readonly restoreMissingPartners: boolean;
  readonly loading: boolean;
  readonly submitting: boolean;
  readonly error: string | null;
  readonly hint: string | null;
  readonly onReloadList: () => void;
  readonly onToggleItem: (id: string, next: boolean) => void;
  readonly onToggleOverwrite: (next: boolean) => void;
  readonly onToggleRestorePartners: (next: boolean) => void;
  readonly onSubmit: (e: FormEvent) => void;
}

function RestoreBundledGroupsOptions({
  overwriteExisting,
  restoreMissingPartners,
  submitting,
  onToggleOverwrite,
  onToggleRestorePartners,
}: {
  readonly overwriteExisting: boolean;
  readonly restoreMissingPartners: boolean;
  readonly submitting: boolean;
  readonly onToggleOverwrite: (next: boolean) => void;
  readonly onToggleRestorePartners: (next: boolean) => void;
}) {
  const { t } = useTranslation('sidebar');
  return (
    <div className="mbot-bundled-groups-options">
      <label className="mbot-bundled-groups-checkbox">
        <input
          type="checkbox"
          checked={overwriteExisting}
          disabled={submitting}
          onChange={(e) => onToggleOverwrite(e.target.checked)}
        />
        <span>{t('restoreGroups.overwriteLabel')}</span>
      </label>
      <label className="mbot-bundled-groups-checkbox">
        <input
          type="checkbox"
          checked={restoreMissingPartners}
          disabled={submitting}
          onChange={(e) => onToggleRestorePartners(e.target.checked)}
        />
        <span>{t('restoreGroups.restorePartnersLabel')}</span>
      </label>
    </div>
  );
}

function RestoreBundledGroupsListBody(props: Pick<
  RestoreBundledGroupsFormProps,
  | 'items' | 'selectedIds' | 'overwriteExisting' | 'restoreMissingPartners'
  | 'submitting' | 'hint' | 'onToggleItem' | 'onToggleOverwrite' | 'onToggleRestorePartners'
>) {
  const selectedSet = new Set(props.selectedIds);
  return (
    <>
      <div className="mbot-bundled-groups-list" role="list">
        {props.items.map((item) => (
          <BundledGroupRow
            key={item.id}
            item={item}
            checked={selectedSet.has(item.id)}
            disabled={props.submitting}
            onToggle={props.onToggleItem}
          />
        ))}
      </div>
      <RestoreBundledGroupsOptions
        overwriteExisting={props.overwriteExisting}
        restoreMissingPartners={props.restoreMissingPartners}
        submitting={props.submitting}
        onToggleOverwrite={props.onToggleOverwrite}
        onToggleRestorePartners={props.onToggleRestorePartners}
      />
      {props.hint ? <div className="mbot-bundled-groups-hint" data-testid="restore-bundled-groups-hint">{props.hint}</div> : null}
    </>
  );
}

function RestoreBundledGroupsFormBody(props: RestoreBundledGroupsFormProps) {
  const { t } = useTranslation(['sidebar', 'common']);
  const { items, loading, error, onReloadList, onSubmit } = props;
  return (
    <form id="mbot-restore-bundled-groups-form" className="mbot-bundled-groups-form" onSubmit={onSubmit}>
      {error ? (
        <div className="mbot-bundled-groups-error" role="alert">
          <span>{error}</span>
          {!loading && items.length === 0 ? (
            <Button type="button" variant="ghost" size="xs" onClick={onReloadList} style={{ marginLeft: 8 }}>
              {t('common:retry')}
            </Button>
          ) : null}
        </div>
      ) : null}
      {loading ? (
        <div className="mbot-bundled-groups-hint">{t('sidebar:restoreGroups.loadingTemplates')}</div>
      ) : items.length === 0 ? (
        <div className="mbot-bundled-groups-hint">{t('sidebar:restoreGroups.noTemplates')}</div>
      ) : (
        <RestoreBundledGroupsListBody
          items={props.items}
          selectedIds={props.selectedIds}
          overwriteExisting={props.overwriteExisting}
          restoreMissingPartners={props.restoreMissingPartners}
          submitting={props.submitting}
          hint={props.hint}
          onToggleItem={props.onToggleItem}
          onToggleOverwrite={props.onToggleOverwrite}
          onToggleRestorePartners={props.onToggleRestorePartners}
        />
      )}
    </form>
  );
}

function buildRestoreGroupsToast(result: RestoreBundledGroupsResult) {
  const restoredGroups = result.restoredIds.length;
  const restoredPartners = result.restoredPartnerIds.length;
  if (restoredGroups > 0) {
    const detail = restoredPartners > 0
      ? i18n.t('sidebar:restoreGroups.toastDetailPartners', {
          count: restoredPartners,
          names: formatPartnerNamesList(result.restoredPartnerIds, daemonStore.getState().partners),
        })
      : result.skippedIds.length > 0
        ? i18n.t('sidebar:restoreGroups.toastDetailSkipped', { count: result.skippedIds.length })
        : undefined;
    return { kind: 'success' as const, title: i18n.t('sidebar:restoreGroups.toastRestoredTitle', { count: restoredGroups }), detail };
  }
  const detail = restoredPartners > 0
    ? i18n.t('sidebar:restoreGroups.toastDetailPartnersOnly', { count: restoredPartners })
    : result.skippedIds.length > 0
      ? i18n.t('sidebar:restoreGroups.toastDetailSkipped', { count: result.skippedIds.length })
      : undefined;
  return { kind: 'info' as const, title: i18n.t('sidebar:restoreGroups.toastNoChangesTitle'), detail };
}

async function executeBundledGroupsRestoreSubmit(
  selectedIds: readonly string[],
  overwriteExisting: boolean,
  restoreMissingPartners: boolean,
  onRestored: ((result: RestoreBundledGroupsResult) => void) | undefined,
  onClose: () => void,
): Promise<void> {
  const result = await daemonStore.restoreBundledGroups({
    groupIds: selectedIds,
    overwriteExisting,
    restoreMissingPartners,
  });
  showToast(buildRestoreGroupsToast(result));
  onRestored?.(result);
  onClose();
}

function useBundledGroupsSelectionState(items: readonly BundledGroupTemplateSummary[], setError: (err: string | null) => void) {
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [overwriteExisting, setOverwriteExisting] = useState(false);
  const [restoreMissingPartners, setRestoreMissingPartners] = useState(true);

  const resetForItems = useCallback((list: readonly BundledGroupTemplateSummary[]): void => {
    setSelectedIds(getInitialSelectedBundledGroupIds(list));
    setOverwriteExisting(false);
    setRestoreMissingPartners(true);
  }, []);
  const toggleItem = (id: string, next: boolean): void => {
    setError(null);
    setSelectedIds((prev) => (next ? Array.from(new Set([...prev, id])) : prev.filter((x) => x !== id)));
  };
  const toggleOverwrite = (next: boolean): void => {
    setError(null);
    setOverwriteExisting(next);
    setSelectedIds((prev) => resolveBundledGroupSelectionOnOverwriteToggle(items, prev, next));
  };
  const toggleRestorePartners = (next: boolean): void => {
    setError(null);
    setRestoreMissingPartners(next);
  };
  const eligibleIds = useMemo(() => resolveEligibleRestoreGroupIds(items, selectedIds, overwriteExisting), [items, selectedIds, overwriteExisting]);
  const hint = useMemo(() => getBundledGroupRestoreHint(items, selectedIds, overwriteExisting), [items, selectedIds, overwriteExisting]);
  return { selectedIds, overwriteExisting, restoreMissingPartners, eligibleIds, hint, resetForItems, toggleItem, toggleOverwrite, toggleRestorePartners };
}

function useRestoreBundledGroupsDialogState(
  open: boolean,
  onClose: () => void,
  onRestored?: (result: RestoreBundledGroupsResult) => void,
) {
  const [items, setItems] = useState<BundledGroupTemplateSummary[]>([]);
  const [loading, setLoading] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const sel = useBundledGroupsSelectionState(items, setError);

  const loadBundled = useCallback(async (): Promise<void> => {
    setLoading(true);
    setError(null);
    try {
      const list = await daemonStore.listBundledGroups();
      setItems(list);
      sel.resetForItems(list);
    } catch (err) {
      setError(err instanceof Error ? err.message : i18n.t('sidebar:restoreGroups.loadFailed'));
    } finally {
      setLoading(false);
    }
  }, [sel.resetForItems]);

  useEffect(() => { if (open) void loadBundled(); }, [open, loadBundled]);

  const canSubmit = canSubmitBundledGroupRestore(items, sel.selectedIds, sel.overwriteExisting) && !loading && !submitting;
  const handleSubmit = async (e: FormEvent): Promise<void> => {
    e.preventDefault();
    if (!canSubmit) return;
    setSubmitting(true);
    setError(null);
    try {
      await executeBundledGroupsRestoreSubmit(sel.selectedIds, sel.overwriteExisting, sel.restoreMissingPartners, onRestored, onClose);
    } catch (err) {
      setError(err instanceof Error ? err.message : i18n.t('sidebar:restoreGroups.restoreFailed'));
    } finally {
      setSubmitting(false);
    }
  };
  return { items, loading, submitting, error, canSubmit, loadBundled, handleSubmit, ...sel };
}

export function RestoreBundledGroupsDialog({ open, onClose, onRestored }: RestoreBundledGroupsDialogProps) {
  const { t } = useTranslation(['sidebar', 'common']);
  const vm = useRestoreBundledGroupsDialogState(open, onClose, onRestored);
  const submitLabel = vm.eligibleIds.length > 0 ? t('sidebar:restoreGroups.submitCount', { count: vm.eligibleIds.length }) : t('sidebar:restoreGroups.title');

  return (
    <Dialog
      open={open}
      onClose={() => !vm.submitting && onClose()}
      maxWidth="md"
      title={t('sidebar:restoreGroups.title')}
      description={t('sidebar:restoreGroups.description')}
      footer={
        <>
          <Button type="button" variant="secondary" size="sm" disabled={vm.submitting} onClick={onClose}>{t('common:cancel')}</Button>
          <Button
            type="submit"
            form="mbot-restore-bundled-groups-form"
            variant="primary"
            size="sm"
            loading={vm.submitting}
            disabled={!vm.canSubmit}
          >
            <RotateCcw size={13} aria-hidden="true" />
            <span>{submitLabel}</span>
          </Button>
        </>
      }
    >
      <RestoreBundledGroupsFormBody
        items={vm.items}
        selectedIds={vm.selectedIds}
        overwriteExisting={vm.overwriteExisting}
        restoreMissingPartners={vm.restoreMissingPartners}
        loading={vm.loading}
        submitting={vm.submitting}
        error={vm.error}
        hint={vm.hint}
        onReloadList={() => void vm.loadBundled()}
        onToggleItem={vm.toggleItem}
        onToggleOverwrite={vm.toggleOverwrite}
        onToggleRestorePartners={vm.toggleRestorePartners}
        onSubmit={(e) => void vm.handleSubmit(e)}
      />
    </Dialog>
  );
}
