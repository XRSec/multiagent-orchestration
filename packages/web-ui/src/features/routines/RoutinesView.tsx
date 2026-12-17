/**
 * Purpose: Scheduled Routines workbench view with Cindy Table/Card dual-view switcher, status filter, and CRUD dialogs.
 * Context: Mounts inside App.tsx routines nav slot and coordinates mutations via daemonStore.
 * Exports/Usage: Export RoutinesView from './RoutinesView.tsx' or './index.ts'.
 * Prerequisites: React 19, lucide-react, ../../store/daemonStore.ts, ./RoutineTable.tsx, ./RoutineCard.tsx, ./RoutineFormDialog.tsx.
 */
import { useMemo, useState } from 'react';
import { CalendarClock, LayoutGrid, Plus, Search, Table2, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import {
  Badge,
  Button,
  Dialog,
  SegmentedControl,
  type SegmentedOption,
} from '../../components/ui/index.ts';
import { i18n } from '../../i18n/index.ts';
import { daemonStore, useDaemonStore } from '../../store/daemonStore.ts';
import type { CatalogModelEntry, RoutineRecord, SmartRouteRecord } from '../../types/index.ts';
import { RoutineCard, type RoutineRunFeedback } from './RoutineCard.tsx';
import { RoutineFormDialog } from './RoutineFormDialog.tsx';
import { RoutineTable } from './RoutineTable.tsx';
import {
  countRoutinesByCategory,
  filterRoutinesByCategory,
  formatRoutineDestinationBadge,
  resolveMemoryBatchToggleAction,
  resolveRoutineTargetConversationId,
  type MemoryBatchToggleAction,
  type RoutineCategoryFilter,
  type RoutineFilter,
  type RoutineViewMode,
} from './routineFormatters.ts';
import './routines.css';
import './routineFormExtras.css';

function buildCategoryOptions(
  counts: { all: number; business: number; memory: number },
  t: (key: string) => string,
): readonly SegmentedOption<RoutineCategoryFilter>[] {
  return [
    { value: 'all', label: <span className="mbot-routines-cat-tab"><span>{t('routines.categories.all')}</span><span className="mbot-routines-cat-count">{counts.all}</span></span> },
    { value: 'business', label: <span className="mbot-routines-cat-tab"><span>{t('routines.categories.business')}</span><span className="mbot-routines-cat-count">{counts.business}</span></span> },
    { value: 'memory', label: <span className="mbot-routines-cat-tab"><span>{t('routines.categories.memory')}</span><span className="mbot-routines-cat-count">{counts.memory}</span></span> },
  ];
}

function useRoutineRunAndToggle() {
  const [togglingId, setTogglingId] = useState<string | null>(null);
  const [batchToggling, setBatchToggling] = useState(false);
  const [runningId, setRunningId] = useState<string | null>(null);
  const [feedbackById, setFeedbackById] = useState<Record<string, RoutineRunFeedback>>({});

  const setFeedback = (id: string, feedback: RoutineRunFeedback): void => {
    setFeedbackById((prev) => ({ ...prev, [id]: feedback }));
  };

  const handleToggleEnabled = async (routineId: string, enabled: boolean): Promise<void> => {
    setTogglingId(routineId);
    try {
      await daemonStore.updateRoutine(routineId, { enabled });
    } catch (err) {
      setFeedback(routineId, { kind: 'error', message: err instanceof Error ? err.message : i18n.t('routines:routines.feedback.toggleFailed') });
    } finally {
      setTogglingId((curr) => (curr === routineId ? null : curr));
    }
  };

  const handleBatchToggle = async (action: MemoryBatchToggleAction): Promise<void> => {
    if (batchToggling || action.targetIds.length === 0) return;
    setBatchToggling(true);
    try {
      await Promise.all(action.targetIds.map((id) => handleToggleEnabled(id, action.nextEnabled)));
    } finally {
      setBatchToggling(false);
    }
  };

  const handleRunNow = async (routineId: string): Promise<void> => {
    setRunningId(routineId);
    try {
      const res = await daemonStore.triggerRoutineNow(routineId);
      const msg = res.suppressedIdle ? i18n.t('routines:routines.feedback.suppressedIdle') : i18n.t('routines:routines.feedback.triggered');
      setFeedback(routineId, { kind: res.suppressedIdle ? 'suppressed' : 'triggered', message: msg });
    } catch (err) {
      setFeedback(routineId, { kind: 'error', message: err instanceof Error ? err.message : i18n.t('routines:routines.feedback.runFailed') });
    } finally {
      setRunningId((curr) => (curr === routineId ? null : curr));
    }
  };

  return { togglingId, batchToggling, runningId, feedbackById, handleToggleEnabled, handleBatchToggle, handleRunNow };
}

function RoutinesFilterBar(props: {
  categoryCounts: { all: number; business: number; memory: number };
  categoryFilter: RoutineCategoryFilter; filter: RoutineFilter; searchQuery: string;
  batchAction: MemoryBatchToggleAction | null; batchToggling: boolean;
  onCategoryFilterChange: (next: RoutineCategoryFilter) => void;
  onFilterChange: (next: RoutineFilter) => void; onSearchChange: (next: string) => void;
  onBatchToggle: (action: MemoryBatchToggleAction) => void;
}) {
  const { t, i18n: activeI18n } = useTranslation('routines');
  const filterOptions: readonly SegmentedOption<RoutineFilter>[] = [
    { value: 'all', label: t('routines.filters.all') },
    { value: 'enabled', label: t('routines.filters.enabled') },
    { value: 'paused', label: t('routines.filters.paused') },
  ];
  const categoryOptions = useMemo(
    () => buildCategoryOptions(props.categoryCounts, (k) => t(k as never)),
    [props.categoryCounts, t, activeI18n.language],
  );
  return (
    <div className="mbot-routines-filterbar">
      <div className="mbot-routines-filterbar__controls">
        <SegmentedControl size="sm" ariaLabel={t('routines.toolbar.categoryFilterAria')} className="mbot-routines-category-tabs" options={categoryOptions} value={props.categoryFilter} onChange={props.onCategoryFilterChange} />
        <SegmentedControl size="sm" ariaLabel={t('routines.toolbar.statusFilterAria')} options={filterOptions} value={props.filter} onChange={props.onFilterChange} />
        {props.categoryFilter === 'memory' && props.batchAction ? (
          <Button variant="secondary" size="sm" className="mbot-routines-batch-toggle" loading={props.batchToggling} disabled={props.batchToggling} onClick={() => props.onBatchToggle(props.batchAction!)}>
            {props.batchAction.label}
          </Button>
        ) : null}
      </div>
      <label className="mbot-routines-search">
        <Search size={13} className="mbot-routines-search__icon" aria-hidden="true" />
        <input type="text" className="mbot-routines-search__input" value={props.searchQuery} placeholder={t('routines.toolbar.searchPlaceholder')} aria-label={t('routines.toolbar.searchAria')} onChange={(e) => props.onSearchChange(e.target.value)} />
        {props.searchQuery ? (
          <button type="button" className="mbot-routines-search__clear" aria-label={t('routines.toolbar.clearSearchAria')} onClick={() => props.onSearchChange('')}><X size={12} /></button>
        ) : null}
      </label>
    </div>
  );
}

function RoutinesToolbar(props: {
  total: number; enabledCount: number;
  categoryCounts: { all: number; business: number; memory: number };
  categoryFilter: RoutineCategoryFilter; filter: RoutineFilter; searchQuery: string;
  viewMode: RoutineViewMode; batchAction: MemoryBatchToggleAction | null; batchToggling: boolean;
  onCategoryFilterChange: (next: RoutineCategoryFilter) => void;
  onFilterChange: (next: RoutineFilter) => void; onSearchChange: (next: string) => void;
  onViewModeChange: (next: RoutineViewMode) => void;
  onBatchToggle: (action: MemoryBatchToggleAction) => void; onOpenCreate: () => void;
}) {
  const { t } = useTranslation('routines');
  const viewModeOptions: readonly SegmentedOption<RoutineViewMode>[] = [
    { value: 'table', label: <><Table2 size={13} aria-hidden="true" /><span>{t('routines.toolbar.viewTable')}</span></> },
    { value: 'cards', label: <><LayoutGrid size={13} aria-hidden="true" /><span>{t('routines.toolbar.viewCards')}</span></> },
  ];
  return (
    <header className="mbot-routines-header">
      <div className="mbot-routines-toolbar">
        <div className="mbot-routines-toolbar__left">
          <h2 className="mbot-routines-toolbar__title">{t('routines.toolbar.title')}</h2>
          <Badge tone="neutral" size="md">{t('routines.toolbar.summary', { total: props.total, enabledCount: props.enabledCount })}</Badge>
        </div>
        <div className="mbot-routines-toolbar__right">
          <SegmentedControl size="sm" ariaLabel={t('routines.toolbar.viewSwitchAria')} className="mbot-routines-view-switch" options={viewModeOptions} value={props.viewMode} onChange={props.onViewModeChange} />
          <Button variant="cta" size="md" onClick={props.onOpenCreate}>
            <Plus size={14} /><span>{t('routines.toolbar.newRoutine')}</span>
          </Button>
        </div>
      </div>
      <RoutinesFilterBar {...props} />
    </header>
  );
}

interface RoutinesBodyProps {
  totalCount: number;
  filteredRoutines: readonly RoutineRecord[];
  viewMode: RoutineViewMode;
  partnerNameMap: ReadonlyMap<string, string>;
  conversationTitleMap: ReadonlyMap<string, string>;
  smartRoutes: readonly SmartRouteRecord[];
  modelsCatalog: readonly CatalogModelEntry[];
  resolveThreadTitle: (routine: RoutineRecord) => string | null;
  togglingId: string | null;
  runningId: string | null;
  feedbackById: Record<string, RoutineRunFeedback>;
  onOpenCreate: () => void;
  onToggleEnabled: (id: string, next: boolean) => void;
  onRunNow: (id: string) => void;
  onOpenConversation: (routine: RoutineRecord) => void;
  onEdit: (routine: RoutineRecord) => void;
  onDelete: (routine: RoutineRecord) => void;
}

function RoutinesMainBody(props: RoutinesBodyProps) {
  const { t } = useTranslation('routines');
  if (props.filteredRoutines.length === 0) {
    return (
      <div className="mbot-routines-empty">
        <CalendarClock size={28} strokeWidth={1.6} />
        <div>{props.totalCount === 0 ? t('routines.empty.noRoutines') : t('routines.empty.noMatches')}</div>
        {props.totalCount === 0 ? (
          <Button variant="primary" size="sm" onClick={props.onOpenCreate}><Plus size={14} /><span>{t('routines.toolbar.newRoutine')}</span></Button>
        ) : null}
      </div>
    );
  }
  if (props.viewMode === 'table') return <RoutineTable {...props} routines={props.filteredRoutines} />;
  return (
    <div className="mbot-routines-list">
      {props.filteredRoutines.map((r) => (
        <RoutineCard
          key={r.id}
          routine={r}
          partnerName={props.partnerNameMap.get(r.partnerId)?.trim() || r.partnerId}
          conversationTitle={props.conversationTitleMap.get(r.conversationId) ?? r.conversationId}
          conversationTitleMap={props.conversationTitleMap}
          threadTitle={props.resolveThreadTitle(r)}
          smartRoutes={props.smartRoutes}
          modelsCatalog={props.modelsCatalog}
          toggling={props.togglingId === r.id}
          running={props.runningId === r.id}
          feedback={props.feedbackById[r.id] ?? null}
          onToggleEnabled={props.onToggleEnabled}
          onRunNow={props.onRunNow}
          onEdit={props.onEdit}
          onDelete={props.onDelete}
          onOpenConversation={props.onOpenConversation}
        />
      ))}
    </div>
  );
}

export function DeleteRoutineDialog(props: {
  deletingRoutine: RoutineRecord | null;
  deletingBusy: boolean;
  partnerName?: string;
  destinationLabel: string;
  onClose: () => void;
  onConfirm: () => void;
}) {
  const { t } = useTranslation(['routines', 'common']);
  const resolvedPartnerName = props.partnerName?.trim() || props.deletingRoutine?.partnerId || '';
  return (
    <Dialog
      open={props.deletingRoutine !== null}
      onClose={() => { if (!props.deletingBusy) props.onClose(); }}
      maxWidth="sm"
      title={t('routines.deleteDialog.title')}
      description={props.deletingRoutine ? t('routines.deleteDialog.description', { name: props.deletingRoutine.name }) : undefined}
      footer={
        <>
          <Button variant="secondary" size="md" disabled={props.deletingBusy} onClick={props.onClose}>{t('common:cancel')}</Button>
          <Button variant="danger" size="md" loading={props.deletingBusy} onClick={props.onConfirm}>{t('routines.deleteDialog.confirm')}</Button>
        </>
      }
    >
      <div style={{ fontSize: 13, color: 'var(--text-secondary)' }}>
        <span title={props.deletingRoutine?.partnerId}>{t('routines.deleteDialog.targetPartner', { name: resolvedPartnerName })}</span> · {t('routines.deleteDialog.targetDestination', { destination: props.destinationLabel })}
      </div>
    </Dialog>
  );
}

function useRoutineModals() {
  const [formOpen, setFormOpen] = useState(false);
  const [editingRoutine, setEditingRoutine] = useState<RoutineRecord | null>(null);
  const [deletingRoutine, setDeletingRoutine] = useState<RoutineRecord | null>(null);
  const [deletingBusy, setDeletingBusy] = useState(false);

  const openCreate = (): void => { setEditingRoutine(null); setFormOpen(true); };
  const openEdit = (target: RoutineRecord): void => { setEditingRoutine(target); setFormOpen(true); };
  const closeForm = (): void => { setFormOpen(false); setEditingRoutine(null); };
  const confirmDelete = async (): Promise<void> => {
    if (!deletingRoutine) return;
    setDeletingBusy(true);
    try { await daemonStore.deleteRoutine(deletingRoutine.id); setDeletingRoutine(null); }
    finally { setDeletingBusy(false); }
  };

  return { formOpen, editingRoutine, deletingRoutine, deletingBusy, setDeletingRoutine, openCreate, openEdit, closeForm, confirmDelete };
}

function openRoutineTargetConversation(routine: RoutineRecord): void {
  const targetId = resolveRoutineTargetConversationId(routine);
  if (!targetId) return;
  void daemonStore.selectConversation(targetId);
  daemonStore.setActiveNav('chat');
}

function matchesRoutineSearch(
  r: RoutineRecord, needle: string, partnerNameMap: ReadonlyMap<string, string>, convTitleMap: ReadonlyMap<string, string>,
): boolean {
  if (!needle) return true;
  const partner = partnerNameMap.get(r.partnerId) ?? '';
  const conv = convTitleMap.get(r.conversationId) ?? '';
  return [r.name, r.partnerId, partner, conv, r.prompt].some((s) => s.toLowerCase().includes(needle));
}

export function buildRoutinePartnerNameMap(partners: readonly { partnerId: string; name: string }[]): Map<string, string> {
  return new Map(partners.map((p) => [p.partnerId, p.name.trim() || p.partnerId]));
}

function useRoutinesViewData(categoryFilter: RoutineCategoryFilter, filter: RoutineFilter, searchQuery: string) {
  const routines = useDaemonStore((s) => s.routines);
  const partners = useDaemonStore((s) => s.partners);
  const conversations = useDaemonStore((s) => s.conversations);
  const threadsByConv = useDaemonStore((s) => s.threadsByConv);
  const smartRoutes = useDaemonStore((s) => s.smartRoutes);
  const modelsCatalog = useDaemonStore((s) => s.modelsCatalog.models);
  const partnerNameMap = useMemo(() => buildRoutinePartnerNameMap(partners), [partners]);
  const convTitleMap = useMemo(() => new Map(conversations.map((c) => [c.id, c.title])), [conversations]);
  const categoryCounts = useMemo(() => countRoutinesByCategory(routines), [routines]);
  const categoryRoutines = useMemo(() => filterRoutinesByCategory(routines, categoryFilter), [routines, categoryFilter]);
  const memoryRoutines = useMemo(() => filterRoutinesByCategory(routines, 'memory'), [routines]);
  const batchAction = useMemo(
    () => (categoryFilter === 'memory' ? resolveMemoryBatchToggleAction(memoryRoutines) : null),
    [categoryFilter, memoryRoutines],
  );
  const needle = searchQuery.trim().toLowerCase();
  const filtered = useMemo(
    () => categoryRoutines.filter((r) => (
      (filter === 'enabled' ? r.enabled : filter === 'paused' ? !r.enabled : true)
      && matchesRoutineSearch(r, needle, partnerNameMap, convTitleMap)
    )),
    [categoryRoutines, filter, needle, partnerNameMap, convTitleMap],
  );
  return { routines, partners, conversations, threadsByConv, smartRoutes, modelsCatalog, partnerNameMap, convTitleMap, categoryCounts, categoryRoutines, batchAction, filtered };
}

export function RoutinesView() {
  const { t } = useTranslation('routines');
  const [viewMode, setViewMode] = useState<RoutineViewMode>('table');
  const [categoryFilter, setCategoryFilter] = useState<RoutineCategoryFilter>('all');
  const [filter, setFilter] = useState<RoutineFilter>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const data = useRoutinesViewData(categoryFilter, filter, searchQuery);
  const modals = useRoutineModals();
  const ops = useRoutineRunAndToggle();
  const deleteDestinationLabel = modals.deletingRoutine
    ? formatRoutineDestinationBadge(modals.deletingRoutine, data.convTitleMap).label
    : '';
  const deletePartnerName = modals.deletingRoutine
    ? (data.partnerNameMap.get(modals.deletingRoutine.partnerId)?.trim() || modals.deletingRoutine.partnerId)
    : '';
  const enabledCount = data.categoryRoutines.filter((r) => r.enabled).length;

  return (
    <section className="mbot-routines-view" aria-label={t('routines.workbenchAria')}>
      <RoutinesToolbar total={data.categoryRoutines.length} enabledCount={enabledCount} categoryCounts={data.categoryCounts} categoryFilter={categoryFilter} filter={filter} searchQuery={searchQuery} viewMode={viewMode} batchAction={data.batchAction} batchToggling={ops.batchToggling} onCategoryFilterChange={setCategoryFilter} onFilterChange={setFilter} onSearchChange={setSearchQuery} onViewModeChange={setViewMode} onBatchToggle={(action) => void ops.handleBatchToggle(action)} onOpenCreate={modals.openCreate} />
      <RoutinesMainBody
        totalCount={data.routines.length}
        filteredRoutines={data.filtered}
        viewMode={viewMode}
        partnerNameMap={data.partnerNameMap}
        conversationTitleMap={data.convTitleMap}
        smartRoutes={data.smartRoutes}
        modelsCatalog={data.modelsCatalog}
        resolveThreadTitle={(r) => (r.threadId ? (data.threadsByConv[r.conversationId] ?? []).find((t) => t.id === r.threadId)?.title ?? r.threadId : null)}
        togglingId={ops.togglingId}
        runningId={ops.runningId}
        feedbackById={ops.feedbackById}
        onOpenCreate={modals.openCreate}
        onToggleEnabled={(id, next) => void ops.handleToggleEnabled(id, next)}
        onRunNow={(id) => void ops.handleRunNow(id)}
        onOpenConversation={openRoutineTargetConversation}
        onEdit={modals.openEdit}
        onDelete={modals.setDeletingRoutine}
      />
      <RoutineFormDialog open={modals.formOpen} editingRoutine={modals.editingRoutine} partners={data.partners} conversations={data.conversations} threadsByConv={data.threadsByConv} onClose={modals.closeForm} onCreate={async (input) => { await daemonStore.createRoutine(input); }} onUpdate={async (id, patch) => { await daemonStore.updateRoutine(id, patch); }} />
      <DeleteRoutineDialog deletingRoutine={modals.deletingRoutine} deletingBusy={modals.deletingBusy} partnerName={deletePartnerName} destinationLabel={deleteDestinationLabel} onClose={() => modals.setDeletingRoutine(null)} onConfirm={() => void modals.confirmDelete()} />
    </section>
  );
}
