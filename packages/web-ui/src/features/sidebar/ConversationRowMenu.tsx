/**
 * Purpose: Portal-rendered floating action & context menu for SidebarPane ConversationRow (pin, rename, mute, 7-color tags, move project, export, open new tab, archive, delete).
 * Context: Shared by hover `⋮` MoreVertical button and row `onContextMenu` right-click with viewport clamping and Esc/outside-click dismiss.
 * Exports/Usage: Export ConversationRowMenu and ConversationRowMenuProps.
 * Prerequisites: React 19, react-dom, lucide-react, ../../components/ui/index.ts, ../../types/index.ts, ./conversationRowActions.ts.
 */
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { i18n } from '../../i18n/index.ts';
import {
  Archive, ArchiveRestore, Bell, BellOff, Check, CheckSquare, ChevronRight, Columns2, Copy,
  Download, ExternalLink, Folder, FolderInput, GitBranch, Link2, ListChecks, Pencil, Pin, PinOff, Tag, Trash2, X,
} from 'lucide-react';
import { showToast } from '../../components/ui/index.ts';
import type { ConversationRecord } from '../../types/index.ts';
import { isProjectCurrentlyOwningConversation, useProjectStore } from '../projects/index.ts';
import '../projects/projects.css';
import { buildMbotChatProtocolUrl } from '../../utils/mbotProtocol.ts';
import {
  CONVERSATION_LABEL_COLORS,
  copyTextToClipboard,
  getConversationLabelColor,
  getConversationMuted,
  openConversationInNewTab,
  type ConversationLabelColor,
} from './conversationRowActions.ts';
import { getConversationSplitSlot, type SplitPaneState } from '../../store/splitPaneModel.ts';
import { splitPaneStore, useSplitPaneState, useSplitViewportEligible } from '../../store/splitPaneStore.ts';
import type { DiscoveredSidebarProject } from './sidebarViewOptions.ts';
import { isNonDedicatedGroupChat } from './sidebarSelectors.ts';
import './conversationRowMenu.css';

export interface MenuPositionTarget {
  readonly anchorRect: DOMRect | null;
  readonly pointer: { readonly x: number; readonly y: number } | null;
}

export interface ConversationRowMenuProps {
  readonly open: boolean;
  readonly target: MenuPositionTarget | null;
  readonly triggerWrapRef?: RefObject<HTMLElement | null>;
  readonly conversation: ConversationRecord;
  readonly pinned: boolean;
  readonly knownProjects: readonly DiscoveredSidebarProject[];
  readonly onClose: () => void;
  readonly onTogglePin: () => void;
  readonly onRename?: () => void;
  readonly onToggleMuted: () => void;
  readonly onSetLabelColor: (color: ConversationLabelColor | null) => void;
  readonly onMoveToProject: (cwd: string) => void;
  readonly onExport: () => void;
  readonly onForkConversation?: (conversation: ConversationRecord) => void;
  readonly onToggleArchive?: () => void;
  readonly onDelete?: () => void;
  readonly hasTemporaryVisible?: boolean;
  readonly onEnterMultiSelect?: () => void;
  readonly onSelectAllTemporary?: () => void;
  readonly splitState?: SplitPaneState;
  readonly splitViewportEligible?: boolean;
}

function clampMenuCoords(
  rect: { width: number; height: number },
  target: MenuPositionTarget | null,
): { left: number; top: number } {
  const vw = typeof window !== 'undefined' ? window.innerWidth : 1280;
  const vh = typeof window !== 'undefined' ? window.innerHeight : 800;
  const pad = 8;
  let left = target?.pointer ? target.pointer.x : (target?.anchorRect ? target.anchorRect.right - rect.width : pad);
  let top = target?.pointer ? target.pointer.y : (target?.anchorRect ? target.anchorRect.bottom + 4 : pad);
  if (!target?.pointer && target?.anchorRect && top + rect.height > vh - pad) {
    top = target.anchorRect.top - rect.height - 4;
  }
  return {
    left: Math.max(pad, Math.min(left, vw - rect.width - pad)),
    top: Math.max(pad, Math.min(top, vh - rect.height - pad)),
  };
}

function clampSubmenuCoords(tr: DOMRect, sr: DOMRect): { left: number; top: number } {
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const left = tr.right + sr.width + 10 <= vw ? tr.right + 4 : Math.max(8, tr.left - sr.width - 4);
  const top = Math.max(8, Math.min(tr.top - 4, vh - sr.height - 8));
  return { left, top };
}

