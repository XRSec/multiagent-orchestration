/**
 * Purpose: Decluttered 46px ConversationHeaderBar with T3 route breadcrumbs, Broker alert, More menu, and Cindy PanelRight toggle.
 * Context: Rendered at the top of ChatTimelinePane when an active conversation is selected.
 * Exports/Usage: Export ConversationHeaderBar and ConversationHeaderBarProps from './ConversationHeaderBar.tsx'.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ../../store/daemonStore.ts, ../workspace-hub/index.ts.
 */
import { useCallback, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  Archive, ArchiveRestore, Check, Copy, Download, Link2, Menu,
  MoreHorizontal, PanelLeftOpen, PanelRight, Pencil, RotateCcw,
  Search, SlidersHorizontal, Trash2, Users,
} from 'lucide-react';
import { requestPartnerSettingsNavigation } from '../partners/partnerNavTarget.ts';
import { daemonStore, useDaemonStore } from '../../store/daemonStore.ts';
import { selectConversationRunningCount } from '../../store/runningTasksSelector.ts';
import { useResolvedSubagentStatuses } from '../../store/subagentResolvedStatusStore.ts';
import { isSubagentRouteVisible } from '../../store/subagentRouteModel.ts';
import { useSubagentRouteStore } from '../../store/subagentRouteStore.ts';
import {
  toScopeKey,
  type ChatMessageRecord,
  type ConversationRecord,
  type SubagentPaneEntry,
} from '../../types/index.ts';
import { ConversationDeleteDialog, ConversationRenameDialog } from '../sidebar/index.ts';
import { isSidebarGroupChat } from '../sidebar/sidebarGroupChats.ts';
import { isDedicatedPartnerChat } from '../sidebar/sidebarSelectors.ts';
import { useMobileNav } from '../sidebar/mobileNavContext.ts';
import { useSidebarPeekContext } from '../sidebar/useSidebarPeek.ts';
import { useSplitPaneFocus } from '../split-pane/splitPaneFocusContext.ts';
import {
  openGroupSettingsPane,
  toggleRightSidebarPanel,
  useRightInspectorTarget,
  useWorkspaceHubStore,
  type RightInspectorTarget,
} from '../workspace-hub/index.ts';
import '../workspace-hub/workspaceHub.css';
import { BrokerHealthPill, ConversationHeaderAvatar, usePopoverDismiss } from './ConversationHeaderBadges.tsx';
import { ConfirmTrashRunningDialog, useGuardedTrashConversation, type ConfirmTrashRunningDialogProps } from './ConfirmTrashRunningDialog.tsx';
import {
  copyConversationCwdAction,
  copyConversationLinkAction,
  copySubagentLinkAction,
  exportConversationMarkdownAction,
} from './conversationHeaderActions.ts';
import { ConversationRouteBreadcrumbs } from './ConversationRouteBreadcrumbs.tsx';
import { DmNotificationButton, DmNotificationDot, DmNotificationMoreMenuItem, DmNotificationSheetPopover } from './DmNotificationButton.tsx';
import { requestOpenChatFind } from './chatFindBus.ts';
import { LiveRunningTasksHeaderTrigger } from './LiveRunningTasksIndicator.tsx';
import './conversationHeader.css';

export interface ConversationHeaderBarProps {
  conversation: ConversationRecord;
}

const EMPTY_MESSAGES: ChatMessageRecord[] = [];

function HeaderCopySubagentLinkButton({ entry }: { entry: SubagentPaneEntry }) {
  const { t } = useTranslation('chat');
  const [copied, setCopied] = useState(false);
  const handleCopy = () => {
    copySubagentLinkAction(entry, () => {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    });
  };
  return (
    <button
      type="button"
      className="mbot-header-bare-btn"
      aria-label={t('header.copySubagentLink')}
      title={t('header.copySubagentLink')}
      data-testid="header-copy-subagent-link"
      onClick={handleCopy}
    >
      {copied ? <Check size={15} strokeWidth={1.9} aria-hidden="true" /> : <Link2 size={15} strokeWidth={1.85} aria-hidden="true" />}
    </button>
  );
}

