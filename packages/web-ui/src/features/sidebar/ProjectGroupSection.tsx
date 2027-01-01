/**
 * Purpose: Collapsible Project-Grouped conversations section & Pinned conversations section for SidebarPane (Col 1).
 * Context: Integrates first-class ProjectAvatar, ⋯ context menu, 1-Project-to-N-Worktree subtree, and Project modals without bloating SidebarPane.tsx.
 * Exports/Usage: Export ProjectGroupsSection, PinnedConversationsSection, and ConversationListProps from './ProjectGroupSection.tsx'.
 * Prerequisites: React 19, lucide-react, ../../store/daemonStore.ts, ../projects/index.ts, ./ConversationRow.tsx, ./sidebarViewGrouping.ts.
 */
import { memo, useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { EyeOff, FolderPlus, GitBranch, MoreHorizontal, Pin, Plus, Settings2, Trash2 } from 'lucide-react';
import { i18n } from '../../i18n/index.ts';
import type { ProjectSummary } from '../../api/projectsClient.ts';
import { showToast } from '../../components/ui/index.ts';
import { useConversationCompanionPresence } from '../../api/companionClient.ts';
import { daemonStore, useDaemonStore } from '../../store/daemonStore.ts';
import { getSplitVisibleConversationIds, type SplitPaneState } from '../../store/splitPaneModel.ts';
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
import type { ConversationMultiSelectBinding } from './sidebarMultiSelectModel.ts';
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
  isDedicatedPartnerChat,
  isProtectedGroupOrPartnerChat,
} from './sidebarSelectors.ts';
import {
  collectConversationSubagentTree,
  countSubagentNodes,
  hasRunningSubagentNode,
} from './sidebarSubagentTree.ts';
import './sidebarProjectGroups.css';

export interface ConversationListProps {
  pinnedSet: ReadonlySet<string>; searchQuery: string; partners: readonly RegisteredPartnerRecord[];
  messagesByScope: Record<ScopeKey, ChatMessageRecord[]>; activeTurnsByScope: Record<ScopeKey, Record<string, ActivePartnerTurn>>;
  activeTurnsByConv?: ReadonlyMap<string, readonly ActivePartnerTurn[]>;
  managedHarnessesByConv?: Record<string, ManagedHarnessRunRecord[]>; permissionsByConv: Record<string, PermissionTicketRecord[]>;
  effectiveReadSeqByConv: Record<string, number>; activeNav: string; activeConversationId: string | null;
  display?: SidebarDisplayOptions; titleDisplay?: SidebarTitleDisplay; knownProjects?: readonly DiscoveredSidebarProject[];
  resolvedStatuses?: ReadonlyMap<string, ResolvedSubagentStatusEntry>;
  onSelect: (id: string) => void; onMarkRead: (id: string) => void; onRename: (conv: ConversationRecord) => void;
  onTrash?: (conv: ConversationRecord) => void; onOpenGroupSettings?: (conversation: ConversationRecord) => void;
  minimalGroupRow?: boolean; multiSelect?: ConversationMultiSelectBinding;
  splitState?: SplitPaneState; splitViewportEligible?: boolean;
}

const EMPTY_MESSAGES_BY_SCOPE: Record<ScopeKey, ChatMessageRecord[]> = {};

export function indexActiveTurnsByConversation(
  activeTurnsByScope: Record<ScopeKey, Record<string, ActivePartnerTurn>>,
): Map<string, ActivePartnerTurn[]> {
  const byConv = new Map<string, ActivePartnerTurn[]>();
  for (const scopeTurns of Object.values(activeTurnsByScope)) {
    for (const turn of Object.values(scopeTurns)) {
      let list = byConv.get(turn.conversationId);
      if (!list) { list = []; byConv.set(turn.conversationId, list); }
      list.push(turn);
    }
  }
  return byConv;
}

