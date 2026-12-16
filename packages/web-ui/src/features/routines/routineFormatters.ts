/**
 * Purpose: Pure formatting, cron presets, semantic status mappers, destination/model badges, and form helpers for Routines Workbench.
 * Context: Keeps RoutineTable, RoutineCard, RoutineDestinationAndModelFields, and RoutineFormDialog concise with shallow branching and zero side effects.
 * Exports/Usage: Export RoutineFilter, RoutineViewMode, IntervalUnit, RoutineFormState, CRON_PRESETS, formatters, and validators.
 * Prerequisites: ../../components/ui/index.ts, ../../types/index.ts, ../home/homeWorkspacePathFilter.ts, ../model-selector/modelSelectorModel.ts.
 */
import type { BadgeTone } from '../../components/ui/index.ts';
import {
  extractSmartRouteId,
  type CatalogModelEntry,
  type ConversationRecord,
  type EffortLevel,
  type HarnessId,
  type RegisteredPartnerRecord,
  type RoutineRecord,
  type RoutineRunMode,
  type ScheduleKind,
  type SmartRouteRecord,
} from '../../types/index.ts';
import { extractFolderBasename } from '../home/homeWorkspacePathFilter.ts';
import { formatEffortShortLabel } from '../model-selector/modelSelectorModel.ts';
import { filterSelectablePartners } from '../partners/partnerVisibility.ts';

export type RoutineFilter = 'all' | 'enabled' | 'paused';
export type RoutineCategoryFilter = 'all' | 'business' | 'memory';
export type RoutineViewMode = 'table' | 'cards';
export type IntervalUnit = 'minutes' | 'ms';

export const MEMORY_ROUTINE_ID_PREFIXES = ['rtn_mem_group_', 'rtn_mem_partner_'] as const;

export type MemoryRoutineKind = 'group' | 'partner';

export interface MemoryRoutineBadgeMeta {
  readonly label: string;
  readonly scopeLabel: string;
}

export interface MemoryBatchToggleAction {
  readonly nextEnabled: boolean;
  readonly targetIds: string[];
  readonly label: string;
}

export function getMemoryRoutineKind(routine: Pick<RoutineRecord, 'id'>): MemoryRoutineKind | null {
  if (routine.id.startsWith(MEMORY_ROUTINE_ID_PREFIXES[0])) return 'group';
  if (routine.id.startsWith(MEMORY_ROUTINE_ID_PREFIXES[1])) return 'partner';
  return null;
}

export function isMemoryCurationRoutine(routine: Pick<RoutineRecord, 'id'>): boolean {
  return getMemoryRoutineKind(routine) !== null;
}

export function filterRoutinesByCategory(
  routines: readonly RoutineRecord[],
  category: RoutineCategoryFilter,
): RoutineRecord[] {
  if (category === 'all') return [...routines];
  const wantMemory = category === 'memory';
  return routines.filter((routine) => isMemoryCurationRoutine(routine) === wantMemory);
}

export function countRoutinesByCategory(
  routines: readonly RoutineRecord[],
): { all: number; business: number; memory: number } {
  let memory = 0;
  for (const routine of routines) {
    if (isMemoryCurationRoutine(routine)) memory += 1;
  }
  return {
    all: routines.length,
    business: routines.length - memory,
    memory,
  };
}

export function getMemoryRoutineBadgeMeta(
  routine: Pick<RoutineRecord, 'id'>,
): MemoryRoutineBadgeMeta | null {
  const kind = getMemoryRoutineKind(routine);
  if (!kind) return null;
  return {
    label: '记忆整理',
    scopeLabel: kind === 'group' ? '群聊记忆' : '伙伴记忆',
  };
}

export function resolveMemoryBatchToggleAction(
  memoryRoutines: readonly RoutineRecord[],
): MemoryBatchToggleAction | null {
  if (memoryRoutines.length === 0) return null;
  const enabledIds = memoryRoutines.filter((r) => r.enabled).map((r) => r.id);
  if (enabledIds.length > 0) {
    return {
      nextEnabled: false,
      targetIds: enabledIds,
      label: '一键暂停全部记忆任务',
    };
  }
  return {
    nextEnabled: true,
    targetIds: memoryRoutines.map((r) => r.id),
    label: '一键启用全部记忆任务',
  };
}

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
  runMode: RoutineRunMode;
  conversationId: string;
  threadId: string;
  cwd: string;
  modelOverride: string | null;
  effortLevel: EffortLevel | null;
  scheduleKind: ScheduleKind;
  cronExpr: string;
  intervalValue: string;
  intervalUnit: IntervalUnit;
  prompt: string;
  silentWhenIdle: boolean;
  persistentSession: boolean;
}

