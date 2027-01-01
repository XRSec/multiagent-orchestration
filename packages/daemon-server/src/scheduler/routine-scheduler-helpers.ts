/**
 * Purpose: Pure schedule validation, update-patch, and read-only script cwd helpers for RoutineScheduler.
 * Context: Keeps RoutineScheduler under line/complexity budgets and prevents DB conversation creation before script escalation.
 * Exports/Usage: Export schedule validation, update-patch builders, and resolveReadOnlyScriptContext from './routine-scheduler-helpers.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), ../contracts.ts, ../db/sqlite-store.ts, ./cron-matcher.ts, and ./routine-destination-helper.ts.
 */
import type {
  DaemonStreamEnvelope,
  DaemonStreamPayload,
  RoutineExecutionMode,
  RoutineRecord,
  RoutineScriptConfig,
  ScheduleKind,
  UpdateRoutineInput,
  UpdateRoutineInputSchema,
} from '../contracts.ts';
import type { DaemonSqliteStore } from '../db/sqlite-store.ts';
import { computeNextCronDate, parseCronExpression } from './cron-matcher.ts';
import { resolveRoutineRunMode } from './routine-destination-helper.ts';

export type ReadOnlyScriptContext =
  | { readonly kind: 'missing_bound' }
  | { readonly kind: 'ready'; readonly cwd: string };

export function validateScheduleConfig(input: {
  scheduleKind: ScheduleKind;
  intervalMs?: number;
  cronExpr?: string;
}): void {
  if (input.scheduleKind === 'interval') {
    if (typeof input.intervalMs !== 'number' || !Number.isInteger(input.intervalMs) || input.intervalMs <= 0) {
      throw new Error('Interval routine requires a positive integer intervalMs.');
    }
    return;
  }
  if (typeof input.cronExpr !== 'string' || input.cronExpr.trim().length === 0) {
    throw new Error('Cron routine requires a non-empty cronExpr.');
  }
  parseCronExpression(input.cronExpr);
}

export function computeNextRunIso(
  input: { scheduleKind: ScheduleKind; intervalMs?: number; cronExpr?: string },
  fromDate: Date,
): string {
  if (input.scheduleKind === 'interval') {
    return new Date(fromDate.getTime() + (input.intervalMs ?? 60_000)).toISOString();
  }
  return computeNextCronDate(input.cronExpr!, fromDate, { utc: false }).toISOString();
}

export function resolveUpdatedRoutineState(
  existing: RoutineRecord,
  parsed: ReturnType<typeof UpdateRoutineInputSchema.parse>,
) {
  const scheduleKind = parsed.scheduleKind ?? existing.scheduleKind;
  const intervalMs = parsed.intervalMs ?? existing.intervalMs;
  const cronExpr = parsed.cronExpr ?? existing.cronExpr;
  const enabled = parsed.enabled ?? existing.enabled;
  const executionMode = parsed.executionMode ?? existing.executionMode ?? 'llm';
  const prompt = parsed.prompt ?? existing.prompt;
  const scriptConfig = parsed.scriptConfig ?? existing.scriptConfig;
  return { scheduleKind, intervalMs, cronExpr, enabled, executionMode, prompt, scriptConfig };
}

export function buildStoreUpdatePatch(
  parsed: ReturnType<typeof UpdateRoutineInputSchema.parse>,
  schedule: { scheduleKind: ScheduleKind; intervalMs?: number; cronExpr?: string; enabled: boolean },
  conversationId: string,
  threadId: string | null,
): UpdateRoutineInput {
  const {
    executionMode: _em,
    scriptConfig: _sc,
    runMode: _rm,
    cwd: _cwd,
    modelOverride: _mo,
    effortLevel: _el,
    autoConversationId: _ac,
    ...storePatch
  } = parsed;
  const nextPatch: UpdateRoutineInput = { ...storePatch, conversationId, threadId };
  const scheduleKeys = [parsed.scheduleKind, parsed.intervalMs, parsed.cronExpr, parsed.enabled];
  const scheduleTouched = scheduleKeys.some((v) => v !== undefined);
  if (parsed.nextRunAt === undefined && scheduleTouched) {
    nextPatch.nextRunAt = schedule.enabled ? computeNextRunIso(schedule, new Date()) : undefined;
  }
  return nextPatch;
}

export function validateRoutineModeUpdate(input: {
  executionMode: RoutineExecutionMode;
  prompt: string;
  scriptConfig?: RoutineScriptConfig;
}): void {
  if (input.executionMode === 'script') {
    if (!input.scriptConfig || input.scriptConfig.command.trim().length === 0) {
      throw new Error('Script routine requires a non-empty scriptConfig.command.');
    }
    return;
  }
  if (input.prompt.length === 0) {
    throw new Error('LLM routine requires a non-empty prompt.');
  }
}

export function resolveReadOnlyScriptContext(params: {
  store: DaemonSqliteStore;
  routine: RoutineRecord;
  workspaceRoot?: string;
}): ReadOnlyScriptContext {
  const { store, routine, workspaceRoot } = params;
  const runMode = resolveRoutineRunMode(routine);
  const explicitCwd = routine.cwd?.trim();
  if (runMode === 'bound') {
    const convId = routine.conversationId.trim();
    const conv = convId ? store.getConversation(convId) : undefined;
    if (!conv || conv.trashedAt !== null) return { kind: 'missing_bound' };
    return { kind: 'ready', cwd: explicitCwd || conv.cwd?.trim() || workspaceRoot?.trim() || process.cwd() };
  }
  if (runMode === 'persistent') {
    const reuseId = routine.autoConversationId?.trim() || routine.conversationId.trim();
    const conv = reuseId ? store.getConversation(reuseId) : undefined;
    const convCwd = conv && conv.trashedAt === null ? conv.cwd?.trim() : undefined;
    return { kind: 'ready', cwd: explicitCwd || convCwd || workspaceRoot?.trim() || process.cwd() };
  }
  return { kind: 'ready', cwd: explicitCwd || workspaceRoot?.trim() || process.cwd() };
}

export function trashRoutineOwnedConversations(params: {
  store: DaemonSqliteStore;
  routineId: string;
  autoConversationId?: string | null;
  emitStreamEvent: (input: { conversationId?: string; threadId?: string | null; timestamp?: string; payload: DaemonStreamPayload }) => DaemonStreamEnvelope;
  onTrashRoutineConversation?: (conversationId: string) => void;
}): void {
  const { store, routineId, autoConversationId, emitStreamEvent, onTrashRoutineConversation } = params;
  for (const conv of store.listConversations()) {
    if (conv.trashedAt !== null || conv.meta?.origin !== 'routine') continue;
    if (conv.meta?.initiatorId !== routineId && (!autoConversationId || conv.id !== autoConversationId)) continue;
    const trashed = store.updateConversation(conv.id, { trashed: true });
    emitStreamEvent({ conversationId: trashed.id, payload: { type: 'conversation_upserted', conversation: trashed } });
    onTrashRoutineConversation?.(trashed.id);
  }
}
