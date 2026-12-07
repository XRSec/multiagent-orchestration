/**
 * Purpose: Flagship Cindy-style SidebarPane integrating clean brand header, decluttered SidebarTopNav, roster, fixed SidebarFooterBar, and 52px rail.
 * Context: Phase 5 IA keeps New Chat + Search at top, partner avatar strip + conversations in middle, and Settings/Theme/Collapse in fixed bottom bar.
 * Exports/Usage: Export SidebarPane and SidebarPaneProps.
 * Prerequisites: React 19, ../../components/ui/index.ts, ../../store/daemonStore.ts, ./SidebarFooterBar.tsx, ./sidebarSelectors.ts.
 */
import { useCallback, useEffect, useMemo, useState, type MouseEvent as ReactMouseEvent } from 'react';
import { Archive, ChevronDown, ChevronRight } from 'lucide-react';
import { Tooltip, showToast } from '../../components/ui/index.ts';
import { SIDEBAR_WIDTH_DEFAULT, daemonStore, useDaemonStore } from '../../store/daemonStore.ts';
import { readStoredLastReadSeq, writeStoredLastReadSeq } from '../../store/storage.ts';
import {
  resolveBrokerHealth,
  type ActivePartnerTurn,
  type ChatMessageRecord,
  type ConnectionStatus,
  type ConversationRecord,
  type PermissionTicketRecord,
  type RegisteredPartnerRecord,
  type ScopeKey,
} from '../../types/index.ts';
import {
  ConversationDeleteDialog,
  ConversationEmptyTrashDialog,
  ConversationRenameDialog,
  TrashConversationsDrawer,
} from './ConversationDialogs.tsx';
import { DaemonHealthDialog } from './DaemonHealthDialog.tsx';
import { PartnersRosterSection } from './PartnersRosterSection.tsx';
import {
  PinnedConversationsSection,
  ProjectGroupsSection,
  renderConversationRows,
  type ConversationListProps,
} from './ProjectGroupSection.tsx';
import { SidebarFooterBar } from './SidebarFooterBar.tsx';
import { SidebarIconRail } from './SidebarIconRail.tsx';
import { SidebarTopNav } from './SidebarTopNav.tsx';
import { useSidebarConversationShortcuts } from './conversationRowActions.ts';
import { useMobileNav } from './mobileNavContext.ts';
import {
  discoverSidebarProjects,
  filterSortAndGroupConversations,
  useSidebarViewOptions,
} from './sidebarViewOptions.ts';
import { partitionConversationsByLifecycle } from './sidebarShortcutsModel.ts';
import {
  countUnimportedCandidates, excludeDedicatedPartnerChats, filterConversationsByQuery, filterPartnersByQuery,
  getMaxConversationSeq, getPartnerDisplayName, matchesDedicatedPartner, partitionPinnedConversations, sortConversationsByMainActivity,
} from './sidebarSelectors.ts';
import './sidebar.css';

export interface SidebarPaneProps {
  className?: string;
  effectiveCollapsed?: boolean;
  onExpandFromRail?: () => void;
}

const CONNECTION_LABELS: Record<ConnectionStatus, string> = {
  connected: '在线',
  connecting: '连接中',
  reconnecting: '重连中',
  offline: '离线',
};

interface SidebarHeaderProps {
  connectionStatus: ConnectionStatus;
  brokerDegraded: boolean;
  statusLabel: string;
  statusTooltip: string;
  onOpenHealth: () => void;
}

function SidebarHeader(props: SidebarHeaderProps) {
  const dotState = props.connectionStatus === 'connected' && props.brokerDegraded ? 'reconnecting' : props.connectionStatus;
  const pulse = props.connectionStatus === 'connecting' ? ' mbot-thinking-pulse' : '';

  return (
    <header className="mbot-sidebar-header">
      <div className="mbot-sidebar-brand">
        <span className="mbot-sidebar-emblem" aria-hidden="true">M</span>
        <span className="mbot-sidebar-brand__title">MBot</span>
      </div>
      <Tooltip content={props.statusTooltip} side="bottom">
        <button type="button" className="mbot-sidebar-conn-btn" aria-label={props.statusTooltip} onClick={props.onOpenHealth}>
          <span className={`mbot-sidebar-conn-dot mbot-sidebar-conn-dot--${dotState}${pulse}`} aria-hidden="true" />
          <span>{props.statusLabel}</span>
        </button>
      </Tooltip>
    </header>
  );
}