function MenuActionItem(props: {
  icon: ReactNode;
  label: string;
  shortcut?: string;
  danger?: boolean;
  checked?: boolean;
  testId?: string;
  onClick: () => void;
}) {
  const cls = `mbot-conv-menu-portal__item${props.danger ? ' mbot-conv-menu-portal__item--danger' : ''}`;
  return (
    <button type="button" role="menuitem" className={cls} data-testid={props.testId} onClick={props.onClick}>
      {props.icon}
      <span className="mbot-conv-menu-portal__label">{props.label}</span>
      {props.checked ? <Check size={13} className="mbot-conv-menu-portal__check" aria-hidden="true" /> : null}
      {props.shortcut ? <span className="mbot-conv-menu-portal__kbd">{props.shortcut}</span> : null}
    </button>
  );
}

function LabelColorPickerRow({
  activeColor,
  onSelectColor,
}: {
  activeColor: ConversationLabelColor | null;
  onSelectColor: (color: ConversationLabelColor | null) => void;
}) {
  const { t } = useTranslation('sidebar');
  return (
    <div className="mbot-conv-menu-tags" role="group" aria-label={t('rowMenu.tagGroupAria')}>
      <div className="mbot-conv-menu-tags__head">
        <Tag size={12} aria-hidden="true" />
        <span>{t('rowMenu.tagHeading')}</span>
        <span className="mbot-conv-menu-portal__kbd">⌘T</span>
      </div>
      <div className="mbot-conv-menu-tags__dots">
        {CONVERSATION_LABEL_COLORS.map((color) => {
          const active = activeColor === color.id;
          return (
            <button
              key={color.id} type="button" title={color.label} aria-label={t('rowMenu.tagAria', { label: color.label })} aria-pressed={active}
              data-testid={`conv-menu-tag-${color.id}`}
              className={`mbot-conv-menu-tags__dot${active ? ' mbot-conv-menu-tags__dot--active' : ''}`}
              style={{ backgroundColor: color.hex }}
              onClick={() => onSelectColor(active ? null : color.id)}
            />
          );
        })}
        <button
          type="button" className="mbot-conv-menu-tags__clear" title={t('rowMenu.clearTag')} aria-label={t('rowMenu.clearTag')}
          disabled={!activeColor} data-testid="conv-menu-tag-clear" onClick={() => onSelectColor(null)}
        >
          <X size={11} aria-hidden="true" />
        </button>
      </div>
    </div>
  );
}

function ProjectSubmenuOption({
  proj,
  isCurrent,
  onSelect,
}: {
  proj: DiscoveredSidebarProject;
  isCurrent: boolean;
  onSelect: (cwd: string) => void;
}) {
  const { t } = useTranslation('sidebar');
  const targetCwd = proj.cwd || '.';
  return (
    <button
      type="button" role="menuitem"
      disabled={isCurrent}
      aria-disabled={isCurrent || undefined}
      data-testid={isCurrent ? 'move-project-option-current' : 'move-project-option'}
      className={`mbot-conv-menu-portal__item${isCurrent ? ' mbot-conv-menu-portal__item--active mbot-conv-menu-portal__item--disabled' : ''}`}
      onClick={() => { if (!isCurrent) onSelect(targetCwd); }}
    >
      <Folder size={13} aria-hidden="true" />
      <span className="mbot-conv-menu-portal__label">
        {proj.projectLabel}
        <span className="mbot-conv-submenu__cwd">{targetCwd}</span>
      </span>
      {isCurrent ? <span className="mbot-conv-submenu__current-hint">{t('rowMenu.currentProject')}</span> : null}
      {isCurrent ? <Check size={13} className="mbot-conv-menu-portal__check" aria-hidden="true" /> : null}
    </button>
  );
}

