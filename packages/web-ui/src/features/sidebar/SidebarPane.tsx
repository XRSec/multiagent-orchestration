/**
 * Purpose: Flagship Cindy-style SidebarPane integrating clean brand header, decluttered SidebarTopNav, roster, fixed SidebarFooterBar, and 52px rail.
 * Context: Phase 5 IA keeps New Chat + Search at top, partner avatar strip + conversations in middle, and Settings/Theme/Collapse in fixed bottom bar.
 * Exports/Usage: Export SidebarPane and SidebarPaneProps.
 * Prerequisites: React 19, ../../components/ui/index.ts, ../../store/daemonStore.ts, ./SidebarFooterBar.tsx, ./sidebarSelectors.ts.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { PanelLeftClose, PanelLeftOpen } from 'lucide-react';
import { i18n } from '../../i18n/index.ts';
import { showToast } from '../../components/ui/index.ts';
import { daemonStore } from '../../store/daemonStore.ts';
import { splitPaneStore, useSplitPaneState, useSplitViewportEligible } from '../../store/splitPaneStore.ts';
import { LOCAL_SERVER_ID, useServerProfilesStore, type ServerProfilesState } from '../../store/serverProfilesStore.ts';

const selectActiveRemoteProfile = (st: ServerProfilesState) =>
  st.activeServerId === LOCAL_SERVER_ID ? null : (st.profiles.find((p) => p.id === st.activeServerId) ?? null);
import { useResolvedSubagentStatuses, type ResolvedSubagentStatusEntry } from '../../store/subagentResolvedStatusStore.ts';
import { useSidebarStoreSlices, type SidebarStoreSlices } from './useSidebarStoreSlices.ts';
import type { ChatMessageRecord, ConnectionStatus, ConversationRecord, RegisteredPartnerRecord, ScopeKey } from '../../types/index.ts';
import type { ConversationMultiSelectBinding } from './sidebarMultiSelectModel.ts';
import { ConversationDeleteDialog, ConversationEmptyTrashDialog, ConversationRenameDialog, TrashConversationsDrawer } from './ConversationDialogs.tsx';
import { ConfirmTrashRunningDialog, useGuardedTrashConversation, type ConfirmTrashRunningDialogProps } from '../chat/ConfirmTrashRunningDialog.tsx';
import { AutomationTasksSection } from './AutomationTasksSection.tsx';
import { GroupChatsSection } from './GroupChatsSection.tsx';
import { PartnersRosterSection } from './PartnersRosterSection.tsx';
import { indexActiveTurnsByConversation, PinnedConversationsSection, ProjectGroupsSection, type ConversationListProps } from './ProjectGroupSection.tsx';
import { RestoreBundledGroupsDialog } from './RestoreBundledGroupsDialog.tsx';
import { SidebarBatchSelectionBar } from './SidebarBatchSelectionBar.tsx';
import { SidebarFooterBar } from './SidebarFooterBar.tsx';
import { ArchivedConversationsDrawer, buildSidebarMultiSelectInput, ExpandedSidebarTopNav, SidebarMultiSelectOverlays, SidebarResizeHandle } from './SidebarPaneChrome.tsx';
import { useSidebarMultiSelect } from './useSidebarMultiSelect.ts';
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

function computeRootScopeFingerprint(messages: readonly ChatMessageRecord[]): string {
  const len = messages.length;
  if (len === 0) return '0';
  const last = messages[len - 1];
  return `${len}|${messages[0].id}|${last.id}|${last.streamSeq}|${last.createdAt}|${last.content.length}`;
}

function useGuardedRootMessages(messagesByScope: Record<ScopeKey, ChatMessageRecord[]>): Record<ScopeKey, ChatMessageRecord[]> {
  const guardRef = useRef<{
    raw: Record<ScopeKey, ChatMessageRecord[]> | null;
    stable: Record<ScopeKey, ChatMessageRecord[]>;
    fingerprints: Map<string, string>;
  }>({ raw: null, stable: messagesByScope, fingerprints: new Map() });
  const g = guardRef.current;
  if (g.raw === messagesByScope) return g.stable;
  g.raw = messagesByScope;
  let rootCount = 0;
  let changed = false;
  for (const key in messagesByScope) {
    if (!key.endsWith('::root')) continue;
    rootCount += 1;
    const fp = computeRootScopeFingerprint(messagesByScope[key]);
    if (g.fingerprints.get(key) !== fp) changed = true;
  }
  if (!changed && rootCount === g.fingerprints.size) return g.stable;
  g.fingerprints.clear();
  for (const key in messagesByScope) {
    if (key.endsWith('::root')) g.fingerprints.set(key, computeRootScopeFingerprint(messagesByScope[key]));
  }
  g.stable = messagesByScope;
  return messagesByScope;
}

function useSidebarGroupState(
  s: SidebarStoreSlices,
  rootMessages: Record<ScopeKey, ChatMessageRecord[]>,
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
      permissionsByConv: s.permissionsByConv, messagesByScope: rootMessages, lastReadSeqByConv: effectiveReadSeqByConv,
      resolvedStatuses,
    }),
    [activeConvs, viewOptions, pinnedIds, groupSortBy, s.activeConversationId, s.activeTurnsByScope, s.managedHarnessesByConv, s.permissionsByConv, rootMessages, effectiveReadSeqByConv, resolvedStatuses],
  );
  return { ...derived, groupChatsCollapsed, toggleGroupChatsCollapsed };
}

function useSidebarDerivedData(collapsedOverride?: boolean) {
  const s = useSidebarStoreSlices();
  const rootMessages = useGuardedRootMessages(s.messagesByScope);
  const splitState = useSplitPaneState();
  const splitViewportEligible = useSplitViewportEligible();
  const resolvedStatuses = useResolvedSubagentStatuses();
  const isCollapsed = collapsedOverride ?? s.sidebarCollapsed;
  useEffect(() => {
    document.documentElement.style.setProperty('--mbot-sidebar-w', isCollapsed ? '0px' : `${s.sidebarWidth}px`);
  }, [isCollapsed, s.sidebarWidth]);

  const effectiveReadSeqByConv = s.lastReadSeqByConv;
  const activeTurnsByConv = useMemo(() => indexActiveTurnsByConversation(s.activeTurnsByScope), [s.activeTurnsByScope]);
  const pinnedSet = useMemo(() => new Set(s.pinnedConversationIds), [s.pinnedConversationIds]);
  const sortedAll = useMemo(() => sortConversationsByMainActivity(s.conversations, rootMessages), [s.conversations, rootMessages]);
  const nonDedicatedConvs = useMemo(() => excludeDedicatedPartnerChats(sortedAll), [sortedAll]);
  const selectablePartners = useMemo(() => filterSelectablePartners(s.partners), [s.partners]);
  const filteredPartners = useMemo(() => filterPartnersByQuery(selectablePartners, s.sidebarSearchQuery), [selectablePartners, s.sidebarSearchQuery]);
  const filteredConvs = useMemo(() => filterConversationsByQuery(nonDedicatedConvs, s.partners, rootMessages, s.sidebarSearchQuery), [nonDedicatedConvs, s.partners, rootMessages, s.sidebarSearchQuery]);
  const { active: activeConvs, archived: archivedConvs, trashed: trashedConvs } = useMemo(() => partitionConversationsByLifecycle(filteredConvs), [filteredConvs]);
  const { primary: primaryActiveConvs, automation: automationConvs } = useMemo(() => partitionAutomationConversations(activeConvs), [activeConvs]);
  const viewOptions = useSidebarViewOptions();
  const groupState = useSidebarGroupState(s, rootMessages, pinnedSet, primaryActiveConvs, viewOptions, effectiveReadSeqByConv, resolvedStatuses);
  const { pinned, regular } = useMemo(() => partitionPinnedConversations(groupState.sessionConvs, s.pinnedConversationIds), [groupState.sessionConvs, s.pinnedConversationIds]);
  const discoveredProjects = useMemo(() => discoverSidebarProjects(groupState.sessionConvs, rootMessages), [groupState.sessionConvs, rootMessages]);
  const conversationGroups = useMemo(() => filterSortAndGroupConversations({
    conversations: regular, options: viewOptions, partners: s.partners, messagesByScope: rootMessages,
    activeTurnsByScope: s.activeTurnsByScope, managedHarnessesByConv: s.managedHarnessesByConv,
    permissionsByConv: s.permissionsByConv, effectiveReadSeqByConv, activeConversationId: s.activeConversationId,
    resolvedStatuses,
  }), [regular, viewOptions, s.partners, rootMessages, s.activeTurnsByScope, s.managedHarnessesByConv, s.permissionsByConv, effectiveReadSeqByConv, s.activeConversationId, resolvedStatuses]);

  const markRead = useCallback((conversationId: string): void => {
    daemonStore.markConversationRead(conversationId);
  }, []);

  return { s, rootMessages, activeTurnsByConv, splitState, splitViewportEligible, pinnedSet, viewOptions, sortedAll, selectablePartners, filteredPartners, groupChats: groupState.groupChats, collapsedGroupAttention: groupState.attention, groupChatsCollapsed: groupState.groupChatsCollapsed, toggleGroupChatsCollapsed: groupState.toggleGroupChatsCollapsed, pinned, regular, discoveredProjects, conversationGroups, automationConvs, archivedConvs, trashedConvs, effectiveReadSeqByConv, resolvedStatuses, markRead };
}

type SidebarDerivedData = ReturnType<typeof useSidebarDerivedData>;
type SidebarMultiSelectController = ReturnType<typeof useSidebarMultiSelect>;

interface ExpandedSidebarViewProps {
  className: string;
  data: SidebarDerivedData;
  multiSelect: SidebarMultiSelectController;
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

function useStableMultiSelectBinding(binding: ConversationMultiSelectBinding): ConversationMultiSelectBinding {
  const ref = useRef(binding);
  ref.current = binding;
  return useMemo<ConversationMultiSelectBinding>(() => ({
    active: binding.active,
    selectedIds: binding.selectedIds,
    hasTemporaryVisible: binding.hasTemporaryVisible,
    handleRowClick: (e, id) => ref.current.handleRowClick(e, id),
    handleRowContextMenu: (id, pt) => ref.current.handleRowContextMenu(id, pt),
    enterMultiSelect: (id) => ref.current.enterMultiSelect(id),
    selectAllTemporary: () => ref.current.selectAllTemporary(),
  }), [binding.active, binding.selectedIds, binding.hasTemporaryVisible]);
}

interface SidebarScrollRosterProps {
  data: SidebarDerivedData;
  multiSelect: SidebarMultiSelectController;
  onSelectConversation: (id: string) => void;
  onActivatePartner: (p: RegisteredPartnerRecord) => void;
  onCreateGroup: () => void;
  onRestoreBundledGroups: () => void;
  onNewInProject: (cwd: string) => void;
  onRenameConv: (conv: ConversationRecord) => void;
  onTrashConv: (conv: ConversationRecord) => void;
  onPermanentDeleteConv: (conv: ConversationRecord) => void;
  onEmptyTrash: () => void;
}

function SidebarScrollRoster(props: SidebarScrollRosterProps) {
  const { t } = useTranslation('sidebar');
  const { s, rootMessages, activeTurnsByConv, splitState, splitViewportEligible, pinnedSet, viewOptions, sortedAll, filteredPartners, groupChats, collapsedGroupAttention, groupChatsCollapsed, toggleGroupChatsCollapsed, pinned, discoveredProjects, conversationGroups, automationConvs, archivedConvs, trashedConvs, effectiveReadSeqByConv, resolvedStatuses, markRead } = props.data;
  const { sectionCollapse } = props.multiSelect;
  const stableMultiSelect = useStableMultiSelectBinding(props.multiSelect.rowBinding);
  const listProps = useMemo<ConversationListProps>(() => ({
    pinnedSet, searchQuery: s.sidebarSearchQuery, partners: s.partners,
    messagesByScope: rootMessages, activeTurnsByScope: s.activeTurnsByScope, activeTurnsByConv,
    managedHarnessesByConv: s.managedHarnessesByConv, permissionsByConv: s.permissionsByConv, effectiveReadSeqByConv,
    activeNav: s.activeNav, activeConversationId: s.activeConversationId,
    display: viewOptions.display, titleDisplay: viewOptions.titleDisplay, knownProjects: discoveredProjects,
    resolvedStatuses, multiSelect: stableMultiSelect, splitState, splitViewportEligible,
    onSelect: props.onSelectConversation, onMarkRead: markRead, onRename: props.onRenameConv, onTrash: props.onTrashConv,
  }), [pinnedSet, s.sidebarSearchQuery, s.partners, rootMessages, s.activeTurnsByScope, activeTurnsByConv, s.managedHarnessesByConv, s.permissionsByConv, effectiveReadSeqByConv, s.activeNav, s.activeConversationId, viewOptions.display, viewOptions.titleDisplay, discoveredProjects, resolvedStatuses, stableMultiSelect, splitState, splitViewportEligible, props.onSelectConversation, markRead, props.onRenameConv, props.onTrashConv]);
  const showAutomation = viewOptions.originFilter === 'automation' || (viewOptions.originFilter === 'all' && viewOptions.showAutomationTasks);

  return (
    <div className="mbot-sidebar-scroll" role="region" aria-label={t('pane.scrollRegionAria')}>
      <PartnersRosterSection
        partners={filteredPartners} collapsed={s.partnersSectionCollapsed} sidebarWidth={s.sidebarWidth}
        searchQuery={s.sidebarSearchQuery} activeNav={s.activeNav} activeConversationId={s.activeConversationId}
        sortedConversations={sortedAll.filter((c) => !c.trashedAt)} activeTurnsByScope={s.activeTurnsByScope}
        permissionsByConv={s.permissionsByConv} messagesByScope={rootMessages} effectiveReadSeqByConv={effectiveReadSeqByConv}
        onToggleCollapsed={(c) => daemonStore.setPartnersSectionCollapsed(c)} onActivatePartner={props.onActivatePartner}
      />
      <GroupChatsSection
        {...listProps} groupChats={groupChats} collapsed={groupChatsCollapsed} filterStatus={viewOptions.filterStatus}
        attention={collapsedGroupAttention} onToggleCollapsed={toggleGroupChatsCollapsed} onCreateGroup={props.onCreateGroup} onRestoreBundledGroups={props.onRestoreBundledGroups}
      />
      <PinnedConversationsSection {...listProps} pinnedConvs={pinned} />
      <ProjectGroupsSection
        {...listProps} groups={conversationGroups} hasPinnedAbove={pinned.length > 0} hasGroupChatsAbove={groupChats.length > 0}
        viewOptions={viewOptions} discoveredProjects={discoveredProjects} onNewInProject={props.onNewInProject}
        collapsedMap={sectionCollapse.projectCollapsedMap} onToggleGroupCollapse={sectionCollapse.onToggleProjectCollapse}
      />
      <AutomationTasksSection
        {...listProps} automationConvs={automationConvs} visible={showAutomation} forceExpanded={viewOptions.originFilter === 'automation'}
        collapsed={sectionCollapse.automationCollapsed} onToggleCollapsed={sectionCollapse.onToggleAutomationCollapsed}
      />
      {viewOptions.display.showArchived ? <ArchivedConversationsDrawer {...listProps} archivedConvs={archivedConvs} open={sectionCollapse.archivedOpen} onToggleOpen={sectionCollapse.onToggleArchivedOpen} /> : null}
      <TrashConversationsDrawer
        trashedConvs={trashedConvs} activeConversationId={s.activeNav === 'chat' ? s.activeConversationId : null}
        onSelect={props.onSelectConversation} onPermanentDelete={props.onPermanentDeleteConv} onEmptyTrash={props.onEmptyTrash}
      />
    </div>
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
      <SidebarBatchSelectionBar
        selectedCount={props.multiSelect.selectedCount}
        archiveMode={props.multiSelect.archiveResolution.mode}
        archiveTargetCount={props.multiSelect.archiveResolution.targets.length}
        busy={props.multiSelect.batchBusy}
        onArchive={() => void props.multiSelect.runBatchArchive()}
        onTrash={props.multiSelect.requestBatchTrash}
        onCancel={props.multiSelect.clearSelection}
      />
      <SidebarScrollRoster
        data={props.data} multiSelect={props.multiSelect} onSelectConversation={props.onSelectConversation} onActivatePartner={props.onActivatePartner}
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
  trashDialogProps, multiSelect,
}: {
  renamingConv: ConversationRecord | null; onCloseRename: () => void;
  deletingConv: ConversationRecord | null; onCloseDelete: () => void;
  emptyTrashOpen: boolean; trashedCount: number; onCloseEmptyTrash: () => void;
  restoreGroupsOpen: boolean; onCloseRestoreGroups: () => void;
  trashDialogProps: ConfirmTrashRunningDialogProps;
  multiSelect: SidebarMultiSelectController;
}) {
  return (
    <>
      <ConversationRenameDialog conversation={renamingConv} onClose={onCloseRename} />
      <ConversationDeleteDialog conversation={deletingConv} onClose={onCloseDelete} />
      <ConversationEmptyTrashDialog open={emptyTrashOpen} trashedCount={trashedCount} onClose={onCloseEmptyTrash} />
      <RestoreBundledGroupsDialog open={restoreGroupsOpen} onClose={onCloseRestoreGroups} />
      <ConfirmTrashRunningDialog {...trashDialogProps} />
      <SidebarMultiSelectOverlays multiSelect={multiSelect} />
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
    if (daemonStore.getState().activeNav !== 'chat') daemonStore.setActiveNav('chat');
    void splitPaneStore.selectConversationRespectingSplit(id);
    if (isMobile) closeMobileSidebar();
    else onClosePeek?.();
  }, [isMobile, closeMobileSidebar, onClosePeek]);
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
  const multiSelect = useSidebarMultiSelect(buildSidebarMultiSelectInput(data));

  const peekMode = (effectiveCollapsed ?? s.sidebarCollapsed) && !isMobile;
  const { selectConv, toggleSettings, activatePartner } = useSidebarNavActions(data, isMobile, closeMobileSidebar, onClosePeek);
  const handleCollapse = () => resolveSidebarCollapseAction(isMobile, peekMode, closeMobileSidebar, onClosePeek, onToggleCollapse);
  const handleHeaderToggle = () => (isMobile ? closeMobileSidebar() : onToggleSidebar ? onToggleSidebar() : handleCollapse());
  const openRuntimeSettings = () => { daemonStore.openSettings('daemon'); if (isMobile) closeMobileSidebar(); };

  return (
    <>
      <ExpandedSidebarView
        data={data} multiSelect={multiSelect} unimportedCount={countUnimportedCandidates(s.importScan)}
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
        trashDialogProps={trashGuard.dialogProps} multiSelect={multiSelect}
      />
    </>
  );
}