function SidebarResizeHandle({ currentWidth }: { currentWidth: number }) {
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
      aria-label="调整侧边栏宽度"
      onMouseDown={handleMouseDown}
      onDoubleClick={() => daemonStore.setSidebarWidth(SIDEBAR_WIDTH_DEFAULT)}
      className={`mbot-sidebar-resizer${dragging ? ' mbot-sidebar-resizer--active' : ''}`}
    />
  );
}

function ArchivedConversationsDrawer(props: ConversationListProps & { archivedConvs: readonly ConversationRecord[] }) {
  const [open, setOpen] = useState(false);
  if (props.archivedConvs.length === 0) return null;

  return (
    <section className="mbot-roster-section mbot-archived-section" aria-label="已归档对话">
      <button type="button" className="mbot-archived-toggle" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
        <span className="mbot-archived-toggle__left">
          {open ? <ChevronDown size={13} aria-hidden="true" /> : <ChevronRight size={13} aria-hidden="true" />}
          <Archive size={12} aria-hidden="true" />
          <span>已归档 ({props.archivedConvs.length})</span>
        </span>
      </button>
      {open ? renderConversationRows(props.archivedConvs, props) : null}
    </section>
  );
}

function useSidebarDerivedData(collapsedOverride?: boolean) {
  const s = useDaemonStore((state) => state);
  const [readOverrides, setReadOverrides] = useState<Record<string, number>>(() => readStoredLastReadSeq());
  const isCollapsed = collapsedOverride ?? s.sidebarCollapsed;

  useEffect(() => {
    document.documentElement.style.setProperty('--mbot-sidebar-w', isCollapsed ? '52px' : `${s.sidebarWidth}px`);
  }, [isCollapsed, s.sidebarWidth]);

  const effectiveReadSeqByConv = useMemo(() => {
    const merged: Record<string, number> = { ...s.lastReadSeqByConv };
    for (const [id, seq] of Object.entries(readOverrides)) {
      if (seq > (merged[id] ?? 0)) merged[id] = seq;
    }
    return merged;
  }, [s.lastReadSeqByConv, readOverrides]);

  const sortedAll = useMemo(() => sortConversationsByMainActivity(s.conversations, s.messagesByScope), [s.conversations, s.messagesByScope]);
  const nonDedicatedConvs = useMemo(() => excludeDedicatedPartnerChats(sortedAll), [sortedAll]);
  const filteredPartners = useMemo(() => filterPartnersByQuery(s.partners, s.sidebarSearchQuery), [s.partners, s.sidebarSearchQuery]);
  const filteredConvs = useMemo(() => filterConversationsByQuery(nonDedicatedConvs, s.partners, s.messagesByScope, s.sidebarSearchQuery), [nonDedicatedConvs, s.partners, s.messagesByScope, s.sidebarSearchQuery]);
  const { active: activeConvs, archived: archivedConvs, trashed: trashedConvs } = useMemo(
    () => partitionConversationsByLifecycle(filteredConvs),
    [filteredConvs],
  );
  const viewOptions = useSidebarViewOptions();
  const { pinned, regular } = useMemo(() => partitionPinnedConversations(activeConvs, s.pinnedConversationIds), [activeConvs, s.pinnedConversationIds]);
  const discoveredProjects = useMemo(() => discoverSidebarProjects(activeConvs, s.messagesByScope), [activeConvs, s.messagesByScope]);
  const conversationGroups = useMemo(() => filterSortAndGroupConversations({
    conversations: regular, options: viewOptions, partners: s.partners, messagesByScope: s.messagesByScope,
    activeTurnsByScope: s.activeTurnsByScope, managedHarnessesByConv: s.managedHarnessesByConv,
    permissionsByConv: s.permissionsByConv, effectiveReadSeqByConv, activeConversationId: s.activeConversationId,
  }), [regular, viewOptions, s.partners, s.messagesByScope, s.activeTurnsByScope, s.managedHarnessesByConv, s.permissionsByConv, effectiveReadSeqByConv, s.activeConversationId]);

  const markRead = useCallback((conversationId: string): void => {
    const maxSeq = getMaxConversationSeq(conversationId, s.latestSeq, s.messagesByScope);
    setReadOverrides((prev) => {
      const next = { ...s.lastReadSeqByConv, ...prev, [conversationId]: maxSeq };
      writeStoredLastReadSeq(next);
      return next;
    });
  }, [s.latestSeq, s.messagesByScope, s.lastReadSeqByConv]);

  return { s, viewOptions, sortedAll, filteredPartners, pinned, regular, discoveredProjects, conversationGroups, archivedConvs, trashedConvs, effectiveReadSeqByConv, markRead };
}

