/**
 * Purpose: Paseo-style Danger Zone section for GroupSettingsDrawer (trash/restore group and permanent group deletion with confirmation dialog).
 * Context: Mounted at the bottom of GroupSettingsDrawer right below the Guest Invite future shell; keeps GroupSettingsDrawer <= 500L.
 * Exports/Usage: Export GroupSettingsDangerZone and GroupSettingsDangerZoneProps from './GroupSettingsDangerZone.tsx'.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ../../store/daemonStore.ts, ../../types/index.ts.
 */
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { AlertTriangle, Archive, ArchiveRestore, RotateCcw, Trash2 } from 'lucide-react';
import { Button, Dialog, showToast } from '../../components/ui/index.ts';
import { i18n } from '../../i18n/index.ts';
import { daemonStore } from '../../store/daemonStore.ts';
import type { ConversationRecord } from '../../types/index.ts';
import { ConfirmTrashRunningDialog, useGuardedTrashConversation } from './ConfirmTrashRunningDialog.tsx';

export interface GroupSettingsDangerZoneProps {
  readonly conversation: ConversationRecord;
  readonly busy: boolean;
  readonly onClose: () => void;
}

type DangerActionKind = 'archive' | 'trash' | 'restore' | 'delete' | null;

function ConfirmPermanentDeleteGroupDialog(props: {
  readonly open: boolean;
  readonly title: string;
  readonly deleting: boolean;
  readonly error: string | null;
  readonly onClose: () => void;
  readonly onConfirm: () => void;
}) {
  const { t } = useTranslation(['chat', 'common']);
  return (
    <Dialog
      open={props.open}
      onClose={() => { if (!props.deleting) props.onClose(); }}
      maxWidth="sm"
      title={t('chat:groupSettings.confirmDeleteTitle')}
      description={t('chat:groupSettings.confirmDeleteDesc', { title: props.title })}
      footer={
        <>
          <Button variant="secondary" size="sm" disabled={props.deleting} onClick={props.onClose}>{t('common:cancel')}</Button>
          <Button
            variant="danger"
            size="sm"
            loading={props.deleting}
            data-testid="group-settings-confirm-delete-btn"
            onClick={props.onConfirm}
          >
            <Trash2 size={13} aria-hidden="true" /><span>{t('header.deleteGroupPerm')}</span>
          </Button>
        </>
      }
    >
      <div className="mbot-gs-danger-dialog-body">
        <span>{t('chat:groupSettings.confirmDeleteWarning')}</span>
        {props.error ? <span className="mbot-gs-danger-dialog-error" role="alert">{props.error}</span> : null}
      </div>
    </Dialog>
  );
}

async function toggleArchiveGroupAction(
  conversation: ConversationRecord,
  setActionBusy: (k: DangerActionKind) => void,
): Promise<void> {
  const nextArchived = !conversation.archivedAt;
  setActionBusy('archive');
  try {
    await daemonStore.setConversationArchived(conversation.id, nextArchived);
    showToast({ kind: 'success', title: i18n.t(nextArchived ? 'chat:groupSettings.archivedToast' : 'chat:groupSettings.unarchivedToast') });
  } catch (err) {
    showToast({ kind: 'error', title: i18n.t('chat:groupSettings.archiveFailedToast'), detail: err instanceof Error ? err.message : String(err) });
  } finally {
    setActionBusy(null);
  }
}

async function restoreGroupAction(
  conversation: ConversationRecord,
  setActionBusy: (k: DangerActionKind) => void,
): Promise<void> {
  setActionBusy('restore');
  try {
    await daemonStore.restoreConversation(conversation.id);
    showToast({ kind: 'success', title: i18n.t('chat:groupSettings.restoredToast') });
  } catch (err) {
    showToast({ kind: 'error', title: i18n.t('chat:groupSettings.restoreFailedToast'), detail: err instanceof Error ? err.message : String(err) });
  } finally {
    setActionBusy(null);
  }
}

function useGroupDangerZoneActions(conversation: ConversationRecord, onClose: () => void) {
  const [actionBusy, setActionBusy] = useState<DangerActionKind>(null);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const archived = Boolean(conversation.archivedAt);
  const trashed = Boolean(conversation.trashedAt);
  const trashGuard = useGuardedTrashConversation({
    trashFn: () => daemonStore.trashConversation(conversation.id),
    onTrashed: () => { showToast({ kind: 'success', title: i18n.t('chat:groupSettings.trashedToast') }); onClose(); },
    onError: (err) => { showToast({ kind: 'error', title: i18n.t('chat:groupSettings.trashFailedToast'), detail: err instanceof Error ? err.message : String(err) }); },
  });

  const handleToggleArchive = async (): Promise<void> => {
    await toggleArchiveGroupAction(conversation, setActionBusy);
  };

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
      showToast({ kind: 'success', title: i18n.t('chat:groupSettings.deletedToast') });
      onClose();
    } catch (err) {
      setDeleteError(err instanceof Error ? err.message : i18n.t('chat:groupSettings.deleteFailedErr'));
    } finally {
      setActionBusy(null);
    }
  };

  return {
    archived, trashed, actionBusy, trashBusy: trashGuard.busy, trashDialogProps: trashGuard.dialogProps,
    confirmOpen, deleteError,
    openConfirm: () => { setDeleteError(null); setConfirmOpen(true); },
    closeConfirm: () => setConfirmOpen(false),
    handleToggleArchive, handleTrashOrRestore, handleConfirmPermanentDelete,
  };
}

