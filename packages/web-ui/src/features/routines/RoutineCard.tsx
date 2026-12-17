/**
 * Purpose: Single Scheduled Routine card with destination/model badges, enable switch, and non-wrapping actions.
 * Context: Rendered inside RoutinesView card-stream mode; pairs with RoutineTable for dual-view parity.
 * Exports/Usage: Export RoutineCard, RoutineCardProps, and RoutineRunFeedback from './RoutineCard.tsx'.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ./routineFormatters.ts.
 */
import { ArrowUpRight, Clock, Pencil, Play, Terminal, Trash2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Badge, Button, Switch, type BadgeTone } from '../../components/ui/index.ts';
import { i18n } from '../../i18n/index.ts';
import type { CatalogModelEntry, RoutineRecord, SmartRouteRecord } from '../../types/index.ts';
import {
  formatRoutineDestinationBadge,
  formatRoutineModelBadge,
  formatRoutineTime,
  formatScheduleLabel,
  getMemoryRoutineBadgeMeta,
  isMemoryCurationRoutine,
  resolveRoutineTargetConversationId,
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
  conversationTitleMap?: ReadonlyMap<string, string>;
  threadTitle: string | null;
  smartRoutes?: readonly SmartRouteRecord[];
  modelsCatalog?: readonly CatalogModelEntry[];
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
  const { t } = useTranslation(['routines', 'common']);
  const { routine, toggling, running } = props;
  const targetConvId = resolveRoutineTargetConversationId(routine);
  return (
    <div className="mbot-routine-card__controls">
      <Switch
        checked={routine.enabled}
        disabled={toggling}
        ariaLabel={t('routines.actions.toggleAria', { name: routine.name })}
        label={routine.enabled ? t('routines.status.enabled') : t('routines.status.paused')}
        onCheckedChange={(next) => props.onToggleEnabled(routine.id, next)}
      />
      <Button variant="primary" size="xs" loading={running} onClick={() => props.onRunNow(routine.id)}>
        {!running ? <Play size={12} /> : null}
        <span>{t('routines.actions.runNow')}</span>
      </Button>
      <Button
        variant="secondary"
        size="xs"
        disabled={!targetConvId}
        title={!targetConvId ? t('routines.actions.noConversationYet') : undefined}
        onClick={() => props.onOpenConversation(routine)}
      >
        <ArrowUpRight size={12} />
        <span>{t('routines.actions.openConversation')}</span>
      </Button>
      <Button variant="secondary" size="xs" onClick={() => props.onEdit(routine)}>
        <Pencil size={12} />
        <span>{t('common:edit')}</span>
      </Button>
      <Button variant="danger" size="xs" onClick={() => props.onDelete(routine)}>
        <Trash2 size={12} />
        <span>{t('common:delete')}</span>
      </Button>
    </div>
  );
}

function resolveCardStatusBadge(status?: string, running = false): { label: string; tone: BadgeTone } {
  const norm = status?.trim().toLowerCase() ?? '';
  if (!running && norm === 'script_ok') return { label: i18n.t('routines:routines.status.scriptOk'), tone: 'ok' };
  if (!running && norm === 'script_escalated') return { label: i18n.t('routines:routines.status.scriptEscalated'), tone: 'warn' };
  return resolveStatusBadge(status, running);
}

