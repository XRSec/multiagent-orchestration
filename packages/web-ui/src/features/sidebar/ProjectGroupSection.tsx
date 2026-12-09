/**
 * Purpose: Collapsible Project-Grouped conversations section & Pinned conversations section for SidebarPane (Col 1).
 * Context: Extracted from SidebarPane.tsx to stay <= 500 lines while providing folder headers, live thinking dots, and hover (+) actions.
 * Exports/Usage: Export ProjectGroupsSection, PinnedConversationsSection, and ConversationListProps from './ProjectGroupSection.tsx'.
 * Prerequisites: React 19, lucide-react, ../../store/daemonStore.ts, ./ConversationRow.tsx, ./sidebarProjectGroups.ts.
 */
import { useState } from 'react';
import { ChevronDown, ChevronRight, Clock, Folder, FolderOpen, Pin, Plus, Users } from 'lucide-react';
import { showToast } from '../../components/ui/index.ts';
import { useConversationCompanionPresence } from '../../api/companionClient.ts';
import { daemonStore, useDaemonStore } from '../../store/daemonStore.ts';
import { useResolvedSubagentStatuses, type ResolvedSubagentStatusEntry } from '../../store/subagentResolvedStatusStore.ts';
import {
  toScopeKey,
  type ActivePartnerTurn,
  type ChatMessageRecord,
  type ConversationRecord,
  type ManagedHarnessRunRecord,
  type PermissionTicketRecord,
  type RegisteredPartnerRecord,
  type ScopeKey,
} from '../../types/index.ts';
import {
  exportConversationFromSidebar,
  getConversationLabelColorMeta,
  getConversationMuted,
  type ConversationLabelColor,
} from './conversationRowActions.ts';
import { ConversationRow } from './ConversationRow.tsx';
import { SidebarSubagentTree } from './SidebarSubagentTree.tsx';
import { SidebarViewOptionsMenu } from './SidebarViewOptionsMenu.tsx';
import {
  hasActiveSidebarFilters,
  resetSidebarViewOptions,
  type DiscoveredSidebarProject,
  type SidebarConversationGroup,
  type SidebarDisplayOptions,
  type SidebarTitleDisplay,
  type SidebarViewOptions,
} from './sidebarViewOptions.ts';
import {
  getConversationAttention,
  getConversationPreview,
  getConversationRunningSummary,
} from './sidebarSelectors.ts';
import {
  collectConversationSubagentTree,
  countSubagentNodes,
  hasRunningSubagentNode,
} from './sidebarSubagentTree.ts';
import './sidebarProjectGroups.css';

export interface ConversationListProps {
  pinnedSet: ReadonlySet<string>;
  searchQuery: string;
  partners: readonly RegisteredPartnerRecord[];
  messagesByScope: Record<ScopeKey, ChatMessageRecord[]>;
  activeTurnsByScope: Record<ScopeKey, Record<string, ActivePartnerTurn>>;
  managedHarnessesByConv?: Record<string, ManagedHarnessRunRecord[]>;
  permissionsByConv: Record<string, PermissionTicketRecord[]>;
  effectiveReadSeqByConv: Record<string, number>;
  activeNav: string;
  activeConversationId: string | null;
  display?: SidebarDisplayOptions;
  titleDisplay?: SidebarTitleDisplay;
  knownProjects?: readonly DiscoveredSidebarProject[];
  resolvedStatuses?: ReadonlyMap<string, ResolvedSubagentStatusEntry>;
  onSelect: (id: string) => void;
  onMarkRead: (id: string) => void;
  onRename: (conv: ConversationRecord) => void;
  onTrash?: (conv: ConversationRecord) => void;
  onOpenGroupSettings?: (conversation: ConversationRecord) => void;
  minimalGroupRow?: boolean;
}

