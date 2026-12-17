/**
 * Purpose: Cindy-aligned desktop table view for Scheduled Routines with destination/model badges and non-wrapping actions.
 * Context: Rendered inside RoutinesView when viewMode === 'table'; shares RoutineRunFeedback and store callbacks with RoutineCard.
 * Exports/Usage: Export RoutineTable and RoutineTableProps from './RoutineTable.tsx'.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ./routineFormatters.ts, ./RoutineCard.tsx.
 */
import { ArrowUpRight, Clock, Pencil, Play, Terminal, Trash2 } from 'lucide-react';
import { Badge, Button, Switch, type BadgeTone } from '../../components/ui/index.ts';
import type { CatalogModelEntry, RoutineRecord, SmartRouteRecord } from '../../types/index.ts';
import type { RoutineRunFeedback } from './RoutineCard.tsx';
import {
  formatRoutineDestinationBadge,
  formatRoutineModelBadge,
  formatRoutineTime,
  formatScheduleCompact,
  getMemoryRoutineBadgeMeta,
  isMemoryCurationRoutine,
  resolveRoutineTargetConversationId,
  resolveStatusBadge,
} from './routineFormatters.ts';

function resolveTableStatusBadge(status?: string, running = false): { label: string; tone: BadgeTone } {
  const norm = status?.trim().toLowerCase() ?? '';
  if (!running && norm === 'script_ok') return { label: '脚本正常', tone: 'ok' };
  if (!running && norm === 'script_escalated') return { label: '脚本告警唤醒', tone: 'warn' };
  return resolveStatusBadge(status, running);
}

function formatRoutinePreview(routine: RoutineRecord): { text: string; title: string } {
  const memoryMeta = isMemoryCurationRoutine(routine) ? getMemoryRoutineBadgeMeta(routine) : null;
  const prompt = routine.prompt.trim();
  if (memoryMeta) {
    const text = `零 Token 水位门禁 · 有增量时自动整理${memoryMeta.scopeLabel}`;
    return { text, title: prompt || text };
  }
  if (routine.executionMode === 'script' && routine.scriptConfig?.command) {
    const cmd = routine.scriptConfig.command;
    return { text: prompt || `$ ${cmd}`, title: `$ ${cmd}${prompt ? ` · ${prompt}` : ''}` };
  }
  return { text: prompt, title: prompt };
}

export interface RoutineTableProps {
  routines: readonly RoutineRecord[];
  partnerNameMap: ReadonlyMap<string, string>;
  conversationTitleMap: ReadonlyMap<string, string>;
  resolveThreadTitle: (routine: RoutineRecord) => string | null;
  smartRoutes?: readonly SmartRouteRecord[];
  modelsCatalog?: readonly CatalogModelEntry[];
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
  conversationTitleMap: ReadonlyMap<string, string>;
  threadTitle: string | null;
  feedback: RoutineRunFeedback | null;
}) {
  const { routine, conversationTitleMap, threadTitle, feedback } = props;
  const isScript = routine.executionMode === 'script';
  const memoryBadge = isMemoryCurationRoutine(routine) ? getMemoryRoutineBadgeMeta(routine) : null;
  const preview = formatRoutinePreview(routine);
  const destBadge = formatRoutineDestinationBadge(routine, conversationTitleMap, threadTitle);

  return (
    <td className="mbot-routine-table__cell mbot-routine-table__cell--main">
      <div className="mbot-routine-table__title-row">
        <span className="mbot-routine-table__name">{routine.name}</span>
        {memoryBadge ? (
          <Badge tone="info" size="xs" className="rtn-memory-badge" title={memoryBadge.scopeLabel}>
            {memoryBadge.label}
          </Badge>
        ) : null}
        {isScript ? <Badge tone="thinking" size="xs"><Terminal size={10} /><span>脚本</span></Badge> : null}
        {routine.silentWhenIdle ? <Badge tone="outline" size="xs">空闲静默</Badge> : null}
      </div>
      <div className="mbot-routine-table__prompt" title={preview.title}>{preview.text}</div>
      <div className="mbot-routine-table__badges">
        <Badge tone={destBadge.tone} size="xs" title={routine.cwd ?? undefined}>
          {destBadge.label}
        </Badge>
      </div>
      {feedback ? (
        <div className={`mbot-routine-table__feedback mbot-routine-table__feedback--${feedback.kind}`} role="status">
          {feedback.message}
        </div>
      ) : null}
    </td>
  );
}

