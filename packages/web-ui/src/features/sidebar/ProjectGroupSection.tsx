/**
 * Purpose: Collapsible Project-Grouped conversations section & Pinned conversations section for SidebarPane (Col 1).
 * Context: Integrates first-class ProjectAvatar, ⋯ context menu, 1-Project-to-N-Worktree subtree, and Project modals without bloating SidebarPane.tsx.
 * Exports/Usage: Export ProjectGroupsSection, PinnedConversationsSection, and ConversationListProps from './ProjectGroupSection.tsx'.
 * Prerequisites: React 19, lucide-react, ../../store/daemonStore.ts, ../projects/index.ts, ./ConversationRow.tsx, ./sidebarViewGrouping.ts.
 */
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { EyeOff, FolderPlus, GitBranch, MoreHorizontal, Pin, Plus, Settings2, Trash2 } from 'lucide-react';
import { i18n } from '../../i18n/index.ts';
import type { ProjectSummary } from '../../api/projectsClient.ts';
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
  CreateWorktreeDialog,
  ProjectDeleteDialog,
  ProjectEditorDialog,
  ProjectWorktreeSubtree,
  buildDiscoveredProjectSummary,
  projectStore,
  startChatPinnedToWorktree,
  useProjectStore,
  type ProjectStoreState,
} from '../projects/index.ts';
import {
  exportConversationFromSidebar,
  getConversationLabelColorMeta,
  getConversationMuted,
  type ConversationLabelColor,
} from './conversationRowActions.ts';
import { ConversationRow } from './ConversationRow.tsx';
import { ProjectGroupHeaderRow } from './ProjectHeaderInlineRename.tsx';
import { SidebarSubagentTree } from './SidebarSubagentTree.tsx';
import { SidebarViewOptionsMenu } from './SidebarViewOptionsMenu.tsx';
import { mergeSidebarGroupsWithProjects } from './sidebarViewGrouping.ts';
import {
  hasActiveSidebarFilters,
  resetSidebarViewOptions,
  updateSidebarViewOptions,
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
    expanded, setExpanded, selected, rootMessages, subagentNodes,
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
      showToast({ kind: 'info', title: i18n.t(nextMuted ? 'sidebar:projects.mutedToast' : 'sidebar:projects.unmutedToast'), detail: c.title });
    },
    onSetLabelColor: (c: ConversationRecord, color: ConversationLabelColor | null) => {
      const meta = getConversationLabelColorMeta(color);
      void daemonStore.updateConversationMeta(c.id, { labelColor: color });
      showToast({ kind: 'info', title: meta ? i18n.t('sidebar:rowActions.labeledToast', { label: meta.label }) : i18n.t('sidebar:rowActions.clearedLabelToast'), detail: c.title });
    },
    onMoveToProject: (c: ConversationRecord, cwd: string) => {
      void daemonStore.moveConversationProject(c.id, cwd);
      showToast({ kind: 'success', title: i18n.t('sidebar:projects.movedToast'), detail: cwd });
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
    conversation: conv, partners: props.partners, rootMessages: model.rootMessages,
    preview: getConversationPreview(conv, props.messagesByScope, props.partners),
    runningSummary: getConversationRunningSummary(conv.id, props.activeTurnsByScope, props.partners),
    attention: model.attention, selected: model.selected, pinned: props.pinnedSet.has(conv.id),
    subagentCount: showSubagentTree ? model.totalSubagents : 0,
    hasRunningSubagents: showSubagentTree ? model.hasRunningSubagents : false,
    subagentsExpanded: model.expanded,
    showTime: props.display?.showTime ?? true,
    showProgress: props.display?.showProgress ?? true,
    titleDisplay: props.titleDisplay ?? 'title',
    knownProjects: props.knownProjects,
    minimalGroupRow: props.minimalGroupRow,
    onToggleSubagents: showSubagentTree ? () => model.setExpanded((v) => !v) : undefined,
    onSelect: props.onSelect, onMarkRead: props.onMarkRead, onRename: props.onRename,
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
      {convs.map((conv) => <ConversationTreeItem key={conv.id} conv={conv} props={props} />)}
    </div>
  );
}

