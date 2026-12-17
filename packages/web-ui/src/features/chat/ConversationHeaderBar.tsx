/**
 * Purpose: Decluttered 46px ConversationHeaderBar with T3 route breadcrumbs, Broker alert, More menu, and Cindy PanelRight toggle.
 * Context: Rendered at the top of ChatTimelinePane when an active conversation is selected.
 * Exports/Usage: Export ConversationHeaderBar and ConversationHeaderBarProps from './ConversationHeaderBar.tsx'.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ../../store/daemonStore.ts, ../workspace-hub/index.ts.
 */
import { useCallback, useMemo, useRef, useState } from 'react';
import {
  Archive, ArchiveRestore, Check, Copy, Download, Link2, Menu,
  MoreHorizontal, PanelLeftOpen, PanelRight, Pencil, RotateCcw,
  SlidersHorizontal, Trash2, Users,
} from 'lucide-react';
import { requestPartnerSettingsNavigation } from '../partners/partnerNavTarget.ts';
import { showToast } from '../../components/ui/index.ts';
import { copyTextToClipboard } from '../../utils/clipboard.ts';
import { buildMbotChatProtocolUrl } from '../../utils/mbotProtocol.ts';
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
import { useMobileNav } from '../sidebar/mobileNavContext.ts';
import { useSidebarPeekContext } from '../sidebar/useSidebarPeek.ts';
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
import { ConversationRouteBreadcrumbs } from './ConversationRouteBreadcrumbs.tsx';
import { DmNotificationButton } from './DmNotificationButton.tsx';
import {
  buildConversationExportFilename,
  copyMarkdownToClipboard,
  downloadMarkdownFile,
  formatConversationMarkdown,
} from './conversationExport.ts';
import './conversationHeader.css';

export interface ConversationHeaderBarProps {
  conversation: ConversationRecord;
}

const EMPTY_MESSAGES: ChatMessageRecord[] = [];

function exportConversationMarkdownAction(conversation: ConversationRecord): void {
  const state = daemonStore.getState();
  const scopeKey = toScopeKey(conversation.id, state.activeThreadId);
  const messages = state.messagesByScope[scopeKey] ?? EMPTY_MESSAGES;
  const md = formatConversationMarkdown({ conversation, messages, partners: state.partners });
  downloadMarkdownFile(buildConversationExportFilename(conversation.title, conversation.id), md);
  void copyMarkdownToClipboard(md);
  showToast({ kind: 'success', title: '已导出并复制 Markdown' });
}

function copyConversationCwdAction(cwd: string): void {
  if (!cwd) return;
  void copyTextToClipboard(cwd).then((ok) => {
    if (ok) showToast({ kind: 'success', title: '已复制工作目录' });
  });
}

function buildEntrySubagentDeepLink(entry: SubagentPaneEntry): string {
  const leafToolCallId = entry.pathToolCallIds[entry.pathToolCallIds.length - 1] ?? entry.rootToolCallId;
  return buildMbotChatProtocolUrl({
    conversationId: entry.conversationId,
    threadId: entry.threadId,
    subagentToolCallId: leafToolCallId,
    managedRunId: entry.managedRunId,
    isCompanion: entry.kind === 'companion',
    kind: entry.kind,
  });
}

function copySubagentLinkAction(entry: SubagentPaneEntry, onSuccess?: () => void): void {
  void copyTextToClipboard(buildEntrySubagentDeepLink(entry)).then((ok) => {
    if (!ok) return;
    showToast({ kind: 'success', title: '已复制 mbot:// 链接' });
    onSuccess?.();
  });
}

function copyConversationLinkAction(conversationId: string): void {
  void copyTextToClipboard(buildMbotChatProtocolUrl({ conversationId })).then((ok) => {
    if (ok) showToast({ kind: 'success', title: '已复制 mbot:// 链接' });
  });
}

function HeaderCopySubagentLinkButton({ entry }: { entry: SubagentPaneEntry }) {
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
      aria-label="复制子会话链接"
      title="复制子会话链接"
      data-testid="header-copy-subagent-link"
      onClick={handleCopy}
    >
      {copied ? <Check size={15} strokeWidth={1.9} aria-hidden="true" /> : <Link2 size={15} strokeWidth={1.85} aria-hidden="true" />}
    </button>
  );
}

