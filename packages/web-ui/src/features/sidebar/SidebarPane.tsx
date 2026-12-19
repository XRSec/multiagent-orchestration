/**
 * Purpose: Flagship Cindy-style SidebarPane integrating clean brand header, decluttered SidebarTopNav, roster, fixed SidebarFooterBar, and 52px rail.
 * Context: Phase 5 IA keeps New Chat + Search at top, partner avatar strip + conversations in middle, and Settings/Theme/Collapse in fixed bottom bar.
 * Exports/Usage: Export SidebarPane and SidebarPaneProps.
 * Prerequisites: React 19, ../../components/ui/index.ts, ../../store/daemonStore.ts, ./SidebarFooterBar.tsx, ./sidebarSelectors.ts.
 */
import { useCallback, useEffect, useMemo, useState, type MouseEvent as ReactMouseEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { Archive, ChevronDown, ChevronRight, PanelLeftClose, PanelLeftOpen } from 'lucide-react';
import { i18n } from '../../i18n/index.ts';
import { showToast } from '../../components/ui/index.ts';
import { SIDEBAR_WIDTH_DEFAULT, daemonStore } from '../../store/daemonStore.ts';
import { LOCAL_SERVER_ID, useServerProfilesStore, type ServerProfilesState } from '../../store/serverProfilesStore.ts';

const selectActiveRemoteProfile = (st: ServerProfilesState) =>
  st.activeServerId === LOCAL_SERVER_ID ? null : (st.profiles.find((p) => p.id === st.activeServerId) ?? null);
import { useResolvedSubagentStatuses, type ResolvedSubagentStatusEntry } from '../../store/subagentResolvedStatusStore.ts';
import { useSidebarStoreSlices, type SidebarStoreSlices } from './useSidebarStoreSlices.ts';
import type { ConnectionStatus, ConversationRecord, RegisteredPartnerRecord } from '../../types/index.ts';
import { ConversationDeleteDialog, ConversationEmptyTrashDialog, ConversationRenameDialog, TrashConversationsDrawer } from './ConversationDialogs.tsx';
import { ConfirmTrashRunningDialog, useGuardedTrashConversation, type ConfirmTrashRunningDialogProps } from '../chat/ConfirmTrashRunningDialog.tsx';
import { AutomationTasksSection } from './AutomationTasksSection.tsx';
import { GroupChatsSection } from './GroupChatsSection.tsx';
import { PartnersRosterSection } from './PartnersRosterSection.tsx';
import { PinnedConversationsSection, ProjectGroupsSection, renderConversationRows, type ConversationListProps } from './ProjectGroupSection.tsx';
import { RestoreBundledGroupsDialog } from './RestoreBundledGroupsDialog.tsx';
import { SidebarFooterBar } from './SidebarFooterBar.tsx';
import { SidebarTopNav } from './SidebarTopNav.tsx';
import { requestOpenChatFind } from '../chat/chatFindBus.ts';
import type { SidebarPeekState } from './useSidebarPeek.ts';
import { useSidebarConversationShortcuts } from './conversationRowActions.ts';
import { useMobileNav } from './mobileNavContext.ts';
import { deriveSidebarGroupChats, readGroupChatsCollapsed, writeGroupChatsCollapsed } from './sidebarGroupChats.ts';
import { useSidebarSectionSort } from './sidebarSectionSort.ts';
import { discoverSidebarProjects, filterSortAndGroupConversations, useSidebarViewOptions } from './sidebarViewOptions.ts';
import { partitionAutomationConversations } from './sidebarAutomationModel.ts';
import { isHiddenSourceSessionConversation, partitionConversationsByLifecycle } from './sidebarShortcutsModel.ts';
import { filterSelectablePartners } from '../partners/partnerVisibility.ts';
import {
  countUnimportedCandidates, excludeDedicatedPartnerChats, filterConversationsByQuery, filterPartnersByQuery,
  getPartnerDisplayName, matchesDedicatedPartner, partitionPinnedConversations, sortConversationsByMainActivity,
} from './sidebarSelectors.ts';
import './sidebar.css';

export interface SidebarPaneProps {
  className?: string;
  effectiveCollapsed?: boolean;
  peekState?: SidebarPeekState;
  peekVisible?: boolean;
  onPeekMouseEnter?: () => void;
  onPeekMouseLeave?: () => void;
  onClosePeek?: () => void;
  onToggleCollapse?: () => void;
  onToggleSidebar?: () => void;
  onClearHoverLock?: () => void;
  onExpandFromRail?: () => void;
}

interface SidebarHeaderProps {
  peekMode: boolean;
  onToggleSidebar: () => void;
  onClearHoverLock?: () => void;
}

function SidebarHeader({ peekMode, onToggleSidebar, onClearHoverLock }: SidebarHeaderProps) {
  const { t } = useTranslation('sidebar');
  const label = t(peekMode ? 'pane.pinSidebar' : 'pane.collapseSidebar');
  return (
    <header className="mbot-sidebar-header" data-tauri-drag-region="">
      <button
        type="button"
        className="mbot-header-icon-btn mbot-sidebar-collapse-btn"
        aria-label={label}
        title={label}
        data-testid="sidebar-collapse-btn"
        onClick={onToggleSidebar}
        onMouseLeave={onClearHoverLock}
      >
        {peekMode ? <PanelLeftOpen size={15} strokeWidth={1.8} aria-hidden="true" /> : <PanelLeftClose size={15} strokeWidth={1.8} aria-hidden="true" />}
      </button>
      <div className="mbot-drag-spacer" data-tauri-drag-region="" />
    </header>
  );
}

function SidebarResizeHandle({ currentWidth }: { currentWidth: number }) {
  const { t } = useTranslation('sidebar');
  const [dragging, setDragging] = useState(false);

  const handleMouseDown = (event: ReactMouseEvent<HTMLDivElement>): void => {
    event.preventDefault();
    const startX = event.clientX;
    const startWidth = currentWidth;
    setDragging(true);
    const onMove = (ev: MouseEvent): void => daemonStore.setSidebarWidth(startWidth + (ev.clientX - startX));
    const onUp = (): void => {
      setDragging(false);
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
    };
    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  };

  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label={t('pane.resizeWidthAria')}
      onMouseDown={handleMouseDown}
      onDoubleClick={() => daemonStore.setSidebarWidth(SIDEBAR_WIDTH_DEFAULT)}
      className={`mbot-sidebar-resizer${dragging ? ' mbot-sidebar-resizer--active' : ''}`}
    />
  );
}