export interface RoutineDestinationBadgeInfo {
  readonly mode: RoutineRunMode;
  readonly label: string;
  readonly tone: BadgeTone;
}

export interface RoutineModelBadgeInfo {
  readonly label: string;
  readonly isInherit: boolean;
  readonly isSmartRoute: boolean;
  readonly engineLabel: string;
  readonly effortLabel: string | null;
}

export interface FormatRoutineModelOptions {
  readonly smartRoutes?: readonly SmartRouteRecord[];
  readonly modelsCatalog?: readonly CatalogModelEntry[];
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

const RUNNING_STATUSES = new Set(['running', 'in_progress']);
const SKIPPED_STATUSES = new Set(['suppressed_idle', 'skipped']);
const OK_STATUSES = new Set(['ok', 'completed', 'succeeded', 'success', 'triggered']);
const FAIL_TOKENS = ['error', 'fail', 'missing'] as const;

export function resolveStatusBadge(
  status?: string,
  running = false,
): { label: string; tone: BadgeTone } {
  const norm = status?.trim().toLowerCase() ?? '';
  if (running || RUNNING_STATUSES.has(norm)) return { label: '运行中', tone: 'thinking' };
  if (!norm) return { label: '待执行', tone: 'neutral' };
  if (SKIPPED_STATUSES.has(norm) || norm.includes('suppressed')) return { label: '静默跳过', tone: 'warn' };
  if (OK_STATUSES.has(norm)) return { label: '成功', tone: 'ok' };
  if (FAIL_TOKENS.some((tok) => norm.includes(tok))) return { label: '失败', tone: 'danger' };
  return { label: status ?? '未知', tone: 'info' };
}

export function resolveRoutineRunMode(
  routine: Pick<RoutineRecord, 'runMode' | 'persistentSession' | 'conversationId'>,
): RoutineRunMode {
  if (routine.runMode === 'bound' || routine.runMode === 'persistent' || routine.runMode === 'fresh') {
    return routine.runMode;
  }
  if (!routine.conversationId?.trim() && routine.persistentSession) {
    return 'persistent';
  }
  return 'bound';
}

export function resolveRoutineTargetConversationId(
  routine: Pick<RoutineRecord, 'autoConversationId' | 'conversationId'>,
): string | null {
  const autoId = routine.autoConversationId?.trim();
  if (autoId) return autoId;
  const boundId = routine.conversationId?.trim();
  return boundId || null;
}

export function isSelectableRoutineConversation(conv: ConversationRecord): boolean {
  return !Boolean(conv.trashedAt) && conv.meta?.hiddenInSidebar !== true;
}

export function formatRoutineConversationOptionLabel(conv: ConversationRecord): string {
  const isGroup = conv.kind === 'group' || conv.members.length > 1;
  const kindLabel = isGroup ? `群聊 · ${conv.members.length}人` : '私聊';
  return `${conv.title} (${kindLabel})`;
}

export function filterSelectableRoutineConversations(
  conversations: readonly ConversationRecord[],
  query = '',
): ConversationRecord[] {
  const q = query.trim().toLowerCase();
  return conversations.filter((conv) => {
    if (!isSelectableRoutineConversation(conv)) return false;
    if (!q) return true;
    const kindWord = conv.kind === 'group' || conv.members.length > 1 ? '群聊' : '私聊';
    return (
      conv.title.toLowerCase().includes(q) ||
      conv.cwd.toLowerCase().includes(q) ||
      conv.id.toLowerCase().includes(q) ||
      kindWord.includes(q)
    );
  });
}

export function buildBoundConversationChangePatch(
  prev: Pick<RoutineFormState, 'conversationId' | 'modelOverride' | 'effortLevel'>,
  nextConversationId: string,
): Partial<RoutineFormState> {
  if (prev.conversationId === nextConversationId) {
    return { conversationId: nextConversationId };
  }
  return {
    conversationId: nextConversationId,
    threadId: '',
    modelOverride: null,
    effortLevel: null,
  };
}

export function formatRoutineDestinationBadge(
  routine: Pick<RoutineRecord, 'runMode' | 'persistentSession' | 'conversationId' | 'cwd'>,
  conversationTitleMap: ReadonlyMap<string, string>,
  threadTitle?: string | null,
): RoutineDestinationBadgeInfo {
  const mode = resolveRoutineRunMode(routine);
  if (mode === 'bound') {
    const convLabel = conversationTitleMap.get(routine.conversationId) ?? (routine.conversationId || '未指定会话');
    const suffix = threadTitle ? ` / #${threadTitle}` : '';
    return { mode, label: `绑定: ${convLabel}${suffix}`, tone: 'neutral' };
  }
  const dirLabel = routine.cwd?.trim() ? extractFolderBasename(routine.cwd) : '默认目录';
  if (mode === 'persistent') {
    return { mode, label: `持续专属会话 · ${dirLabel}`, tone: 'thinking' };
  }
  return { mode, label: `每次新建会话 · ${dirLabel}`, tone: 'info' };
}

function resolveRoutineModelBaseName(
  cleanModel: string,
  routeId: string | null,
  options?: FormatRoutineModelOptions,
): string {
  if (routeId) {
    const matchedRoute = options?.smartRoutes?.find((r) => r.id === routeId);
    return `✨ ${matchedRoute?.name.trim() || routeId}`;
  }
  const matchedCatalog = options?.modelsCatalog?.find((m) => m.id === cleanModel);
  return matchedCatalog?.name?.trim() || cleanModel;
}

export function formatRoutineModelBadge(
  routine: Pick<RoutineRecord, 'harness' | 'modelOverride' | 'effortLevel'>,
  options?: FormatRoutineModelOptions,
): RoutineModelBadgeInfo {
  const engineLabel = routine.harness === 'claude-code' ? 'Claude Code' : 'Antigravity';
  const cleanModel = routine.modelOverride?.trim() ?? '';
  if (!cleanModel) {
    return {
      label: `跟随默认 · ${engineLabel}`,
      isInherit: true,
      isSmartRoute: false,
      engineLabel,
      effortLabel: null,
    };
  }
  const routeId = extractSmartRouteId(cleanModel);
  const baseName = resolveRoutineModelBaseName(cleanModel, routeId, options);
  const effortLabel = routine.effortLevel ? formatEffortShortLabel(routine.effortLevel) : null;
  return {
    label: effortLabel ? `${baseName} · ${effortLabel}` : baseName,
    isInherit: false,
    isSmartRoute: routeId !== null,
    engineLabel,
    effortLabel,
  };
}

function inferIntervalDraft(intervalMs?: number): { value: string; unit: IntervalUnit } {
  const safeMs = intervalMs && intervalMs > 0 ? intervalMs : 900_000;
  if (safeMs % 60_000 === 0) {
    return { value: String(safeMs / 60_000), unit: 'minutes' };
  }
  return { value: String(safeMs), unit: 'ms' };
}

function buildRoutineFormFromRecord(routine: RoutineRecord): RoutineFormState {
  const interval = inferIntervalDraft(routine.intervalMs);
  return {
    name: routine.name,
    partnerId: routine.partnerId,
    harness: routine.harness,
    runMode: resolveRoutineRunMode(routine),
    conversationId: routine.conversationId ?? '',
    threadId: routine.threadId ?? '',
    cwd: routine.cwd ?? '',
    modelOverride: routine.modelOverride ?? null,
    effortLevel: routine.effortLevel ?? null,
    scheduleKind: routine.scheduleKind,
    cronExpr: routine.cronExpr ?? '*/15 * * * *',
    intervalValue: interval.value,
    intervalUnit: interval.unit,
    prompt: routine.prompt,
    silentWhenIdle: routine.silentWhenIdle,
    persistentSession: routine.persistentSession,
  };
}

export function buildRoutineFormInitial(
  routine: RoutineRecord | null,
  partners: readonly RegisteredPartnerRecord[],
  conversations: readonly ConversationRecord[],
  defaultCwd = '',
): RoutineFormState {
  if (routine) return buildRoutineFormFromRecord(routine);
  const firstPartner = filterSelectablePartners(partners)[0];
  const firstConversation = filterSelectableRoutineConversations(conversations)[0];
  return {
    name: '',
    partnerId: firstPartner?.partnerId ?? '',
    harness: firstPartner?.defaultHarness ?? 'agy',
    runMode: 'bound',
    conversationId: firstConversation?.id ?? '',
    threadId: '',
    cwd: defaultCwd.trim(),
    modelOverride: null,
    effortLevel: null,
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
  if (form.runMode === 'bound' && form.conversationId.trim().length === 0) return '请选择目标会话。';
  if (form.prompt.trim().length === 0) return '请输入定时任务 Prompt。';
  if (form.scheduleKind === 'cron') {
    const fields = form.cronExpr.trim().split(/\s+/).filter(Boolean);
    if (fields.length !== 5) return 'Cron 表达式须包含 5 个字段（分 时 日 月 周）。';
    return null;
  }
  if (!computeIntervalMs(form)) return '请输入大于 0 的有效轮询间隔。';
  return null;
}
