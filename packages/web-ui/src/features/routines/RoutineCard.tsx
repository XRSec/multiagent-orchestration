/**
 * Purpose: Single Scheduled Routine card with semantic status badge, enable switch, and non-wrapping actions.
 * Context: Rendered inside RoutinesView card-stream mode; pairs with RoutineTable for dual-view parity.
 * Exports/Usage: Export RoutineCard, RoutineCardProps, and RoutineRunFeedback from './RoutineCard.tsx'.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ./routineFormatters.ts.
 */
import { ArrowUpRight, Clock, Pencil, Play, Terminal, Trash2 } from 'lucide-react';
import { Badge, Button, Switch, type BadgeTone } from '../../components/ui/index.ts';
import type { RoutineRecord } from '../../types/index.ts';
import {
  formatRoutineTime,
  formatScheduleLabel,
  resolveStatusBadge,
} from './routineFormatters.ts';

export interface RoutineRunFeedback {
  kind: 'triggered' | 'suppressed' | 'error';
  message: string;
}

export interface RoutineCardProps {
  routine: RoutineRecord;
  partnerName: string;
  conversationTitle: string;
  threadTitle: string | null;
  toggling: boolean;
  running: boolean;
  feedback: RoutineRunFeedback | null;
  onToggleEnabled: (routineId: string, nextEnabled: boolean) => void;
  onRunNow: (routineId: string) => void;
  onEdit: (routine: RoutineRecord) => void;
  onDelete: (routine: RoutineRecord) => void;
  onOpenConversation: (routine: RoutineRecord) => void;
}

function RoutineCardControls(
  props: Pick<
    RoutineCardProps,
    'routine' | 'toggling' | 'running' | 'onToggleEnabled' | 'onRunNow' | 'onOpenConversation' | 'onEdit' | 'onDelete'
  >,
) {
  const { routine, toggling, running } = props;
  return (
    <div className="mbot-routine-card__controls">
      <Switch
        checked={routine.enabled}
        disabled={toggling}
        ariaLabel={`切换任务 ${routine.name} 启用状态`}
        label={routine.enabled ? '启用中' : '已暂停'}
        onCheckedChange={(next) => props.onToggleEnabled(routine.id, next)}
      />
      <Button variant="primary" size="xs" loading={running} onClick={() => props.onRunNow(routine.id)}>
        {!running ? <Play size={12} /> : null}
        <span>立即执行</span>
      </Button>
      <Button variant="secondary" size="xs" onClick={() => props.onOpenConversation(routine)}>
        <ArrowUpRight size={12} />
        <span>打开会话</span>
      </Button>
      <Button variant="secondary" size="xs" onClick={() => props.onEdit(routine)}>
        <Pencil size={12} />
        <span>编辑</span>
      </Button>
      <Button variant="danger" size="xs" onClick={() => props.onDelete(routine)}>
        <Trash2 size={12} />
        <span>删除</span>
      </Button>
    </div>
  );
}

function resolveCardStatusBadge(status?: string, running = false): { label: string; tone: BadgeTone } {
  const norm = status?.trim().toLowerCase() ?? '';
  if (!running && norm === 'script_ok') return { label: '脚本正常', tone: 'ok' };
  if (!running && norm === 'script_escalated') return { label: '脚本告警唤醒', tone: 'warn' };
  return resolveStatusBadge(status, running);
}

function RoutineCardHeader(
  props: Pick<
    RoutineCardProps,
    'routine' | 'toggling' | 'running' | 'onToggleEnabled' | 'onRunNow' | 'onOpenConversation' | 'onEdit' | 'onDelete'
  >,
) {
  const { routine, running } = props;
  const statusInfo = resolveCardStatusBadge(routine.lastStatus, running);
  const harnessLabel = routine.harness === 'claude-code' ? 'Claude Code' : 'Antigravity';
  const isScript = routine.executionMode === 'script';

  return (
    <header className="mbot-routine-card__head">
      <div className="mbot-routine-card__title-row">
        <h3 className="mbot-routine-card__name">{routine.name}</h3>
        <Badge tone={routine.enabled ? 'ok' : 'neutral'} size="xs">{routine.enabled ? '启用中' : '已暂停'}</Badge>
        {isScript ? <Badge tone="thinking" size="xs"><Terminal size={10} /><span>脚本</span></Badge> : null}
        <Badge tone="info" size="xs">{harnessLabel}</Badge>
        <Badge tone={statusInfo.tone} size="xs">{statusInfo.label}</Badge>
        {isScript && typeof routine.lastExitCode === 'number' ? (
          <Badge tone={routine.lastExitCode === 0 ? 'ok' : 'danger'} size="xs" mono>exit {routine.lastExitCode}</Badge>
        ) : null}
      </div>
      <RoutineCardControls {...props} />
    </header>
  );
}

export function RoutineCard(props: RoutineCardProps) {
  const { routine, partnerName, conversationTitle, threadTitle, feedback } = props;
  const cls = ['mbot-routine-card', !routine.enabled ? 'mbot-routine-card--paused' : ''].filter(Boolean).join(' ');
  const isScript = routine.executionMode === 'script';
  const previewText = isScript && routine.scriptConfig?.command
    ? `$ ${routine.scriptConfig.command}${routine.prompt.trim() ? `\n${routine.prompt.trim()}` : ''}`
    : routine.prompt;

  return (
    <article className={cls} data-routine-id={routine.id}>
      <RoutineCardHeader {...props} />
      <div className="mbot-routine-card__meta">
        <Badge tone="outline" size="sm">伙伴: {partnerName} (@{routine.partnerId})</Badge>
        <Badge tone="neutral" size="sm" mono><Clock size={11} /><span>{formatScheduleLabel(routine)}</span></Badge>
        <Badge tone="neutral" size="sm">会话: {conversationTitle}{threadTitle ? ` / #${threadTitle}` : ''}</Badge>
        {routine.silentWhenIdle ? <Badge tone="warn" size="xs">空闲静默</Badge> : null}
        {routine.persistentSession ? <Badge tone="thinking" size="xs">持久会话</Badge> : null}
      </div>
      <p className="mbot-routine-card__prompt">{previewText}</p>
      <div className="mbot-routine-card__times">
        <span>上次执行: {formatRoutineTime(routine.lastRunAt)}</span>
        <span>下次执行: {formatRoutineTime(routine.nextRunAt)}</span>
      </div>
      {feedback ? (
        <div className={`mbot-routine-card__feedback mbot-routine-card__feedback--${feedback.kind}`} role="status">
          <span>{feedback.message}</span>
        </div>
      ) : null}
    </article>
  );
}