export function PinnedConversationsSection(props: ConversationListProps & { pinnedConvs: readonly ConversationRecord[] }) {
  const { t } = useTranslation('sidebar');
  if (props.pinnedConvs.length === 0) return null;
  return (
    <section className="mbot-roster-section" aria-label={t('projects.pinnedSectionTitle')}>
      <div className="mbot-section-header mbot-section-header--static">
        <Pin size={11} aria-hidden="true" />
        <span className="mbot-section-header__title">{t('projects.pinnedSectionTitle')}</span>
        <span className="mbot-section-header__count">{props.pinnedConvs.length}</span>
      </div>
      {renderConversationRows(props.pinnedConvs, props)}
    </section>
  );
}

function groupHasActiveThinking(convs: readonly ConversationRecord[], listProps: ConversationListProps): boolean {
  return convs.some(
    (c) =>
      getConversationAttention({
        conversationId: c.id, activeConversationId: listProps.activeConversationId,
        activeTurnsByScope: listProps.activeTurnsByScope, permissionsByConv: listProps.permissionsByConv,
        messagesByScope: listProps.messagesByScope, lastReadSeqByConv: listProps.effectiveReadSeqByConv,
      }).isThinking,
  );
}

function ProjectHeaderMenuDropdown({
  group, targetProject, viewOptions, onCloseMenu,
}: {
  readonly group: SidebarConversationGroup; readonly targetProject: ProjectSummary;
  readonly viewOptions: SidebarViewOptions; readonly onCloseMenu: () => void;
}) {
  const { t } = useTranslation('sidebar');
  return (
    <div className="mbot-project-menu" role="menu" data-testid="project-header-menu">
      <button type="button" role="menuitem" className="mbot-project-menu__item" onClick={() => { onCloseMenu(); projectStore.openEditModal(targetProject); }}>
        <Settings2 size={12} aria-hidden="true" /><span>{t('projects.projectSettings')}</span>
      </button>
      <button type="button" role="menuitem" className="mbot-project-menu__item" onClick={() => { onCloseMenu(); projectStore.openWorktreeModal(targetProject); }}>
        <GitBranch size={12} aria-hidden="true" /><span>{t('projects.newWorktree')}</span>
      </button>
      {targetProject.registered ? (
        <button type="button" role="menuitem" className="mbot-project-menu__item mbot-project-menu__item--danger" onClick={() => { onCloseMenu(); projectStore.openDeleteModal(targetProject); }}>
          <Trash2 size={12} aria-hidden="true" /><span>{t('projects.removeProject')}</span>
        </button>
      ) : (
        <button type="button" role="menuitem" className="mbot-project-menu__item" onClick={() => { onCloseMenu(); updateSidebarViewOptions({ hiddenProjectKeys: [...viewOptions.hiddenProjectKeys, group.groupKey] }); }}>
          <EyeOff size={12} aria-hidden="true" /><span>{t('projects.hideFromSidebar')}</span>
        </button>
      )}
    </div>
  );
}

function ProjectHeaderActionsMenu({
  group, menuOpen, viewOptions, onCloseMenu, onToggleMenu, onNewInProject,
}: {
  readonly group: SidebarConversationGroup; readonly menuOpen: boolean; readonly viewOptions: SidebarViewOptions;
  readonly onCloseMenu: () => void; readonly onToggleMenu: () => void; readonly onNewInProject: (cwd: string) => void;
}) {
  const { t } = useTranslation('sidebar');
  const targetProject = group.project ?? buildDiscoveredProjectSummary({
    rootPath: group.cwd || '.', name: group.groupLabel, updatedAt: group.latestUpdatedAt, conversationCount: group.conversations.length,
  });
  const canManage = Boolean(group.cwd && group.cwd !== '.' && group.cwd !== 'default');
  return (
    <div className="mbot-project-header__actions">
      <button type="button" className="mbot-project-header__add" aria-label={t('projects.newCollabInProject', { name: group.groupLabel })} title={t('projects.newCollabInProject', { name: group.groupLabel })} onClick={() => onNewInProject(group.cwd ?? '')}>
        <Plus size={13} aria-hidden="true" />
      </button>
      {canManage ? (
        <div className="mbot-project-menu-anchor">
          <button type="button" className="mbot-project-header__more" aria-label={t('projects.projectMoreActions', { name: group.groupLabel })} aria-expanded={menuOpen} data-testid="project-header-more-btn" onClick={onToggleMenu}>
            <MoreHorizontal size={13} aria-hidden="true" />
          </button>
          {menuOpen ? <ProjectHeaderMenuDropdown group={group} targetProject={targetProject} viewOptions={viewOptions} onCloseMenu={onCloseMenu} /> : null}
        </div>
      ) : null}
    </div>
  );
}

