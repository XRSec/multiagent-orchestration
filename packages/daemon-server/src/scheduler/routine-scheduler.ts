/**
 * Purpose: Persistent scheduled routine engine supporting fixed-interval and 5-field cron triggers.
 * Context: Executes partner routines through PartnerSessionPool with silent-idle suppression and non-blocking timers.
 * Exports/Usage: Export RoutineScheduler and RoutineSchedulerOptions from './routine-scheduler.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), ../contracts.ts, ../db/sqlite-store.ts, and ./cron-matcher.ts.
 */
import { randomUUID } from 'node:crypto';
import {
  CreateRoutineInputSchema,
  UpdateRoutineInputSchema,
  type CreateRoutineInput,
  type DaemonStreamEnvelope,
  type DaemonStreamPayload,
  type RoutineExecutionMode,
  type RoutineRecord,
  type RoutineScriptConfig,
  type ScheduleKind,
  type UpdateRoutineInput,
} from '../contracts.ts';
import { RoutineScriptStore } from '../db/routine-script-store.ts';
import type { DaemonSqliteStore } from '../db/sqlite-store.ts';
import type { PartnerSessionPool } from '../orchestrator/session-pool.ts';
import { computeNextCronDate, parseCronExpression } from './cron-matcher.ts';
import {
  buildScriptAlertPrompt,
  evaluateScriptEscalation,
  runRoutineScript,
} from './routine-script-runner.ts';

export interface RoutineSchedulerOptions {
  store: DaemonSqliteStore;
  scriptStore?: RoutineScriptStore;
  sessionPool: PartnerSessionPool;
  emitStreamEvent: (input: {
    conversationId?: string;
    threadId?: string | null;
    timestamp?: string;
    payload: DaemonStreamPayload;
  }) => DaemonStreamEnvelope;
}

