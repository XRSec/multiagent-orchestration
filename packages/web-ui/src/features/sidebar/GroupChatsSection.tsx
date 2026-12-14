/**
 * Purpose: Independent collapsible 「群聊」 section rendered above pinned and project-grouped sessions in SidebarPane.
 * Context: Displays multi-member group chats with collapsed awaiting/running/unread indicators, search auto-expand, and quick create (+).
 * Exports/Usage: Export GroupChatsSection and GroupChatsSectionProps.
 * Prerequisites: React 19, lucide-react, ./ProjectGroupSection.tsx, ./sidebarGroupChats.ts, ./sidebarGroupChats.css.
 */
import { useState } from 'react';
import { ChevronDown, ChevronRight, Globe, Plus, RotateCcw, Users } from 'lucide-react';
import type { ConversationRecord } from '../../types/index.ts';
import { JoinFederatedGroupDialog } from '../federation/JoinFederatedGroupDialog.tsx';
import { openGroupSettingsPane } from '../workspace-hub/index.ts';
import { shouldRenderGroupChatsSection } from './bundledGroupsModel.ts';
import { renderConversationRows, type ConversationListProps } from './ProjectGroupSection.tsx';
import type { CollapsedGroupAttentionSummary } from './sidebarGroupChats.ts';
import {
  DEFAULT_GROUP_CHAT_SORT_BY,
  GROUP_CHAT_SORT_OPTIONS,
  setGroupSortBy,
  sortGroupChats,
  useSidebarSectionSort,
  type GroupChatSortBy,
} from './sidebarSectionSort.ts';
import { SectionSortMenu } from './SectionSortMenu.tsx';
import type { SidebarFilterStatus } from './sidebarViewOptions.ts';
import './sidebarGroupChats.css';

export interface GroupChatsSectionProps extends ConversationListProps {
  groupChats: readonly ConversationRecord[];
  collapsed: boolean;
  attention: CollapsedGroupAttentionSummary;
  filterStatus?: SidebarFilterStatus;
  groupSortBy?: GroupChatSortBy;
  onChangeGroupSortBy?: (sortBy: GroupChatSortBy) => void;
  onToggleCollapsed: (collapsed: boolean) => void;
  onCreateGroup: () => void;
  onRestoreBundledGroups?: () => void;
}

function buildCollapsedStatusLabel(attention: CollapsedGroupAttentionSummary): string {
  const parts: string[] = [];
  if (attention.awaitingCount > 0) parts.push(`${attention.awaitingCount} 项待审批`);
  if (attention.runningCount > 0) parts.push(`${attention.runningCount} 个运行中`);
  if (attention.unreadCount > 0) parts.push(`${attention.unreadCount} 条未读`);
  return parts.join(' · ');
}

function CollapsedGroupStatusBadge({ attention }: { attention: CollapsedGroupAttentionSummary }) {
  const label = buildCollapsedStatusLabel(attention);
  if (!label) return null;
  return (
    <span className="mbot-group-chats-header__status" title={label} aria-label={label}>
      {attention.awaitingCount > 0 ? (
        <span className="mbot-group-chats-header__dot mbot-group-chats-header__dot--awaiting" aria-hidden="true" />
      ) : null}
      {attention.runningCount > 0 ? (
        <span
          className="mbot-group-chats-header__dot mbot-group-chats-header__dot--running mbot-thinking-pulse"
          aria-hidden="true"
        />
      ) : null}
      {attention.unreadCount > 0 ? (
        <span className="mbot-group-chats-header__unread">
          {attention.unreadCount > 99 ? '99+' : attention.unreadCount}
        </span>
      ) : null}
    </span>
  );
}

interface GroupChatsHeaderProps {
  readonly count: number;
  readonly effectiveCollapsed: boolean;
  readonly attention: CollapsedGroupAttentionSummary;
  readonly groupSortBy: GroupChatSortBy;
  readonly onChangeGroupSortBy: (sortBy: GroupChatSortBy) => void;
  readonly onToggle: () => void;
  readonly onCreateGroup: () => void;
  readonly onJoinFederatedGroup: () => void;
  readonly onRestoreBundledGroups?: () => void;
}

function GroupChatsHeaderActions(props: {
  readonly groupSortBy: GroupChatSortBy;
  readonly onChangeGroupSortBy: (sortBy: GroupChatSortBy) => void;
  readonly onCreateGroup: () => void;
  readonly onJoinFederatedGroup: () => void;
  readonly onRestoreBundledGroups?: () => void;
}) {
  return (
    <>
      <SectionSortMenu
        sectionLabel="群聊"
        options={GROUP_CHAT_SORT_OPTIONS}
        value={props.groupSortBy}
        defaultValue={DEFAULT_GROUP_CHAT_SORT_BY}
        onChange={props.onChangeGroupSortBy}
        buttonClassName="mbot-group-chats-header__action"
        testId="group-chats-sort-btn"
      />
      <button type="button" className="mbot-group-chats-header__action mbot-group-chats-header__restore" aria-label="恢复内置群聊" title="恢复内置群聊" data-testid="restore-bundled-groups-btn" onClick={props.onRestoreBundledGroups}>
        <RotateCcw size={13} strokeWidth={1.8} aria-hidden="true" />
      </button>
      <button type="button" className="mbot-group-chats-header__action mbot-group-chats-header__join-fed" aria-label="加入跨机群聊" title="加入跨机群聊" data-testid="join-federated-group-btn" onClick={props.onJoinFederatedGroup}>
        <Globe size={13} strokeWidth={1.8} aria-hidden="true" />
      </button>
      <button type="button" className="mbot-group-chats-header__action mbot-group-chats-header__add" aria-label="新建群聊" title="新建群聊" onClick={props.onCreateGroup}>
        <Plus size={13} strokeWidth={1.8} aria-hidden="true" />
      </button>
    </>
  );
}

