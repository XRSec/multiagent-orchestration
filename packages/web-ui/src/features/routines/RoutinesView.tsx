/**
 * Purpose: Scheduled Routines workbench view with Cindy Table/Card dual-view switcher, status filter, and CRUD dialogs.
 * Context: Mounts inside App.tsx routines nav slot and coordinates mutations via daemonStore.
 * Exports/Usage: Export RoutinesView from './RoutinesView.tsx' or './index.ts'.
 * Prerequisites: React 19, lucide-react, ../../store/daemonStore.ts, ./RoutineTable.tsx, ./RoutineCard.tsx, ./RoutineFormDialog.tsx.
 */
import { useMemo, useState } from 'react';
import { CalendarClock, LayoutGrid, Plus, Table2 } from 'lucide-react';
import {
  Badge,
  Button,
  Dialog,
  SegmentedControl,
  type SegmentedOption,
} from '../../components/ui/index.ts';
import { daemonStore, useDaemonStore } from '../../store/daemonStore.ts';
import type { CatalogModelEntry, RoutineRecord, SmartRouteRecord } from '../../types/index.ts';
import { RoutineCard, type RoutineRunFeedback } from './RoutineCard.tsx';
import { RoutineFormDialog } from './RoutineFormDialog.tsx';
import { RoutineTable } from './RoutineTable.tsx';
import {
  formatRoutineDestinationBadge,
  resolveRoutineTargetConversationId,
  type RoutineFilter,
  type RoutineViewMode,
} from './routineFormatters.ts';
import './routines.css';
import './routineFormExtras.css';

const FILTER_OPTIONS: readonly SegmentedOption<RoutineFilter>[] = [
  { value: 'all', label: '全部' },
  { value: 'enabled', label: '启用中' },
  { value: 'paused', label: '已暂停' },
];

const VIEW_MODE_OPTIONS: readonly SegmentedOption<RoutineViewMode>[] = [
  { value: 'table', label: <><Table2 size={13} aria-hidden="true" /><span>表格式</span></> },
  { value: 'cards', label: <><LayoutGrid size={13} aria-hidden="true" /><span>卡片流</span></> },
];

function useRoutineRunAndToggle() {
  const [togglingId, setTogglingId] = useState<string | null>(null);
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
      setFeedback(routineId, { kind: 'error', message: err instanceof Error ? err.message : '更新启用状态失败。' });
    } finally {
      setTogglingId((curr) => (curr === routineId ? null : curr));
    }
  };

  const handleRunNow = async (routineId: string): Promise<void> => {
    setRunningId(routineId);
    try {
      const res = await daemonStore.triggerRoutineNow(routineId);
      const msg = res.suppressedIdle ? '静默跳过 (suppressedIdle)：目标会话当前处于空闲守卫状态。' : '已触发：任务已派发至目标会话。';
      setFeedback(routineId, { kind: res.suppressedIdle ? 'suppressed' : 'triggered', message: msg });
    } catch (err) {
      setFeedback(routineId, { kind: 'error', message: err instanceof Error ? err.message : '立即执行失败。' });
    } finally {
      setRunningId((curr) => (curr === routineId ? null : curr));
    }
  };

  return { togglingId, runningId, feedbackById, handleToggleEnabled, handleRunNow };
}