function validateScheduleConfig(input: {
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

function computeNextRunIso(
  input: { scheduleKind: ScheduleKind; intervalMs?: number; cronExpr?: string },
  fromDate: Date,
): string {
  if (input.scheduleKind === 'interval') {
    return new Date(fromDate.getTime() + (input.intervalMs ?? 60_000)).toISOString();
  }
  return computeNextCronDate(input.cronExpr!, fromDate).toISOString();
}

function resolveUpdatedRoutineState(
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

function buildStoreUpdatePatch(
  parsed: ReturnType<typeof UpdateRoutineInputSchema.parse>,
  schedule: { scheduleKind: ScheduleKind; intervalMs?: number; cronExpr?: string; enabled: boolean },
): UpdateRoutineInput {
  const { executionMode: _em, scriptConfig: _sc, ...storePatch } = parsed;
  const nextPatch: UpdateRoutineInput = { ...storePatch };
  const scheduleKeys = [parsed.scheduleKind, parsed.intervalMs, parsed.cronExpr, parsed.enabled];
  const scheduleTouched = scheduleKeys.some((v) => v !== undefined);
  if (parsed.nextRunAt === undefined && scheduleTouched) {
    nextPatch.nextRunAt = schedule.enabled ? computeNextRunIso(schedule, new Date()) : undefined;
  }
  return nextPatch;
}

function validateRoutineModeUpdate(input: {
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

export class RoutineScheduler {
  readonly #store: DaemonSqliteStore;
  readonly #scriptStore: RoutineScriptStore;
  readonly #sessionPool: PartnerSessionPool;
  readonly #emitStreamEvent: RoutineSchedulerOptions['emitStreamEvent'];
  readonly #inFlight = new Set<string>();
  #timer: ReturnType<typeof setInterval> | null = null;

  constructor(options: RoutineSchedulerOptions) {
    this.#store = options.store;
    this.#scriptStore = options.scriptStore ?? new RoutineScriptStore(options.store.db);
    this.#sessionPool = options.sessionPool;
    this.#emitStreamEvent = options.emitStreamEvent;
  }

  get isRunning(): boolean {
    return this.#timer !== null;
  }

  listRoutines(): RoutineRecord[] {
    return this.#scriptStore.hydrateAll(this.#store.listRoutines());
  }

  createRoutine(input: CreateRoutineInput): RoutineRecord {
    const parsed = CreateRoutineInputSchema.parse(input);
    const id = parsed.id ?? `rtn_${randomUUID()}`;
    if (this.#store.getRoutine(id)) {
      throw new Error(`Routine already exists: ${id}`);
    }
    this.#assertRoutineRefsExist(parsed.conversationId, parsed.threadId, parsed.partnerId);
    validateScheduleConfig(parsed);
    const partner = this.#store.getPartner(parsed.partnerId)!;
    const now = new Date();
    const nowIso = now.toISOString();
    const nextRunAt = parsed.enabled ? computeNextRunIso(parsed, now) : undefined;
    const created = this.#store.createRoutine({
      id,
      name: parsed.name,
      partnerId: parsed.partnerId,
      harness: parsed.harness ?? partner.defaultHarness,
      conversationId: parsed.conversationId,
      threadId: parsed.threadId ?? null,
      prompt: parsed.prompt ?? '',
      scheduleKind: parsed.scheduleKind,
      intervalMs: parsed.intervalMs,
      cronExpr: parsed.cronExpr,
      enabled: parsed.enabled,
      persistentSession: parsed.persistentSession,
      silentWhenIdle: parsed.silentWhenIdle,
      nextRunAt,
      createdAt: nowIso,
      updatedAt: nowIso,
    });
    if (parsed.executionMode === 'script' || parsed.scriptConfig !== undefined) {
      this.#scriptStore.upsert(id, {
        executionMode: parsed.executionMode,
        scriptConfig: parsed.scriptConfig,
        updatedAt: nowIso,
      });
    }
    return this.#scriptStore.hydrate(created);
  }

  #assertRoutineRefsExist(conversationId: string, threadId: string | null | undefined, partnerId: string): void {
    const conversation = this.#store.getConversation(conversationId);
    if (!conversation) throw new Error(`Conversation not found: ${conversationId}`);
    if (threadId) {
      const thread = this.#store.getThread(threadId);
      if (!thread || thread.conversationId !== conversationId) {
        throw new Error(`Thread ${threadId} not found in conversation ${conversationId}`);
      }
    }
    const partner = this.#store.getPartner(partnerId);
    if (!partner) throw new Error(`Partner not found: ${partnerId}`);
  }

  updateRoutine(routineId: string, patch: UpdateRoutineInput): RoutineRecord {
    const parsed = UpdateRoutineInputSchema.parse(patch);
    const rawExisting = this.#store.getRoutine(routineId);
    if (!rawExisting) throw new Error(`Routine not found: ${routineId}`);
    const existing = this.#scriptStore.hydrate(rawExisting);
    const merged = resolveUpdatedRoutineState(existing, parsed);
    validateScheduleConfig(merged);
    validateRoutineModeUpdate(merged);

    const nextPatch = buildStoreUpdatePatch(parsed, merged);
    const updated = this.#store.updateRoutine(routineId, nextPatch);
    if (parsed.executionMode !== undefined || parsed.scriptConfig !== undefined) {
      this.#scriptStore.upsert(routineId, {
        executionMode: parsed.executionMode,
        scriptConfig: parsed.scriptConfig,
        updatedAt: updated.updatedAt,
      });
    }
    return this.#scriptStore.hydrate(updated);
  }

  deleteRoutine(routineId: string): boolean {
    return this.#store.deleteRoutine(routineId);
  }

  async triggerRoutineNow(routineId: string): Promise<{ routine: RoutineRecord; suppressedIdle: boolean }> {
    const rawRoutine = this.#store.getRoutine(routineId);
    if (!rawRoutine) throw new Error(`Routine not found: ${routineId}`);
    const routine = this.#scriptStore.hydrate(rawRoutine);
    const conversation = this.#store.getConversation(routine.conversationId);
    if (!conversation) throw new Error(`Conversation not found: ${routine.conversationId}`);
    const cwd = conversation.cwd || process.cwd();

    this.#inFlight.add(routineId);
    const startedAt = new Date();
    try {
      if (routine.executionMode === 'script' && routine.scriptConfig?.command.trim()) {
        return await this.#executeScriptRoutine(routine, cwd, startedAt);
      }
      return await this.#executeLlmRoutine(routine, cwd, startedAt);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      this.#store.updateRoutine(routineId, {
        lastRunAt: startedAt.toISOString(),
        nextRunAt: routine.enabled ? computeNextRunIso(routine, new Date()) : undefined,
        lastStatus: `error: ${msg}`,
      });
      throw error;
    } finally {
      this.#inFlight.delete(routineId);
    }
  }

  async #executeLlmRoutine(
    routine: RoutineRecord,
    cwd: string,
    startedAt: Date,
  ): Promise<{ routine: RoutineRecord; suppressedIdle: boolean }> {
    const result = await this.#sessionPool.dispatchAndWait({
      conversationId: routine.conversationId,
      threadId: routine.threadId,
      partnerId: routine.partnerId,
      harness: routine.harness,
      cwd,
      promptText: routine.prompt,
      provenance: { callerId: 'routine-scheduler', callerKind: 'lead', attested: true },
    });
    const suppressedIdle = routine.silentWhenIdle && result.suppressedNoReply;
    const lastStatus = suppressedIdle ? 'suppressed_idle' : result.suppressedNoReply ? 'completed_empty' : 'completed';
    return this.#finalizeRoutineRun(routine, startedAt, lastStatus, suppressedIdle);
  }

  async #executeScriptRoutine(
    routine: RoutineRecord,
    cwd: string,
    startedAt: Date,
  ): Promise<{ routine: RoutineRecord; suppressedIdle: boolean }> {
    const scriptConfig = routine.scriptConfig!;
    const runResult = await runRoutineScript({
      command: scriptConfig.command,
      cwd,
      timeoutMs: scriptConfig.timeoutMs,
    });
    this.#scriptStore.recordRunResult(routine.id, {
      exitCode: runResult.exitCode,
      outputTail: runResult.outputTail,
    });
    const decision = evaluateScriptEscalation({
      exitCode: runResult.exitCode,
      timedOut: runResult.timedOut,
      output: runResult.output,
      config: scriptConfig,
    });
    if (!decision.shouldEscalate) {
      return this.#finalizeRoutineRun(routine, startedAt, 'script_ok', routine.silentWhenIdle);
    }
    const alertPrompt = buildScriptAlertPrompt(routine, runResult, decision.reason ?? 'non_zero_exit');
    const dispatch = await this.#sessionPool.dispatchAndWait({
      conversationId: routine.conversationId,
      threadId: routine.threadId,
      partnerId: routine.partnerId,
      harness: routine.harness,
      cwd,
      promptText: alertPrompt,
      provenance: { callerId: 'routine-scheduler', callerKind: 'lead', attested: true },
    });
    const suppressedIdle = routine.silentWhenIdle && dispatch.suppressedNoReply;
    return this.#finalizeRoutineRun(routine, startedAt, 'script_escalated', suppressedIdle);
  }

  #finalizeRoutineRun(
    routine: RoutineRecord,
    startedAt: Date,
    lastStatus: string,
    suppressedIdle: boolean,
  ): { routine: RoutineRecord; suppressedIdle: boolean } {
    const updated = this.#store.updateRoutine(routine.id, {
      lastRunAt: startedAt.toISOString(),
      nextRunAt: routine.enabled ? computeNextRunIso(routine, new Date()) : undefined,
      lastStatus,
    });
    this.#emitStreamEvent({
      conversationId: updated.conversationId,
      threadId: updated.threadId,
      payload: {
        type: 'routine_triggered',
        routineId: updated.id,
        conversationId: updated.conversationId,
        suppressedIdle,
      },
    });
    return { routine: this.#scriptStore.hydrate(updated), suppressedIdle };
  }

  start(tickIntervalMs = 1_000): void {
    if (this.#timer !== null) return;
    if (!Number.isInteger(tickIntervalMs) || tickIntervalMs < 10) {
      throw new RangeError(`tickIntervalMs must be an integer >= 10, received ${tickIntervalMs}`);
    }
    this.#timer = setInterval(() => {
      void this.tick();
    }, tickIntervalMs);
    this.#timer.unref();
  }

  stop(): void {
    if (this.#timer === null) return;
    clearInterval(this.#timer);
    this.#timer = null;
  }

  async tick(now = new Date()): Promise<void> {
    const nowMs = now.getTime();
    const due = this.#store.listRoutines().filter((routine) => {
      if (!routine.enabled || !routine.nextRunAt || this.#inFlight.has(routine.id)) return false;
      const scheduledMs = Date.parse(routine.nextRunAt);
      return Number.isFinite(scheduledMs) && scheduledMs <= nowMs;
    });
    for (const routine of due) {
      try {
        await this.triggerRoutineNow(routine.id);
      } catch {
        // Error state already recorded on routine; isolate failures across scheduled routines.
      }
    }
  }
}
