/**
 * Purpose: Dynamic top-right background tasks pill, solid popover, and bottom-of-chat circular floating orb.
 * Context: Aggregates running harnesses/subagents/commands and needs_attention permission tickets with jump/stop/dismiss controls.
 * Exports/Usage: Export LiveRunningTasksHeaderTrigger and LiveRunningTasksBottomOrb from './LiveRunningTasksIndicator.tsx'.
 * Prerequisites: React 19, lucide-react, ../../store/daemonStore.ts, ../../store/runningTasksSelector.ts, ./liveRunningTasksModel.ts.
 */
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';
import { AlertTriangle, Loader2 } from 'lucide-react';
import { i18n } from '../../i18n/index.ts';
import { daemonStore, useDaemonStore } from '../../store/daemonStore.ts';
import { selectLiveRunningTasks } from '../../store/runningTasksSelector.ts';
import { useResolvedSubagentStatuses } from '../../store/subagentResolvedStatusStore.ts';
import {
  toScopeKey,
  type ActivePartnerTurn,
  type ConversationRecord,
  type ManagedHarnessRunRecord,
  type PermissionTicketRecord,
  type TaskHandoffRecord,
} from '../../types/index.ts';
import {
  createSidebarActiveTurnsCache,
  reconcileSidebarActiveTurnsCache,
  type SidebarActiveTurnsCache,
} from '../sidebar/useSidebarStoreSlices.ts';
import { usePopoverDismiss } from './ConversationHeaderBadges.tsx';
import { LiveRunningTasksPopover } from './LiveRunningTasksPopover.tsx';
import {
  collectWorkbenchBackgroundTasks,
  isBackgroundTasksShortcutEvent,
  resolveCompactTaskLabel,
  shouldArmBackgroundTasksShortcut,
  summarizeBackgroundTasksPill,
  type KeyboardTargetLike,
  type LiveRunningTaskItem,
} from './liveRunningTasksModel.ts';
import './liveRunningTasks.css';

const EMPTY_PERMS: readonly PermissionTicketRecord[] = [];
const EMPTY_CONVS: readonly ConversationRecord[] = [];
const EMPTY_LIVE_ITEMS: LiveRunningTaskItem[] = [];
const BLOCKING_MODAL_SELECTOR =
  '.mbot-modal-scrim, .mbot-drawer-scrim, .mbot-file-viewer-scrim, .mbot-cmdk-scrim, [aria-modal="true"], [role="dialog"]:not([data-live-tasks-popover="true"])';

function useStructuralActiveTurnsByScope(): Record<string, Record<string, ActivePartnerTurn>> {
  const cacheRef = useRef<SidebarActiveTurnsCache | null>(null);
  cacheRef.current ??= createSidebarActiveTurnsCache();
  const getSnapshot = (): Record<string, Record<string, ActivePartnerTurn>> =>
    reconcileSidebarActiveTurnsCache(daemonStore.getState().activeTurnsByScope, cacheRef.current!);
  return useSyncExternalStore(daemonStore.subscribe, getSnapshot, getSnapshot);
}

function hasAnyInList<T>(list: readonly T[] | undefined, pred: (item: T) => boolean): boolean {
  if (!list) return false;
  for (const item of list) if (pred(item)) return true;
  return false;
}

function hasAnyInNestedMap<T>(
  map: Record<string, Record<string, T> | readonly T[]>,
  pred: (item: T) => boolean,
): boolean {
  for (const entry of Object.values(map)) {
    const items = Array.isArray(entry) ? entry : Object.values(entry);
    if (hasAnyInList(items, pred)) return true;
  }
  return false;
}

const isPendingPerm = (p: PermissionTicketRecord): boolean => p.status === 'pending';
const isRunningManaged = (r: ManagedHarnessRunRecord): boolean => r.status === 'running';
const isActiveHandoff = (h: TaskHandoffRecord): boolean => h.status === 'running' || h.status === 'queued';
const isRunningTurn = (t: ActivePartnerTurn): boolean => t.status === 'running';