export function MoveToProjectSubmenu({
  triggerEl,
  conversation,
  knownProjects,
  onSelectProject,
}: {
  triggerEl: HTMLButtonElement | null;
  conversation: ConversationRecord;
  knownProjects: readonly DiscoveredSidebarProject[];
  onSelectProject: (cwd: string) => void;
}) {
  const { t } = useTranslation('sidebar');
  const [customPath, setCustomPath] = useState('');
  const [coords, setCoords] = useState<{ left: number; top: number }>({ left: 0, top: 0 });
  const subRef = useRef<HTMLDivElement>(null);
  const projects = useProjectStore((s) => s.projects);

  useLayoutEffect(() => {
    if (!triggerEl || !subRef.current) return;
    setCoords(clampSubmenuCoords(triggerEl.getBoundingClientRect(), subRef.current.getBoundingClientRect()));
  }, [triggerEl, knownProjects.length]);

  const applyCustom = (): void => { if (customPath.trim()) onSelectProject(customPath.trim()); };

  return (
    <div
      ref={subRef} className="mbot-conv-submenu" role="menu" aria-label={t('rowMenu.selectProjectAria')}
      style={{ left: `${coords.left}px`, top: `${coords.top}px` }} onMouseDown={(e) => e.stopPropagation()}
    >
      {knownProjects.length === 0 ? <p className="mbot-conv-submenu__empty">{t('rowMenu.noKnownProjects')}</p> : null}
      {knownProjects.map((proj) => (
        <ProjectSubmenuOption
          key={proj.projectKey} proj={proj} onSelect={onSelectProject}
          isCurrent={isProjectCurrentlyOwningConversation(proj.cwd || '.', conversation, projects)}
        />
      ))}
      <div className="mbot-conv-submenu__custom">
        <input
          type="text" className="mbot-conv-submenu__input" placeholder={t('rowMenu.customPathPlaceholder')} aria-label={t('rowMenu.customPathPlaceholder')}
          value={customPath} onChange={(e) => setCustomPath(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); applyCustom(); } }}
        />
        <button type="button" className="mbot-conv-submenu__apply" disabled={!customPath.trim()} onClick={applyCustom}>{t('rowMenu.move')}</button>
      </div>
    </div>
  );
}

function useRowMenuDismiss(
  open: boolean,
  menuRef: RefObject<HTMLDivElement | null>,
  triggerWrapRef: RefObject<HTMLElement | null> | undefined,
  onClose: () => void,
): void {
  useEffect(() => {
    if (!open) return;
    const onDown = (ev: MouseEvent): void => {
      const node = ev.target as Node;
      if (menuRef.current?.contains(node) || triggerWrapRef?.current?.contains(node)) return;
      onClose();
    };
    const onKey = (ev: KeyboardEvent): void => { if (ev.key === 'Escape') onClose(); };
    window.addEventListener('mousedown', onDown);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('mousedown', onDown);
      window.removeEventListener('keydown', onKey);
    };
  }, [open, menuRef, triggerWrapRef, onClose]);
}

function MenuGroupPrimary({
  pinned, muted, onClose, onTogglePin, onRename, onToggleMuted,
}: {
  pinned: boolean; muted: boolean; onClose: () => void;
  onTogglePin: () => void; onRename?: () => void; onToggleMuted: () => void;
}) {
  const { t } = useTranslation('sidebar');
  return (
    <>
      <MenuActionItem
        icon={pinned ? <PinOff size={13} aria-hidden="true" /> : <Pin size={13} aria-hidden="true" />}
        label={t(pinned ? 'rowMenu.unpin' : 'rowMenu.pin')}
        onClick={() => { onTogglePin(); onClose(); }}
      />
      {onRename ? (
        <MenuActionItem icon={<Pencil size={13} aria-hidden="true" />} label={t('rowMenu.rename')} onClick={() => { onRename(); onClose(); }} />
      ) : null}
      <MenuActionItem
        icon={muted ? <Bell size={13} aria-hidden="true" /> : <BellOff size={13} aria-hidden="true" />}
        label={t('rowMenu.mute')} checked={muted} testId="conv-menu-mute-btn"
        onClick={() => { onToggleMuted(); onClose(); }}
      />
    </>
  );
}