interface ConversationTreeItemProps {
  readonly conv: ConversationRecord; readonly selected: boolean; readonly suppressUnread: boolean; readonly pinned: boolean;
  readonly rootMessages: readonly ChatMessageRecord[] | undefined; readonly scopeActiveTurns: Record<string, ActivePartnerTurn> | undefined;
  readonly convActiveTurns: readonly ActivePartnerTurn[] | undefined; readonly convManagedRuns: readonly ManagedHarnessRunRecord[] | undefined;
  readonly convPermissions: readonly PermissionTicketRecord[] | undefined; readonly lastReadSeq: number;
  readonly partners: readonly RegisteredPartnerRecord[]; readonly display?: SidebarDisplayOptions;
  readonly titleDisplay?: SidebarTitleDisplay; readonly knownProjects?: readonly DiscoveredSidebarProject[];
  readonly resolvedStatuses?: ReadonlyMap<string, ResolvedSubagentStatusEntry>; readonly minimalGroupRow?: boolean;
  readonly multiSelect?: ConversationMultiSelectBinding; readonly splitState?: SplitPaneState; readonly splitViewportEligible?: boolean;
  readonly onSelect: (id: string) => void; readonly onMarkRead: (id: string) => void; readonly onRename: (conv: ConversationRecord) => void;
  readonly onTrash?: (conv: ConversationRecord) => void; readonly onOpenGroupSettings?: (conversation: ConversationRecord) => void;
}

const staticTogglePin = (id: string): void => daemonStore.togglePinConversation(id);
const staticToggleArchive = (c: ConversationRecord): void => void daemonStore.setConversationArchived(c.id, !c.archivedAt);
const staticToggleMuted = (c: ConversationRecord): void => {
  const nextMuted = !getConversationMuted(c);
  void daemonStore.updateConversationMeta(c.id, { muted: nextMuted });
  showToast({ kind: 'info', title: i18n.t(nextMuted ? 'sidebar:projects.mutedToast' : 'sidebar:projects.unmutedToast'), detail: c.title });
};
const staticSetLabelColor = (c: ConversationRecord, color: ConversationLabelColor | null): void => {
  const meta = getConversationLabelColorMeta(color);
  void daemonStore.updateConversationMeta(c.id, { labelColor: color });
  showToast({ kind: 'info', title: meta ? i18n.t('sidebar:rowActions.labeledToast', { label: meta.label }) : i18n.t('sidebar:rowActions.clearedLabelToast'), detail: c.title });
};
const staticMoveToProject = (c: ConversationRecord, cwd: string): void => {
  void daemonStore.moveConversationProject(c.id, cwd);
  showToast({ kind: 'success', title: i18n.t('sidebar:projects.movedToast'), detail: cwd });
};

function computeRowAttention(
  convActiveTurns: readonly ActivePartnerTurn[] | undefined,
  convPermissions: readonly PermissionTicketRecord[] | undefined,
  suppressUnread: boolean,
  rootMessages: readonly ChatMessageRecord[] | undefined,
  lastReadSeq: number,
) {
  const isThinking = Boolean(convActiveTurns?.some((t) => t.status === 'running'));
  let pendingPermissionCount = 0;
  for (const ticket of convPermissions ?? []) if (ticket.status === 'pending') pendingPermissionCount += 1;
  let unreadCount = 0;
  if (!suppressUnread) {
    for (const msg of rootMessages ?? []) {
      if (msg.threadId === null && msg.senderKind !== 'user' && msg.streamSeq > lastReadSeq) unreadCount += 1;
    }
  }
  return { isThinking, pendingPermissionCount, unreadCount };
}

