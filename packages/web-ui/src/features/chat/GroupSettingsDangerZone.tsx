/**
 * Purpose: Paseo-style Danger Zone section for GroupSettingsDrawer (trash/restore group and permanent group deletion with confirmation dialog).
 * Context: Mounted at the bottom of GroupSettingsDrawer right below the Guest Invite future shell; keeps GroupSettingsDrawer <= 500L.
 * Exports/Usage: Export GroupSettingsDangerZone and GroupSettingsDangerZoneProps from './GroupSettingsDangerZone.tsx'.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ../../store/daemonStore.ts, ../../types/index.ts.
 */
import { useState } from 'react';
import { AlertTriangle, RotateCcw, Trash2 } from 'lucide-react';
import { Button, Dialog, showToast } from '../../components/ui/index.ts';
import { daemonStore } from '../../store/daemonStore.ts';
import type { ConversationRecord } from '../../types/index.ts';
import { ConfirmTrashRunningDialog, useGuardedTrashConversation } from './ConfirmTrashRunningDialog.tsx';

export interface GroupSettingsDangerZoneProps {
  readonly conversation: ConversationRecord;
  readonly busy: boolean;
  readonly onClose: () => void;
}

type DangerActionKind = 'trash' | 'restore' | 'delete' | null;

function ConfirmPermanentDeleteGroupDialog(props: {
  readonly open: boolean;
  readonly title: string;
  readonly deleting: boolean;
  readonly error: string | null;
  readonly onClose: () => void;
  readonly onConfirm: () => void;
}) {
  return (
    <Dialog
      open={props.open}
      onClose={() => { if (!props.deleting) props.onClose(); }}
      maxWidth="sm"
      title="确认彻底删除群聊"
      description={`确定要彻底删除群聊「${props.title}」吗？`}
      footer={
        <>
          <Button variant="secondary" size="sm" disabled={props.deleting} onClick={props.onClose}>取消</Button>
          <Button
            variant="danger"
            size="sm"
            loading={props.deleting}
            data-testid="group-settings-confirm-delete-btn"
            onClick={props.onConfirm}
          >
            <Trash2 size={13} aria-hidden="true" /><span>彻底删除群聊</span>
          </Button>
        </>
      }
    >
      <div className="mbot-gs-danger-dialog-body">
        <span>此操作将永久删除该群聊的全部消息记录、成员配置与群内黑板数据，无法恢复。</span>
        {props.error ? <span className="mbot-gs-danger-dialog-error" role="alert">{props.error}</span> : null}
      </div>
    </Dialog>
  );
}

async function restoreGroupAction(
  conversation: ConversationRecord,
  setActionBusy: (k: DangerActionKind) => void,
): Promise<void> {
  setActionBusy('restore');
  try {
    await daemonStore.restoreConversation(conversation.id);
    showToast({ kind: 'success', title: '群聊已从垃圾篓还原' });
  } catch (err) {
    showToast({ kind: 'error', title: '还原群聊失败', detail: err instanceof Error ? err.message : String(err) });
  } finally {
    setActionBusy(null);
  }
}

function useGroupDangerZoneActions(conversation: ConversationRecord, onClose: () => void) {
  const [actionBusy, setActionBusy] = useState<DangerActionKind>(null);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const trashed = Boolean(conversation.trashedAt);
  const trashGuard = useGuardedTrashConversation({
    trashFn: () => daemonStore.trashConversation(conversation.id),
    onTrashed: () => { showToast({ kind: 'success', title: '群聊已移入垃圾篓' }); onClose(); },
    onError: (err) => { showToast({ kind: 'error', title: '移入垃圾篓失败', detail: err instanceof Error ? err.message : String(err) }); },
  });

  const handleTrashOrRestore = async (): Promise<void> => {
    if (!trashed) { trashGuard.requestTrash(conversation); return; }
    await restoreGroupAction(conversation, setActionBusy);
  };

  const handleConfirmPermanentDelete = async (): Promise<void> => {
    setActionBusy('delete');
    setDeleteError(null);
    try {
      await daemonStore.deleteConversation(conversation.id, { permanent: true });
      setConfirmOpen(false);
      showToast({ kind: 'success', title: '群聊已彻底删除' });
      onClose();
    } catch (err) {
      setDeleteError(err instanceof Error ? err.message : '彻底删除群聊失败。');
    } finally {
      setActionBusy(null);
    }
  };

  return {
    trashed, actionBusy, trashBusy: trashGuard.busy, trashDialogProps: trashGuard.dialogProps,
    confirmOpen, deleteError,
    openConfirm: () => { setDeleteError(null); setConfirmOpen(true); },
    closeConfirm: () => setConfirmOpen(false),
    handleTrashOrRestore, handleConfirmPermanentDelete,
  };
}

