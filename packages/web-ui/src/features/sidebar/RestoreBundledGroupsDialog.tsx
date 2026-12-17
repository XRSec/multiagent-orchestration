/**
 * Purpose: Modal Dialog for inspecting bundled built-in group templates and restoring or resetting them.
 * Context: Opened from GroupChatsSection restore button or empty state; calls GET /api/groups/bundled and POST /api/groups/restore-bundled via daemonStore.
 * Exports/Usage: Export RestoreBundledGroupsDialog, RestoreBundledGroupsDialogProps, and re-exported pure selection helpers.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ../../store/daemonStore.ts, ./bundledGroupsModel.ts, ./sidebarGroupChats.css.
 */
import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react';
import { RotateCcw } from 'lucide-react';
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
  return (
    <label className="mbot-bundled-groups-row">
      <input
        type="checkbox"
        className="mbot-bundled-groups-row__checkbox"
        checked={checked}
        disabled={disabled}
        aria-label={`选择内置群聊 ${item.title}`}
        onChange={(e) => onToggle(item.id, e.target.checked)}
      />
      <div className="mbot-bundled-groups-row__info">
        <div className="mbot-bundled-groups-row__title">
          <span>{item.title}</span>
          <Badge size="xs">{item.memberPartnerIds.length} 位成员</Badge>
          <Badge tone={item.installed ? 'neutral' : 'ok'} size="xs">
            {item.installed ? '已安装' : '已删除'}
          </Badge>
        </div>
        <div className="mbot-bundled-groups-row__desc">{item.description || '内置群聊模板'}</div>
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
  return (
    <div className="mbot-bundled-groups-options">
      <label className="mbot-bundled-groups-checkbox">
        <input
          type="checkbox"
          checked={overwriteExisting}
          disabled={submitting}
          onChange={(e) => onToggleOverwrite(e.target.checked)}
        />
        <span>覆盖并重置已存在的内置群聊为出厂配置</span>
      </label>
      <label className="mbot-bundled-groups-checkbox">
        <input
          type="checkbox"
          checked={restoreMissingPartners}
          disabled={submitting}
          onChange={(e) => onToggleRestorePartners(e.target.checked)}
        />
        <span>自动补齐缺失的内置群成员</span>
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
  const { items, loading, error, onReloadList, onSubmit } = props;
  return (
    <form id="mbot-restore-bundled-groups-form" className="mbot-bundled-groups-form" onSubmit={onSubmit}>
      {error ? (
        <div className="mbot-bundled-groups-error" role="alert">
          <span>{error}</span>
          {!loading && items.length === 0 ? (
            <Button type="button" variant="ghost" size="xs" onClick={onReloadList} style={{ marginLeft: 8 }}>
              重试
            </Button>
          ) : null}
        </div>
      ) : null}
      {loading ? (
        <div className="mbot-bundled-groups-hint">正在读取内置群聊模板状态…</div>
      ) : items.length === 0 ? (
        <div className="mbot-bundled-groups-hint">暂无可恢复的内置群聊模板。</div>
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
      ? `同时补齐 ${restoredPartners} 位内置伙伴（${formatPartnerNamesList(result.restoredPartnerIds, daemonStore.getState().partners)}）`
      : result.skippedIds.length > 0
        ? `已跳过 ${result.skippedIds.length} 个已安装群聊`
        : undefined;
    return { kind: 'success' as const, title: `已恢复 ${restoredGroups} 个内置群聊`, detail };
  }
  const detail = restoredPartners > 0
    ? `已补齐 ${restoredPartners} 位内置伙伴`
    : result.skippedIds.length > 0
      ? `已跳过 ${result.skippedIds.length} 个已安装群聊`
      : undefined;
  return { kind: 'info' as const, title: '未变更内置群聊', detail };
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
      setError(err instanceof Error ? err.message : '加载内置群聊列表失败。');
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
      setError(err instanceof Error ? err.message : '恢复内置群聊失败。');
    } finally {
      setSubmitting(false);
    }
  };
  return { items, loading, submitting, error, canSubmit, loadBundled, handleSubmit, ...sel };
}

export function RestoreBundledGroupsDialog({ open, onClose, onRestored }: RestoreBundledGroupsDialogProps) {
  const vm = useRestoreBundledGroupsDialogState(open, onClose, onRestored);
  const submitLabel = vm.eligibleIds.length > 0 ? `恢复所选 (${vm.eligibleIds.length})` : '恢复内置群聊';

  return (
    <Dialog
      open={open}
      onClose={() => !vm.submitting && onClose()}
      maxWidth="md"
      title="恢复内置群聊"
      description="一键恢复已删除的出厂内置群聊，或按需重置为默认配置；未勾选覆盖时不会改动您当前的自定义修改。"
      footer={
        <>
          <Button type="button" variant="secondary" size="sm" disabled={vm.submitting} onClick={onClose}>取消</Button>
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