function useConversationTreeItemModel(p: ConversationTreeItemProps) {
  const [expanded, setExpanded] = useState(false);
  const daemonBaseUrl = useDaemonStore((s) => s.daemonBaseUrl);
  const companionSnapshot = useConversationCompanionPresence(p.conv.id, { baseUrl: daemonBaseUrl, enabled: p.selected || expanded });
  const scopeKey = toScopeKey(p.conv.id, null);
  const subagentNodes = useMemo(
    () => collectConversationSubagentTree({
      conversationId: p.conv.id, activeTurns: p.scopeActiveTurns, messages: p.rootMessages,
      managedRuns: p.convManagedRuns, companionSnapshot, conversation: p.conv, resolvedStatuses: p.resolvedStatuses,
    }),
    [p.conv, p.scopeActiveTurns, p.rootMessages, p.convManagedRuns, companionSnapshot, p.resolvedStatuses],
  );
  const attention = useMemo(
    () => computeRowAttention(p.convActiveTurns, p.convPermissions, p.suppressUnread, p.rootMessages, p.lastReadSeq),
    [p.convActiveTurns, p.convPermissions, p.suppressUnread, p.rootMessages, p.lastReadSeq],
  );
  const preview = useMemo(
    () => getConversationPreview(p.conv, p.rootMessages ? { [scopeKey]: p.rootMessages as ChatMessageRecord[] } : EMPTY_MESSAGES_BY_SCOPE, p.partners),
    [p.conv, scopeKey, p.rootMessages, p.partners],
  );
  const runningSummary = useMemo(() => {
    if (!p.convActiveTurns || p.convActiveTurns.length === 0) return null;
    const scoped: Record<string, ActivePartnerTurn> = {};
    for (let i = 0; i < p.convActiveTurns.length; i += 1) scoped[String(i)] = p.convActiveTurns[i];
    return getConversationRunningSummary(p.conv.id, { [scopeKey]: scoped }, p.partners);
  }, [p.conv.id, p.convActiveTurns, scopeKey, p.partners]);
  return {
    expanded, setExpanded, subagentNodes, preview, runningSummary, attention,
    totalSubagents: useMemo(() => countSubagentNodes(subagentNodes), [subagentNodes]),
    hasRunningSubagents: useMemo(() => hasRunningSubagentNode(subagentNodes), [subagentNodes]),
  };
}

function resolveTreeRowDisplay(p: ConversationTreeItemProps, model: ReturnType<typeof useConversationTreeItemModel>) {
  const showSubagentTree = p.display?.showSubagentTree ?? true;
  return {
    showSubagentTree,
    subagentCount: showSubagentTree ? model.totalSubagents : 0,
    hasRunningSubagents: showSubagentTree ? model.hasRunningSubagents : false,
    showTime: p.display?.showTime ?? true,
    showProgress: p.display?.showProgress ?? true,
    titleDisplay: p.titleDisplay ?? 'title',
    showBranch: showSubagentTree && model.expanded && model.subagentNodes.length > 0,
  };
}

function resolveProtectedRowHandlers(p: ConversationTreeItemProps, handleDelete: (c: ConversationRecord) => void) {
  const protectedConv = isProtectedGroupOrPartnerChat(p.conv);
  return {
    onToggleArchive: p.minimalGroupRow || protectedConv ? undefined : staticToggleArchive,
    onDelete: protectedConv ? undefined : handleDelete,
    onMoveToProject: isDedicatedPartnerChat(p.conv) ? undefined : staticMoveToProject,
  };
}

const ConversationTreeItem = memo(function ConversationTreeItem(p: ConversationTreeItemProps) {
  const model = useConversationTreeItemModel(p);
  const d = resolveTreeRowDisplay(p, model);
  const handleToggleSubagents = useCallback(() => model.setExpanded((v) => !v), [model.setExpanded]);
  const handleDelete = useCallback((c: ConversationRecord) => (p.onTrash ? p.onTrash(c) : void daemonStore.trashConversation(c.id)), [p.onTrash]);
  const handleExport = useCallback((c: ConversationRecord) => exportConversationFromSidebar({ conversation: c, messages: p.rootMessages ?? [], partners: p.partners, onNotify: showToast }), [p.rootMessages, p.partners]);
  const protectedHandlers = resolveProtectedRowHandlers(p, handleDelete);
  return (
    <div className="mbot-conv-tree-item">
      <ConversationRow
        conversation={p.conv} partners={p.partners} rootMessages={p.rootMessages} preview={model.preview} runningSummary={model.runningSummary}
        attention={model.attention} selected={p.selected} pinned={p.pinned} subagentCount={d.subagentCount}
        hasRunningSubagents={d.hasRunningSubagents} subagentsExpanded={model.expanded} showTime={d.showTime} showProgress={d.showProgress}
        titleDisplay={d.titleDisplay} knownProjects={p.knownProjects} minimalGroupRow={p.minimalGroupRow} multiSelect={p.multiSelect}
        splitState={p.splitState} splitViewportEligible={p.splitViewportEligible}
        onToggleSubagents={d.showSubagentTree ? handleToggleSubagents : undefined} onSelect={p.onSelect} onMarkRead={p.onMarkRead}
        onRename={p.onRename} onOpenGroupSettings={p.onOpenGroupSettings} onTogglePin={staticTogglePin} onToggleMuted={staticToggleMuted}
        onSetLabelColor={staticSetLabelColor} onExport={handleExport} {...protectedHandlers}
      />
      {d.showBranch ? (
        <div className="mbot-conv-subagent-branch">
          <SidebarSubagentTree nodes={model.subagentNodes} onSelectConversation={p.onSelect} splitState={p.splitState} splitViewportEligible={p.splitViewportEligible} />
        </div>
      ) : null}
    </div>
  );
});

