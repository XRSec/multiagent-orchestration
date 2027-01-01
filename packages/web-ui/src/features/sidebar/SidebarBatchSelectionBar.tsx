/**
 * Purpose: Compact 1-line multi-select summary and quick-action bar rendered above the sidebar scroll list only while active.
 * Context: Provides immediate Archive/Unarchive, Trash, and Cancel actions without occupying persistent space when selectedCount === 0.
 * Exports/Usage: Export SidebarBatchSelectionBar and SidebarBatchSelectionBarProps.
 * Prerequisites: React 19, lucide-react, ./sidebarMultiSelectModel.ts, ./sidebarMultiSelect.css.
 */
import { useTranslation } from 'react-i18next';
import { Archive, ArchiveRestore, Check, Trash2, X } from 'lucide-react';
import type { BatchArchiveMode } from './sidebarMultiSelectModel.ts';
import './sidebarMultiSelect.css';

export interface SidebarBatchSelectionBarProps {
  readonly selectedCount: number;
  readonly archiveMode: BatchArchiveMode;
  readonly archiveTargetCount: number;
  readonly busy?: boolean;
  readonly onArchive: () => void;
  readonly onTrash: () => void;
  readonly onCancel: () => void;
}

function BatchBarActionButtons({
  archiveMode, archiveTargetCount, busy, onArchive, onTrash, onCancel,
}: Omit<SidebarBatchSelectionBarProps, 'selectedCount'>) {
  const { t } = useTranslation('sidebar');
  const isUnarchive = archiveMode === 'unarchive';
  const archiveTitle = t(isUnarchive ? 'multiSelect.unarchiveBtnTitle' : 'multiSelect.archiveBtnTitle');
  return (
    <div className="mbot-batch-bar__actions">
      <button
        type="button" className="mbot-batch-bar__btn" data-testid="batch-bar-archive-btn"
        aria-label={archiveTitle} title={archiveTitle} disabled={busy || archiveTargetCount === 0} onClick={onArchive}
      >
        {isUnarchive ? <ArchiveRestore size={13} aria-hidden="true" /> : <Archive size={13} aria-hidden="true" />}
      </button>
      <button
        type="button" className="mbot-batch-bar__btn mbot-batch-bar__btn--danger" data-testid="batch-bar-trash-btn"
        aria-label={t('multiSelect.trashBtnTitle')} title={t('multiSelect.trashBtnTitle')} disabled={busy} onClick={onTrash}
      >
        <Trash2 size={13} aria-hidden="true" />
      </button>
      <button
        type="button" className="mbot-batch-bar__btn" data-testid="batch-bar-cancel-btn"
        aria-label={t('multiSelect.cancelMultiSelect')} title={t('multiSelect.cancelMultiSelect')} onClick={onCancel}
      >
        <X size={13} aria-hidden="true" />
      </button>
    </div>
  );
}

export function SidebarBatchSelectionBar(props: SidebarBatchSelectionBarProps) {
  const { t } = useTranslation('sidebar');
  if (props.selectedCount <= 0) return null;

  return (
    <div
      className="mbot-batch-bar" role="toolbar"
      aria-label={t('multiSelect.selectionBarAria')} data-testid="sidebar-batch-selection-bar"
    >
      <span className="mbot-batch-bar__count">
        <span className="mbot-batch-bar__check" aria-hidden="true"><Check size={11} strokeWidth={2.4} /></span>
        <span className="mbot-batch-bar__label">{t('multiSelect.selectedCount', { count: props.selectedCount })}</span>
      </span>
      <BatchBarActionButtons
        archiveMode={props.archiveMode} archiveTargetCount={props.archiveTargetCount}
        busy={props.busy} onArchive={props.onArchive} onTrash={props.onTrash} onCancel={props.onCancel}
      />
    </div>
  );
}
