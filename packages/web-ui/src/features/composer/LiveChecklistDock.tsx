/**
 * Purpose: Floating Live Step / Queue Checklist docked above the composer while turns or queues are active.
 * Context: Displays compact step progress (<= 7 visible rows) and auto-collapses cleanly once complete.
 * Exports/Usage: Export LiveChecklistDock and LiveChecklistDockProps for ComposerBar.tsx.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ./composerModel.ts, ./composer.css.
 */
import { AlertCircle, Check, ChevronDown, ChevronUp, Clock, Loader2 } from 'lucide-react';
import { Badge, Button } from '../../components/ui/index.ts';
import type { ChecklistRow, ChecklistRowStatus, LiveChecklistState } from './composerModel.ts';
import './composer.css';

export interface LiveChecklistDockProps {
  state: LiveChecklistState;
  hasRunningTurn: boolean;
  expanded: boolean;
  onToggleExpand: () => void;
}

function RowStatusIcon({ status }: { status: ChecklistRowStatus }) {
  if (status === 'completed') return <Check size={12} aria-hidden="true" />;
  if (status === 'running') return <Loader2 size={12} className="mbot-thinking-pulse" aria-hidden="true" />;
  if (status === 'failed') return <AlertCircle size={12} aria-hidden="true" />;
  return <Clock size={12} aria-hidden="true" />;
}

function buildSummaryLabel(state: LiveChecklistState): string {
  const parts: string[] = [];
  if (state.totalSteps > 0) parts.push(`${state.completedSteps}/${state.totalSteps} 步`);
  if (state.queueDepth > 0) parts.push(`队列 · ${state.queueDepth}`);
  return parts.join(' · ') || '执行中';
}

function ChecklistRowItem({ row }: { row: ChecklistRow }) {
  return (
    <div className="mbot-checklist-row" data-status={row.status} role="listitem">
      <div className="mbot-checklist-row__left">
        <span className={`mbot-checklist-row__icon mbot-checklist-row__icon--${row.status}`}>
          <RowStatusIcon status={row.status} />
        </span>
        <Badge tone={row.status === 'running' ? 'thinking' : 'neutral'} size="xs" mono>
          @{row.partnerId}
        </Badge>
        <span className="mbot-checklist-row__label">{row.label}</span>
      </div>
      {row.detail ? <span className="mbot-checklist-row__detail">{row.detail}</span> : null}
    </div>
  );
}

export function LiveChecklistDock({
  state,
  hasRunningTurn,
  expanded,
  onToggleExpand,
}: LiveChecklistDockProps) {
  const dockClasses = state.visible ? 'mbot-checklist-dock' : 'mbot-checklist-dock mbot-checklist-dock--hidden';
  const dotClasses = hasRunningTurn ? 'mbot-checklist-dot mbot-checklist-dot--running' : 'mbot-checklist-dot';
  const summaryLabel = buildSummaryLabel(state);
  const ratio = state.totalSteps > 0 ? Math.min(100, Math.round((state.completedSteps / state.totalSteps) * 100)) : 0;

  return (
    <div className={dockClasses} aria-hidden={!state.visible} data-testid="live-checklist-dock">
      <div className="mbot-checklist-dock__inner">
        <div className="mbot-checklist-header">
          <div className="mbot-checklist-summary">
            <span className={dotClasses} aria-hidden="true" />
            <span className="mbot-checklist-summary__text">{summaryLabel}</span>
            {state.totalSteps > 0 ? (
              <span className="mbot-checklist-progress" aria-hidden="true">
                <span className="mbot-checklist-progress__fill" style={{ width: `${ratio}%` }} />
              </span>
            ) : null}
          </div>
          <Button
            variant="ghost"
            size="xs"
            disabled={!state.visible}
            aria-expanded={state.visible ? expanded : false}
            aria-label={expanded ? '收起实时步骤清单' : '展开实时步骤清单'}
            onClick={onToggleExpand}
          >
            <span>{expanded ? '收起' : '步骤'}</span>
            {expanded ? <ChevronDown size={12} /> : <ChevronUp size={12} />}
          </Button>
        </div>
        {state.visible && expanded && state.rows.length > 0 ? (
          <div className="mbot-checklist-rows" role="list" aria-label="实时执行步骤清单">
            {state.rows.map((row) => (
              <ChecklistRowItem key={row.id} row={row} />
            ))}
          </div>
        ) : null}
      </div>
    </div>
  );
}
