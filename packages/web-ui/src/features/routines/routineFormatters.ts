/**
 * Purpose: Pure formatting, cron presets, semantic status mappers, and form validators for Routines Workbench.
 * Context: Keeps RoutineTable, RoutineCard, and RoutineFormDialog concise with shallow branching and zero side effects.
 * Exports/Usage: Export RoutineFilter, RoutineViewMode, IntervalUnit, RoutineFormState, CRON_PRESETS, formatters, and validators.
 * Prerequisites: ../../components/ui/index.ts and ../../types/index.ts.
 */
import type { BadgeTone } from '../../components/ui/index.ts';
import type {
  ConversationRecord,
  HarnessId,
  RegisteredPartnerRecord,
  RoutineRecord,
  ScheduleKind,
} from '../../types/index.ts';
import { filterSelectablePartners } from '../partners/partnerVisibility.ts';

export type RoutineFilter = 'all' | 'enabled' | 'paused';
export type RoutineViewMode = 'table' | 'cards';
export type IntervalUnit = 'minutes' | 'ms';

export interface CronPreset {
  label: string;
  expr: string;
}

export const CRON_PRESETS: readonly CronPreset[] = [
  { label: '每 15 分钟', expr: '*/15 * * * *' },
  { label: '每小时整点', expr: '0 * * * *' },
  { label: '每天 09:00', expr: '0 9 * * *' },
  { label: '工作日 09:00', expr: '0 9 * * 1-5' },
];

export interface RoutineFormState {
  name: string;
  partnerId: string;
  harness: HarnessId;
  conversationId: string;
  threadId: string;
  scheduleKind: ScheduleKind;
  cronExpr: string;
  intervalValue: string;
  intervalUnit: IntervalUnit;
  prompt: string;
  silentWhenIdle: boolean;
  persistentSession: boolean;
}

export function formatIntervalMs(ms?: number): string {
  if (!ms || ms <= 0) return '未设置间隔';
  if (ms % 3_600_000 === 0) return `每 ${ms / 3_600_000} 小时`;
  if (ms % 60_000 === 0) return `每 ${ms / 60_000} 分钟`;
  if (ms % 1_000 === 0) return `每 ${ms / 1_000} 秒`;
  return `每 ${ms} ms`;
}

export function formatScheduleLabel(routine: RoutineRecord): string {
  if (routine.scheduleKind === 'cron') {
    return routine.cronExpr ? `Cron: ${routine.cronExpr}` : 'Cron: 未设置';
  }
  return `间隔: ${formatIntervalMs(routine.intervalMs)}`;
}

export function formatScheduleCompact(routine: RoutineRecord): string {
  if (routine.scheduleKind === 'cron') {
    return routine.cronExpr || '未设置 Cron';
  }
  return formatIntervalMs(routine.intervalMs);
}

export function formatRoutineTime(iso?: string): string {
  if (!iso) return '—';
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return iso;
  return parsed.toLocaleString('zh-CN', { hour12: false });
}

export function resolveStatusBadge(
  status?: string,
  running = false,
): { label: string; tone: BadgeTone } {
  const norm = status?.trim().toLowerCase() ?? '';
  if (running || norm === 'running' || norm === 'in_progress') {
    return { label: '运行中', tone: 'thinking' };
  }
  if (!norm) {
    return { label: '待执行', tone: 'neutral' };
  }
  if (norm === 'suppressed_idle' || norm.includes('suppressed') || norm === 'skipped') {
    return { label: '静默跳过', tone: 'warn' };
  }
  if (norm === 'ok' || norm === 'completed' || norm === 'succeeded' || norm === 'success' || norm === 'triggered') {
    return { label: '成功', tone: 'ok' };
  }
  if (norm.includes('error') || norm.includes('fail')) {
    return { label: '失败', tone: 'danger' };
  }
  return { label: status ?? '未知', tone: 'info' };
}

function inferIntervalDraft(intervalMs?: number): { value: string; unit: IntervalUnit } {
  const safeMs = intervalMs && intervalMs > 0 ? intervalMs : 900_000;
  if (safeMs % 60_000 === 0) {
    return { value: String(safeMs / 60_000), unit: 'minutes' };
  }
  return { value: String(safeMs), unit: 'ms' };
}

export function buildRoutineFormInitial(
  routine: RoutineRecord | null,
  partners: readonly RegisteredPartnerRecord[],
  conversations: readonly ConversationRecord[],
): RoutineFormState {
  if (routine) {
    const interval = inferIntervalDraft(routine.intervalMs);
    return {
      name: routine.name,
      partnerId: routine.partnerId,
      harness: routine.harness,
      conversationId: routine.conversationId,
      threadId: routine.threadId ?? '',
      scheduleKind: routine.scheduleKind,
      cronExpr: routine.cronExpr ?? '*/15 * * * *',
      intervalValue: interval.value,
      intervalUnit: interval.unit,
      prompt: routine.prompt,
      silentWhenIdle: routine.silentWhenIdle,
      persistentSession: routine.persistentSession,
    };
  }
  const firstPartner = filterSelectablePartners(partners)[0];
  const firstConversation = conversations[0];
  return {
    name: '',
    partnerId: firstPartner?.partnerId ?? '',
    harness: firstPartner?.defaultHarness ?? 'agy',
    conversationId: firstConversation?.id ?? '',
    threadId: '',
    scheduleKind: 'cron',
    cronExpr: '*/15 * * * *',
    intervalValue: '15',
    intervalUnit: 'minutes',
    prompt: '',
    silentWhenIdle: true,
    persistentSession: false,
  };
}

export function computeIntervalMs(form: RoutineFormState): number | undefined {
  const numeric = Number(form.intervalValue.trim());
  if (!Number.isFinite(numeric) || numeric <= 0) return undefined;
  const rawMs = form.intervalUnit === 'minutes' ? Math.round(numeric * 60_000) : Math.round(numeric);
  return Number.isInteger(rawMs) && rawMs > 0 ? rawMs : undefined;
}

export function validateRoutineForm(form: RoutineFormState): string | null {
  if (form.name.trim().length === 0) return '请输入任务名称。';
  if (form.partnerId.trim().length === 0) return '请选择执行伙伴。';
  if (form.conversationId.trim().length === 0) return '请选择目标会话。';
  if (form.prompt.trim().length === 0) return '请输入定时任务 Prompt。';
  if (form.scheduleKind === 'cron') {
    const fields = form.cronExpr.trim().split(/\s+/).filter(Boolean);
    if (fields.length !== 5) return 'Cron 表达式须包含 5 个字段（分 时 日 月 周）。';
    return null;
  }
  if (!computeIntervalMs(form)) return '请输入大于 0 的有效轮询间隔。';
  return null;
}