function MenuGroupUtilities({
  conversation, knownProjects, onClose, onMoveToProject, onExport,
}: {
  conversation: ConversationRecord; knownProjects: readonly DiscoveredSidebarProject[];
  onClose: () => void; onMoveToProject: (cwd: string) => void; onExport: () => void;
}) {
  const { t } = useTranslation('sidebar');
  const moveBtnRef = useRef<HTMLButtonElement>(null);
  const [moveOpen, setMoveOpen] = useState(false);

  const handleCopyLink = async (): Promise<void> => {
    const ok = await copyTextToClipboard(buildMbotChatProtocolUrl({ conversationId: conversation.id }));
    showToast(ok ? { kind: 'success', title: i18n.t('sidebar:rowMenu.copyLinkSuccess') } : { kind: 'error', title: i18n.t('sidebar:rowMenu.copyLinkFailed') });
    onClose();
  };

  const handleCopyCwd = async (): Promise<void> => {
    const cwd = conversation.cwd || '.';
    const ok = await copyTextToClipboard(cwd);
    showToast(ok ? { kind: 'success', title: i18n.t('sidebar:rowMenu.copyCwdSuccess'), detail: cwd } : { kind: 'error', title: i18n.t('sidebar:rowMenu.copyCwdFailed') });
    onClose();
  };

  return (
    <>
      <MenuActionItem icon={<Link2 size={13} aria-hidden="true" />} label={t('rowMenu.copyLink')} onClick={() => void handleCopyLink()} />
      <MenuActionItem icon={<Copy size={13} aria-hidden="true" />} label={t('rowMenu.copyCwd')} onClick={() => void handleCopyCwd()} />
      <div className="mbot-conv-menu-subwrap" onMouseEnter={() => setMoveOpen(true)} onMouseLeave={() => setMoveOpen(false)}>
        <button
          ref={moveBtnRef} type="button" role="menuitem" aria-haspopup="menu" aria-expanded={moveOpen}
          className={`mbot-conv-menu-portal__item${moveOpen ? ' mbot-conv-menu-portal__item--active' : ''}`}
          data-testid="conv-menu-move-btn" onClick={() => setMoveOpen((v) => !v)}
        >
          <FolderInput size={13} aria-hidden="true" />
          <span className="mbot-conv-menu-portal__label">{t('rowMenu.moveToProject')}</span>
          <ChevronRight size={13} className="mbot-conv-menu-portal__kbd" aria-hidden="true" />
        </button>
        {moveOpen ? (
          <MoveToProjectSubmenu
            triggerEl={moveBtnRef.current} conversation={conversation} knownProjects={knownProjects}
            onSelectProject={(cwd) => { onMoveToProject(cwd); onClose(); }}
          />
        ) : null}
      </div>
      <MenuActionItem icon={<Download size={13} aria-hidden="true" />} label={t('rowMenu.exportChat')} onClick={() => { onExport(); onClose(); }} />
    </>
  );
}

function MenuSplitItems({
  conversationId, splitState, splitEligible, onClose,
}: {
  conversationId: string; splitState: SplitPaneState; splitEligible: boolean; onClose: () => void;
}) {
  const { t } = useTranslation('sidebar');
  const slot = getConversationSplitSlot(splitState, conversationId);
  if (slot !== null) {
    return (
      <>
        <MenuActionItem icon={<Columns2 size={13} aria-hidden="true" />} label={t('rowMenu.focusSplitPane')} testId="conv-menu-focus-split-btn" onClick={() => { void splitPaneStore.focusSlot(slot); onClose(); }} />
        <MenuActionItem icon={<X size={13} aria-hidden="true" />} label={t('rowMenu.closeFromSplit')} testId="conv-menu-close-split-btn" onClick={() => { void splitPaneStore.closeSlot(slot); onClose(); }} />
      </>
    );
  }
  if (!splitEligible) return null;
  return (
    <MenuActionItem
      icon={<Columns2 size={13} aria-hidden="true" />} label={t('rowMenu.openInRightSplit')} shortcut={t('rowMenu.splitShortcut')}
      testId="conv-menu-open-split-btn" onClick={() => { void splitPaneStore.openConversationInSplit(conversationId, 'right'); onClose(); }}
    />
  );
}

function MenuGroupLifecycle({
  conversation, archived, splitState, splitEligible, onClose, onForkConversation, onToggleArchive, onDelete,
}: {
  conversation: ConversationRecord; archived: boolean; splitState: SplitPaneState; splitEligible: boolean; onClose: () => void;
  onForkConversation?: (conversation: ConversationRecord) => void;
  onToggleArchive?: () => void; onDelete?: () => void;
}) {
  const { t } = useTranslation(['sidebar', 'common']);
  return (
    <>
      <MenuSplitItems conversationId={conversation.id} splitState={splitState} splitEligible={splitEligible} onClose={onClose} />
      <MenuActionItem
        icon={<ExternalLink size={13} aria-hidden="true" />} label={t('sidebar:rowMenu.openInNewWindow')} shortcut={t('sidebar:rowMenu.openShortcut')}
        onClick={() => { openConversationInNewTab(conversation.id); onClose(); }}
      />
      {onForkConversation && !isNonDedicatedGroupChat(conversation) ? (
        <MenuActionItem
          icon={<GitBranch size={13} aria-hidden="true" />} label={t('sidebar:rowMenu.forkSession')} testId="conv-menu-fork-btn"
          onClick={() => { onForkConversation(conversation); onClose(); }}
        />
      ) : null}
      {onToggleArchive ? (
        <MenuActionItem
          icon={archived ? <ArchiveRestore size={13} aria-hidden="true" /> : <Archive size={13} aria-hidden="true" />}
          label={t(archived ? 'sidebar:rowMenu.unarchive' : 'sidebar:rowMenu.archive')} shortcut="⌘E"
          onClick={() => { onToggleArchive(); onClose(); }}
        />
      ) : null}
      {onDelete ? (
        <MenuActionItem
          icon={<Trash2 size={13} aria-hidden="true" />} label={t('sidebar:rowMenu.moveToTrash')} shortcut="⇧⌘⌫" danger
          onClick={() => { onDelete(); onClose(); }}
        />
      ) : null}
    </>
  );
}

