/**
 * Purpose: Cindy-aligned desktop table view for Scheduled Routines with semantic status badges and non-wrapping actions.
 * Context: Rendered inside RoutinesView when viewMode === 'table'; shares RoutineRunFeedback and store callbacks with RoutineCard.
 * Exports/Usage: Export RoutineTable and RoutineTableProps from './RoutineTable.tsx'.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ./routineFormatters.ts, ./RoutineCard.tsx.
 */
import { ArrowUpRight, Clock, Pencil, Play, Terminal, Trash2 } from 'lucide-react';
import { Badge, Button, Switch, type BadgeTone } from '../../components/ui/index.ts';
import type { RoutineRecord } from '../../types/index.ts';
import type { RoutineRunFeedback } from './RoutineCard.tsx';
import {
  formatRoutineTime,
  formatScheduleCompact,
  resolveStatusBadge,
} from './routineFormatters.ts';

function resolveTableStatusBadge(status?: string, running = false): { label: string; tone: BadgeTone } {
  const norm = status?.trim().toLowerCase() ?? '';
  if (!running && norm === 'script_ok') return { label: '脚本正常', tone: 'ok' };
  if (!running && norm === 'script_escalated') return { label: '脚本告警唤醒', tone: 'warn' };
  return resolveStatusBadge(status, running);
}

function formatRoutinePreview(routine: RoutineRecord): string {
  const prompt = routine.prompt.trim();
  if (routine.executionMode === 'script' && routine.scriptConfig?.command) {
    return prompt ? `$ ${routine.scriptConfig.command} · ${prompt}` : `$ ${routine.scriptConfig.command}`;
  }
  return routine.prompt;
}

export interface RoutineTableProps {
  routines: readonly RoutineRecord[];
  partnerNameMap: ReadonlyMap<string, string>;
  conversationTitleMap: ReadonlyMap<string, string>;
  resolveThreadTitle: (routine: RoutineRecord) => string | null;
  togglingId: string | null;
  runningId: string | null;
  feedbackById: Record<string, RoutineRunFeedback>;
  onToggleEnabled: (routineId: string, nextEnabled: boolean) => void;
  onRunNow: (routineId: string) => void;
  onOpenConversation: (routine: RoutineRecord) => void;
  onEdit: (routine: RoutineRecord) => void;
  onDelete: (routine: RoutineRecord) => void;
}

function RoutineNameCell(props: {
  routine: RoutineRecord;
  conversationTitle: string;
  threadTitle: string | null;
  feedback: RoutineRunFeedback | null;
}) {
  const { routine, conversationTitle, threadTitle, feedback } = props;
  const isScript = routine.executionMode === 'script';
  const preview = formatRoutinePreview(routine);
  return (
    <td className="mbot-routine-table__cell mbot-routine-table__cell--main">
      <div className="mbot-routine-table__title-row">
        <span className="mbot-routine-table__name">{routine.name}</span>
        {isScript ? <Badge tone="thinking" size="xs"><Terminal size={10} /><span>脚本</span></Badge> : null}
        {routine.silentWhenIdle ? <Badge tone="outline" size="xs">空闲静默</Badge> : null}
        {routine.persistentSession ? <Badge tone="thinking" size="xs">持久会话</Badge> : null}
      </div>
      <div className="mbot-routine-table__prompt" title={preview}>{preview}</div>
      <div className="mbot-routine-table__scope">
        会话: {conversationTitle}{threadTitle ? ` / #${threadTitle}` : ''}
      </div>
      {feedback ? (
        <div className={`mbot-routine-table__feedback mbot-routine-table__feedback--${feedback.kind}`} role="status">
          {feedback.message}
        </div>
      ) : null}
    </td>
  );
}

function RoutineMetaCells({
  routine,
  partnerName,
  running,
}: {
  routine: RoutineRecord;
  partnerName: string;
  running: boolean;
}) {
  const statusInfo = resolveTableStatusBadge(routine.lastStatus, running);
  const harnessLabel = routine.harness === 'claude-code' ? 'Claude Code' : 'Antigravity';
  const showExitCode = routine.executionMode === 'script' && typeof routine.lastExitCode === 'number';

  return (
    <>
      <td className="mbot-routine-table__cell">
        <div className="mbot-routine-table__partner">
          <span className="mbot-routine-table__partner-name">{partnerName}</span>
          <div className="mbot-routine-table__partner-sub">
            <span className="mbot-routine-table__partner-id">@{routine.partnerId}</span>
            <Badge tone="info" size="xs">{harnessLabel}</Badge>
          </div>
        </div>
      </td>
      <td className="mbot-routine-table__cell">
        <div className="mbot-routine-table__schedule">
          <Badge tone="neutral" size="xs" mono={routine.scheduleKind === 'cron'}>
            <Clock size={11} />
            <span>{formatScheduleCompact(routine)}</span>
          </Badge>
          <span className="mbot-routine-table__subtime">下次: {formatRoutineTime(routine.nextRunAt)}</span>
        </div>
      </td>
      <td className="mbot-routine-table__cell">
        <div className="mbot-routine-table__status">
          <div className="mbot-routine-table__partner-sub">
            <Badge tone={statusInfo.tone} size="xs">{statusInfo.label}</Badge>
            {showExitCode ? (
              <Badge tone={routine.lastExitCode === 0 ? 'ok' : 'danger'} size="xs" mono>exit {routine.lastExitCode}</Badge>
            ) : null}
          </div>
          <span className="mbot-routine-table__subtime">{formatRoutineTime(routine.lastRunAt)}</span>
        </div>
      </td>
    </>
  );
}