function GroupTrashOrRestoreRow(props: {
  readonly trashed: boolean;
  readonly disabled: boolean;
  readonly loading: boolean;
  readonly onClick: () => void;
}) {
  return (
    <div className="mbot-gs-danger-row">
      <div className="mbot-gs-companion-info">
        <span className="mbot-gs-companion-title">{props.trashed ? '从垃圾篓还原' : '移入垃圾篓'}</span>
        <span className="mbot-gs-companion-desc">
          {props.trashed ? '恢复群聊到侧栏列表并保留全部历史消息' : '隐藏群聊至垃圾篓，后续可随时还原或彻底删除'}
        </span>
      </div>
      <Button
        variant="secondary"
        size="xs"
        disabled={props.disabled}
        loading={props.loading}
        data-testid={props.trashed ? 'group-settings-restore-btn' : 'group-settings-trash-btn'}
        onClick={props.onClick}
      >
        {props.trashed ? <RotateCcw size={12} aria-hidden="true" /> : <Trash2 size={12} aria-hidden="true" />}
        <span>{props.trashed ? '从垃圾篓还原' : '移入垃圾篓'}</span>
      </Button>
    </div>
  );
}

export function GroupSettingsDangerZone({ conversation, busy, onClose }: GroupSettingsDangerZoneProps) {
  const ctrl = useGroupDangerZoneActions(conversation, onClose);
  const disabled = busy || ctrl.actionBusy !== null || ctrl.trashBusy;

  return (
    <>
      <section className="mbot-gs-section mbot-gs-danger-zone" aria-label="危险区域" data-testid="group-settings-danger-zone">
        <div className="mbot-gs-section__head">
          <span className="mbot-gs-section__title mbot-gs-danger-zone__title">
            <AlertTriangle size={14} aria-hidden="true" /><span>危险区域</span>
          </span>
        </div>
        <div className="mbot-gs-danger-list">
          <GroupTrashOrRestoreRow
            trashed={ctrl.trashed}
            disabled={disabled}
            loading={ctrl.actionBusy === 'restore' || ctrl.trashBusy}
            onClick={() => void ctrl.handleTrashOrRestore()}
          />
          <div className="mbot-gs-danger-row">
            <div className="mbot-gs-companion-info">
              <span className="mbot-gs-companion-title">彻底删除群聊</span>
              <span className="mbot-gs-companion-desc">永久移除当前群聊、全部消息与群内黑板数据，不可撤销</span>
            </div>
            <Button
              variant="danger"
              size="xs"
              disabled={disabled}
              loading={ctrl.actionBusy === 'delete'}
              data-testid="group-settings-delete-btn"
              onClick={ctrl.openConfirm}
            >
              <Trash2 size={12} aria-hidden="true" /><span>彻底删除群聊</span>
            </Button>
          </div>
        </div>
      </section>
      <ConfirmPermanentDeleteGroupDialog
        open={ctrl.confirmOpen}
        title={conversation.title}
        deleting={ctrl.actionBusy === 'delete'}
        error={ctrl.deleteError}
        onClose={ctrl.closeConfirm}
        onConfirm={() => void ctrl.handleConfirmPermanentDelete()}
      />
      <ConfirmTrashRunningDialog {...ctrl.trashDialogProps} />
    </>
  );
}