function shouldRenderWorktreeSubtree(group: SidebarConversationGroup): boolean {
  const project = group.project;
  return Boolean(
    group.kind === 'project' && project && (project.trees.length >= 2 || project.trees.some((t) => !t.isMain)),
  );
}

function ProjectGroupBody({
  group, listProps, onNewInProject,
}: {
  readonly group: SidebarConversationGroup;
  readonly listProps: ConversationListProps;
  readonly onNewInProject: (cwd: string) => void;
}) {
  const { t } = useTranslation('sidebar');
  const project = group.project;
  if (shouldRenderWorktreeSubtree(group) && project) {
    return (
      <div className="mbot-project-group__list">
        <ProjectWorktreeSubtree
          project={project} conversations={group.conversations} forceExpand={Boolean(listProps.searchQuery.trim())}
          renderConversations={(convs) => renderConversationRows(convs, listProps)}
          onStartChatInTree={(tree, proj) => void startChatPinnedToWorktree(tree, proj, listProps.partners, onNewInProject)}
        />
      </div>
    );
  }
  return (
    <div className="mbot-project-group__list">
      {group.conversations.length > 0 ? renderConversationRows(group.conversations, listProps) : (
        <p className="mbot-project-empty-hint">{t('projects.emptyProjectHint')}</p>
      )}
    </div>
  );
}

function ProjectGroupItem({
  group, listProps, viewOptions, collapsed, menuOpen, onToggleMenu, onCloseMenu, onToggleCollapse, onNewInProject,
}: {
  group: SidebarConversationGroup; listProps: ConversationListProps; viewOptions: SidebarViewOptions;
  collapsed: boolean; menuOpen: boolean; onToggleMenu: () => void; onCloseMenu: () => void;
  onToggleCollapse: () => void; onNewInProject: (cwd: string) => void;
}) {
  if (group.kind === 'none') {
    return <div className="mbot-project-group">{renderConversationRows(group.conversations, listProps)}</div>;
  }
  const isThinking = groupHasActiveThinking(group.conversations, listProps);
  const isOpen = !collapsed;
  const isProject = group.kind === 'project';
  const projectDataAttr = isProject ? { 'data-project-key': group.groupKey } : {};
  const actions = isProject ? (
    <ProjectHeaderActionsMenu
      group={group} menuOpen={menuOpen} viewOptions={viewOptions}
      onCloseMenu={onCloseMenu} onToggleMenu={onToggleMenu} onNewInProject={onNewInProject}
    />
  ) : null;
  return (
    <div className="mbot-project-group" data-group-key={group.groupKey} {...projectDataAttr}>
      <ProjectGroupHeaderRow
        group={group} isOpen={isOpen} isThinking={isThinking} onToggleCollapse={onToggleCollapse} actions={actions}
      />
      {isOpen ? <ProjectGroupBody group={group} listProps={listProps} onNewInProject={onNewInProject} /> : null}
    </div>
  );
}

function ProjectGroupsEmptyState({
  searchQuery, isFiltered, hasPinnedAbove, hasGroupChatsAbove,
}: { searchQuery: string; isFiltered: boolean; hasPinnedAbove: boolean; hasGroupChatsAbove?: boolean }) {
  const { t } = useTranslation('sidebar');
  if (hasGroupChatsAbove) return null;
  if (searchQuery.trim()) return <p className="mbot-quiet-empty">{t('projects.emptySearch')}</p>;
  if (isFiltered) {
    return (
      <div className="mbot-empty-filter-wrap">
        <p className="mbot-quiet-empty">{t('projects.emptyFiltered')}</p>
        <button type="button" className="mbot-empty-reset-btn" onClick={() => resetSidebarViewOptions()}>{t('projects.resetFilters')}</button>
      </div>
    );
  }
  if (hasPinnedAbove) return null;
  return <p className="mbot-quiet-empty">{t('projects.emptyAll')}</p>;
}

function ProjectSectionModals({ projectState }: { readonly projectState: ProjectStoreState }) {
  const { editorModal, deleteModal, worktreeModal } = projectState;
  return (
    <>
      <ProjectEditorDialog
        open={editorModal.open}
        mode={editorModal.open ? editorModal.mode : 'create'}
        project={editorModal.open && editorModal.mode === 'edit' ? editorModal.project : null}
        initialRootPath={editorModal.open && editorModal.mode === 'create' ? editorModal.initialRootPath : undefined}
        onClose={() => projectStore.closeEditorModal()}
      />
      <ProjectDeleteDialog
        open={deleteModal.open}
        project={deleteModal.open ? deleteModal.project : null}
        onClose={() => projectStore.closeDeleteModal()}
      />
      <CreateWorktreeDialog
        open={worktreeModal.open}
        project={worktreeModal.open ? worktreeModal.project : null}
        onClose={() => projectStore.closeWorktreeModal()}
      />
    </>
  );
}