export function renderConversationRows(convs: readonly ConversationRecord[], props: ConversationListProps) {
  const byConv = props.activeTurnsByConv ?? indexActiveTurnsByConversation(props.activeTurnsByScope);
  const splitVisible = getSplitVisibleConversationIds(props.activeConversationId);
  return (
    <div className="mbot-conv-list">
      {convs.map((conv) => {
        const sk = toScopeKey(conv.id, null);
        return (
          <ConversationTreeItem
            key={conv.id} conv={conv} selected={props.activeNav === 'chat' && conv.id === props.activeConversationId}
            suppressUnread={conv.id === props.activeConversationId || splitVisible.includes(conv.id)}
            pinned={props.pinnedSet.has(conv.id)} rootMessages={props.messagesByScope[sk]}
            scopeActiveTurns={props.activeTurnsByScope[sk]} convActiveTurns={byConv.get(conv.id)}
            convManagedRuns={props.managedHarnessesByConv?.[conv.id]} convPermissions={props.permissionsByConv[conv.id]}
            lastReadSeq={props.effectiveReadSeqByConv[conv.id] ?? 0} partners={props.partners}
            display={props.display} titleDisplay={props.titleDisplay} knownProjects={props.knownProjects}
            resolvedStatuses={props.resolvedStatuses} minimalGroupRow={props.minimalGroupRow} multiSelect={props.multiSelect}
            splitState={props.splitState} splitViewportEligible={props.splitViewportEligible}
            onSelect={props.onSelect} onMarkRead={props.onMarkRead} onRename={props.onRename}
            onTrash={props.onTrash} onOpenGroupSettings={props.onOpenGroupSettings}
          />
        );
      })}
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

function groupHasActiveThinking(convs: readonly ConversationRecord[], byConv: ReadonlyMap<string, readonly ActivePartnerTurn[]>): boolean {
  return convs.some((c) => byConv.get(c.id)?.some((t) => t.status === 'running') ?? false);
}

function ProjectHeaderMenuDropdown({ group, targetProject, viewOptions, onCloseMenu }: {
  readonly group: SidebarConversationGroup; readonly targetProject: ProjectSummary; readonly viewOptions: SidebarViewOptions; readonly onCloseMenu: () => void;
}) {
  const { t } = useTranslation('sidebar');
  return (
    <div className="mbot-project-menu" role="menu" data-testid="project-header-menu">
      <button type="button" role="menuitem" className="mbot-project-menu__item" onClick={() => { onCloseMenu(); projectStore.openEditModal(targetProject); }}><Settings2 size={12} aria-hidden="true" /><span>{t('projects.projectSettings')}</span></button>
      <button type="button" role="menuitem" className="mbot-project-menu__item" onClick={() => { onCloseMenu(); projectStore.openWorktreeModal(targetProject); }}><GitBranch size={12} aria-hidden="true" /><span>{t('projects.newWorktree')}</span></button>
      {targetProject.registered ? (
        <button type="button" role="menuitem" className="mbot-project-menu__item mbot-project-menu__item--danger" onClick={() => { onCloseMenu(); projectStore.openDeleteModal(targetProject); }}><Trash2 size={12} aria-hidden="true" /><span>{t('projects.removeProject')}</span></button>
      ) : (
        <button type="button" role="menuitem" className="mbot-project-menu__item" onClick={() => { onCloseMenu(); updateSidebarViewOptions({ hiddenProjectKeys: [...viewOptions.hiddenProjectKeys, group.groupKey] }); }}><EyeOff size={12} aria-hidden="true" /><span>{t('projects.hideFromSidebar')}</span></button>
      )}
    </div>
  );
}

function ProjectHeaderActionsMenu({ group, menuOpen, viewOptions, onCloseMenu, onToggleMenu, onNewInProject }: {
  readonly group: SidebarConversationGroup; readonly menuOpen: boolean; readonly viewOptions: SidebarViewOptions;
  readonly onCloseMenu: () => void; readonly onToggleMenu: () => void; readonly onNewInProject: (cwd: string) => void;
}) {
  const { t } = useTranslation('sidebar');
  const targetProject = group.project ?? buildDiscoveredProjectSummary({ rootPath: group.cwd || '.', name: group.groupLabel, updatedAt: group.latestUpdatedAt, conversationCount: group.conversations.length });
  const canManage = Boolean(group.cwd && group.cwd !== '.' && group.cwd !== 'default');
  return (
    <div className="mbot-project-header__actions">
      <button type="button" className="mbot-project-header__add" aria-label={t('projects.newCollabInProject', { name: group.groupLabel })} title={t('projects.newCollabInProject', { name: group.groupLabel })} onClick={() => onNewInProject(group.cwd ?? '')}><Plus size={13} aria-hidden="true" /></button>
      {canManage ? (
        <div className="mbot-project-menu-anchor">
          <button type="button" className="mbot-project-header__more" aria-label={t('projects.projectMoreActions', { name: group.groupLabel })} aria-expanded={menuOpen} data-testid="project-header-more-btn" onClick={onToggleMenu}><MoreHorizontal size={13} aria-hidden="true" /></button>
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
  collapsed: boolean; menuOpen: boolean; onToggleMenu: (groupKey: string) => void; onCloseMenu: () => void;
  onToggleCollapse: (groupKey: string) => void; onNewInProject: (cwd: string) => void;
}) {
  if (group.kind === 'none') {
    return <div className="mbot-project-group">{renderConversationRows(group.conversations, listProps)}</div>;
  }
  const byConv = listProps.activeTurnsByConv ?? indexActiveTurnsByConversation(listProps.activeTurnsByScope);
  const isThinking = groupHasActiveThinking(group.conversations, byConv);
  const isOpen = !collapsed;
  const isProject = group.kind === 'project';
  const projectDataAttr = isProject ? { 'data-project-key': group.groupKey } : {};
  const actions = isProject ? (
    <ProjectHeaderActionsMenu
      group={group} menuOpen={menuOpen} viewOptions={viewOptions}
      onCloseMenu={onCloseMenu} onToggleMenu={() => onToggleMenu(group.groupKey)} onNewInProject={onNewInProject}
    />
  ) : null;
  return (
    <div className="mbot-project-group" data-group-key={group.groupKey} {...projectDataAttr}>
      <ProjectGroupHeaderRow
        group={group} isOpen={isOpen} isThinking={isThinking} onToggleCollapse={() => onToggleCollapse(group.groupKey)} actions={actions}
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
        open={editorModal.open} mode={editorModal.open ? editorModal.mode : 'create'}
        project={editorModal.open && editorModal.mode === 'edit' ? editorModal.project : null}
        initialRootPath={editorModal.open && editorModal.mode === 'create' ? editorModal.initialRootPath : undefined}
        onClose={() => projectStore.closeEditorModal()}
      />
      <ProjectDeleteDialog open={deleteModal.open} project={deleteModal.open ? deleteModal.project : null} onClose={() => projectStore.closeDeleteModal()} />
      <CreateWorktreeDialog open={worktreeModal.open} project={worktreeModal.open ? worktreeModal.project : null} onClose={() => projectStore.closeWorktreeModal()} />
    </>
  );
}

function ProjectSectionHeader({ sectionTitle, totalCount, viewOptions, discoveredProjects }: {
  readonly sectionTitle: string; readonly totalCount: number; readonly viewOptions: SidebarViewOptions; readonly discoveredProjects: readonly DiscoveredSidebarProject[];
}) {
  const { t } = useTranslation('sidebar');
  return (
    <div className="mbot-section-header mbot-section-header--static">
      <span className="mbot-section-header__title">{sectionTitle}</span>
      <span className="mbot-section-header__count">{totalCount}</span>
      <span className="mbot-section-header__actions">
        {viewOptions.groupBy === 'project' ? (
          <button type="button" className="mbot-section-header__icon-btn" aria-label={t('projects.newProject')} title={t('projects.newProject')} data-testid="sidebar-new-project-btn" onClick={() => projectStore.openCreateModal()}><FolderPlus size={13} aria-hidden="true" /></button>
        ) : null}
        <SidebarViewOptionsMenu options={viewOptions} discoveredProjects={discoveredProjects} />
      </span>
    </div>
  );
}

export type ProjectGroupsSectionProps = ConversationListProps & {
  groups: readonly SidebarConversationGroup[]; hasPinnedAbove: boolean; hasGroupChatsAbove?: boolean;
  viewOptions: SidebarViewOptions; discoveredProjects: readonly DiscoveredSidebarProject[]; onNewInProject: (cwd: string) => void;
  collapsedMap?: Readonly<Record<string, boolean>>; onToggleGroupCollapse?: (groupKey: string) => void;
};

export function ProjectGroupsSection(props: ProjectGroupsSectionProps) {
  const { t } = useTranslation('sidebar');
  const [localCollapsedMap, setLocalCollapsedMap] = useState<Record<string, boolean>>({});
  const collapsedMap = props.collapsedMap ?? localCollapsedMap;
  const localToggleCollapse = useCallback((key: string) => setLocalCollapsedMap((prev) => ({ ...prev, [key]: !prev[key] })), []);
  const handleToggleCollapse = props.onToggleGroupCollapse ?? localToggleCollapse;
  const [openMenuKey, setOpenMenuKey] = useState<string | null>(null);
  const handleToggleMenu = useCallback((groupKey: string) => setOpenMenuKey((k) => (k === groupKey ? null : groupKey)), []);
  const handleCloseMenu = useCallback(() => setOpenMenuKey(null), []);
  const connectionStatus = useDaemonStore((s) => s.connectionStatus), daemonBaseUrl = useDaemonStore((s) => s.daemonBaseUrl);
  const projectState = useProjectStore();
  const storeResolvedStatuses = useResolvedSubagentStatuses();
  useEffect(() => { if (connectionStatus === 'connected') void projectStore.refreshProjects({ baseUrl: daemonBaseUrl }); }, [connectionStatus, daemonBaseUrl]);
  const activeTurnsByConv = useMemo(() => props.activeTurnsByConv ?? indexActiveTurnsByConversation(props.activeTurnsByScope), [props.activeTurnsByConv, props.activeTurnsByScope]);
  const itemListProps = useMemo<ConversationListProps>(() => ({ ...props, activeTurnsByConv, resolvedStatuses: props.resolvedStatuses ?? storeResolvedStatuses, knownProjects: props.knownProjects ?? props.discoveredProjects }), [props, activeTurnsByConv, storeResolvedStatuses]);
  const effectiveGroups = useMemo(() => mergeSidebarGroupsWithProjects(props.groups, projectState.projects, props.viewOptions, props.searchQuery), [props.groups, projectState.projects, props.viewOptions, props.searchQuery]);
  const totalCount = effectiveGroups.reduce((sum, g) => sum + g.conversations.length, 0);
  const sectionTitle = t(props.viewOptions.groupBy === 'project' ? 'projects.workspaceProjectsTitle' : 'projects.conversationListTitle');
  return (
    <section className="mbot-roster-section" aria-label={sectionTitle}>
      <ProjectSectionHeader sectionTitle={sectionTitle} totalCount={totalCount} viewOptions={props.viewOptions} discoveredProjects={props.discoveredProjects} />
      {effectiveGroups.length === 0 ? (
        <ProjectGroupsEmptyState searchQuery={props.searchQuery} isFiltered={hasActiveSidebarFilters(props.viewOptions)} hasPinnedAbove={props.hasPinnedAbove} hasGroupChatsAbove={props.hasGroupChatsAbove} />
      ) : effectiveGroups.map((group) => (
        <ProjectGroupItem
          key={group.groupKey} group={group} listProps={itemListProps} viewOptions={props.viewOptions}
          collapsed={Boolean(collapsedMap[group.groupKey]) && !props.searchQuery.trim()} menuOpen={openMenuKey === group.groupKey}
          onToggleMenu={handleToggleMenu} onCloseMenu={handleCloseMenu} onToggleCollapse={handleToggleCollapse} onNewInProject={props.onNewInProject}
        />
      ))}
      <ProjectSectionModals projectState={projectState} />
    </section>
  );
}