function hasScopeActiveSignal(
  activeTurns: Record<string, ActivePartnerTurn> | undefined,
  managedRuns: readonly ManagedHarnessRunRecord[] | undefined,
  handoffs: readonly TaskHandoffRecord[] | undefined,
  pendingPermissions: readonly PermissionTicketRecord[],
): boolean {
  return (
    hasAnyInList(pendingPermissions, isPendingPerm) ||
    hasAnyInList(managedRuns, isRunningManaged) ||
    hasAnyInList(handoffs, isActiveHandoff) ||
    hasAnyInList(activeTurns ? Object.values(activeTurns) : undefined, isRunningTurn)
  );
}

function hasWorkbenchAnySignal(
  activeTurnsByScope: Record<string, Record<string, ActivePartnerTurn>>,
  managedHarnessesByConv: Record<string, readonly ManagedHarnessRunRecord[]>,
  handoffsByConv: Record<string, readonly TaskHandoffRecord[]>,
  permissionsByConv: Record<string, readonly PermissionTicketRecord[]>,
): boolean {
  return (
    hasAnyInNestedMap(activeTurnsByScope, isRunningTurn) ||
    hasAnyInNestedMap(managedHarnessesByConv, isRunningManaged) ||
    hasAnyInNestedMap(handoffsByConv, isActiveHandoff) ||
    hasAnyInNestedMap(permissionsByConv, isPendingPerm)
  );
}

function useSecondTicker(active: boolean): number {
  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    setNowMs(Date.now());
    const id = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [active]);
  return nowMs;
}

function useLiveRunningTasks(conversationId: string, threadId: string | null, open: boolean) {
  const scopeKey = toScopeKey(conversationId, threadId);
  const activeTurnsByScope = useStructuralActiveTurnsByScope();
  const activeTurns = activeTurnsByScope[scopeKey];
  const managedRuns = useDaemonStore((s) => s.managedHarnessesByConv[conversationId]);
  const handoffs = useDaemonStore((s) => s.handoffsByConv[conversationId]);
  const pendingPermissions = useDaemonStore((s) => s.permissionsByConv[conversationId] ?? EMPTY_PERMS);
  const resolvedStatuses = useResolvedSubagentStatuses();

  const items = useMemo(
    () => (
      hasScopeActiveSignal(activeTurns, managedRuns, handoffs, pendingPermissions)
        ? selectLiveRunningTasks({ conversationId, threadId, activeTurns, managedRuns, handoffs, pendingPermissions, resolvedStatuses })
        : EMPTY_LIVE_ITEMS
    ),
    [conversationId, threadId, activeTurns, managedRuns, handoffs, pendingPermissions, resolvedStatuses],
  );
  const nowMs = useSecondTicker(open && items.length > 0);
  return { items, nowMs };
}

function useWorkbenchBackgroundTasks(activeConversationId: string | null, activeThreadId: string | null, open: boolean) {
  const activeTurnsByScope = useStructuralActiveTurnsByScope();
  const managedHarnessesByConv = useDaemonStore((s) => s.managedHarnessesByConv);
  const handoffsByConv = useDaemonStore((s) => s.handoffsByConv);
  const permissionsByConv = useDaemonStore((s) => s.permissionsByConv);
  const conversations = useDaemonStore((s) => (open ? s.conversations : EMPTY_CONVS));
  const resolvedStatuses = useResolvedSubagentStatuses();
  const [dismissedIds, setDismissedIds] = useState<string[]>([]);

  const rawItems = useMemo(
    () => (
      hasWorkbenchAnySignal(activeTurnsByScope, managedHarnessesByConv, handoffsByConv, permissionsByConv)
        ? collectWorkbenchBackgroundTasks({
            activeConversationId,
            activeThreadId,
            activeTurnsByScope,
            managedHarnessesByConv,
            handoffsByConv,
            permissionsByConv,
            conversations,
            selectItems: (p) => selectLiveRunningTasks({ ...p, resolvedStatuses }),
          })
        : EMPTY_LIVE_ITEMS
    ),
    [activeConversationId, activeThreadId, activeTurnsByScope, managedHarnessesByConv, handoffsByConv, permissionsByConv, conversations, resolvedStatuses],
  );

  useEffect(() => {
    setDismissedIds((prev) => {
      if (prev.length === 0) return prev;
      const activeSet = new Set(rawItems.map((i) => i.id));
      const next = prev.filter((id) => activeSet.has(id));
      return next.length === prev.length ? prev : next;
    });
  }, [rawItems]);

  const items = useMemo(
    () => (dismissedIds.length === 0 ? rawItems : rawItems.filter((item) => !dismissedIds.includes(item.id))),
    [rawItems, dismissedIds],
  );
  const dismissItem = useCallback((id: string) => setDismissedIds((prev) => (prev.includes(id) ? prev : [...prev, id])), []);
  const nowMs = useSecondTicker(open && items.length > 0);
  return { items, nowMs, dismissItem };
}