function MoreMenuRestoreItem({ conversationId, onClose }: { conversationId: string; onClose: () => void }) {
  const { t } = useTranslation('chat');
  return (
    <button type="button" role="menuitem" className="mbot-header-more-menu__item" data-testid="more-menu-restore" onClick={() => { onClose(); void daemonStore.restoreConversation(conversationId); }}>
      <RotateCcw size={13} aria-hidden="true" /><span>{t('header.restoreFromTrash')}</span>
    </button>
  );
}

function MoreMenuArchiveAndTrashItems({
  conversation, onClose, onTrash, onPermanentDelete,
}: {
  conversation: ConversationRecord; onClose: () => void; onTrash: () => void; onPermanentDelete: () => void;
}) {
  const { t } = useTranslation('chat');
  const archived = Boolean(conversation.archivedAt);
  const trashed = Boolean(conversation.trashedAt);
  if (isSidebarGroupChat(conversation) || isDedicatedPartnerChat(conversation)) {
    return trashed ? <MoreMenuRestoreItem conversationId={conversation.id} onClose={onClose} /> : null;
  }
  return (
    <>
      {trashed ? <MoreMenuRestoreItem conversationId={conversation.id} onClose={onClose} /> : (
        <button type="button" role="menuitem" className="mbot-header-more-menu__item" data-testid="more-menu-archive" onClick={() => { onClose(); void daemonStore.setConversationArchived(conversation.id, !archived); }}>
          {archived ? <ArchiveRestore size={13} aria-hidden="true" /> : <Archive size={13} aria-hidden="true" />}
          <span>{archived ? t('header.unarchive') : t('header.archiveConv')}</span>
        </button>
      )}
      <div className="mbot-header-more-menu__divider" role="separator" />
      {!trashed ? (
        <button type="button" role="menuitem" className="mbot-header-more-menu__item mbot-header-more-menu__item--danger" data-testid="more-menu-trash" onClick={() => { onClose(); onTrash(); }}>
          <Trash2 size={13} aria-hidden="true" /><span>{t('header.moveToTrash')}</span>
        </button>
      ) : (
        <button type="button" role="menuitem" className="mbot-header-more-menu__item mbot-header-more-menu__item--danger" data-testid="more-menu-permanent-delete" onClick={() => { onClose(); onPermanentDelete(); }}>
          <Trash2 size={13} aria-hidden="true" /><span>{t('header.deletePerm')}</span>
        </button>
      )}
    </>
  );
}

function MoreMenuCopyLinkItem({
  conversationId,
  activeSubagentEntry,
  onClose,
}: {
  conversationId: string;
  activeSubagentEntry: SubagentPaneEntry | null;
  onClose: () => void;
}) {
  const { t } = useTranslation('chat');
  if (activeSubagentEntry) {
    return (
      <button
        type="button"
        role="menuitem"
        className="mbot-header-more-menu__item"
        data-testid="more-menu-copy-subagent-link"
        onClick={() => { onClose(); copySubagentLinkAction(activeSubagentEntry); }}
      >
        <Link2 size={13} aria-hidden="true" /><span>{t('header.copySubagentLink')}</span>
      </button>
    );
  }
  return (
    <button
      type="button"
      role="menuitem"
      className="mbot-header-more-menu__item"
      data-testid="more-menu-copy-conv-link"
      onClick={() => { onClose(); copyConversationLinkAction(conversationId); }}
    >
      <Link2 size={13} aria-hidden="true" /><span>{t('header.copyConvLink')}</span>
    </button>
  );
}

function MoreMenuFindInChatItem({
  conversationId,
  onClose,
}: {
  conversationId: string;
  onClose: () => void;
}) {
  const { t } = useTranslation('sidebar');
  return (
    <button
      type="button"
      role="menuitem"
      className="mbot-header-more-menu__item"
      data-testid="more-menu-find-in-chat"
      onClick={() => {
        onClose();
        requestOpenChatFind(toScopeKey(conversationId, null));
      }}
    >
      <Search size={13} aria-hidden="true" /><span>{t('topNav.findInChat')}</span>
    </button>
  );
}