function ArchivedConversationsDrawer(props: ConversationListProps & { archivedConvs: readonly ConversationRecord[] }) {
  const { t } = useTranslation('sidebar');
  const [open, setOpen] = useState(false);
  if (props.archivedConvs.length === 0) return null;

  return (
    <section className="mbot-roster-section mbot-archived-section" aria-label={t('pane.archivedSectionAria')}>
      <button type="button" className="mbot-archived-toggle" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
        <span className="mbot-archived-toggle__left">
          {open ? <ChevronDown size={13} aria-hidden="true" /> : <ChevronRight size={13} aria-hidden="true" />}
          <Archive size={12} aria-hidden="true" />
          <span>{t('pane.archivedHeader', { count: props.archivedConvs.length })}</span>
        </span>
      </button>
      {open ? renderConversationRows(props.archivedConvs, props) : null}
    </section>
  );
}

function useSidebarGroupState(
  s: SidebarStoreSlices,
  pinnedIds: ReadonlySet<string>,
  activeConvs: readonly ConversationRecord[],
  viewOptions: ReturnType<typeof useSidebarViewOptions>,
  effectiveReadSeqByConv: Record<string, number>,
  resolvedStatuses: ReadonlyMap<string, ResolvedSubagentStatusEntry>,
) {
  const { groupSortBy } = useSidebarSectionSort();
  const [groupChatsCollapsed, setGroupChatsCollapsed] = useState<boolean>(() => readGroupChatsCollapsed());
  const toggleGroupChatsCollapsed = useCallback((next: boolean): void => {
    setGroupChatsCollapsed(next);
    writeGroupChatsCollapsed(next);
  }, []);
  const derived = useMemo(
    () => deriveSidebarGroupChats({
      activeConvs, options: viewOptions, pinnedIds, groupSortBy, activeConversationId: s.activeConversationId,
      activeTurnsByScope: s.activeTurnsByScope, managedHarnessesByConv: s.managedHarnessesByConv,
      permissionsByConv: s.permissionsByConv, messagesByScope: s.messagesByScope, lastReadSeqByConv: effectiveReadSeqByConv,
      resolvedStatuses,
    }),
    [activeConvs, viewOptions, pinnedIds, groupSortBy, s.activeConversationId, s.activeTurnsByScope, s.managedHarnessesByConv, s.permissionsByConv, s.messagesByScope, effectiveReadSeqByConv, resolvedStatuses],
  );
  return { ...derived, groupChatsCollapsed, toggleGroupChatsCollapsed };
}

