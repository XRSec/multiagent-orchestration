/**
 * Purpose: Modal Dialog for inspecting bundled built-in partner templates and restoring or resetting them.
 * Context: Opened from PartnerRosterRail '恢复内置' button; calls GET /api/partners/bundled and POST /api/partners/restore-bundled via daemonStore.
import { formatPartnerNamesList } from '../../utils/partnerDisplayName.ts';
 * Exports/Usage: Export RestoreBundledPartnersDialog, RestoreBundledPartnersDialogProps, and re-exported pure selection helpers.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ../../store/daemonStore.ts, ./partnerEditorModel.ts.
 */
import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { RotateCcw } from 'lucide-react';
import { Badge, Button, Dialog, showToast } from '../../components/ui/index.ts';
import { i18n } from '../../i18n/index.ts';
import { daemonStore } from '../../store/daemonStore.ts';
import { formatPartnerNamesList } from '../../utils/partnerDisplayName.ts';
import type { BundledPartnerTemplateSummary, RestoreBundledPartnersResult } from '../../types/index.ts';
import {
  canSubmitBundledRestore,
  getBundledRestoreHint,
  getInitialSelectedBundledIds,
  resolveBundledSelectionOnOverwriteToggle,
  resolveEligibleRestorePartnerIds,
} from './partnerEditorModel.ts';

export {
  canSubmitBundledRestore,
  getBundledRestoreHint,
  getInitialSelectedBundledIds,
  resolveBundledSelectionOnOverwriteToggle,
  resolveEligibleRestorePartnerIds,
};

export interface RestoreBundledPartnersDialogProps {
  readonly open: boolean;
  readonly mode?: 'all' | 'deleted';
  readonly onClose: () => void;
  readonly onRestored: (result: RestoreBundledPartnersResult) => void;
}

function BundledPartnerRow({
  item,
  checked,
  disabled,
  deletedMode,
  onToggle,
  onQuickRestore,
}: {
  readonly item: BundledPartnerTemplateSummary;
  readonly checked: boolean;
  readonly disabled: boolean;
  readonly deletedMode: boolean;
  readonly onToggle: (id: string, next: boolean) => void;
  readonly onQuickRestore?: (id: string) => void;
}) {
  const { t } = useTranslation('partners');
  return (
    <label className="mbot-bundled-row">
      <input
        type="checkbox"
        className="mbot-bundled-row__checkbox"
        checked={checked}
        disabled={disabled}
        aria-label={t('bundled.selectPartnerAria', { name: item.name })}
        onChange={(e) => onToggle(item.id, e.target.checked)}
      />
      <div className="mbot-bundled-row__info">
        <div className="mbot-bundled-row__title">
          <span title={item.id}>{item.name.trim() || item.id}</span>
          {!deletedMode ? (
            <Badge tone={item.installed ? 'neutral' : 'ok'} size="xs">
              {item.installed ? t('bundled.installedBadge') : t('bundled.notInstalledBadge')}
            </Badge>
          ) : null}
          {item.protected ? <Badge tone="accent" size="xs">{t('bundled.protectedBadge')}</Badge> : null}
        </div>
        <div className="mbot-bundled-row__desc">{item.description || t('bundled.defaultDescription')}</div>
      </div>
      {deletedMode && onQuickRestore ? (
        <Button type="button" variant="secondary" size="xs" disabled={disabled} onClick={(e) => { e.preventDefault(); onQuickRestore(item.id); }}>
          <RotateCcw size={12} aria-hidden="true" />
          <span>{t('bundled.restoreAction')}</span>
        </Button>
      ) : null}
    </label>
  );
}

interface RestoreBundledFormProps {
  readonly items: readonly BundledPartnerTemplateSummary[];
  readonly selectedIds: readonly string[];
  readonly overwriteExisting: boolean;
  readonly deletedMode: boolean;
  readonly loading: boolean;
  readonly submitting: boolean;
  readonly error: string | null;
  readonly hint: string | null;
  readonly onReloadList: () => void;
  readonly onToggleItem: (id: string, next: boolean) => void;
  readonly onToggleOverwrite: (next: boolean) => void;
  readonly onQuickRestore: (id: string) => void;
  readonly onSubmit: (e: FormEvent) => void;
}

