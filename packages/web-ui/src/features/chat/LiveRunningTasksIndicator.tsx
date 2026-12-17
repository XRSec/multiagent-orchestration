/**
 * Purpose: Dynamic top-right background tasks pill, solid popover, and bottom-of-chat circular floating orb.
 * Context: Aggregates running harnesses/subagents/commands and needs_attention permission tickets with jump/stop/dismiss controls.
 * Exports/Usage: Export LiveRunningTasksHeaderTrigger and LiveRunningTasksBottomOrb from './LiveRunningTasksIndicator.tsx'.
 * Prerequisites: React 19, lucide-react, ../../store/daemonStore.ts, ../../store/runningTasksSelector.ts, ./liveRunningTasksModel.ts.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { AlertTriangle, Loader2 } from 'lucide-react';
import { i18n } from '../../i18n/index.ts';
import { useDaemonStore } from '../../store/daemonStore.ts';
import { selectLiveRunningTasks } from '../../store/runningTasksSelector.ts';
import { useResolvedSubagentStatuses } from '../../store/subagentResolvedStatusStore.ts';
import { toScopeKey } from '../../types/index.ts';
import { usePopoverDismiss } from './ConversationHeaderBadges.tsx';
import { LiveRunningTasksPopover } from './LiveRunningTasksPopover.tsx';
import {
  collectWorkbenchBackgroundTasks,
  isBackgroundTasksShortcutEvent,
  resolveCompactTaskLabel,
  shouldArmBackgroundTasksShortcut,
  summarizeBackgroundTasksPill,
  type KeyboardTargetLike,
} from './liveRunningTasksModel.ts';
import './liveRunningTasks.css';

const EMPTY_PERMS = [] as const;
const BLOCKING_MODAL_SELECTOR =
  '.mbot-modal-scrim, .mbot-drawer-scrim, .mbot-file-viewer-scrim, .mbot-cmdk-scrim, [aria-modal="true"], [role="dialog"]:not([data-live-tasks-popover="true"])';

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

function useLiveRunningTasks(conversationId: string, threadId: string | null) {
  const scopeKey = toScopeKey(conversationId, threadId);
  const activeTurns = useDaemonStore((s) => s.activeTurnsByScope[scopeKey]);
  const managedRuns = useDaemonStore((s) => s.managedHarnessesByConv[conversationId]);
  const handoffs = useDaemonStore((s) => s.handoffsByConv[conversationId]);
  const pendingPermissions = useDaemonStore((s) => s.permissionsByConv[conversationId] ?? EMPTY_PERMS);
  const resolvedStatuses = useResolvedSubagentStatuses();

  const items = useMemo(
    () => selectLiveRunningTasks({ conversationId, threadId, activeTurns, managedRuns, handoffs, pendingPermissions, resolvedStatuses }),
    [conversationId, threadId, activeTurns, managedRuns, handoffs, pendingPermissions, resolvedStatuses],
  );
  const nowMs = useSecondTicker(items.length > 0);
  return { items, nowMs };
}

function useWorkbenchBackgroundTasks(activeConversationId: string | null, activeThreadId: string | null) {
  const activeTurnsByScope = useDaemonStore((s) => s.activeTurnsByScope);
  const managedHarnessesByConv = useDaemonStore((s) => s.managedHarnessesByConv);
  const handoffsByConv = useDaemonStore((s) => s.handoffsByConv);
  const permissionsByConv = useDaemonStore((s) => s.permissionsByConv);
  const conversations = useDaemonStore((s) => s.conversations);
  const resolvedStatuses = useResolvedSubagentStatuses();
  const [dismissedIds, setDismissedIds] = useState<string[]>([]);

  const rawItems = useMemo(
    () =>
      collectWorkbenchBackgroundTasks({
        activeConversationId,
        activeThreadId,
        activeTurnsByScope,
        managedHarnessesByConv,
        handoffsByConv,
        permissionsByConv,
        conversations,
        selectItems: (p) => selectLiveRunningTasks({ ...p, resolvedStatuses }),
      }),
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
  const nowMs = useSecondTicker(items.length > 0);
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

function buildHeaderPillClass(open: boolean, hasAttention: boolean, pulsing: boolean): string {
  return [
    'mbot-live-tasks-header-btn',
    open ? 'mbot-live-tasks-header-btn--open' : '',
    hasAttention ? 'mbot-live-tasks-header-btn--attention' : '',
    pulsing ? 'mbot-epitaxy-pill-pulse' : '',
  ].filter(Boolean).join(' ');
}

function HeaderTriggerButton({
  open, pulsing, taskCount, firstLabel, summary, onToggle,
}: {
  readonly open: boolean;
  readonly pulsing: boolean;
  readonly taskCount: number;
  readonly firstLabel: string;
  readonly summary: ReturnType<typeof summarizeBackgroundTasksPill>;
  readonly onToggle: () => void;
}) {
  const { t } = useTranslation('chat');
  const pillLabel = formatPillLabel(summary);
  return (
    <button
      type="button"
      className={buildHeaderPillClass(open, summary.hasAttention, pulsing)}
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
      <span className="mbot-live-tasks-header-btn__label">{pillLabel}</span>
    </button>
  );
}

export function LiveRunningTasksHeaderTrigger({
  conversationId = null,
  activeThreadId = null,
}: {
  readonly conversationId?: string | null;
  readonly activeThreadId?: string | null;
}) {
  const { items, nowMs, dismissItem } = useWorkbenchBackgroundTasks(conversationId, activeThreadId);
  const [open, setOpen] = useState(false);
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
        open={open} pulsing={pulsing} taskCount={items.length}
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
  const { items, nowMs } = useLiveRunningTasks(conversationId, threadId);
  const [open, setOpen] = useState(false);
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