export interface MoreMenuDropdownProps {
  conversation: ConversationRecord;
  activeSubagentEntry: SubagentPaneEntry | null;
  onClose: () => void;
  onOpenGroupSettings?: () => void;
  onOpenDmNotifications?: () => void;
  onRename: () => void;
  onTrash: () => void;
  onPermanentDelete: () => void;
}

function MoreMenuSettingsItems({
  conversation, isGroup, onClose, onOpenGroupSettings, onOpenDmNotifications,
}: {
  conversation: ConversationRecord;
  isGroup: boolean;
  onClose: () => void;
  onOpenGroupSettings?: () => void;
  onOpenDmNotifications?: () => void;
}) {
  const { t } = useTranslation('chat');
  const partnerId = conversation.dedicatedPartnerId?.trim();
  return (
    <>
      {isGroup && onOpenGroupSettings ? (
        <button type="button" role="menuitem" className="mbot-header-more-menu__item" data-testid="more-menu-group-settings" onClick={() => { onClose(); onOpenGroupSettings(); }}>
          <Users size={13} aria-hidden="true" /><span>{t('header.groupSettings')}</span>
        </button>
      ) : null}
      {partnerId ? (
        <button type="button" role="menuitem" className="mbot-header-more-menu__item" data-testid="more-menu-partner-settings" onClick={() => { onClose(); requestPartnerSettingsNavigation(partnerId); }}>
          <SlidersHorizontal size={13} aria-hidden="true" /><span>{t('header.partnerSettingsBtn')}</span>
        </button>
      ) : null}
      <MoreMenuFindInChatItem conversationId={conversation.id} onClose={onClose} />
      {!isGroup && onOpenDmNotifications ? <DmNotificationMoreMenuItem conversation={conversation} onOpen={() => { onClose(); onOpenDmNotifications(); }} /> : null}
    </>
  );
}

export function MoreMenuDropdown({
  conversation, activeSubagentEntry, onClose, onOpenGroupSettings, onOpenDmNotifications, onRename, onTrash, onPermanentDelete,
}: MoreMenuDropdownProps) {
  const { t } = useTranslation('chat');
  const subagentScoped = activeSubagentEntry !== null;
  const isGroup = isSidebarGroupChat(conversation);
  return (
    <div className="mbot-header-more-menu" role="menu" aria-label={t('header.moreMenuAria')}
      data-testid={subagentScoped ? 'more-menu-subagent-scoped' : 'more-menu-conversation-scoped'}>
      <MoreMenuCopyLinkItem conversationId={conversation.id} activeSubagentEntry={activeSubagentEntry} onClose={onClose} />
      {!subagentScoped ? (
        <MoreMenuSettingsItems
          conversation={conversation} isGroup={isGroup} onClose={onClose}
          onOpenGroupSettings={onOpenGroupSettings} onOpenDmNotifications={onOpenDmNotifications}
        />
      ) : null}
      <button type="button" role="menuitem" className="mbot-header-more-menu__item" data-testid="more-menu-export-md" onClick={() => { onClose(); exportConversationMarkdownAction(conversation); }}>
        <Download size={13} aria-hidden="true" /><span>{t('header.exportMarkdown')}</span>
      </button>
      {conversation.cwd ? (
        <button type="button" role="menuitem" className="mbot-header-more-menu__item" data-testid="more-menu-copy-cwd" onClick={() => { onClose(); copyConversationCwdAction(conversation.cwd); }}>
          <Copy size={13} aria-hidden="true" /><span>{t('header.copyCwd')}</span>
        </button>
      ) : null}
      {!subagentScoped ? (
        <>
          <div className="mbot-header-more-menu__divider" role="separator" />
          <button type="button" role="menuitem" className="mbot-header-more-menu__item" data-testid="more-menu-rename" onClick={() => { onClose(); onRename(); }}>
            <Pencil size={13} aria-hidden="true" /><span>{t('header.renameConv')}</span>
          </button>
          <MoreMenuArchiveAndTrashItems conversation={conversation} onClose={onClose} onTrash={onTrash} onPermanentDelete={onPermanentDelete} />
        </>
      ) : null}
    </div>
  );
}