function usePillTransitionPulse(signature: string, active: boolean): boolean {
  const [pulsing, setPulsing] = useState(active);
  const prevSigRef = useRef<string>(signature);

  useEffect(() => {
    if (!active) {
      prevSigRef.current = signature;
      setPulsing(false);
      return;
    }
    if (prevSigRef.current === signature && pulsing) {
      const id = window.setTimeout(() => setPulsing(false), 440);
      return () => window.clearTimeout(id);
    }
    prevSigRef.current = signature;
    setPulsing(true);
    const id = window.setTimeout(() => setPulsing(false), 440);
    return () => window.clearTimeout(id);
  }, [signature, active]);

  return pulsing;
}

function useBackgroundTasksShortcut(taskCount: number, onToggle: () => void): void {
  useEffect(() => {
    if (taskCount <= 0) return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (!isBackgroundTasksShortcutEvent(event)) return;
      const activeTarget = (event.target ?? document.activeElement) as KeyboardTargetLike | null;
      const hasActiveModal = Boolean(document.querySelector(BLOCKING_MODAL_SELECTOR));
      if (!shouldArmBackgroundTasksShortcut({ taskCount, activeTarget, hasActiveModal })) return;
      event.preventDefault();
      onToggle();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [taskCount, onToggle]);
}

function formatPillLabel(summary: ReturnType<typeof summarizeBackgroundTasksPill>): string {
  if (summary.hasAttention && summary.runningCount > 0) {
    return i18n.t('chat:liveTasks.runningAndAttention', { running: summary.runningCount, attention: summary.attentionCount });
  }
  if (summary.hasAttention) return i18n.t('chat:liveTasks.attentionOnly', { count: summary.attentionCount });
  return i18n.t('chat:liveTasks.runningOnly', { count: summary.runningCount });
}

function buildHeaderPillClass(open: boolean, hasAttention: boolean, pulsing: boolean, compact: boolean): string {
  return [
    'mbot-live-tasks-header-btn',
    compact ? 'mbot-live-tasks-header-btn--compact' : '',
    open ? 'mbot-live-tasks-header-btn--open' : '',
    hasAttention ? 'mbot-live-tasks-header-btn--attention' : '',
    pulsing ? 'mbot-epitaxy-pill-pulse' : '',
  ].filter(Boolean).join(' ');
}

function HeaderTriggerButton({
  open, pulsing, taskCount, firstLabel, summary, onToggle, compact = false,
}: {
  readonly open: boolean;
  readonly pulsing: boolean;
  readonly compact?: boolean;
  readonly taskCount: number;
  readonly firstLabel: string;
  readonly summary: ReturnType<typeof summarizeBackgroundTasksPill>;
  readonly onToggle: () => void;
}) {
  const { t } = useTranslation('chat');
  const pillLabel = formatPillLabel(summary);
  const count = summary.hasAttention ? summary.attentionCount : summary.runningCount;
  return (
    <button
      type="button"
      className={buildHeaderPillClass(open, summary.hasAttention, pulsing, compact)}
      aria-expanded={open}
      aria-label={t('liveTasks.headerAria', { count: taskCount })}
      title={`${pillLabel}：${firstLabel}`}
      data-attention={summary.hasAttention ? 'true' : undefined}
      data-testid="live-tasks-header-trigger"
      onClick={onToggle}
    >
      {summary.hasActive ? <span className="mbot-epitaxy-linear-sweep" aria-hidden="true" /> : null}
      {summary.hasAttention ? (
        <AlertTriangle size={12} className="mbot-live-tasks-attn-icon" aria-hidden="true" />
      ) : (
        <Loader2 size={12} className="mbot-live-tasks-spin" aria-hidden="true" />
      )}
      <span className="mbot-live-tasks-header-btn__label">{compact ? count : pillLabel}</span>
    </button>
  );
}

export function LiveRunningTasksHeaderTrigger({
  conversationId = null,
  activeThreadId = null,
  compact = false,
}: {
  readonly conversationId?: string | null;
  readonly activeThreadId?: string | null;
  readonly compact?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const { items, nowMs, dismissItem } = useWorkbenchBackgroundTasks(conversationId, activeThreadId, open);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const summary = useMemo(() => summarizeBackgroundTasksPill(items), [items]);
  const pulsing = usePillTransitionPulse(summary.transitionSignature, items.length > 0);
  const toggleOpen = useCallback(() => setOpen((v) => !v), []);

  usePopoverDismiss(open, wrapRef, () => setOpen(false));
  useBackgroundTasksShortcut(items.length, toggleOpen);
  useEffect(() => { if (items.length === 0 && open) setOpen(false); }, [items.length, open]);

  if (items.length === 0) return null;
  const firstLabel = items[0] ? resolveCompactTaskLabel(items[0]) : '';
  return (
    <div ref={wrapRef} className="mbot-live-tasks-wrap">
      <HeaderTriggerButton
        compact={compact} open={open} pulsing={pulsing} taskCount={items.length}
        firstLabel={firstLabel} summary={summary} onToggle={toggleOpen}
      />
      {open ? (
        <LiveRunningTasksPopover
          items={items} nowMs={nowMs} placement="down" activeConversationId={conversationId}
          onClose={() => setOpen(false)} onDismiss={dismissItem}
        />
      ) : null}
    </div>
  );
}

export function LiveRunningTasksBottomOrb({
  conversationId,
  threadId = null,
}: {
  readonly conversationId: string;
  readonly threadId?: string | null;
}) {
  const { t } = useTranslation('chat');
  const [open, setOpen] = useState(false);
  const { items, nowMs } = useLiveRunningTasks(conversationId, threadId, open);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  usePopoverDismiss(open, wrapRef, () => setOpen(false));

  useEffect(() => {
    if (items.length === 0 && open) setOpen(false);
  }, [items.length, open]);

  if (items.length === 0) return null;
  const firstLabel = items[0] ? resolveCompactTaskLabel(items[0]) : '';

  return (
    <div ref={wrapRef} className="mbot-live-tasks-bottom-anchor">
      <button
        type="button"
        className={`mbot-live-tasks-orb${open ? ' mbot-live-tasks-orb--open' : ''}`}
        aria-expanded={open}
        aria-label={t('liveTasks.orbAria', { count: items.length })}
        title={t('liveTasks.orbTitle', { count: items.length, label: firstLabel })}
        data-testid="live-tasks-bottom-orb"
        onClick={() => setOpen((v) => !v)}
      >
        <Loader2 size={15} className="mbot-live-tasks-spin" aria-hidden="true" />
        <span className="mbot-live-tasks-orb__badge">{items.length}</span>
      </button>
      {open ? (
        <LiveRunningTasksPopover
          items={items}
          nowMs={nowMs}
          placement="up"
          activeConversationId={conversationId}
          onClose={() => setOpen(false)}
        />
      ) : null}
    </div>
  );
}
