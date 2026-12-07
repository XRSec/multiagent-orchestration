/**
 * Purpose: Decluttered 46px ConversationHeaderBar with T3 route breadcrumbs, Broker alert, More menu, and Cindy PanelRight toggle.
 * Context: Rendered at the top of ChatTimelinePane when an active conversation is selected.
 * Exports/Usage: Export ConversationHeaderBar and ConversationHeaderBarProps from './ConversationHeaderBar.tsx'.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ../../store/daemonStore.ts, ../workspace-hub/index.ts.
 */
import { useMemo, useRef, useState } from 'react';
import {
  Archive,
  ArchiveRestore,
  Copy,
  Download,
  Menu,
  MoreHorizontal,
  PanelRight,
  Pencil,
  RotateCcw,
  SlidersHorizontal,
  Trash2,
} from 'lucide-react';
import { requestPartnerSettingsNavigation } from '../partners/partnerNavTarget.ts';
import { showToast } from '../../components/ui/index.ts';
import { copyTextToClipboard } from '../../utils/clipboard.ts';
import { daemonStore, useDaemonStore } from '../../store/daemonStore.ts';
import { toScopeKey, type ChatMessageRecord, type ConversationRecord } from '../../types/index.ts';
import { ConversationDeleteDialog, ConversationRenameDialog } from '../sidebar/index.ts';
import { useMobileNav } from '../sidebar/mobileNavContext.ts';
import {
  collectConversationBackgroundTasks,
  countRunningBackgroundTasks,
  toggleRightSidebarPanel,
  useWorkspaceHubStore,
} from '../workspace-hub/index.ts';
import '../workspace-hub/workspaceHub.css';
import { BrokerHealthPill, usePopoverDismiss } from './ConversationHeaderBadges.tsx';
import { ConversationRouteBreadcrumbs } from './ConversationRouteBreadcrumbs.tsx';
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

function MoreMenuArchiveAndTrashItems({
  conversation,
  onClose,
  onPermanentDelete,
}: {
  conversation: ConversationRecord;
  onClose: () => void;
  onPermanentDelete: () => void;
}) {
  const archived = Boolean(conversation.archivedAt);
  const trashed = Boolean(conversation.trashedAt);

  return (
    <>
      {trashed ? (
        <button type="button" role="menuitem" className="mbot-header-more-menu__item" onClick={() => { onClose(); void daemonStore.restoreConversation(conversation.id); }}>
          <RotateCcw size={13} aria-hidden="true" /><span>从垃圾篓还原</span>
        </button>
      ) : (
        <button type="button" role="menuitem" className="mbot-header-more-menu__item" onClick={() => { onClose(); void daemonStore.setConversationArchived(conversation.id, !archived); }}>
          {archived ? <ArchiveRestore size={13} aria-hidden="true" /> : <Archive size={13} aria-hidden="true" />}
          <span>{archived ? '取消归档' : '归档对话'}</span>
        </button>
      )}
      <div className="mbot-header-more-menu__divider" role="separator" />
      {trashed ? (
        <button type="button" role="menuitem" className="mbot-header-more-menu__item mbot-header-more-menu__item--danger" onClick={() => { onClose(); onPermanentDelete(); }}>
          <Trash2 size={13} aria-hidden="true" /><span>彻底删除</span>
        </button>
      ) : (
        <button type="button" role="menuitem" className="mbot-header-more-menu__item mbot-header-more-menu__item--danger" onClick={() => { onClose(); void daemonStore.trashConversation(conversation.id); }}>
          <Trash2 size={13} aria-hidden="true" /><span>移入垃圾篓</span>
        </button>
      )}
    </>
  );
}

function MoreMenuDropdown({
  conversation,
  onClose,
  onRename,
  onPermanentDelete,
}: {
  conversation: ConversationRecord;
  onClose: () => void;
  onRename: () => void;
  onPermanentDelete: () => void;
}) {
  return (
    <div className="mbot-header-more-menu" role="menu" aria-label="对话管理菜单">
      <button type="button" role="menuitem" className="mbot-header-more-menu__item" onClick={() => { onClose(); exportConversationMarkdownAction(conversation); }}>
        <Download size={13} aria-hidden="true" /><span>导出 Markdown</span>
      </button>
      {conversation.cwd ? (
        <button type="button" role="menuitem" className="mbot-header-more-menu__item" onClick={() => { onClose(); copyConversationCwdAction(conversation.cwd); }}>
          <Copy size={13} aria-hidden="true" /><span>复制工作目录</span>
        </button>
      ) : null}
      <div className="mbot-header-more-menu__divider" role="separator" />
      <button type="button" role="menuitem" className="mbot-header-more-menu__item" onClick={() => { onClose(); onRename(); }}>
        <Pencil size={13} aria-hidden="true" /><span>重命名对话</span>
      </button>
      <MoreMenuArchiveAndTrashItems conversation={conversation} onClose={onClose} onPermanentDelete={onPermanentDelete} />
    </div>
  );
}

function ConversationHeaderMoreMenu({
  conversation,
  onRename,
  onPermanentDelete,
}: {
  conversation: ConversationRecord;
  onRename: () => void;
  onPermanentDelete: () => void;
}) {
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  usePopoverDismiss(open, wrapRef, () => setOpen(false));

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
          onClose={() => setOpen(false)}
          onRename={onRename}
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
  const runningCount = useMemo(
    () => countRunningBackgroundTasks(collectConversationBackgroundTasks({ conversationId, threadId: activeThreadId, activeTurns, messages, managedRuns, handoffs })),
    [conversationId, activeThreadId, activeTurns, messages, managedRuns, handoffs],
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

export function ConversationHeaderBar({ conversation }: ConversationHeaderBarProps) {
  const health = useDaemonStore((s) => s.health);
  const connectionStatus = useDaemonStore((s) => s.connectionStatus);
  const activeThreadId = useDaemonStore((s) => s.activeThreadId);
  const [renaming, setRenaming] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const { isMobile, openMobileSidebar } = useMobileNav();

  return (
    <>
      <header className="mbot-conv-header" data-testid="conversation-header-bar">
        <div className="mbot-conv-header__left">
          {isMobile ? (
            <button type="button" className="mbot-header-mobile-menu-btn" aria-label="打开侧边栏" onClick={openMobileSidebar}>
              <Menu size={17} strokeWidth={1.9} aria-hidden="true" />
            </button>
          ) : null}
          <ConversationRouteBreadcrumbs conversation={conversation} />
        </div>
        <div className="mbot-conv-header__right">
          <BrokerHealthPill health={health} connectionStatus={connectionStatus} />
          {conversation.dedicatedPartnerId ? (
            <button
              type="button"
              className="mbot-header-bare-btn"
              aria-label="配置当前伙伴"
              title="配置当前伙伴"
              data-testid="dedicated-partner-settings-btn"
              onClick={() => requestPartnerSettingsNavigation(conversation.dedicatedPartnerId)}
            >
              <SlidersHorizontal size={15} strokeWidth={1.85} aria-hidden="true" />
            </button>
          ) : null}
          <ConversationHeaderMoreMenu conversation={conversation} onRename={() => setRenaming(true)} onPermanentDelete={() => setDeleting(true)} />
          <RightSidebarHeaderToggle conversationId={conversation.id} activeThreadId={activeThreadId} />
        </div>
      </header>
      <ConversationRenameDialog conversation={renaming ? conversation : null} onClose={() => setRenaming(false)} />
      <ConversationDeleteDialog conversation={deleting ? conversation : null} onClose={() => setDeleting(false)} />
    </>
  );
}