function MenuGroupSelection({
  hasTemporaryVisible, onClose, onEnterMultiSelect, onSelectAllTemporary,
}: {
  hasTemporaryVisible?: boolean; onClose: () => void;
  onEnterMultiSelect?: () => void; onSelectAllTemporary?: () => void;
}) {
  const { t } = useTranslation('sidebar');
  if (!onEnterMultiSelect && !(hasTemporaryVisible && onSelectAllTemporary)) return null;
  return (
    <>
      <div className="mbot-conv-menu-portal__divider" role="separator" />
      {onEnterMultiSelect ? (
        <MenuActionItem
          icon={<CheckSquare size={13} aria-hidden="true" />}
          label={t('rowMenu.multiSelect')}
          testId="conv-menu-multi-select-btn"
          onClick={() => { onEnterMultiSelect(); onClose(); }}
        />
      ) : null}
      {hasTemporaryVisible && onSelectAllTemporary ? (
        <MenuActionItem
          icon={<ListChecks size={13} aria-hidden="true" />}
          label={t('rowMenu.selectAllTemporary')}
          testId="conv-menu-select-temporary-btn"
          onClick={() => { onSelectAllTemporary(); onClose(); }}
        />
      ) : null}
    </>
  );
}

export function ConversationRowMenuContent({
  props,
  menuRef,
  coords,
}: {
  props: ConversationRowMenuProps;
  menuRef?: RefObject<HTMLDivElement | null>;
  coords?: { left: number; top: number };
}) {
  const { t } = useTranslation('sidebar');
  const storeSplitState = useSplitPaneState();
  const storeSplitEligible = useSplitViewportEligible();
  const { conversation, onClose } = props;
  const style = coords ? { left: `${coords.left}px`, top: `${coords.top}px` } : undefined;
  return (
    <div
      ref={menuRef} className="mbot-conv-menu-portal" role="menu" aria-label={t('rowMenu.menuAria')}
      data-testid="conv-row-menu" style={style}
    >
      <MenuGroupPrimary
        pinned={props.pinned} muted={getConversationMuted(conversation)} onClose={onClose}
        onTogglePin={props.onTogglePin} onRename={props.onRename} onToggleMuted={props.onToggleMuted}
      />
      <div className="mbot-conv-menu-portal__divider" role="separator" />
      <LabelColorPickerRow
        activeColor={getConversationLabelColor(conversation)}
        onSelectColor={(color) => { props.onSetLabelColor(color); onClose(); }}
      />
      <div className="mbot-conv-menu-portal__divider" role="separator" />
      <MenuGroupUtilities
        conversation={conversation} knownProjects={props.knownProjects}
        onClose={onClose} onMoveToProject={props.onMoveToProject} onExport={props.onExport}
      />
      <div className="mbot-conv-menu-portal__divider" role="separator" />
      <MenuGroupLifecycle
        conversation={conversation} archived={Boolean(conversation.archivedAt)}
        splitState={props.splitState ?? storeSplitState} splitEligible={props.splitViewportEligible ?? storeSplitEligible}
        onClose={onClose} onForkConversation={props.onForkConversation}
        onToggleArchive={props.onToggleArchive} onDelete={props.onDelete}
      />
      <MenuGroupSelection
        hasTemporaryVisible={props.hasTemporaryVisible}
        onClose={onClose}
        onEnterMultiSelect={props.onEnterMultiSelect}
        onSelectAllTemporary={props.onSelectAllTemporary}
      />
    </div>
  );
}

export function ConversationRowMenu(props: ConversationRowMenuProps) {
  const { open, target, onClose } = props;
  const menuRef = useRef<HTMLDivElement>(null);
  const [coords, setCoords] = useState<{ left: number; top: number }>({ left: -9999, top: -9999 });

  useRowMenuDismiss(open, menuRef, props.triggerWrapRef, onClose);

  useLayoutEffect(() => {
    if (!open || !menuRef.current) return;
    const rect = menuRef.current.getBoundingClientRect();
    setCoords(clampMenuCoords({ width: rect.width || 236, height: rect.height || 340 }, target));
  }, [open, target]);

  if (!open || typeof document === 'undefined') return null;

  return createPortal(<ConversationRowMenuContent props={props} menuRef={menuRef} coords={coords} />, document.body);
}