function ConversationHeaderMoreMenu(props: Omit<MoreMenuDropdownProps, 'onClose' | 'onOpenDmNotifications'> & { mobileDm: boolean }) {
  const { t } = useTranslation('chat');
  const { mobileDm, ...menuProps } = props;
  const [panel, setPanel] = useState<'menu' | 'notifications' | null>(null);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const closeMenu = useCallback(() => setPanel(null), []);
  const open = panel !== null;
  usePopoverDismiss(open, wrapRef, closeMenu);

  return (
    <div ref={wrapRef} className="mbot-threads-toggle-wrap">
      <button
        type="button"
        className={`mbot-header-bare-btn${open ? ' mbot-header-bare-btn--active' : ''}`}
        aria-label={t('header.moreOpsAria')}
        aria-haspopup="menu"
        aria-expanded={open}
        data-testid="conversation-more-menu-btn"
        onClick={() => setPanel(open ? null : 'menu')}
      >
        <MoreHorizontal size={16} aria-hidden="true" />
        {mobileDm ? <DmNotificationDot conversation={props.conversation} /> : null}
      </button>
      {panel === 'menu' ? (
        <MoreMenuDropdown {...menuProps} onClose={closeMenu}
          onOpenDmNotifications={mobileDm ? () => setPanel('notifications') : undefined} />
      ) : null}
      {panel === 'notifications' && mobileDm ? (
        <DmNotificationSheetPopover conversation={props.conversation} mobile onClose={closeMenu} />
      ) : null}
    </div>
  );
}

function RightSidebarHeaderToggle({
  conversationId,
  activeThreadId,
}: {
  conversationId: string;
  activeThreadId: string | null;
}) {
  const { t } = useTranslation('chat');
  const hub = useWorkspaceHubStore();
  const scopeKey = toScopeKey(conversationId, activeThreadId);
  const activeTurns = useDaemonStore((s) => s.activeTurnsByScope[scopeKey]);
  const messages = useDaemonStore((s) => s.messagesByScope[scopeKey] ?? EMPTY_MESSAGES);
  const managedRuns = useDaemonStore((s) => s.managedHarnessesByConv[conversationId]);
  const handoffs = useDaemonStore((s) => s.handoffsByConv[conversationId]);
  const resolvedStatuses = useResolvedSubagentStatuses();
  const runningCount = useMemo(
    () => selectConversationRunningCount({
      conversationId,
      threadId: activeThreadId,
      activeTurns,
      messages,
      managedRuns,
      handoffs,
      resolvedStatuses,
    }),
    [conversationId, activeThreadId, activeTurns, messages, managedRuns, handoffs, resolvedStatuses],
  );
  const showDot = runningCount > 0 && !hub.open;
  const openAria = runningCount > 0 ? t('header.expandRightSidebarRunning', { count: runningCount }) : t('header.expandRightSidebar');

  return (
    <button
      type="button"
      className={`mbot-header-bare-btn${hub.open ? ' mbot-header-bare-btn--active' : ''}`}
      aria-label={hub.open ? t('header.collapseRightSidebar') : openAria}
      title={hub.open ? t('header.collapseRightSidebar') : t('header.expandRightSidebar')}
      aria-pressed={hub.open}
      data-testid="right-sidebar-toggle-btn"
      onClick={toggleRightSidebarPanel}
    >
      <PanelRight size={16} strokeWidth={1.85} aria-hidden="true" />
      {showDot ? <span className="mbot-header-sidebar-dot" aria-hidden="true" /> : null}
    </button>
  );
}