function RestoreBundledFormBody({
  items, selectedIds, overwriteExisting, deletedMode, loading, submitting, error, hint,
  onReloadList, onToggleItem, onToggleOverwrite, onQuickRestore, onSubmit,
}: RestoreBundledFormProps) {
  const { t } = useTranslation(['partners', 'common']);
  const selectedSet = new Set(selectedIds);
  const emptyText = deletedMode ? t('bundled.emptyDeleted') : t('bundled.emptyTemplates');
  return (
    <form id="mbot-restore-bundled-form" className="mbot-bundled-form" onSubmit={onSubmit}>
      {error ? (
        <div className="mbot-pedit-error" role="alert">
          <span>{error}</span>
          {!loading && items.length === 0 ? <Button type="button" variant="ghost" size="xs" onClick={onReloadList} style={{ marginLeft: 8 }}>{t('common:retry')}</Button> : null}
        </div>
      ) : null}
      {loading ? <div className="mbot-pedit-hint">{t('bundled.loadingStatus')}</div> : items.length === 0 ? <div className="mbot-pedit-hint">{emptyText}</div> : (
        <>
          <div className="mbot-bundled-list" role="list">
            {items.map((item) => (
              <BundledPartnerRow
                key={item.id}
                item={item}
                checked={selectedSet.has(item.id)}
                disabled={submitting}
                deletedMode={deletedMode}
                onToggle={onToggleItem}
                onQuickRestore={onQuickRestore}
              />
            ))}
          </div>
          {!deletedMode ? (
            <label className="mbot-bundled-overwrite">
              <input type="checkbox" checked={overwriteExisting} disabled={submitting} onChange={(e) => onToggleOverwrite(e.target.checked)} />
              <span>{t('bundled.overwriteCheckboxLabel')}</span>
            </label>
          ) : null}
          {!deletedMode && hint ? <div className="mbot-pedit-hint" data-testid="restore-bundled-hint">{hint}</div> : null}
        </>
      )}
    </form>
  );
}

async function executeBundledRestoreSubmit(
  selectedIds: readonly string[],
  overwriteExisting: boolean,
  onRestored: (result: RestoreBundledPartnersResult) => void,
  onClose: () => void,
): Promise<void> {
  const result = await daemonStore.restoreBundledPartners({ partnerIds: selectedIds, overwriteExisting });
  showToast(
    result.restoredIds.length > 0
      ? { kind: 'success', title: i18n.t('partners:bundled.toastRestoredTitle', { count: result.restoredIds.length }), detail: formatPartnerNamesList(result.restoredIds, daemonStore.getState().partners) }
      : { kind: 'info', title: i18n.t('partners:bundled.toastUnchangedTitle'), detail: result.skippedIds.length > 0 ? i18n.t('partners:bundled.toastSkippedDetail', { count: result.skippedIds.length }) : undefined },
  );
  onRestored(result);
  onClose();
}