function useConversationTreeItemModel(conv: ConversationRecord, props: ConversationListProps) {
  const [expanded, setExpanded] = useState(false);
  const selected = props.activeNav === 'chat' && conv.id === props.activeConversationId;
  const daemonBaseUrl = useDaemonStore((s) => s.daemonBaseUrl);
  const companionSnapshot = useConversationCompanionPresence(conv.id, {
    baseUrl: daemonBaseUrl,
    enabled: selected || expanded,
  });
  const storeResolvedStatuses = useResolvedSubagentStatuses();
  const resolvedStatuses = props.resolvedStatuses ?? storeResolvedStatuses;
  const scopeKey = toScopeKey(conv.id, null);
  const rootMessages = props.messagesByScope[scopeKey];
  const subagentNodes = collectConversationSubagentTree({
    conversationId: conv.id,
    activeTurns: props.activeTurnsByScope[scopeKey],
    messages: rootMessages,
    managedRuns: props.managedHarnessesByConv?.[conv.id],
    companionSnapshot,
    resolvedStatuses,
  });
  const attention = getConversationAttention({
    conversationId: conv.id,
    activeConversationId: props.activeConversationId,
    activeTurnsByScope: props.activeTurnsByScope,
    permissionsByConv: props.permissionsByConv,
    messagesByScope: props.messagesByScope,
    lastReadSeqByConv: props.effectiveReadSeqByConv,
  });
  return {
    expanded,
    setExpanded,
    selected,
    rootMessages,
    subagentNodes,
    totalSubagents: countSubagentNodes(subagentNodes),
    hasRunningSubagents: hasRunningSubagentNode(subagentNodes),
    attention,
  };
}

function buildRowActionHandlers(props: ConversationListProps, rootMessages: readonly ChatMessageRecord[] | undefined) {
  return {
    onTogglePin: (id: string) => daemonStore.togglePinConversation(id),
    onToggleArchive: (c: ConversationRecord) => void daemonStore.setConversationArchived(c.id, !c.archivedAt),
    onDelete: (c: ConversationRecord) => (props.onTrash ? props.onTrash(c) : void daemonStore.trashConversation(c.id)),
    onToggleMuted: (c: ConversationRecord) => {
      const nextMuted = !getConversationMuted(c);
      void daemonStore.updateConversationMeta(c.id, { muted: nextMuted });
      showToast({ kind: 'info', title: nextMuted ? '已开启消息免打扰' : '已取消消息免打扰', detail: c.title });
    },
    onSetLabelColor: (c: ConversationRecord, color: ConversationLabelColor | null) => {
      const meta = getConversationLabelColorMeta(color);
      void daemonStore.updateConversationMeta(c.id, { labelColor: color });
      showToast({ kind: 'info', title: meta ? `已标记「${meta.label}」标签` : '已清除对话标签', detail: c.title });
    },
    onMoveToProject: (c: ConversationRecord, cwd: string) => {
      void daemonStore.moveConversationProject(c.id, cwd);
      showToast({ kind: 'success', title: '已移动对话到项目', detail: cwd });
    },
    onExport: (c: ConversationRecord) =>
      exportConversationFromSidebar({ conversation: c, messages: rootMessages ?? [], partners: props.partners, onNotify: showToast }),
  };
}

function buildConversationRowProps(
  conv: ConversationRecord,
  props: ConversationListProps,
  model: ReturnType<typeof useConversationTreeItemModel>,
  showSubagentTree: boolean,
) {
  const handlers = buildRowActionHandlers(props, model.rootMessages);
  return {
    conversation: conv,
    partners: props.partners,
    rootMessages: model.rootMessages,
    preview: getConversationPreview(conv, props.messagesByScope, props.partners),
    runningSummary: getConversationRunningSummary(conv.id, props.activeTurnsByScope, props.partners),
    attention: model.attention,
    selected: model.selected,
    pinned: props.pinnedSet.has(conv.id),
    subagentCount: showSubagentTree ? model.totalSubagents : 0,
    hasRunningSubagents: showSubagentTree ? model.hasRunningSubagents : false,
    subagentsExpanded: model.expanded,
    showTime: props.display?.showTime ?? true,
    showProgress: props.display?.showProgress ?? true,
    titleDisplay: props.titleDisplay ?? 'title',
    knownProjects: props.knownProjects,
    minimalGroupRow: props.minimalGroupRow,
    onToggleSubagents: showSubagentTree ? () => model.setExpanded((v) => !v) : undefined,
    onSelect: props.onSelect,
    onMarkRead: props.onMarkRead,
    onRename: props.onRename,
    onOpenGroupSettings: props.onOpenGroupSettings,
    ...handlers,
    ...(props.minimalGroupRow ? { onToggleArchive: undefined } : {}),
  };
}

