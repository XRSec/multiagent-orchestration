/**
 * Purpose: Floating Live Step / Queue Checklist docked above the composer while turns or queues are active.
 * Context: Displays compact step progress (<= 7 visible rows) and auto-collapses cleanly once complete.
 * Exports/Usage: Export LiveChecklistDock and LiveChecklistDockProps for ComposerBar.tsx.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ./composerModel.ts, ./composer.css.
 */
import { useTranslation } from 'react-i18next';
import { AlertCircle, Check, ChevronDown, ChevronUp, Clock, Loader2 } from 'lucide-react';
import { Badge, Button } from '../../components/ui/index.ts';
import { i18n } from '../../i18n/index.ts';
import { useDaemonStore } from '../../store/daemonStore.ts';
import { resolvePartnerDisplayName } from '../../utils/partnerDisplayName.ts';
import type { ChecklistRow, ChecklistRowStatus, LiveChecklistState } from './composerModel.ts';
import './composer.css';

export interface LiveChecklistDockProps {
  state: LiveChecklistState;
  hasRunningTurn: boolean;
  expanded: boolean;
  onToggleExpand: () => void;
  activeTurnId?: string | null;
}

export interface ChecklistStepLike {
  readonly id?: string;
  readonly status: string;
}

export interface ChecklistDockInput {
  readonly visible?: boolean;
  readonly turnId?: string | null;
  readonly completedSteps?: number;
  readonly totalSteps?: number;
  readonly queueDepth?: number;
  readonly rows?: readonly ChecklistStepLike[];
  readonly steps?: readonly ChecklistStepLike[];
}

function isFinishedChecklistStatus(status: string): boolean {
  const clean = status.trim().toLowerCase();
  return clean === 'done' || clean === 'skipped' || clean === 'completed';
}

function inferChecklistTurnId(checklist: LiveChecklistState | ChecklistDockInput, items: readonly ChecklistStepLike[]): string | null {
  const rawTurnId = 'turnId' in checklist ? checklist.turnId : undefined;
  const explicit = typeof rawTurnId === 'string' ? rawTurnId.trim() : '';
  if (explicit) return explicit;
  const turnIds = new Set<string>();
  for (const item of items) {
    if (typeof item.id !== 'string') continue;
    const match = /^(?:tool|turn):([^:]+):/.exec(item.id);
    if (match?.[1]) turnIds.add(match[1]);
  }
  return turnIds.size === 1 ? [...turnIds][0] : null;
}

/**
 * Orca #65468: Auto-dismisses a finished prior-turn checklist when the next turn starts or activeTurnId advances.
 */
export function shouldShowChecklistDock(
  checklist: LiveChecklistState | ChecklistDockInput | null | undefined,
  activeTurnId?: string | null,
  isRunning?: boolean,
): boolean {
  if (!checklist || checklist.visible === false) return false;
  const rawSteps = 'steps' in checklist ? checklist.steps : undefined;
  const items: readonly ChecklistStepLike[] = rawSteps ?? checklist.rows ?? [];
  const queueDepth = checklist.queueDepth ?? 0;
  const totalSteps = checklist.totalSteps ?? items.length;
  if (items.length === 0 && totalSteps === 0 && queueDepth === 0) return false;
  if (queueDepth > 0) return true;

  const allFinished = items.length > 0
    ? items.every((item) => isFinishedChecklistStatus(item.status))
    : totalSteps > 0 && (checklist.completedSteps ?? 0) >= totalSteps;
  if (!allFinished) return true;

  const cleanActiveTurnId = typeof activeTurnId === 'string' ? activeTurnId.trim() : '';
  const checklistTurnId = inferChecklistTurnId(checklist, items);
  if (checklistTurnId && cleanActiveTurnId && checklistTurnId !== cleanActiveTurnId) return false;
  if (isRunning === true && (!checklistTurnId || !cleanActiveTurnId || checklistTurnId !== cleanActiveTurnId)) return false;
  return true;
}