function GroupSettingsHeaderButton({ memberCount, active, onOpen }: { memberCount: number; active: boolean; onOpen: () => void }) {
  const { t } = useTranslation('chat');
  const label = t('header.groupSettingsCount', { count: memberCount });
  return (
    <button
      type="button"
      className={`mbot-header-bare-btn${active ? ' mbot-header-bare-btn--active' : ''}`}
      aria-label={label}
      title={label}
      aria-pressed={active}
      data-testid="group-settings-trigger"
      onClick={onOpen}
    >
      <SlidersHorizontal size={15} strokeWidth={1.8} aria-hidden="true" />
    </button>
  );
}

function useActiveSubagentEntry(conversationId: string): SubagentPaneEntry | null {
  const openSubagentPanes = useDaemonStore((s) => s.openSubagentPanes);
  const routeState = useSubagentRouteStore();
  return useMemo(() => {
    if (!isSubagentRouteVisible(openSubagentPanes, routeState, conversationId)) return null;
    const convPanes = openSubagentPanes.filter((p) => p.conversationId === conversationId).sort((a, b) => a.depth - b.depth);
    return convPanes[convPanes.length - 1] ?? null;
  }, [openSubagentPanes, routeState, conversationId]);
}

function SidebarExpandHeaderButton() {
  const { t } = useTranslation('chat');
  const peek = useSidebarPeekContext();
  const storeCollapsed = useDaemonStore((s) => s.sidebarCollapsed);
  const collapsed = peek.hasProvider ? peek.effectiveCollapsed : storeCollapsed;
  if (!collapsed) return null;
  return (
    <button
      type="button"
      className="mbot-header-bare-btn mbot-header-expand-btn"
      aria-label={t('header.expandSidebar')}
      title={t('header.expandSidebar')}
      data-testid="sidebar-expand-btn"
      onMouseEnter={peek.openPeek}
      onMouseLeave={peek.clearHoverLock}
      onClick={peek.handleToggleClick}
    >
      <PanelLeftOpen size={16} strokeWidth={1.85} aria-hidden="true" />
    </button>
  );
}

function isGroupInspectorActive(target: RightInspectorTarget, conversationId: string, isGroup: boolean): boolean {
  return isGroup && target?.kind === 'group-settings' && target.conversationId === conversationId;
}

function HeaderBarDialogs({
  conversation,
  renaming,
  deleting,
  trashDialogProps,
  onCloseRename,
  onCloseDelete,
}: {
  conversation: ConversationRecord;
  renaming: boolean;
  deleting: boolean;
  trashDialogProps: ConfirmTrashRunningDialogProps;
  onCloseRename: () => void;
  onCloseDelete: () => void;
}) {
  return (
    <>
      <ConversationRenameDialog conversation={renaming ? conversation : null} onClose={onCloseRename} />
      <ConversationDeleteDialog conversation={deleting ? conversation : null} onClose={onCloseDelete} />
      <ConfirmTrashRunningDialog {...trashDialogProps} />
    </>
  );
}

function useHeaderBarState(conversation: ConversationRecord) {
  const health = useDaemonStore((s) => s.health);
  const connectionStatus = useDaemonStore((s) => s.connectionStatus);
  const activeThreadId = useDaemonStore((s) => s.activeThreadId);
  const [renaming, setRenaming] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const trashGuard = useGuardedTrashConversation();
  const inspectorTarget = useRightInspectorTarget();
  const { isMobile, openMobileSidebar, hoverOpenMobileSidebar, scheduleCloseMobileSidebar } = useMobileNav();
  const isGroup = isSidebarGroupChat(conversation);
  const groupSettingsActive = isGroupInspectorActive(inspectorTarget, conversation.id, isGroup);
  const activeSubagentEntry = useActiveSubagentEntry(conversation.id);
  const isPaneFocused = useSplitPaneFocus();
  return {
    health, connectionStatus, activeThreadId, renaming, setRenaming, deleting, setDeleting, isPaneFocused,
    mobileDm: isMobile && !isGroup && !activeSubagentEntry, showDesktopDmNotif: !isGroup && !isMobile,
    trashGuard, isMobile, openMobileSidebar, hoverOpenMobileSidebar, scheduleCloseMobileSidebar, isGroup, groupSettingsActive, activeSubagentEntry,
  };
}

