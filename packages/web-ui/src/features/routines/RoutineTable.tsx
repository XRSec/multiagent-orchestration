/**
 * Purpose: Cindy-aligned desktop table view for Scheduled Routines with destination/model badges and non-wrapping actions.
 * Context: Rendered inside RoutinesView when viewMode === 'table'; shares RoutineRunFeedback and store callbacks with RoutineCard.
 * Exports/Usage: Export RoutineTable and RoutineTableProps from './RoutineTable.tsx'.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ./routineFormatters.ts, ./RoutineCard.tsx.
 */
import { ArrowUpRight, Clock, Pencil, Play, Terminal, Trash2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Badge, Button, Switch, type BadgeTone } from '../../components/ui/index.ts';
import { i18n } from '../../i18n/index.ts';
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
  if (!running && norm === 'script_ok') return { label: i18n.t('routines:routines.status.scriptOk'), tone: 'ok' };
  if (!running && norm === 'script_escalated') return { label: i18n.t('routines:routines.status.scriptEscalated'), tone: 'warn' };
  return resolveStatusBadge(status, running);
}

function formatRoutinePreview(routine: RoutineRecord): { text: string; title: string } {
  const memoryMeta = isMemoryCurationRoutine(routine) ? getMemoryRoutineBadgeMeta(routine) : null;
  const prompt = routine.prompt.trim();
  if (memoryMeta) {
    const text = i18n.t('routines:routines.badges.memoryPreview', { scopeLabel: memoryMeta.scopeLabel });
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
  const { t } = useTranslation('routines');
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
        {isScript ? <Badge tone="thinking" size="xs"><Terminal size={10} /><span>{t('routines.badges.script')}</span></Badge> : null}
        {routine.silentWhenIdle ? <Badge tone="outline" size="xs">{t('routines.badges.silentWhenIdle')}</Badge> : null}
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
  const { t } = useTranslation('routines');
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
          <span className="mbot-routine-table__subtime">{t('routines.table.nextRunPrefix', { time: formatRoutineTime(routine.nextRunAt) })}</span>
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
  const { t } = useTranslation(['routines', 'common']);
  const { routine, running } = props;
  const targetConvId = resolveRoutineTargetConversationId(routine);
  return (
    <div className="mbot-routine-table__actions">
      <Button variant="primary" size="xs" loading={running} title={t('routines.actions.runNow')} onClick={() => props.onRunNow(routine.id)}>
        {!running ? <Play size={11} /> : null}
        <span>{t('routines.actions.runShort')}</span>
      </Button>
      <Button variant="secondary" size="xs" className="mbot-routine-table__icon-btn" disabled={!targetConvId} aria-label={t('routines.actions.openConversation')} title={targetConvId ? t('routines.actions.openConversationTitle') : t('routines.actions.noConversationYet')} onClick={() => props.onOpenConversation(routine)}>
        <ArrowUpRight size={13} />
        <span className="mbot-routine-table__action-label">{t('routines.actions.openConversation')}</span>
      </Button>
      <Button variant="secondary" size="xs" className="mbot-routine-table__icon-btn" aria-label={t('routines.actions.editRoutineAria')} title={t('routines.actions.editRoutineAria')} onClick={() => props.onEdit(routine)}>
        <Pencil size={12} />
        <span className="mbot-routine-table__action-label">{t('common:edit')}</span>
      </Button>
      <Button variant="danger" size="xs" className="mbot-routine-table__icon-btn" aria-label={t('routines.actions.deleteRoutineAria')} title={t('routines.actions.deleteRoutineAria')} onClick={() => props.onDelete(routine)}>
        <Trash2 size={12} />
        <span className="mbot-routine-table__action-label">{t('common:delete')}</span>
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
  const { t } = useTranslation('routines');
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
          ariaLabel={t('routines.actions.toggleAria', { name: routine.name })}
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
  const { t } = useTranslation('routines');
  return (
    <div className="mbot-routine-table-wrap">
      <table className="mbot-routine-table" aria-label={t('routines.table.ariaLabel')}>
        <thead>
          <tr>
            <th>{t('routines.table.colNameTarget')}</th>
            <th>{t('routines.table.colPartnerModel')}</th>
            <th>{t('routines.table.colSchedule')}</th>
            <th>{t('routines.table.colLastRun')}</th>
            <th>{t('routines.table.colEnabled')}</th>
            <th className="mbot-routine-table__th-actions">{t('routines.table.colActions')}</th>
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
