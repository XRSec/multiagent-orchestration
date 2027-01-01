/**
 * Purpose: Portal-rendered right-click context menu for multi-selected sidebar conversations.
 * Context: Reuses .mbot-conv-menu-portal styles with viewport clamping; supports Batch Archive/Unarchive, Batch Trash, Batch Permanent Delete, Select All Temporary, and Cancel.
 * Exports/Usage: Export ConversationBatchMenu, ConversationBatchMenuContent, and ConversationBatchMenuProps.
 * Prerequisites: React 19, react-dom, lucide-react, ./ConversationRowMenu.tsx, ./sidebarMultiSelectModel.ts, ./conversationRowMenu.css.
 */
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { Archive, ArchiveRestore, CheckSquare, Flame, Trash2, X } from 'lucide-react';
import type { MenuPositionTarget } from './ConversationRowMenu.tsx';
import type { BatchArchiveMode } from './sidebarMultiSelectModel.ts';
import './conversationRowMenu.css';

export interface ConversationBatchMenuProps {
  readonly open: boolean;
  readonly target: MenuPositionTarget | null;
  readonly selectedCount: number;
  readonly archiveMode: BatchArchiveMode;
  readonly archiveTargetCount: number;
  readonly hasTemporaryVisible: boolean;
  readonly busy?: boolean;
  readonly onClose: () => void;
  readonly onBatchArchive: () => void;
  readonly onBatchTrash: () => void;
  readonly onBatchPermanentDelete: () => void;
  readonly onSelectAllTemporary: () => void;
  readonly onCancelMultiSelect: () => void;
}

function clampBatchMenuCoords(
  rect: { width: number; height: number },
  target: MenuPositionTarget | null,
): { left: number; top: number } {
  const vw = typeof window !== 'undefined' ? window.innerWidth : 1280;
  const vh = typeof window !== 'undefined' ? window.innerHeight : 800;
  const pad = 8;
  const left = target?.pointer ? target.pointer.x : pad;
  const top = target?.pointer ? target.pointer.y : pad;
  return {
    left: Math.max(pad, Math.min(left, vw - rect.width - pad)),
    top: Math.max(pad, Math.min(top, vh - rect.height - pad)),
  };
}

function BatchMenuItem(props: {
  icon: ReactNode;
  label: string;
  shortcut?: string;
  danger?: boolean;
  disabled?: boolean;
  testId: string;
  onClick: () => void;
}) {
  const cls = `mbot-conv-menu-portal__item${props.danger ? ' mbot-conv-menu-portal__item--danger' : ''}`;
  return (
    <button
      type="button"
      role="menuitem"
      className={cls}
      data-testid={props.testId}
      disabled={props.disabled}
      onClick={props.onClick}
    >
      {props.icon}
      <span className="mbot-conv-menu-portal__label">{props.label}</span>
      {props.shortcut ? <span className="mbot-conv-menu-portal__kbd">{props.shortcut}</span> : null}
    </button>
  );
}

function BatchPrimaryMenuItems({ props }: { props: ConversationBatchMenuProps }) {
  const { t } = useTranslation('sidebar');
  const isUnarchive = props.archiveMode === 'unarchive';
  const archiveLabel = t(isUnarchive ? 'multiSelect.unarchiveAction' : 'multiSelect.archiveAction', { count: props.archiveTargetCount });
  return (
    <>
      <BatchMenuItem
        icon={isUnarchive ? <ArchiveRestore size={13} aria-hidden="true" /> : <Archive size={13} aria-hidden="true" />}
        label={archiveLabel} disabled={props.busy || props.archiveTargetCount === 0}
        testId="batch-menu-archive" onClick={props.onBatchArchive}
      />
      <BatchMenuItem
        icon={<Trash2 size={13} aria-hidden="true" />}
        label={t('multiSelect.trashAction', { count: props.selectedCount })}
        disabled={props.busy} testId="batch-menu-trash" onClick={props.onBatchTrash}
      />
      <BatchMenuItem
        icon={<Flame size={13} aria-hidden="true" />}
        label={t('multiSelect.permanentDeleteAction', { count: props.selectedCount })}
        danger disabled={props.busy} testId="batch-menu-permanent-delete" onClick={props.onBatchPermanentDelete}
      />
    </>
  );
}

export function ConversationBatchMenuContent({
  props, menuRef, coords,
}: {
  props: ConversationBatchMenuProps; menuRef?: RefObject<HTMLDivElement | null>; coords?: { left: number; top: number };
}) {
  const { t } = useTranslation('sidebar');
  const style = coords ? { left: `${coords.left}px`, top: `${coords.top}px` } : undefined;
  return (
    <div
      ref={menuRef} className="mbot-conv-menu-portal" role="menu"
      aria-label={t('multiSelect.batchMenuAria')} data-testid="conv-batch-menu" style={style}
    >
      <BatchPrimaryMenuItems props={props} />
      <div className="mbot-conv-menu-portal__divider" role="separator" />
      {props.hasTemporaryVisible ? (
        <BatchMenuItem
          icon={<CheckSquare size={13} aria-hidden="true" />} label={t('multiSelect.selectAllTemporary')}
          disabled={props.busy} testId="batch-menu-select-temporary" onClick={props.onSelectAllTemporary}
        />
      ) : null}
      <BatchMenuItem
        icon={<X size={13} aria-hidden="true" />} label={t('multiSelect.cancelMultiSelect')}
        shortcut={t('multiSelect.cancelShortcut')} testId="batch-menu-cancel" onClick={props.onCancelMultiSelect}
      />
    </div>
  );
}

export function ConversationBatchMenu(props: ConversationBatchMenuProps) {
  const { open, target, onClose } = props;
  const menuRef = useRef<HTMLDivElement>(null);
  const [coords, setCoords] = useState<{ left: number; top: number }>({ left: -9999, top: -9999 });

  useEffect(() => {
    if (!open) return;
    const onDown = (ev: MouseEvent): void => {
      if (menuRef.current?.contains(ev.target as Node)) return;
      onClose();
    };
    window.addEventListener('mousedown', onDown);
    return () => window.removeEventListener('mousedown', onDown);
  }, [open, onClose]);

  useLayoutEffect(() => {
    if (!open || !menuRef.current) return;
    const rect = menuRef.current.getBoundingClientRect();
    setCoords(clampBatchMenuCoords({ width: rect.width || 224, height: rect.height || 180 }, target));
  }, [open, target, props.hasTemporaryVisible]);

  if (!open || typeof document === 'undefined') return null;
  return createPortal(<ConversationBatchMenuContent props={props} menuRef={menuRef} coords={coords} />, document.body);
}
