/**
 * Purpose: Auxiliary chrome helpers for SidebarPane (draggable width resizer, archived drawer, top-nav wrapper, and multi-select overlays).
 * Context: Keeps SidebarPane.tsx compact and well within the 495-line architecture budget.
 * Exports/Usage: Export SidebarResizeHandle, ArchivedConversationsDrawer, ExpandedSidebarTopNav, and SidebarMultiSelectOverlays.
 * Prerequisites: React 19, lucide-react, ../../store/daemonStore.ts, ./ProjectGroupSection.tsx.
 */
import { useState, type MouseEvent as ReactMouseEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { Archive, ChevronDown, ChevronRight } from 'lucide-react';
import { SIDEBAR_WIDTH_DEFAULT, daemonStore } from '../../store/daemonStore.ts';
import type { ConversationRecord } from '../../types/index.ts';
import { BatchConversationActionDialog } from './BatchConversationActionDialog.tsx';
import { ConversationBatchMenu } from './ConversationBatchMenu.tsx';
import { renderConversationRows, type ConversationListProps } from './ProjectGroupSection.tsx';
import { requestOpenCommandPalette, SidebarTopNav } from './SidebarTopNav.tsx';
import type { useSidebarMultiSelect, UseSidebarMultiSelectInput } from './useSidebarMultiSelect.ts';
import type { useSidebarStoreSlices } from './useSidebarStoreSlices.ts';
import type { SidebarViewOptions } from './sidebarViewOptions.ts';
import type { SidebarConversationGroup } from './sidebarViewOptions.ts';
import type { ResolvedSubagentStatusEntry } from '../../store/subagentResolvedStatusStore.ts';

export function buildSidebarMultiSelectInput(data: {
  readonly s: ReturnType<typeof useSidebarStoreSlices>;
  readonly groupChats: readonly ConversationRecord[];
  readonly groupChatsCollapsed: boolean;
  readonly pinned: readonly ConversationRecord[];
  readonly pinnedSet: ReadonlySet<string>;
  readonly conversationGroups: readonly SidebarConversationGroup[];
  readonly automationConvs: readonly ConversationRecord[];
  readonly archivedConvs: readonly ConversationRecord[];
  readonly viewOptions: SidebarViewOptions;
  readonly effectiveReadSeqByConv: Record<string, number>;
  readonly resolvedStatuses: ReadonlyMap<string, ResolvedSubagentStatusEntry>;
}): UseSidebarMultiSelectInput {
  const { s, viewOptions } = data;
  const showAutomation = viewOptions.originFilter === 'automation' || (viewOptions.originFilter === 'all' && viewOptions.showAutomationTasks);
  return {
    conversations: s.conversations, groupChats: data.groupChats, groupChatsCollapsed: data.groupChatsCollapsed,
    pinned: data.pinned, pinnedSet: data.pinnedSet, conversationGroups: data.conversationGroups,
    automationConvs: data.automationConvs, showAutomation, archivedConvs: data.archivedConvs,
    viewOptions, searchQuery: s.sidebarSearchQuery,
    activeConversationId: s.activeNav === 'chat' ? s.activeConversationId : null,
    activeTurnsByScope: s.activeTurnsByScope, managedHarnessesByConv: s.managedHarnessesByConv,
    permissionsByConv: s.permissionsByConv, messagesByScope: s.messagesByScope,
    effectiveReadSeqByConv: data.effectiveReadSeqByConv, resolvedStatuses: data.resolvedStatuses,
  };
}

export function SidebarResizeHandle({ currentWidth }: { currentWidth: number }) {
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

export function ArchivedConversationsDrawer(
  props: ConversationListProps & {
    archivedConvs: readonly ConversationRecord[];
    open?: boolean;
    onToggleOpen?: () => void;
  },
) {
  const { t } = useTranslation('sidebar');
  const [localOpen, setLocalOpen] = useState(false);
  if (props.archivedConvs.length === 0) return null;
  const open = props.open ?? localOpen;
  const toggleOpen = props.onToggleOpen ?? (() => setLocalOpen((v) => !v));

  return (
    <section className="mbot-roster-section mbot-archived-section" aria-label={t('pane.archivedSectionAria')}>
      <button type="button" className="mbot-archived-toggle" aria-expanded={open} onClick={toggleOpen}>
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

export function ExpandedSidebarTopNav({
  s, unimportedCount, searchOpenSignal, closeIfMobile, onClosePeek,
}: {
  s: ReturnType<typeof useSidebarStoreSlices>;
  unimportedCount: number;
  searchOpenSignal: number;
  closeIfMobile: () => void;
  onClosePeek?: () => void;
}) {
  return (
    <SidebarTopNav
      activeNav={s.activeNav} activeConversationId={s.activeConversationId} searchQuery={s.sidebarSearchQuery}
      unimportedCount={unimportedCount} shortcuts={s.sidebarShortcuts} searchOpenSignal={searchOpenSignal}
      onNewCollaboration={() => { daemonStore.openNewCollaborationHome(); closeIfMobile(); }}
      onOpenCommandPalette={() => { closeIfMobile(); onClosePeek?.(); requestOpenCommandPalette(); }}
      onSearchQueryChange={(q) => daemonStore.setSidebarSearchQuery(q)}
      onOpenImportModal={() => { daemonStore.setImportModalOpen(true); closeIfMobile(); }}
      onSelectNav={(tab) => { daemonStore.setActiveNav(tab); closeIfMobile(); }}
    />
  );
}

export function SidebarMultiSelectOverlays({
  multiSelect,
}: {
  multiSelect: ReturnType<typeof useSidebarMultiSelect>;
}) {
  return (
    <>
      <ConversationBatchMenu
        open={multiSelect.batchMenuTarget !== null}
        target={multiSelect.batchMenuTarget}
        selectedCount={multiSelect.selectedCount}
        archiveMode={multiSelect.archiveResolution.mode}
        archiveTargetCount={multiSelect.archiveResolution.targets.length}
        hasTemporaryVisible={multiSelect.hasTemporaryVisible}
        busy={multiSelect.batchBusy}
        onClose={multiSelect.closeBatchMenu}
        onBatchArchive={() => void multiSelect.runBatchArchive()}
        onBatchTrash={multiSelect.requestBatchTrash}
        onBatchPermanentDelete={multiSelect.requestBatchPermanentDelete}
        onSelectAllTemporary={multiSelect.selectAllTemporary}
        onCancelMultiSelect={multiSelect.clearSelection}
      />
      <BatchConversationActionDialog
        pending={multiSelect.pendingConfirm}
        busy={multiSelect.batchBusy}
        onClose={multiSelect.cancelPendingConfirm}
        onConfirm={multiSelect.confirmPendingAction}
      />
    </>
  );
}
