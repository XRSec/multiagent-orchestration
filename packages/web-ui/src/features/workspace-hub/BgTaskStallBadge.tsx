/**
 * Purpose: Compact background-task stall & interactive-prompt warning badge with collapsible 2KB log-tail preview and force-stop button.
 * Context: Embedded in BackgroundTasksSection task cards and SubagentColumnPane to give deterministic visibility and one-click escape hatch.
 * Exports/Usage: Export BgTaskStallBadge, BgTaskStallBadgeProps, pickAttentionBgTask, and formatStallMinutes.
 * Prerequisites: React 19, lucide-react, ../../api/agySubagentClient.ts, ../../components/ui/index.ts, ./workspaceHubTasks.css.
 */
import { useState, type MouseEvent } from 'react';
import { AlertTriangle, ChevronDown, ChevronRight, Square } from 'lucide-react';
import type { ActiveBgTaskDiagnostic } from '../../api/agySubagentClient.ts';
import { Badge } from '../../components/ui/index.ts';
import './workspaceHubTasks.css';

export interface BgTaskStallBadgeProps {
  tasks?: readonly ActiveBgTaskDiagnostic[];
  onForceStop?: () => Promise<unknown> | void;
  defaultExpanded?: boolean;
}

export function formatStallMinutes(silentMs?: number): string {
  const mins = Math.max(1, Math.round((silentMs ?? 0) / 60_000));
  return `${mins}m`;
}

export function pickAttentionBgTask(tasks?: readonly ActiveBgTaskDiagnostic[]): ActiveBgTaskDiagnostic | undefined {
  if (!tasks || tasks.length === 0) return undefined;
  return tasks.find((t) => t.likelyInteractivePrompt) ?? tasks.find((t) => t.likelyStalled);
}

function BgTaskStallPills({ task }: { task: ActiveBgTaskDiagnostic }) {
  return (
    <div className="mbot-bg-stall__pills">
      {task.likelyInteractivePrompt ? (
        <Badge tone="warn" size="xs" data-testid="bg-task-prompt-pill">
          <AlertTriangle size={11} aria-hidden="true" />
          <span>等待交互输入</span>
        </Badge>
      ) : null}
      {task.likelyStalled ? (
        <Badge tone="warn" size="xs" data-testid="bg-task-stall-pill">
          <AlertTriangle size={11} aria-hidden="true" />
          <span>疑似静默卡住 · {formatStallMinutes(task.silentMs)}</span>
        </Badge>
      ) : null}
    </div>
  );
}

function BgTaskStallActions({
  expanded,
  stopping,
  canStop,
  onToggle,
  onStop,
}: {
  expanded: boolean;
  stopping: boolean;
  canStop: boolean;
  onToggle: (e: MouseEvent<HTMLButtonElement>) => void;
  onStop: (e: MouseEvent<HTMLButtonElement>) => void;
}) {
  return (
    <div className="mbot-bg-stall__actions">
      <button type="button" className="mbot-bg-stall__toggle" data-testid="bg-task-log-toggle" aria-expanded={expanded} onClick={onToggle}>
        {expanded ? <ChevronDown size={11} aria-hidden="true" /> : <ChevronRight size={11} aria-hidden="true" />}
        <span>{expanded ? '收起日志' : '日志尾部'}</span>
      </button>
      <button type="button" className="mbot-bg-stall__stop-btn" data-testid="bg-task-force-stop" disabled={stopping || !canStop} onClick={onStop}>
        <Square size={10} aria-hidden="true" />
        <span>{stopping ? '停止中…' : '强制停止'}</span>
      </button>
    </div>
  );
}

export function BgTaskStallBadge({ tasks, onForceStop, defaultExpanded = false }: BgTaskStallBadgeProps) {
  const [expanded, setExpanded] = useState(defaultExpanded);
  const [stopping, setStopping] = useState(false);
  const task = pickAttentionBgTask(tasks);
  if (!task) return null;

  const handleToggle = (event: MouseEvent<HTMLButtonElement>): void => {
    event.stopPropagation();
    setExpanded((prev) => !prev);
  };

  const handleForceStop = (event: MouseEvent<HTMLButtonElement>): void => {
    event.stopPropagation();
    if (stopping || !onForceStop) return;
    setStopping(true);
    void Promise.resolve(onForceStop()).finally(() => setStopping(false));
  };

  return (
    <div className="mbot-bg-stall" data-testid="bg-task-stall-badge" onClick={(e) => e.stopPropagation()}>
      <div className="mbot-bg-stall__bar">
        <BgTaskStallPills task={task} />
        <BgTaskStallActions expanded={expanded} stopping={stopping} canStop={Boolean(onForceStop)} onToggle={handleToggle} onStop={handleForceStop} />
      </div>
      {expanded ? (
        <pre className="mbot-bg-stall__log" data-testid="bg-task-log-tail">
          {task.tailLines.length > 0 ? task.tailLines.join('\n') : '暂无日志输出'}
        </pre>
      ) : null}
    </div>
  );
}
