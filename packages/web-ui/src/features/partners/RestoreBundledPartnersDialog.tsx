/**
 * Purpose: Modal Dialog for inspecting bundled built-in partner templates and restoring or resetting them.
 * Context: Opened from PartnerRosterRail '恢复内置' button; calls GET /api/partners/bundled and POST /api/partners/restore-bundled via daemonStore.
import { formatPartnerNamesList } from '../../utils/partnerDisplayName.ts';
 * Exports/Usage: Export RestoreBundledPartnersDialog, RestoreBundledPartnersDialogProps, and re-exported pure selection helpers.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ../../store/daemonStore.ts, ./partnerEditorModel.ts.
 */
import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react';
import { RotateCcw } from 'lucide-react';
import { Badge, Button, Dialog, showToast } from '../../components/ui/index.ts';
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
  return (
    <label className="mbot-bundled-row">
      <input
        type="checkbox"
        className="mbot-bundled-row__checkbox"
        checked={checked}
        disabled={disabled}
        aria-label={`选择内置伙伴 ${item.name}`}
        onChange={(e) => onToggle(item.id, e.target.checked)}
      />
      <div className="mbot-bundled-row__info">
        <div className="mbot-bundled-row__title">
          <span title={item.id}>{item.name.trim() || item.id}</span>
          {!deletedMode ? (
            <Badge tone={item.installed ? 'neutral' : 'ok'} size="xs">
              {item.installed ? '已安装' : '未安装（可恢复）'}
            </Badge>
          ) : null}
          {item.protected ? <Badge tone="accent" size="xs">默认不可删</Badge> : null}
        </div>
        <div className="mbot-bundled-row__desc">{item.description || '内置伙伴模板'}</div>
      </div>
      {deletedMode && onQuickRestore ? (
        <Button type="button" variant="secondary" size="xs" disabled={disabled} onClick={(e) => { e.preventDefault(); onQuickRestore(item.id); }}>
          <RotateCcw size={12} aria-hidden="true" />
          <span>恢复</span>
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
  const selectedSet = new Set(selectedIds);
  const emptyText = deletedMode ? '暂无已删除的内置伙伴。' : '暂无可恢复的内置伙伴模板。';
  return (
    <form id="mbot-restore-bundled-form" className="mbot-bundled-form" onSubmit={onSubmit}>
      {error ? (
        <div className="mbot-pedit-error" role="alert">
          <span>{error}</span>
          {!loading && items.length === 0 ? <Button type="button" variant="ghost" size="xs" onClick={onReloadList} style={{ marginLeft: 8 }}>重试</Button> : null}
        </div>
      ) : null}
      {loading ? <div className="mbot-pedit-hint">正在读取内置伙伴模板状态…</div> : items.length === 0 ? <div className="mbot-pedit-hint">{emptyText}</div> : (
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
              <span>覆盖并重置已存在的内置伙伴为出厂配置</span>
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
      ? { kind: 'success', title: `已恢复 ${result.restoredIds.length} 位内置伙伴`, detail: formatPartnerNamesList(result.restoredIds, daemonStore.getState().partners) }
      : { kind: 'info', title: '未变更内置伙伴', detail: result.skippedIds.length > 0 ? `已跳过 ${result.skippedIds.length} 位已安装伙伴` : undefined },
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
    } catch (err) { setError(err instanceof Error ? err.message : '加载内置伙伴列表失败。'); }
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
    catch (err) { setError(err instanceof Error ? err.message : '恢复内置伙伴失败。'); }
    finally { setSubmitting(false); }
  };
  return { items, selectedIds, overwriteExisting, loading, submitting, error, eligibleIds, canSubmit, hint, loadBundled, toggleItem, toggleOverwrite, handleSubmit };
}

export function RestoreBundledPartnersDialog({ open, mode = 'all', onClose, onRestored }: RestoreBundledPartnersDialogProps) {
  const vm = useRestoreBundledDialogState(open, onClose, onRestored);
  const deletedMode = mode === 'deleted';
  const visibleItems = useMemo(() => (deletedMode ? vm.items.filter((i) => !i.installed) : vm.items), [deletedMode, vm.items]);
  const handleQuickRestore = async (id: string): Promise<void> => {
    try { await executeBundledRestoreSubmit([id], false, onRestored, onClose); }
    catch { /* handled in submit banner if needed */ }
  };
  const submitLabel = vm.eligibleIds.length > 0 ? `恢复所选 (${vm.eligibleIds.length})` : deletedMode ? '全部恢复' : '恢复内置伙伴';

  return (
    <Dialog
      open={open}
      onClose={() => !vm.submitting && onClose()}
      maxWidth="md"
      title={deletedMode ? '删除的内置伙伴' : '恢复内置伙伴'}
      description={deletedMode ? '以下内置伙伴已被删除，点击右侧“恢复”即可直接恢复到伙伴列表。' : '一键恢复已删除的出厂内置伙伴，或按需重置为默认配置；未勾选覆盖时不会改动您当前的自定义修改。'}
      footer={
        <>
          <Button type="button" variant="secondary" size="sm" disabled={vm.submitting} onClick={onClose}>取消</Button>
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