export function ConversationHeaderBar({ conversation }: ConversationHeaderBarProps) {
  const { t } = useTranslation('chat');
  const h = useHeaderBarState(conversation);
  return (
    <>
      <header className="mbot-conv-header" data-testid="conversation-header-bar" data-tauri-drag-region="">
        <div className="mbot-conv-header__left">
          {h.isMobile ? (
            <button
              type="button" className="mbot-header-mobile-menu-btn" aria-label={t('header.openSidebarMobile')}
              onPointerEnter={(e) => { if (e.pointerType === 'mouse') h.hoverOpenMobileSidebar?.(false); }}
              onPointerLeave={(e) => { if (e.pointerType === 'mouse') h.scheduleCloseMobileSidebar?.(); }}
              onClick={h.openMobileSidebar}
            >
              <Menu size={17} strokeWidth={1.9} aria-hidden="true" />
            </button>
          ) : (
            <SidebarExpandHeaderButton />
          )}
          <ConversationHeaderAvatar conversation={conversation} />
          <ConversationRouteBreadcrumbs conversation={conversation} />
          {conversation.meta?.ephemeral ? <span className="mbot-header-ephemeral-badge" data-testid="conversation-ephemeral-badge" title={t('header.ephemeralTitle')}>{t('header.ephemeralBadge')}</span> : null}
        </div>
        <div className="mbot-header-drag-spacer" data-tauri-drag-region="" />
        <div className="mbot-conv-header__right">
          {h.isPaneFocused ? (h.isMobile ? <LiveRunningTasksHeaderTrigger conversationId={conversation.id} activeThreadId={h.activeThreadId} compact /> : null) : null}
          <BrokerHealthPill health={h.health} connectionStatus={h.connectionStatus} />
          {h.activeSubagentEntry ? <HeaderCopySubagentLinkButton entry={h.activeSubagentEntry} /> : null}
          {conversation.dedicatedPartnerId ? (
            <button type="button" className="mbot-header-bare-btn" aria-label={t('header.partnerSettingsBtn')} title={t('header.partnerSettingsBtn')} data-testid="dedicated-partner-settings-btn" onClick={() => requestPartnerSettingsNavigation(conversation.dedicatedPartnerId)}>
              <SlidersHorizontal size={15} strokeWidth={1.85} aria-hidden="true" />
            </button>
          ) : null}
          {h.isGroup ? <GroupSettingsHeaderButton memberCount={conversation.members.length} active={h.groupSettingsActive} onOpen={() => openGroupSettingsPane(conversation.id)} /> : null}
          {h.showDesktopDmNotif ? <DmNotificationButton conversation={conversation} /> : null}
          <ConversationHeaderMoreMenu key={`${conversation.id}:${h.mobileDm}`} mobileDm={h.mobileDm}
            conversation={conversation} activeSubagentEntry={h.activeSubagentEntry}
            onOpenGroupSettings={h.isGroup ? () => openGroupSettingsPane(conversation.id) : undefined}
            onRename={() => h.setRenaming(true)} onTrash={() => h.trashGuard.requestTrash(conversation)}
            onPermanentDelete={() => h.setDeleting(true)}
          />
          <RightSidebarHeaderToggle conversationId={conversation.id} activeThreadId={h.activeThreadId} />
        </div>
      </header>
      <HeaderBarDialogs conversation={conversation} renaming={h.renaming} deleting={h.deleting}
        trashDialogProps={h.trashGuard.dialogProps} onCloseRename={() => h.setRenaming(false)} onCloseDelete={() => h.setDeleting(false)}
      />
    </>
  );
}