function RoutineRowActions(props: {
  routine: RoutineRecord;
  running: boolean;
  onRunNow: (routineId: string) => void;
  onOpenConversation: (routine: RoutineRecord) => void;
  onEdit: (routine: RoutineRecord) => void;
  onDelete: (routine: RoutineRecord) => void;
}) {
  const { routine, running } = props;
  return (
    <div className="mbot-routine-table__actions">
      <Button variant="primary" size="xs" loading={running} onClick={() => props.onRunNow(routine.id)}>
        {!running ? <Play size={11} /> : null}
        <span>立即执行</span>
      </Button>
      <Button variant="secondary" size="xs" onClick={() => props.onOpenConversation(routine)}>
        <ArrowUpRight size={12} />
        <span>打开会话</span>
      </Button>
      <Button variant="secondary" size="xs" onClick={() => props.onEdit(routine)}>
        <Pencil size={11} />
        <span>编辑</span>
      </Button>
      <Button variant="danger" size="xs" onClick={() => props.onDelete(routine)}>
        <Trash2 size={11} />
        <span>删除</span>
      </Button>
    </div>
  );
}

function RoutineTableRow(props: {
  routine: RoutineRecord;
  partnerName: string;
  conversationTitle: string;
  threadTitle: string | null;
  toggling: boolean;
  running: boolean;
  feedback: RoutineRunFeedback | null;
  onToggleEnabled: (routineId: string, nextEnabled: boolean) => void;
  onRunNow: (routineId: string) => void;
  onOpenConversation: (routine: RoutineRecord) => void;
  onEdit: (routine: RoutineRecord) => void;
  onDelete: (routine: RoutineRecord) => void;
}) {
  const { routine } = props;
  const rowCls = !routine.enabled ? 'mbot-routine-table__row mbot-routine-table__row--paused' : 'mbot-routine-table__row';

  return (
    <tr className={rowCls} data-routine-id={routine.id}>
      <RoutineNameCell routine={routine} conversationTitle={props.conversationTitle} threadTitle={props.threadTitle} feedback={props.feedback} />
      <RoutineMetaCells routine={routine} partnerName={props.partnerName} running={props.running} />
      <td className="mbot-routine-table__cell mbot-routine-table__cell--switch">
        <Switch
          checked={routine.enabled}
          disabled={props.toggling}
          ariaLabel={`切换任务 ${routine.name} 启用状态`}
          onCheckedChange={(next) => props.onToggleEnabled(routine.id, next)}
        />
      </td>
      <td className="mbot-routine-table__cell mbot-routine-table__cell--actions">
        <RoutineRowActions
          routine={routine}
          running={props.running}
          onRunNow={props.onRunNow}
          onOpenConversation={props.onOpenConversation}
          onEdit={props.onEdit}
          onDelete={props.onDelete}
        />
      </td>
    </tr>
  );
}

export function RoutineTable(props: RoutineTableProps) {
  return (
    <div className="mbot-routine-table-wrap">
      <table className="mbot-routine-table" aria-label="定时任务列表">
        <thead>
          <tr>
            <th>任务名称 / 指令预览</th>
            <th>执行伙伴</th>
            <th>调度周期</th>
            <th>最近运行</th>
            <th>启用</th>
            <th className="mbot-routine-table__th-actions">操作</th>
          </tr>
        </thead>
        <tbody>
          {props.routines.map((routine) => (
            <RoutineTableRow
              key={routine.id}
              routine={routine}
              partnerName={props.partnerNameMap.get(routine.partnerId) ?? routine.partnerId}
              conversationTitle={props.conversationTitleMap.get(routine.conversationId) ?? routine.conversationId}
              threadTitle={props.resolveThreadTitle(routine)}
              toggling={props.togglingId === routine.id}
              running={props.runningId === routine.id}
              feedback={props.feedbackById[routine.id] ?? null}
              onToggleEnabled={props.onToggleEnabled}
              onRunNow={props.onRunNow}
              onOpenConversation={props.onOpenConversation}
              onEdit={props.onEdit}
              onDelete={props.onDelete}
            />
          ))}
        </tbody>
      </table>
    </div>
  );
}