type SidebarDerivedData = ReturnType<typeof useSidebarDerivedData>;

interface ExpandedSidebarViewProps {
  className: string;
  data: SidebarDerivedData;
  brokerDegraded: boolean;
  statusLabel: string;
  statusTooltip: string;
  unimportedCount: number;
  searchOpenSignal: number;
  onOpenHealth: () => void;
  onToggleSettings: () => void;
  onSelectConversation: (id: string) => void;
  onActivatePartner: (p: RegisteredPartnerRecord) => void;
  onRenameConv: (conv: ConversationRecord) => void;
  onPermanentDeleteConv: (conv: ConversationRecord) => void;
  onEmptyTrash: () => void;
}

async function activatePartnerConversation(
  partner: RegisteredPartnerRecord,
  sortedAll: readonly ConversationRecord[],
  defaultCwd: string,
  connectionStatus: ConnectionStatus,
  selectConv: (id: string) => void,
): Promise<void> {
  const active = sortedAll.filter((c) => !c.archivedAt && !c.trashedAt);
  const existingDm = active.find((c) => matchesDedicatedPartner(c, partner.partnerId));
  if (existingDm) { selectConv(existingDm.id); return; }
  if (connectionStatus === 'offline') { daemonStore.openNewCollaborationHome(); return; }
  try {
    await daemonStore.createConversation({
      kind: 'group',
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

function SidebarScrollRoster(props: {
  data: SidebarDerivedData;
  onSelectConversation: (id: string) => void;
  onActivatePartner: (p: RegisteredPartnerRecord) => void;
  onNewInProject: (cwd: string) => void;
  onRenameConv: (conv: ConversationRecord) => void;
  onPermanentDeleteConv: (conv: ConversationRecord) => void;
  onEmptyTrash: () => void;
}) {
  const { s, viewOptions, sortedAll, filteredPartners, pinned, discoveredProjects, conversationGroups, archivedConvs, trashedConvs, effectiveReadSeqByConv, markRead } = props.data;
  const listProps: ConversationListProps = {
    pinnedSet: new Set(s.pinnedConversationIds),
    searchQuery: s.sidebarSearchQuery, partners: s.partners, messagesByScope: s.messagesByScope,
    activeTurnsByScope: s.activeTurnsByScope, managedHarnessesByConv: s.managedHarnessesByConv,
    permissionsByConv: s.permissionsByConv, effectiveReadSeqByConv,
    activeNav: s.activeNav, activeConversationId: s.activeConversationId,
    display: viewOptions.display, titleDisplay: viewOptions.titleDisplay, knownProjects: discoveredProjects,
    onSelect: props.onSelectConversation, onMarkRead: markRead, onRename: props.onRenameConv,
  };

  return (
    <div className="mbot-sidebar-scroll" role="region" aria-label="伙伴与项目对话">
      <PartnersRosterSection
        partners={filteredPartners} collapsed={s.partnersSectionCollapsed} sidebarWidth={s.sidebarWidth}
        searchQuery={s.sidebarSearchQuery} activeNav={s.activeNav} activeConversationId={s.activeConversationId}
        sortedConversations={sortedAll.filter((c) => !c.trashedAt)} activeTurnsByScope={s.activeTurnsByScope}
        permissionsByConv={s.permissionsByConv} messagesByScope={s.messagesByScope}
        effectiveReadSeqByConv={effectiveReadSeqByConv}
        onToggleCollapsed={(c) => daemonStore.setPartnersSectionCollapsed(c)}
        onActivatePartner={props.onActivatePartner}
      />
      <PinnedConversationsSection {...listProps} pinnedConvs={pinned} />
      <ProjectGroupsSection
        {...listProps}
        groups={conversationGroups}
        hasPinnedAbove={pinned.length > 0}
        viewOptions={viewOptions}
        discoveredProjects={discoveredProjects}
        onNewInProject={props.onNewInProject}
      />
      {viewOptions.display.showArchived ? <ArchivedConversationsDrawer {...listProps} archivedConvs={archivedConvs} /> : null}
      <TrashConversationsDrawer
        trashedConvs={trashedConvs} activeConversationId={s.activeNav === 'chat' ? s.activeConversationId : null}
        onSelect={props.onSelectConversation} onPermanentDelete={props.onPermanentDeleteConv} onEmptyTrash={props.onEmptyTrash}
      />
    </div>
  );
}

function ExpandedSidebarTopNav({
  s,
  unimportedCount,
  searchOpenSignal,
  closeIfMobile,
}: {
  s: SidebarDerivedData['s'];
  unimportedCount: number;
  searchOpenSignal: number;
  closeIfMobile: () => void;
}) {
  return (
    <SidebarTopNav
      activeNav={s.activeNav}
      activeConversationId={s.activeConversationId}
      searchQuery={s.sidebarSearchQuery}
      unimportedCount={unimportedCount}
      shortcuts={s.settings.sidebarShortcuts}
      searchOpenSignal={searchOpenSignal}
      onNewCollaboration={() => { daemonStore.openNewCollaborationHome(); closeIfMobile(); }}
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
  return (
    <div className={['mbot-sidebar-pane', props.className].filter(Boolean).join(' ')}>
      <SidebarHeader
        connectionStatus={s.connectionStatus}
        brokerDegraded={props.brokerDegraded}
        statusLabel={props.statusLabel}
        statusTooltip={props.statusTooltip}
        onOpenHealth={props.onOpenHealth}
      />
      <ExpandedSidebarTopNav
        s={s}
        unimportedCount={props.unimportedCount}
        searchOpenSignal={props.searchOpenSignal}
        closeIfMobile={closeIfMobile}
      />
      <SidebarScrollRoster
        data={props.data}
        onSelectConversation={props.onSelectConversation}
        onActivatePartner={props.onActivatePartner}
        onNewInProject={(cwd) => { daemonStore.openNewCollaborationHome(cwd); closeIfMobile(); }}
        onRenameConv={props.onRenameConv}
        onPermanentDeleteConv={props.onPermanentDeleteConv}
        onEmptyTrash={props.onEmptyTrash}
      />
      <SidebarFooterBar
        settingsActive={s.activeNav === 'settings'}
        connectionStatus={s.connectionStatus}
        health={s.health}
        theme={s.theme}
        onToggleSettings={props.onToggleSettings}
        onToggleTheme={() => daemonStore.toggleTheme()}
        onCollapseSidebar={() => {
          if (isMobile) closeMobileSidebar();
          else daemonStore.toggleSidebarCollapsed();
        }}
      />
      <SidebarResizeHandle currentWidth={s.sidebarWidth} />
    </div>
  );
}

function CollapsedSidebarRailBridge(props: {
  data: SidebarDerivedData;
  brokerDegraded: boolean;
  statusTooltip: string;
  unimportedCount: number;
  onOpenHealth: () => void;
  onToggleSettings: () => void;
  onExpandAndSearch: () => void;
  onSelectConversation: (id: string) => void;
  onActivatePartner: (p: RegisteredPartnerRecord) => void;
  onExpandSidebar: () => void;
}) {
  const { s, sortedAll, effectiveReadSeqByConv } = props.data;
  return (
    <SidebarIconRail
      connectionStatus={s.connectionStatus}
      health={s.health}
      brokerDegraded={props.brokerDegraded}
      statusTooltip={props.statusTooltip}
      theme={s.theme}
      activeNav={s.activeNav}
      activeConversationId={s.activeConversationId}
      shortcuts={s.settings.sidebarShortcuts}
      unimportedCount={props.unimportedCount}
      partners={s.partners}
      sortedConversations={sortedAll.filter((c) => !c.archivedAt && !c.trashedAt)}
      pinnedConversationIds={s.pinnedConversationIds}
      activeTurnsByScope={s.activeTurnsByScope}
      permissionsByConv={s.permissionsByConv}
      messagesByScope={s.messagesByScope}
      effectiveReadSeqByConv={effectiveReadSeqByConv}
      onOpenHealth={props.onOpenHealth}
      onNewCollaboration={() => daemonStore.openNewCollaborationHome()}
      onExpandAndSearch={props.onExpandAndSearch}
      onOpenImportModal={() => daemonStore.setImportModalOpen(true)}
      onSelectNav={(tab) => daemonStore.setActiveNav(tab)}
      onToggleSettings={props.onToggleSettings}
      onPartnerActivate={props.onActivatePartner}
      onSelectConversation={props.onSelectConversation}
      onToggleTheme={() => daemonStore.toggleTheme()}
      onExpandSidebar={props.onExpandSidebar}
    />
  );
}

function SidebarModalOverlays({
  healthOpen, onCloseHealth,
  renamingConv, onCloseRename,
  deletingConv, onCloseDelete,
  emptyTrashOpen, trashedCount, onCloseEmptyTrash,
}: {
  healthOpen: boolean; onCloseHealth: () => void;
  renamingConv: ConversationRecord | null; onCloseRename: () => void;
  deletingConv: ConversationRecord | null; onCloseDelete: () => void;
  emptyTrashOpen: boolean; trashedCount: number; onCloseEmptyTrash: () => void;
}) {
  return (
    <>
      <DaemonHealthDialog open={healthOpen} onClose={onCloseHealth} />
      <ConversationRenameDialog conversation={renamingConv} onClose={onCloseRename} />
      <ConversationDeleteDialog conversation={deletingConv} onClose={onCloseDelete} />
      <ConversationEmptyTrashDialog open={emptyTrashOpen} trashedCount={trashedCount} onClose={onCloseEmptyTrash} />
    </>
  );
}

function useSidebarNavActions(
  data: SidebarDerivedData,
  isMobile: boolean,
  closeMobileSidebar: () => void,
  onExpandFromRail?: () => void,
) {
  const { s, sortedAll } = data;
  const expandSidebar = () => (onExpandFromRail ? onExpandFromRail() : daemonStore.setSidebarCollapsed(false));
  const selectConv = useCallback((id: string): void => {
    if (s.activeNav !== 'chat') daemonStore.setActiveNav('chat');
    void daemonStore.selectConversation(id);
    if (isMobile) closeMobileSidebar();
  }, [s.activeNav, isMobile, closeMobileSidebar]);
  const toggleSettings = useCallback((): void => {
    if (s.activeNav === 'settings') daemonStore.closeSettings();
    else daemonStore.openSettings();
    if (isMobile) closeMobileSidebar();
  }, [s.activeNav, isMobile, closeMobileSidebar]);
  const activatePartner = (p: RegisteredPartnerRecord): void => {
    void activatePartnerConversation(p, sortedAll, s.settings.defaultCwd, s.connectionStatus, selectConv);
  };
  return { expandSidebar, selectConv, toggleSettings, activatePartner };
}

export function SidebarPane({ className = '', effectiveCollapsed, onExpandFromRail }: SidebarPaneProps) {
  const data = useSidebarDerivedData(effectiveCollapsed);
  const { s } = data;
  const { isMobile, closeMobileSidebar } = useMobileNav();
  const [healthOpen, setHealthOpen] = useState(false);
  const [searchOpenSignal, setSearchOpenSignal] = useState(0);
  const [renamingConv, setRenamingConv] = useState<ConversationRecord | null>(null);
  const [deletingConv, setDeletingConv] = useState<ConversationRecord | null>(null);
  const [emptyTrashOpen, setEmptyTrashOpen] = useState(false);
  const activeShortcutConv = s.activeNav === 'chat' ? (s.conversations.find((c) => c.id === s.activeConversationId) ?? null) : null;
  useSidebarConversationShortcuts(activeShortcutConv, showToast);

  const broker = resolveBrokerHealth(s.health);
  const brokerDegraded = broker.available && !broker.healthy;
  const statusLabel = brokerDegraded ? 'Broker 异常' : CONNECTION_LABELS[s.connectionStatus];
  const statusTooltip = `Daemon：${CONNECTION_LABELS[s.connectionStatus]} · ${broker.label}（点击查看诊断）`;
  const isRail = effectiveCollapsed ?? s.sidebarCollapsed;
  const { expandSidebar, selectConv, toggleSettings, activatePartner } = useSidebarNavActions(data, isMobile, closeMobileSidebar, onExpandFromRail);
  const shared = {
    data, brokerDegraded, statusTooltip, unimportedCount: countUnimportedCandidates(s.importScan),
    onOpenHealth: () => setHealthOpen(true), onToggleSettings: toggleSettings,
    onSelectConversation: selectConv, onActivatePartner: activatePartner,
  };

  return (
    <>
      {isRail && !isMobile ? (
        <CollapsedSidebarRailBridge
          {...shared} onExpandSidebar={expandSidebar}
          onExpandAndSearch={() => { expandSidebar(); setSearchOpenSignal((n) => n + 1); }}
        />
      ) : (
        <ExpandedSidebarView {...shared} className={className} statusLabel={statusLabel} searchOpenSignal={searchOpenSignal} onRenameConv={setRenamingConv} onPermanentDeleteConv={setDeletingConv} onEmptyTrash={() => setEmptyTrashOpen(true)} />
      )}
      <SidebarModalOverlays
        healthOpen={healthOpen} onCloseHealth={() => setHealthOpen(false)}
        renamingConv={renamingConv} onCloseRename={() => setRenamingConv(null)}
        deletingConv={deletingConv} onCloseDelete={() => setDeletingConv(null)}
        emptyTrashOpen={emptyTrashOpen} trashedCount={data.trashedConvs.length} onCloseEmptyTrash={() => setEmptyTrashOpen(false)}
      />
    </>
  );
}