function useSidebarDerivedData(collapsedOverride?: boolean) {
  const s = useSidebarStoreSlices();
  const resolvedStatuses = useResolvedSubagentStatuses();
  const isCollapsed = collapsedOverride ?? s.sidebarCollapsed;
  useEffect(() => {
    document.documentElement.style.setProperty('--mbot-sidebar-w', isCollapsed ? '0px' : `${s.sidebarWidth}px`);
  }, [isCollapsed, s.sidebarWidth]);

  const effectiveReadSeqByConv = s.lastReadSeqByConv;

  const pinnedSet = useMemo(() => new Set(s.pinnedConversationIds), [s.pinnedConversationIds]);
  const sortedAll = useMemo(() => sortConversationsByMainActivity(s.conversations, s.messagesByScope), [s.conversations, s.messagesByScope]);
  const nonDedicatedConvs = useMemo(() => excludeDedicatedPartnerChats(sortedAll), [sortedAll]);
  const selectablePartners = useMemo(() => filterSelectablePartners(s.partners), [s.partners]);
  const filteredPartners = useMemo(() => filterPartnersByQuery(selectablePartners, s.sidebarSearchQuery), [selectablePartners, s.sidebarSearchQuery]);
  const filteredConvs = useMemo(() => filterConversationsByQuery(nonDedicatedConvs, s.partners, s.messagesByScope, s.sidebarSearchQuery), [nonDedicatedConvs, s.partners, s.messagesByScope, s.sidebarSearchQuery]);
  const { active: activeConvs, archived: archivedConvs, trashed: trashedConvs } = useMemo(() => partitionConversationsByLifecycle(filteredConvs), [filteredConvs]);
  const { primary: primaryActiveConvs, automation: automationConvs } = useMemo(() => partitionAutomationConversations(activeConvs), [activeConvs]);
  const viewOptions = useSidebarViewOptions();
  const groupState = useSidebarGroupState(s, pinnedSet, primaryActiveConvs, viewOptions, effectiveReadSeqByConv, resolvedStatuses);
  const { pinned, regular } = useMemo(() => partitionPinnedConversations(groupState.sessionConvs, s.pinnedConversationIds), [groupState.sessionConvs, s.pinnedConversationIds]);
  const discoveredProjects = useMemo(() => discoverSidebarProjects(groupState.sessionConvs, s.messagesByScope), [groupState.sessionConvs, s.messagesByScope]);
  const conversationGroups = useMemo(() => filterSortAndGroupConversations({
    conversations: regular, options: viewOptions, partners: s.partners, messagesByScope: s.messagesByScope,
    activeTurnsByScope: s.activeTurnsByScope, managedHarnessesByConv: s.managedHarnessesByConv,
    permissionsByConv: s.permissionsByConv, effectiveReadSeqByConv, activeConversationId: s.activeConversationId,
    resolvedStatuses,
  }), [regular, viewOptions, s.partners, s.messagesByScope, s.activeTurnsByScope, s.managedHarnessesByConv, s.permissionsByConv, effectiveReadSeqByConv, s.activeConversationId, resolvedStatuses]);

  const markRead = useCallback((conversationId: string): void => {
    daemonStore.markConversationRead(conversationId);
  }, []);

  return { s, pinnedSet, viewOptions, sortedAll, selectablePartners, filteredPartners, groupChats: groupState.groupChats, collapsedGroupAttention: groupState.attention, groupChatsCollapsed: groupState.groupChatsCollapsed, toggleGroupChatsCollapsed: groupState.toggleGroupChatsCollapsed, pinned, regular, discoveredProjects, conversationGroups, automationConvs, archivedConvs, trashedConvs, effectiveReadSeqByConv, resolvedStatuses, markRead };
}

type SidebarDerivedData = ReturnType<typeof useSidebarDerivedData>;