function GroupArchiveRow(props: {
  readonly archived: boolean;
  readonly disabled: boolean;
  readonly loading: boolean;
  readonly onClick: () => void;
}) {
  const { t } = useTranslation('chat');
  const label = props.archived ? t('header.unarchive') : t('header.archiveGroup');
  return (
    <div className="mbot-gs-danger-row">
      <div className="mbot-gs-companion-info">
        <span className="mbot-gs-companion-title">{label}</span>
        <span className="mbot-gs-companion-desc">
          {props.archived ? t('groupSettings.unarchiveDesc') : t('groupSettings.archiveDesc')}
        </span>
      </div>
      <Button
        variant="secondary"
        size="xs"
        disabled={props.disabled}
        loading={props.loading}
        data-testid="group-settings-archive-btn"
        onClick={props.onClick}
      >
        {props.archived ? <ArchiveRestore size={12} aria-hidden="true" /> : <Archive size={12} aria-hidden="true" />}
        <span>{label}</span>
      </Button>
    </div>
  );
}

function GroupTrashOrRestoreRow(props: {
  readonly trashed: boolean;
  readonly disabled: boolean;
  readonly loading: boolean;
  readonly onClick: () => void;
}) {
  const { t } = useTranslation('chat');
  const label = props.trashed ? t('header.restoreFromTrash') : t('header.moveToTrash');
  return (
    <div className="mbot-gs-danger-row">
      <div className="mbot-gs-companion-info">
        <span className="mbot-gs-companion-title">{label}</span>
        <span className="mbot-gs-companion-desc">
          {props.trashed ? t('groupSettings.restoreDesc') : t('groupSettings.trashDesc')}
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
        <span>{label}</span>
      </Button>
    </div>
  );
}

function GroupPermanentDeleteRow(props: {
  readonly disabled: boolean;
  readonly loading: boolean;
  readonly onClick: () => void;
}) {
  const { t } = useTranslation('chat');
  return (
    <div className="mbot-gs-danger-row">
      <div className="mbot-gs-companion-info">
        <span className="mbot-gs-companion-title">{t('header.deleteGroupPerm')}</span>
        <span className="mbot-gs-companion-desc">{t('groupSettings.deleteDesc')}</span>
      </div>
      <Button variant="danger" size="xs" disabled={props.disabled} loading={props.loading} data-testid="group-settings-delete-btn" onClick={props.onClick}>
        <Trash2 size={12} aria-hidden="true" /><span>{t('header.deleteGroupPerm')}</span>
      </Button>
    </div>
  );
}

export function GroupSettingsDangerZone({ conversation, busy, onClose }: GroupSettingsDangerZoneProps) {
  const { t } = useTranslation('chat');
  const ctrl = useGroupDangerZoneActions(conversation, onClose);
  const disabled = busy || ctrl.actionBusy !== null || ctrl.trashBusy;

  return (
    <>
      <section className="mbot-gs-section mbot-gs-danger-zone" aria-label={t('groupSettings.dangerZoneTitle')} data-testid="group-settings-danger-zone">
        <div className="mbot-gs-section__head">
          <span className="mbot-gs-section__title mbot-gs-danger-zone__title">
            <AlertTriangle size={14} aria-hidden="true" /><span>{t('groupSettings.dangerZoneTitle')}</span>
          </span>
        </div>
        <div className="mbot-gs-danger-list">
          {!ctrl.trashed ? <GroupArchiveRow archived={ctrl.archived} disabled={disabled} loading={ctrl.actionBusy === 'archive'} onClick={() => void ctrl.handleToggleArchive()} /> : null}
          <GroupTrashOrRestoreRow trashed={ctrl.trashed} disabled={disabled} loading={ctrl.actionBusy === 'restore' || ctrl.trashBusy} onClick={() => void ctrl.handleTrashOrRestore()} />
          <GroupPermanentDeleteRow disabled={disabled} loading={ctrl.actionBusy === 'delete'} onClick={ctrl.openConfirm} />
        </div>
      </section>
      <ConfirmPermanentDeleteGroupDialog open={ctrl.confirmOpen} title={conversation.title} deleting={ctrl.actionBusy === 'delete'} error={ctrl.deleteError} onClose={ctrl.closeConfirm} onConfirm={() => void ctrl.handleConfirmPermanentDelete()} />
      <ConfirmTrashRunningDialog {...ctrl.trashDialogProps} />
    </>
  );
}