function ProjectSectionHeader({
  sectionTitle, totalCount, viewOptions, discoveredProjects,
}: {
  readonly sectionTitle: string; readonly totalCount: number;
  readonly viewOptions: SidebarViewOptions; readonly discoveredProjects: readonly DiscoveredSidebarProject[];
}) {
  const { t } = useTranslation('sidebar');
  return (
    <div className="mbot-section-header mbot-section-header--static">
      <span className="mbot-section-header__title">{sectionTitle}</span>
      <span className="mbot-section-header__count">{totalCount}</span>
      <span className="mbot-section-header__actions">
        {viewOptions.groupBy === 'project' ? (
          <button type="button" className="mbot-section-header__icon-btn" aria-label={t('projects.newProject')} title={t('projects.newProject')} data-testid="sidebar-new-project-btn" onClick={() => projectStore.openCreateModal()}>
            <FolderPlus size={13} aria-hidden="true" />
          </button>
        ) : null}
        <SidebarViewOptionsMenu options={viewOptions} discoveredProjects={discoveredProjects} />
      </span>
    </div>
  );
}

export function ProjectGroupsSection(
  props: ConversationListProps & {
    groups: readonly SidebarConversationGroup[]; hasPinnedAbove: boolean; hasGroupChatsAbove?: boolean;
    viewOptions: SidebarViewOptions; discoveredProjects: readonly DiscoveredSidebarProject[]; onNewInProject: (cwd: string) => void;
  },
) {
  const { t } = useTranslation('sidebar');
  const [collapsedMap, setCollapsedMap] = useState<Record<string, boolean>>({});
  const [openMenuKey, setOpenMenuKey] = useState<string | null>(null);
  const connectionStatus = useDaemonStore((s) => s.connectionStatus);
  const daemonBaseUrl = useDaemonStore((s) => s.daemonBaseUrl);
  const projectState = useProjectStore();

  useEffect(() => {
    if (connectionStatus === 'connected') void projectStore.refreshProjects({ baseUrl: daemonBaseUrl });
  }, [connectionStatus, daemonBaseUrl]);

  const effectiveGroups = mergeSidebarGroupsWithProjects(props.groups, projectState.projects, props.viewOptions, props.searchQuery);
  const totalCount = effectiveGroups.reduce((sum, g) => sum + g.conversations.length, 0);
  const sectionTitle = t(props.viewOptions.groupBy === 'project' ? 'projects.workspaceProjectsTitle' : 'projects.conversationListTitle');

  return (
    <section className="mbot-roster-section" aria-label={sectionTitle}>
      <ProjectSectionHeader sectionTitle={sectionTitle} totalCount={totalCount} viewOptions={props.viewOptions} discoveredProjects={props.discoveredProjects} />
      {effectiveGroups.length === 0 ? (
        <ProjectGroupsEmptyState searchQuery={props.searchQuery} isFiltered={hasActiveSidebarFilters(props.viewOptions)} hasPinnedAbove={props.hasPinnedAbove} hasGroupChatsAbove={props.hasGroupChatsAbove} />
      ) : (
        effectiveGroups.map((group) => (
          <ProjectGroupItem
            key={group.groupKey} group={group}
            listProps={{ ...props, knownProjects: props.knownProjects ?? props.discoveredProjects }}
            viewOptions={props.viewOptions} collapsed={Boolean(collapsedMap[group.groupKey]) && !props.searchQuery.trim()}
            menuOpen={openMenuKey === group.groupKey}
            onToggleMenu={() => setOpenMenuKey((k) => (k === group.groupKey ? null : group.groupKey))}
            onCloseMenu={() => setOpenMenuKey(null)}
            onToggleCollapse={() => setCollapsedMap((prev) => ({ ...prev, [group.groupKey]: !prev[group.groupKey] }))}
            onNewInProject={props.onNewInProject}
          />
        ))
      )}
      <ProjectSectionModals projectState={projectState} />
    </section>
  );
}