interface ExpandedSidebarViewProps {
  className: string;
  data: SidebarDerivedData;
  unimportedCount: number;
  searchOpenSignal: number;
  peekMode: boolean;
  peekState: SidebarPeekState;
  peekVisible: boolean;
  onPeekMouseEnter?: () => void;
  onPeekMouseLeave?: () => void;
  onClosePeek?: () => void;
  onToggleSidebar: () => void;
  onClearHoverLock?: () => void;
  onCollapseSidebar: () => void;
  onOpenRuntimeSettings: () => void;
  onToggleSettings: () => void;
  onSelectConversation: (id: string) => void;
  onActivatePartner: (p: RegisteredPartnerRecord) => void;
  onRenameConv: (conv: ConversationRecord) => void;
  onTrashConv: (conv: ConversationRecord) => void;
  onPermanentDeleteConv: (conv: ConversationRecord) => void;
  onEmptyTrash: () => void;
  onRestoreBundledGroups: () => void;
}

async function activatePartnerConversation(
  partner: RegisteredPartnerRecord,
  sortedAll: readonly ConversationRecord[],
  defaultCwd: string,
  connectionStatus: ConnectionStatus,
  selectConv: (id: string) => void,
): Promise<void> {
  const active = sortedAll.filter((c) => !c.archivedAt && !c.trashedAt && !isHiddenSourceSessionConversation(c));
  const existingDm = active.find((c) => matchesDedicatedPartner(c, partner.partnerId));
  if (existingDm) { selectConv(existingDm.id); return; }
  if (connectionStatus === 'offline') { daemonStore.openNewCollaborationHome(); return; }
  try {
    await daemonStore.createConversation({
      kind: 'dm',
      title: getPartnerDisplayName(partner.partnerId, [partner]),
      cwd: defaultCwd.trim() || sortedAll[0]?.cwd || '.',
      keepAlive: true,
      dedicatedPartnerId: partner.partnerId,
      members: [{ partnerId: partner.partnerId, harness: partner.defaultHarness, role: 'lead' }],
    });
  } catch {
    daemonStore.openNewCollaborationHome();
  }
}

function buildConversationListProps(
  data: SidebarDerivedData,
  onSelect: (id: string) => void,
  onRename: (conv: ConversationRecord) => void,
  onTrash: (conv: ConversationRecord) => void,
): ConversationListProps {
  const { s, pinnedSet, viewOptions, discoveredProjects, effectiveReadSeqByConv, resolvedStatuses, markRead } = data;
  return {
    pinnedSet, searchQuery: s.sidebarSearchQuery, partners: s.partners,
    messagesByScope: s.messagesByScope, activeTurnsByScope: s.activeTurnsByScope, managedHarnessesByConv: s.managedHarnessesByConv,
    permissionsByConv: s.permissionsByConv, effectiveReadSeqByConv, activeNav: s.activeNav, activeConversationId: s.activeConversationId,
    display: viewOptions.display, titleDisplay: viewOptions.titleDisplay, knownProjects: discoveredProjects,
    resolvedStatuses,
    onSelect, onMarkRead: markRead, onRename, onTrash,
  };
}