function useRestoreBundledDialogState(
  open: boolean,
  onClose: () => void,
  onRestored: (result: RestoreBundledPartnersResult) => void,
) {
  const [items, setItems] = useState<BundledPartnerTemplateSummary[]>([]);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [overwriteExisting, setOverwriteExisting] = useState(false);
  const [loading, setLoading] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const loadBundled = useCallback(async (): Promise<void> => {
    setLoading(true);
    setError(null);
    try {
      const list = await daemonStore.listBundledPartners();
      setItems(list);
      setSelectedIds(getInitialSelectedBundledIds(list));
      setOverwriteExisting(false);
    } catch (err) { setError(err instanceof Error ? err.message : i18n.t('partners:bundled.loadFailed')); }
    finally { setLoading(false); }
  }, []);

  useEffect(() => { if (open) void loadBundled(); }, [open, loadBundled]);

  const toggleItem = (id: string, next: boolean): void => {
    setError(null);
    setSelectedIds((prev) => (next ? Array.from(new Set([...prev, id])) : prev.filter((x) => x !== id)));
  };
  const toggleOverwrite = (next: boolean): void => {
    setError(null);
    setOverwriteExisting(next);
    setSelectedIds((prev) => resolveBundledSelectionOnOverwriteToggle(items, prev, next));
  };
  const eligibleIds = useMemo(() => resolveEligibleRestorePartnerIds(items, selectedIds, overwriteExisting), [items, selectedIds, overwriteExisting]);
  const canSubmit = canSubmitBundledRestore(items, selectedIds, overwriteExisting) && !loading && !submitting;
  const hint = useMemo(() => getBundledRestoreHint(items, selectedIds, overwriteExisting), [items, selectedIds, overwriteExisting]);
  const handleSubmit = async (e: FormEvent): Promise<void> => {
    e.preventDefault();
    if (!canSubmit) return;
    setSubmitting(true);
    setError(null);
    try { await executeBundledRestoreSubmit(selectedIds, overwriteExisting, onRestored, onClose); }
    catch (err) { setError(err instanceof Error ? err.message : i18n.t('partners:bundled.restoreFailed')); }
    finally { setSubmitting(false); }
  };
  return { items, selectedIds, overwriteExisting, loading, submitting, error, eligibleIds, canSubmit, hint, loadBundled, toggleItem, toggleOverwrite, handleSubmit };
}

export function RestoreBundledPartnersDialog({ open, mode = 'all', onClose, onRestored }: RestoreBundledPartnersDialogProps) {
  const { t } = useTranslation(['partners', 'common']);
  const vm = useRestoreBundledDialogState(open, onClose, onRestored);
  const deletedMode = mode === 'deleted';
  const visibleItems = useMemo(() => (deletedMode ? vm.items.filter((i) => !i.installed) : vm.items), [deletedMode, vm.items]);
  const handleQuickRestore = async (id: string): Promise<void> => {
    try { await executeBundledRestoreSubmit([id], false, onRestored, onClose); }
    catch { /* handled in submit banner if needed */ }
  };
  const submitLabel = vm.eligibleIds.length > 0
    ? t('bundled.restoreSelected', { count: vm.eligibleIds.length })
    : deletedMode
      ? t('bundled.restoreAll')
      : t('bundled.restoreTitle');

  return (
    <Dialog
      open={open}
      onClose={() => !vm.submitting && onClose()}
      maxWidth="md"
      title={deletedMode ? t('roster.deletedBundled') : t('bundled.restoreTitle')}
      description={deletedMode ? t('bundled.deletedDescription') : t('bundled.restoreDescription')}
      footer={
        <>
          <Button type="button" variant="secondary" size="sm" disabled={vm.submitting} onClick={onClose}>{t('common:cancel')}</Button>
          <Button type="submit" form="mbot-restore-bundled-form" variant="primary" size="sm" loading={vm.submitting} disabled={!vm.canSubmit}>
            <RotateCcw size={13} aria-hidden="true" />
            <span>{submitLabel}</span>
          </Button>
        </>
      }
    >
      <RestoreBundledFormBody
        items={visibleItems}
        selectedIds={vm.selectedIds}
        overwriteExisting={vm.overwriteExisting}
        deletedMode={deletedMode}
        loading={vm.loading}
        submitting={vm.submitting}
        error={vm.error}
        hint={vm.hint}
        onReloadList={() => void vm.loadBundled()}
        onToggleItem={vm.toggleItem}
        onToggleOverwrite={vm.toggleOverwrite}
        onQuickRestore={(id) => void handleQuickRestore(id)}
        onSubmit={(e) => void vm.handleSubmit(e)}
      />
    </Dialog>
  );
}
