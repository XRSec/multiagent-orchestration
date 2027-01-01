/**
 * Purpose: React hook managing sidebar Shift multi-select state, section collapse sync, pruning, Esc exit, batch context menu, running guard, and concurrent execution.
 * Context: Coordinates SidebarPane, ConversationRow, ConversationBatchMenu, SidebarBatchSelectionBar, and BatchConversationActionDialog without bloating SidebarPane.tsx.
 * Exports/Usage: Export useSidebarMultiSelect, UseSidebarMultiSelectInput, and UseSidebarMultiSelectResult.
 * Prerequisites: React 19, ../../store/daemonStore.ts, ../../components/ui/index.ts, ./sidebarMultiSelectModel.ts.
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import { showToast } from '../../components/ui/index.ts';
import { i18n } from '../../i18n/index.ts';
import { daemonStore } from '../../store/daemonStore.ts';
import type { ResolvedSubagentStatusEntry } from '../../store/subagentResolvedStatusStore.ts';
import type {
  ActivePartnerTurn,
  ChatMessageRecord,
  ConversationRecord,
  ManagedHarnessRunRecord,
  PermissionTicketRecord,
  ScopeKey,
} from '../../types/index.ts';
import { bucketConversationsByTree, useProjectStore } from '../projects/index.ts';
import { shouldRenderGroupChatsSection } from './bundledGroupsModel.ts';
import type { MenuPositionTarget } from './ConversationRowMenu.tsx';
import { readSidebarAutomationCollapsed, writeSidebarAutomationCollapsed } from './sidebarAutomationModel.ts';
import {
  areSelectionSetsEqual,
  collectVisibleConversationIds,
  computeShiftRangeSelection,
  findRunningConversationsInBatch,
  isTemporaryOrAutomationConversation,
  pruneSelectedConversationIds,
  resolveBatchArchiveAction,
  resolveContextMenuIntent,
  runBatchWithConcurrency,
  selectAllTemporaryConversationIds,
  toggleConversationSelection,
  type BatchArchiveResolution,
  type BatchConcurrencyResult,
  type BatchPendingConfirm,
  type ConversationMultiSelectBinding,
  type MultiSelectSelectionState,
  type RowClickEventLike,
  type VisibleProjectGroupEntry,
} from './sidebarMultiSelectModel.ts';
import { sortGroupChats, useSidebarSectionSort } from './sidebarSectionSort.ts';
import { mergeSidebarGroupsWithProjects } from './sidebarViewGrouping.ts';
import type { SidebarConversationGroup, SidebarViewOptions } from './sidebarViewOptions.ts';

const BATCH_CONCURRENCY = 4;
const EMPTY_SELECTION: MultiSelectSelectionState = { selectedIds: new Set(), anchorId: null };

export interface UseSidebarMultiSelectInput {
  readonly conversations: readonly ConversationRecord[];
  readonly groupChats: readonly ConversationRecord[];
  readonly groupChatsCollapsed: boolean;
  readonly pinned: readonly ConversationRecord[];
  readonly pinnedSet: ReadonlySet<string>;
  readonly conversationGroups: readonly SidebarConversationGroup[];
  readonly automationConvs: readonly ConversationRecord[];
  readonly showAutomation: boolean;
  readonly archivedConvs: readonly ConversationRecord[];
  readonly viewOptions: SidebarViewOptions;
  readonly searchQuery: string;
  readonly activeConversationId: string | null;
  readonly activeTurnsByScope: Record<ScopeKey, Record<string, ActivePartnerTurn>>;
  readonly managedHarnessesByConv?: Record<string, ManagedHarnessRunRecord[]>;
  readonly permissionsByConv: Record<string, PermissionTicketRecord[]>;
  readonly messagesByScope: Record<ScopeKey, ChatMessageRecord[]>;
  readonly effectiveReadSeqByConv: Record<string, number>;
  readonly resolvedStatuses: ReadonlyMap<string, ResolvedSubagentStatusEntry>;
}

function hasBlockingModalOverlay(): boolean {
  if (typeof document === 'undefined') return false;
  return Boolean(
    document.querySelector('.mbot-modal-scrim, .mbot-drawer-scrim, .mbot-file-viewer-scrim, .mbot-slot-picker-popover'),
  );
}

function showBatchToast(
  action: 'archive' | 'unarchive' | 'trash' | 'permanent-delete',
  result: BatchConcurrencyResult<ConversationRecord>,
): void {
  if (result.succeeded === 0 && result.failed > 0) {
    showToast({ kind: 'error', title: i18n.t('sidebar:multiSelect.toastAllFailed', { failed: result.failed }) });
    return;
  }
  const keyMap = {
    archive: { ok: 'sidebar:multiSelect.toastArchived', partial: 'sidebar:multiSelect.toastPartialArchive' },
    unarchive: { ok: 'sidebar:multiSelect.toastUnarchived', partial: 'sidebar:multiSelect.toastPartialUnarchive' },
    trash: { ok: 'sidebar:multiSelect.toastTrashed', partial: 'sidebar:multiSelect.toastPartialTrash' },
    'permanent-delete': { ok: 'sidebar:multiSelect.toastDeleted', partial: 'sidebar:multiSelect.toastPartialDelete' },
  } as const;
  if (result.failed > 0) {
    showToast({ kind: 'warning', title: i18n.t(keyMap[action].partial, { succeeded: result.succeeded, failed: result.failed }) });
    return;
  }
  if (result.succeeded > 0) {
    showToast({ kind: 'success', title: i18n.t(keyMap[action].ok, { count: result.succeeded }) });
  }
}

function toVisibleProjectGroupEntries(
  groups: readonly SidebarConversationGroup[],
  searchQuery: string,
  collapsedMap: Readonly<Record<string, boolean>>,
): VisibleProjectGroupEntry[] {
  const hasSearch = searchQuery.trim().length > 0;
  return groups.map((group) => {
    const project = group.project;
    const isWorktree = Boolean(
      group.kind === 'project' && project && (project.trees.length >= 2 || project.trees.some((t) => !t.isMain)),
    );
    return {
      groupKey: group.groupKey,
      kind: group.kind,
      expanded: group.kind === 'none' || hasSearch || !collapsedMap[group.groupKey],
      conversations: group.conversations,
      ...(isWorktree && project
        ? {
            worktreeBuckets: bucketConversationsByTree(project, group.conversations).map((b) => ({
              expanded: true,
              conversations: b.conversations,
            })),
          }
        : {}),
    };
  });
}

function useDerivedVisibleIds(
  input: UseSidebarMultiSelectInput,
  projectCollapsedMap: Readonly<Record<string, boolean>>,
  automationCollapsed: boolean,
  archivedOpen: boolean,
): string[] {
  const { groupSortBy } = useSidebarSectionSort();
  const projects = useProjectStore((s) => s.projects);
  const sortedGroupChats = useMemo(
    () => sortGroupChats(input.groupChats, groupSortBy, {
      pinnedIds: input.pinnedSet, activeConversationId: input.activeConversationId,
      activeTurnsByScope: input.activeTurnsByScope, managedHarnessesByConv: input.managedHarnessesByConv,
      permissionsByConv: input.permissionsByConv, messagesByScope: input.messagesByScope,
      lastReadSeqByConv: input.effectiveReadSeqByConv, resolvedStatuses: input.resolvedStatuses,
    }),
    [input.groupChats, groupSortBy, input.pinnedSet, input.activeConversationId, input.activeTurnsByScope, input.managedHarnessesByConv, input.permissionsByConv, input.messagesByScope, input.effectiveReadSeqByConv, input.resolvedStatuses],
  );
  const effectiveProjectGroups = useMemo(
    () => mergeSidebarGroupsWithProjects(input.conversationGroups, projects, input.viewOptions, input.searchQuery),
    [input.conversationGroups, projects, input.viewOptions, input.searchQuery],
  );
  return useMemo(() => {
    const hasSearch = input.searchQuery.trim().length > 0;
    const groupChatsVisible = shouldRenderGroupChatsSection({
      groupCount: sortedGroupChats.length, filterStatus: input.viewOptions.filterStatus, searchQuery: input.searchQuery,
    });
    return collectVisibleConversationIds({
      groupChats: sortedGroupChats,
      groupChatsExpanded: groupChatsVisible && !(input.groupChatsCollapsed && !hasSearch),
      pinnedConversations: input.pinned,
      projectGroups: toVisibleProjectGroupEntries(effectiveProjectGroups, input.searchQuery, projectCollapsedMap),
      automationConversations: input.automationConvs,
      automationVisible: input.showAutomation && input.automationConvs.length > 0,
      automationExpanded: !(automationCollapsed && !hasSearch && input.viewOptions.originFilter !== 'automation'),
      archivedConversations: input.archivedConvs,
      showArchived: input.viewOptions.display.showArchived,
      archivedExpanded: archivedOpen,
    });
  }, [sortedGroupChats, input.viewOptions, input.searchQuery, input.groupChatsCollapsed, input.pinned, effectiveProjectGroups, projectCollapsedMap, input.automationConvs, input.showAutomation, automationCollapsed, input.archivedConvs, archivedOpen]);
}

function useEscapeClearEffect(
  hasSelection: boolean,
  batchMenuOpen: boolean,
  pendingConfirmOpen: boolean,
  onCloseMenu: () => void,
  onClearSelection: () => void,
): void {
  useEffect(() => {
    if (!hasSelection || typeof window === 'undefined') return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape' || pendingConfirmOpen || hasBlockingModalOverlay()) return;
      event.preventDefault();
      if (batchMenuOpen) onCloseMenu();
      else onClearSelection();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [hasSelection, batchMenuOpen, pendingConfirmOpen, onCloseMenu, onClearSelection]);
}

interface SelectionInteractionParams {
  visibleIds: readonly string[];
  activeConversationId: string | null;
  conversationsById: ReadonlyMap<string, ConversationRecord>;
  selection: MultiSelectSelectionState;
  setSelection: React.Dispatch<React.SetStateAction<MultiSelectSelectionState>>;
  setBatchMenuTarget: (target: MenuPositionTarget | null) => void;
  clearSelection: () => void;
}

function useRowClickHandler(params: SelectionInteractionParams) {
  const { visibleIds, activeConversationId, selection, setSelection, setBatchMenuTarget } = params;
  return useCallback((event: RowClickEventLike, conversationId: string): boolean => {
    if (event.metaKey || event.ctrlKey) return false;
    if (event.shiftKey) {
      event.preventDefault();
      event.stopPropagation();
      if (typeof window !== 'undefined') window.getSelection?.()?.removeAllRanges();
      setBatchMenuTarget(null);
      setSelection((prev) => computeShiftRangeSelection({
        visibleIds, selectedIds: prev.selectedIds, anchorId: prev.anchorId, activeConversationId, targetId: conversationId,
      }));
      return true;
    }
    if (selection.selectedIds.size > 0) {
      event.preventDefault();
      event.stopPropagation();
      setBatchMenuTarget(null);
      setSelection((prev) => toggleConversationSelection(prev.selectedIds, conversationId));
      return true;
    }
    return false;
  }, [visibleIds, activeConversationId, selection.selectedIds.size, setBatchMenuTarget, setSelection]);
}

function useSelectionInteractions(params: SelectionInteractionParams) {
  const { visibleIds, conversationsById, selection, setSelection, setBatchMenuTarget, clearSelection } = params;
  const handleRowClick = useRowClickHandler(params);

  const handleRowContextMenu = useCallback((conversationId: string, pointer: { readonly x: number; readonly y: number }): boolean => {
    if (resolveContextMenuIntent(selection.selectedIds, conversationId) === 'batch') {
      setBatchMenuTarget({ anchorRect: null, pointer });
      return true;
    }
    if (selection.selectedIds.size > 0) clearSelection();
    return false;
  }, [selection.selectedIds, setBatchMenuTarget, clearSelection]);

  const enterMultiSelect = useCallback((conversationId: string): void => {
    setBatchMenuTarget(null);
    setSelection({ selectedIds: new Set([conversationId]), anchorId: conversationId });
  }, [setBatchMenuTarget, setSelection]);

  const selectAllTemporary = useCallback((): void => {
    setBatchMenuTarget(null);
    const next = selectAllTemporaryConversationIds(visibleIds, conversationsById);
    if (next.size === 0) {
      showToast({ kind: 'info', title: i18n.t('sidebar:multiSelect.toastNoTemporary') });
      return;
    }
    setSelection({ selectedIds: next, anchorId: visibleIds.find((id) => next.has(id)) ?? null });
  }, [visibleIds, conversationsById, setBatchMenuTarget, setSelection]);

  return { handleRowClick, handleRowContextMenu, enterMultiSelect, selectAllTemporary };
}

function useBatchRunner(clearSelection: () => void) {
  const [pendingConfirm, setPendingConfirm] = useState<BatchPendingConfirm | null>(null);
  const [batchBusy, setBatchBusy] = useState(false);

  const executeBatch = useCallback(async (
    action: 'archive' | 'unarchive' | 'trash' | 'permanent-delete',
    targets: readonly ConversationRecord[],
    worker: (conv: ConversationRecord) => Promise<unknown>,
  ): Promise<void> => {
    setBatchBusy(true);
    try {
      const result = await runBatchWithConcurrency(targets, BATCH_CONCURRENCY, worker);
      setPendingConfirm(null);
      clearSelection();
      showBatchToast(action, result);
    } finally {
      setBatchBusy(false);
    }
  }, [clearSelection]);

  return { pendingConfirm, setPendingConfirm, batchBusy, executeBatch };
}

function resolveDestructiveWorker(kind: 'trash' | 'permanent-delete') {
  return kind === 'trash'
    ? (c: ConversationRecord) => daemonStore.trashConversation(c.id)
    : (c: ConversationRecord) => daemonStore.deleteConversation(c.id, { permanent: true });
}

function useDestructiveBatchRequests(params: {
  selectedConversations: readonly ConversationRecord[];
  batchBusy: boolean;
  setBatchMenuTarget: (target: MenuPositionTarget | null) => void;
  setPendingConfirm: (next: BatchPendingConfirm | null) => void;
  executeBatch: (
    action: 'archive' | 'unarchive' | 'trash' | 'permanent-delete',
    targets: readonly ConversationRecord[],
    worker: (conv: ConversationRecord) => Promise<unknown>,
  ) => Promise<void>;
}) {
  const { selectedConversations, batchBusy, setBatchMenuTarget, setPendingConfirm, executeBatch } = params;

  const requestBatchTrash = useCallback((): void => {
    if (batchBusy || selectedConversations.length === 0) return;
    setBatchMenuTarget(null);
    const runningConvs = findRunningConversationsInBatch(selectedConversations, daemonStore.getState());
    if (runningConvs.length > 0) { setPendingConfirm({ kind: 'trash', targets: selectedConversations, runningConvs }); return; }
    void executeBatch('trash', selectedConversations, resolveDestructiveWorker('trash'));
  }, [batchBusy, selectedConversations, setBatchMenuTarget, executeBatch, setPendingConfirm]);

  const requestBatchPermanentDelete = useCallback((): void => {
    if (batchBusy || selectedConversations.length === 0) return;
    setBatchMenuTarget(null);
    const runningConvs = findRunningConversationsInBatch(selectedConversations, daemonStore.getState());
    setPendingConfirm({ kind: 'permanent-delete', targets: selectedConversations, runningConvs });
  }, [batchBusy, selectedConversations, setBatchMenuTarget, setPendingConfirm]);

  return { requestBatchTrash, requestBatchPermanentDelete };
}

function useBatchActionExecutor(params: {
  selectedConversations: readonly ConversationRecord[];
  archiveResolution: BatchArchiveResolution;
  setBatchMenuTarget: (target: MenuPositionTarget | null) => void;
  clearSelection: () => void;
}) {
  const { selectedConversations, archiveResolution, setBatchMenuTarget, clearSelection } = params;
  const { pendingConfirm, setPendingConfirm, batchBusy, executeBatch } = useBatchRunner(clearSelection);
  const { requestBatchTrash, requestBatchPermanentDelete } = useDestructiveBatchRequests({
    selectedConversations, batchBusy, setBatchMenuTarget, setPendingConfirm, executeBatch,
  });

  const runBatchArchive = useCallback(async (): Promise<void> => {
    if (batchBusy || archiveResolution.targets.length === 0) return;
    setBatchMenuTarget(null);
    const archived = archiveResolution.mode === 'archive';
    await executeBatch(archiveResolution.mode, archiveResolution.targets, (c) => daemonStore.setConversationArchived(c.id, archived));
  }, [batchBusy, archiveResolution, setBatchMenuTarget, executeBatch]);

  const confirmPendingAction = useCallback((): void => {
    if (!pendingConfirm || batchBusy) return;
    void executeBatch(pendingConfirm.kind, pendingConfirm.targets, resolveDestructiveWorker(pendingConfirm.kind));
  }, [pendingConfirm, batchBusy, executeBatch]);

  return {
    pendingConfirm, batchBusy, cancelPendingConfirm: () => { if (!batchBusy) setPendingConfirm(null); },
    runBatchArchive, requestBatchTrash, requestBatchPermanentDelete, confirmPendingAction,
  };
}

function useSectionCollapseState() {
  const [projectCollapsedMap, setProjectCollapsedMap] = useState<Record<string, boolean>>({});
  const [automationCollapsed, setAutomationCollapsed] = useState<boolean>(() => readSidebarAutomationCollapsed());
  const [archivedOpen, setArchivedOpen] = useState(false);
  const onToggleProjectCollapse = useCallback((groupKey: string): void => {
    setProjectCollapsedMap((prev) => ({ ...prev, [groupKey]: !prev[groupKey] }));
  }, []);
  const onToggleAutomationCollapsed = useCallback((next: boolean): void => {
    setAutomationCollapsed(next);
    writeSidebarAutomationCollapsed(next);
  }, []);
  const onToggleArchivedOpen = useCallback((): void => {
    setArchivedOpen((prev) => !prev);
  }, []);
  return {
    projectCollapsedMap, onToggleProjectCollapse,
    automationCollapsed, onToggleAutomationCollapsed,
    archivedOpen, onToggleArchivedOpen,
  };
}

function usePruneSelectionEffect(
  selection: MultiSelectSelectionState,
  visibleIds: readonly string[],
  setSelection: React.Dispatch<React.SetStateAction<MultiSelectSelectionState>>,
  setBatchMenuTarget: (target: MenuPositionTarget | null) => void,
): void {
  useEffect(() => {
    if (selection.selectedIds.size === 0) return;
    const pruned = pruneSelectedConversationIds(selection.selectedIds, selection.anchorId, visibleIds);
    if (!areSelectionSetsEqual(pruned.selectedIds, selection.selectedIds) || pruned.anchorId !== selection.anchorId) {
      setSelection(pruned);
      if (pruned.selectedIds.size === 0) setBatchMenuTarget(null);
    }
  }, [visibleIds, selection.selectedIds, selection.anchorId, setSelection, setBatchMenuTarget]);
}

export function useSidebarMultiSelect(input: UseSidebarMultiSelectInput) {
  const [selection, setSelection] = useState<MultiSelectSelectionState>(EMPTY_SELECTION);
  const [batchMenuTarget, setBatchMenuTarget] = useState<MenuPositionTarget | null>(null);
  const sectionCollapse = useSectionCollapseState();
  const visibleIds = useDerivedVisibleIds(
    input, sectionCollapse.projectCollapsedMap, sectionCollapse.automationCollapsed, sectionCollapse.archivedOpen,
  );
  const conversationsById = useMemo(() => new Map(input.conversations.map((c) => [c.id, c])), [input.conversations]);
  const clearSelection = useCallback((): void => { setSelection(EMPTY_SELECTION); setBatchMenuTarget(null); }, []);
  usePruneSelectionEffect(selection, visibleIds, setSelection, setBatchMenuTarget);

  const selectedConversations = useMemo(
    () => visibleIds.filter((id) => selection.selectedIds.has(id)).map((id) => conversationsById.get(id)).filter((c): c is ConversationRecord => Boolean(c)),
    [visibleIds, selection.selectedIds, conversationsById],
  );
  const mutableSelectedConversations = useMemo(
    () => selectedConversations.filter((c) => !c.dedicatedPartnerId?.trim() && c.kind !== 'group'),
    [selectedConversations],
  );
  const hasTemporaryVisible = useMemo(
    () => visibleIds.some((id) => { const c = conversationsById.get(id); return c ? isTemporaryOrAutomationConversation(c) : false; }),
    [visibleIds, conversationsById],
  );
  const archiveResolution = useMemo(() => resolveBatchArchiveAction(mutableSelectedConversations), [mutableSelectedConversations]);
  const executor = useBatchActionExecutor({ selectedConversations: mutableSelectedConversations, archiveResolution, setBatchMenuTarget, clearSelection });
  const interactions = useSelectionInteractions({
    visibleIds, activeConversationId: input.activeConversationId, conversationsById, selection, setSelection, setBatchMenuTarget, clearSelection,
  });
  useEscapeClearEffect(
    selection.selectedIds.size > 0, batchMenuTarget !== null, executor.pendingConfirm !== null,
    () => setBatchMenuTarget(null), clearSelection,
  );
  const rowBinding: ConversationMultiSelectBinding = useMemo(
    () => ({ active: selection.selectedIds.size > 0, selectedIds: selection.selectedIds, hasTemporaryVisible, ...interactions }),
    [selection.selectedIds, hasTemporaryVisible, interactions],
  );

  return {
    selectedCount: selection.selectedIds.size, archiveResolution, hasTemporaryVisible,
    batchMenuTarget, closeBatchMenu: () => setBatchMenuTarget(null), clearSelection,
    selectAllTemporary: interactions.selectAllTemporary, rowBinding, sectionCollapse, ...executor,
  };
}