function SidebarScrollRoster(props: {
  data: SidebarDerivedData;
  onSelectConversation: (id: string) => void;
  onActivatePartner: (p: RegisteredPartnerRecord) => void;
  onCreateGroup: () => void;
  onRestoreBundledGroups: () => void;
  onNewInProject: (cwd: string) => void;
  onRenameConv: (conv: ConversationRecord) => void;
  onTrashConv: (conv: ConversationRecord) => void;
  onPermanentDeleteConv: (conv: ConversationRecord) => void;
  onEmptyTrash: () => void;
}) {
  const { t } = useTranslation('sidebar');
  const { s, viewOptions, sortedAll, filteredPartners, groupChats, collapsedGroupAttention, groupChatsCollapsed, toggleGroupChatsCollapsed, pinned, discoveredProjects, conversationGroups, automationConvs, archivedConvs, trashedConvs, effectiveReadSeqByConv } = props.data;
  const listProps = buildConversationListProps(props.data, props.onSelectConversation, props.onRenameConv, props.onTrashConv);
  const showAutomation = viewOptions.originFilter === 'automation' || (viewOptions.originFilter === 'all' && viewOptions.showAutomationTasks);

  return (
    <div className="mbot-sidebar-scroll" role="region" aria-label={t('pane.scrollRegionAria')}>
      <PartnersRosterSection
        partners={filteredPartners} collapsed={s.partnersSectionCollapsed} sidebarWidth={s.sidebarWidth}
        searchQuery={s.sidebarSearchQuery} activeNav={s.activeNav} activeConversationId={s.activeConversationId}
        sortedConversations={sortedAll.filter((c) => !c.trashedAt)} activeTurnsByScope={s.activeTurnsByScope}
        permissionsByConv={s.permissionsByConv} messagesByScope={s.messagesByScope}
        effectiveReadSeqByConv={effectiveReadSeqByConv}
        onToggleCollapsed={(c) => daemonStore.setPartnersSectionCollapsed(c)}
        onActivatePartner={props.onActivatePartner}
      />
      <GroupChatsSection
        {...listProps} groupChats={groupChats} collapsed={groupChatsCollapsed} filterStatus={viewOptions.filterStatus}
        attention={collapsedGroupAttention} onToggleCollapsed={toggleGroupChatsCollapsed} onCreateGroup={props.onCreateGroup} onRestoreBundledGroups={props.onRestoreBundledGroups}
      />
      <PinnedConversationsSection {...listProps} pinnedConvs={pinned} />
      <ProjectGroupsSection
        {...listProps} groups={conversationGroups} hasPinnedAbove={pinned.length > 0} hasGroupChatsAbove={groupChats.length > 0}
        viewOptions={viewOptions} discoveredProjects={discoveredProjects} onNewInProject={props.onNewInProject}
      />
      <AutomationTasksSection {...listProps} automationConvs={automationConvs} visible={showAutomation} forceExpanded={viewOptions.originFilter === 'automation'} />
      {viewOptions.display.showArchived ? <ArchivedConversationsDrawer {...listProps} archivedConvs={archivedConvs} /> : null}
      <TrashConversationsDrawer
        trashedConvs={trashedConvs} activeConversationId={s.activeNav === 'chat' ? s.activeConversationId : null}
        onSelect={props.onSelectConversation} onPermanentDelete={props.onPermanentDeleteConv} onEmptyTrash={props.onEmptyTrash}
      />
    </div>
  );
}

function ExpandedSidebarTopNav({ s, unimportedCount, searchOpenSignal, closeIfMobile, onClosePeek }: { s: SidebarDerivedData['s']; unimportedCount: number; searchOpenSignal: number; closeIfMobile: () => void; onClosePeek?: () => void }) {
  return (
    <SidebarTopNav
      activeNav={s.activeNav} activeConversationId={s.activeConversationId} searchQuery={s.sidebarSearchQuery}
      unimportedCount={unimportedCount} shortcuts={s.sidebarShortcuts} searchOpenSignal={searchOpenSignal}
      onNewCollaboration={() => { daemonStore.openNewCollaborationHome(); closeIfMobile(); }}
      onFindInChat={() => { if (!s.activeConversationId) return; if (s.activeNav !== 'chat') daemonStore.setActiveNav('chat'); closeIfMobile(); onClosePeek?.(); requestOpenChatFind(); }}
      onSearchQueryChange={(q) => daemonStore.setSidebarSearchQuery(q)}
      onOpenImportModal={() => { daemonStore.setImportModalOpen(true); closeIfMobile(); }}
      onSelectNav={(tab) => { daemonStore.setActiveNav(tab); closeIfMobile(); }}
    />
  );
}