function RoutineCardHeader(
  props: Pick<
    RoutineCardProps,
    'routine' | 'smartRoutes' | 'modelsCatalog' | 'toggling' | 'running' | 'onToggleEnabled' | 'onRunNow' | 'onOpenConversation' | 'onEdit' | 'onDelete'
  >,
) {
  const { t } = useTranslation('routines');
  const { routine, running, smartRoutes, modelsCatalog } = props;
  const statusInfo = resolveCardStatusBadge(routine.lastStatus, running);
  const modelBadge = formatRoutineModelBadge(routine, { smartRoutes, modelsCatalog });
  const isScript = routine.executionMode === 'script';
  const memoryBadge = isMemoryCurationRoutine(routine) ? getMemoryRoutineBadgeMeta(routine) : null;

  return (
    <header className="mbot-routine-card__head">
      <div className="mbot-routine-card__title-row">
        <h3 className="mbot-routine-card__name">{routine.name}</h3>
        <Badge tone={routine.enabled ? 'ok' : 'neutral'} size="xs">{routine.enabled ? t('routines.status.enabled') : t('routines.status.paused')}</Badge>
        {memoryBadge ? (
          <Badge tone="info" size="xs" className="rtn-memory-badge" title={memoryBadge.scopeLabel}>
            {memoryBadge.label}
          </Badge>
        ) : null}
        {isScript ? <Badge tone="thinking" size="xs"><Terminal size={10} /><span>{t('routines.badges.script')}</span></Badge> : null}
        <Badge tone={modelBadge.isInherit ? 'neutral' : 'info'} size="xs" title={modelBadge.engineLabel}>
          {modelBadge.label}
        </Badge>
        <Badge tone={statusInfo.tone} size="xs">{statusInfo.label}</Badge>
        {isScript && typeof routine.lastExitCode === 'number' ? (
          <Badge tone={routine.lastExitCode === 0 ? 'ok' : 'danger'} size="xs" mono>exit {routine.lastExitCode}</Badge>
        ) : null}
      </div>
      <RoutineCardControls {...props} />
    </header>
  );
}

function formatCardPreview(routine: RoutineRecord): string {
  const memoryMeta = isMemoryCurationRoutine(routine) ? getMemoryRoutineBadgeMeta(routine) : null;
  if (memoryMeta) return i18n.t('routines:routines.badges.memoryPreview', { scopeLabel: memoryMeta.scopeLabel });
  if (routine.executionMode === 'script' && routine.scriptConfig?.command) {
    return routine.prompt.trim() || `$ ${routine.scriptConfig.command}`;
  }
  return routine.prompt;
}
export function RoutineCard(props: RoutineCardProps) {
  const { t } = useTranslation('routines');
  const { routine, partnerName, conversationTitle, conversationTitleMap, threadTitle, feedback } = props;
  const cls = ['mbot-routine-card', !routine.enabled ? 'mbot-routine-card--paused' : ''].filter(Boolean).join(' ');
  const previewText = formatCardPreview(routine);
  const titleMap = conversationTitleMap ?? new Map([[routine.conversationId, conversationTitle]]);
  const destBadge = formatRoutineDestinationBadge(routine, titleMap, threadTitle);
  const displayPartnerName = partnerName.trim() || routine.partnerId;

  return (
    <article className={cls} data-routine-id={routine.id}>
      <RoutineCardHeader {...props} />
      <div className="mbot-routine-card__meta">
        <Badge tone="outline" size="sm" title={routine.partnerId}>{t('routines.badges.partnerPrefix', { name: displayPartnerName })}</Badge>
        <Badge tone="neutral" size="sm" mono><Clock size={11} /><span>{formatScheduleLabel(routine)}</span></Badge>
        <Badge tone={destBadge.tone} size="sm" title={routine.cwd ?? undefined}>{destBadge.label}</Badge>
        {routine.silentWhenIdle ? <Badge tone="warn" size="xs">{t('routines.badges.silentWhenIdle')}</Badge> : null}
      </div>
      <p className="mbot-routine-card__prompt">{previewText}</p>
      <div className="mbot-routine-card__times">
        <span>{t('routines.card.lastRun', { time: formatRoutineTime(routine.lastRunAt) })}</span>
        <span>{t('routines.card.nextRun', { time: formatRoutineTime(routine.nextRunAt) })}</span>
      </div>
      {feedback ? (
        <div className={`mbot-routine-card__feedback mbot-routine-card__feedback--${feedback.kind}`} role="status">
          <span>{feedback.message}</span>
        </div>
      ) : null}
    </article>
  );
}