function ConversationTreeItem({ conv, props }: { conv: ConversationRecord; props: ConversationListProps }) {
  const model = useConversationTreeItemModel(conv, props);
  const showSubagentTree = props.display?.showSubagentTree ?? true;
  const rowProps = buildConversationRowProps(conv, props, model, showSubagentTree);
  const showBranch = showSubagentTree && model.expanded && model.subagentNodes.length > 0;
  return (
    <div className="mbot-conv-tree-item">
      <ConversationRow {...rowProps} />
      {showBranch ? (
        <div className="mbot-conv-subagent-branch">
          <SidebarSubagentTree nodes={model.subagentNodes} onSelectConversation={props.onSelect} />
        </div>
      ) : null}
    </div>
  );
}

export function renderConversationRows(convs: readonly ConversationRecord[], props: ConversationListProps) {
  return (
    <div className="mbot-conv-list">
      {convs.map((conv) => (
        <ConversationTreeItem key={conv.id} conv={conv} props={props} />
      ))}
    </div>
  );
}

export function PinnedConversationsSection(props: ConversationListProps & { pinnedConvs: readonly ConversationRecord[] }) {
  if (props.pinnedConvs.length === 0) return null;
  return (
    <section className="mbot-roster-section" aria-label="置顶对话">
      <div className="mbot-section-header mbot-section-header--static">
        <Pin size={11} aria-hidden="true" />
        <span className="mbot-section-header__title">置顶对话</span>
        <span className="mbot-section-header__count">{props.pinnedConvs.length}</span>
      </div>
      {renderConversationRows(props.pinnedConvs, props)}
    </section>
  );
}

function groupHasActiveThinking(
  convs: readonly ConversationRecord[],
  listProps: ConversationListProps,
): boolean {
  return convs.some(
    (c) =>
      getConversationAttention({
        conversationId: c.id,
        activeConversationId: listProps.activeConversationId,
        activeTurnsByScope: listProps.activeTurnsByScope,
        permissionsByConv: listProps.permissionsByConv,
        messagesByScope: listProps.messagesByScope,
        lastReadSeqByConv: listProps.effectiveReadSeqByConv,
      }).isThinking,
  );
}

function GroupHeaderLeadingIcon({ group, isOpen }: { group: SidebarConversationGroup; isOpen: boolean }) {
  if (group.kind === 'status') {
    return <span className={`mbot-status-group-dot mbot-status-group-dot--${group.statusBucket ?? 'idle'}`} aria-hidden="true" />;
  }
  if (group.kind === 'partner') return <Users size={13} className="mbot-project-header__folder" aria-hidden="true" />;
  if (group.kind === 'time') return <Clock size={13} className="mbot-project-header__folder" aria-hidden="true" />;
  const FolderIcon = isOpen ? FolderOpen : Folder;
  return <FolderIcon size={13} className="mbot-project-header__folder" aria-hidden="true" />;
}

function ProjectGroupHeaderRow({
  group,
  isOpen,
  isThinking,
  onToggleCollapse,
  onNewInProject,
}: {
  group: SidebarConversationGroup;
  isOpen: boolean;
  isThinking: boolean;
  onToggleCollapse: () => void;
  onNewInProject: (cwd: string) => void;
}) {
  const ChevronIcon = isOpen ? ChevronDown : ChevronRight;
  const headerTitle = group.kind === 'project' ? (group.cwd || '默认工作区') : group.groupLabel;
  return (
    <div className="mbot-project-header">
      <button type="button" className="mbot-project-header__toggle" aria-expanded={isOpen} title={headerTitle} onClick={onToggleCollapse}>
        <ChevronIcon size={12} className="mbot-project-header__chevron" aria-hidden="true" />
        <GroupHeaderLeadingIcon group={group} isOpen={isOpen} />
        <span className="mbot-project-header__label">{group.groupLabel}</span>
        {isThinking && group.kind !== 'status' ? <span className="mbot-project-header__dot" aria-label="思考中" /> : null}
        <span className="mbot-project-header__count">{group.conversations.length}</span>
      </button>
      {group.kind === 'project' ? (
        <button
          type="button"
          className="mbot-project-header__add"
          aria-label={`在 ${group.groupLabel} 中新建协作`}
          title={`在 ${group.groupLabel} 中新建协作`}
          onClick={() => onNewInProject(group.cwd ?? '')}
        >
          <Plus size={13} aria-hidden="true" />
        </button>
      ) : null}
    </div>
  );
}