function ExpandedSidebarView(props: ExpandedSidebarViewProps) {
  const { s } = props.data;
  const { isMobile, closeMobileSidebar } = useMobileNav();
  const closeIfMobile = (): void => { if (isMobile) closeMobileSidebar(); };
  const paneClass = [
    'mbot-sidebar-pane',
    props.peekMode ? 'mbot-sidebar-pane--peek' : '',
    props.peekMode && props.peekVisible ? 'mbot-sidebar-pane--peek-open' : '',
    props.className,
  ].filter(Boolean).join(' ');
  const activeRemoteProfile = useServerProfilesStore(selectActiveRemoteProfile);
  const hiddenInPeek = props.peekMode && !props.peekVisible;
  return (
    <div
      className={paneClass}
      data-peek-state={props.peekState}
      aria-hidden={hiddenInPeek ? true : undefined}
      onMouseEnter={props.peekMode ? props.onPeekMouseEnter : undefined}
      onMouseLeave={props.peekMode ? props.onPeekMouseLeave : undefined}
    >
      <SidebarHeader peekMode={props.peekMode} onToggleSidebar={props.onToggleSidebar} onClearHoverLock={props.onClearHoverLock} />
      <ExpandedSidebarTopNav s={s} unimportedCount={props.unimportedCount} searchOpenSignal={props.searchOpenSignal} closeIfMobile={closeIfMobile} onClosePeek={props.onClosePeek} />
      <SidebarScrollRoster
        data={props.data} onSelectConversation={props.onSelectConversation} onActivatePartner={props.onActivatePartner}
        onCreateGroup={() => { daemonStore.openNewCollaborationHome(); closeIfMobile(); }}
        onRestoreBundledGroups={() => { props.onRestoreBundledGroups(); closeIfMobile(); }}
        onNewInProject={(cwd) => { daemonStore.openNewCollaborationHome(cwd); closeIfMobile(); }}
        onRenameConv={props.onRenameConv} onTrashConv={props.onTrashConv} onPermanentDeleteConv={props.onPermanentDeleteConv} onEmptyTrash={props.onEmptyTrash}
      />
      <SidebarFooterBar
        settingsActive={s.activeNav === 'settings'} connectionStatus={s.connectionStatus} health={s.health} theme={s.theme}
        activeRemoteProfile={activeRemoteProfile}
        onToggleSettings={props.onToggleSettings} onOpenRuntimeSettings={props.onOpenRuntimeSettings}
        onToggleTheme={() => daemonStore.toggleTheme()} onCollapseSidebar={props.onCollapseSidebar}
      />
      <SidebarResizeHandle currentWidth={s.sidebarWidth} />
    </div>
  );
}

function SidebarModalOverlays({
  renamingConv, onCloseRename,
  deletingConv, onCloseDelete,
  emptyTrashOpen, trashedCount, onCloseEmptyTrash,
  restoreGroupsOpen, onCloseRestoreGroups,
  trashDialogProps,
}: {
  renamingConv: ConversationRecord | null; onCloseRename: () => void;
  deletingConv: ConversationRecord | null; onCloseDelete: () => void;
  emptyTrashOpen: boolean; trashedCount: number; onCloseEmptyTrash: () => void;
  restoreGroupsOpen: boolean; onCloseRestoreGroups: () => void;
  trashDialogProps: ConfirmTrashRunningDialogProps;
}) {
  return (
    <>
      <ConversationRenameDialog conversation={renamingConv} onClose={onCloseRename} />
      <ConversationDeleteDialog conversation={deletingConv} onClose={onCloseDelete} />
      <ConversationEmptyTrashDialog open={emptyTrashOpen} trashedCount={trashedCount} onClose={onCloseEmptyTrash} />
      <RestoreBundledGroupsDialog open={restoreGroupsOpen} onClose={onCloseRestoreGroups} />
      <ConfirmTrashRunningDialog {...trashDialogProps} />
    </>
  );
}

function useSidebarNavActions(
  data: SidebarDerivedData,
  isMobile: boolean,
  closeMobileSidebar: () => void,
  onClosePeek?: () => void,
) {
  const { s, sortedAll } = data;
  const selectConv = useCallback((id: string): void => {
    if (s.activeNav !== 'chat') daemonStore.setActiveNav('chat');
    void daemonStore.selectConversation(id);
    if (isMobile) closeMobileSidebar();
    else onClosePeek?.();
  }, [s.activeNav, isMobile, closeMobileSidebar, onClosePeek]);
  const toggleSettings = useCallback((): void => {
    if (s.activeNav === 'settings') daemonStore.closeSettings();
    else daemonStore.openSettings();
    if (isMobile) closeMobileSidebar();
  }, [s.activeNav, isMobile, closeMobileSidebar]);
  const activatePartner = (p: RegisteredPartnerRecord): void => {
    void activatePartnerConversation(p, sortedAll, s.defaultCwd, s.connectionStatus, selectConv);
  };
  return { selectConv, toggleSettings, activatePartner };
}