function GroupChatsHeader(props: GroupChatsHeaderProps) {
  const ChevronIcon = props.effectiveCollapsed ? ChevronRight : ChevronDown;
  const headerClass = `mbot-group-chats-header${props.count === 0 ? ' mbot-group-chats-header--empty' : ''}`;
  return (
    <div className={headerClass}>
      <button type="button" className="mbot-section-header mbot-group-chats-header__toggle" aria-expanded={!props.effectiveCollapsed} onClick={props.onToggle}>
        <ChevronIcon size={13} strokeWidth={1.8} className="mbot-section-header__chevron" aria-hidden="true" />
        <Users size={13} strokeWidth={1.8} className="mbot-group-chats-header__icon" aria-hidden="true" />
        <span className="mbot-section-header__title">群聊</span>
        <span className="mbot-section-header__count">{props.count}</span>
        {props.effectiveCollapsed ? <CollapsedGroupStatusBadge attention={props.attention} /> : null}
      </button>
      <GroupChatsHeaderActions
        groupSortBy={props.groupSortBy}
        onChangeGroupSortBy={props.onChangeGroupSortBy}
        onCreateGroup={props.onCreateGroup}
        onJoinFederatedGroup={props.onJoinFederatedGroup}
        onRestoreBundledGroups={props.onRestoreBundledGroups}
      />
    </div>
  );
}

function GroupChatsEmptyHint({ onRestore }: { readonly onRestore?: () => void }) {
  return (
    <div className="mbot-group-chats-empty" data-testid="group-chats-empty-hint">
      <span className="mbot-group-chats-empty__text">暂无群聊</span>
      <button
        type="button"
        className="mbot-group-chats-empty__restore"
        data-testid="empty-restore-bundled-groups-btn"
        onClick={onRestore}
      >
        <RotateCcw size={12} aria-hidden="true" />
        <span>恢复内置群聊</span>
      </button>
    </div>
  );
}

export function GroupChatsSection(props: GroupChatsSectionProps) {
  const sectionSort = useSidebarSectionSort();
  const [joinDialogOpen, setJoinDialogOpen] = useState(false);
  const { groupChats, collapsed, attention, filterStatus = 'all', groupSortBy, onChangeGroupSortBy, onToggleCollapsed, onCreateGroup, onRestoreBundledGroups, ...listProps } = props;
  if (!shouldRenderGroupChatsSection({ groupCount: groupChats.length, filterStatus, searchQuery: listProps.searchQuery })) {
    return null;
  }

  const activeSortBy = groupSortBy ?? sectionSort.groupSortBy;
  const handleSortChange = onChangeGroupSortBy ?? setGroupSortBy;
  const sortedChats = sortGroupChats(groupChats, activeSortBy, {
    pinnedIds: listProps.pinnedSet,
    activeConversationId: listProps.activeConversationId,
    activeTurnsByScope: listProps.activeTurnsByScope,
    managedHarnessesByConv: listProps.managedHarnessesByConv,
    permissionsByConv: listProps.permissionsByConv,
    messagesByScope: listProps.messagesByScope,
    lastReadSeqByConv: listProps.effectiveReadSeqByConv,
    resolvedStatuses: listProps.resolvedStatuses,
  });
  const effectiveCollapsed = collapsed && listProps.searchQuery.trim().length === 0;

  return (
    <section className="mbot-roster-section mbot-group-chats-section" aria-label="群聊">
      <GroupChatsHeader
        count={sortedChats.length}
        effectiveCollapsed={effectiveCollapsed}
        attention={attention}
        groupSortBy={activeSortBy}
        onChangeGroupSortBy={handleSortChange}
        onToggle={() => onToggleCollapsed(!collapsed)}
        onCreateGroup={onCreateGroup}
        onJoinFederatedGroup={() => setJoinDialogOpen(true)}
        onRestoreBundledGroups={onRestoreBundledGroups}
      />
      {!effectiveCollapsed ? (
        sortedChats.length === 0 ? (
          <GroupChatsEmptyHint onRestore={onRestoreBundledGroups} />
        ) : (
          renderConversationRows(sortedChats, {
            ...listProps,
            minimalGroupRow: true,
            onOpenGroupSettings: (conv) => openGroupSettingsPane(conv.id),
          })
        )
      ) : null}
      <JoinFederatedGroupDialog open={joinDialogOpen} onClose={() => setJoinDialogOpen(false)} />
    </section>
  );
}