function RoutinesToolbar(props: {
  total: number;
  enabledCount: number;
  filter: RoutineFilter;
  viewMode: RoutineViewMode;
  onFilterChange: (next: RoutineFilter) => void;
  onViewModeChange: (next: RoutineViewMode) => void;
  onOpenCreate: () => void;
}) {
  return (
    <header className="mbot-routines-toolbar">
      <div className="mbot-routines-toolbar__left">
        <h2 className="mbot-routines-toolbar__title">定时任务工作台</h2>
        <Badge tone="neutral" size="md">共 {props.total} 项 · 启用中 {props.enabledCount}</Badge>
        <SegmentedControl size="sm" ariaLabel="定时任务状态筛选" options={FILTER_OPTIONS} value={props.filter} onChange={props.onFilterChange} />
      </div>
      <div className="mbot-routines-toolbar__right">
        <SegmentedControl size="sm" ariaLabel="定时任务视图切换" options={VIEW_MODE_OPTIONS} value={props.viewMode} onChange={props.onViewModeChange} />
        <Button variant="cta" size="md" onClick={props.onOpenCreate}>
          <Plus size={14} />
          <span>新建定时任务</span>
        </Button>
      </div>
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
  if (props.filteredRoutines.length === 0) {
    return (
      <div className="mbot-routines-empty">
        <CalendarClock size={28} strokeWidth={1.6} />
        <div>{props.totalCount === 0 ? '暂无定时任务，点击“新建定时任务”创建周期自动化调度。' : '当前筛选条件下没有匹配的定时任务。'}</div>
        {props.totalCount === 0 ? (
          <Button variant="primary" size="sm" onClick={props.onOpenCreate}><Plus size={14} /><span>新建定时任务</span></Button>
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
          partnerName={props.partnerNameMap.get(r.partnerId) ?? r.partnerId}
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

function DeleteRoutineDialog(props: {
  deletingRoutine: RoutineRecord | null;
  deletingBusy: boolean;
  destinationLabel: string;
  onClose: () => void;
  onConfirm: () => void;
}) {
  return (
    <Dialog
      open={props.deletingRoutine !== null}
      onClose={() => { if (!props.deletingBusy) props.onClose(); }}
      maxWidth="sm"
      title="确认删除定时任务"
      description={props.deletingRoutine ? `确定要删除“${props.deletingRoutine.name}”吗？删除后将停止后续调度且不可恢复。` : undefined}
      footer={
        <>
          <Button variant="secondary" size="md" disabled={props.deletingBusy} onClick={props.onClose}>取消</Button>
          <Button variant="danger" size="md" loading={props.deletingBusy} onClick={props.onConfirm}>确认删除</Button>
        </>
      }
    >
      <div style={{ fontSize: 13, color: 'var(--text-secondary)' }}>
        目标伙伴：{props.deletingRoutine?.partnerId} · 运行目标：{props.destinationLabel}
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

function useRoutinesViewData(filter: RoutineFilter) {
  const routines = useDaemonStore((s) => s.routines);
  const partners = useDaemonStore((s) => s.partners);
  const conversations = useDaemonStore((s) => s.conversations);
  const threadsByConv = useDaemonStore((s) => s.threadsByConv);
  const smartRoutes = useDaemonStore((s) => s.smartRoutes);
  const modelsCatalog = useDaemonStore((s) => s.modelsCatalog.models);
  const partnerNameMap = useMemo(() => new Map(partners.map((p) => [p.partnerId, p.name])), [partners]);
  const convTitleMap = useMemo(() => new Map(conversations.map((c) => [c.id, c.title])), [conversations]);
  const filtered = useMemo(
    () => routines.filter((r) => (filter === 'enabled' ? r.enabled : filter === 'paused' ? !r.enabled : true)),
    [routines, filter],
  );
  return { routines, partners, conversations, threadsByConv, smartRoutes, modelsCatalog, partnerNameMap, convTitleMap, filtered };
}

export function RoutinesView() {
  const [viewMode, setViewMode] = useState<RoutineViewMode>('table');
  const [filter, setFilter] = useState<RoutineFilter>('all');
  const data = useRoutinesViewData(filter);
  const modals = useRoutineModals();
  const ops = useRoutineRunAndToggle();
  const deleteDestinationLabel = modals.deletingRoutine
    ? formatRoutineDestinationBadge(modals.deletingRoutine, data.convTitleMap).label
    : '';

  return (
    <section className="mbot-routines-view" aria-label="Scheduled Routines Workbench">
      <RoutinesToolbar total={data.routines.length} enabledCount={data.routines.filter((r) => r.enabled).length} filter={filter} viewMode={viewMode} onFilterChange={setFilter} onViewModeChange={setViewMode} onOpenCreate={modals.openCreate} />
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
      <DeleteRoutineDialog deletingRoutine={modals.deletingRoutine} deletingBusy={modals.deletingBusy} destinationLabel={deleteDestinationLabel} onClose={() => modals.setDeletingRoutine(null)} onConfirm={() => void modals.confirmDelete()} />
    </section>
  );
}