function resolveSidebarCollapseAction(
  isMobile: boolean,
  peekMode: boolean,
  closeMobileSidebar: () => void,
  onClosePeek?: () => void,
  onToggleCollapse?: () => void,
): void {
  if (isMobile) closeMobileSidebar();
  else if (peekMode) onClosePeek?.();
  else if (onToggleCollapse) onToggleCollapse();
  else daemonStore.toggleSidebarCollapsed();
}

function useSidebarModalState() {
  const [renamingConv, setRenamingConv] = useState<ConversationRecord | null>(null);
  const [deletingConv, setDeletingConv] = useState<ConversationRecord | null>(null);
  const [emptyTrashOpen, setEmptyTrashOpen] = useState(false);
  const [restoreGroupsOpen, setRestoreGroupsOpen] = useState(false);
  const trashGuard = useGuardedTrashConversation({
    onTrashed: (conv) => showToast({ kind: 'info', title: i18n.t('sidebar:rowActions.trashedToast'), detail: conv.title }),
  });
  return {
    renamingConv, setRenamingConv, deletingConv, setDeletingConv,
    emptyTrashOpen, setEmptyTrashOpen, restoreGroupsOpen, setRestoreGroupsOpen, trashGuard,
  };
}

export function SidebarPane(props: SidebarPaneProps) {
  const {
    className = '', effectiveCollapsed, peekState = 'idle', peekVisible = false,
    onPeekMouseEnter, onPeekMouseLeave, onClosePeek, onToggleCollapse, onToggleSidebar, onClearHoverLock,
  } = props;
  const data = useSidebarDerivedData(effectiveCollapsed);
  const { s } = data;
  const { isMobile, closeMobileSidebar } = useMobileNav();
  const {
    renamingConv, setRenamingConv, deletingConv, setDeletingConv,
    emptyTrashOpen, setEmptyTrashOpen, restoreGroupsOpen, setRestoreGroupsOpen, trashGuard,
  } = useSidebarModalState();
  const activeShortcutConv = s.activeNav === 'chat' ? (s.conversations.find((c) => c.id === s.activeConversationId) ?? null) : null;
  useSidebarConversationShortcuts(activeShortcutConv, showToast, trashGuard.requestTrash);

  const peekMode = (effectiveCollapsed ?? s.sidebarCollapsed) && !isMobile;
  const { selectConv, toggleSettings, activatePartner } = useSidebarNavActions(data, isMobile, closeMobileSidebar, onClosePeek);
  const handleCollapse = () => resolveSidebarCollapseAction(isMobile, peekMode, closeMobileSidebar, onClosePeek, onToggleCollapse);
  const handleHeaderToggle = () => (isMobile ? closeMobileSidebar() : onToggleSidebar ? onToggleSidebar() : handleCollapse());
  const openRuntimeSettings = () => { daemonStore.openSettings('daemon'); if (isMobile) closeMobileSidebar(); };

  return (
    <>
      <ExpandedSidebarView
        data={data} unimportedCount={countUnimportedCandidates(s.importScan)}
        onOpenRuntimeSettings={openRuntimeSettings} onToggleSettings={toggleSettings}
        onSelectConversation={selectConv} onActivatePartner={activatePartner}
        className={className} searchOpenSignal={0}
        peekMode={peekMode} peekState={peekState} peekVisible={peekVisible}
        onPeekMouseEnter={onPeekMouseEnter} onPeekMouseLeave={onPeekMouseLeave} onClosePeek={onClosePeek}
        onToggleSidebar={handleHeaderToggle} onClearHoverLock={onClearHoverLock} onCollapseSidebar={handleCollapse}
        onRenameConv={setRenamingConv} onTrashConv={trashGuard.requestTrash} onPermanentDeleteConv={setDeletingConv}
        onEmptyTrash={() => setEmptyTrashOpen(true)} onRestoreBundledGroups={() => setRestoreGroupsOpen(true)}
      />
      <SidebarModalOverlays
        renamingConv={renamingConv} onCloseRename={() => setRenamingConv(null)}
        deletingConv={deletingConv} onCloseDelete={() => setDeletingConv(null)}
        emptyTrashOpen={emptyTrashOpen} trashedCount={data.trashedConvs.length} onCloseEmptyTrash={() => setEmptyTrashOpen(false)}
        restoreGroupsOpen={restoreGroupsOpen} onCloseRestoreGroups={() => setRestoreGroupsOpen(false)}
        trashDialogProps={trashGuard.dialogProps}
      />
    </>
  );
}