function RoutineMetaCells(props: {
  routine: RoutineRecord;
  partnerName: string;
  smartRoutes?: readonly SmartRouteRecord[];
  modelsCatalog?: readonly CatalogModelEntry[];
  running: boolean;
}) {
  const { routine, partnerName, smartRoutes, modelsCatalog, running } = props;
  const statusInfo = resolveTableStatusBadge(routine.lastStatus, running);
  const modelBadge = formatRoutineModelBadge(routine, { smartRoutes, modelsCatalog });
  const showExitCode = routine.executionMode === 'script' && typeof routine.lastExitCode === 'number';
  const displayPartnerName = partnerName.trim() || routine.partnerId;
  return (
    <>
      <td className="mbot-routine-table__cell">
        <div className="mbot-routine-table__partner">
          <span className="mbot-routine-table__partner-name" title={routine.partnerId}>
            {displayPartnerName}
          </span>
          <div className="mbot-routine-table__partner-sub">
            <Badge tone={modelBadge.isInherit ? 'neutral' : 'info'} size="xs" title={modelBadge.engineLabel}>{modelBadge.label}</Badge>
          </div>
        </div>
      </td>
      <td className="mbot-routine-table__cell">
        <div className="mbot-routine-table__schedule">
          <Badge tone="neutral" size="xs" mono={routine.scheduleKind === 'cron'}><Clock size={11} /><span>{formatScheduleCompact(routine)}</span></Badge>
          <span className="mbot-routine-table__subtime">下次: {formatRoutineTime(routine.nextRunAt)}</span>
        </div>
      </td>
      <td className="mbot-routine-table__cell">
        <div className="mbot-routine-table__status">
          <div className="mbot-routine-table__partner-sub">
            <Badge tone={statusInfo.tone} size="xs">{statusInfo.label}</Badge>
            {showExitCode ? <Badge tone={routine.lastExitCode === 0 ? 'ok' : 'danger'} size="xs" mono>exit {routine.lastExitCode}</Badge> : null}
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
  const targetConvId = resolveRoutineTargetConversationId(routine);
  return (
    <div className="mbot-routine-table__actions">
      <Button variant="primary" size="xs" loading={running} title="立即执行" onClick={() => props.onRunNow(routine.id)}>
        {!running ? <Play size={11} /> : null}
        <span>执行</span>
      </Button>
      <Button variant="secondary" size="xs" className="mbot-routine-table__icon-btn" disabled={!targetConvId} aria-label="打开会话" title={targetConvId ? '打开目标会话' : '尚未运行生成会话'} onClick={() => props.onOpenConversation(routine)}>
        <ArrowUpRight size={13} />
        <span className="mbot-routine-table__action-label">打开会话</span>
      </Button>
      <Button variant="secondary" size="xs" className="mbot-routine-table__icon-btn" aria-label="编辑任务" title="编辑任务" onClick={() => props.onEdit(routine)}>
        <Pencil size={12} />
        <span className="mbot-routine-table__action-label">编辑</span>
      </Button>
      <Button variant="danger" size="xs" className="mbot-routine-table__icon-btn" aria-label="删除任务" title="删除任务" onClick={() => props.onDelete(routine)}>
        <Trash2 size={12} />
        <span className="mbot-routine-table__action-label">删除</span>
      </Button>
    </div>
  );
}

function RoutineTableRow(props: {
  routine: RoutineRecord;
  partnerName: string;
  conversationTitleMap: ReadonlyMap<string, string>;
  threadTitle: string | null;
  smartRoutes?: readonly SmartRouteRecord[];
  modelsCatalog?: readonly CatalogModelEntry[];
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
      <RoutineNameCell routine={routine} conversationTitleMap={props.conversationTitleMap} threadTitle={props.threadTitle} feedback={props.feedback} />
      <RoutineMetaCells routine={routine} partnerName={props.partnerName} smartRoutes={props.smartRoutes} modelsCatalog={props.modelsCatalog} running={props.running} />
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
            <th>任务名称 / 运行目标</th>
            <th>伙伴与模型</th>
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
              partnerName={(props.partnerNameMap.get(routine.partnerId) ?? '').trim() || routine.partnerId}
              conversationTitleMap={props.conversationTitleMap}
              threadTitle={props.resolveThreadTitle(routine)}
              smartRoutes={props.smartRoutes}
              modelsCatalog={props.modelsCatalog}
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