function MoreMenuArchiveAndTrashItems({
  conversation,
  onClose,
  onTrash,
  onPermanentDelete,
}: {
  conversation: ConversationRecord;
  onClose: () => void;
  onTrash: () => void;
  onPermanentDelete: () => void;
}) {
  const archived = Boolean(conversation.archivedAt);
  const trashed = Boolean(conversation.trashedAt);
  const isGroup = isSidebarGroupChat(conversation);

  return (
    <>
      {trashed ? (
        <button type="button" role="menuitem" className="mbot-header-more-menu__item" data-testid="more-menu-restore" onClick={() => { onClose(); void daemonStore.restoreConversation(conversation.id); }}>
          <RotateCcw size={13} aria-hidden="true" /><span>从垃圾篓还原</span>
        </button>
      ) : (
        <button type="button" role="menuitem" className="mbot-header-more-menu__item" data-testid="more-menu-archive" onClick={() => { onClose(); void daemonStore.setConversationArchived(conversation.id, !archived); }}>
          {archived ? <ArchiveRestore size={13} aria-hidden="true" /> : <Archive size={13} aria-hidden="true" />}
          <span>{archived ? '取消归档' : isGroup ? '归档群聊' : '归档对话'}</span>
        </button>
      )}
      <div className="mbot-header-more-menu__divider" role="separator" />
      {!trashed ? (
        <button type="button" role="menuitem" className="mbot-header-more-menu__item mbot-header-more-menu__item--danger" data-testid="more-menu-trash" onClick={() => { onClose(); onTrash(); }}>
          <Trash2 size={13} aria-hidden="true" /><span>移入垃圾篓</span>
        </button>
      ) : null}
      {isGroup || trashed ? (
        <button type="button" role="menuitem" className="mbot-header-more-menu__item mbot-header-more-menu__item--danger" data-testid="more-menu-permanent-delete" onClick={() => { onClose(); onPermanentDelete(); }}>
          <Trash2 size={13} aria-hidden="true" /><span>{isGroup ? '彻底删除群聊' : '彻底删除'}</span>
        </button>
      ) : null}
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
  if (activeSubagentEntry) {
    return (
      <button
        type="button"
        role="menuitem"
        className="mbot-header-more-menu__item"
        data-testid="more-menu-copy-subagent-link"
        onClick={() => { onClose(); copySubagentLinkAction(activeSubagentEntry); }}
      >
        <Link2 size={13} aria-hidden="true" /><span>复制子会话链接</span>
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
      <Link2 size={13} aria-hidden="true" /><span>复制对话链接</span>
    </button>
  );
}

export interface MoreMenuDropdownProps {
  conversation: ConversationRecord;
  activeSubagentEntry: SubagentPaneEntry | null;
  onClose: () => void;
  onOpenGroupSettings?: () => void;
  onRename: () => void;
  onTrash: () => void;
  onPermanentDelete: () => void;
}

export function MoreMenuDropdown({
  conversation,
  activeSubagentEntry,
  onClose,
  onOpenGroupSettings,
  onRename,
  onTrash,
  onPermanentDelete,
}: MoreMenuDropdownProps) {
  const subagentScoped = activeSubagentEntry !== null;
  return (
    <div
      className="mbot-header-more-menu"
      role="menu"
      aria-label="对话管理菜单"
      data-testid={subagentScoped ? 'more-menu-subagent-scoped' : 'more-menu-conversation-scoped'}
    >
      <MoreMenuCopyLinkItem conversationId={conversation.id} activeSubagentEntry={activeSubagentEntry} onClose={onClose} />
      {!subagentScoped && isSidebarGroupChat(conversation) && onOpenGroupSettings ? (
        <button type="button" role="menuitem" className="mbot-header-more-menu__item" data-testid="more-menu-group-settings" onClick={() => { onClose(); onOpenGroupSettings(); }}>
          <Users size={13} aria-hidden="true" /><span>群聊设置</span>
        </button>
      ) : null}
      <button type="button" role="menuitem" className="mbot-header-more-menu__item" data-testid="more-menu-export-md" onClick={() => { onClose(); exportConversationMarkdownAction(conversation); }}>
        <Download size={13} aria-hidden="true" /><span>导出 Markdown</span>
      </button>
      {conversation.cwd ? (
        <button type="button" role="menuitem" className="mbot-header-more-menu__item" data-testid="more-menu-copy-cwd" onClick={() => { onClose(); copyConversationCwdAction(conversation.cwd); }}>
          <Copy size={13} aria-hidden="true" /><span>复制工作目录</span>
        </button>
      ) : null}
      {!subagentScoped ? (
        <>
          <div className="mbot-header-more-menu__divider" role="separator" />
          <button type="button" role="menuitem" className="mbot-header-more-menu__item" data-testid="more-menu-rename" onClick={() => { onClose(); onRename(); }}>
            <Pencil size={13} aria-hidden="true" /><span>重命名对话</span>
          </button>
          <MoreMenuArchiveAndTrashItems conversation={conversation} onClose={onClose} onTrash={onTrash} onPermanentDelete={onPermanentDelete} />
        </>
      ) : null}
    </div>
  );
}

function ConversationHeaderMoreMenu({
  conversation,
  activeSubagentEntry,
  onOpenGroupSettings,
  onRename,
  onTrash,
  onPermanentDelete,
}: {
  conversation: ConversationRecord;
  activeSubagentEntry: SubagentPaneEntry | null;
  onOpenGroupSettings?: () => void;
  onRename: () => void;
  onTrash: () => void;
  onPermanentDelete: () => void;
}) {
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const closeMenu = useCallback(() => setOpen(false), []);
  usePopoverDismiss(open, wrapRef, closeMenu);

  return (
    <div ref={wrapRef} className="mbot-threads-toggle-wrap">
      <button
        type="button"
        className={`mbot-header-bare-btn${open ? ' mbot-header-bare-btn--active' : ''}`}
        aria-label="更多对话操作"
        aria-haspopup="menu"
        aria-expanded={open}
        data-testid="conversation-more-menu-btn"
        onClick={() => setOpen((v) => !v)}
      >
        <MoreHorizontal size={16} aria-hidden="true" />
      </button>
      {open ? (
        <MoreMenuDropdown
          conversation={conversation}
          activeSubagentEntry={activeSubagentEntry}
          onClose={closeMenu}
          onOpenGroupSettings={onOpenGroupSettings}
          onRename={onRename}
          onTrash={onTrash}
          onPermanentDelete={onPermanentDelete}
        />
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

  return (
    <button
      type="button"
      className={`mbot-header-bare-btn${hub.open ? ' mbot-header-bare-btn--active' : ''}`}
      aria-label={hub.open ? '收起右侧栏' : runningCount > 0 ? `展开右侧栏 (${runningCount} 个后台任务运行中)` : '展开右侧栏'}
      title={hub.open ? '收起右侧栏' : '展开右侧栏'}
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
  const label = `群聊设置 (${memberCount} 位成员)`;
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
  const peek = useSidebarPeekContext();
  const storeCollapsed = useDaemonStore((s) => s.sidebarCollapsed);
  const collapsed = peek.hasProvider ? peek.effectiveCollapsed : storeCollapsed;
  if (!collapsed) return null;
  return (
    <button
      type="button"
      className="mbot-header-bare-btn mbot-header-expand-btn"
      aria-label="展开侧栏 (⌘\)"
      title="展开侧栏 (⌘\)"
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
  return {
    health, connectionStatus, activeThreadId, renaming, setRenaming, deleting, setDeleting,
    trashGuard, isMobile, openMobileSidebar, hoverOpenMobileSidebar, scheduleCloseMobileSidebar, isGroup, groupSettingsActive, activeSubagentEntry,
  };
}

export function ConversationHeaderBar({ conversation }: ConversationHeaderBarProps) {
  const h = useHeaderBarState(conversation);
  return (
    <>
      <header className="mbot-conv-header" data-testid="conversation-header-bar" data-tauri-drag-region="">
        <div className="mbot-conv-header__left">
          {h.isMobile ? (
            <button
              type="button" className="mbot-header-mobile-menu-btn" aria-label="打开侧边栏"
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
          {conversation.meta?.ephemeral ? <span className="mbot-header-ephemeral-badge" data-testid="conversation-ephemeral-badge" title="临时会话 · 不计入记忆整理，仍享伴生与蒸馏">临时</span> : null}
        </div>
        <div className="mbot-header-drag-spacer" data-tauri-drag-region="" />
        <div className="mbot-conv-header__right">
          <BrokerHealthPill health={h.health} connectionStatus={h.connectionStatus} />
          {h.activeSubagentEntry ? <HeaderCopySubagentLinkButton entry={h.activeSubagentEntry} /> : null}
          {conversation.dedicatedPartnerId ? (
            <button type="button" className="mbot-header-bare-btn" aria-label="配置当前伙伴" title="配置当前伙伴" data-testid="dedicated-partner-settings-btn" onClick={() => requestPartnerSettingsNavigation(conversation.dedicatedPartnerId)}>
              <SlidersHorizontal size={15} strokeWidth={1.85} aria-hidden="true" />
            </button>
          ) : null}
          {h.isGroup ? <GroupSettingsHeaderButton memberCount={conversation.members.length} active={h.groupSettingsActive} onOpen={() => openGroupSettingsPane(conversation.id)} /> : null}
          {!h.isGroup ? <DmNotificationButton conversation={conversation} /> : null}
          <ConversationHeaderMoreMenu
            conversation={conversation} activeSubagentEntry={h.activeSubagentEntry}
            onOpenGroupSettings={h.isGroup ? () => openGroupSettingsPane(conversation.id) : undefined}
            onRename={() => h.setRenaming(true)} onTrash={() => h.trashGuard.requestTrash(conversation)}
            onPermanentDelete={() => h.setDeleting(true)}
          />
          <RightSidebarHeaderToggle conversationId={conversation.id} activeThreadId={h.activeThreadId} />
        </div>
      </header>
      <HeaderBarDialogs
        conversation={conversation} renaming={h.renaming} deleting={h.deleting}
        trashDialogProps={h.trashGuard.dialogProps} onCloseRename={() => h.setRenaming(false)} onCloseDelete={() => h.setDeleting(false)}
      />
    </>
  );
}