function RowStatusIcon({ status }: { status: ChecklistRowStatus }) {
  if (status === 'completed') return <Check size={12} aria-hidden="true" />;
  if (status === 'running') return <Loader2 size={12} className="mbot-thinking-pulse" aria-hidden="true" />;
  if (status === 'failed') return <AlertCircle size={12} aria-hidden="true" />;
  return <Clock size={12} aria-hidden="true" />;
}

function buildSummaryLabel(state: LiveChecklistState): string {
  const parts: string[] = [];
  if (state.totalSteps > 0) parts.push(i18n.t('composer:checklist.stepsFraction', { completed: state.completedSteps, total: state.totalSteps }));
  if (state.queueDepth > 0) parts.push(i18n.t('composer:checklist.queueDepth', { count: state.queueDepth }));
  return parts.join(' · ') || i18n.t('composer:checklist.runningFallback');
}

function ChecklistRowItem({ row, partnerLabel }: { row: ChecklistRow; partnerLabel: string }) {
  return (
    <div className="mbot-checklist-row" data-status={row.status} role="listitem">
      <div className="mbot-checklist-row__left">
        <span className={`mbot-checklist-row__icon mbot-checklist-row__icon--${row.status}`}>
          <RowStatusIcon status={row.status} />
        </span>
        <Badge tone={row.status === 'running' ? 'thinking' : 'neutral'} size="xs" title={row.partnerId}>
          {partnerLabel}
        </Badge>
        <span className="mbot-checklist-row__label">{row.label}</span>
      </div>
      {row.detail ? <span className="mbot-checklist-row__detail">{row.detail}</span> : null}
    </div>
  );
}

function ChecklistExpandButton({
  isVisible,
  expanded,
  onToggleExpand,
}: {
  isVisible: boolean;
  expanded: boolean;
  onToggleExpand: () => void;
}) {
  const { t } = useTranslation('composer');
  return (
    <Button
      variant="ghost"
      size="xs"
      disabled={!isVisible}
      aria-expanded={isVisible ? expanded : false}
      aria-label={expanded ? t('checklist.collapseAria') : t('checklist.expandAria')}
      onClick={onToggleExpand}
    >
      <span>{expanded ? t('queuePanel.collapse') : t('checklist.stepsLabel')}</span>
      {expanded ? <ChevronDown size={12} /> : <ChevronUp size={12} />}
    </Button>
  );
}

export function LiveChecklistDock({
  state,
  hasRunningTurn,
  expanded,
  onToggleExpand,
  activeTurnId,
}: LiveChecklistDockProps) {
  const { t } = useTranslation('composer');
  const partners = useDaemonStore((s) => s.partners);
  const isVisible = shouldShowChecklistDock(state, activeTurnId, hasRunningTurn);
  const dockClasses = isVisible ? 'mbot-checklist-dock' : 'mbot-checklist-dock mbot-checklist-dock--hidden';
  const dotClasses = hasRunningTurn ? 'mbot-checklist-dot mbot-checklist-dot--running' : 'mbot-checklist-dot';
  const ratio = state.totalSteps > 0 ? Math.min(100, Math.round((state.completedSteps / state.totalSteps) * 100)) : 0;

  return (
    <div className={dockClasses} aria-hidden={!isVisible} data-testid="live-checklist-dock">
      <div className="mbot-checklist-dock__inner">
        <div className="mbot-checklist-header">
          <div className="mbot-checklist-summary">
            <span className={dotClasses} aria-hidden="true" />
            <span className="mbot-checklist-summary__text">{buildSummaryLabel(state)}</span>
            {state.totalSteps > 0 ? (
              <span className="mbot-checklist-progress" aria-hidden="true">
                <span className="mbot-checklist-progress__fill" style={{ width: `${ratio}%` }} />
              </span>
            ) : null}
          </div>
          <ChecklistExpandButton isVisible={isVisible} expanded={expanded} onToggleExpand={onToggleExpand} />
        </div>
        {isVisible && expanded && state.rows.length > 0 ? (
          <div className="mbot-checklist-rows" role="list" aria-label={t('checklist.listAria')}>
            {state.rows.map((row) => (
              <ChecklistRowItem key={row.id} row={row} partnerLabel={resolvePartnerDisplayName(row.partnerId, partners)} />
            ))}
          </div>
        ) : null}
      </div>
    </div>
  );
}
