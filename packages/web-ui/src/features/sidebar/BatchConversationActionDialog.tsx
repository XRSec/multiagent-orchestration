/**
 * Purpose: Unified confirmation dialog for batch trash of running conversations and batch permanent deletion.
 * Context: Ensures M running conversations trigger at most 1 confirmation dialog (never M dialogs or silent kills).
 * Exports/Usage: Export BatchConversationActionDialog and BatchConversationActionDialogProps.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ./sidebarMultiSelectModel.ts, ./sidebarMultiSelect.css.
 */
import { useTranslation } from 'react-i18next';
import { AlertTriangle, Flame, Trash2 } from 'lucide-react';
import { Button, Dialog } from '../../components/ui/index.ts';
import type { BatchPendingConfirm } from './sidebarMultiSelectModel.ts';
import './sidebarMultiSelect.css';

export interface BatchConversationActionDialogProps {
  readonly pending: BatchPendingConfirm | null;
  readonly busy?: boolean;
  readonly onClose: () => void;
  readonly onConfirm: () => void;
}

function useBatchDialogCopy(pending: BatchPendingConfirm | null) {
  const { t } = useTranslation('sidebar');
  if (!pending) return { isPermanent: false, runningCount: 0, title: '', description: undefined, confirmLabel: '' };
  const total = pending.targets.length;
  const running = pending.runningConvs.length;
  const isPermanent = pending.kind === 'permanent-delete';
  return {
    isPermanent,
    runningCount: running,
    title: isPermanent ? t('multiSelect.permanentDeleteTitle', { count: total }) : t('multiSelect.trashRunningTitle'),
    description: isPermanent
      ? t('multiSelect.permanentDeleteDesc', { count: total })
      : t('multiSelect.trashRunningDesc', { total, running }),
    confirmLabel: isPermanent
      ? t('multiSelect.permanentDeleteConfirmBtn', { count: total })
      : t('multiSelect.trashRunningConfirmBtn', { count: total }),
  };
}

function BatchDialogFooter({
  isPermanent, confirmLabel, busy, onClose, onConfirm,
}: {
  isPermanent: boolean; confirmLabel: string; busy: boolean; onClose: () => void; onConfirm: () => void;
}) {
  const { t } = useTranslation('common');
  return (
    <>
      <Button variant="secondary" size="sm" disabled={busy} data-testid="batch-action-cancel-btn" onClick={onClose}>
        {t('cancel')}
      </Button>
      <Button variant="danger" size="sm" loading={busy} data-testid="batch-action-confirm-btn" onClick={onConfirm}>
        {isPermanent ? <Flame size={13} aria-hidden="true" /> : <Trash2 size={13} aria-hidden="true" />}
        <span>{confirmLabel}</span>
      </Button>
    </>
  );
}

export function BatchConversationActionDialog({
  pending, busy = false, onClose, onConfirm,
}: BatchConversationActionDialogProps) {
  const { t } = useTranslation('sidebar');
  const copy = useBatchDialogCopy(pending);

  return (
    <Dialog
      open={pending !== null} onClose={() => { if (!busy) onClose(); }}
      maxWidth="sm" title={copy.title} description={copy.description}
      footer={<BatchDialogFooter isPermanent={copy.isPermanent} confirmLabel={copy.confirmLabel} busy={busy} onClose={onClose} onConfirm={onConfirm} />}
    >
      <div className="mbot-batch-dialog-body" data-testid="batch-action-dialog">
        {!copy.isPermanent ? (
          <p className="mbot-batch-dialog-note">{t('multiSelect.trashRunningNote')}</p>
        ) : copy.runningCount > 0 ? (
          <div className="mbot-batch-dialog-warn" role="alert">
            <AlertTriangle size={14} aria-hidden="true" />
            <span>{t('multiSelect.permanentDeleteRunningWarn', { running: copy.runningCount })}</span>
          </div>
        ) : null}
      </div>
    </Dialog>
  );
}