function ProjectGroupItem({
  group,
  listProps,
  collapsed,
  onToggleCollapse,
  onNewInProject,
}: {
  group: SidebarConversationGroup;
  listProps: ConversationListProps;
  collapsed: boolean;
  onToggleCollapse: () => void;
  onNewInProject: (cwd: string) => void;
}) {
  if (group.kind === 'none') {
    return <div className="mbot-project-group">{renderConversationRows(group.conversations, listProps)}</div>;
  }
  const isThinking = groupHasActiveThinking(group.conversations, listProps);
  const isOpen = !collapsed;
  const projectDataAttr = group.kind === 'project' ? { 'data-project-key': group.groupKey } : {};
  return (
    <div className="mbot-project-group" data-group-key={group.groupKey} {...projectDataAttr}>
      <ProjectGroupHeaderRow
        group={group} isOpen={isOpen} isThinking={isThinking}
        onToggleCollapse={onToggleCollapse} onNewInProject={onNewInProject}
      />
      {isOpen ? <div className="mbot-project-group__list">{renderConversationRows(group.conversations, listProps)}</div> : null}
    </div>
  );
}

function ProjectGroupsEmptyState({
  searchQuery,
  isFiltered,
  hasPinnedAbove,
  hasGroupChatsAbove,
}: {
  searchQuery: string;
  isFiltered: boolean;
  hasPinnedAbove: boolean;
  hasGroupChatsAbove?: boolean;
}) {
  if (hasGroupChatsAbove) return null;
  if (searchQuery.trim()) return <p className="mbot-quiet-empty">无匹配对话</p>;
  if (isFiltered) {
    return (
      <div className="mbot-empty-filter-wrap">
        <p className="mbot-quiet-empty">当前筛选条件下无对话</p>
        <button type="button" className="mbot-empty-reset-btn" onClick={() => resetSidebarViewOptions()}>
          重置筛选
        </button>
      </div>
    );
  }
  if (hasPinnedAbove) return null;
  return <p className="mbot-quiet-empty">暂无对话，点击上方「新建对话」开始</p>;
}

export function ProjectGroupsSection(
  props: ConversationListProps & {
    groups: readonly SidebarConversationGroup[];
    hasPinnedAbove: boolean;
    hasGroupChatsAbove?: boolean;
    viewOptions: SidebarViewOptions;
    discoveredProjects: readonly DiscoveredSidebarProject[];
    onNewInProject: (cwd: string) => void;
  },
) {
  const [collapsedMap, setCollapsedMap] = useState<Record<string, boolean>>({});
  const totalCount = props.groups.reduce((sum, g) => sum + g.conversations.length, 0);
  const toggleGroup = (key: string) => setCollapsedMap((prev) => ({ ...prev, [key]: !prev[key] }));
  const sectionTitle = props.viewOptions.groupBy === 'project' ? '工作区项目' : '对话列表';
  const isFiltered = hasActiveSidebarFilters(props.viewOptions);

  return (
    <section className="mbot-roster-section" aria-label={sectionTitle}>
      <div className="mbot-section-header mbot-section-header--static">
        <span className="mbot-section-header__title">{sectionTitle}</span>
        <span className="mbot-section-header__count">{totalCount}</span>
        <span className="mbot-section-header__actions">
          <SidebarViewOptionsMenu options={props.viewOptions} discoveredProjects={props.discoveredProjects} />
        </span>
      </div>
      {props.groups.length === 0 ? (
        <ProjectGroupsEmptyState
          searchQuery={props.searchQuery}
          isFiltered={isFiltered}
          hasPinnedAbove={props.hasPinnedAbove}
          hasGroupChatsAbove={props.hasGroupChatsAbove}
        />
      ) : (
        props.groups.map((group) => (
          <ProjectGroupItem
            key={group.groupKey}
            group={group}
            listProps={{ ...props, knownProjects: props.knownProjects ?? props.discoveredProjects }}
            collapsed={Boolean(collapsedMap[group.groupKey]) && !props.searchQuery.trim()}
            onToggleCollapse={() => toggleGroup(group.groupKey)}
            onNewInProject={props.onNewInProject}
          />
        ))
      )}
    </section>
  );
}
